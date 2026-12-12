'use strict';

// Offline only. Route bodies run with explicit in-memory dependencies. The
// transaction simulator models document write conflicts and rollback; it is not
// a MongoDB replica-set integration test. Mongoose hydration opens no connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const mongoose = require('mongoose');
const { Order, ORDER_STATUS, PAYMENT_STATUS } = require('../src/models/Order');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const id = { order: 'a'.repeat(24), client: 'b'.repeat(24), admin: 'c'.repeat(24), wallet: 'd'.repeat(24), refund: 'e'.repeat(24) };
const baseOrder = extra => ({ _id: id.order, clientId: id.client, orderId: 'ORD-OFFLINE',
  orderStatus: 'PENDING_APPROVAL', paymentMethod: 'WALLET', paymentStatus: 'PAID',
  totalAmount: 1000, subtotal: 1000, subscriptionCreditsUsed: 300, walletCreditsUsed: 700,
  items: [{ planId: id.order, planTitle: 'Plan', quantity: 1, unitPrice: 1000, totalPrice: 1000 }], ...extra });
const query = value => ({ select() { return this; }, populate() { return this; }, sort() { return this; },
  lean() { return this; }, exec: async () => value, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });
const mainAdmin = { findById: () => query({ customRole: null }) };

function handler(file, method, route, mocks) {
  const source = read(`src/routes/${file}.js`);
  const start = source.indexOf(`router.${method}('${route}',`);
  const end = source.indexOf('\n});', start);
  assert.ok(start >= 0 && end > start);
  let fn;
  vm.runInNewContext(source.slice(start, end + 4), {
    router: { [method]: (_, callback) => { fn = callback; } },
    console: { log() {}, error() {} }, ORDER_STATUS, PAYMENT_STATUS,
    mongoose: { isValidObjectId: mongoose.isValidObjectId }, User: mainAdmin, ...mocks,
  });
  return fn;
}
async function invoke(fn, extra = {}) {
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = plain(body); return this; } };
  await fn({ user: { id: id.admin }, params: { orderId: id.order }, query: {}, body: {}, ...extra }, res);
  return res;
}

