'use strict';

// Offline route execution with model mocks only: no .env, network or database.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getOrderPaymentEligibility } = require('../src/utils/orderPaymentEligibility');
// The /orders handler serialises items through the real allowlist helper, so
// the VM context must expose the same function the route imports.
const { clientOrderItems } = require('../src/utils/planCommerce');
const source = fs.readFileSync(path.join(__dirname, '../src/routes/client.js'), 'utf8');
const ids = { order: 'a'.repeat(24), client: 'b'.repeat(24), intent: 'c'.repeat(24), foreign: 'd'.repeat(24) };
const ORDER_STATUS = Object.fromEntries(['PENDING_APPROVAL', 'APPROVED', 'REJECTED', 'IN_PROGRESS', 'COMPLETED'].map(s => [s, s]));
const PAYMENT_STATUS = { PENDING: 'PENDING', PAID: 'PAID', REFUNDED: 'REFUNDED' };
const plain = value => JSON.parse(JSON.stringify(value));
const order = patch => ({ _id: ids.order, clientId: ids.client, intentId: ids.intent, orderId: 'ORD-TEST',
  paymentMethod: 'UPI', orderStatus: 'PENDING_APPROVAL', paymentStatus: 'PENDING',
  totalAmount: 125, paymentReference: 'PLN-TEST', items: [], ...patch });
const intent = patch => ({ _id: ids.intent, clientId: ids.client, purpose: 'PLAN_PURCHASE', status: 'CONSUMED',
  amount: 125, reference: 'PLN-TEST', expiresAt: new Date(Date.now() + 3600000), upiIdSnapshot: 'merchant@upi',
  upiUri: 'upi://pay?pa=merchant%40upi&am=125.00&cu=INR&tr=PLN-TEST', ...patch });

function query(value) {
  return { select() { return this; }, lean() { return this; }, sort() { return this; },
    exec: async () => value, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } };
}
function handler(method, route, mocks = {}) {
  let callback;
  const start = source.indexOf(`router.${method}('${route}',`);
  assert.ok(start >= 0);
  const end = source.indexOf('\n});', start) + 4;
  const context = {
    router: { [method]: (_, fn) => { callback = fn; } },
    mongoose: { Types: { ObjectId: { isValid: id => /^[a-f\d]{24}$/i.test(id) } } },
    ORDER_STATUS, PAYMENT_STATUS, PAYMENT_INTENT_PURPOSE: { PLAN_PURCHASE: 'PLAN_PURCHASE' },
    getOrderPaymentEligibility, clientOrderItems, console: { error() {} }, ...mocks,
  };
  for (const name of ['serializeRechargeIntent', 'serializePlanPurchaseOrder']) {
    const from = source.indexOf(`function ${name}(`);
    vm.runInNewContext(source.slice(from, source.indexOf('\n}', from) + 2), context);
  }
  vm.runInNewContext(source.slice(start, end), context);
  return callback;
}
async function invoke(fn, patch = {}) {
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = plain(body); return this; } };
  await fn({ user: { id: ids.client }, params: { orderId: ids.order }, query: {}, body: {}, ...patch }, res);
  return res;
}

test('eligible original consumed window is read-only and dismissal does not revoke payment access', () => {
  const o = Object.freeze(order({ clientOrderAlertDismissedAt: new Date() }));
  const i = Object.freeze(intent());
  assert.deepEqual(getOrderPaymentEligibility(o, i), { canPay: true, reason: null, expiresAt: i.expiresAt });
});

