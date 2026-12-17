import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

import type { BankReading, Draft, HoldingKind } from '@/shared/types';

const id = () => uuid('id').primaryKey().defaultRandom();
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();
const updatedAt = () =>
  timestamp('updated_at', { withTimezone: true })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());
const money = (name: string) => integer(name).notNull();
const day = (name: string) => date(name, { mode: 'string' });

export const paymentMethod = pgEnum('payment_method', ['pix', 'debito', 'credito', 'dinheiro']);
export const expenseSource = pgEnum('expense_source', [
  'manual',
  'ia',
  'importado',
  'recorrente',
  'parcela',
  'banco',
]);
export const captureStatus = pgEnum('capture_status', ['lancado', 'revisar', 'ignorado', 'descartado', 'recebido']);
export const incomeSource = pgEnum('income_source', ['manual', 'importado', 'recorrente']);

// A household is the tenant: every row of financial data belongs to exactly one.
export const households = pgTable('households', {
  id: id(),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

const householdId = () =>
  uuid('household_id')
    .notNull()
    .references(() => households.id, { onDelete: 'cascade' });

export const members = pgTable('members', {
  id: id(),
  householdId: householdId(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  authUserId: text('auth_user_id').unique(),
  passwordHash: text('password_hash'),
  createdAt: createdAt(),
});

export const householdInvites = pgTable(
  'household_invites',
  {
    id: id(),
    householdId: householdId(),
    codeHash: text('code_hash').notNull().unique(),
    createdByMemberId: uuid('created_by_member_id').references(() => members.id, { onDelete: 'set null' }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index('household_invites_household_idx').on(t.householdId)],
);

export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('sessions_member_idx').on(t.memberId)],
);

export const categories = pgTable(
  'categories',
  {
    id: id(),
    householdId: householdId(),
    name: text('name').notNull(),
    // What the household files here, in its own words, so the AI can follow it ("ração, brinquedos").
    covers: text('covers'),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('categories_name_unique').on(t.householdId, sql`lower(${t.name})`)],
);

// The goal in force for a month is the row with the latest starts_on <= that month,
// so changing a goal never rewrites past months.
export const categoryGoals = pgTable(
  'category_goals',
  {
    id: id(),
    householdId: householdId(),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id, { onDelete: 'cascade' }),
    startsOn: day('starts_on').notNull(),
    amountCents: money('amount_cents'),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('category_goals_category_month_unique').on(t.categoryId, t.startsOn),
    check('category_goals_amount_non_negative', sql`${t.amountCents} >= 0`),
    check('category_goals_starts_on_first_day', sql`extract(day from ${t.startsOn}) = 1`),
  ],
);

// How much the household wants to invest a month. Each row is valid from its month on, until the next one.
export const contributionGoals = pgTable(
  'contribution_goals',
  {
    id: id(),
    householdId: householdId(),
    startsOn: day('starts_on').notNull(),
    fixedCents: money('fixed_cents'),
    variableCents: money('variable_cents'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('contribution_goals_household_month').on(t.householdId, t.startsOn),
    check('contribution_goals_non_negative', sql`${t.fixedCents} >= 0 and ${t.variableCents} >= 0`),
    check('contribution_goals_starts_on_first_day', sql`extract(day from ${t.startsOn}) = 1`),
  ],
);

export const accounts = pgTable(
  'accounts',
  {
    id: id(),
    householdId: householdId(),
    name: text('name').notNull(),
    ownerMemberId: uuid('owner_member_id').references(() => members.id),
    // Day the credit card invoice closes; null means purchases count in the month they were made.
    closingDay: smallint('closing_day'),
    // Last four digits of each physical or virtual card, to match purchases received from the bank.
    cardEndings: text('card_endings').array().notNull().default(sql`'{}'::text[]`),
    archivedAt: timestamp('archived_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('accounts_name_unique').on(t.householdId, sql`lower(${t.name})`),
    check('accounts_closing_day_range', sql`${t.closingDay} between 1 and 31`),
  ],
);

export const recurringExpenses = pgTable(
  'recurring_expenses',
  {
    id: id(),
    householdId: householdId(),
    description: text('description').notNull(),
    amountCents: money('amount_cents'),
    dayOfMonth: smallint('day_of_month').notNull(),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id),
    paymentMethod: paymentMethod('payment_method').notNull(),
    accountId: uuid('account_id').references(() => accounts.id),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    startsOn: day('starts_on').notNull(),
    endsOn: day('ends_on'),
    active: boolean('active').notNull().default(true),
    // Soft delete: the template leaves the list and is never generated again, history stays.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('recurring_expenses_amount_positive', sql`${t.amountCents} > 0`),
    check('recurring_expenses_day_range', sql`${t.dayOfMonth} between 1 and 31`),
  ],
);

export const installmentPlans = pgTable(
  'installment_plans',
  {
    id: id(),
    householdId: householdId(),
    description: text('description').notNull(),
    totalCents: money('total_cents'),
    installmentsCount: smallint('installments_count').notNull(),
    purchasedOn: day('purchased_on').notNull(),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id),
    paymentMethod: paymentMethod('payment_method').notNull(),
    accountId: uuid('account_id').references(() => accounts.id),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    // Paid off early: installments after the settling one are removed.
    settledOn: day('settled_on'),
    createdAt: createdAt(),
  },
  (t) => [
    check('installment_plans_total_positive', sql`${t.totalCents} > 0`),
    check('installment_plans_count_range', sql`${t.installmentsCount} between 1 and 120`),
  ],
);

export const expenses = pgTable(
  'expenses',
  {
    id: id(),
    householdId: householdId(),
    description: text('description').notNull(),
    amountCents: money('amount_cents'),
    spentOn: day('spent_on').notNull(),
    // First day of the month this expense is paid in: the purchase month, or for credit
    // purchases the month the invoice closes. Stored so a later closing-day change keeps history.
    billingMonth: day('billing_month').notNull(),
    categoryId: uuid('category_id')
      .notNull()
      .references(() => categories.id),
    paymentMethod: paymentMethod('payment_method').notNull(),
    accountId: uuid('account_id').references(() => accounts.id),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id),
    paid: boolean('paid').notNull().default(false),
    source: expenseSource('source').notNull().default('manual'),
    rawText: text('raw_text'),
    recurringExpenseId: uuid('recurring_expense_id').references(() => recurringExpenses.id),
    // First day of the month this occurrence belongs to; one per recurrence per month.
    recurrenceMonth: day('recurrence_month'),
    installmentPlanId: uuid('installment_plan_id').references(() => installmentPlans.id, {
      onDelete: 'cascade',
    }),
    installmentNumber: smallint('installment_number'),
    // Soft delete keeps the row, so a deleted recurring occurrence is not generated again.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdByMemberId: uuid('created_by_member_id').references(() => members.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('expenses_spent_on_idx').on(t.householdId, t.spentOn),
    index('expenses_billing_month_idx').on(t.householdId, t.billingMonth),
    check('expenses_billing_month_first_day', sql`extract(day from ${t.billingMonth}) = 1`),
    uniqueIndex('expenses_recurrence_month_unique').on(t.recurringExpenseId, t.recurrenceMonth),
    uniqueIndex('expenses_installment_unique').on(t.installmentPlanId, t.installmentNumber),
    check('expenses_amount_positive', sql`${t.amountCents} > 0`),
    check(
      'expenses_recurrence_pair',
      sql`(${t.recurringExpenseId} is null) = (${t.recurrenceMonth} is null)`,
    ),
    check(
      'expenses_installment_pair',
      sql`(${t.installmentPlanId} is null) = (${t.installmentNumber} is null)`,
    ),
  ],
);

