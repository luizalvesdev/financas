import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';
import { StatusError } from 'expo-server';

import {
  accounts,
  balanceResets,
  bankConnections,
  categories,
  categoryGoals,
  expenses,
  incomes,
  installmentPlans,
  investments,
  members,
  movements,
  recurringExpenses,
  recurringIncomes,
  recurringInvestments,
} from '@/db/schema';
import { billingMonth } from '@/shared/billing';
import { addMonths, dateInMonth, monthEnd, monthOf, monthStart, today } from '@/shared/dates';
import { FIXED_INCOME } from '@/shared/types';
import type {
  Breakdown,
  Dashboard,
  Expense,
  ExpenseInput,
  Income,
  IncomeInput,
  InstallmentPlan,
  Investment,
  InvestmentInput,
  InvestmentsMonth,
  Lookups,
  MonthEntries,
  PaymentMethod,
  PlanScheduleItem,
  PlanSummary,
  PlanUpdate,
  Recurring,
  RecurringKind,
} from '@/shared/types';

import type { Me } from './auth';
import { getDb } from './db';
import { notFound } from './http';

// Neon's HTTP driver turns each query into one fetch, and EAS Hosting caps fetches per request,
// so read paths group their queries with db.batch (one round trip).
function goalsQuery(hid: string, month: string) {
  return getDb()
    .selectDistinctOn([categoryGoals.categoryId], { categoryId: categoryGoals.categoryId, amountCents: categoryGoals.amountCents })
    .from(categoryGoals)
    .where(and(eq(categoryGoals.householdId, hid), lte(categoryGoals.startsOn, monthStart(month))))
    .orderBy(categoryGoals.categoryId, desc(categoryGoals.startsOn));
}

function toGoalMap(rows: { categoryId: string; amountCents: number }[]) {
  return new Map(rows.map((r) => [r.categoryId, Number(r.amountCents)]));
}

export async function lookups(me: Me): Promise<Lookups> {
  const db = getDb();
  const [memberRows, categoryRows, accountRows, goalRows] = await db.batch([
    db
      .select({ id: members.id, name: members.name, email: members.email })
      .from(members)
      .where(eq(members.householdId, me.householdId))
      .orderBy(asc(members.name)),
    db.select().from(categories).where(eq(categories.householdId, me.householdId)).orderBy(asc(categories.name)),
    db.select().from(accounts).where(eq(accounts.householdId, me.householdId)).orderBy(asc(accounts.name)),
    goalsQuery(me.householdId, monthOf(today())),
  ]);
  const goals = toGoalMap(goalRows);
  return {
    me: { id: me.id, name: me.name, email: me.email },
    members: memberRows,
    categories: categoryRows.map((c) => ({
      id: c.id,
      name: c.name,
      covers: c.covers,
      archived: c.archivedAt !== null,
      goalCents: goals.get(c.id) ?? null,
    })),
    accounts: accountRows.map((a) => ({
      id: a.id,
      name: a.name,
      ownerMemberId: a.ownerMemberId,
      closingDay: a.closingDay,
      cardEndings: a.cardEndings,
      archived: a.archivedAt !== null,
    })),
  };
}

function activeIn<T extends typeof recurringExpenses | typeof recurringIncomes | typeof recurringInvestments>(hid: string, table: T, month: string) {
  return and(
    eq(table.householdId, hid),
    eq(table.active, true),
    isNull(table.deletedAt),
    lte(table.startsOn, monthEnd(month)),
    or(isNull(table.endsOn), gte(table.endsOn, monthStart(month))),
  );
}

async function closingDayOf(hid: string, accountId: string | null): Promise<number | null> {
  if (!accountId) return null;
  const [row] = await getDb()
    .select({ closingDay: accounts.closingDay })
    .from(accounts)
    .where(and(eq(accounts.id, accountId), eq(accounts.householdId, hid)));
  return row?.closingDay ?? null;
}

export async function ensureRecurring(hid: string, month: string): Promise<void> {
  const db = getDb();
  const [expenseTemplates, incomeTemplates, investmentTemplates] = await db.batch([
    db.select().from(recurringExpenses).where(activeIn(hid, recurringExpenses, month)),
    db.select().from(recurringIncomes).where(activeIn(hid, recurringIncomes, month)),
    db.select().from(recurringInvestments).where(activeIn(hid, recurringInvestments, month)),
  ]);
  // Recurring expenses count in their own month, whatever the card's closing day.
  const expenseValues = expenseTemplates.map((t) => ({
    householdId: hid,
    description: t.description,
    amountCents: t.amountCents,
    spentOn: dateInMonth(month, t.dayOfMonth),
    billingMonth: monthStart(month),
    categoryId: t.categoryId,
    paymentMethod: t.paymentMethod,
    accountId: t.accountId,
    memberId: t.memberId,
    source: 'recorrente' as const,
    recurringExpenseId: t.id,
    recurrenceMonth: monthStart(month),
  }));
  const expenseInsert = expenseValues.length ? db.insert(expenses).values(expenseValues).onConflictDoNothing() : null;
  const recurrenceMonth = monthStart(month);
  const incomeInsert = incomeTemplates.length
    ? db
        .insert(incomes)
        .values(
          incomeTemplates.map((t) => ({
            householdId: hid,
            description: t.description,
            amountCents: t.amountCents,
            receivedOn: dateInMonth(month, t.dayOfMonth),
            memberId: t.memberId,
            source: 'recorrente' as const,
            recurringIncomeId: t.id,
            recurrenceMonth,
          })),
        )
        .onConflictDoNothing()
    : null;
  const investmentInsert = investmentTemplates.length
    ? db
        .insert(investments)
        .values(
          investmentTemplates.map((t) => ({
            householdId: hid,
            description: t.description,
            amountCents: t.amountCents,
            investedOn: dateInMonth(month, t.dayOfMonth),
            memberId: t.memberId,
            recurringInvestmentId: t.id,
            recurrenceMonth,
          })),
        )
        .onConflictDoNothing()
    : null;
  const inserts = [expenseInsert, incomeInsert, investmentInsert].filter((q) => q !== null);
  if (inserts.length) await db.batch(inserts as [(typeof inserts)[number], ...(typeof inserts)[number][]]);
}

const expenseColumns = {
  id: expenses.id,
  description: expenses.description,
  amountCents: expenses.amountCents,
  spentOn: expenses.spentOn,
  billingMonth: expenses.billingMonth,
  categoryId: expenses.categoryId,
  paymentMethod: expenses.paymentMethod,
  accountId: expenses.accountId,
  memberId: expenses.memberId,
  paid: expenses.paid,
  source: expenses.source,
  recurringExpenseId: expenses.recurringExpenseId,
  installmentPlanId: expenses.installmentPlanId,
  installmentNumber: expenses.installmentNumber,
  installmentsCount: installmentPlans.installmentsCount,
  purchasedOn: installmentPlans.purchasedOn,
  // The settling installment is the last one left in a settled plan.
  settledPlan: sql<boolean>`coalesce(${installmentPlans.settledOn} is not null and ${expenses.installmentNumber} = (select max(e.installment_number) from expenses e where e.installment_plan_id = ${expenses.installmentPlanId} and e.deleted_at is null), false)`,
  recurrenceActive: recurringExpenses.active,
  recurrenceEndsOn: recurringExpenses.endsOn,
};

type ExpenseRow = Omit<Expense, 'recurrenceContinues'> & { recurrenceActive: boolean | null; recurrenceEndsOn: string | null };

// A recurring expense "continues" while its template is live past the month of this occurrence.
function toExpense({ recurrenceActive, recurrenceEndsOn, ...row }: ExpenseRow): Expense {
  const recurrenceContinues = Boolean(
    row.recurringExpenseId && recurrenceActive && (recurrenceEndsOn === null || recurrenceEndsOn > monthEnd(monthOf(row.spentOn))),
  );
  return { ...row, recurrenceContinues };
}

const incomeColumns = {
  id: incomes.id,
  description: incomes.description,
  amountCents: incomes.amountCents,
  receivedOn: incomes.receivedOn,
  memberId: incomes.memberId,
  recurringIncomeId: incomes.recurringIncomeId,
  recurrenceActive: recurringIncomes.active,
  recurrenceEndsOn: recurringIncomes.endsOn,
};

