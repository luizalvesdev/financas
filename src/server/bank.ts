import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, notExists, or, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { StatusError } from 'expo-server';

import { accounts, bankConnections, captures, expenses, holdings, movements } from '@/db/schema';
import { addMonths, monthEnd, monthOf, monthStart, shiftDay, today } from '@/shared/dates';
import {
  type BankConnection,
  type BankPurchase,
  type BankReading,
  type BankSync,
  type Capture,
  type Draft,
  type ExpenseInput,
  type Holding,
  isFixedIncome,
  type Lookups,
  type Portfolio,
} from '@/shared/types';

import { describeShops, type Shop } from './ai';
import type { Me } from './auth';
import { getDb } from './db';
import { createExpense, ensureRecurring, expenseQueries, lookups as loadLookups } from './finance';
import { notFound } from './http';
import { BankProblem, checkAccess, readMore } from './pluggy';
import { decrypt, encrypt } from './secret';

// The hosting allows 10 outgoing calls per request, and each query to the database or to Pluggy is one.
// So a read is made of short steps, one per request, and the app calls again while there are more.

// Pluggy reads the bank once a day, so there is no gain in asking more often than this.
const SYNC_EVERY_MS = 60 * 60_000;
const RETRY_AFTER_MS = 5 * 60_000;
const FORCE_AFTER_MS = 15_000;
// A purchase can reach Pluggy days after it was made.
const WINDOW_DAYS = 45;
const NEAR_DAYS = 5;
// A read left halfway starts over, instead of mixing what the bank said then and now.
const STALE_AFTER_MS = 4 * 60_000;
// Purchases entered by one request.
const BATCH = 8;
// More than it takes to enter them, AI included: past this, the request was cut and another one takes over.
const CLAIM_MS = 2 * 60_000;

type Connection = typeof bankConnections.$inferSelect;
type Query = BatchItem<'pg'>;
type Received = { id: string; key: string; text: string; amountCents: number | null; purchasedOn: string | null };

const secretContext = (memberId: string, itemId: string) => `${memberId}:${itemId}`;
const captureKey = (memberId: string, purchase: BankPurchase) => `${memberId}:${purchase.key}`;
const ago = (ms: number) => new Date(Date.now() - ms);
const sameText = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

type NewConnection = { name: string; accountId: string | null; itemId: string; startsOn: string };

async function savedAccess(me: Me, id: string): Promise<{ clientId: string; clientSecret: string }> {
  const [row] = await getDb()
    .select()
    .from(bankConnections)
    .where(and(eq(bankConnections.id, id), eq(bankConnections.memberId, me.id)));
  if (!row) notFound();
  return { clientId: row.clientId, clientSecret: await decrypt(row.clientSecret, secretContext(me.id, row.itemId)) };
}

export async function connect(
  me: Me,
  { name, accountId, itemId, startsOn, ...access }: NewConnection & ({ clientId: string; clientSecret: string } | { sameAccessAs: string }),
): Promise<{ id: string }> {
  const { clientId, clientSecret } = 'sameAccessAs' in access ? await savedAccess(me, access.sameAccessAs) : access;
  const encrypted = await encrypt(clientSecret, secretContext(me.id, itemId));
  try {
    await checkAccess({ clientId, clientSecret, itemId });
  } catch (error) {
    if (error instanceof BankProblem) throw new StatusError(422, error.message);
    console.error('Pluggy check failed', error);
    throw new StatusError(502, 'O Pluggy não respondeu, tente de novo');
  }
  // The same bank again only renews its access: the start day stays.
  const renewed = { name, accountId, clientId, clientSecret: encrypted, error: null, attemptedAt: null, reading: null };
  const [row] = await getDb()
    .insert(bankConnections)
    .values({ ...renewed, householdId: me.householdId, memberId: me.id, itemId, startsOn })
    .onConflictDoUpdate({ target: [bankConnections.memberId, bankConnections.itemId], set: renewed })
    .returning({ id: bankConnections.id });
  return row;
}