// Simulated transaction state is private to each request until commit.
function rejectionFixture({ concurrent = false, extra = {}, failAt = null, claimMiss = false, errorCode } = {}) {
  const state = { order: baseOrder(extra), wallet: { subscriptionCredits: 10, walletCredits: 20 }, ledger: [] };
  const events = { commits: 0, aborts: 0, ended: 0, notifications: [], pushes: [], claims: 0 };
  let owner = null, version = 0, reads = 0, failed = false, releaseReads;
  const bothRead = new Promise(resolve => { releaseReads = resolve; });
  const fail = point => {
    if (failAt === point && !failed) {
      failed = true;
      throw Object.assign(new Error(`Simulated ${point} failure`), errorCode ? { code: errorCode } : {});
    }
  };
  const check = session => { assert.ok(session?.active); assert.equal(owner, session); };
  const startSession = async () => ({
    active: false, order: null, wallet: null, ledger: [],
    startTransaction() { this.active = true; },
    async commitTransaction() {
      check(this); fail('commit');
      state.order = plain(this.order);
      if (this.wallet) state.wallet = plain(this.wallet);
      state.ledger.push(...plain(this.ledger));
      version++; owner = null; this.active = false; events.commits++;
    },
    async abortTransaction() {
      if (owner === this) owner = null;
      this.active = false; this.order = null; this.wallet = null; this.ledger = []; events.aborts++;
    },
    endSession() { events.ended++; },
  });
  const fn = handler('admin', 'post', '/orders/:orderId/reject', {
    mongoose: { startSession },
    creditLots: { managed: session => ({ session }), reverse: async ({ session, ledger, walletCredits, subscriptionCredits }) => {
      check(session); assert.equal(ledger.credits, walletCredits + subscriptionCredits); fail('allocation');
    } },
    Order: {
      findById: orderId => ({ session: async session => {
        assert.equal(orderId, id.order); assert.ok(session.active);
        session.snapshot = plain(state.order); session.version = version;
        if (concurrent && reads < 2) { reads++; if (reads === 2) releaseReads(); await bothRead; }
        const doc = { ...session.snapshot, save: async options => {
          assert.equal(options.session, session); check(session);
          session.order = plain(doc); fail('save');
        } };
        return doc;
      } }),
      updateOne: async (filter, update, { session }) => {
        assert.ok(session.active);
        assert.deepEqual(plain(filter), { _id: id.order, orderStatus: 'PENDING_APPROVAL' });
        assert.deepEqual(plain(update), { $set: { orderStatus: 'REJECTED' } });
        events.claims++;
        if (owner || session.version !== version) throw Object.assign(new Error('Write conflict'), { code: 112 });
        if (claimMiss || state.order.orderStatus !== filter.orderStatus) return { modifiedCount: 0 };
        owner = session; session.order = { ...session.snapshot, ...update.$set }; fail('claim');
        return { modifiedCount: 1 };
      },
    },
    Wallet: {
      findOne: () => ({ session: async session => { check(session); return { _id: id.wallet }; } }),
      findByIdAndUpdate: async (walletId, update, { session }) => {
        assert.equal(walletId, id.wallet); check(session);
        session.wallet = { subscriptionCredits: state.wallet.subscriptionCredits + update.$inc.subscriptionCredits,
          walletCredits: state.wallet.walletCredits + update.$inc.walletCredits };
        fail('wallet');
      },
    },
    WalletTransaction: {
      findOne: filter => ({ session: async session => {
        check(session); assert.deepEqual(plain(filter), { type: 'ORDER_REFUND', referenceId: id.order });
        return state.ledger.find(row => row.referenceId === filter.referenceId) || null;
      } }),
      create: async (docs, { session }) => {
        check(session); session.ledger.push(...docs.map(doc => ({ ...doc, _id: id.refund })));
        fail('ledger'); return session.ledger;
      },
    },
    TRANSACTION_TYPES: { ORDER_REFUND: 'ORDER_REFUND' }, NOTIFICATION_TYPES: { ORDER_REJECTED: 'ORDER_REJECTED' },
    ENTITY_TYPES: { ORDER: 'ORDER' },
    createNotification: async payload => { assert.equal(owner, null); events.notifications.push(payload); },
    pushNotificationService: { sendToUser: async (_, payload) => { assert.equal(owner, null); events.pushes.push(payload); } },
  });
  return { state, events, reject: () => invoke(fn) };
}

for (const [label, extra, refunds] of [
  ['wallet split', {}, 1],
  ['legacy manual review', { subscriptionCreditsUsed: undefined, walletCreditsUsed: undefined }, 0],
  ['unverified UPI', { paymentMethod: 'UPI', paymentStatus: 'PENDING' }, 0],
]) {
  test(`concurrent ${label} requests share an order claim and only one commits (simulated)`, async () => {
    const f = rejectionFixture({ concurrent: true, extra });
    const results = await Promise.all([f.reject(), f.reject()]);
    assert.deepEqual(results.map(r => r.code).sort(), [200, 409]);
    assert.equal(f.events.claims, 2, 'both requests must read pending state before competing');
    assert.equal(f.events.commits, 1); assert.equal(f.events.aborts, 1); assert.equal(f.events.ended, 2);
    assert.equal(f.state.ledger.length, refunds);
    assert.deepEqual(f.state.wallet, refunds ? { subscriptionCredits: 310, walletCredits: 720 } : { subscriptionCredits: 10, walletCredits: 20 });
    assert.equal(f.events.notifications.length, 1); assert.equal(f.events.pushes.length, 1);
    assert.equal(f.state.order.orderStatus, 'REJECTED');
    assert.equal((await f.reject()).code, 400);
    assert.equal(f.state.ledger.length, refunds);
  });
}