type IncomeRow = Omit<Income, 'recurrenceContinues'> & { recurrenceActive: boolean | null; recurrenceEndsOn: string | null };

function toIncome({ recurrenceActive, recurrenceEndsOn, ...row }: IncomeRow): Income {
  const recurrenceContinues = Boolean(
    row.recurringIncomeId && recurrenceActive && (recurrenceEndsOn === null || recurrenceEndsOn > monthEnd(monthOf(row.receivedOn))),
  );
  return { ...row, recurrenceContinues };
}

// Balance carried into `month`: incomes minus expenses (by billing month) and investments from the
// month after the latest reset before it, up to the month before it.
function carryQueries(hid: string, month: string) {
  const db = getDb();
  const start = monthStart(month);
  const from = sql`coalesce((select (max(${balanceResets.month}) + interval '1 month')::date from ${balanceResets} where ${balanceResets.householdId} = ${hid} and ${balanceResets.month} < ${start}), '-infinity'::date)`;
  return [
    db
      .select({ total: sql<string>`coalesce(sum(${expenses.amountCents}), 0)` })
      .from(expenses)
      .where(and(eq(expenses.householdId, hid), isNull(expenses.deletedAt), lt(expenses.billingMonth, start), gte(expenses.billingMonth, from))),
    db
      .select({ total: sql<string>`coalesce(sum(${incomes.amountCents}), 0)` })
      .from(incomes)
      .where(and(eq(incomes.householdId, hid), isNull(incomes.deletedAt), lt(incomes.receivedOn, start), gte(incomes.receivedOn, from))),
    db
      .select({ total: sql<string>`coalesce(sum(${investments.amountCents}), 0)` })
      .from(investments)
      .where(
        and(eq(investments.householdId, hid), isNull(investments.deletedAt), lt(investments.investedOn, start), gte(investments.investedOn, from)),
      ),
  ] as const;
}

const investmentColumns = {
  id: investments.id,
  description: investments.description,
  amountCents: investments.amountCents,
  investedOn: investments.investedOn,
  memberId: investments.memberId,
  recurringInvestmentId: investments.recurringInvestmentId,
  recurrenceActive: recurringInvestments.active,
  recurrenceEndsOn: recurringInvestments.endsOn,
};

type InvestmentRow = Omit<Investment, 'recurrenceContinues'> & { recurrenceActive: boolean | null; recurrenceEndsOn: string | null };

function toInvestment({ recurrenceActive, recurrenceEndsOn, ...row }: InvestmentRow): Investment {
  const recurrenceContinues = Boolean(
    row.recurringInvestmentId && recurrenceActive && (recurrenceEndsOn === null || recurrenceEndsOn > monthEnd(monthOf(row.investedOn))),
  );
  return { ...row, recurrenceContinues };
}

function selectInvestments() {
  return getDb()
    .select(investmentColumns)
    .from(investments)
    .leftJoin(recurringInvestments, eq(recurringInvestments.id, investments.recurringInvestmentId));
}

export async function listMonth(hid: string, month: string): Promise<MonthEntries> {
  await ensureRecurring(hid, month);
  const db = getDb();
  const start = monthStart(month);
  const [expenseRows, incomeRows, investmentRows, expensesBefore, incomesBefore, investmentsBefore, resetRows, investedRows, templates, occurrences] =
    await db.batch([
    db
      .select(expenseColumns)
      .from(expenses)
      .leftJoin(installmentPlans, eq(installmentPlans.id, expenses.installmentPlanId))
      .leftJoin(recurringExpenses, eq(recurringExpenses.id, expenses.recurringExpenseId))
      .where(and(eq(expenses.householdId, hid), isNull(expenses.deletedAt), eq(expenses.billingMonth, monthStart(month))))
      .orderBy(desc(expenses.spentOn), desc(expenses.createdAt)),
    db
      .select(incomeColumns)
      .from(incomes)
      .leftJoin(recurringIncomes, eq(recurringIncomes.id, incomes.recurringIncomeId))
      .where(
        and(
          eq(incomes.householdId, hid),
          isNull(incomes.deletedAt),
          gte(incomes.receivedOn, monthStart(month)),
          lte(incomes.receivedOn, monthEnd(month)),
        ),
      )
      .orderBy(desc(incomes.receivedOn)),
    selectInvestments()
      .where(
        and(
          eq(investments.householdId, hid),
          isNull(investments.deletedAt),
          gte(investments.investedOn, monthStart(month)),
          lte(investments.investedOn, monthEnd(month)),
        ),
      )
      .orderBy(desc(investments.investedOn), desc(investments.createdAt)),
    ...carryQueries(hid, month),
    db
      .select({ month: balanceResets.month })
      .from(balanceResets)
      .where(and(eq(balanceResets.householdId, hid), eq(balanceResets.month, start))),
    ...investedTotalQueries(hid, month),
  ]);
  return {
    expenses: expenseRows.map(toExpense),
    incomes: incomeRows.map(toIncome),
    investments: investmentRows.map(toInvestment),
    carryOverCents: Number(incomesBefore[0].total) - Number(expensesBefore[0].total) - Number(investmentsBefore[0].total),
    balanceReset: resetRows.length > 0,
    investedTotalCents: investedTotal(month, investedRows, templates, occurrences),
  };
}

export async function getExpense(hid: string, id: string): Promise<Expense> {
  const [row] = await getDb()
    .select(expenseColumns)
    .from(expenses)
    .leftJoin(installmentPlans, eq(installmentPlans.id, expenses.installmentPlanId))
    .leftJoin(recurringExpenses, eq(recurringExpenses.id, expenses.recurringExpenseId))
    .where(and(eq(expenses.id, id), eq(expenses.householdId, hid), isNull(expenses.deletedAt)));
  return row ? toExpense(row) : notFound();
}

function splitInstallments(totalCents: number, count: number): number[] {
  const base = Math.floor(totalCents / count);
  const parts = Array.from({ length: count }, () => base);
  parts[0] += totalCents - base * count;
  return parts;
}

// The queries that store an expense. `id` is the expense's, or the one of its first installment.
export function expenseQueries(
  input: ExpenseInput,
  me: Pick<Me, 'id' | 'householdId'>,
  source: 'manual' | 'ia' | 'banco',
  closingDay: number | null,
  id: string,
) {
  const db = getDb();
  const common = {
    householdId: me.householdId,
    categoryId: input.categoryId,
    paymentMethod: input.paymentMethod,
    accountId: input.accountId,
    memberId: input.memberId,
  };
  const billingOf = (spentOn: string) => billingMonth(spentOn, input.paymentMethod, closingDay);

  if (input.installments && input.installments > 1) {
    const planId = crypto.randomUUID();
    const purchaseMonth = monthOf(input.spentOn);
    const day = Number(input.spentOn.slice(8));
    const parts = splitInstallments(input.amountCents, input.installments);
    return [
      db.insert(installmentPlans).values({
        id: planId,
        description: input.description,
        totalCents: input.amountCents,
        installmentsCount: input.installments,
        purchasedOn: input.spentOn,
        ...common,
      }),
      db.insert(expenses).values(
        parts.map((amountCents, i) => {
          const spentOn = dateInMonth(addMonths(purchaseMonth, i), day);
          return {
            id: i === 0 ? id : undefined,
            description: input.description,
            amountCents,
            spentOn,
            billingMonth: billingOf(spentOn),
            ...common,
            paid: i === 0 ? input.paid : false,
            source: 'parcela' as const,
            rawText: i === 0 ? input.rawText : null,
            installmentPlanId: planId,
            installmentNumber: i + 1,
            createdByMemberId: me.id,
          };
        }),
      ),
    ];
  }

  if (input.recurring) {
    const recurringId = crypto.randomUUID();
    const month = monthOf(input.spentOn);
    const dayOfMonth = Number((input.nextOn ?? input.spentOn).slice(8));
    return [
      db.insert(recurringExpenses).values({
        id: recurringId,
        description: input.description,
        amountCents: input.amountCents,
        dayOfMonth,
        startsOn: monthStart(month),
        ...common,
      }),
      db.insert(expenses).values({
        id,
        description: input.description,
        amountCents: input.firstAmountCents ?? input.amountCents,
        spentOn: input.spentOn,
        billingMonth: monthStart(month),
        ...common,
        paid: input.paid,
        source,
        rawText: input.rawText,
        recurringExpenseId: recurringId,
        recurrenceMonth: monthStart(month),
        createdByMemberId: me.id,
      }),
      ...(input.nextOn
        ? [db.insert(expenses).values(monthsAfterFirst({ householdId: me.householdId, ...input }, recurringId, month, input.nextOn))]
        : []),
    ];
  }

  return [
    db.insert(expenses).values({
      id,
      description: input.description,
      amountCents: input.amountCents,
      spentOn: input.spentOn,
      billingMonth: billingOf(input.spentOn),
      ...common,
      paid: input.paid,
      source,
      rawText: input.rawText,
      createdByMemberId: me.id,
    }),
  ];
}