// One bank a person shares through Meu Pluggy (Open Finance), read with their own Pluggy access.
export const bankConnections = pgTable(
  'bank_connections',
  {
    id: id(),
    householdId: householdId(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    // Card used when the purchase does not carry a known card ending.
    accountId: uuid('account_id').references(() => accounts.id, { onDelete: 'set null' }),
    itemId: uuid('item_id').notNull(),
    clientId: uuid('client_id').notNull(),
    // Encrypted with BANK_SECRET_KEY, never sent back to the app.
    clientSecret: text('client_secret').notNull(),
    // Purchases before this day are left out, since they were already entered by hand.
    startsOn: day('starts_on').notNull(),
    // Off when what is kept there is savings, not investments.
    inPortfolio: boolean('in_portfolio').notNull().default(true),
    // On when the fixed income kept there is the emergency reserve.
    holdsReserve: boolean('holds_reserve').notNull().default(false),
    // Last time the bank itself was read by Pluggy.
    bankReadAt: timestamp('bank_read_at', { withTimezone: true }),
    // The bankReadAt whose movements are already stored: asking again before the bank is read brings nothing.
    movedReadAt: timestamp('moved_read_at', { withTimezone: true }),
    syncedAt: timestamp('synced_at', { withTimezone: true }),
    attemptedAt: timestamp('attempted_at', { withTimezone: true }),
    // What was read so far, while a read is going on. Each request does one step of it.
    reading: jsonb('reading').$type<BankReading>(),
    error: text('error'),
    createdAt: createdAt(),
  },
  (t) => [unique('bank_connections_member_item').on(t.memberId, t.itemId), index('bank_connections_household_idx').on(t.householdId)],
);

// What a bank reports the person holds in investments today. Replaced as a whole on every read.
export const holdings = pgTable(
  'holdings',
  {
    id: id(),
    householdId: householdId(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => bankConnections.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<HoldingKind>().notNull(),
    name: text('name').notNull(),
    // Ticker for what trades on the exchange, tax id for funds.
    code: text('code'),
    issuer: text('issuer'),
    rate: text('rate'),
    quantity: doublePrecision('quantity'),
    valueCents: integer('value_cents'),
    investedCents: integer('invested_cents'),
    dueOn: day('due_on'),
    valuedOn: day('valued_on'),
  },
  (t) => [index('holdings_household_idx').on(t.householdId), index('holdings_connection_idx').on(t.connectionId)],
);

// Money put in or taken out of an investment, as the bank reports it. Kept after the investment is gone.
export const movements = pgTable(
  'movements',
  {
    id: id(),
    householdId: householdId(),
    connectionId: uuid('connection_id')
      .notNull()
      .references(() => bankConnections.id, { onDelete: 'cascade' }),
    // Pluggy's, which can change if it reads the same investment as a new one.
    investmentId: uuid('investment_id').notNull(),
    // What the movement is, to not store the same one twice under another id.
    key: text('key').notNull(),
    type: text('type').notNull(),
    kind: text('kind').$type<HoldingKind>().notNull(),
    name: text('name').notNull(),
    code: text('code'),
    amountCents: integer('amount_cents'),
    quantity: doublePrecision('quantity'),
    movedOn: day('moved_on').notNull(),
  },
  (t) => [unique('movements_connection_key').on(t.connectionId, t.key), index('movements_household_idx').on(t.householdId, t.movedOn)],
);

// A purchase received from the bank and what became of it.
export const captures = pgTable(
  'captures',
  {
    id: id(),
    householdId: householdId(),
    memberId: uuid('member_id')
      .notNull()
      .references(() => members.id, { onDelete: 'cascade' }),
    connectionId: uuid('connection_id').references(() => bankConnections.id, { onDelete: 'set null' }),
    text: text('text').notNull(),
    amountCents: integer('amount_cents'),
    purchasedOn: day('purchased_on'),
    // The bank's id for the purchase: the same one is never entered twice.
    dedupeKey: text('dedupe_key').notNull().unique(),
    status: captureStatus('status').notNull().default('revisar'),
    // What was read, kept while it waits for review.
    draft: jsonb('draft').$type<Draft>(),
    merchant: text('merchant'),
    expenseId: uuid('expense_id').references(() => expenses.id, { onDelete: 'set null' }),
    // While 'recebido': when a request took it to enter it.
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('captures_member_idx').on(t.memberId, t.createdAt),
    index('captures_merchant_idx').on(t.householdId, sql`lower(${t.merchant})`),
    index('captures_expense_idx').on(t.expenseId),
  ],
);

// A reset month has its leftover balance cleared: the next month starts with nothing carried over.
export const balanceResets = pgTable(
  'balance_resets',
  {
    householdId: householdId(),
    month: day('month').notNull(),
    createdByMemberId: uuid('created_by_member_id').references(() => members.id),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.householdId, t.month] }),
    check('balance_resets_month_first_day', sql`extract(day from ${t.month}) = 1`),
  ],
);