export async function listConnections(me: Me): Promise<BankConnection[]> {
  const rows = await getDb()
    .select({
      id: bankConnections.id,
      name: bankConnections.name,
      accountId: bankConnections.accountId,
      inPortfolio: bankConnections.inPortfolio,
      holdsReserve: bankConnections.holdsReserve,
      bankReadAt: bankConnections.bankReadAt,
      syncedAt: bankConnections.syncedAt,
      error: bankConnections.error,
    })
    .from(bankConnections)
    .where(eq(bankConnections.memberId, me.id))
    .orderBy(bankConnections.createdAt);
  return rows.map((r) => ({ ...r, bankReadAt: r.bankReadAt?.toISOString() ?? null, syncedAt: r.syncedAt?.toISOString() ?? null }));
}

export async function updateConnection(me: Me, id: string, changes: { inPortfolio?: boolean; holdsReserve?: boolean }): Promise<void> {
  const rows = await getDb()
    .update(bankConnections)
    .set(changes)
    .where(and(eq(bankConnections.id, id), eq(bankConnections.memberId, me.id)))
    .returning({ id: bankConnections.id });
  if (!rows.length) notFound();
}

export async function disconnect(me: Me, id: string): Promise<void> {
  const rows = await getDb()
    .delete(bankConnections)
    .where(and(eq(bankConnections.id, id), eq(bankConnections.memberId, me.id)))
    .returning({ id: bankConnections.id });
  if (!rows.length) notFound();
}

// The same shop keeps the name and category the person last gave it.
async function rememberedShops(hid: string, merchants: string[]): Promise<Map<string, Shop>> {
  if (!merchants.length) return new Map();
  const shop = sql<string>`lower(${captures.merchant})`;
  const rows = await getDb()
    .selectDistinctOn([shop], { shop, name: expenses.description, categoryId: expenses.categoryId })
    .from(captures)
    .innerJoin(expenses, eq(expenses.id, captures.expenseId))
    .where(and(eq(captures.householdId, hid), inArray(shop, merchants), isNull(expenses.deletedAt)))
    .orderBy(shop, desc(captures.createdAt));
  return new Map(rows.map((r) => [r.shop, r]));
}

async function readShops(hid: string, names: string[], lookups: Lookups): Promise<Map<string, Shop>> {
  const written = new Map(names.map((name) => [name.toLowerCase(), name]));
  const merchants = [...written.keys()];
  const shops = await rememberedShops(hid, merchants);
  const open = new Set(lookups.categories.filter((c) => !c.archived).map((c) => c.id));
  const unknown = merchants.filter((m) => !open.has(shops.get(m)?.categoryId ?? ''));
  try {
    const read = await describeShops(
      unknown.map((m) => written.get(m) ?? m),
      lookups,
    );
    unknown.forEach((m, i) => shops.set(m, { name: shops.get(m)?.name ?? read[i].name, categoryId: read[i].categoryId }));
  } catch (error) {
    // Without the AI the purchase still arrives, and waits for its category.
    console.error('Shops left for review', error);
    for (const m of unknown) shops.set(m, { name: shops.get(m)?.name ?? null, categoryId: null });
  }
  return shops;
}