export async function createExpense(
  input: ExpenseInput,
  me: Me,
  source: 'manual' | 'ia' | 'banco' = input.rawText ? 'ia' : 'manual',
): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  const [first, ...rest] = expenseQueries(input, me, source, await closingDayOf(me.householdId, input.accountId), id);
  await getDb().batch([first, ...rest]);
  return { id };
}

// For a recurrence whose first charge differs: the months between it and nextOn are stored as deleted
// occurrences (so they are never generated) and nextOn gets the first regular charge.
function monthsAfterFirst(
  t: {
    householdId: string;
    description: string;
    amountCents: number;
    categoryId: string;
    paymentMethod: PaymentMethod;
    accountId: string | null;
    memberId: string;
  },
  recurringExpenseId: string,
  firstMonth: string,
  nextOn: string,
) {
  const base = {
    householdId: t.householdId,
    description: t.description,
    amountCents: t.amountCents,
    categoryId: t.categoryId,
    paymentMethod: t.paymentMethod,
    accountId: t.accountId,
    memberId: t.memberId,
    source: 'recorrente' as const,
    recurringExpenseId,
  };
  const day = Number(nextOn.slice(8));
  const rows = [];
  for (let m = addMonths(firstMonth, 1); m < monthOf(nextOn); m = addMonths(m, 1)) {
    rows.push({ ...base, spentOn: dateInMonth(m, day), billingMonth: monthStart(m), recurrenceMonth: monthStart(m), deletedAt: new Date() });
  }
  const next = monthOf(nextOn);
  rows.push({ ...base, spentOn: nextOn, billingMonth: monthStart(next), recurrenceMonth: monthStart(next), deletedAt: null });
  return rows;
}

export type ExpenseUpdate = Omit<ExpenseInput, 'rawText'> & {
  applyToFuture?: boolean;
};

export async function updateExpense(hid: string, id: string, input: ExpenseUpdate): Promise<void> {
  const db = getDb();
  const current = await getExpense(hid, id);
  const { applyToFuture, recurring, installments, firstAmountCents, nextOn, ...fields } = input;
  // Only re-bill when something that decides the invoice month changed, so imported rows keep theirs.
  const rebill =
    fields.spentOn !== current.spentOn ||
    fields.paymentMethod !== current.paymentMethod ||
    fields.accountId !== current.accountId;
  const makeRecurring = recurring && !current.recurringExpenseId && !current.installmentPlanId;
  // Recurring expenses count in their own month; others follow the card's invoice.
  const billing =
    current.recurringExpenseId || makeRecurring
      ? monthStart(monthOf(fields.spentOn))
      : rebill
        ? billingMonth(fields.spentOn, fields.paymentMethod, await closingDayOf(hid, fields.accountId))
        : current.billingMonth;
  if (installments && installments > 1 && !current.recurringExpenseId && !current.installmentPlanId) {
    await convertToInstallments(hid, current.id, fields, installments);
    return;
  }
  if (makeRecurring) {
    // Turn this expense into the first occurrence of a new monthly template.
    // With nextOn, it keeps its own amount and the template's amount starts at nextOn.
    const recurringId = crypto.randomUUID();
    const month = monthOf(fields.spentOn);
    await db.batch([
      db.insert(recurringExpenses).values({
        id: recurringId,
        householdId: hid,
        description: fields.description,
        amountCents: fields.amountCents,
        dayOfMonth: Number((nextOn ?? fields.spentOn).slice(8)),
        categoryId: fields.categoryId,
        paymentMethod: fields.paymentMethod,
        accountId: fields.accountId,
        memberId: fields.memberId,
        startsOn: monthStart(month),
      }),
      db
        .update(expenses)
        .set({
          ...fields,
          amountCents: firstAmountCents ?? fields.amountCents,
          billingMonth: billing,
          recurringExpenseId: recurringId,
          recurrenceMonth: monthStart(month),
        })
        .where(eq(expenses.id, id)),
      ...(nextOn ? [db.insert(expenses).values(monthsAfterFirst({ householdId: hid, ...fields }, recurringId, month, nextOn))] : []),
    ]);
    return;
  }
  await db.update(expenses).set({ ...fields, billingMonth: billing }).where(eq(expenses.id, id));

  // The toggle is the recurrence's state: on keeps (or restarts) it from this month, off ends it here.
  const templateId = current.recurringExpenseId;
  if (!templateId || applyToFuture === undefined) return;
  const month = monthStart(monthOf(current.spentOn));
  if (!applyToFuture) {
    if (current.recurrenceContinues) await endRecurrence(templateId, month);
    return;
  }
  const template = {
    description: fields.description,
    amountCents: fields.amountCents,
    dayOfMonth: Number(fields.spentOn.slice(8)),
    categoryId: fields.categoryId,
    paymentMethod: fields.paymentMethod,
    accountId: fields.accountId,
    memberId: fields.memberId,
  };
  await db.batch([
    db
      .update(recurringExpenses)
      .set({ ...template, ...(!current.recurrenceContinues && { active: true, endsOn: null }) })
      .where(and(eq(recurringExpenses.id, templateId), isNull(recurringExpenses.deletedAt))),
    // Occurrences dropped when the recurrence ended are removed for good so they can be generated again.
    // While it continues, deleted ones are skipped months (or a first-charge gap) and must stay deleted.
    ...(current.recurrenceContinues
      ? []
      : [
          db
            .delete(expenses)
            .where(
              and(eq(expenses.recurringExpenseId, templateId), gt(expenses.recurrenceMonth, month), sql`${expenses.deletedAt} is not null`),
            ),
        ]),
    // Paid occurrences keep their amount, but get the new name, category, card and person.
    db
      .update(expenses)
      .set({
        description: fields.description,
        categoryId: fields.categoryId,
        paymentMethod: fields.paymentMethod,
        accountId: fields.accountId,
        memberId: fields.memberId,
      })
      .where(and(eq(expenses.recurringExpenseId, templateId), gt(expenses.recurrenceMonth, month), isNull(expenses.deletedAt))),
    db
      .update(expenses)
      .set({ amountCents: fields.amountCents })
      .where(
        and(
          eq(expenses.recurringExpenseId, templateId),
          gt(expenses.recurrenceMonth, month),
          eq(expenses.paid, false),
          isNull(expenses.deletedAt),
        ),
      ),
  ]);
}

// A plain expense becomes installment 1 of a new plan (keeping its id); the others follow monthly.
async function convertToInstallments(
  hid: string,
  id: string,
  fields: Omit<ExpenseUpdate, 'applyToFuture' | 'recurring' | 'installments' | 'firstAmountCents' | 'nextOn'>,
  count: number,
): Promise<void> {
  const db = getDb();
  const planId = crypto.randomUUID();
  const closingDay = await closingDayOf(hid, fields.accountId);
  const purchaseMonth = monthOf(fields.spentOn);
  const day = Number(fields.spentOn.slice(8));
  const parts = splitInstallments(fields.amountCents, count);
  const common = {
    householdId: hid,
    description: fields.description,
    categoryId: fields.categoryId,
    paymentMethod: fields.paymentMethod,
    accountId: fields.accountId,
    memberId: fields.memberId,
  };
  const rows = parts.slice(1).map((amountCents, i) => {
    const spentOn = dateInMonth(addMonths(purchaseMonth, i + 1), day);
    return {
      ...common,
      amountCents,
      spentOn,
      billingMonth: billingMonth(spentOn, fields.paymentMethod, closingDay),
      paid: false,
      source: 'parcela' as const,
      installmentPlanId: planId,
      installmentNumber: i + 2,
    };
  });
  await db.batch([
    db.insert(installmentPlans).values({
      id: planId,
      ...common,
      totalCents: fields.amountCents,
      installmentsCount: count,
      purchasedOn: fields.spentOn,
    }),
    db
      .update(expenses)
      .set({
        ...fields,
        amountCents: parts[0],
        billingMonth: billingMonth(fields.spentOn, fields.paymentMethod, closingDay),
        installmentPlanId: planId,
        installmentNumber: 1,
      })
      .where(eq(expenses.id, id)),
    db.insert(expenses).values(rows),
  ]);
}

