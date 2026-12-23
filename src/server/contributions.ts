import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';

import { balanceResets, bankConnections, contributionGoals, holdings, investments, movements } from '@/db/schema';
import { addMonths, monthEnd, monthOf, monthStart, today } from '@/shared/dates';
import { type Contribution, type ContributionGoal, type Contributions, FIXED_INCOME, type HoldingKind, type Investment, isFixedIncome } from '@/shared/types';

import { getDb } from './db';

// What counts as money invested: purchases, less what was sold or redeemed. Income and transfers between banks do not.
const PUT_IN = 'BUY';
const COUNTED = [PUT_IN, 'SELL', 'AMORTIZATION'];
// Savings boxes are split in units of one cent, and a bond is worth one real or more.
const BOND_UNIT_REAIS = 0.1;

const signed = sql<number>`case when ${movements.type} = ${PUT_IN} then ${movements.amountCents} else -${movements.amountCents} end`;

// Outside the portfolio, fixed income only counts when it is a bond, and not money put aside.
const counted = (hid: string) =>
  and(
    eq(movements.householdId, hid),
    inArray(movements.type, COUNTED),
    isNotNull(movements.amountCents),
    or(
      eq(bankConnections.inPortfolio, true),
      notInArray(movements.kind, FIXED_INCOME),
      sql`${movements.amountCents} / 100.0 / nullif(${movements.quantity}, 0) > ${BOND_UNIT_REAIS}`,
    ),
    // Months before the first goal stay as they were typed.
    gte(movements.movedOn, sql`(select min(${contributionGoals.startsOn}) from ${contributionGoals} where ${contributionGoals.householdId} = ${hid})`),
  );

export function contributionQueries(hid: string, month: string) {
  const db = getDb();
  const start = monthStart(month);
  const end = monthEnd(month);
  const bankMonth = sql<string>`to_char(${movements.movedOn}, 'YYYY-MM')`;
  const typedMonth = sql<string>`to_char(${investments.investedOn}, 'YYYY-MM')`;
  const typedRecurring = sql<boolean>`${investments.recurringInvestmentId} is not null`;
  return [
    db
      .select({
        id: movements.id,
        kind: movements.kind,
        name: movements.name,
        cents: signed,
        date: movements.movedOn,
        bank: bankConnections.name,
        memberId: bankConnections.memberId,
      })
      .from(movements)
      .innerJoin(bankConnections, eq(bankConnections.id, movements.connectionId))
      .where(and(counted(hid), gte(movements.movedOn, start), lte(movements.movedOn, end)))
      .orderBy(desc(movements.movedOn), asc(movements.name)),
    db
      .select({ month: bankMonth, memberId: bankConnections.memberId, cents: sql<string>`sum(${signed})` })
      .from(movements)
      .innerJoin(bankConnections, eq(bankConnections.id, movements.connectionId))
      .where(and(counted(hid), lte(movements.movedOn, end)))
      .groupBy(bankMonth, bankConnections.memberId),
    db
      .select({ month: typedMonth, memberId: investments.memberId, recurring: typedRecurring, cents: sql<string>`sum(${investments.amountCents})` })
      .from(investments)
      .where(and(eq(investments.householdId, hid), isNull(investments.deletedAt), lte(investments.investedOn, end)))
      .groupBy(typedMonth, investments.memberId, typedRecurring),
    db
      .select({ startsOn: contributionGoals.startsOn, fixedCents: contributionGoals.fixedCents, variableCents: contributionGoals.variableCents })
      .from(contributionGoals)
      .where(and(eq(contributionGoals.householdId, hid), lte(contributionGoals.startsOn, start)))
      .orderBy(desc(contributionGoals.startsOn)),
    db
      .select({ month: sql<string | null>`max(${balanceResets.month})::text` })
      .from(balanceResets)
      .where(and(eq(balanceResets.householdId, hid), lt(balanceResets.month, start))),
    db
      .select({ cents: sql<string | null>`sum(${holdings.valueCents})` })
      .from(holdings)
      .innerJoin(bankConnections, eq(bankConnections.id, holdings.connectionId))
      .where(and(eq(holdings.householdId, hid), eq(bankConnections.inPortfolio, true))),
  ] as const;
}

type MonthTotal = { month: string; memberId: string | null; cents: string };
// What `contributionQueries` answer, in the same order.
type Rows = [
  { id: string; kind: HoldingKind; name: string; cents: number; date: string; bank: string; memberId: string }[],
  MonthTotal[],
  (MonthTotal & { recurring: boolean })[],
  (ContributionGoal & { startsOn: string })[],
  { month: string | null }[],
  { cents: string | null }[],
];

