import { TIME_ZONE } from '@/shared/dates';
import type { BankAccount, BankHolding, BankMovement, BankPurchase, BankReading, HoldingKind } from '@/shared/types';

const MAX_PAGES = 10;
// Calls to Pluggy in one step of a read, besides the one that opens the access. See the note in bank.ts.
const CALLS_PER_STEP = 5;
// Newest first, and each one is a call. Far more than a person holds.
const MAX_INVESTMENTS = 100;

export type PluggyAccess = { clientId: string; clientSecret: string; itemId: string };

type Item = { status: string; lastUpdatedAt?: string | null; error?: { code?: string } | null };
type Transaction = {
  id: string;
  providerId?: string | null;
  description: string;
  descriptionRaw?: string | null;
  amount: number;
  amountInAccountCurrency?: number | null;
  currencyCode: string;
  date: string;
  type: 'DEBIT' | 'CREDIT';
  operationType?: string | null;
  creditCardMetadata?: {
    installmentNumber?: number | null;
    totalInstallments?: number | null;
    totalAmount?: number | null;
    purchaseDate?: string | null;
    transactionDateTime?: string | null;
    cardNumber?: string | null;
  } | null;
};

type Investment = {
  id: string;
  name: string;
  code?: string | null;
  type: string;
  subtype?: string | null;
  currencyCode?: string | null;
  balance?: number | null;
  amount?: number | null;
  amountOriginal?: number | null;
  quantity?: number | null;
  rate?: number | null;
  rateType?: string | null;
  fixedAnnualRate?: number | null;
  issuer?: string | null;
  dueDate?: string | null;
  date?: string | null;
  status?: string | null;
};

// Something the person has to fix. The message is shown to them.
export class BankProblem extends Error {}

async function call<T>(path: string, init: RequestInit): Promise<{ status: number; data: T & { codeDescription?: string } }> {
  const response = await fetch(`${process.env.PLUGGY_API_URL ?? 'https://api.pluggy.ai'}${path}`, {
    ...init,
    signal: AbortSignal.timeout(20_000),
  });
  const data = (await response.json().catch(() => ({}))) as T & { codeDescription?: string };
  if (response.status === 429 || response.status >= 500) throw new Error(`Pluggy answered ${response.status} on ${path.split('?')[0]}`);
  return { status: response.status, data };
}

async function createApiKey({ clientId, clientSecret }: PluggyAccess): Promise<string> {
  const { status, data } = await call<{ apiKey?: string }>('/auth', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ clientId, clientSecret }),
  });
  if (data.apiKey) return data.apiKey;
  if (data.codeDescription === 'CLIENT_SECRET_EXPIRED') {
    throw new BankProblem('O Client Secret do Pluggy venceu. Gere um novo no Meu Pluggy e conecte de novo em Ajustes.');
  }
  if (status === 400 || status === 401 || status === 403) throw new BankProblem('O Pluggy não aceitou o Client ID e o Client Secret.');
  throw new Error(`Pluggy auth answered ${status}`);
}

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE });

// A date with no time arrives as midnight UTC, which in Brazil would be the day before.
function dayOf(value: string): string {
  return /^\d{4}-\d{2}-\d{2}(T00:00:00(\.0+)?Z)?$/.test(value) ? value.slice(0, 10) : dayFormat.format(new Date(value));
}

const NOT_PURCHASES = new Set(['PAGAMENTO', 'PAGAMENTO_FATURA', 'TARIFA', 'OPERACOES_CREDITO_CONTRATADAS_CARTAO', 'ESTORNO', 'CASHBACK']);

