import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, notExists, or, sql } from 'drizzle-orm';
import { StatusError } from 'expo-server';

import { bankConnections, captures, expenses, holdings, members } from '@/db/schema';
import { monthEnd, monthOf, monthStart, shiftDay, today } from '@/shared/dates';
import type { BankConnection, BankSync, Capture, Draft, ExpenseInput, Holding, Lookups, Portfolio } from '@/shared/types';

import { describeShops, type Shop } from './ai';
import type { Me } from './auth';
import { getDb } from './db';
import { createExpense, ensureRecurring, lookups as loadLookups } from './finance';
import { notFound } from './http';
import { type BankHolding, BankProblem, type BankPurchase, checkAccess, readBank } from './pluggy';
import { decrypt, encrypt } from './secret';

// Pluggy reads the bank once a day, so there is no gain in asking more often than this.
const SYNC_EVERY_MS = 60 * 60_000;
const RETRY_AFTER_MS = 5 * 60_000;
const FORCE_AFTER_MS = 15_000;
// A purchase can reach Pluggy days after it was made.
const WINDOW_DAYS = 45;
const NEAR_DAYS = 5;
// Keeps each request short; the app calls again while there are more.
const BATCH = 8;

type Connection = typeof bankConnections.$inferSelect;
type Received = { id: string; key: string; text: string; amountCents: number | null; purchasedOn: string | null };

const secretContext = (memberId: string, itemId: string) => `${memberId}:${itemId}`;
const captureKey = (memberId: string, purchase: BankPurchase) => `${memberId}:${purchase.key}`;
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
  const renewed = { name, accountId, clientId, clientSecret: encrypted, error: null, attemptedAt: null };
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
      bankReadAt: bankConnections.bankReadAt,
      syncedAt: bankConnections.syncedAt,
      error: bankConnections.error,
    })
    .from(bankConnections)
    .where(eq(bankConnections.memberId, me.id))
    .orderBy(bankConnections.createdAt);
  return rows.map((r) => ({ ...r, bankReadAt: r.bankReadAt?.toISOString() ?? null, syncedAt: r.syncedAt?.toISOString() ?? null }));
}