const sumOf = (rows: { cents: string }[]) => rows.reduce((sum, r) => sum + Number(r.cents), 0);

// `carryCents`: what the banks take from the balance of the months before, besides what was typed.
// `aheadCents`: what the recurrences still expect from the current month up to this one.
// The goal never touches the balance: only what was invested, or is expected by a recurrence, leaves it.
export function toContributions(
  month: string,
  typed: Investment[],
  rows: Rows,
): Contributions & { carryCents: number; aheadCents: number } {
  const [moved, bankMonths, typedMonths, goals, resets, [held]] = rows;
  const current = monthOf(today());
  const bankIn = (m: string) => bankMonths.filter((r) => r.month === m);
  const typedIn = (m: string) => typedMonths.filter((r) => r.month === m);
  // A recurrence is what the person expects to invest: their purchases at the bank take its place instead of adding
  // to it. In a closed month nothing is expected anymore, unless the bank shows no purchase at all, as when the money
  // went to a place that is not connected.
  const expectedIn = (m: string) => {
    const recurring = typedIn(m).filter((r) => r.recurring);
    const owners = new Set(recurring.map((r) => r.memberId));
    return new Map(
      recurring.map(({ memberId, cents }) => {
        // One of the whole household is covered by whoever has none of their own.
        const bought = bankIn(m)
          .filter((b) => (memberId ? b.memberId === memberId : !owners.has(b.memberId)))
          .reduce((sum, b) => sum + Math.max(0, Number(b.cents)), 0);
        return [memberId, m < current && bought > 0 ? 0 : Math.max(0, Number(cents) - bought)];
      }),
    );
  };
  const expectedCents = (m: string) => [...expectedIn(m).values()].reduce((sum, cents) => sum + cents, 0);
  const doneIn = (m: string) => sumOf(bankIn(m)) + sumOf(typedIn(m).filter((r) => !r.recurring)) + expectedCents(m);

  const reset = resets[0]?.month ? monthOf(resets[0].month) : '';
  let carryCents = 0;
  for (const m of new Set(bankMonths.map((r) => r.month))) if (m > reset && m < month) carryCents += doneIn(m) - sumOf(typedIn(m));
  let aheadCents = 0;
  for (let m = current; m <= month; m = addMonths(m, 1)) aheadCents += expectedCents(m);

  // An order can be filled in parts, which come as one purchase each.
  const items = new Map<string, Contribution>();
  for (const { id, kind, name, cents, date, bank: from, memberId } of moved) {
    const amountCents = Number(cents);
    const key = JSON.stringify([name, date, from, memberId, amountCents < 0]);
    const same = items.get(key);
    if (same) same.amountCents += amountCents;
    else items.set(key, { id, group: isFixedIncome(kind) ? 'fixo' : 'variavel', description: name, amountCents, date, memberId, bank: from, recurring: false });
  }
  // What the bank already covered comes off the recurrences, the earliest first.
  const covered = expectedIn(month);
  for (const [memberId, left] of covered) {
    covered.set(memberId, sumOf(typedIn(month).filter((r) => r.recurring && r.memberId === memberId)) - left);
  }
  const typedItems = [...typed]
    .sort((a, b) => a.investedOn.localeCompare(b.investedOn))
    .map((i): Contribution => {
      const recurring = i.recurringInvestmentId !== null;
      const off = recurring ? Math.min(i.amountCents, covered.get(i.memberId) ?? 0) : 0;
      if (off) covered.set(i.memberId, (covered.get(i.memberId) ?? 0) - off);
      return {
        id: i.id,
        group: null,
        description: i.description,
        amountCents: i.amountCents - off,
        date: i.investedOn,
        memberId: i.memberId,
        bank: null,
        recurring,
      };
    })
    .filter((i) => i.amountCents > 0);
  const goal = goals.find((g) => monthOf(g.startsOn) <= month);
  return {
    items: [...typedItems, ...items.values()].sort((a, b) => b.date.localeCompare(a.date)),
    doneCents: doneIn(month),
    goal: goal ? { fixedCents: goal.fixedCents, variableCents: goal.variableCents } : null,
    portfolioCents: held?.cents == null ? null : Number(held.cents),
    carryCents,
    aheadCents,
  };
}

// Valid from this month on: the months already closed keep the goal they had.
export async function setGoal(hid: string, goal: ContributionGoal): Promise<void> {
  await getDb()
    .insert(contributionGoals)
    .values({ householdId: hid, startsOn: monthStart(monthOf(today())), ...goal })
    .onConflictDoUpdate({ target: [contributionGoals.householdId, contributionGoals.startsOn], set: goal });
}