export const recurringInvestments = pgTable(
  'recurring_investments',
  {
    id: id(),
    householdId: householdId(),
    description: text('description').notNull(),
    amountCents: money('amount_cents'),
    dayOfMonth: smallint('day_of_month').notNull(),
    memberId: uuid('member_id').references(() => members.id),
    startsOn: day('starts_on').notNull(),
    endsOn: day('ends_on'),
    active: boolean('active').notNull().default(true),
    // Soft delete: the template leaves the list and is never generated again, history stays.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('recurring_investments_amount_positive', sql`${t.amountCents} > 0`),
    check('recurring_investments_day_range', sql`${t.dayOfMonth} between 1 and 31`),
  ],
);

// Money moved into investments: it leaves the balance (forecast and carried over) like an expense,
// but it is not spending, so it stays out of categories, cards and the paid/unpaid split.
export const investments = pgTable(
  'investments',
  {
    id: id(),
    householdId: householdId(),
    description: text('description').notNull(),
    amountCents: money('amount_cents'),
    investedOn: day('invested_on').notNull(),
    memberId: uuid('member_id').references(() => members.id),
    recurringInvestmentId: uuid('recurring_investment_id').references(() => recurringInvestments.id),
    // First day of the month this occurrence belongs to; one per recurrence per month.
    recurrenceMonth: day('recurrence_month'),
    // Soft delete keeps the row, so a deleted recurring occurrence is not generated again.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdByMemberId: uuid('created_by_member_id').references(() => members.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('investments_invested_on_idx').on(t.householdId, t.investedOn),
    uniqueIndex('investments_recurrence_month_unique').on(t.recurringInvestmentId, t.recurrenceMonth),
    check('investments_amount_positive', sql`${t.amountCents} > 0`),
    check(
      'investments_recurrence_pair',
      sql`(${t.recurringInvestmentId} is null) = (${t.recurrenceMonth} is null)`,
    ),
  ],
);