// An expense typed by hand around that day, or a subscription already entered as recurring that month.
async function findDuplicates(hid: string, purchases: BankPurchase[]): Promise<(purchase: BankPurchase) => string | null> {
  const charges = [...new Set(purchases.map((p) => p.chargeCents).filter((c) => c !== null))];
  if (!charges.length) return () => null;
  const db = getDb();
  const days = purchases.map((p) => p.purchasedOn).sort();
  const months = [...new Set(days.map(monthOf))];
  // Each month costs two calls. Older ones than these were already opened in the app.
  for (const month of months.slice(-2)) await ensureRecurring(hid, month);
  const rows = await db
    .select({ description: expenses.description, amountCents: expenses.amountCents, spentOn: expenses.spentOn, recurringId: expenses.recurringExpenseId })
    .from(expenses)
    .where(
      and(
        eq(expenses.householdId, hid),
        isNull(expenses.deletedAt),
        inArray(expenses.amountCents, charges),
        gte(expenses.spentOn, shiftDay(monthStart(months[0]), -3)),
        lte(expenses.spentOn, shiftDay(monthEnd(months[months.length - 1]), 3)),
        notExists(db.select({ one: sql`1` }).from(captures).where(eq(captures.expenseId, expenses.id))),
      ),
    );
  return ({ chargeCents, purchasedOn }) =>
    rows.find(
      (e) =>
        e.amountCents === chargeCents &&
        ((e.spentOn >= shiftDay(purchasedOn, -3) && e.spentOn <= shiftDay(purchasedOn, 3)) ||
          (e.recurringId !== null && monthOf(e.spentOn) === monthOf(purchasedOn))),
    )?.description ?? null;
}

const isNear = (purchase: BankPurchase, r: Received) =>
  r.purchasedOn !== null &&
  r.purchasedOn >= shiftDay(purchase.purchasedOn, -NEAR_DAYS) &&
  r.purchasedOn <= shiftDay(purchase.purchasedOn, NEAR_DAYS);

// The bank can restate a purchase under another id, usually when the bill closes, and the old one is then
// gone from the list. The same shop and amount nearby is that purchase; only one of them is a maybe.
function matchRestated(purchases: BankPurchase[], gone: Received[]) {
  const left = [...gone];
  const take = (test: (r: Received) => boolean) => {
    const i = left.findIndex(test);
    return i < 0 ? undefined : left.splice(i, 1)[0];
  };
  const same = purchases.map((p) => take((r) => isNear(p, r) && r.amountCents === p.amountCents && sameText(r.text, p.text)));
  return purchases.map((purchase, i) => ({
    purchase,
    same: same[i],
    maybe: same[i]
      ? undefined
      : take((r) => isNear(purchase, r) && ((r.amountCents !== null && r.amountCents === purchase.amountCents) || sameText(r.text, purchase.text))),
  }));
}

// A year of movements, whole months.
const movementsFrom = () => monthStart(addMonths(monthOf(today()), -12));

function replaceHoldings(connection: Connection, read: BankReading['holdings']): Query[] {
  if (!read) return [];
  const db = getDb();
  const clear = db.delete(holdings).where(eq(holdings.connectionId, connection.id));
  if (!read.length) return [clear];
  return [clear, db.insert(holdings).values(read.map((h) => ({ ...h, householdId: connection.householdId, connectionId: connection.id })))];
}

function replaceMovements(connection: Connection, { movements: read, moved }: BankReading, from: string): Query[] {
  if (!moved.length) return [];
  const db = getDb();
  const clear = db
    .delete(movements)
    .where(and(eq(movements.connectionId, connection.id), inArray(movements.investmentId, moved), gte(movements.movedOn, from)));
  const seen = new Map<string, number>();
  const rows = read
    .filter((m) => moved.includes(m.investmentId))
    .map((m) => {
      const what = JSON.stringify([m.code ?? m.name, m.type, m.movedOn, m.amountCents, m.quantity]);
      const nth = seen.get(what) ?? 0;
      seen.set(what, nth + 1);
      return { ...m, key: `${what}#${nth}`, householdId: connection.householdId, connectionId: connection.id };
    });
  return rows.length ? [clear, db.insert(movements).values(rows).onConflictDoNothing()] : [clear];
}