function readPurchase(t: Transaction, account: BankAccount): BankPurchase | null {
  if (t.type !== 'DEBIT') return null;
  const credit = account.type === 'CREDIT';
  // A credit card charge is positive. From a bank account only debit card purchases count, not pix or bills.
  if (credit ? t.amount <= 0 || NOT_PURCHASES.has(t.operationType ?? '') : t.operationType !== 'CARTAO') return null;
  const card = t.creditCardMetadata ?? {};
  const count = card.totalInstallments ?? 1;
  // The first installment creates the whole plan, so the others are already entered. Nubank can also send
  // leftovers of a cancelled purchase numbered like "6 of 1", which would pass as a new purchase.
  if ((card.installmentNumber ?? 1) > 1 || (count > 1 && card.installmentNumber !== 1)) return null;

  const reais = t.currencyCode === 'BRL' ? t.amount : t.amountInAccountCurrency;
  const chargeCents = reais ? Math.round(Math.abs(reais) * 100) : null;
  const total = card.totalAmount ? Math.round(Math.abs(card.totalAmount) * 100) : null;
  const text = (t.descriptionRaw || t.description).replace(/\s+/g, ' ').trim().slice(0, 300);
  return {
    key: t.providerId || t.id,
    text,
    merchant: text.replace(/[\s-]*(parcela\s*)?\d{1,2}\s*(\/|de)\s*\d{1,2}\s*$/i, '').trim() || text,
    amountCents: count > 1 ? (total ?? (chargeCents && chargeCents * count)) : chargeCents,
    chargeCents,
    installments: count > 1 ? Math.min(count, 120) : null,
    purchasedOn: dayOf(card.purchaseDate || card.transactionDateTime || t.date),
    paymentMethod: credit ? 'credito' : 'debito',
    cardEnding: (card.cardNumber || (credit ? account.number : null))?.match(/(\d{4})\D*$/)?.[1] ?? null,
  };
}

const EXCHANGE: Record<string, HoldingKind> = { REAL_ESTATE_FUND: 'fii', ETF: 'etf', ETF_FUND: 'etf', STOCK: 'acao', BDR: 'acao' };

// On the exchange, what ends in 12 to 15 is a right or a receipt to new shares of a real estate fund.
// Banks send them as stocks.
const fundRight = (i: Investment) => (i.type === 'EQUITY' ? (i.code ?? i.name).trim().match(/^[A-Z]{4}1([2-5])$/)?.[1] : undefined);

function kindOf(i: Investment): HoldingKind {
  if (fundRight(i)) return 'fii';
  const known = EXCHANGE[i.subtype ?? ''];
  if (known) return known;
  if (i.type === 'ETF') return 'etf';
  if (i.type === 'MUTUAL_FUND') return 'fundo';
  if (i.type === 'SECURITY') return 'previdencia';
  if (i.type !== 'FIXED_INCOME') return 'outro';
  // The index is not always filled in for treasury bonds, but their names carry it.
  const index = i.rateType?.toUpperCase() ?? '';
  if (index === 'CDI' || index === 'SELIC' || (!index && /selic/i.test(i.name))) return 'cdi';
  if (/^IGP|^IPC/.test(index) || (!index && /ipca|igp-?m|renda\+|educa\+/i.test(i.name))) return 'inflacao';
  if (!index && (i.fixedAnnualRate || /prefixado/i.test(i.name))) return 'prefixado';
  return 'renda_fixa';
}

const percent = (n: number) => `${n.toLocaleString('pt-BR', { maximumFractionDigits: 2 })}%`;

// "110% do CDI", "IPCA + 6,2% ao ano", "12,5% ao ano"
function rateOf(i: Investment): string | null {
  const extra = i.fixedAnnualRate ? `${percent(i.fixedAnnualRate)} ao ano` : null;
  if (!i.rateType) return extra;
  const index = i.rateType.toUpperCase() === 'SELIC' ? 'Selic' : i.rateType;
  // "100% of X plus something" reads better as just "X plus something".
  const whole = !i.rate || (i.rate === 100 && extra);
  const base = whole ? index : `${percent(i.rate ?? 0)} ${index === 'Selic' ? 'da' : 'do'} ${index}`;
  return extra ? `${base} + ${extra}` : base;
}