// Ends the template at the end of `month` and removes the occurrences after it.
async function endRecurrence(templateId: string, month: string): Promise<void> {
  const db = getDb();
  await db.batch([
    db.update(recurringExpenses).set({ endsOn: monthEnd(monthOf(month)) }).where(eq(recurringExpenses.id, templateId)),
    db
      .update(expenses)
      .set({ deletedAt: new Date() })
      .where(and(eq(expenses.recurringExpenseId, templateId), gt(expenses.recurrenceMonth, month), isNull(expenses.deletedAt))),
  ]);
}

export async function deleteExpense(hid: string, id: string): Promise<void> {
  await getExpense(hid, id);
  await getDb().update(expenses).set({ deletedAt: new Date() }).where(and(eq(expenses.id, id), eq(expenses.householdId, hid)));
}

export async function stopRecurringExpense(hid: string, id: string): Promise<void> {
  const current = await getExpense(hid, id);
  if (!current.recurringExpenseId) throw new StatusError(400, 'Este gasto não é recorrente');
  await endRecurrence(current.recurringExpenseId, monthStart(monthOf(current.spentOn)));
}

export async function getIncome(hid: string, id: string): Promise<Income> {
  const [row] = await getDb()
    .select(incomeColumns)
    .from(incomes)
    .leftJoin(recurringIncomes, eq(recurringIncomes.id, incomes.recurringIncomeId))
    .where(and(eq(incomes.id, id), eq(incomes.householdId, hid), isNull(incomes.deletedAt)));
  return row ? toIncome(row) : notFound();
}

export async function createIncome(input: IncomeInput, me: Me): Promise<{ id: string }> {
  const db = getDb();
  const id = crypto.randomUUID();
  const month = monthOf(input.receivedOn);
  const fields = {
    id,
    householdId: me.householdId,
    description: input.description,
    amountCents: input.amountCents,
    receivedOn: input.receivedOn,
    memberId: input.memberId,
    createdByMemberId: me.id,
  };
  if (input.recurring) {
    const recurringId = crypto.randomUUID();
    await db.batch([
      db.insert(recurringIncomes).values({
        id: recurringId,
        householdId: me.householdId,
        description: input.description,
        amountCents: input.amountCents,
        dayOfMonth: Number(input.receivedOn.slice(8)),
        memberId: input.memberId,
        startsOn: monthStart(month),
      }),
      db.insert(incomes).values({
        ...fields,
        source: 'recorrente',
        recurringIncomeId: recurringId,
        recurrenceMonth: monthStart(month),
      }),
    ]);
  } else {
    await db.insert(incomes).values(fields);
  }
  return { id };
}

export type IncomeUpdate = IncomeInput & { applyToFuture?: boolean };

export async function updateIncome(hid: string, id: string, input: IncomeUpdate): Promise<void> {
  const db = getDb();
  const current = await getIncome(hid, id);
  const { applyToFuture, recurring, ...fields } = input;

  if (recurring && !current.recurringIncomeId) {
    // Turn this income into the first occurrence of a new monthly template.
    const recurringId = crypto.randomUUID();
    const month = monthStart(monthOf(fields.receivedOn));
    await db.batch([
      db.insert(recurringIncomes).values({
        id: recurringId,
        householdId: hid,
        description: fields.description,
        amountCents: fields.amountCents,
        dayOfMonth: Number(fields.receivedOn.slice(8)),
        memberId: fields.memberId,
        startsOn: month,
      }),
      db.update(incomes).set({ ...fields, recurringIncomeId: recurringId, recurrenceMonth: month }).where(eq(incomes.id, id)),
    ]);
    return;
  }
  await db.update(incomes).set(fields).where(eq(incomes.id, id));

  // `recurring` is the recurrence's state: off ends it here, on restarts an ended one from this month.
  // An edit stays in this month unless applyToFuture, since pay can differ from month to month.
  const templateId = current.recurringIncomeId;
  if (!templateId) return;
  const month = monthStart(monthOf(current.receivedOn));
  if (recurring === false) {
    if (current.recurrenceContinues) await endIncomeRecurrence(templateId, month);
    return;
  }
  const restart = recurring === true && !current.recurrenceContinues;
  if (!restart && !(applyToFuture && current.recurrenceContinues)) return;
  await db.batch([
    db
      .update(recurringIncomes)
      .set({
        description: fields.description,
        amountCents: fields.amountCents,
        dayOfMonth: Number(fields.receivedOn.slice(8)),
        memberId: fields.memberId,
        ...(restart && { active: true, endsOn: null }),
      })
      .where(and(eq(recurringIncomes.id, templateId), isNull(recurringIncomes.deletedAt))),
    // Occurrences dropped when the recurrence ended are removed for good so they can be generated again.
    // While it continues, deleted ones are skipped months and must stay deleted.
    ...(restart
      ? [
          db
            .delete(incomes)
            .where(and(eq(incomes.recurringIncomeId, templateId), gt(incomes.recurrenceMonth, month), sql`${incomes.deletedAt} is not null`)),
        ]
      : []),
    db
      .update(incomes)
      .set({ description: fields.description, amountCents: fields.amountCents, memberId: fields.memberId })
      .where(and(eq(incomes.recurringIncomeId, templateId), gt(incomes.recurrenceMonth, month), isNull(incomes.deletedAt))),
  ]);
}

// Ends the template at the end of `month` and removes the occurrences after it.
async function endIncomeRecurrence(templateId: string, month: string): Promise<void> {
  const db = getDb();
  await db.batch([
    db.update(recurringIncomes).set({ endsOn: monthEnd(monthOf(month)) }).where(eq(recurringIncomes.id, templateId)),
    db
      .update(incomes)
      .set({ deletedAt: new Date() })
      .where(and(eq(incomes.recurringIncomeId, templateId), gt(incomes.recurrenceMonth, month), isNull(incomes.deletedAt))),
  ]);
}

export async function deleteIncome(hid: string, id: string): Promise<void> {
  await getIncome(hid, id);
  await getDb().update(incomes).set({ deletedAt: new Date() }).where(and(eq(incomes.id, id), eq(incomes.householdId, hid)));
}

export async function stopRecurringIncome(hid: string, id: string): Promise<void> {
  const current = await getIncome(hid, id);
  if (!current.recurringIncomeId) throw new StatusError(400, 'Esta entrada não é recorrente');
  await endIncomeRecurrence(current.recurringIncomeId, monthStart(monthOf(current.receivedOn)));
}

// Everything invested up to the end of `month`. Recurring occurrences only exist for months that were
// opened, so this adds the months of each live template that have no row yet (a deleted occurrence
// still has its row, so it is not counted). Nothing is written: the other recurrences of those months
// are not generated either, and writing these would skew the carried-over balance.
function investedTotalQueries(hid: string, month: string) {
  const db = getDb();
  const end = monthEnd(month);
  return [
    db
      .select({ total: sql<string>`coalesce(sum(${investments.amountCents}), 0)` })
      .from(investments)
      .where(and(eq(investments.householdId, hid), isNull(investments.deletedAt), lte(investments.investedOn, end))),
    db
      .select({
        id: recurringInvestments.id,
        amountCents: recurringInvestments.amountCents,
        startsOn: recurringInvestments.startsOn,
        endsOn: recurringInvestments.endsOn,
      })
      .from(recurringInvestments)
      .where(
        and(
          eq(recurringInvestments.householdId, hid),
          eq(recurringInvestments.active, true),
          isNull(recurringInvestments.deletedAt),
          lte(recurringInvestments.startsOn, end),
        ),
      ),
    db
      .select({ templateId: investments.recurringInvestmentId, month: investments.recurrenceMonth })
      .from(investments)
      .where(and(eq(investments.householdId, hid), sql`${investments.recurringInvestmentId} is not null`, lte(investments.recurrenceMonth, end))),
  ] as const;
}