// The bank was read to the end: keeps the portfolio and the purchases that are new, all or nothing.
async function store(connection: Connection, reading: BankReading, from: string, readFrom: string): Promise<void> {
  const db = getDb();
  const { memberId, householdId } = connection;
  const { purchases } = reading;
  const day = today();
  const keys = new Set(purchases.map((p) => captureKey(memberId, p)));
  const [received, cards] = await db.batch([
    db
      .select({
        id: captures.id,
        key: captures.dedupeKey,
        text: captures.text,
        amountCents: captures.amountCents,
        purchasedOn: captures.purchasedOn,
      })
      .from(captures)
      .where(
        and(
          eq(captures.memberId, memberId),
          or(
            // Purchases of a bank that was disconnected and connected again have no connection.
            and(or(eq(captures.connectionId, connection.id), isNull(captures.connectionId)), gte(captures.purchasedOn, readFrom)),
            keys.size ? inArray(captures.dedupeKey, [...keys]) : undefined,
          ),
        ),
      ),
    db
      .select({ id: accounts.id, cardEndings: accounts.cardEndings })
      .from(accounts)
      .where(and(eq(accounts.householdId, householdId), isNull(accounts.archivedAt))),
  ]);
  const known = new Set(received.map((r) => r.key));
  const gone = received.filter((r) => !keys.has(r.key));
  const unseen = purchases.filter((p) => !known.has(captureKey(memberId, p)) && p.purchasedOn >= from && p.purchasedOn <= day);
  const matches = matchRestated(unseen, gone);
  const restated = matches.flatMap(({ purchase, same }) =>
    same
      ? [
          db
            .update(captures)
            .set({ dedupeKey: captureKey(memberId, purchase), purchasedOn: purchase.purchasedOn, connectionId: connection.id })
            .where(eq(captures.id, same.id)),
        ]
      : [],
  );
  const fresh = matches.filter((m) => !m.same);
  const duplicateOf = await findDuplicates(
    householdId,
    fresh.map((f) => f.purchase),
  );
  const rows = fresh.map(({ purchase, maybe }) => {
    const card = cards.find((c) => purchase.cardEnding && c.cardEndings.includes(purchase.cardEnding));
    const draft: Draft = {
      kind: 'expense',
      description: purchase.merchant.slice(0, 200),
      amountCents: purchase.amountCents,
      date: purchase.purchasedOn,
      categoryId: null,
      paymentMethod: purchase.paymentMethod,
      accountId: card?.id ?? connection.accountId,
      memberId,
      installments: purchase.installments,
      rawText: purchase.text,
      duplicateOf: maybe?.text ?? duplicateOf(purchase),
    };
    return {
      householdId,
      memberId,
      connectionId: connection.id,
      text: purchase.text,
      merchant: purchase.merchant,
      amountCents: purchase.amountCents,
      purchasedOn: purchase.purchasedOn,
      dedupeKey: captureKey(memberId, purchase),
      status: 'recebido' as const,
      draft,
    };
  });
  const readAt = reading.readAt ? new Date(reading.readAt) : null;
  await db.batch([
    db
      .update(bankConnections)
      .set({ error: null, syncedAt: new Date(), bankReadAt: readAt, reading: null, ...(!reading.partial && { movedReadAt: readAt }) })
      .where(eq(bankConnections.id, connection.id)),
    ...replaceHoldings(connection, reading.holdings),
    ...replaceMovements(connection, reading, movementsFrom()),
    ...restated,
    ...(rows.length ? [db.insert(captures).values(rows).onConflictDoNothing()] : []),
  ]);
}