const toCents = (reais: number | null | undefined) => (reais || reais === 0 ? Math.round(reais * 100) : null);

// "CDB - NU FINANCEIRA S.A. - SOCIEDADE DE CREDITO" as "CDB Nu Financeira". Any other name stays as it is.
function nameOf(i: Investment): string {
  const name = i.name.replace(/\s+/g, ' ').trim();
  const right = fundRight(i);
  if (right) return `${name} (${right === '2' ? 'direito de subscrição' : 'recibo de subscrição'})`;
  const [, paper, issuer] = (i.type === 'FIXED_INCOME' && name.match(/^([A-Z]{2,4}) - ([^a-z]+)$/)) || [];
  if (!issuer) return name.slice(0, 200) || 'Sem nome';
  const short = issuer.split(' - ')[0].replace(/\s+S[./]?\s?A\.?$/, '');
  // Initials such as BTG stay in capitals.
  const words = short.split(' ').map((w) => (/^[^AEIOU]+$/.test(w) ? w : w[0] + w.slice(1).toLowerCase()));
  return `${paper} ${words.join(' ')}`.slice(0, 200);
}

function readHolding(i: Investment): BankHolding | null {
  // The balance is after taxes, the amount is before.
  const value = i.balance ?? i.amount ?? 0;
  if (i.status === 'TOTAL_WITHDRAWAL' || value <= 0) return null;
  const real = !i.currencyCode || i.currencyCode === 'BRL';
  return {
    kind: kindOf(i),
    name: nameOf(i),
    code: i.code?.trim() || null,
    issuer: i.issuer?.trim() || null,
    rate: rateOf(i),
    quantity: i.quantity ?? null,
    valueCents: real ? toCents(value) : null,
    // Elsewhere the bank's idea of the original amount is not reliable enough to show a gain.
    investedCents: real && i.type === 'FIXED_INCOME' ? toCents(i.amountOriginal || null) : null,
    dueOn: i.dueDate ? dayOf(i.dueDate) : null,
    valuedOn: i.date ? dayOf(i.date) : null,
  };
}

type Movement = {
  type: string;
  amount?: number | null;
  netAmount?: number | null;
  quantity?: number | null;
  date: string;
};

type Part = BankReading['todo'][number];

function readMovement(t: Movement, { id, ...investment }: NonNullable<Part['investment']>): BankMovement {
  return {
    investmentId: id,
    type: t.type,
    ...investment,
    amountCents: toCents(t.netAmount || t.amount),
    quantity: t.quantity ?? null,
    movedOn: dayOf(t.date),
  };
}

type Get = <T>(path: string) => Promise<{ status: number; data: T }>;

async function open(access: PluggyAccess): Promise<Get> {
  const headers = { 'X-API-KEY': await createApiKey(access) };
  return (path) => call(path, { headers });
}

async function readItem(get: Get, itemId: string) {
  const [item, accounts] = await Promise.all([get<Item>(`/items/${itemId}`), get<{ results?: BankAccount[] }>(`/accounts?itemId=${itemId}`)]);
  if (item.status !== 200) throw new BankProblem('O Pluggy não encontrou esse Item ID. Copie de novo em Conexões na API.');
  // An expired authorization answers with empty lists, so it has to be told apart from "no purchases".
  if (item.data.status === 'LOGIN_ERROR') {
    throw new BankProblem('A autorização do banco no Pluggy venceu ou foi cancelada. Entre no Meu Pluggy e autorize de novo.');
  }
  if (accounts.status !== 200 || !accounts.data.results) throw new Error(`Pluggy accounts answered ${accounts.status}`);
  return { accounts: accounts.data.results, readAt: item.data.lastUpdatedAt ?? null };
}

export async function checkAccess(access: PluggyAccess): Promise<void> {
  const { accounts } = await readItem(await open(access), access.itemId);
  if (!accounts.length) throw new BankProblem('Essa conexão do Pluggy ainda não tem nenhuma conta ou cartão.');
}