export const recurringIncomes = pgTable(
  'recurring_incomes',
  {
    id: id(),
    householdId: householdId(),
    description: text('description').notNull(),
    amountCents: money('amount_cents'),
    dayOfMonth: smallint('day_of_month').notNull(),
    memberId: uuid('member_id').references(() => members.id),
    startsOn: day('starts_on').notNull(),
    endsOn: day('ends_on'),
    active: boolean('active').notNull().default(true),
    // Soft delete: the template leaves the list and is never generated again, history stays.
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('recurring_incomes_amount_positive', sql`${t.amountCents} > 0`),
    check('recurring_incomes_day_range', sql`${t.dayOfMonth} between 1 and 31`),
  ],
);

export const incomes = pgTable(
  'incomes',
  {
    id: id(),
    householdId: householdId(),
    description: text('description').notNull(),
    amountCents: money('amount_cents'),
    receivedOn: day('received_on').notNull(),
    memberId: uuid('member_id').references(() => members.id),
    source: incomeSource('source').notNull().default('manual'),
    recurringIncomeId: uuid('recurring_income_id').references(() => recurringIncomes.id),
    recurrenceMonth: day('recurrence_month'),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdByMemberId: uuid('created_by_member_id').references(() => members.id),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index('incomes_received_on_idx').on(t.householdId, t.receivedOn),
    uniqueIndex('incomes_recurrence_month_unique').on(t.recurringIncomeId, t.recurrenceMonth),
    check('incomes_amount_positive', sql`${t.amountCents} > 0`),
    check(
      'incomes_recurrence_pair',
      sql`(${t.recurringIncomeId} is null) = (${t.recurrenceMonth} is null)`,
    ),
  ],
);