for (const failAt of ['claim', 'ledger', 'wallet', 'allocation', 'save', 'commit']) {
  test(`failure at ${failAt} rolls back the entire rejection; retry refunds once (simulated)`, async () => {
    const f = rejectionFixture({ failAt });
    const before = plain(f.state);
    assert.equal((await f.reject()).code, 500);
    assert.deepEqual(f.state, before);
    assert.equal(f.events.notifications.length, 0); assert.equal(f.events.pushes.length, 0);
    assert.equal((await f.reject()).code, 200);
    assert.equal(f.events.commits, 1); assert.equal(f.state.ledger.length, 1);
    assert.deepEqual(f.state.wallet, { subscriptionCredits: 310, walletCredits: 720 });
    assert.equal(f.events.notifications.length, 1);
  });
}

test('a lost conditional order claim never reaches wallet or ledger writes', async () => {
  const f = rejectionFixture({ claimMiss: true });
  const before = plain(f.state);
  assert.equal((await f.reject()).code, 409);
  assert.deepEqual(f.state, before);
  assert.equal(f.events.notifications.length, 0);
});

test('duplicate-key failures do not falsely announce a completed refund', async () => {
  const f = rejectionFixture({ failAt: 'ledger', errorCode: 11000 });
  const before = plain(f.state);
  const result = await f.reject();
  assert.equal(result.code, 409);
  assert.doesNotMatch(result.body.error, /already rejected and refunded|credits refunded/);
  assert.deepEqual(f.state, before);
});

// Tracking changes are limited to bookkeeping fields; no financial models are supplied.
function trackingFixture({ doc = baseOrder({ orderStatus: 'REJECTED', manualAdjustmentRequiredAt: new Date(0),
  manualAdjustmentReason: 'SPLIT_NOT_RECORDED', manualAdjustmentResolvedAt: null }), caller = { customRole: null }, matchedCount = 1 } = {}) {
  const calls = [];
  const fn = handler('admin', 'patch', '/orders/:orderId/manual-adjustment', {
    User: { findById: () => query(caller) },
    Order: {
      findById: () => query(doc),
      updateOne: async (filter, update) => {
        assert.equal(filter.orderStatus, 'REJECTED');
        assert.deepEqual(plain(filter.manualAdjustmentRequiredAt), { $ne: null });
        assert.equal(filter.manualAdjustmentResolvedAt, doc.manualAdjustmentResolvedAt || null);
        assert.deepEqual(Object.keys(update), ['$set']);
        assert.deepEqual(Object.keys(update.$set).sort(), ['manualAdjustmentResolvedAt', 'manualAdjustmentResolvedBy']);
        calls.push(plain({ filter, update }));
        if (matchedCount) Object.assign(doc, update.$set);
        return { matchedCount };
      },
    },
  });
  return { calls, doc, update: body => invoke(fn, { body }), fn };
}

test('resolve and reopen persist only tracking metadata, retaining charge/payment/order history', async () => {
  const f = trackingFixture();
  const before = plain(f.doc);
  const done = await f.update({ resolved: true, totalAmount: 9999, paymentStatus: 'REFUNDED', walletCredits: 9999 });
  assert.equal(done.code, 200); assert.equal(done.body.order.manualAdjustmentPending, false);
  assert.equal(f.doc.manualAdjustmentResolvedBy, id.admin); assert.ok(f.doc.manualAdjustmentResolvedAt);
  assert.match(done.body.message, /No credits were moved/);
  const reopened = await f.update({ resolved: false });
  assert.equal(reopened.code, 200); assert.equal(reopened.body.order.manualAdjustmentPending, true);
  assert.equal(f.doc.manualAdjustmentResolvedBy, null); assert.equal(f.doc.manualAdjustmentResolvedAt, null);
  const after = plain(f.doc); delete after.manualAdjustmentResolvedBy;
  assert.deepEqual(after, before);
});