function investedTotal(
  month: string,
  total: { total: string }[],
  templates: { id: string; amountCents: number; startsOn: string; endsOn: string | null }[],
  occurrences: { templateId: string | null; month: string | null }[],
): number {
  const end = monthEnd(month);
  const existing = new Set(occurrences.map((o) => `${o.templateId}:${o.month}`));
  let pendingCents = 0;
  for (const t of templates) {
    const last = t.endsOn && t.endsOn < end ? monthOf(t.endsOn) : month;
    for (let m = monthOf(t.startsOn); m <= last; m = addMonths(m, 1)) {
      if (!existing.has(`${t.id}:${monthStart(m)}`)) pendingCents += t.amountCents;
    }
  }
  return Number(total[0].total) + pendingCents;
}

export async function listInvestments(hid: string, month: string): Promise<InvestmentsMonth> {
  await ensureRecurring(hid, month);
  const db = getDb();
  const [moved, rows, total, templates, occurrences] = await db.batch([
    db
      .select({
        id: movements.id,
        memberId: bankConnections.memberId,
        type: movements.type,
        kind: movements.kind,
        name: movements.name,
        code: movements.code,
        amountCents: movements.amountCents,
        quantity: movements.quantity,
        movedOn: movements.movedOn,
      })
      .from(movements)
      .innerJoin(bankConnections, eq(bankConnections.id, movements.connectionId))
      .where(
        and(
          eq(movements.householdId, hid),
          // Outside the portfolio, fixed income is money put aside.
          or(eq(bankConnections.inPortfolio, true), notInArray(movements.kind, FIXED_INCOME)),
          gte(movements.movedOn, monthStart(month)),
          lte(movements.movedOn, monthEnd(month)),
        ),
      )
      .orderBy(desc(movements.movedOn), asc(movements.name)),
    selectInvestments()
      .where(
        and(
          eq(investments.householdId, hid),
          isNull(investments.deletedAt),
          gte(investments.investedOn, monthStart(month)),
          lte(investments.investedOn, monthEnd(month)),
        ),
      )
      .orderBy(desc(investments.investedOn), desc(investments.createdAt)),
    ...investedTotalQueries(hid, month),
  ]);
  return {
    investments: rows.map(toInvestment),
    movements: moved,
    monthCents: rows.reduce((sum, r) => sum + r.amountCents, 0),
    totalCents: investedTotal(month, total, templates, occurrences),
  };
}

export async function getInvestment(hid: string, id: string): Promise<Investment> {
  const [row] = await selectInvestments().where(
    and(eq(investments.id, id), eq(investments.householdId, hid), isNull(investments.deletedAt)),
  );
  return row ? toInvestment(row) : notFound();
}

export async function createInvestment(input: InvestmentInput, me: Me): Promise<{ id: string }> {
  const db = getDb();
  const { recurring, ...fields } = input;
  const id = crypto.randomUUID();
  const values = { ...fields, id, householdId: me.householdId, createdByMemberId: me.id };
  if (!recurring) {
    await db.insert(investments).values(values);
    return { id };
  }
  const recurringId = crypto.randomUUID();
  const month = monthStart(monthOf(fields.investedOn));
  await db.batch([
    db.insert(recurringInvestments).values({
      id: recurringId,
      householdId: me.householdId,
      description: fields.description,
      amountCents: fields.amountCents,
      dayOfMonth: Number(fields.investedOn.slice(8)),
      memberId: fields.memberId,
      startsOn: month,
    }),
    db.insert(investments).values({ ...values, recurringInvestmentId: recurringId, recurrenceMonth: month }),
  ]);
  return { id };
}

export type InvestmentUpdate = InvestmentInput & { applyToFuture?: boolean };

export async function updateInvestment(hid: string, id: string, input: InvestmentUpdate): Promise<void> {
  const db = getDb();
  const current = await getInvestment(hid, id);
  const { applyToFuture, recurring, ...fields } = input;

  if (recurring && !current.recurringInvestmentId) {
    // Turn this investment into the first occurrence of a new monthly template.
    const recurringId = crypto.randomUUID();
    const month = monthStart(monthOf(fields.investedOn));
    await db.batch([
      db.insert(recurringInvestments).values({
        id: recurringId,
        householdId: hid,
        description: fields.description,
        amountCents: fields.amountCents,
        dayOfMonth: Number(fields.investedOn.slice(8)),
        memberId: fields.memberId,
        startsOn: month,
      }),
      db.update(investments).set({ ...fields, recurringInvestmentId: recurringId, recurrenceMonth: month }).where(eq(investments.id, id)),
    ]);
    return;
  }
  await db.update(investments).set(fields).where(eq(investments.id, id));

  // The toggle is the recurrence's state: on keeps (or restarts) it from this month, off ends it here.
  const templateId = current.recurringInvestmentId;
  if (!templateId || applyToFuture === undefined) return;
  const month = monthStart(monthOf(current.investedOn));
  if (!applyToFuture) {
    if (current.recurrenceContinues) await endInvestmentRecurrence(templateId, month);
    return;
  }
  await db.batch([
    db
      .update(recurringInvestments)
      .set({
        description: fields.description,
        amountCents: fields.amountCents,
        dayOfMonth: Number(fields.investedOn.slice(8)),
        memberId: fields.memberId,
        ...(!current.recurrenceContinues && { active: true, endsOn: null }),
      })
      .where(and(eq(recurringInvestments.id, templateId), isNull(recurringInvestments.deletedAt))),
    // Occurrences dropped when the recurrence ended are removed for good so they can be generated again.
    ...(current.recurrenceContinues
      ? []
      : [
          db
            .delete(investments)
            .where(
              and(
                eq(investments.recurringInvestmentId, templateId),
                gt(investments.recurrenceMonth, month),
                sql`${investments.deletedAt} is not null`,
              ),
            ),
        ]),
    db
      .update(investments)
      .set({ description: fields.description, amountCents: fields.amountCents, memberId: fields.memberId })
      .where(and(eq(investments.recurringInvestmentId, templateId), gt(investments.recurrenceMonth, month), isNull(investments.deletedAt))),
  ]);
}

// Ends the template at the end of `month` and removes the occurrences after it.
async function endInvestmentRecurrence(templateId: string, month: string): Promise<void> {
  const db = getDb();
  await db.batch([
    db.update(recurringInvestments).set({ endsOn: monthEnd(monthOf(month)) }).where(eq(recurringInvestments.id, templateId)),
    db
      .update(investments)
      .set({ deletedAt: new Date() })
      .where(and(eq(investments.recurringInvestmentId, templateId), gt(investments.recurrenceMonth, month), isNull(investments.deletedAt))),
  ]);
}

export async function deleteInvestment(hid: string, id: string): Promise<void> {
  const rows = await getDb()
    .update(investments)
    .set({ deletedAt: new Date() })
    .where(and(eq(investments.id, id), eq(investments.householdId, hid), isNull(investments.deletedAt)))
    .returning({ id: investments.id });
  if (!rows.length) notFound();
}

export async function stopRecurringInvestment(hid: string, id: string): Promise<void> {
  const current = await getInvestment(hid, id);
  if (!current.recurringInvestmentId) throw new StatusError(400, 'Este investimento não é recorrente');
  await endInvestmentRecurrence(current.recurringInvestmentId, monthStart(monthOf(current.investedOn)));
}

export async function getPlan(hid: string, id: string): Promise<InstallmentPlan> {
  const db = getDb();
  const [plan] = await db
    .select()
    .from(installmentPlans)
    .where(and(eq(installmentPlans.id, id), eq(installmentPlans.householdId, hid)));
  if (!plan) notFound();
  const rows = await db
    .select({
      id: expenses.id,
      number: expenses.installmentNumber,
      amountCents: expenses.amountCents,
      spentOn: expenses.spentOn,
      billingMonth: expenses.billingMonth,
      paid: expenses.paid,
      deletedAt: expenses.deletedAt,
    })
    .from(expenses)
    .where(eq(expenses.installmentPlanId, id))
    .orderBy(asc(expenses.installmentNumber));
  // Settling soft deletes the later installments: they leave the entries but stay in the plan.
  const lastLive = rows.reduce((max, i) => (i.deletedAt ? max : Math.max(max, i.number ?? 0)), 0);
  const installments = rows
    .map(({ deletedAt, ...i }) => ({ ...i, settled: Boolean(plan.settledOn && deletedAt && (i.number ?? 0) > lastLive), deletedAt }))
    .filter((i) => i.settled || !i.deletedAt)
    .map(({ deletedAt, ...i }) => i);
  return {
    id: plan.id,
    description: plan.description,
    totalCents: plan.totalCents,
    installmentsCount: plan.installmentsCount,
    purchasedOn: plan.purchasedOn,
    settledOn: plan.settledOn,
    categoryId: plan.categoryId,
    paymentMethod: plan.paymentMethod,
    accountId: plan.accountId,
    memberId: plan.memberId,
    installments: installments.map((i) => ({ ...i, number: i.number ?? 0 })),
  };
}