export async function updateConnection(me: Me, id: string, changes: { inPortfolio: boolean }): Promise<void> {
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

async function readShops(hid: string, purchases: BankPurchase[], lookups: Lookups): Promise<Map<string, Shop>> {
  const written = new Map(purchases.map((p) => [p.merchant.toLowerCase(), p.merchant]));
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
async function findDuplicate(hid: string, purchase: BankPurchase): Promise<string | null> {
  if (!purchase.chargeCents) return null;
  const db = getDb();
  const month = monthOf(purchase.purchasedOn);
  await ensureRecurring(hid, month);
  const [row] = await db
    .select({ description: expenses.description })
    .from(expenses)
    .where(
      and(
        eq(expenses.householdId, hid),
        isNull(expenses.deletedAt),
        eq(expenses.amountCents, purchase.chargeCents),
        or(
          and(gte(expenses.spentOn, shiftDay(purchase.purchasedOn, -3)), lte(expenses.spentOn, shiftDay(purchase.purchasedOn, 3))),
          and(isNotNull(expenses.recurringExpenseId), gte(expenses.spentOn, monthStart(month)), lte(expenses.spentOn, monthEnd(month))),
        ),
        notExists(db.select({ one: sql`1` }).from(captures).where(eq(captures.expenseId, expenses.id))),
      ),
    )
    .limit(1);
  return row?.description ?? null;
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

function accountOf(purchase: BankPurchase, connection: Connection, lookups: Lookups): string | null {
  const byCard = lookups.accounts.find((a) => !a.archived && purchase.cardEnding && a.cardEndings.includes(purchase.cardEnding));
  return byCard?.id ?? connection.accountId;
}

async function enter(me: Me, connection: Connection, purchase: BankPurchase, shop: Shop | undefined, lookups: Lookups, restated?: Received) {
  const db = getDb();
  const draft: Draft = {
    kind: 'expense',
    description: shop?.name ?? purchase.merchant.slice(0, 200),
    amountCents: purchase.amountCents,
    date: purchase.purchasedOn,
    categoryId: shop?.categoryId ?? null,
    paymentMethod: purchase.paymentMethod,
    accountId: accountOf(purchase, connection, lookups),
    memberId: me.id,
    installments: purchase.installments,
    rawText: purchase.text,
    duplicateOf: restated?.text ?? (await findDuplicate(me.householdId, purchase)),
  };
  // Stored before it is entered: if anything fails from here on, it waits for review.
  const [row] = await db
    .insert(captures)
    .values({
      householdId: me.householdId,
      memberId: me.id,
      connectionId: connection.id,
      text: purchase.text,
      merchant: purchase.merchant,
      amountCents: purchase.amountCents,
      purchasedOn: purchase.purchasedOn,
      dedupeKey: captureKey(me.id, purchase),
      draft,
    })
    .onConflictDoNothing()
    .returning({ id: captures.id });
  if (!row) return null;
  if (!draft.amountCents || !draft.categoryId || draft.duplicateOf) return 'review' as const;
  try {
    await confirm(me, row.id, {
      description: draft.description,
      amountCents: draft.amountCents,
      spentOn: draft.date,
      categoryId: draft.categoryId,
      paymentMethod: purchase.paymentMethod,
      accountId: draft.accountId,
      memberId: me.id,
      paid: purchase.paymentMethod === 'debito',
      installments: draft.installments ?? undefined,
      rawText: purchase.text,
    });
    return 'entered' as const;
  } catch (error) {
    console.error('Purchase left for review', row.id, error);
    return 'review' as const;
  }
}

// Both run in one transaction, so the portfolio is never seen half read.
async function replaceHoldings(connection: Connection, read: BankHolding[]): Promise<void> {
  const db = getDb();
  const clear = db.delete(holdings).where(eq(holdings.connectionId, connection.id));
  if (!read.length) return void (await clear);
  await db.batch([
    clear,
    db.insert(holdings).values(read.map((h) => ({ ...h, householdId: connection.householdId, connectionId: connection.id }))),
  ]);
}

async function syncOne(me: Me, connection: Connection): Promise<Omit<BankSync, 'problems'>> {
  const db = getDb();
  const day = today();
  const windowStart = shiftDay(day, -WINDOW_DAYS);
  const from = connection.startsOn > windowStart ? connection.startsOn : windowStart;
  // Read a little before the window, so a purchase is not taken as gone just for being at its edge.
  const readFrom = shiftDay(from, -NEAR_DAYS);
  const clientSecret = await decrypt(connection.clientSecret, secretContext(me.id, connection.itemId));
  const access = { clientId: connection.clientId, clientSecret, itemId: connection.itemId };
  const { purchases, holdings: held, readAt } = await readBank(access, readFrom);
  if (held) await replaceHoldings(connection, held);

  const keys = new Set(purchases.map((p) => captureKey(me.id, p)));
  const received: Received[] = await db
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
        eq(captures.memberId, me.id),
        or(
          // Purchases of a bank that was disconnected and connected again have no connection.
          and(or(eq(captures.connectionId, connection.id), isNull(captures.connectionId)), gte(captures.purchasedOn, readFrom)),
          keys.size ? inArray(captures.dedupeKey, [...keys]) : undefined,
        ),
      ),
    );
  const known = new Set(received.map((r) => r.key));
  const gone = received.filter((r) => !keys.has(r.key));
  const unseen = purchases.filter((p) => !known.has(captureKey(me.id, p)) && p.purchasedOn >= from && p.purchasedOn <= day);
  const matches = matchRestated(unseen, gone);
  for (const { purchase, same } of matches) {
    if (!same) continue;
    await db
      .update(captures)
      .set({ dedupeKey: captureKey(me.id, purchase), purchasedOn: purchase.purchasedOn, connectionId: connection.id })
      .where(eq(captures.id, same.id));
  }
  const fresh = matches.filter((m) => !m.same);

  fresh.sort((a, b) => a.purchase.purchasedOn.localeCompare(b.purchase.purchasedOn));
  const batch = fresh.slice(0, BATCH);
  const result = { entered: 0, review: 0, more: fresh.length > batch.length, holdings: Boolean(held?.length) };
  if (batch.length) {
    const lookups = await loadLookups(me);
    const shops = await readShops(
      me.householdId,
      batch.map((b) => b.purchase),
      lookups,
    );
    for (const { purchase, maybe } of batch) {
      const outcome = await enter(me, connection, purchase, shops.get(purchase.merchant.toLowerCase()), lookups, maybe);
      if (outcome) result[outcome]++;
    }
  }
  await db
    .update(bankConnections)
    .set({ error: null, syncedAt: new Date(), bankReadAt: readAt, ...(result.more && { attemptedAt: null }) })
    .where(eq(bankConnections.id, connection.id));
  return result;
}

// Reads every bank of the household that is due, so whoever opens the app sees the purchases of both.
export async function sync(me: Me, force: boolean): Promise<BankSync> {
  const db = getDb();
  const ago = (ms: number) => new Date(Date.now() - ms);
  // Marking the attempt first keeps two open apps from reading the same bank at once.
  const due = await db
    .update(bankConnections)
    .set({ attemptedAt: new Date() })
    .where(
      and(
        eq(bankConnections.householdId, me.householdId),
        or(
          isNull(bankConnections.attemptedAt),
          lt(bankConnections.attemptedAt, ago(force ? FORCE_AFTER_MS : SYNC_EVERY_MS)),
          // The last attempt failed, or was cut before the end.
          and(
            lt(bankConnections.attemptedAt, ago(RETRY_AFTER_MS)),
            or(isNull(bankConnections.syncedAt), lt(bankConnections.syncedAt, bankConnections.attemptedAt)),
          ),
        ),
      ),
    )
    .returning();

  const total: BankSync = { entered: 0, review: 0, more: false, holdings: false, problems: [] };
  for (const connection of due) {
    try {
      const [owner] = await db
        .select({ id: members.id, name: members.name, email: members.email, householdId: members.householdId })
        .from(members)
        .where(eq(members.id, connection.memberId));
      const result = await syncOne(owner, connection);
      total.entered += result.entered;
      total.review += result.review;
      total.more ||= result.more;
      total.holdings ||= result.holdings;
    } catch (error) {
      console.error('Bank sync failed', connection.id, error);
      const message = error instanceof BankProblem ? error.message : 'O Pluggy não respondeu. O app tenta de novo sozinho.';
      await db.update(bankConnections).set({ error: message }).where(eq(bankConnections.id, connection.id));
    }
  }
  // Only the owner can fix a connection, so only they are told.
  const broken = await db
    .select({ name: bankConnections.name, error: bankConnections.error })
    .from(bankConnections)
    .where(and(eq(bankConnections.memberId, me.id), isNotNull(bankConnections.error)));
  total.problems = broken.map((b) => `${b.name}: ${b.error}`);
  return total;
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

// Savings kept as many small deposits come as one line per deposit, so equal ones are added up.
export async function portfolio(me: Me): Promise<Portfolio> {
  const db = getDb();
  const [connections, rows] = await db.batch([
    db
      .select({ id: bankConnections.id })
      .from(bankConnections)
      .where(and(eq(bankConnections.householdId, me.householdId), eq(bankConnections.inPortfolio, true)))
      .limit(1),
    db
      .select({ holding: holdings, bank: bankConnections.name, memberId: bankConnections.memberId })
      .from(holdings)
      .innerJoin(bankConnections, eq(bankConnections.id, holdings.connectionId))
      .where(and(eq(holdings.householdId, me.householdId), eq(bankConnections.inPortfolio, true))),
  ]);
  const groups = new Map<string, Holding>();
  const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
  for (const { holding: h, bank, memberId } of rows) {
    const key = JSON.stringify([h.connectionId, h.kind, h.name, h.code, h.issuer, h.rate, h.valueCents === null]);
    const same = groups.get(key);
    if (!same) {
      const { id, kind, name, issuer, rate, quantity, valueCents, investedCents, dueOn, valuedOn } = h;
      groups.set(key, { id, memberId, bank, kind, name, issuer, rate, quantity, valueCents, investedCents, dueOn, valuedOn, positions: 1 });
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
  };
}
