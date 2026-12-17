import { TIME_ZONE } from '@/shared/dates';
import type { HoldingKind } from '@/shared/types';

const MAX_PAGES = 10;

export type PluggyAccess = { clientId: string; clientSecret: string; itemId: string };

type Account = { id: string; type: 'BANK' | 'CREDIT'; number: string | null };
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

export type BankHolding = {
  kind: HoldingKind;
  name: string;
  code: string | null;
  issuer: string | null;
  rate: string | null;
  quantity: number | null;
  valueCents: number | null;
  investedCents: number | null;
  dueOn: string | null;
  valuedOn: string | null;
};

export type BankPurchase = {
  // Pluggy's own id changes when a card bill closes; the bank's id does not, when there is one.
  key: string;
  text: string;
  merchant: string;
  // Null when the bank only reports the amount in another currency.
  amountCents: number | null;
  // What each installment costs, or the whole amount when there are none.
  chargeCents: number | null;
  installments: number | null;
  purchasedOn: string;
  paymentMethod: 'credito' | 'debito';
  cardEnding: string | null;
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

function readPurchase(t: Transaction, account: Account): BankPurchase | null {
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

function kindOf(i: Investment): HoldingKind {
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

function readHolding(i: Investment): BankHolding | null {
  // The balance is after taxes, the amount is before.
  const value = i.balance ?? i.amount ?? 0;
  if (i.status === 'TOTAL_WITHDRAWAL' || value <= 0) return null;
  const real = !i.currencyCode || i.currencyCode === 'BRL';
  return {
    kind: kindOf(i),
    name: i.name.replace(/\s+/g, ' ').trim().slice(0, 200) || 'Sem nome',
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

async function openItem(access: PluggyAccess) {
  const headers = { 'X-API-KEY': await createApiKey(access) };
  const get = <T>(path: string) => call<T>(path, { headers });
  // Every page of a list. Each one tells the query of the next.
  const getAll = async <T>(path: string, query: string) => {
    const all: T[] = [];
    let next: string | null = query;
    for (let page = 0; next; page++) {
      if (page === MAX_PAGES) throw new Error(`Too many pages on Pluggy ${path}`);
      const { status, data }: { status: number; data: { results?: T[]; next?: string | null } } = await get(`${path}${next}`);
      if (status !== 200 || !data.results) throw new Error(`Pluggy ${path} answered ${status}`);
      all.push(...data.results);
      next = data.next ?? null;
    }
    return all;
  };
  const [item, accounts] = await Promise.all([
    get<Item>(`/items/${access.itemId}`),
    get<{ results?: Account[] }>(`/accounts?itemId=${access.itemId}`),
  ]);
  if (item.status !== 200) throw new BankProblem('O Pluggy não encontrou esse Item ID. Copie de novo em Conexões na API.');
  // An expired authorization answers with empty lists, so it has to be told apart from "no purchases".
  if (item.data.status === 'LOGIN_ERROR') {
    throw new BankProblem('A autorização do banco no Pluggy venceu ou foi cancelada. Entre no Meu Pluggy e autorize de novo.');
  }
  if (accounts.status !== 200 || !accounts.data.results) throw new Error(`Pluggy accounts answered ${accounts.status}`);
  return { getAll, accounts: accounts.data.results, readAt: item.data.lastUpdatedAt ? new Date(item.data.lastUpdatedAt) : null };
}

export async function checkAccess(access: PluggyAccess): Promise<void> {
  const { accounts } = await openItem(access);
  if (!accounts.length) throw new BankProblem('Essa conexão do Pluggy ainda não tem nenhuma conta ou cartão.');
}

// `holdings` is null when the bank did not share the investments this time: what was read before stays.
export async function readBank(
  access: PluggyAccess,
  from: string,
): Promise<{ purchases: BankPurchase[]; holdings: BankHolding[] | null; readAt: Date | null }> {
  const { getAll, accounts, readAt } = await openItem(access);
  const purchases = new Map<string, BankPurchase>();
  for (const account of accounts) {
    for (const transaction of await getAll<Transaction>('/v2/transactions', `?accountId=${account.id}&dateFrom=${from}`)) {
      const purchase = readPurchase(transaction, account);
      if (purchase) purchases.set(purchase.key, purchase);
    }
  }
  // The purchases must arrive even if this part fails.
  const holdings = await getAll<Investment>('/v2/investments', `?itemId=${access.itemId}`).catch((error: unknown) => {
    console.error('Investments not read', error);
    return null;
  });
  return { purchases: [...purchases.values()], holdings: holdings && holdings.map(readHolding).filter((h) => h !== null), readAt };
}