test('tracking rejects implicit or malformed completion requests', async () => {
  const f = trackingFixture();
  for (const body of [undefined, {}, { resolved: 'false' }, { resolved: 1 }, { resolved: null }]) {
    assert.equal((await f.update(body)).code, 400);
  }
  assert.equal(f.calls.length, 0);
});

test('tracking rejects sub-admins and missing callers without touching the order', async () => {
  for (const caller of [null, { customRole: { name: 'Employee' } }]) {
    const f = trackingFixture({ caller });
    assert.equal((await f.update({ resolved: true })).code, 403);
    assert.equal(f.calls.length, 0);
  }
});

test('tracking does not backfill historical untracked orders or change non-rejected orders', async () => {
  for (const doc of [baseOrder({ orderStatus: 'REJECTED' }), baseOrder({ manualAdjustmentRequiredAt: new Date() })]) {
    const before = plain(doc), f = trackingFixture({ doc });
    assert.equal((await f.update({ resolved: true })).code, 400);
    assert.equal(f.calls.length, 0); assert.deepEqual(plain(doc), before);
  }
});

test('tracking reports invalid IDs, missing orders and concurrent state changes', async () => {
  const f = trackingFixture();
  assert.equal((await invoke(f.fn, { params: { orderId: 'invalid' }, body: { resolved: true } })).code, 400);
  assert.equal((await trackingFixture({ doc: null }).update({ resolved: true })).code, 404);
  const stale = trackingFixture({ matchedCount: 0 });
  assert.equal((await stale.update({ resolved: true })).code, 409);
  assert.equal(stale.doc.manualAdjustmentResolvedAt, null);
});

const snapshots = [
  baseOrder({ subscriptionCreditsUsed: undefined, walletCreditsUsed: undefined }),
  baseOrder({ subscriptionCreditsUsed: 1000, walletCreditsUsed: undefined }),
  baseOrder({ subscriptionCreditsUsed: 0, walletCreditsUsed: 0, totalAmount: 0 }),
  baseOrder({ orderStatus: 'REJECTED', manualAdjustmentRequiredAt: new Date(0), manualAdjustmentReason: 'SPLIT_INCONSISTENT' }),
  baseOrder({ orderStatus: 'REJECTED', manualAdjustmentRequiredAt: new Date(0), manualAdjustmentResolvedAt: new Date(1) }),
];

test('Admin Orders endpoint exposes genuine split provenance and persistent pending/resolved tracking', async () => {
  const queries = [];
  const fn = handler('admin', 'get', '/orders', { Order: { find: filter => { queries.push(plain(filter)); return query(snapshots); } } });
  const result = await invoke(fn, { query: { manualAdjustment: 'pending' } });
  assert.equal(result.code, 200);
  assert.deepEqual(queries[0], { orderStatus: 'REJECTED', manualAdjustmentRequiredAt: { $ne: null }, manualAdjustmentResolvedAt: null });
  assert.deepEqual(result.body.orders.map(o => o.splitRecorded), [false, false, true, true, true]);
  assert.deepEqual(result.body.orders.map(o => o.manualAdjustmentPending), [false, false, false, true, false]);
  assert.equal(result.body.orders[3].manualAdjustmentReason, 'SPLIT_INCONSISTENT');
  assert.equal(result.body.orders[4].manualAdjustmentResolvedAt, new Date(1).toISOString());
  assert.equal(result.body.orders[0].subscriptionCreditsUsed, 0);
  await invoke(fn, { query: { status: 'APPROVED' } });
  assert.deepEqual(queries[1], { orderStatus: 'APPROVED' });
});

test('Admin manual queue remains main-admin only', async () => {
  const fn = handler('admin', 'get', '/orders', { User: { findById: () => query({ customRole: {} }) } });
  assert.equal((await invoke(fn, { query: { manualAdjustment: 'pending' } })).code, 403);
});

