export type PaymentMethod = 'pix' | 'debito' | 'credito' | 'dinheiro';

export const PAYMENT_METHODS: { value: PaymentMethod; label: string }[] = [
  { value: 'pix', label: 'Pix' },
  { value: 'debito', label: 'Débito' },
  { value: 'credito', label: 'Crédito' },
  { value: 'dinheiro', label: 'Dinheiro' },
];

export type Member = { id: string; name: string; email: string };

export type Category = {
  id: string;
  name: string;
  covers: string | null;
  archived: boolean;
  goalCents: number | null;
};

export type Account = {
  id: string;
  name: string;
  ownerMemberId: string | null;
  // Day the credit card invoice closes; null when the card has no closing day set.
  closingDay: number | null;
  // Last four digits of each card, to match purchases received from the bank.
  cardEndings: string[];
  archived: boolean;
};

export type Lookups = {
  me: Member;
  members: Member[];
  categories: Category[];
  accounts: Account[];
};

export type Expense = {
  id: string;
  description: string;
  amountCents: number;
  spentOn: string;
  // First day of the month it is paid in; differs from spentOn's month for credit invoices.
  billingMonth: string;
  categoryId: string;
  paymentMethod: PaymentMethod;
  accountId: string | null;
  memberId: string;
  paid: boolean;
  source: string;
  recurringExpenseId: string | null;
  // The recurrence is still live after this occurrence's month.
  recurrenceContinues: boolean;
  installmentPlanId: string | null;
  installmentNumber: number | null;
  installmentsCount: number | null;
  purchasedOn: string | null;
  // This installment paid off its plan early.
  settledPlan: boolean;
};

export type Income = {
  id: string;
  description: string;
  amountCents: number;
  receivedOn: string;
  memberId: string | null;
  recurringIncomeId: string | null;
  // The recurrence is still live after this occurrence's month.
  recurrenceContinues: boolean;
};

export type Investment = {
  id: string;
  description: string;
  amountCents: number;
  investedOn: string;
  memberId: string | null;
  recurringInvestmentId: string | null;
  // The recurrence is still live after this occurrence's month.
  recurrenceContinues: boolean;
};

export type InvestmentInput = {
  description: string;
  amountCents: number;
  investedOn: string;
  memberId: string | null;
  recurring?: boolean;
};

export type InvestmentsMonth = {
  investments: Investment[];
  monthCents: number;
  // Everything invested up to the end of the month, counting recurring months not opened yet.
  totalCents: number;
  contributions: Contributions;
};

// fixed: fixed income. variable: everything else.
export type ContributionGoal = { fixedCents: number; variableCents: number };

export type Contribution = {
  id: string;
  // Null when typed by hand, since it does not say what was bought.
  group: 'fixo' | 'variavel' | null;
  description: string;
  // Negative when it was sold or redeemed.
  amountCents: number;
  date: string;
  memberId: string | null;
  // The bank it was read from, or null when typed by hand.
  bank: string | null;
  // Comes from a recurrence: the part the purchases at the bank have not covered.
  recurring: boolean;
};

export type Contributions = {
  items: Contribution[];
  // What was invested in the month or is expected by a recurrence, which is what leaves its balance.
  doneCents: number;
  goal: ContributionGoal | null;
  // What the portfolio is worth today, or null when no bank is in it.
  portfolioCents: number | null;
};

export type MonthEntries = {
  expenses: Expense[];
  incomes: Income[];
  investments: Investment[];
  // Incomes minus expenses and investments of the months since the last reset, up to the month before this one.
  carryOverCents: number;
  // This month's leftover balance was cleared, so the next month carries nothing over.
  balanceReset: boolean;
  // Everything invested up to the end of the month, counting recurring months not opened yet.
  investedTotalCents: number;
  // The portfolio of today plus what the recurrences expect until the end of the month. Null when they expect nothing.
  projectedCents: number | null;
  contributions: Contributions;
};

export type InstallmentPlan = {
  id: string;
  description: string;
  totalCents: number;
  installmentsCount: number;
  purchasedOn: string;
  settledOn: string | null;
  categoryId: string;
  paymentMethod: PaymentMethod;
  accountId: string | null;
  memberId: string;
  installments: { id: string; number: number; amountCents: number; spentOn: string; billingMonth: string; paid: boolean; settled: boolean }[];
};

export type PlanUpdate = {
  description: string;
  categoryId: string;
  paymentMethod: PaymentMethod;
  accountId: string | null;
  memberId: string;
};

export type ExpenseInput = {
  description: string;
  amountCents: number;
  spentOn: string;
  categoryId: string;
  paymentMethod: PaymentMethod;
  accountId: string | null;
  memberId: string;
  paid: boolean;
  installments?: number;
  recurring?: boolean;
  firstAmountCents?: number;
  nextOn?: string;
  rawText?: string | null;
  // The bank purchase this expense confirms.
  captureId?: string;
};

export type IncomeInput = {
  description: string;
  amountCents: number;
  receivedOn: string;
  memberId: string | null;
  recurring?: boolean;
};

export type Draft = {
  kind: 'expense' | 'income';
  description: string;
  amountCents: number | null;
  date: string;
  categoryId: string | null;
  paymentMethod: PaymentMethod | null;
  accountId: string | null;
  memberId: string | null;
  installments: number | null;
  rawText: string;
  // Set when the draft is a bank purchase waiting for review.
  captureId?: string;
  // An existing expense that looks like this same purchase.
  duplicateOf?: string | null;
};

