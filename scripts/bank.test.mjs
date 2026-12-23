// Purchases received from the bank, end to end, with the real AI and a fake Pluggy started here.
//   BASE_URL=http://localhost:8081 node --test scripts/bank.test.mjs
// The server under test needs PLUGGY_API_URL=http://localhost:9099 and any BANK_SECRET_KEY.
// It registers throwaway accounts (@example.test) and deletes them at the end.
// Note: the API writes to whatever database that server is configured with.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { after, before, describe, test } from 'node:test';

const BASE = (process.env.BASE_URL ?? 'http://localhost:8081').replace(/\/$/, '');
const RUN = Math.random().toString(36).slice(2, 8);
const PASSWORD = 'senha-de-teste-123';
const brazil = (date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(date);
const dayAgo = (n) => brazil(new Date(Date.now() - n * 86_400_000));
const TODAY = dayAgo(0);
const MONTH = TODAY.slice(0, 7);

async function api(method, path, { token, body } = {}) {
  const response = await fetch(`${BASE}/api/${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: response.status, data, text };
}

async function signUp(label) {
  const res = await api('POST', 'auth/register', {
    body: { name: `Teste ${label}`, email: `bank-${RUN}-${label}@example.test`, password: PASSWORD },
  });
  assert.equal(res.status, 201, res.text);
  return { token: res.data.token, member: res.data.member };
}

const access = { clientId: randomUUID(), clientSecret: `pluggy_sk_${RUN}`, itemId: randomUUID() };
const otherItem = randomUUID();
const card = randomUUID();
const checking = randomUUID();
const fake = { secretExpired: false, status: 'UPDATED', down: false, transactions: [], investments: [], investmentsPageSize: 500, investmentsDown: false, movements: {}, pageSize: 500, reads: 0, calls: 0 };

const pluggy = createServer(async (req, res) => {
  fake.calls++;
  const url = new URL(req.url, 'http://localhost');
  const reply = (status, data) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  if (fake.down) return reply(500, {});
  if (url.pathname === '/auth') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { clientId, clientSecret } = JSON.parse(raw);
    if (fake.secretExpired) return reply(401, { codeDescription: 'CLIENT_SECRET_EXPIRED' });
    if (clientId !== access.clientId || clientSecret !== access.clientSecret) return reply(401, { codeDescription: 'CLIENT_KEYS_UNAUTHORIZED' });
    return reply(200, { apiKey: 'key' });
  }
  if (req.headers['x-api-key'] !== 'key') return reply(403, {});
  if (url.pathname.startsWith('/items/')) {
    if (![access.itemId, otherItem].some((id) => url.pathname.endsWith(id))) return reply(404, { codeDescription: 'ITEM_NOT_FOUND' });
    return reply(200, { id: url.pathname.slice(7), status: fake.status, lastUpdatedAt: new Date().toISOString() });
  }
  if (url.pathname === '/accounts') {
    return reply(200, { results: [{ id: card, type: 'CREDIT', number: '1234' }, { id: checking, type: 'BANK', number: '0001/12345-0' }] });
  }
  if (url.pathname === '/v2/transactions') {
    fake.reads++;
    const accountId = url.searchParams.get('accountId');
    const from = url.searchParams.get('dateFrom');
    const start = Number(url.searchParams.get('after') ?? 0);
    const all = fake.transactions.filter((t) => t.accountId === accountId && t.date.slice(0, 10) >= from);
    const end = start + fake.pageSize;
    return reply(200, {
      results: all.slice(start, end),
      next: end < all.length ? `?accountId=${accountId}&dateFrom=${from}&after=${end}` : null,
    });
  }
  if (url.pathname === '/v2/investments') {
    if (fake.investmentsDown) return reply(403, {});
    const start = Number(url.searchParams.get('after') ?? 0);
    const end = start + fake.investmentsPageSize;
    return reply(200, {
      results: fake.investments.slice(start, end),
      next: end < fake.investments.length ? `?itemId=${access.itemId}&after=${end}` : null,
    });
  }
  const movements = url.pathname.match(/^\/v2\/investments\/(.+)\/transactions$/);
  if (movements) {
    const from = url.searchParams.get('dateFrom');
    return reply(200, { results: (fake.movements[movements[1]] ?? []).filter((m) => m.date.slice(0, 10) >= from), next: null });
  }
  return reply(404, {});
});

const purchase = (description, amount, extra = {}) => ({
  id: randomUUID(),
  providerId: randomUUID(),
  accountId: card,
  description,
  amount,
  currencyCode: 'BRL',
  date: `${TODAY}T00:00:00.000Z`,
  type: 'DEBIT',
  status: 'PENDING',
  operationType: 'OUTROS',
  creditCardMetadata: { cardNumber: '1234' },
  ...extra,
});

describe('purchases from the bank', () => {
  let A, B, nubank, virtual, connectionId;
  const connect = (token, body = {}) =>
    api('POST', 'bank', { token, body: { name: 'Nubank', accountId: nubank, startsOn: TODAY, ...access, ...body } });
  // Like the app: one short step per call, until there are no more.
  const readAll = async ({ parallel = false } = {}) => {
    const total = { entered: 0, review: 0, holdings: false, calls: 0 };
    for (let more = true; more; total.calls++) {
      assert.ok(total.calls < 60, 'the read never ends');
      const before = fake.calls;
      const { status, text, data } = await api('POST', 'bank/sync', { token: A.token, body: {} });
      assert.equal(status, 200, text);
      // The hosting allows 10 calls per request, and some go to the database.
      if (!parallel) assert.ok(fake.calls - before <= 6, `${fake.calls - before} calls to Pluggy in one request`);
      total.entered += data.entered;
      total.review += data.review;
      total.holdings ||= data.holdings;
      Object.assign(total, { problems: data.problems, unfinished: data.unfinished });
      more = data.more;
    }
    return total;
  };
  // The server does not read the same bank twice in a few seconds; renewing the access clears that.
  const sync = async () => {
    assert.equal((await connect(A.token)).status, 201);
    return readAll();
  };
  const arrive = (...transactions) => {
    fake.transactions.push(...transactions);
    return sync();
  };
  const expenses = async () => (await api('GET', `entries?month=${MONTH}`, { token: A.token })).data.expenses;
  const pending = async () => (await api('GET', 'captures/pending', { token: A.token })).data;
  const summary = ({ entered, review }) => ({ entered, review });

  before(async () => {
    await new Promise((resolve) => pluggy.listen(9099, resolve));
    A = await signUp('a');
    B = await signUp('b');
    const account = (name) => api('POST', 'accounts', { token: A.token, body: { name, ownerMemberId: A.member.id, closingDay: null } });
    nubank = (await account('Nubank')).data.id;
    virtual = (await account('Nubank PJ')).data.id;
    const patch = await api('PATCH', `accounts/${virtual}`, { token: A.token, body: { cardEndings: ['9876'] } });
    assert.equal(patch.status, 204, patch.text);
  });

  after(async () => {
    for (const u of [A, B]) if (u) await api('POST', 'auth/delete-account', { token: u.token, body: { password: PASSWORD } });
    pluggy.closeAllConnections();
    pluggy.close();
  });

  test('wrong access is refused with a reason, and the secret never comes back', async () => {
    assert.equal((await connect(A.token, { clientSecret: 'outro-segredo' })).status, 422);
    assert.match((await connect(A.token, { itemId: randomUUID() })).text, /Item ID/);
    assert.equal((await connect(A.token, { accountId: randomUUID() })).status >= 400, true);
    const ok = await connect(A.token);
    assert.equal(ok.status, 201, ok.text);
    connectionId = ok.data.id;
    const list = await api('GET', 'bank', { token: A.token });
    assert.equal(list.data.length, 1);
    assert.ok(!list.text.includes(access.clientSecret) && !list.text.includes('lientSecret'), list.text);
  });

  test('a purchase becomes an expense on the default card, once', async () => {
    assert.deepEqual(summary(await arrive(purchase('SUPERMERCADO BOM PRECO', 47.9))), { entered: 1, review: 0 });
    const [e] = await expenses();
    assert.equal(e.amountCents, 4790);
    assert.equal(e.accountId, nubank);
    assert.equal(e.paymentMethod, 'credito');
    assert.equal(e.memberId, A.member.id);
    assert.equal(e.source, 'banco');
    assert.equal(e.spentOn, TODAY);
    assert.equal(e.paid, false);
    assert.deepEqual(summary(await sync()), { entered: 0, review: 0 });
    assert.equal((await expenses()).length, 1);
  });

  test('two apps opened together read the bank once', async () => {
    fake.transactions.push(purchase('DROGARIA SAO PAULO', 23.1));
    await connect(A.token);
    await Promise.all([1, 2, 3].map(() => readAll({ parallel: true })));
    await readAll();
    assert.equal((await expenses()).filter((e) => e.amountCents === 2310).length, 1);
  });

  test('a known card ending wins over the default card', async () => {
    await arrive(purchase('UBER *TRIP', 31, { creditCardMetadata: { cardNumber: '5555 **** **** 9876' } }));
    assert.equal((await expenses()).find((e) => e.amountCents === 3100).accountId, virtual);
  });

  test('leftover installments of a cancelled purchase stay out', async () => {
    const leftover = purchase('LOJA CANCELADA', 80, { creditCardMetadata: { installmentNumber: 6, totalInstallments: 1 } });
    assert.deepEqual(summary(await arrive(leftover)), { entered: 0, review: 0 });
  });

  test('installments become one plan', async () => {
    const part = (n) =>
      purchase(`FARMACIA PAGUE MENOS ${n}/3`, 100, { creditCardMetadata: { installmentNumber: n, totalInstallments: 3, purchaseDate: `${TODAY}T03:00:00.000Z` } });
    assert.deepEqual(summary(await arrive(part(1), part(2), part(3))), { entered: 1, review: 0 });
    const plans = (await api('GET', 'installments', { token: A.token })).data;
    assert.equal(plans.length, 1);
    assert.equal(plans[0].installmentsCount, 3);
    assert.equal(plans[0].installmentCents, 10000);
  });

  test('from a bank account, only debit card purchases count', async () => {
    const result = await arrive(
      purchase('PADARIA REAL', -12.5, { accountId: checking, operationType: 'CARTAO', creditCardMetadata: null }),
      purchase('PIX ENVIADO MARIA', -500, { accountId: checking, operationType: 'PIX', creditCardMetadata: null }),
    );
    assert.deepEqual(summary(result), { entered: 1, review: 0 });
    const e = (await expenses()).find((x) => x.amountCents === 1250);
    assert.equal(e.paymentMethod, 'debito');
    assert.equal(e.paid, true);
  });

  test('what is not a new purchase does not become an expense', async () => {
    const count = (await expenses()).length;
    const result = await arrive(
      purchase('Pagamento recebido', -1234.56, { type: 'CREDIT', operationType: 'PAGAMENTO_FATURA' }),
      purchase('Estorno de SUPERMERCADO', -47.9, { type: 'CREDIT', operationType: 'ESTORNO' }),
      purchase('ANUIDADE', 30, { operationType: 'TARIFA' }),
      purchase('CINEMA ANTIGO', 44, { date: `${dayAgo(3)}T00:00:00.000Z` }),
    );
    assert.deepEqual(summary(result), { entered: 0, review: 0 });
    assert.equal((await expenses()).length, count);
  });

  test('a purchase restated by the bank under another id is the same purchase', async () => {
    const old = purchase('POSTO IPIRANGA', 150);
    await arrive(old);
    fake.transactions.splice(fake.transactions.indexOf(old), 1);
    assert.deepEqual(summary(await arrive({ ...old, id: randomUUID(), providerId: randomUUID() })), { entered: 0, review: 0 });
    assert.equal((await expenses()).filter((e) => e.amountCents === 15000).length, 1);
    // Same shop with another amount: it can be the same one, so the person decides.
    const adjusted = fake.transactions.pop();
    assert.deepEqual(summary(await arrive({ ...adjusted, id: randomUUID(), providerId: randomUUID(), amount: 152 })), { entered: 0, review: 1 });
    const [draft] = await pending();
    assert.match(draft.duplicateOf, /IPIRANGA/);
    assert.equal((await api('DELETE', `captures/${draft.captureId}`, { token: A.token })).status, 204);
    assert.deepEqual(summary(await sync()), { entered: 0, review: 0 }, 'a dismissed purchase does not come back');
  });

  test('an amount already entered by hand waits for review, and is confirmed only once', async () => {
    const { categories } = (await api('GET', 'lookups', { token: A.token })).data;
    const entry = {
      description: 'Netflix',
      amountCents: 5990,
      spentOn: TODAY,
      categoryId: categories[0].id,
      paymentMethod: 'credito',
      accountId: nubank,
      memberId: A.member.id,
      paid: false,
    };
    assert.equal((await api('POST', 'expenses', { token: A.token, body: { ...entry, recurring: true } })).status, 201);
    assert.deepEqual(summary(await arrive(purchase('NETFLIX.COM', 59.9))), { entered: 0, review: 1 });
    const [draft] = await pending();
    assert.equal(draft.duplicateOf, 'Netflix');

    const body = { ...entry, rawText: draft.rawText, captureId: draft.captureId };
    const lookupsB = (await api('GET', 'lookups', { token: B.token })).data;
    const stolen = await api('POST', 'expenses', {
      token: B.token,
      body: { ...body, accountId: null, memberId: B.member.id, categoryId: lookupsB.categories[0].id },
    });
    assert.equal(stolen.status, 409, 'B must not confirm a purchase of A');
    assert.equal((await api('DELETE', `captures/${draft.captureId}`, { token: B.token })).status, 404);
    assert.equal((await api('POST', 'expenses', { token: A.token, body })).status, 201);
    assert.equal((await api('POST', 'expenses', { token: A.token, body })).status, 409);
    assert.equal((await pending()).length, 0);
  });

  test('a shop the AI cannot classify waits for review, then is remembered', async () => {
    assert.deepEqual(summary(await arrive(purchase('XKZ 8841', 12))), { entered: 0, review: 1 });
    const [draft] = await pending();
    assert.equal(draft.amountCents, 1200);
    assert.equal(draft.categoryId, null);
    const { categories } = (await api('GET', 'lookups', { token: A.token })).data;
    const category = categories.find((c) => c.name === 'Lazer').id;
    const saved = await api('POST', 'expenses', {
      token: A.token,
      body: {
        description: 'Fliperama',
        amountCents: 1200,
        spentOn: draft.date,
        categoryId: category,
        paymentMethod: 'credito',
        accountId: nubank,
        memberId: A.member.id,
        paid: false,
        captureId: draft.captureId,
        rawText: draft.rawText,
      },
    });
    assert.equal(saved.status, 201, saved.text);
    assert.deepEqual(summary(await arrive(purchase('XKZ 8841', 13))), { entered: 1, review: 0 });
    const again = (await expenses()).find((e) => e.amountCents === 1300);
    assert.equal(again.description, 'Fliperama');
    assert.equal(again.categoryId, category);
  });

  test('a foreign purchase without its amount in reais waits for review', async () => {
    assert.deepEqual(summary(await arrive(purchase('OPENAI CHATGPT', 20, { currencyCode: 'USD' }))), { entered: 0, review: 1 });
    const [draft] = await pending();
    assert.equal(draft.amountCents, null);
    await api('DELETE', `captures/${draft.captureId}`, { token: A.token });
  });

  test('many purchases arrive over several calls, across pages', async () => {
    fake.pageSize = 4;
    const count = (await expenses()).length;
    fake.transactions.push(...Array.from({ length: 19 }, (_, i) => purchase('SUPERMERCADO BOM PRECO', 200 + i)));
    await connect(A.token);
    const result = await readAll();
    assert.deepEqual(summary(result), { entered: 19, review: 0 });
    assert.ok(result.calls > 5, `${result.calls} calls`);
    assert.equal((await expenses()).length, count + 19);
    fake.pageSize = 500;
  });

  test('a read left halfway by one app is finished by the next', async () => {
    const count = (await expenses()).length;
    fake.transactions.push(purchase('SUPERMERCADO BOM PRECO', 321));
    await connect(A.token);
    const first = (await api('POST', 'bank/sync', { token: A.token, body: {} })).data;
    assert.deepEqual([first.more, first.entered], [true, 0]);
    assert.equal((await expenses()).length, count);
    assert.deepEqual(summary(await readAll()), { entered: 1, review: 0 });
  });

  describe('portfolio', () => {
    const portfolio = async (token = A.token) => (await api('GET', 'portfolio', { token })).data;
    const cdb = (balance, extra = {}) => ({
      id: randomUUID(), name: 'RDB Nubank', type: 'FIXED_INCOME', subtype: 'CDB', currencyCode: 'BRL', balance, amount: balance + 1,
      amountOriginal: balance - 10, rate: 100, rateType: 'CDI', issuer: 'Nu Financeira', dueDate: '2028-05-10T00:00:00.000Z',
      date: `${TODAY}T00:00:00.000Z`, status: 'ACTIVE', ...extra,
    });

    test('positions are read, equal ones added up, and what was sold left out', async () => {
      fake.investmentsPageSize = 2;
      fake.investments = [
        cdb(100.1),
        cdb(200.2, { dueDate: '2027-01-15T00:00:00.000Z' }),
        cdb(0, { name: 'Vazio' }),
        cdb(999, { name: 'Resgatado', status: 'TOTAL_WITHDRAWAL' }),
        { id: randomUUID(), name: 'GGRC11', code: 'GGRC11', type: 'EQUITY', subtype: 'REAL_ESTATE_FUND', currencyCode: 'BRL', quantity: 10, balance: 1100, amount: 1100, amountOriginal: 5 },
        cdb(50, { name: 'Tesouro IPCA+ 2035', subtype: 'TREASURY', rate: null, rateType: null, fixedAnnualRate: 6.2 }),
        cdb(70, { name: 'CDB pré', rate: null, rateType: null, fixedAnnualRate: 12.5 }),
        { id: randomUUID(), name: 'Conta global', type: 'OTHER', currencyCode: 'USD', balance: 30 },
      ];
      const result = await sync();
      fake.investmentsPageSize = 500;
      assert.equal(result.holdings, true);
      const { connected, holdings } = await portfolio();
      assert.equal(connected, true);
      const seen = holdings.map((h) => [h.name, h.kind, h.valueCents, h.investedCents, h.rate, h.positions]);
      assert.deepEqual(seen, [
        ['GGRC11', 'fii', 110000, null, null, 1],
        ['RDB Nubank', 'cdi', 30030, 28030, '100% do CDI', 2],
        ['CDB pré', 'prefixado', 7000, 6000, '12,5% ao ano', 1],
        ['Tesouro IPCA+ 2035', 'inflacao', 5000, 4000, '6,2% ao ano', 1],
        ['Conta global', 'outro', null, null, null, 1],
      ]);
      const rdb = holdings.find((h) => h.name === 'RDB Nubank');
      assert.deepEqual([rdb.dueOn, rdb.valuedOn, rdb.memberId], ['2027-01-15', TODAY, A.member.id]);
    });

    test('a new read replaces the last one', async () => {
      fake.investments = [cdb(500)];
      await sync();
      assert.deepEqual((await portfolio()).holdings.map((h) => h.valueCents), [50000]);
    });

    test('when the bank does not share it, the last read stays and purchases still arrive', async () => {
      fake.investmentsDown = true;
      const result = await arrive(purchase('UBER *TRIP CARTEIRA', 12.34));
      fake.investmentsDown = false;
      assert.equal(result.entered + result.review, 1);
      assert.equal(result.holdings, false);
      assert.deepEqual((await portfolio()).holdings.map((h) => h.valueCents), [50000]);
    });

    test('a bank used only for savings can be left out of the portfolio', async () => {
      const [{ id }] = (await api('GET', 'bank', { token: A.token })).data;
      assert.equal((await api('PATCH', `bank/${id}`, { token: B.token, body: { inPortfolio: false } })).status, 404);
      assert.equal((await api('PATCH', `bank/${id}`, { token: A.token, body: { inPortfolio: false } })).status, 204);
      await sync();
      assert.deepEqual(await portfolio(), { connected: false, holdings: [], monthlySpendCents: null }, 'reading the bank or renewing it does not bring it back');
      await api('PATCH', `bank/${id}`, { token: A.token, body: { inPortfolio: true } });
      assert.equal((await portfolio()).holdings.length, 1);
    });

    test('the fixed income of a bank can be the emergency reserve, measured against the spending', async () => {
      const [{ id }] = (await api('GET', 'bank', { token: A.token })).data;
      fake.investments = [
        cdb(400, { name: 'CDB - BANCO C6 S.A.', code: 'CDBX1' }),
        cdb(410, { name: 'CDB - BANCO C6 S.A.', code: 'CDBX2' }),
        cdb(30, { name: 'CDB - NU FINANCEIRA S.A. - SOCIEDADE DE CREDITO' }),
        { id: randomUUID(), name: 'GARE12', code: 'GARE12', type: 'EQUITY', subtype: 'STOCK', currencyCode: 'BRL', quantity: 1, balance: 0.02 },
        { id: randomUUID(), name: 'TAEE11', code: 'TAEE11', type: 'EQUITY', subtype: 'STOCK', currencyCode: 'BRL', quantity: 1, balance: 38 },
      ];
      await sync();
      assert.equal((await api('PATCH', `bank/${id}`, { token: A.token, body: {} })).status, 400);
      assert.equal((await api('PATCH', `bank/${id}`, { token: A.token, body: { holdsReserve: true } })).status, 204);
      const { categories } = (await api('GET', 'lookups', { token: A.token })).data;
      const spend = (monthsAgo, amountCents) => {
        const date = new Date(`${MONTH}-15T12:00:00Z`);
        date.setUTCMonth(date.getUTCMonth() - monthsAgo);
        const spentOn = date.toISOString().slice(0, 10);
        const body = { description: 'Mercado', amountCents, spentOn, categoryId: categories[0].id, paymentMethod: 'pix', accountId: null, memberId: A.member.id, paid: true };
        return api('POST', 'expenses', { token: A.token, body });
      };
      for (const [ago, cents] of [[1, 100000], [2, 300000], [4, 900000]]) assert.equal((await spend(ago, cents)).status, 201);
      const { holdings, monthlySpendCents } = await portfolio();
      assert.equal(monthlySpendCents, 200000, 'only the last three closed months, and only those with expenses');
      assert.deepEqual(
        holdings.map((h) => [h.name, h.kind, h.valueCents, h.positions, h.reserve]),
        [
          ['CDB Banco C6', 'cdi', 81000, 2, true],
          ['TAEE11', 'acao', 3800, 1, false],
          ['CDB Nu Financeira', 'cdi', 3000, 1, true],
          ['GARE12 (direito de subscrição)', 'fii', 2, 1, false],
        ],
      );
      await api('PATCH', `bank/${id}`, { token: A.token, body: { holdsReserve: false } });
      fake.investments = [cdb(500)];
      await sync();
    });

    test('what was put in and taken out is read once, and kept after the investment is gone', async () => {
      const fund = { id: randomUUID(), name: 'MXRF11', code: 'MXRF11', type: 'EQUITY', subtype: 'REAL_ESTATE_FUND', currencyCode: 'BRL', quantity: 4, balance: 40 };
      const sold = cdb(300, { name: 'CDB vendido', status: 'TOTAL_WITHDRAWAL' });
      fake.investments = [fund, sold];
      const move = (type, amount, extra = {}) => ({ id: randomUUID(), type, amount, netAmount: null, quantity: 2, date: `${TODAY}T03:00:00.000Z`, ...extra });
      fake.movements = {
        [fund.id]: [move('BUY', 20), move('BUY', 20), move('INTEREST', 1.5), move('BUY', 99, { date: '2020-01-10T03:00:00.000Z' })],
        [sold.id]: [move('BUY', 300, { netAmount: 301 }), move('SELL', 310)],
      };
      const savings = cdb(1000, { name: 'Caixinha' });
      fake.investments.push(savings);
      fake.movements[savings.id] = [move('BUY', 1000, { quantity: 100000 })];
      const contributions = async (token = A.token) => (await api('GET', `investments?month=${MONTH}`, { token })).data.contributions;
      const seen = async (token) => (await contributions(token)).items.map((i) => `${i.description} ${i.group} ${i.amountCents} ${i.bank} ${i.date === TODAY}`).sort();
      await sync();
      assert.deepEqual(await seen(), [], 'with no goal, only what is typed counts');
      const goal = (body, token = A.token) => api('POST', 'contribution-goal', { token, body });
      assert.equal((await goal({ fixedCents: -1, variableCents: 0 })).status, 400);
      assert.equal((await goal({ fixedCents: 100, variableCents: 100 })).status, 204);
      assert.equal((await goal({ fixedCents: 400000, variableCents: 100000 })).status, 204);
      const bought = ['CDB vendido fixo -31000 Nubank true', 'CDB vendido fixo 30100 Nubank true', 'MXRF11 variavel 4000 Nubank true'];
      const all = [...bought, 'Caixinha fixo 100000 Nubank true'].sort();
      assert.deepEqual(await seen(), all, 'income is not a contribution, and an order filled in parts is one');
      await sync();
      assert.deepEqual(await seen(), all, 'a second read repeats nothing');

      // Only what was invested leaves the balance, whether the goal is above or below it.
      const month = (await api('GET', `entries?month=${MONTH}`, { token: A.token })).data;
      const sum = (list) => list.reduce((total, x) => total + x.amountCents, 0);
      const before = sum(month.incomes) - sum(month.expenses);
      const [year, number] = MONTH.split('-').map(Number);
      const nextMonth = new Date(Date.UTC(year, number, 1)).toISOString().slice(0, 7);
      const balances = async () => {
        const { data } = await api('GET', `dashboard?month=${MONTH}`, { token: A.token });
        const after = (await api('GET', `entries?month=${nextMonth}`, { token: A.token })).data;
        assert.equal(after.carryOverCents, data.balanceCents + month.carryOverCents);
        return [data.investmentsCents, data.balanceCents];
      };
      assert.deepEqual(await balances(), [103100, before - 103100]);
      await goal({ fixedCents: 50000, variableCents: 1000 });
      assert.deepEqual(await balances(), [103100, before - 103100]);
      const { doneCents, portfolioCents } = month.contributions;
      assert.deepEqual([doneCents, portfolioCents], [103100, 104000]);

      // A recurrence is a forecast: what was bought at the bank takes its place instead of adding to it.
      const recurrence = async (amountCents) => {
        const res = await api('POST', 'investments', {
          token: A.token,
          body: { description: 'Aporte mensal', amountCents, investedOn: TODAY, memberId: A.member.id, recurring: true },
        });
        assert.equal(res.status, 201, res.text);
        return res.data.id;
      };
      const drop = async (id) => {
        await api('POST', `investments/${id}/stop-recurring`, { token: A.token });
        await api('DELETE', `investments/${id}`, { token: A.token });
      };
      const typedNow = async () => (await contributions()).items.filter((i) => i.bank === null).map((i) => [i.amountCents, i.recurring]);
      const small = await recurrence(50000);
      assert.deepEqual(await balances(), [103100, before - 103100], 'the bank already covers it');
      assert.deepEqual(await typedNow(), []);
      const next = (await api('GET', `entries?month=${nextMonth}`, { token: A.token })).data;
      assert.deepEqual([next.contributions.doneCents, next.projectedCents], [50000, 154000], 'nothing bought yet next month');
      await drop(small);
      const big = await recurrence(150000);
      assert.deepEqual(await balances(), [150000, before - 150000], 'only what is missing is added');
      assert.deepEqual(await typedNow(), [[46900, true]]);
      await drop(big);
      assert.deepEqual(await balances(), [103100, before - 103100]);

      fake.investments = [{ ...fund, id: randomUUID() }];
      fake.movements = { [fake.investments[0].id]: fake.movements[fund.id] };
      await sync();
      assert.deepEqual(await seen(), all, 'a sold investment leaves the list, and one can come back under another id');
      assert.deepEqual(await seen(B.token), []);
      assert.equal((await contributions(B.token)).goal, null);
      const [{ id }] = (await api('GET', 'bank', { token: A.token })).data;
      await api('PATCH', `bank/${id}`, { token: A.token, body: { inPortfolio: false } });
      assert.deepEqual(await seen(), bought, 'outside the portfolio, money put aside does not count');
      await api('PATCH', `bank/${id}`, { token: A.token, body: { inPortfolio: true } });
      fake.movements = {};
      fake.investments = [cdb(500)];
      await sync();
    });

    test('another bank can use the access already saved', async () => {
      const [{ id }] = (await api('GET', 'bank', { token: A.token })).data;
      const other = { name: 'C6', accountId: null, itemId: otherItem, startsOn: TODAY, sameAccessAs: id };
      assert.equal((await api('POST', 'bank', { token: B.token, body: other })).status, 404, 'only the owner can use it');
      assert.equal((await api('POST', 'bank', { token: A.token, body: { ...other, sameAccessAs: undefined } })).status, 400);
      const created = await api('POST', 'bank', { token: A.token, body: other });
      assert.equal(created.status, 201, created.text);
      assert.ok(!created.text.includes(access.clientSecret));
      const result = await readAll();
      assert.deepEqual([result.problems, result.unfinished], [[], []]);
      assert.deepEqual((await portfolio()).holdings.map((h) => h.bank).sort(), ['C6', 'Nubank']);
      assert.equal((await api('DELETE', `bank/${created.data.id}`, { token: A.token })).status, 204);
      assert.deepEqual((await portfolio()).holdings.map((h) => h.bank), ['Nubank']);
    });

    test('another household does not see it', async () => {
      assert.deepEqual(await portfolio(B.token), { connected: false, holdings: [], monthlySpendCents: null });
      assert.equal((await api('GET', 'portfolio')).status, 401);
    });
  });

  test('a problem with the bank is told to its owner and clears by itself', async () => {
    const problem = async (change, message) => {
      Object.assign(fake, change);
      await api('DELETE', `bank/${connectionId}`, { token: A.token });
      Object.assign(fake, { secretExpired: false, status: 'UPDATED', down: false });
      connectionId = (await connect(A.token)).data.id;
      Object.assign(fake, change);
      assert.match((await readAll()).problems[0], message);
      Object.assign(fake, { secretExpired: false, status: 'UPDATED', down: false });
    };
    await problem({ secretExpired: true }, /Secret do Pluggy venceu/);
    await problem({ status: 'LOGIN_ERROR' }, /autorize de novo/);
    await problem({ down: true }, /não respondeu/);
    const count = (await expenses()).length;
    const { calls, ...result } = await sync();
    assert.ok(calls > 1);
    assert.deepEqual(result, { entered: 0, review: 0, holdings: true, problems: [], unfinished: [] });
    assert.equal((await expenses()).length, count, 'connecting the same bank again brings nothing twice');
  });

  test('a bank connection belongs to one person', async () => {
    assert.equal((await api('GET', 'bank')).status, 401);
    assert.equal((await api('POST', 'bank/sync', { body: {} })).status, 401);
    assert.equal((await api('GET', 'bank', { token: B.token })).data.length, 0);
    assert.equal((await api('GET', 'captures', { token: B.token })).data.length, 0);
    const reads = fake.reads;
    await connect(A.token);
    assert.deepEqual((await api('POST', 'bank/sync', { token: B.token, body: { force: true } })).data, {
      entered: 0,
      review: 0,
      more: false,
      holdings: false,
      problems: [],
      unfinished: [],
    });
    assert.equal(fake.reads, reads, 'B does not read the bank of A');
    assert.equal((await api('DELETE', `bank/${connectionId}`, { token: B.token })).status, 404);
    assert.equal((await api('DELETE', `bank/${connectionId}`, { token: A.token })).status, 204);
    assert.equal((await api('GET', 'bank', { token: A.token })).data.length, 0);
    assert.deepEqual((await api('GET', 'portfolio', { token: A.token })).data, { connected: false, holdings: [], monthlySpendCents: 200000 });
  });
});