// One step of reading a bank. Says whether it ended with a new portfolio.
async function step(connection: Connection): Promise<boolean> {
  const windowStart = shiftDay(today(), -WINDOW_DAYS);
  const from = connection.startsOn > windowStart ? connection.startsOn : windowStart;
  // Read a little before the window, so a purchase is not taken as gone just for being at its edge.
  const readFrom = shiftDay(from, -NEAR_DAYS);
  const going = connection.reading && new Date(connection.reading.startedAt) > ago(STALE_AFTER_MS) ? connection.reading : null;
  if (going && !going.todo.length) {
    await store(connection, going, from, readFrom);
    return Boolean(going.holdings?.length);
  }
  const clientSecret = await decrypt(connection.clientSecret, secretContext(connection.memberId, connection.itemId));
  const access = { clientId: connection.clientId, clientSecret, itemId: connection.itemId };
  const reading = await readMore(access, going, readFrom, { from: movementsFrom(), knownAt: connection.movedReadAt?.getTime() ?? null });
  // With no attempt marked, the next request goes on from here.
  await getDb().update(bankConnections).set({ reading, attemptedAt: null }).where(eq(bankConnections.id, connection.id));
  return false;
}

// Takes one bank of the household that is due, so whoever opens the app sees the purchases of both.
// Marking the attempt keeps two open apps from reading the same bank at once.
async function claimConnection(me: Me, force: boolean) {
  const db = getDb();
  const mine = eq(bankConnections.householdId, me.householdId);
  const unfinished = or(isNull(bankConnections.syncedAt), lt(bankConnections.syncedAt, bankConnections.attemptedAt));
  const due = db
    .select({ id: bankConnections.id })
    .from(bankConnections)
    .where(
      and(
        mine,
        or(
          isNull(bankConnections.attemptedAt),
          lt(bankConnections.attemptedAt, ago(SYNC_EVERY_MS)),
          // The last attempt failed, or was cut before the end.
          and(lt(bankConnections.attemptedAt, ago(RETRY_AFTER_MS)), unfinished),
        ),
      ),
    )
    .orderBy(sql`${bankConnections.attemptedAt} nulls first`, asc(bankConnections.createdAt))
    .limit(1)
    .for('update', { skipLocked: true });
  const claim = db.update(bankConnections).set({ attemptedAt: new Date() }).where(eq(bankConnections.id, due)).returning();
  // Only the owner can fix a connection, so only they are told.
  const trouble = db
    .select({ name: bankConnections.name, error: bankConnections.error })
    .from(bankConnections)
    .where(and(eq(bankConnections.memberId, me.id), or(isNotNull(bankConnections.error), unfinished)))
    .orderBy(asc(bankConnections.createdAt));
  if (!force) {
    const [[connection], rows] = await db.batch([claim, trouble]);
    return { connection: connection as Connection | undefined, trouble: rows };
  }
  const again = db
    .update(bankConnections)
    .set({ attemptedAt: null, reading: null })
    .where(and(mine, lt(bankConnections.attemptedAt, ago(FORCE_AFTER_MS))));
  const [, [connection], rows] = await db.batch([again, claim, trouble]);
  return { connection: connection as Connection | undefined, trouble: rows };
}

