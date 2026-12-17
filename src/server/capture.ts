import { and, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, notExists, or, sql } from 'drizzle-orm';
import { StatusError } from 'expo-server';

import { captures, deviceKeys, expenses, members } from '@/db/schema';
import { monthEnd, monthOf, monthStart, today } from '@/shared/dates';
import type { Capture, CaptureStatus, DeviceKey, Draft, ExpenseInput, Lookups } from '@/shared/types';

import { parsePurchase } from './ai';
import { bearer, type Me, randomToken, sha256 } from './auth';
import { getDb } from './db';
import { createExpense, ensureRecurring, lookups as loadLookups } from './finance';
import { notFound } from './http';

const MAX_TEXT = 1000;
const REPEAT_WINDOW_MS = 2 * 60_000;
const DAILY_LIMIT = 200;
const KEEP_IGNORED_DAYS = 30;
// Every purchase notification carries an amount; anything else never reaches the AI or the database.
const MONEY = /(R\$|US\$|BRL|USD|EUR|€|£)\s*\d/i;

type Device = { id: string; accountId: string | null; me: Me };

async function requireDevice(request: Request): Promise<Device> {
  const token = bearer(request)?.trim();
  if (!token) throw new StatusError(401, 'Chave do celular ausente');
  const db = getDb();
  const [row] = await db
    .update(deviceKeys)
    .set({ lastUsedAt: new Date() })
    .from(members)
    .where(and(eq(deviceKeys.tokenHash, await sha256(token)), eq(members.id, deviceKeys.memberId)))
    .returning({
      id: deviceKeys.id,
      accountId: deviceKeys.accountId,
      memberId: members.id,
      name: members.name,
      email: members.email,
      householdId: members.householdId,
    });
  if (!row) throw new StatusError(401, 'Chave do celular inválida');
  return { id: row.id, accountId: row.accountId, me: { id: row.memberId, name: row.name, email: row.email, householdId: row.householdId } };
}

// Automation apps paste the notification into the body as is, so quotes or line breaks in it can
// break the JSON. Plain text is accepted, and so is JSON with a `text` field.
async function readText(request: Request): Promise<string> {
  const raw = await request.text();
  let text = raw;
  try {
    const data: unknown = JSON.parse(raw);
    if (data && typeof data === 'object' && 'text' in data && typeof data.text === 'string') text = data.text;
  } catch {}
  return text.trim().slice(0, MAX_TEXT);
}

export function accountFromText(text: string, accounts: Lookups['accounts']): string | null {
  for (const [, ending] of text.matchAll(/(?:final|[•*·.]{2,})\s*:?\s*(\d{4})\b/gi)) {
    const account = accounts.find((a) => !a.archived && a.cardEndings.includes(ending));
    if (account) return account.id;
  }
  return null;
}

// The same shop keeps the name and category the person last gave it.
async function rememberedShop(hid: string, merchant: string) {
  const [row] = await getDb()
    .select({ description: expenses.description, categoryId: expenses.categoryId })
    .from(captures)
    .innerJoin(expenses, eq(expenses.id, captures.expenseId))
    .where(and(eq(captures.householdId, hid), eq(sql`lower(${captures.merchant})`, merchant.toLowerCase()), isNull(expenses.deletedAt)))
    .orderBy(desc(captures.createdAt))
    .limit(1);
  return row;
}

// A subscription already entered as recurring this month, or the same amount typed by hand today.
async function findDuplicate(hid: string, amountCents: number): Promise<string | null> {
  const db = getDb();
  const day = today();
  const month = monthOf(day);
  await ensureRecurring(hid, month);
  const [row] = await db
    .select({ description: expenses.description })
    .from(expenses)
    .where(
      and(
        eq(expenses.householdId, hid),
        isNull(expenses.deletedAt),
        eq(expenses.amountCents, amountCents),
        or(
          eq(expenses.spentOn, day),
          and(isNotNull(expenses.recurringExpenseId), gte(expenses.spentOn, monthStart(month)), lte(expenses.spentOn, monthEnd(month))),
        ),
        notExists(db.select({ one: sql`1` }).from(captures).where(eq(captures.expenseId, expenses.id))),
      ),
    )
    .limit(1);
  return row?.description ?? null;
}