export async function settlePlan(hid: string, id: string, lastNumber: number): Promise<void> {
  const plan = await getPlan(hid, id);
  if (plan.settledOn) throw new StatusError(400, 'Parcelamento já quitado');
  if (lastNumber < 1 || lastNumber > plan.installmentsCount) {
    throw new StatusError(400, 'Parcela inválida');
  }
  const settling = plan.installments.find((i) => i.number === lastNumber);
  if (!settling) throw new StatusError(400, 'Parcela inválida');
  // The payoff is paid along with the settling installment, so it is added to its amount.
  // Installments already marked as paid were counted in their own month.
  const payoffCents = plan.installments
    .filter((i) => i.number > lastNumber && !i.paid)
    .reduce((sum, i) => sum + i.amountCents, 0);
  const db = getDb();
  await db.batch([
    db
      .update(expenses)
      .set({ deletedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(expenses.installmentPlanId, id), gt(expenses.installmentNumber, lastNumber), isNull(expenses.deletedAt))),
    db
      .update(expenses)
      .set({ amountCents: settling.amountCents + payoffCents, updatedAt: new Date() })
      .where(eq(expenses.id, settling.id)),
    db
      .update(installmentPlans)
      .set({ settledOn: today() })
      .where(eq(installmentPlans.id, id)),
  ]);
}

export async function unsettlePlan(hid: string, id: string): Promise<void> {
  const plan = await getPlan(hid, id);
  if (!plan.settledOn) throw new StatusError(400, 'Parcelamento não está quitado');
  const restored = plan.installments.filter((i) => i.settled);
  const settling = plan.installments.filter((i) => !i.settled).at(-1);
  // Plans settled before the installments were soft deleted have nothing left to restore.
  if (!restored.length || !settling) throw new StatusError(400, 'Não há parcelas para restaurar');
  // Takes back what settling added: the restored installments that were not already paid.
  const payoffCents = restored.filter((i) => !i.paid).reduce((sum, i) => sum + i.amountCents, 0);
  const amountCents = settling.amountCents - payoffCents;
  if (amountCents <= 0) {
    throw new StatusError(400, `O valor da parcela ${settling.number} foi alterado. Ajuste antes de desquitar`);
  }
  const db = getDb();
  await db.batch([
    db
      .update(expenses)
      .set({ deletedAt: null, updatedAt: new Date() })
      .where(
        inArray(
          expenses.id,
          restored.map((i) => i.id),
        ),
      ),
    db.update(expenses).set({ amountCents, updatedAt: new Date() }).where(eq(expenses.id, settling.id)),
    // The plan may have been edited while settled, which only reaches the installments that were left.
    db
      .update(expenses)
      .set({
        description: plan.description,
        categoryId: plan.categoryId,
        paymentMethod: plan.paymentMethod,
        accountId: plan.accountId,
        memberId: plan.memberId,
      })
      .where(and(eq(expenses.installmentPlanId, id), isNull(expenses.deletedAt))),
    db.update(installmentPlans).set({ settledOn: null }).where(eq(installmentPlans.id, id)),
  ]);
}

function sorted(items: Breakdown[]): Breakdown[] {
  return items.sort((a, b) => b.cents - a.cents);
}

const METHOD_LABELS: Record<string, string> = { pix: 'Pix', debito: 'Débito', credito: 'Crédito', dinheiro: 'Dinheiro' };

export async function dashboard(hid: string, month: string): Promise<Dashboard> {
  await ensureRecurring(hid, month);
  const db = getDb();
  const start = monthStart(month);
  const end = monthEnd(month);
  const inMonth = and(eq(expenses.householdId, hid), isNull(expenses.deletedAt), eq(expenses.billingMonth, start));
  const total = sql<string>`coalesce(sum(${expenses.amountCents}), 0)`;
  const [
    expenseTotals,
    incomeTotals,
    investmentTotals,
    expensesBefore,
    incomesBefore,
    investmentsBefore,
    byCategory,
    byAccount,
    byMethod,
    goalRows,
    categoryRows,
    accountRows,
  ] = await db.batch([
    db
      .select({ total, paid: sql<string>`coalesce(sum(${expenses.amountCents}) filter (where ${expenses.paid}), 0)` })
      .from(expenses)
      .where(inMonth),
    db
      .select({ total: sql<string>`coalesce(sum(${incomes.amountCents}), 0)` })
      .from(incomes)
      .where(and(eq(incomes.householdId, hid), isNull(incomes.deletedAt), gte(incomes.receivedOn, start), lte(incomes.receivedOn, end))),
    db
      .select({ total: sql<string>`coalesce(sum(${investments.amountCents}), 0)` })
      .from(investments)
      .where(
        and(eq(investments.householdId, hid), isNull(investments.deletedAt), gte(investments.investedOn, start), lte(investments.investedOn, end)),
      ),
    ...carryQueries(hid, month),
    db.select({ key: expenses.categoryId, cents: total }).from(expenses).where(inMonth).groupBy(expenses.categoryId),
    db.select({ key: expenses.accountId, cents: total }).from(expenses).where(inMonth).groupBy(expenses.accountId),
    db.select({ key: expenses.paymentMethod, cents: total }).from(expenses).where(inMonth).groupBy(expenses.paymentMethod),
    goalsQuery(hid, month),
    db
      .select({ id: categories.id, name: categories.name, archivedAt: categories.archivedAt })
      .from(categories)
      .where(eq(categories.householdId, hid)),
    db.select({ id: accounts.id, name: accounts.name }).from(accounts).where(eq(accounts.householdId, hid)),
  ]);

  const goals = toGoalMap(goalRows);
  const categoryNames = new Map(categoryRows.map((r) => [r.id, r.name]));
  const archived = new Set(categoryRows.filter((r) => r.archivedAt).map((r) => r.id));
  const accountNames = new Map(accountRows.map((r) => [r.id, r.name]));
  const incomesCents = Number(incomeTotals[0].total);
  const expensesCents = Number(expenseTotals[0].total);
  const investmentsCents = Number(investmentTotals[0].total);
  const spentByCategory = new Map(byCategory.map((r) => [r.key, Number(r.cents)]));
  const categoryIds = new Set([...spentByCategory.keys(), ...goals.keys()]);

  return {
    month,
    incomesCents,
    expensesCents,
    paidCents: Number(expenseTotals[0].paid),
    investmentsCents,
    balanceCents: incomesCents - expensesCents - investmentsCents,
    accumulatedCents:
      Number(incomesBefore[0].total) -
      Number(expensesBefore[0].total) -
      Number(investmentsBefore[0].total) +
      incomesCents -
      expensesCents -
      investmentsCents,
    byCategory: sorted(
      [...categoryIds]
        .filter((id) => spentByCategory.has(id) || !archived.has(id))
        .map((id) => ({
          id,
          label: categoryNames.get(id) ?? '?',
          cents: spentByCategory.get(id) ?? 0,
          goalCents: goals.get(id) ?? null,
        })),
    ),
    byAccount: sorted(
      byAccount.map((r) => ({ id: r.key, label: r.key ? (accountNames.get(r.key) ?? '?') : 'Sem cartão', cents: Number(r.cents) })),
    ),
    byMethod: sorted(byMethod.map((r) => ({ id: r.key, label: METHOD_LABELS[r.key] ?? '?', cents: Number(r.cents) }))),
  };
}

