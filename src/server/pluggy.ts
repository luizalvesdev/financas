import { TIME_ZONE } from '@/shared/dates';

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

async function openItem(access: PluggyAccess) {
  const headers = { 'X-API-KEY': await createApiKey(access) };
  const get = <T>(path: string) => call<T>(path, { headers });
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
  return { get, accounts: accounts.data.results, readAt: item.data.lastUpdatedAt ? new Date(item.data.lastUpdatedAt) : null };
}

export async function checkAccess(access: PluggyAccess): Promise<void> {
  const { accounts } = await openItem(access);
  if (!accounts.length) throw new BankProblem('Essa conexão do Pluggy ainda não tem nenhuma conta ou cartão.');
}

export async function listPurchases(access: PluggyAccess, from: string): Promise<{ purchases: BankPurchase[]; readAt: Date | null }> {
  const { get, accounts, readAt } = await openItem(access);
  const purchases = new Map<string, BankPurchase>();
  for (const account of accounts) {
    let query: string | null = `?accountId=${account.id}&dateFrom=${from}`;
    for (let page = 0; query; page++) {
      if (page === MAX_PAGES) throw new Error('Too many Pluggy transactions');
      const { status, data }: { status: number; data: { results?: Transaction[]; next?: string | null } } = await get(`/v2/transactions${query}`);
      if (status !== 200 || !data.results) throw new Error(`Pluggy transactions answered ${status}`);
      for (const transaction of data.results) {
        const purchase = readPurchase(transaction, account);
        if (purchase) purchases.set(purchase.key, purchase);
      }
      query = data.next ?? null;
    }
  }
  return { purchases: [...purchases.values()], readAt };
}