async function store(device: Device, text: string, draft: Draft): Promise<string | null> {
  const db = getDb();
  const now = Date.now();
  const [[recent], [repeated]] = await db.batch([
    db
      .select({ total: count() })
      .from(captures)
      .where(and(eq(captures.deviceKeyId, device.id), gt(captures.createdAt, new Date(now - 86_400_000)))),
    db
      .select({ id: captures.id })
      .from(captures)
      .where(and(eq(captures.deviceKeyId, device.id), eq(captures.text, text), gt(captures.createdAt, new Date(now - REPEAT_WINDOW_MS))))
      .limit(1),
    db
      .delete(captures)
      .where(
        and(
          eq(captures.memberId, device.me.id),
          inArray(captures.status, ['ignorado', 'descartado']),
          lt(captures.createdAt, new Date(now - KEEP_IGNORED_DAYS * 86_400_000)),
        ),
      ),
  ]);
  if (repeated) return null;
  if (recent.total >= DAILY_LIMIT) throw new StatusError(429, 'Muitos avisos hoje');
  const [row] = await db
    .insert(captures)
    .values({
      householdId: device.me.householdId,
      memberId: device.me.id,
      deviceKeyId: device.id,
      text,
      dedupeKey: `${device.id}:${Math.floor(now / REPEAT_WINDOW_MS)}:${await sha256(text)}`,
      draft,
    })
    .onConflictDoNothing()
    .returning({ id: captures.id });
  return row?.id ?? null;
}

// Stored before the AI runs, so a purchase is never lost: if anything fails it stays for review.
export async function receive(request: Request): Promise<{ status: CaptureStatus | 'duplicado' }> {
  const device = await requireDevice(request);
  const { me } = device;
  const text = await readText(request);
  if (!MONEY.test(text)) return { status: 'ignorado' };

  const db = getDb();
  const lookups = await loadLookups(me);
  const draft: Draft = {
    kind: 'expense',
    description: text.replace(/\s+/g, ' ').slice(0, 60),
    amountCents: null,
    date: today(),
    categoryId: null,
    paymentMethod: 'credito',
    accountId: accountFromText(text, lookups.accounts) ?? device.accountId,
    memberId: me.id,
    installments: null,
    rawText: text,
  };
  const id = await store(device, text, draft);
  if (!id) return { status: 'duplicado' };

  try {
    const purchase = await parsePurchase(text, lookups);
    if (!purchase) {
      await db.update(captures).set({ status: 'ignorado', draft: null }).where(eq(captures.id, id));
      return { status: 'ignorado' };
    }
    const known = purchase.merchant ? await rememberedShop(me.householdId, purchase.merchant) : undefined;
    const knownCategory = lookups.categories.find((c) => c.id === known?.categoryId && !c.archived)?.id;
    const read: Draft = {
      ...draft,
      description: known?.description ?? purchase.description ?? purchase.merchant ?? draft.description,
      amountCents: purchase.amountCents,
      categoryId: knownCategory ?? purchase.categoryId,
      paymentMethod: purchase.paymentMethod,
      installments: purchase.installments,
      duplicateOf:
        purchase.amountCents && !purchase.installments ? await findDuplicate(me.householdId, purchase.amountCents) : null,
    };
    await db.update(captures).set({ draft: read, merchant: purchase.merchant }).where(eq(captures.id, id));
    if (!read.amountCents || !read.categoryId || !purchase.merchant || read.duplicateOf) return { status: 'revisar' };
    await confirm(me, id, {
      description: read.description,
      amountCents: read.amountCents,
      spentOn: read.date,
      categoryId: read.categoryId,
      paymentMethod: purchase.paymentMethod,
      accountId: read.accountId,
      memberId: me.id,
      paid: purchase.paymentMethod === 'debito',
      installments: read.installments ?? undefined,
      rawText: text,
    });
    return { status: 'lancado' };
  } catch (error) {
    console.error('Capture left for review', id, error);
    return { status: 'revisar' };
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
    expense = await createExpense(input, me, 'notificacao');
  } catch (error) {
    await db.update(captures).set({ status: 'revisar' }).where(mine);
    throw error;
  }
  await db.update(captures).set({ expenseId: expense.id, draft: null }).where(mine);
  return expense;
}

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

export async function listDevices(me: Me): Promise<DeviceKey[]> {
  const rows = await getDb()
    .select({ id: deviceKeys.id, name: deviceKeys.name, accountId: deviceKeys.accountId, lastUsedAt: deviceKeys.lastUsedAt })
    .from(deviceKeys)
    .where(eq(deviceKeys.memberId, me.id))
    .orderBy(deviceKeys.createdAt);
  return rows.map((r) => ({ ...r, lastUsedAt: r.lastUsedAt?.toISOString() ?? null }));
}

export async function createDevice(me: Me, name: string, accountId: string | null): Promise<{ id: string; token: string }> {
  const token = randomToken();
  const [row] = await getDb()
    .insert(deviceKeys)
    .values({ memberId: me.id, name, accountId, tokenHash: await sha256(token) })
    .returning({ id: deviceKeys.id });
  return { id: row.id, token };
}

export async function deleteDevice(me: Me, id: string): Promise<void> {
  const rows = await getDb()
    .delete(deviceKeys)
    .where(and(eq(deviceKeys.id, id), eq(deviceKeys.memberId, me.id)))
    .returning({ id: deviceKeys.id });
  if (!rows.length) notFound();
}
