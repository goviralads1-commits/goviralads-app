/**
 * Credits checkout guard: POST /client/purchase-cart must refuse a Plan whose
 * authoritative credit price (offerPrice ?? creditCost) is missing, zero,
 * negative, non-numeric or non-finite. The real route source runs against
 * in-memory doubles; no database, no network, no application startup.
 *
 * UPI uses a separate endpoint and a separate draft builder priced from
 * upiPrice, so the same Plan must remain payable by UPI.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { validCreditPrice, upiPrice, nonDirectPurchaseError, serviceSnapshot } = require('../src/utils/planCommerce');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const SOURCE = read('src/routes/client.js');

// Minimal Mongoose query double: chainable, thenable, resolvable.
const chain = fn => ({
  populate() { return this; },
  lean() { return this; },
  exec() { return Promise.resolve(fn()); },
  then(resolve, reject) { return this.exec().then(resolve, reject); },
});

const PLAN = {
  _id: 'plan-1',
  title: 'Credit Plan',
  clientId: null,
  isListedInPlans: true,
  isActivePlan: true,
  visibility: 'PUBLIC',
  creditCost: 300,
};

function cartFixture({ plans, plan, quantity = 1, wallet } = {}) {
  const rows = plans || [plan || PLAN];
  const state = {
    wallet: {
      _id: 'wallet', walletCredits: 1000, subscriptionCredits: 0, subscriptionExpiresAt: null,
      ...wallet,
    },
    orders: [], ledger: [], consumed: [],
  };
  const session = {
    active: false, started: 0, committed: 0, aborted: 0, ended: 0,
    startTransaction() { this.active = true; this.started += 1; },
    async commitTransaction() { this.committed += 1; this.active = false; },
    async abortTransaction() { this.aborted += 1; this.active = false; },
    endSession() { this.ended += 1; },
  };
  const globals = {
    console: { log() {}, error() {} },
    mongoose: { startSession: async () => session },
    Task: { find: () => chain(() => rows) },
    Order: {
      findOne: () => chain(() => null),
      create: async ([row]) => {
        assert.equal(session.active, true, 'order write must be transactional');
        const order = { ...row, _id: 'order-1', orderId: 'ORD-1', createdAt: new Date() };
        order.save = async () => {};
        state.orders.push(order);
        return [order];
      },
    },
    Wallet: {
      findOne: () => chain(() => state.wallet),
      findOneAndUpdate: (filter, update) => chain(() => {
        assert.equal(session.active, true, 'deduction must be transactional');
        for (const [field, delta] of Object.entries(update.$inc)) state.wallet[field] += delta;
        return { ...state.wallet };
      }),
    },
    WalletTransaction: {
      create: async ([row]) => {
        const transaction = { ...row, _id: 'ledger-1' };
        state.ledger.push(transaction);
        return [transaction];
      },
    },
    creditLots: {
      managed: () => ({}),
      consume: async args => { state.consumed.push(args); },
    },
    planBookingService: { assertBookingOpenForPlans: async () => null },
    User: { find: () => chain(() => []) },
    createNotification: async () => {},
    pushNotificationService: { sendToRole: async () => {} },
    NOTIFICATION_TYPES: {},
    ENTITY_TYPES: {},
    ORDER_STATUS: { PENDING_APPROVAL: 'PENDING_APPROVAL' },
    PAYMENT_STATUS: { PAID: 'PAID' },
    validCreditPrice,
    nonDirectPurchaseError,
    serviceSnapshot,
  };
  const start = SOURCE.indexOf("router.post('/purchase-cart',");
  assert.ok(start > 0, 'purchase-cart route not found');
  const end = SOURCE.indexOf('\n});', start);
  assert.ok(end > start, 'purchase-cart route end not found');
  let handler;
  vm.runInNewContext(SOURCE.slice(start, end + 4), {
    ...globals, router: { post: (_, fn) => { handler = fn; } },
  });
  assert.equal(typeof handler, 'function');
  return {
    state,
    session,
    async checkout(body = { items: rows.map(row => ({ planId: row._id, quantity })) }) {
      const res = {
        code: 200,
        status(code) { this.code = code; return this; },
        json(body) { this.body = body; return this; },
      };
      await handler({ user: { id: 'client-1' }, params: {}, body }, res);
      return res;
    },
  };
}

// The UPI draft builder is the authoritative UPI price calculation. It is a
// module-local function, so its real source is evaluated with the same doubles.
function upiDraft(plan) {
  const start = SOURCE.indexOf('async function buildPlanPurchaseDraft(');
  assert.ok(start > 0, 'UPI draft builder not found');
  const body = SOURCE.indexOf('\n  return { orderItems, totalPrice };', start);
  assert.ok(body > start, 'UPI draft builder body not found');
  const end = SOURCE.indexOf('\n}', body);
  assert.ok(end > body, 'UPI draft builder end not found');
  const sandbox = {
    mongoose: { Types: { ObjectId: { isValid: () => true } } },
    Task: { find: () => chain(() => [plan]) },
    upiPrice,
    nonDirectPurchaseError,
    serviceSnapshot,
  };
  vm.runInNewContext(`${SOURCE.slice(start, end + 2)}\n;globalThis.__draft = buildPlanPurchaseDraft;`, sandbox);
  return items => sandbox.__draft(items, 'client-1');
}

function assertUntouched(f, label) {
  assert.equal(f.state.wallet.walletCredits, 1000, `${label}: wallet debited`);
  assert.equal(f.state.wallet.subscriptionCredits, 0, `${label}: subscription debited`);
  assert.equal(f.state.orders.length, 0, `${label}: order created`);
  assert.equal(f.state.ledger.length, 0, `${label}: ledger written`);
  assert.equal(f.state.consumed.length, 0, `${label}: credits consumed`);
  assert.equal(f.session.started, 0, `${label}: transaction started`);
  assert.equal(f.session.ended, 1, `${label}: session leaked`);
}

test('a Plan with no credit price cannot be bought with credits', async () => {
  const f = cartFixture({ plan: { ...PLAN, creditCost: undefined, offerPrice: undefined } });
  const res = await f.checkout();
  assert.equal(res.code, 400);
  assert.equal(res.body.code, 'PLAN_CREDITS_PRICE_MISSING');
  assertUntouched(f, 'missing price');
});

test('a Plan with a zero, negative, non-numeric or non-finite credit price is refused', async () => {
  const cases = [
    { label: 'zero creditCost', plan: { creditCost: 0 } },
    { label: 'zero offerPrice over a valid creditCost', plan: { creditCost: 300, offerPrice: 0 } },
    { label: 'negative creditCost', plan: { creditCost: -50 } },
    { label: 'NaN creditCost', plan: { creditCost: NaN } },
    { label: 'Infinity creditCost', plan: { creditCost: Infinity } },
    { label: 'numeric string creditCost', plan: { creditCost: '250' } },
  ];
  for (const { label, plan } of cases) {
    const f = cartFixture({ plan: { ...PLAN, ...plan } });
    const res = await f.checkout();
    assert.equal(res.code, 400, label);
    assert.equal(res.body.code, 'PLAN_CREDITS_PRICE_MISSING', label);
    assertUntouched(f, label);
  }
});

test('one invalid Plan blocks a mixed cart before any deduction', async () => {
  const valid = { ...PLAN, _id: 'plan-1', creditCost: 100 };
  const invalid = { ...PLAN, _id: 'plan-2', creditCost: 0 };
  const f = cartFixture({ plans: [valid, invalid] });
  const res = await f.checkout();
  assert.equal(res.code, 400);
  assert.equal(res.body.code, 'PLAN_CREDITS_PRICE_MISSING');
  assertUntouched(f, 'mixed cart');
});

test('a valid price succeeds and deducts exactly the advertised amount', async () => {
  const f = cartFixture({ plan: { ...PLAN, creditCost: 300, offerPrice: 250 }, quantity: 2 });
  const res = await f.checkout();
  assert.equal(res.code, 201);
  assert.equal(res.body.order.totalAmount, 500);
  assert.equal(f.state.wallet.walletCredits, 500);
  assert.equal(f.state.wallet.subscriptionCredits, 0);
  assert.equal(f.state.orders.length, 1);
  assert.equal(f.state.orders[0].totalAmount, 500);
  assert.equal(f.state.orders[0].paymentMethod, 'WALLET');
  assert.equal(f.state.orders[0].items[0].unitPrice, 250);
  assert.equal(f.state.orders[0].items[0].totalPrice, 500);
  assert.equal(f.state.ledger.length, 1);
  assert.equal(f.state.ledger[0].amount, -500);
  assert.equal(f.state.consumed[0].walletCredits, 500);
  assert.equal(f.session.started, 1);
  assert.equal(f.session.committed, 1);
  assert.equal(f.session.aborted, 0);
  assert.equal(f.session.ended, 1);
});

test('the hybrid split still uses subscription credits first and never overdraws', async () => {
  const f = cartFixture({
    plan: { ...PLAN, creditCost: 500 },
    wallet: {
      walletCredits: 200, subscriptionCredits: 300,
      subscriptionExpiresAt: new Date(Date.now() + 86400000),
    },
  });
  const res = await f.checkout();
  assert.equal(res.code, 201);
  assert.equal(f.state.orders[0].subscriptionCreditsUsed, 300);
  assert.equal(f.state.orders[0].walletCreditsUsed, 200);
  assert.equal(f.state.wallet.subscriptionCredits, 0);
  assert.equal(f.state.wallet.walletCredits, 0);
  assert.equal(f.state.ledger[0].amount, -500);
});

test('existing legacy Plans that only set creditCost keep working', async () => {
  const f = cartFixture({ plan: { ...PLAN, creditCost: 300, offerPrice: undefined } });
  const res = await f.checkout();
  assert.equal(res.code, 201);
  assert.equal(res.body.order.totalAmount, 300);
  assert.equal(f.state.orders[0].items[0].unitPrice, 300);
  assert.equal(f.state.wallet.walletCredits, 700);
  assert.equal(f.state.ledger[0].amount, -300);
});

test('UPI checkout with a valid INR price stays functional without any credit price', async () => {
  const plan = { ...PLAN, creditCost: 0, offerPrice: 0, upiPrice: 549.99 };
  const draft = await upiDraft(plan)([{ planId: 'plan-1', quantity: 2 }]);
  assert.equal(draft.error, undefined);
  assert.equal(draft.totalPrice, 1099.98);
  assert.equal(draft.orderItems[0].unitPrice, 549.99);
  assert.equal(draft.orderItems[0].totalPrice, 1099.98);

  // The same Plan is still refused on the credits path, which is the guard's
  // only effect; UPI pricing never consults the credit price.
  assert.equal(validCreditPrice(plan), null);
  const f = cartFixture({ plan });
  const res = await f.checkout();
  assert.equal(res.code, 400);
  assert.equal(res.body.code, 'PLAN_CREDITS_PRICE_MISSING');
  assertUntouched(f, 'UPI-only plan on credits');
});