for (const route of ['/orders', '/orders/:orderId']) {
  test(`Client ${route} serializer preserves refund reasons and ownership without financial writes`, async () => {
    const fn = handler('client', 'get', route, {
      Order: {
        find: filter => { assert.equal(filter.clientId, id.admin); return query(snapshots); },
        findOne: filter => { assert.equal(filter.clientId, id.admin); return query(snapshots[3]); },
      },
      getOrderPaymentEligibility: () => ({ canPay: false }),
      clientOrderItems: require('../src/utils/planCommerce').clientOrderItems,
    });
    const result = await invoke(fn);
    assert.equal(result.code, 200);
    const o = route === '/orders' ? result.body.orders[3] : result.body.order;
    assert.equal(o.manualAdjustmentPending, true);
    assert.equal(o.manualAdjustmentReason, 'SPLIT_INCONSISTENT');
    assert.equal(o.splitRecorded, true); assert.equal(o.subscriptionCreditsUsed, 300); assert.equal(o.walletCreditsUsed, 700);
    assert.equal(o.paymentStatus, 'PAID');
    if (route === '/orders') {
      assert.equal(result.body.orders[0].splitRecorded, false);
      assert.equal(result.body.orders[0].subscriptionCreditsUsed, null);
      assert.equal(result.body.orders[4].manualAdjustmentResolved, true);
    }
  });
}

// Real Mongoose hydration/validation, disconnected and without .save()/queries.
for (const [label, patch, defaults] of [
  ['missing', { subscriptionCreditsUsed: undefined, walletCreditsUsed: undefined }, [true, true]],
  ['partial subscription', { subscriptionCreditsUsed: 1000, walletCreditsUsed: undefined }, [false, true]],
  ['partial wallet', { subscriptionCreditsUsed: undefined, walletCreditsUsed: 1000 }, [true, false]],
  ['explicit zero', { totalAmount: 0, subscriptionCreditsUsed: 0, walletCreditsUsed: 0 }, [false, false]],
  ['recorded mixed', {}, [false, false]],
  ['recorded inconsistent', { walletCreditsUsed: 500 }, [false, false]],
]) {
  test(`Mongoose hydration retains ${label} source provenance without connecting`, () => {
    const doc = Order.hydrate(plain(baseOrder(patch)));
    assert.deepEqual([doc.$isDefault('subscriptionCreditsUsed'), doc.$isDefault('walletCreditsUsed')], defaults);
    assert.equal(doc.manualAdjustmentRequiredAt, null); assert.equal(doc.manualAdjustmentReason, null);
    assert.equal(doc.manualAdjustmentResolvedAt, null); assert.equal(doc.manualAdjustmentResolvedBy, null);
    assert.equal(doc.orderStatus, 'PENDING_APPROVAL'); assert.equal(doc.paymentStatus, 'PAID');
    assert.equal(mongoose.connection.readyState, 0);
  });
}

test('Mongoose tracking fields validate independently of existing statuses and need no new index', () => {
  for (const reason of ['SPLIT_NOT_RECORDED', 'SPLIT_INCONSISTENT', null]) {
    const doc = Order.hydrate(baseOrder({ manualAdjustmentRequiredAt: new Date(), manualAdjustmentReason: reason,
      manualAdjustmentResolvedAt: new Date(), manualAdjustmentResolvedBy: id.admin, orderStatus: 'REJECTED' }));
    assert.equal(doc.validateSync(), undefined);
    assert.equal(doc.paymentStatus, 'PAID');
  }
  const invalid = Order.hydrate(baseOrder({ manualAdjustmentReason: 'GUESS' }));
  assert.ok(invalid.validateSync().errors.manualAdjustmentReason);
  assert.equal(Order.schema.indexes().some(([fields]) => Object.keys(fields).some(field => field.startsWith('manualAdjustment'))), false);
  assert.equal(mongoose.connection.readyState, 0);
});