for (const [label, patch] of Object.entries({ wallet: { paymentMethod: 'WALLET' }, rejected: { orderStatus: 'REJECTED' },
  paid: { paymentStatus: 'PAID' }, refunded: { paymentStatus: 'REFUNDED' }, approved: { orderStatus: 'APPROVED' },
  completed: { orderStatus: 'COMPLETED' }, active: { orderStatus: 'IN_PROGRESS' }, claimed: { clientPaymentClaimedAt: new Date() },
  missingLink: { intentId: null }, foreignOwner: { clientId: ids.foreign }, missingOwner: { clientId: null },
  zeroAmount: { totalAmount: 0 }, wrongAmount: { totalAmount: 126 }, missingReference: { paymentReference: null } })) {
  test(`payment denied for ${label} order`, () => assert.equal(getOrderPaymentEligibility(order(patch), intent()).canPay, false));
}
for (const [label, patch] of Object.entries({ expired: { expiresAt: new Date(0) }, missingExpiry: { expiresAt: undefined },
  invalidExpiry: { expiresAt: 'invalid' }, open: { status: 'OPEN' }, expiredStatus: { status: 'EXPIRED' },
  wrongPurpose: { purpose: 'WALLET_RECHARGE' }, wrongLink: { _id: ids.foreign }, wrongOwner: { clientId: ids.foreign },
  wrongAmount: { amount: 126 }, wrongReference: { reference: 'OTHER' }, missingPayee: { upiIdSnapshot: null },
  arbitraryUrl: { upiUri: 'https://example.com/pay' }, brokenUrl: { upiUri: null },
  duplicateAmount: { upiUri: intent().upiUri + '&am=125.00' }, wrongUriAmount: { upiUri: intent().upiUri.replace('125.00', '126.00') },
  wrongUriPayee: { upiUri: intent().upiUri.replace('merchant', 'other') }, wrongUriReference: { upiUri: intent().upiUri.replace('PLN-TEST', 'OTHER') },
  wrongCurrency: { upiUri: intent().upiUri.replace('INR', 'USD') }, exponentialAmount: { upiUri: intent().upiUri.replace('125.00', '1.25e2') } })) {
  test(`payment denied for ${label} intent`, () => assert.equal(getOrderPaymentEligibility(order(), intent(patch)).canPay, false));
}
test('exact expiry boundary fails closed and missing intent fails closed', () => {
  const i = intent();
  assert.equal(getOrderPaymentEligibility(order(), i, i.expiresAt.getTime()).canPay, false);
  assert.equal(getOrderPaymentEligibility(order(), null).canPay, false);
  assert.equal(getOrderPaymentEligibility(null, i).canPay, false);
});

test('dismissal writes only one owner-scoped timestamp and is idempotent', async () => {
  const doc = order();
  let writes = 0;
  const fn = handler('patch', '/orders/:orderId/notification-dismissal', { Order: {
    findOneAndUpdate(filter, update) {
      assert.deepEqual(plain(filter), { _id: ids.order, clientId: ids.client, clientOrderAlertDismissedAt: null });
      assert.deepEqual(Object.keys(update.$set), ['clientOrderAlertDismissedAt']);
      if (doc.clientOrderAlertDismissedAt) return query(null);
      writes++; Object.assign(doc, update.$set); return query(doc);
    },
    findOne: filter => { assert.equal(filter.clientId, ids.client); return query(doc); },
  } });
  const first = await invoke(fn, { body: { paymentStatus: 'PAID', orderStatus: 'APPROVED', clientId: ids.foreign } });
  const second = await invoke(fn);
  assert.equal(first.code, 200); assert.deepEqual(first.body, second.body); assert.equal(writes, 1);
  assert.equal(doc.paymentStatus, 'PENDING'); assert.equal(doc.orderStatus, 'PENDING_APPROVAL');
});
test('invalid and foreign orders cannot be dismissed', async () => {
  const invalid = handler('patch', '/orders/:orderId/notification-dismissal');
  assert.equal((await invoke(invalid, { params: { orderId: 'invalid' } })).code, 404);
  const foreign = handler('patch', '/orders/:orderId/notification-dismissal', { Order: {
    findOneAndUpdate: filter => { assert.equal(filter.clientId, ids.client); return query(null); },
    findOne: filter => { assert.equal(filter.clientId, ids.client); return query(null); },
  } });
  assert.equal((await invoke(foreign)).code, 404);
});
test('dismissal database failure is reported, never acknowledged', async () => {
  const fn = handler('patch', '/orders/:orderId/notification-dismissal', { Order: {
    findOneAndUpdate() { throw new Error('offline'); },
  } });
  assert.equal((await invoke(fn)).code, 500);
});
test('legacy import is bounded, deduplicated and limited to owned UPI outcomes', async () => {
  let persisted;
  const fn = handler('post', '/orders/notification-dismissals/import', { Order: {
    updateMany(filter, update) {
      assert.deepEqual(plain(filter), { _id: { $in: [ids.order, ids.foreign] }, clientId: ids.client,
        paymentMethod: 'UPI', orderStatus: { $in: ['APPROVED', 'REJECTED'] }, clientOrderAlertDismissedAt: null });
      assert.deepEqual(Object.keys(update.$set), ['clientOrderAlertDismissedAt']);
      persisted = update.$set.clientOrderAlertDismissedAt; return query({});
    },
    find(filter) { assert.equal(filter.clientId, ids.client); return query([order({ clientOrderAlertDismissedAt: persisted })]); },
  } });
  const res = await invoke(fn, { body: { orderIds: [ids.order, ids.order, ids.foreign] } });
  assert.equal(res.code, 200); assert.deepEqual(res.body.dismissals, [{ id: ids.order, dismissedAt: persisted.toISOString() }]);
  for (const orderIds of [undefined, 'bad', [null], ['bad'], Array(51).fill(ids.order)]) {
    assert.equal((await invoke(fn, { body: { orderIds } })).code, 400);
  }
});

