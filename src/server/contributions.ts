import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';

import { balanceResets, bankConnections, contributionGoals, holdings, investments, movements } from '@/db/schema';
import { monthEnd, monthOf, monthStart, today } from '@/shared/dates';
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
      .select({ month: bankMonth, cents: sql<string>`sum(${signed})` })
      .from(movements)
      .innerJoin(bankConnections, eq(bankConnections.id, movements.connectionId))
      .where(and(counted(hid), lte(movements.movedOn, end)))
      .groupBy(bankMonth),
    db
      .select({ month: typedMonth, cents: sql<string>`sum(${investments.amountCents})` })
      .from(investments)
      .where(and(eq(investments.householdId, hid), isNull(investments.deletedAt), lte(investments.investedOn, end)))
      .groupBy(typedMonth),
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

type MonthTotal = { month: string; cents: string };
// What `contributionQueries` answer, in the same order.
type Rows = [
  { id: string; kind: HoldingKind; name: string; cents: number; date: string; bank: string; memberId: string }[],
  MonthTotal[],
  MonthTotal[],
  (ContributionGoal & { startsOn: string })[],
  { month: string | null }[],
  { cents: string | null }[],
];

// `carryCents`: what the banks take from the balance of the months before, besides what was typed.
// The goal never touches the balance: only money that was really invested leaves it.
export function toContributions(month: string, typed: Investment[], rows: Rows): Contributions & { carryCents: number } {
  const [moved, bankMonths, typedMonths, goals, resets, [held]] = rows;
  const bank = new Map(bankMonths.map((r) => [r.month, Number(r.cents)]));
  const hand = new Map(typedMonths.map((r) => [r.month, Number(r.cents)]));

  const reset = resets[0]?.month ? monthOf(resets[0].month) : '';
  let carryCents = 0;
  for (const [m, cents] of bank) if (m > reset && m < month) carryCents += cents;

  // An order can be filled in parts, which come as one purchase each.
  const items = new Map<string, Contribution>();
  for (const { id, kind, name, cents, date, bank: from, memberId } of moved) {
    const amountCents = Number(cents);
    const key = JSON.stringify([name, date, from, memberId, amountCents < 0]);
    const same = items.get(key);
    if (same) same.amountCents += amountCents;
    else items.set(key, { id, group: isFixedIncome(kind) ? 'fixo' : 'variavel', description: name, amountCents, date, memberId, bank: from });
  }
  const typedItems = typed.map(
    (i): Contribution => ({
      id: i.id,
      group: null,
      description: i.description,
      amountCents: i.amountCents,
      date: i.investedOn,
      memberId: i.memberId,
      bank: null,
    }),
  );
  const goal = goals.find((g) => monthOf(g.startsOn) <= month);
  return {
    items: [...typedItems, ...items.values()].sort((a, b) => b.date.localeCompare(a.date)),
    doneCents: (bank.get(month) ?? 0) + (hand.get(month) ?? 0),
    goal: goal ? { fixedCents: goal.fixedCents, variableCents: goal.variableCents } : null,
    portfolioCents: held?.cents == null ? null : Number(held.cents),
    carryCents,
  };
}

// Valid from this month on: the months already closed keep the goal they had.
export async function setGoal(hid: string, goal: ContributionGoal): Promise<void> {
  await getDb()
    .insert(contributionGoals)
    .values({ householdId: hid, startsOn: monthStart(monthOf(today())), ...goal })
    .onConflictDoUpdate({ target: [contributionGoals.householdId, contributionGoals.startsOn], set: goal });
}