export async function setBalanceReset(month: string, reset: boolean, me: Me): Promise<void> {
  const db = getDb();
  if (reset) {
    await db
      .insert(balanceResets)
      .values({ householdId: me.householdId, month: monthStart(month), createdByMemberId: me.id })
      .onConflictDoNothing();
  } else {
    await db.delete(balanceResets).where(and(eq(balanceResets.householdId, me.householdId), eq(balanceResets.month, monthStart(month))));
  }
}

export async function createCategory(hid: string, name: string, goalCents: number | null): Promise<{ id: string }> {
  const db = getDb();
  const id = crypto.randomUUID();
  try {
    if (goalCents === null) {
      await db.insert(categories).values({ id, householdId: hid, name: name.trim() });
    } else {
      await db.batch([
        db.insert(categories).values({ id, householdId: hid, name: name.trim() }),
        db.insert(categoryGoals).values({ householdId: hid, categoryId: id, startsOn: monthStart(monthOf(today())), amountCents: goalCents }),
      ]);
    }
  } catch (error) {
    if (String(error).includes('categories_name_unique')) throw new StatusError(409, 'Já existe essa categoria');
    throw error;
  }
  return { id };
}

export async function updateCategory(
  hid: string,
  id: string,
  changes: { name?: string; covers?: string; archived?: boolean; goalCents?: number | null },
): Promise<void> {
  const db = getDb();
  const [category] = await db
    .select()
    .from(categories)
    .where(and(eq(categories.id, id), eq(categories.householdId, hid)));
  if (!category) notFound();
  if (changes.name !== undefined || changes.covers !== undefined || changes.archived !== undefined) {
    await db
      .update(categories)
      .set({
        ...(changes.name !== undefined && { name: changes.name.trim() }),
        ...(changes.covers !== undefined && { covers: changes.covers || null }),
        ...(changes.archived !== undefined && { archivedAt: changes.archived ? new Date() : null }),
      })
      .where(eq(categories.id, id));
  }
  if (changes.goalCents !== undefined) {
    await db
      .insert(categoryGoals)
      .values({ householdId: hid, categoryId: id, startsOn: monthStart(monthOf(today())), amountCents: changes.goalCents ?? 0 })
      .onConflictDoUpdate({
        target: [categoryGoals.categoryId, categoryGoals.startsOn],
        set: { amountCents: changes.goalCents ?? 0 },
      });
  }
}

export async function createAccount(
  hid: string,
  name: string,
  ownerMemberId: string | null,
  closingDay: number | null,
): Promise<{ id: string }> {
  try {
    const [row] = await getDb()
      .insert(accounts)
      .values({ householdId: hid, name: name.trim(), ownerMemberId, closingDay })
      .returning({ id: accounts.id });
    return row;
  } catch (error) {
    if (String(error).includes('accounts_name_unique')) throw new StatusError(409, 'Já existe esse cartão');
    throw error;
  }
}

// A new closing day applies to expenses entered or edited from now on; past ones keep their month.
export async function updateAccount(hid: string, id: string, changes: { closingDay?: number | null; cardEndings?: string[] }): Promise<void> {
  const rows = await getDb()
    .update(accounts)
    .set(changes)
    .where(and(eq(accounts.id, id), eq(accounts.householdId, hid)))
    .returning({ id: accounts.id });
  if (!rows.length) notFound();
}

export async function assertReferences(
  hid: string,
  input: { categoryId?: string; accountId?: string | null; memberId?: string | null },
) {
  const [row] = await getDb()
    .select({
      category: input.categoryId
        ? sql<number>`(select count(*) from ${categories} where ${categories.id} = ${input.categoryId} and ${categories.householdId} = ${hid})`
        : sql<number>`1`,
      account: input.accountId
        ? sql<number>`(select count(*) from ${accounts} where ${accounts.id} = ${input.accountId} and ${accounts.householdId} = ${hid})`
        : sql<number>`1`,
      member: input.memberId
        ? sql<number>`(select count(*) from ${members} where ${members.id} = ${input.memberId} and ${members.householdId} = ${hid})`
        : sql<number>`1`,
    })
    .from(sql`(select 1) as one`);
  if (!row || [row.category, row.account, row.member].some((n) => Number(n) === 0)) {
    throw new StatusError(400, 'Categoria, cartão ou pessoa inválida');
  }
}

export async function listPlans(hid: string): Promise<PlanSummary[]> {
  const db = getDb();
  const [plans, installments] = await db.batch([
    db.select().from(installmentPlans).where(eq(installmentPlans.householdId, hid)).orderBy(desc(installmentPlans.purchasedOn)),
    db
      .select({
        planId: expenses.installmentPlanId,
        number: expenses.installmentNumber,
        amountCents: expenses.amountCents,
        billingMonth: expenses.billingMonth,
        paid: expenses.paid,
      })
      .from(expenses)
      .where(and(eq(expenses.householdId, hid), sql`${expenses.installmentPlanId} is not null`, isNull(expenses.deletedAt))),
  ]);
  const thisMonth = monthStart(monthOf(today()));
  const byPlan = new Map<string, PlanScheduleItem[]>();
  for (const i of installments) {
    if (!i.planId || i.number === null) continue;
    byPlan.set(i.planId, [...(byPlan.get(i.planId) ?? []), { ...i, number: i.number }]);
  }
  return plans.map((plan) => {
    const items = (byPlan.get(plan.id) ?? []).sort((a, b) => a.number - b.number);
    // The current installment is the latest one already billed (this month or before).
    const currentNumber = items.filter((i) => i.billingMonth <= thisMonth).reduce((max, i) => Math.max(max, i.number), 0);
    const remaining = items.filter((i) => i.number > currentNumber);
    const current = items.find((i) => i.number === currentNumber) ?? items[0];
    return {
      id: plan.id,
      description: plan.description,
      categoryId: plan.categoryId,
      accountId: plan.accountId,
      memberId: plan.memberId,
      paymentMethod: plan.paymentMethod,
      purchasedOn: plan.purchasedOn,
      installmentsCount: plan.installmentsCount,
      currentNumber,
      installmentCents: current?.amountCents ?? 0,
      remainingCents: remaining.reduce((sum, i) => sum + i.amountCents, 0),
      remainingCount: remaining.length,
      settledOn: plan.settledOn,
      schedule: items,
    };
  });
}

// Changes the plan's details and every installment's; the months they are billed in stay as they are.
export async function updatePlan(hid: string, id: string, input: PlanUpdate): Promise<void> {
  const db = getDb();
  const rows = await db
    .update(installmentPlans)
    .set(input)
    .where(and(eq(installmentPlans.id, id), eq(installmentPlans.householdId, hid)))
    .returning({ id: installmentPlans.id });
  if (!rows.length) notFound();
  await db.update(expenses).set(input).where(and(eq(expenses.installmentPlanId, id), isNull(expenses.deletedAt)));
}

// Removes the plan with all its installments (paid ones too); the foreign key cascades.
export async function deletePlan(hid: string, id: string): Promise<void> {
  const rows = await getDb()
    .delete(installmentPlans)
    .where(and(eq(installmentPlans.id, id), eq(installmentPlans.householdId, hid)))
    .returning({ id: installmentPlans.id });
  if (!rows.length) notFound();
}

export async function listRecurring(hid: string): Promise<Recurring[]> {
  const db = getDb();
  const [expenseRows, incomeRows, investmentRows] = await db.batch([
    db.select().from(recurringExpenses).where(and(eq(recurringExpenses.householdId, hid), isNull(recurringExpenses.deletedAt))).orderBy(asc(recurringExpenses.dayOfMonth)),
    db.select().from(recurringIncomes).where(and(eq(recurringIncomes.householdId, hid), isNull(recurringIncomes.deletedAt))).orderBy(asc(recurringIncomes.dayOfMonth)),
    db
      .select()
      .from(recurringInvestments)
      .where(and(eq(recurringInvestments.householdId, hid), isNull(recurringInvestments.deletedAt)))
      .orderBy(asc(recurringInvestments.dayOfMonth)),
  ]);
  return [
    ...expenseRows.map((r) => ({
      id: r.id,
      kind: 'expense' as const,
      description: r.description,
      amountCents: r.amountCents,
      dayOfMonth: r.dayOfMonth,
      categoryId: r.categoryId,
      accountId: r.accountId,
      paymentMethod: r.paymentMethod,
      memberId: r.memberId,
      startsOn: r.startsOn,
      active: r.active && r.endsOn === null,
    })),
    ...[
      ...incomeRows.map((r) => ({ ...r, kind: 'income' as const })),
      ...investmentRows.map((r) => ({ ...r, kind: 'investment' as const })),
    ].map((r) => ({
      id: r.id,
      kind: r.kind,
      description: r.description,
      amountCents: r.amountCents,
      dayOfMonth: r.dayOfMonth,
      categoryId: null,
      accountId: null,
      paymentMethod: null,
      memberId: r.memberId,
      startsOn: r.startsOn,
      active: r.active && r.endsOn === null,
    })),
  ];
}