async function windowResponse(o, i) {
  return invoke(handler('get', '/orders/:orderId/payment-window', {
    Order: { findOne(filter) { assert.deepEqual(plain(filter), { _id: ids.order, clientId: ids.client }); return query(o); } },
    RechargeIntent: { findOne(filter) {
      assert.deepEqual(plain(filter), { _id: ids.intent, clientId: ids.client, purpose: 'PLAN_PURCHASE' }); return query(i);
    } },
  }));
}
test('payment-window returns exactly the original URI only when eligible', async () => {
  const i = intent();
  const res = await windowResponse(order({ clientOrderAlertDismissedAt: new Date() }), i);
  assert.equal(res.code, 200); assert.equal(res.body.intent.upiUri, i.upiUri);
  assert.equal(res.body.order.id, ids.order); assert.equal(res.body.order.paymentEligibility.canPay, true);
});
test('payment-window masks expired, claimed or malformed windows without preventing earlier-transfer claims', async () => {
  for (const [o, i] of [[order(), intent({ expiresAt: new Date(0) })],
    [order({ clientPaymentClaimedAt: new Date() }), intent()], [order(), intent({ upiUri: 'bad' })],
    [order(), intent({ status: 'OPEN' })]]) {
    const res = await windowResponse(o, i);
    assert.equal(res.code, 200); assert.equal(res.body.intent.upiUri, null);
    assert.equal(res.body.order.paymentEligibility.canPay, false);
  }
});
test('payment-window rejects foreign, terminal, mismatched and unavailable orders', async () => {
  assert.equal((await windowResponse(null, intent())).code, 404);
  for (const patch of [{ orderStatus: 'REJECTED' }, { paymentStatus: 'PAID' }, { paymentStatus: 'REFUNDED' },
    { paymentMethod: 'WALLET' }, { intentId: null }, { totalAmount: 999 }]) {
    assert.equal((await windowResponse(order(patch), intent())).code, 409);
  }
  assert.equal((await windowResponse(order(), null)).code, 409);
});
test('order history retains dismissals and obtains eligibility in one batch, not per order', async () => {
  const docs = [order({ clientOrderAlertDismissedAt: new Date() }), order({ _id: ids.foreign })];
  let lookups = 0;
  const fn = handler('get', '/orders', {
    Order: { find(filter) { assert.deepEqual(plain(filter), { clientId: ids.client }); return query(docs); } },
    RechargeIntent: { find(filter) { lookups++; assert.equal(filter.clientId, ids.client); return query([intent()]); } },
  });
  const res = await invoke(fn);
  assert.equal(res.code, 200); assert.equal(res.body.orders.length, 2); assert.equal(lookups, 1);
  assert.ok(res.body.orders[0].clientOrderAlertDismissedAt);
  assert.equal(res.body.orders[0].paymentEligibility.canPay, true);
});