async function readPage<T>(get: Get, path: string, { query, page }: Part) {
  if (page >= MAX_PAGES) throw new Error(`Too many pages on Pluggy ${path}`);
  // Each page tells the query of the next.
  const { status, data } = await get<{ results?: T[]; next?: string | null }>(`${path}${query}`);
  if (status !== 200 || !data.results) throw new Error(`Pluggy ${path} answered ${status}`);
  return { results: data.results, next: data.next ? [{ query: data.next, page: page + 1 }] : [] };
}

// Does the next step of a read, or the first one. It is over when nothing is left in `todo`.
// `movementsWanted.knownAt` is the state of the bank whose movements are already stored, in milliseconds.
export async function readMore(
  access: PluggyAccess,
  reading: BankReading | null,
  from: string,
  movementsWanted: { from: string; knownAt: number | null },
): Promise<BankReading> {
  const get = await open(access);
  let calls = CALLS_PER_STEP;
  let now = reading;
  if (!now) {
    const { accounts, readAt } = await readItem(get, access.itemId);
    calls -= 2;
    now = {
      startedAt: new Date().toISOString(),
      readAt,
      todo: [
        ...accounts.map(({ id, type, number }) => ({ account: { id, type, number }, query: `?accountId=${id}&dateFrom=${from}`, page: 0 })),
        { account: null, query: `?itemId=${access.itemId}`, page: 0 },
      ],
      purchases: [],
      holdings: [],
      movements: [],
      moved: [],
      partial: false,
    };
  }
  const purchases = new Map(now.purchases.map((p) => [p.key, p]));
  let { holdings } = now;
  const movements = [...now.movements];
  const moved = [...now.moved];
  let { partial } = now;
  const isNews = !now.readAt || Date.parse(now.readAt) !== movementsWanted.knownAt;
  const todo = [...now.todo];
  for (; todo.length && calls > 0; calls--) {
    const part = todo[0];
    const { account, investment } = part;
    if (account) {
      const { results, next } = await readPage<Transaction>(get, '/v2/transactions', part);
      for (const transaction of results) {
        const purchase = readPurchase(transaction, account);
        if (purchase) purchases.set(purchase.key, purchase);
      }
      todo.splice(0, 1, ...next.map((n) => ({ account, ...n })));
      continue;
    }
    if (investment) {
      try {
        const { results, next } = await readPage<Movement>(get, `/v2/investments/${investment.id}/transactions`, part);
        movements.push(...results.map((t) => readMovement(t, investment)));
        todo.splice(0, 1, ...next.map((n) => ({ account, investment, ...n })));
        if (!next.length) moved.push(investment.id);
      } catch (error) {
        // Left as it was in the last read.
        console.error('Movements not read', error);
        partial = true;
        todo.shift();
      }
      continue;
    }
    try {
      const { results, next } = await readPage<Investment>(get, '/v2/investments', part);
      holdings = [...(holdings ?? []), ...results.map(readHolding).filter((h) => h !== null)];
      todo.splice(0, 1, ...next.map((n) => ({ account, ...n })));
      // Also those already sold, since money was put in them.
      const room = isNews ? MAX_INVESTMENTS - todo.filter((t) => t.investment).length - moved.length : 0;
      for (const i of results.slice(0, Math.max(room, 0))) {
        const about = { id: i.id, kind: kindOf(i), name: nameOf(i), code: i.code?.trim() || null };
        todo.push({ account, investment: about, query: `?dateFrom=${movementsWanted.from}`, page: 0 });
      }
    } catch (error) {
      // The purchases must arrive even if this part fails.
      console.error('Investments not read', error);
      holdings = null;
      partial = true;
      todo.shift();
    }
  }
  return { ...now, todo, purchases: [...purchases.values()], holdings, movements, moved, partial };
}