// recebido: stored, and about to be entered.
export type CaptureStatus = 'lancado' | 'revisar' | 'ignorado' | 'descartado' | 'recebido';

export type Capture = { id: string; text: string; status: CaptureStatus; createdAt: string };

export type BankConnection = {
  id: string;
  name: string;
  accountId: string | null;
  inPortfolio: boolean;
  // Its fixed income is the emergency reserve.
  holdsReserve: boolean;
  bankReadAt: string | null;
  syncedAt: string | null;
  error: string | null;
};

// problems: what keeps a bank from being read, to show the person. more: call again for the rest.
// holdings: a portfolio was read, so the screens showing it are out of date.
// unfinished: banks whose last read did not reach the end, and will be tried again.
export type BankSync = { entered: number; review: number; more: boolean; holdings: boolean; problems: string[]; unfinished: string[] };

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

export type BankMovement = {
  // Pluggy's id of the investment it belongs to.
  investmentId: string;
  // BUY is money put in. The others: SELL, TAX, TRANSFER, INTEREST, AMORTIZATION.
  type: string;
  kind: HoldingKind;
  name: string;
  code: string | null;
  // What it cost or returned, with fees and taxes when the bank tells them.
  amountCents: number | null;
  quantity: number | null;
  movedOn: string;
};

export type BankAccount = { id: string; type: 'BANK' | 'CREDIT'; number: string | null };

// A read of a bank in progress. todo: the pages still to ask for: the purchases of an account, the movements
// of an investment or, with neither, the investments.
export type BankReading = {
  startedAt: string;
  readAt: string | null;
  todo: {
    account: BankAccount | null;
    investment?: Pick<BankMovement, 'kind' | 'name' | 'code'> & { id: string };
    query: string;
    page: number;
  }[];
  purchases: BankPurchase[];
  // Null when the bank did not share the investments this time: what was read before stays.
  holdings: BankHolding[] | null;
  movements: BankMovement[];
  // Investments whose movements were read to the end.
  moved: string[];
  // Some movements were not read, so they are asked for again next time.
  partial: boolean;
};

export const HOLDING_KINDS = {
  cdi: 'Renda fixa pós (CDI e Selic)',
  inflacao: 'Renda fixa atrelada à inflação',
  prefixado: 'Renda fixa prefixada',
  renda_fixa: 'Renda fixa, outras',
  fundo: 'Fundos de investimento',
  acao: 'Ações e BDRs',
  fii: 'Fundos imobiliários',
  etf: 'ETFs',
  previdencia: 'Previdência',
  outro: 'Outros',
} as const;
export type HoldingKind = keyof typeof HOLDING_KINDS;
export const FIXED_INCOME: HoldingKind[] = ['cdi', 'inflacao', 'prefixado', 'renda_fixa'];
export const isFixedIncome = (kind: HoldingKind) => FIXED_INCOME.includes(kind);

// What a person holds today, as the bank reports it. Equal positions of a bank come as one.
export type Holding = {
  id: string;
  memberId: string;
  bank: string;
  kind: HoldingKind;
  name: string;
  issuer: string | null;
  rate: string | null;
  quantity: number | null;
  // After taxes. Null when the bank only reports it in another currency.
  valueCents: number | null;
  // What was put in, only for fixed income.
  investedCents: number | null;
  // The closest one, when there is more than one position.
  dueOn: string | null;
  valuedOn: string | null;
  positions: number;
  // Part of the emergency reserve, so not counted among the investments.
  reserve: boolean;
};

// connected: some bank is in the portfolio, even if it has nothing yet.
// monthlySpendCents: what the household spends a month, on average, in the last closed months.
export type Portfolio = { connected: boolean; holdings: Holding[]; monthlySpendCents: number | null };

export type Breakdown = { id: string | null; label: string; cents: number; goalCents?: number | null };

export type Dashboard = {
  month: string;
  incomesCents: number;
  expensesCents: number;
  paidCents: number;
  investmentsCents: number;
  balanceCents: number;
  accumulatedCents: number;
  byCategory: Breakdown[];
  byAccount: Breakdown[];
  byMethod: Breakdown[];
};

export type PlanScheduleItem = { number: number; billingMonth: string; amountCents: number; paid: boolean };

export type PlanSummary = {
  id: string;
  description: string;
  categoryId: string;
  accountId: string | null;
  memberId: string;
  paymentMethod: PaymentMethod;
  purchasedOn: string;
  installmentsCount: number;
  currentNumber: number;
  installmentCents: number;
  remainingCents: number;
  remainingCount: number;
  settledOn: string | null;
  // Every installment with the month it is billed in, for paid counts and the monthly forecast.
  schedule: PlanScheduleItem[];
};

export type RecurringKind = 'expense' | 'income' | 'investment';

export type Recurring = {
  id: string;
  kind: RecurringKind;
  description: string;
  amountCents: number;
  dayOfMonth: number;
  categoryId: string | null;
  accountId: string | null;
  paymentMethod: PaymentMethod | null;
  memberId: string | null;
  // First day of the month the recurrence starts in.
  startsOn: string;
  active: boolean;
};