// Names, classifies and enters the next purchases received, for both people of the household.
async function enterReceived(me: Me): Promise<{ entered: number; review: number } | null> {
  const db = getDb();
  const next = db
    .select({ id: captures.id })
    .from(captures)
    .where(
      and(
        eq(captures.householdId, me.householdId),
        eq(captures.status, 'recebido'),
        or(isNull(captures.claimedAt), lt(captures.claimedAt, ago(CLAIM_MS))),
      ),
    )
    .orderBy(asc(captures.purchasedOn), asc(captures.createdAt))
    .limit(BATCH)
    .for('update', { skipLocked: true });
  const taken = await db
    .update(captures)
    .set({ claimedAt: new Date() })
    .where(sql`${captures.id} = any(array${next})`)
    .returning();
  if (!taken.length) return null;

  const waiting = (id: string) => and(eq(captures.id, id), eq(captures.status, 'recebido'));
  const lookups = await loadLookups(me);
  const shops = await readShops(
    me.householdId,
    taken.map((t) => t.merchant ?? t.text),
    lookups,
  );
  let entered = 0;
  const queries = taken.flatMap(({ id, memberId, householdId, merchant, text, draft }): Query[] => {
    const shop = shops.get((merchant ?? text).toLowerCase());
    const named = draft && { ...draft, description: shop?.name ?? draft.description, categoryId: shop?.categoryId ?? null };
    if (!named?.amountCents || !named.categoryId || !named.paymentMethod || named.duplicateOf) {
      return [db.update(captures).set({ status: 'revisar', draft: named }).where(waiting(id))];
    }
    entered++;
    const input: ExpenseInput = {
      description: named.description,
      amountCents: named.amountCents,
      spentOn: named.date,
      categoryId: named.categoryId,
      paymentMethod: named.paymentMethod,
      accountId: named.accountId,
      memberId,
      paid: named.paymentMethod === 'debito',
      installments: named.installments ?? undefined,
      rawText: named.rawText,
    };
    const closingDay = lookups.accounts.find((a) => a.id === named.accountId)?.closingDay ?? null;
    return [
      // With the purchase's own id, entering it a second time fails instead of repeating the expense.
      ...expenseQueries(input, { id: memberId, householdId }, 'banco', closingDay, id),
      db.update(captures).set({ status: 'lancado', expenseId: id, draft: null }).where(waiting(id)),
    ];
  });
  try {
    await db.batch(queries as [Query, ...Query[]]);
    return { entered, review: taken.length - entered };
  } catch (error) {
    console.error('Purchases left for review', error);
    await db
      .update(captures)
      .set({ status: 'revisar' })
      .where(
        and(
          inArray(
            captures.id,
            taken.map((t) => t.id),
          ),
          eq(captures.status, 'recebido'),
        ),
      );
    return { entered: 0, review: taken.length };
  }
}

// One step per call: part of reading a bank, or a few purchases. `more` says to call again.
export async function sync(me: Me, force: boolean): Promise<BankSync> {
  const { connection, trouble } = await claimConnection(me, force);
  const result: BankSync = {
    entered: 0,
    review: 0,
    more: true,
    holdings: false,
    problems: trouble.filter((t) => t.error).map((t) => `${t.name}: ${t.error}`),
    unfinished: trouble.filter((t) => !t.error).map((t) => t.name),
  };
  if (!connection) {
    const done = await enterReceived(me);
    return done ? { ...result, ...done } : { ...result, more: false };
  }
  try {
    return { ...result, holdings: await step(connection) };
  } catch (error) {
    console.error('Bank sync failed', connection.id, error);
    const message = error instanceof BankProblem ? error.message : 'O Pluggy não respondeu. O app tenta de novo sozinho.';
    await getDb().update(bankConnections).set({ error: message, reading: null }).where(eq(bankConnections.id, connection.id));
    return result;
  }
}

// Claims the capture first, so confirming it twice cannot create two expenses.
export async function confirm(me: Me, id: string, input: ExpenseInput): Promise<{ id: string }> {
  const db = getDb();
  const mine = and(eq(captures.id, id), eq(captures.memberId, me.id));
  const [claimed] = await db
    .update(captures)
    .set({ status: 'lancado' })
    .where(and(mine, eq(captures.status, 'revisar')))
    .returning({ id: captures.id });
  if (!claimed) throw new StatusError(409, 'Essa compra já foi lançada ou descartada');
  let expense: { id: string };
  try {
    expense = await createExpense(input, me, 'banco');
  } catch (error) {
    await db.update(captures).set({ status: 'revisar' }).where(mine);
    throw error;
  }
  await db.update(captures).set({ expenseId: expense.id, draft: null }).where(mine);
  return expense;
}

// Kept as dismissed, so the next read of the bank does not bring it back.
export async function dismiss(me: Me, id: string): Promise<void> {
  const rows = await getDb()
    .update(captures)
    .set({ status: 'descartado', draft: null })
    .where(and(eq(captures.id, id), eq(captures.memberId, me.id), eq(captures.status, 'revisar')))
    .returning({ id: captures.id });
  if (!rows.length) notFound();
}