// A new amount applies from next month on, to unpaid occurrences (this month's keeps its value).
// A new start month removes the generated, unpaid occurrences before it; moving it earlier makes
// the missing months appear when they are opened.
export async function updateRecurring(
  hid: string,
  kind: RecurringKind,
  id: string,
  changes: { amountCents?: number; startsOn?: string },
): Promise<void> {
  const db = getDb();
  const after = monthStart(monthOf(today()));
  const startsOn = changes.startsOn ? monthStart(changes.startsOn) : undefined;
  const set = { ...(changes.amountCents !== undefined && { amountCents: changes.amountCents }), ...(startsOn && { startsOn }) };
  if (!Object.keys(set).length) return;
  if (kind === 'expense') {
    const [row] = await db.update(recurringExpenses).set(set).where(and(eq(recurringExpenses.id, id), eq(recurringExpenses.householdId, hid), isNull(recurringExpenses.deletedAt))).returning({ id: recurringExpenses.id });
    if (!row) notFound();
    if (startsOn) {
      await db
        .delete(expenses)
        .where(
          and(
            eq(expenses.recurringExpenseId, id),
            lt(expenses.recurrenceMonth, startsOn),
            eq(expenses.source, 'recorrente'),
            eq(expenses.paid, false),
          ),
        );
    }
    if (changes.amountCents !== undefined) {
      await db
        .update(expenses)
        .set({ amountCents: changes.amountCents })
        .where(and(eq(expenses.recurringExpenseId, id), gt(expenses.recurrenceMonth, after), eq(expenses.paid, false), isNull(expenses.deletedAt)));
    }
  } else if (kind === 'investment') {
    const [row] = await db
      .update(recurringInvestments)
      .set(set)
      .where(and(eq(recurringInvestments.id, id), eq(recurringInvestments.householdId, hid), isNull(recurringInvestments.deletedAt)))
      .returning({ id: recurringInvestments.id });
    if (!row) notFound();
    if (startsOn) {
      await db.delete(investments).where(and(eq(investments.recurringInvestmentId, id), lt(investments.recurrenceMonth, startsOn)));
    }
    if (changes.amountCents !== undefined) {
      await db
        .update(investments)
        .set({ amountCents: changes.amountCents })
        .where(and(eq(investments.recurringInvestmentId, id), gt(investments.recurrenceMonth, after), isNull(investments.deletedAt)));
    }
  } else {
    const [row] = await db.update(recurringIncomes).set(set).where(and(eq(recurringIncomes.id, id), eq(recurringIncomes.householdId, hid), isNull(recurringIncomes.deletedAt))).returning({ id: recurringIncomes.id });
    if (!row) notFound();
    if (startsOn) {
      await db
        .delete(incomes)
        .where(and(eq(incomes.recurringIncomeId, id), lt(incomes.recurrenceMonth, startsOn), eq(incomes.source, 'recorrente')));
    }
    if (changes.amountCents !== undefined) {
      await db
        .update(incomes)
        .set({ amountCents: changes.amountCents })
        .where(and(eq(incomes.recurringIncomeId, id), gt(incomes.recurrenceMonth, after), isNull(incomes.deletedAt)));
    }
  }
}

export async function setRecurringActive(hid: string, kind: RecurringKind, id: string, active: boolean): Promise<void> {
  const db = getDb();
  const month = monthOf(today());
  const endsOn = active ? null : monthEnd(month);
  if (kind === 'expense') {
    const [row] = await db
      .update(recurringExpenses)
      .set({ active: true, endsOn })
      .where(and(eq(recurringExpenses.id, id), eq(recurringExpenses.householdId, hid), isNull(recurringExpenses.deletedAt)))
      .returning({ id: recurringExpenses.id });
    if (!row) notFound();
    if (!active) {
      await db
        .update(expenses)
        .set({ deletedAt: new Date() })
        .where(and(eq(expenses.recurringExpenseId, id), gt(expenses.recurrenceMonth, monthStart(month)), isNull(expenses.deletedAt)));
    }
  } else if (kind === 'investment') {
    const [row] = await db
      .update(recurringInvestments)
      .set({ active: true, endsOn })
      .where(and(eq(recurringInvestments.id, id), eq(recurringInvestments.householdId, hid), isNull(recurringInvestments.deletedAt)))
      .returning({ id: recurringInvestments.id });
    if (!row) notFound();
    if (!active) {
      await db
        .update(investments)
        .set({ deletedAt: new Date() })
        .where(and(eq(investments.recurringInvestmentId, id), gt(investments.recurrenceMonth, monthStart(month)), isNull(investments.deletedAt)));
    }
  } else {
    const [row] = await db
      .update(recurringIncomes)
      .set({ active: true, endsOn })
      .where(and(eq(recurringIncomes.id, id), eq(recurringIncomes.householdId, hid), isNull(recurringIncomes.deletedAt)))
      .returning({ id: recurringIncomes.id });
    if (!row) notFound();
    if (!active) {
      await db
        .update(incomes)
        .set({ deletedAt: new Date() })
        .where(and(eq(incomes.recurringIncomeId, id), gt(incomes.recurrenceMonth, monthStart(month)), isNull(incomes.deletedAt)));
    }
  }
}

// Soft-deletes the template and its entries from this month on, so it leaves the list and is never
// generated again. Paid entries and earlier months stay as history.
export async function deleteRecurring(hid: string, kind: RecurringKind, id: string): Promise<void> {
  const db = getDb();
  const from = monthStart(monthOf(today()));
  const now = new Date();
  if (kind === 'expense') {
    const [row] = await db
      .update(recurringExpenses)
      .set({ active: false, deletedAt: now })
      .where(and(eq(recurringExpenses.id, id), eq(recurringExpenses.householdId, hid), isNull(recurringExpenses.deletedAt)))
      .returning({ id: recurringExpenses.id });
    if (!row) notFound();
    await db
      .update(expenses)
      .set({ deletedAt: now })
      .where(
        and(
          eq(expenses.recurringExpenseId, id),
          eq(expenses.householdId, hid),
          gte(expenses.recurrenceMonth, from),
          eq(expenses.paid, false),
          isNull(expenses.deletedAt),
        ),
      );
  } else if (kind === 'investment') {
    const [row] = await db
      .update(recurringInvestments)
      .set({ active: false, deletedAt: now })
      .where(and(eq(recurringInvestments.id, id), eq(recurringInvestments.householdId, hid), isNull(recurringInvestments.deletedAt)))
      .returning({ id: recurringInvestments.id });
    if (!row) notFound();
    await db
      .update(investments)
      .set({ deletedAt: now })
      .where(
        and(
          eq(investments.recurringInvestmentId, id),
          eq(investments.householdId, hid),
          gte(investments.recurrenceMonth, from),
          isNull(investments.deletedAt),
        ),
      );
  } else {
    const [row] = await db
      .update(recurringIncomes)
      .set({ active: false, deletedAt: now })
      .where(and(eq(recurringIncomes.id, id), eq(recurringIncomes.householdId, hid), isNull(recurringIncomes.deletedAt)))
      .returning({ id: recurringIncomes.id });
    if (!row) notFound();
    await db
      .update(incomes)
      .set({ deletedAt: now })
      .where(
        and(
          eq(incomes.recurringIncomeId, id),
          eq(incomes.householdId, hid),
          gte(incomes.recurrenceMonth, from),
          isNull(incomes.deletedAt),
        ),
      );
  }
}

export async function setPaid(hid: string, ids: string[], paid: boolean): Promise<number> {
  const rows = await getDb()
    .update(expenses)
    .set({ paid })
    .where(and(inArray(expenses.id, ids), eq(expenses.householdId, hid), isNull(expenses.deletedAt)))
    .returning({ id: expenses.id });
  return rows.length;
}