export async function listPending(me: Me): Promise<Draft[]> {
  const rows = await getDb()
    .select({ id: captures.id, draft: captures.draft })
    .from(captures)
    .where(and(eq(captures.memberId, me.id), eq(captures.status, 'revisar')))
    .orderBy(desc(captures.createdAt))
    .limit(50);
  return rows.flatMap(({ id, draft }) => (draft ? [{ ...draft, captureId: id }] : []));
}

export async function listRecent(me: Me): Promise<Capture[]> {
  const rows = await getDb()
    .select({ id: captures.id, text: captures.text, status: captures.status, createdAt: captures.createdAt })
    .from(captures)
    .where(eq(captures.memberId, me.id))
    .orderBy(desc(captures.createdAt))
    .limit(5);
  return rows.map((r) => ({ ...r, createdAt: r.createdAt.toISOString() }));
}

const SPEND_MONTHS = 3;

// Savings kept as many small deposits come as one line per deposit, so equal ones are added up.
export async function portfolio(me: Me): Promise<Portfolio> {
  const db = getDb();
  const thisMonth = monthOf(today());
  const [connections, rows, months] = await db.batch([
    db
      .select({ id: bankConnections.id })
      .from(bankConnections)
      .where(and(eq(bankConnections.householdId, me.householdId), eq(bankConnections.inPortfolio, true)))
      .limit(1),
    db
      .select({ holding: holdings, bank: bankConnections.name, memberId: bankConnections.memberId, holdsReserve: bankConnections.holdsReserve })
      .from(holdings)
      .innerJoin(bankConnections, eq(bankConnections.id, holdings.connectionId))
      .where(and(eq(holdings.householdId, me.householdId), eq(bankConnections.inPortfolio, true))),
    db
      .select({ cents: sql<string>`sum(${expenses.amountCents})` })
      .from(expenses)
      .where(
        and(
          eq(expenses.householdId, me.householdId),
          isNull(expenses.deletedAt),
          gte(expenses.billingMonth, monthStart(addMonths(thisMonth, -SPEND_MONTHS))),
          lt(expenses.billingMonth, monthStart(thisMonth)),
        ),
      )
      .groupBy(expenses.billingMonth),
  ]);
  const groups = new Map<string, Holding>();
  const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
  for (const { holding: h, bank, memberId, holdsReserve } of rows) {
    const fixed = isFixedIncome(h.kind);
    // In fixed income each deposit has a code of its own.
    const key = JSON.stringify([h.connectionId, h.kind, h.name, fixed ? null : h.code, h.issuer, h.rate, h.valueCents === null]);
    const same = groups.get(key);
    if (!same) {
      const { id, kind, name, issuer, rate, quantity, valueCents, investedCents, dueOn, valuedOn } = h;
      const reserve = holdsReserve && fixed;
      groups.set(key, { id, memberId, bank, kind, name, issuer, rate, quantity, valueCents, investedCents, dueOn, valuedOn, positions: 1, reserve });
      continue;
    }
    same.positions++;
    same.quantity = add(same.quantity, h.quantity);
    same.valueCents = add(same.valueCents, h.valueCents);
    same.investedCents = add(same.investedCents, h.investedCents);
    if (h.dueOn && (!same.dueOn || h.dueOn < same.dueOn)) same.dueOn = h.dueOn;
    if (h.valuedOn && (!same.valuedOn || h.valuedOn < same.valuedOn)) same.valuedOn = h.valuedOn;
  }
  return {
    connected: connections.length > 0,
    holdings: [...groups.values()].sort((a, b) => (b.valueCents ?? -1) - (a.valueCents ?? -1)),
    monthlySpendCents: months.length ? Math.round(months.reduce((sum, m) => sum + Number(m.cents), 0) / months.length) : null,
  };
}
