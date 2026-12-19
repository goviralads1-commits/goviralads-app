'use strict';

// Focused offline refund checks: no .env, database, wallet, payment, network,
// or deployment access. Handlers are extracted from the router source and run
// against explicit mocks, matching the existing route-safety test pattern.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const ADMIN = 'src/routes/admin.js';

// The generic task PATCH enforces its guards through the shared field lists and
// validators in crmActions/taskActions.js, which the Manager AI action path
// imports as well. The handler sandbox is handed the real exports, so these
// tests prove the route refuses exactly the fields production refuses instead
// of maintaining a second copy of the list that can drift out of sync.
const {
  TASK_IMMUTABLE_FIELDS,
  TASK_FINANCIAL_FIELDS,
  TASK_COMPLETED_BLOCKED_FIELDS,
  assignmentValidationError,
} = require('../src/services/crmActions/taskActions');

const ID = {
  order: 'a'.repeat(24),
  task: 'b'.repeat(24),
  wallet: 'c'.repeat(24),
  client: 'd'.repeat(24),
  admin: 'e'.repeat(24),
  payment: 'f'.repeat(24),
  refund: '9'.repeat(24),
};

const ORDER_STATUS = {
  PENDING_APPROVAL: 'PENDING_APPROVAL', APPROVED: 'APPROVED', REJECTED: 'REJECTED',
  IN_PROGRESS: 'IN_PROGRESS', COMPLETED: 'COMPLETED',
};
const PAYMENT_STATUS = { PENDING: 'PENDING', PAID: 'PAID', REFUNDED: 'REFUNDED' };
const TASK_STATUS = {
  PENDING_APPROVAL: 'PENDING_APPROVAL', PENDING: 'PENDING', ACTIVE: 'ACTIVE',
  COMPLETED: 'COMPLETED', CANCELLED: 'CANCELLED', LISTED: 'LISTED',
};
const TRANSACTION_TYPES = {
  ORDER_PAYMENT: 'ORDER_PAYMENT', ORDER_REFUND: 'ORDER_REFUND',
  REFUND: 'REFUND', ADMIN_ADJUSTMENT: 'ADMIN_ADJUSTMENT',
};
const NOTIFICATION_TYPES = {
  TASK_STATUS_CHANGED: 'TASK_STATUS_CHANGED', ORDER_REJECTED: 'ORDER_REJECTED',
  WALLET_ADJUSTED: 'WALLET_ADJUSTED',
};
const ENTITY_TYPES = { TASK: 'TASK', ORDER: 'ORDER', WALLET: 'WALLET' };

function routeSource(method, route) {
  const source = read(ADMIN);
  const start = source.indexOf(`router.${method}('${route}',`);
  assert.ok(start >= 0, `${method.toUpperCase()} ${route} not found`);
  const end = source.indexOf('\n});', start);
  assert.ok(end > start, `${method.toUpperCase()} ${route} has no end`);
  return source.slice(start, end + 4);
}

function loadHandler(method, route, mocks) {
  let callback;
  vm.runInNewContext(routeSource(method, route), {
    router: { [method]: (_, fn) => { callback = fn; } },
    console: { log() {}, error() {} },
    ...mocks,
  });
  assert.equal(typeof callback, 'function');
  return callback;
}

function response() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

// Objects created inside the VM sandbox carry that realm's prototypes, so
// values that cross back into the host are normalized before deep comparison.
const plain = value => JSON.parse(JSON.stringify(value));

// A handler fixture with a wallet, one task/order document, an optional
// payment ledger row reachable through order.transactionId and an optional
// historical REFUND row reachable through the duplicate-refund guard.
function fixture({ order = null, task = null, paymentTx = null, refundTx = null } = {}) {
  const calls = {
    walletLookups: 0, walletIncrements: [], ledgerLookups: 0, writes: [],
    ledgerRefundLookups: 0, refundWriteFailures: 0, rejectionClaims: [],
    notifications: [], pushes: [], commissionReversals: [], commits: 0, aborts: 0,
  };
  const wallet = { _id: ID.wallet, clientId: ID.client };

  const walletQuery = () => {
    const query = {
      exec: async () => wallet,
      session() { return query; },
      then(resolve, reject) { return Promise.resolve(wallet).then(resolve, reject); },
    };
    return query;
  };
  const docQuery = doc => ({
    exec: async () => doc,
    session() { return this; },
    then(resolve, reject) { return Promise.resolve(doc).then(resolve, reject); },
  });

  const Wallet = {
    findOne: () => { calls.walletLookups++; return walletQuery(); },
    findByIdAndUpdate: async (id, update) => { calls.walletIncrements.push(plain({ id, update })); return wallet; },
  };
  const WalletTransaction = {
    create: async docs => {
      if (calls.refundWriteFailures > 0) {
        calls.refundWriteFailures--;
        throw new Error('simulated transaction write failure');
      }
      const list = Array.isArray(docs) ? docs : [docs];
      calls.writes.push(...list);
      const created = list.map(doc => ({ ...doc, _id: ID.refund }));
      return Array.isArray(docs) ? created : created[0];
    },
    findById: id => { calls.ledgerLookups++; return docQuery(id === ID.payment ? paymentTx : null); },
    findOne: query => {
      calls.ledgerRefundLookups++;
      const row = refundTx && String(query.referenceId) === String(refundTx.referenceId) ? refundTx : null;
      return docQuery(row);
    },
  };
  const Task = { findById: () => docQuery(task) };
  const Order = {
    findById: () => docQuery(order),
    updateOne: async (filter, update, options) => {
      assert.equal(options.session, session);
      calls.rejectionClaims.push(plain({ filter, update }));
      return { modifiedCount: order?.orderStatus === filter.orderStatus ? 1 : 0 };
    },
  };
  const session = {
    startTransaction() {},
    async commitTransaction() { calls.commits++; },
    async abortTransaction() { calls.aborts++; },
    endSession() {},
  };

  const mocks = {
    Task, Order, Wallet, WalletTransaction,
    creditLots: { managed: s => ({ session: s }), reverse: async ({ session: s, walletCredits, subscriptionCredits, ledger }) => {
      assert.equal(s, session); assert.equal(walletCredits + subscriptionCredits, ledger.credits);
    } },
    mongoose: { startSession: async () => session },
    User: { findById: () => ({ populate: async () => ({ customRole: null }) }) },
    createNotification: async payload => { calls.notifications.push(payload); },
    pushNotificationService: { sendToUser: async (userId, payload) => { calls.pushes.push({ userId, payload }); } },
    reverseCommissionForTask: async (id, reason) => { calls.commissionReversals.push({ id, reason }); },
    TASK_IMMUTABLE_FIELDS, TASK_FINANCIAL_FIELDS, TASK_COMPLETED_BLOCKED_FIELDS,
    assignmentValidationError,
    require: name => {
      if (name === '../models/Wallet') return Wallet;
      if (name === '../models/WalletTransaction') return WalletTransaction;
      throw new Error(`Unexpected require ${name}`);
    },
    ORDER_STATUS, PAYMENT_STATUS, TASK_STATUS, TRANSACTION_TYPES, NOTIFICATION_TYPES, ENTITY_TYPES,
  };

  return {
    calls,
    run: async (method, route, req) => {
      const res = response();
      await loadHandler(method, route, mocks)(req, res);
      return res;
    },
  };
}

function walletOrder(overrides = {}) {
  return {
    _id: ID.order,
    orderId: 'ORD-WALLET-1',
    clientId: ID.client,
    paymentMethod: 'WALLET',
    paymentStatus: PAYMENT_STATUS.PAID,
    orderStatus: ORDER_STATUS.PENDING_APPROVAL,
    totalAmount: 1000,
    subscriptionCreditsUsed: 300,
    walletCreditsUsed: 700,
    transactionId: null,
    clientPaymentClaimedAt: null,
    items: [{ planTitle: 'Growth' }],
    async save() { this.saved = true; },
    ...overrides,
  };
}

function pendingTask(overrides = {}) {
  return {
    _id: ID.task,
    clientId: ID.client,
    title: 'Growth Plan',
    status: TASK_STATUS.PENDING_APPROVAL,
    creditsUsed: 0,
    // A pre-split task carries 0/0 here, which is exactly how the refund guards
    // recognise an unrecoverable legacy split.
    subscriptionCreditsUsed: 0,
    walletCreditsUsed: 0,
    creditsRefunded: 0,
    creditsRefundedAt: null,
    creditCost: 1000,
    orderId: null,
    isListedInPlans: false,
    commissionEarned: 0,
    async save() { this.saved = true; },
    ...overrides,
  };
}

// Simulates a document read from MongoDB: only the listed paths were stored,
// so Mongoose has to supply the schema default for everything else. This is
// what lets the tests exercise the real $isDefault() branch instead of the
// plain-object presence fallback.
function withStoredSplit(doc, storedPaths = []) {
  const stored = new Set(storedPaths);
  doc.$isDefault = path => !stored.has(path);
  return doc;
}

const rejectOrder = (f, body = { reason: 'Rejected in test' }) => f.run(
  'post', '/orders/:orderId/reject',
  { user: { id: ID.admin }, params: { orderId: ID.order }, body },
);

const patchTask = (f, body) => f.run('patch', '/tasks/:taskId', { params: { taskId: ID.task }, body });

// ---------------------------------------------------------------- orders ----

test('direct UPI rejection never refunds, even when the client claimed a payment', async () => {
  const order = walletOrder({
    orderId: 'ORD-UPI-1',
    paymentMethod: 'UPI',
    paymentStatus: PAYMENT_STATUS.PENDING,
    subscriptionCreditsUsed: 0,
    walletCreditsUsed: 0,
    clientPaymentClaimedAt: new Date('2026-12-01T10:00:00Z'),
  });
  const f = fixture({ order });
  const res = await rejectOrder(f, { reason: 'No bank receipt' });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.order.refundAmount, 0);
  assert.equal(f.calls.walletLookups, 0, 'UPI rejection must not even read the wallet');
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(f.calls.notifications.length, 1);
  assert.doesNotMatch(f.calls.notifications[0].message, /refunded to|have been returned|credits refunded/i);
  assert.doesNotMatch(f.calls.pushes[0].payload.body, /credits refunded/i);
  assert.equal(order.orderStatus, ORDER_STATUS.REJECTED);
  assert.equal(order.paymentStatus, PAYMENT_STATUS.PENDING, 'an unverified claim must not change payment status');
  assert.equal(order.refundedAt, undefined);
  assert.equal(order.refundTransactionId, undefined);
  assert.match(res.body.message, /No wallet refund was required/);
  assert.equal(f.calls.commits, 1);
});

test('wallet rejection restores the subscription and wallet shares exactly', async () => {
  const order = walletOrder();
  const f = fixture({ order });
  const res = await rejectOrder(f);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(f.calls.walletIncrements, [{
    id: ID.wallet,
    update: { $inc: { subscriptionCredits: 300, walletCredits: 700 } },
  }]);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.writes[0].type, TRANSACTION_TYPES.ORDER_REFUND);
  assert.equal(f.calls.writes[0].amount, 1000);
  assert.equal(f.calls.writes[0].credits, 1000);
  assert.equal(f.calls.writes[0].referenceId, ID.order);
  assert.equal(order.paymentStatus, PAYMENT_STATUS.REFUNDED);
  assert.equal(order.refundTransactionId, ID.refund);
  assert.equal(res.body.order.refundAmount, 1000);
  assert.match(res.body.message, /1000 credits refunded/);
  assert.match(f.calls.notifications[0].message, /300 subscription credits and 700 wallet credits/);
});

test('subscription-only rejection returns credits to the subscription pool only', async () => {
  const order = walletOrder({ subscriptionCreditsUsed: 1000, walletCreditsUsed: 0 });
  const f = fixture({ order });
  const res = await rejectOrder(f);

  assert.deepEqual(f.calls.walletIncrements, [{
    id: ID.wallet,
    update: { $inc: { subscriptionCredits: 1000, walletCredits: 0 } },
  }]);
  assert.equal(f.calls.writes[0].amount, 1000);
  assert.equal(res.body.order.refundAmount, 1000);
});

test('a legacy wallet order with no recorded split is rejected without an automatic refund', async () => {
  // Both split paths are absent, exactly like the 15 pending production
  // orders. The ledger still holds the original ORDER_PAYMENT, but it cannot
  // prove which pool was charged, so it must not be used to assign wallet
  // credits.
  const order = walletOrder({
    subscriptionCreditsUsed: undefined,
    walletCreditsUsed: undefined,
    totalAmount: 1000,
    transactionId: ID.payment,
  });
  const f = fixture({ order, paymentTx: { _id: ID.payment, type: TRANSACTION_TYPES.ORDER_PAYMENT, amount: -1000 } });
  const res = await rejectOrder(f);

  assert.equal(res.statusCode, 200);
  assert.equal(f.calls.walletLookups, 1);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(f.calls.ledgerLookups, 0, 'the order ledger must no longer infer a refund source');
  assert.equal(order.orderStatus, ORDER_STATUS.REJECTED);
  assert.equal(order.paymentStatus, PAYMENT_STATUS.PAID, 'no refund means payment status is unchanged');
  assert.equal(order.refundedAt, undefined);
  assert.equal(order.refundTransactionId, undefined);
  assert.equal(res.body.order.refundAmount, 0);
  assert.equal(res.body.order.requiresManualAdjustment, true);
  assert.match(res.body.message, /original credit split was not fully recorded/);
  assert.match(res.body.message, /Adjust the client wallet manually/);
  assert.match(f.calls.notifications[0].message, /manual review and adjustment are required/i);
  assert.doesNotMatch(f.calls.notifications[0].message, /have been returned|credits refunded/i);
  assert.doesNotMatch(f.calls.pushes[0].payload.body, /\(?:refunded|returned\)/i);
});

test('a legacy wallet order is not refunded even when the ledger amount is smaller than the price', async () => {
  const order = walletOrder({
    subscriptionCreditsUsed: undefined,
    walletCreditsUsed: undefined,
    totalAmount: 1000,
    transactionId: ID.payment,
  });
  const f = fixture({ order, paymentTx: { _id: ID.payment, type: TRANSACTION_TYPES.ORDER_PAYMENT, amount: -800 } });
  const res = await rejectOrder(f);

  assert.equal(f.calls.writes.length, 0);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.equal(res.body.order.refundAmount, 0);
  assert.equal(res.body.order.requiresManualAdjustment, true);
});

test('a recorded 0/0 split is a genuine zero deduction, not a legacy record', async () => {
  const order = walletOrder({
    subscriptionCreditsUsed: 0, walletCreditsUsed: 0, totalAmount: 0, transactionId: ID.payment,
  });
  const f = fixture({ order });
  const res = await rejectOrder(f);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(f.calls.ledgerLookups, 0);
  assert.equal(res.body.order.refundAmount, 0);
  assert.equal(res.body.order.requiresManualAdjustment, false, 'a recorded 0/0 must not ask for a manual adjustment');
  assert.match(res.body.message, /No credits were deducted/);
  assert.match(f.calls.notifications[0].message, /no refund was issued/);
});

test('a recorded 0/0 split that contradicts the order total needs manual review', async () => {
  // Both pools are stored, but a 1000-credit order cannot have deducted 0.
  // The record is inconsistent, so it must not be refunded or silently closed.
  const order = withStoredSplit(walletOrder({
    subscriptionCreditsUsed: 0, walletCreditsUsed: 0, totalAmount: 1000,
  }), ['subscriptionCreditsUsed', 'walletCreditsUsed']);
  const f = fixture({ order });
  const res = await rejectOrder(f);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(res.body.order.refundAmount, 0);
  assert.equal(res.body.order.requiresManualAdjustment, true);
  assert.equal(order.paymentStatus, PAYMENT_STATUS.PAID);
});

test('a partial order split is never auto-refunded even when it equals the charge', async () => {
  // Only the subscription pool was stored; wallet is a schema default. The
  // stored value happens to equal the order total, which must still not be
  // enough to move credits into that pool automatically.
  const order = withStoredSplit(walletOrder({
    subscriptionCreditsUsed: 300, walletCreditsUsed: 0, totalAmount: 300, transactionId: ID.payment,
  }), ['subscriptionCreditsUsed']);
  const f = fixture({ order, paymentTx: { _id: ID.payment, type: TRANSACTION_TYPES.ORDER_PAYMENT, amount: -300 } });
  const res = await rejectOrder(f);

  assert.equal(res.statusCode, 200);
  assert.equal(f.calls.walletLookups, 1);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(f.calls.ledgerLookups, 0, 'a partial split must never be completed from ledger evidence');
  assert.equal(res.body.order.refundAmount, 0);
  assert.equal(res.body.order.requiresManualAdjustment, true);
  assert.equal(order.orderStatus, ORDER_STATUS.REJECTED);
  assert.equal(order.paymentStatus, PAYMENT_STATUS.PAID);
  assert.equal(order.refundedAt, undefined);
  assert.equal(order.refundTransactionId, undefined);
  assert.match(res.body.message, /original credit split was not fully recorded/);
  assert.doesNotMatch(f.calls.notifications[0].message, /have been returned/);
});

test('a partial wallet-only order split is never auto-refunded when its sum misses the charge', async () => {
  const order = withStoredSplit(walletOrder({
    subscriptionCreditsUsed: 0, walletCreditsUsed: 300, totalAmount: 1000,
  }), ['walletCreditsUsed']);
  const f = fixture({ order });
  const res = await rejectOrder(f);

  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(res.body.order.refundAmount, 0);
  assert.equal(res.body.order.requiresManualAdjustment, true);
  assert.equal(order.paymentStatus, PAYMENT_STATUS.PAID);
});

test('a complete split that does not reconcile with the order total needs manual review', async () => {
  // Both pools are recorded, but 300 + 700 does not explain a 1200 charge.
  const order = withStoredSplit(walletOrder({
    subscriptionCreditsUsed: 300, walletCreditsUsed: 700, totalAmount: 1200,
  }), ['subscriptionCreditsUsed', 'walletCreditsUsed']);
  const f = fixture({ order });
  const res = await rejectOrder(f);

  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(res.body.order.refundAmount, 0);
  assert.equal(res.body.order.requiresManualAdjustment, true);
  assert.equal(order.paymentStatus, PAYMENT_STATUS.PAID);
});

test('an unrelated ledger row is never treated as a payment or a source', async () => {
  const order = walletOrder({
    subscriptionCreditsUsed: undefined, walletCreditsUsed: undefined, totalAmount: 1000, transactionId: ID.payment,
  });
  const f = fixture({ order, paymentTx: { _id: ID.payment, type: TRANSACTION_TYPES.ADMIN_ADJUSTMENT, amount: 5000 } });
  const res = await rejectOrder(f);

  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(res.body.order.refundAmount, 0);
  assert.equal(res.body.order.requiresManualAdjustment, true);
});

test('repeated order rejection refunds and notifies only once', async () => {
  const f = fixture({ order: walletOrder() });
  assert.equal((await rejectOrder(f)).statusCode, 200);
  assert.equal((await rejectOrder(f)).statusCode, 400);
  assert.equal(f.calls.rejectionClaims.length, 1);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.walletIncrements.length, 1);
  assert.equal(f.calls.notifications.length, 1);
  assert.equal(f.calls.pushes.length, 1);
  assert.equal(f.calls.commits, 1);
});

test('order refund markers block replay even with a reset pending status', async () => {
  for (const marker of [{ paymentStatus: 'REFUNDED' }, { refundTransactionId: ID.refund }, { refundedAt: new Date() }]) {
    const f = fixture({ order: walletOrder(marker) });
    assert.equal((await rejectOrder(f)).statusCode, 409);
    assert.equal(f.calls.rejectionClaims.length, 0);
    assert.equal(f.calls.writes.length, 0);
    assert.equal(f.calls.walletIncrements.length, 0);
    assert.equal(f.calls.commits, 0);
  }
});

test('an existing ORDER_REFUND row blocks replay without claiming completion', async () => {
  const f = fixture({ order: walletOrder(), refundTx: { referenceId: ID.order, type: 'ORDER_REFUND' } });
  const res = await rejectOrder(f);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /already has a refund transaction/);
  assert.doesNotMatch(res.body.error, /already rejected and refunded/);
  assert.equal(f.calls.writes.length, 0);
  assert.equal(f.calls.walletIncrements.length, 0);
  assert.equal(f.calls.notifications.length, 0);
  assert.equal(f.calls.commits, 0);
  assert.equal(f.calls.aborts, 1);
});

test('failed order refund can retry without a duplicate credit or notification', async () => {
  const order = walletOrder();
  const f = fixture({ order });
  f.calls.refundWriteFailures = 1;
  assert.equal((await rejectOrder(f)).statusCode, 500);
  assert.equal(order.orderStatus, 'PENDING_APPROVAL');
  assert.equal(f.calls.walletIncrements.length, 0);
  assert.equal(f.calls.notifications.length, 0);
  assert.equal((await rejectOrder(f)).statusCode, 200);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.walletIncrements.length, 1);
  assert.equal(f.calls.notifications.length, 1);
});

for (const [label, split, reason] of [
  ['missing', { subscriptionCreditsUsed: undefined, walletCreditsUsed: undefined }, 'SPLIT_NOT_RECORDED'],
  ['partial', { subscriptionCreditsUsed: 1000, walletCreditsUsed: undefined }, 'SPLIT_NOT_RECORDED'],
  ['null', { subscriptionCreditsUsed: 1000, walletCreditsUsed: null, $isDefault: () => false }, 'SPLIT_NOT_RECORDED'],
  ['inconsistent', { subscriptionCreditsUsed: 300, walletCreditsUsed: 500 }, 'SPLIT_INCONSISTENT'],
  ['positive zero split', { subscriptionCreditsUsed: 0, walletCreditsUsed: 0 }, 'SPLIT_INCONSISTENT'],
  ['zero charge positive split', { totalAmount: 0, subscriptionCreditsUsed: 300, walletCreditsUsed: 500 }, 'SPLIT_INCONSISTENT'],
]) {
  test(`manual order tracking and all rejection payloads preserve the ${label} reason`, async () => {
    const order = walletOrder(split);
    const f = fixture({ order });
    const res = await rejectOrder(f);
    assert.equal(res.statusCode, 200);
    assert.ok(order.manualAdjustmentRequiredAt);
    assert.equal(order.manualAdjustmentReason, reason);
    assert.equal(order.manualAdjustmentResolvedAt, null);
    assert.equal(order.manualAdjustmentResolvedBy, null);
    assert.equal(order.paymentStatus, 'PAID');
    assert.equal(res.body.order.refundAmount, 0);
    assert.equal(res.body.order.manualAdjustmentReason, reason);
    assert.equal(f.calls.walletIncrements.length, 0);
    assert.equal(f.calls.writes.length, 0);
    const notification = f.calls.notifications[0];
    assert.equal(notification.emailData.manualAdjustmentReason, reason);
    assert.equal(notification.emailData.refundCompleted, false);
    for (const text of [res.body.message, notification.message, f.calls.pushes[0].payload.body]) {
      assert.match(text, /manual review/i);
      assert.doesNotMatch(text, /credits refunded|have been returned/i);
      if (reason === 'SPLIT_INCONSISTENT') {
        assert.match(text, /recorded credit split does not match/);
        assert.doesNotMatch(text, /not recorded|no recorded/);
      } else {
        assert.match(text, /original credit split was not fully recorded/);
      }
    }
  });
}

test('zero-value and successful automatic refunds never enter the manual queue', async () => {
  for (const split of [{}, { totalAmount: 0, subscriptionCreditsUsed: 0, walletCreditsUsed: 0 }]) {
    const order = walletOrder(split);
    const f = fixture({ order });
    const res = await rejectOrder(f);
    assert.equal(res.statusCode, 200);
    assert.equal(order.manualAdjustmentRequiredAt, undefined);
    assert.equal(res.body.order.requiresManualAdjustment, false);
    assert.equal(f.calls.notifications[0].emailData.refundCompleted, order.totalAmount > 0);
    if (!order.totalAmount) {
      for (const text of [res.body.message, f.calls.notifications[0].message, f.calls.pushes[0].payload.body]) {
        assert.match(text, /no refund was issued/);
        assert.doesNotMatch(text, /credits refunded|have been returned/);
      }
    }
  }
});

// ----------------------------------------------------------- task trash ----

test('trash refuses an order-linked task so the order flow stays authoritative', async () => {
  const task = pendingTask({ orderId: ID.order, status: TASK_STATUS.IN_PROGRESS, creditsUsed: 0, creditCost: 1000 });
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /belongs to an order/);
  assert.equal(f.calls.walletLookups, 0);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.isDeleted, undefined);
  assert.equal(task.saved, undefined);
});

test('trashing a task that charged nothing never mints a refund from creditCost', async () => {
  const task = pendingTask({ creditsUsed: 0, creditCost: 1000 });
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.message, 'Task moved to trash');
  assert.equal(f.calls.walletLookups, 0);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.deepEqual(f.calls.commissionReversals, []);
  assert.equal(task.isDeleted, true);
});

test('trashing a task restores the 70/30 deduction split exactly', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, commissionEarned: 40,
    subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(f.calls.walletIncrements, [{
    id: ID.wallet,
    update: { $inc: { subscriptionCredits: 70, walletCredits: 30 } },
  }]);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.writes[0].type, TRANSACTION_TYPES.REFUND);
  assert.equal(f.calls.writes[0].amount, 100);
  assert.equal(f.calls.writes[0].credits, 100);
  assert.equal(f.calls.writes[0].referenceId, ID.task);
  assert.equal(f.calls.commissionReversals.length, 1);
  assert.equal(res.body.refundAmount, 100);
  assert.equal(res.body.subscriptionRefund, 70);
  assert.equal(res.body.walletRefund, 30);
  assert.match(res.body.message, /100 credits refunded \(70 subscription \+ 30 wallet\)/);
  assert.equal(task.creditsRefunded, 100);
  assert.ok(task.creditsRefundedAt);
});

test('trashing a subscription-only task returns nothing to the wallet pool', async () => {
  const task = pendingTask({
    creditsUsed: 500, creditCost: 500, subscriptionCreditsUsed: 500, walletCreditsUsed: 0,
  });
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.deepEqual(f.calls.walletIncrements, [{
    id: ID.wallet,
    update: { $inc: { subscriptionCredits: 500, walletCredits: 0 } },
  }]);
  assert.equal(res.body.subscriptionRefund, 500);
  assert.equal(res.body.walletRefund, 0);
});

test('trashing a wallet-only task returns nothing to the subscription pool', async () => {
  const task = pendingTask({
    creditsUsed: 500, creditCost: 500, subscriptionCreditsUsed: 0, walletCreditsUsed: 500,
  });
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.deepEqual(f.calls.walletIncrements, [{
    id: ID.wallet,
    update: { $inc: { subscriptionCredits: 0, walletCredits: 500 } },
  }]);
  assert.equal(res.body.subscriptionRefund, 0);
  assert.equal(res.body.walletRefund, 500);
});

test('a legacy task with no source split is trashed without guessing a refund', async () => {
  const task = pendingTask({ creditsUsed: 250, creditCost: 250 });
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, true);
  assert.equal(f.calls.walletLookups, 0);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.match(res.body.message, /no recorded credit-source split/);
  assert.match(res.body.message, /Adjust the client wallet manually/);
  assert.equal(task.isDeleted, true);
  assert.equal(task.creditsRefunded, 0);
  assert.equal(task.creditsRefundedAt, null);
});

test('trashing a partial subscription-only task requires manual adjustment', async () => {
  // Wallet was never stored, so it is a schema default even though the
  // subscription value alone happens to equal the charge.
  const task = withStoredSplit(pendingTask({
    creditsUsed: 300, creditCost: 300, subscriptionCreditsUsed: 300, walletCreditsUsed: 0,
  }), ['subscriptionCreditsUsed']);
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, true);
  assert.equal(f.calls.walletLookups, 0);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.match(res.body.message, /no recorded credit-source split/);
  assert.match(res.body.message, /Adjust the client wallet manually/);
  assert.equal(task.isDeleted, true);
  assert.equal(task.creditsRefunded, 0);
  assert.equal(task.creditsRefundedAt, null);
});

test('trashing a partial wallet-only task whose sum misses the charge requires manual adjustment', async () => {
  const task = withStoredSplit(pendingTask({
    creditsUsed: 1000, creditCost: 1000, subscriptionCreditsUsed: 0, walletCreditsUsed: 300,
  }), ['walletCreditsUsed']);
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, true);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.isDeleted, true);
  assert.equal(task.creditsRefunded, 0);
});

test('trashing a task with a recorded 0/0 split refunds nothing and needs no adjustment', async () => {
  const task = withStoredSplit(pendingTask({ creditsUsed: 0, creditCost: 500 }), [
    'subscriptionCreditsUsed', 'walletCreditsUsed',
  ]);
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, false, 'a recorded 0/0 is not a missing split');
  assert.equal(res.body.message, 'Task moved to trash');
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.isDeleted, true);
});

test('double trash requests refund the same deduction once', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task });
  const first = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });
  const second = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(first.statusCode, 200);
  assert.equal(first.body.refundAmount, 100);
  assert.equal(second.statusCode, 400);
  assert.match(second.body.error, /already in the trash/);
  assert.equal(f.calls.walletIncrements.length, 1);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.commits, 1);
});

test('trash -> restore -> trash never refunds the same deduction twice', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task });

  const first = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });
  assert.equal(first.body.refundAmount, 100);

  // Legitimate restore is unchanged: it clears the trash flags and must not
  // reverse the refund or the refund marker.
  const restored = await f.run('patch', '/tasks/:taskId/restore', { params: { taskId: ID.task } });
  assert.equal(restored.statusCode, 200);
  assert.equal(task.isDeleted, false);
  assert.equal(task.deletedAt, null);
  assert.equal(task.creditsRefunded, 100);

  const second = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });
  assert.equal(second.statusCode, 200);
  assert.equal(second.body.refundAmount, 0);
  assert.equal(second.body.requiresManualAdjustment, false);
  assert.match(second.body.message, /already refunded/);
  assert.equal(f.calls.walletIncrements.length, 1);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.commits, 2);
});

// ------------------------------------- duplicate refund ledger guard ----

const completeRefundRow = (overrides = {}) => ({
  _id: ID.refund,
  type: TRANSACTION_TYPES.REFUND,
  referenceId: ID.task,
  walletId: ID.wallet,
  amount: 100,
  credits: 100,
  ...overrides,
});

test('the first valid split-based refund writes exactly one restoration', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 200);
  assert.equal(f.calls.ledgerRefundLookups, 1, 'the guard must inspect the ledger before writing');
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.writes[0].type, TRANSACTION_TYPES.REFUND);
  assert.equal(f.calls.writes[0].amount, 100);
  assert.equal(f.calls.writes[0].credits, 100);
  assert.deepEqual(f.calls.walletIncrements, [{
    id: ID.wallet,
    update: { $inc: { subscriptionCredits: 70, walletCredits: 30 } },
  }]);
  assert.equal(res.body.refundAmount, 100);
  assert.equal(res.body.requiresManualAdjustment, false);
  assert.equal(task.creditsRefunded, 100);
});

test('a complete historical REFUND row blocks a second automatic refund', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task, refundTx: completeRefundRow() });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, false, 'a proven refund is not a manual adjustment');
  assert.match(res.body.message, /already exists in the wallet ledger/);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.creditsRefunded, 0, 'a historical ledger row is never backfilled into the task');
  assert.equal(task.isDeleted, true);
});

test('a historical REFUND row with missing completion evidence requires manual review', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  // The row predates the credits field: the amount alone cannot prove that any
  // credits were actually restored, so it must not be trusted as completion.
  const f = fixture({ task, refundTx: completeRefundRow({ credits: undefined }) });
  const res = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, true);
  assert.match(res.body.message, /does not record enough detail/);
  assert.match(res.body.message, /adjust the client wallet manually/i);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.creditsRefunded, 0);
});

test('an ambiguous REFUND row naming another wallet is not treated as completion', async () => {
  const task = pendingTask({
    creditsUsed: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task, refundTx: completeRefundRow({ walletId: ID.order }) });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Duplicate purchase' },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, true);
  assert.equal(task.status, TASK_STATUS.CANCELLED);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.match(f.calls.notifications[0].message, /No credits were automatically refunded/);
});

test('reject refuses a duplicate refund already proven by the ledger', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditsRefunded: 0, creditsRefundedAt: null,
    subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task, refundTx: completeRefundRow() });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Duplicate purchase' },
  });

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /already exists in the wallet ledger/);
  assert.equal(task.status, TASK_STATUS.PENDING_APPROVAL, 'the aborted reject must not change status');
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(f.calls.commits, 0);
});

test('a failed refund transaction rolls back and a retry refunds exactly once', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task });
  f.calls.refundWriteFailures = 1;

  const failed = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });
  assert.equal(failed.statusCode, 500);
  assert.equal(f.calls.commits, 0);
  assert.equal(f.calls.aborts, 1);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.isDeleted, undefined, 'the task write must not survive the aborted transaction');
  assert.equal(task.creditsRefunded, 0);
  assert.equal(task.creditsRefundedAt, null);

  const retried = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });
  assert.equal(retried.statusCode, 200);
  assert.equal(retried.body.refundAmount, 100);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.commits, 1);
  assert.equal(task.isDeleted, true);
  assert.equal(task.creditsRefunded, 100);
  assert.ok(task.creditsRefundedAt);
});

// ---------------------------------------------------------- task reject ----

test('reject refuses an order-linked task and leaves it untouched', async () => {
  const task = pendingTask({ orderId: ID.order });
  const f = fixture({ task });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'test' },
  });

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /Reject the order instead/);
  assert.equal(f.calls.walletLookups, 0);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.status, TASK_STATUS.PENDING_APPROVAL);
  assert.equal(task.saved, undefined);
});

test('rejecting a task that charged nothing reports no refund', async () => {
  const task = pendingTask({ creditsUsed: 0, creditCost: 400 });
  const f = fixture({ task });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Not available' },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.message, 'Task rejected with no refund');
  assert.equal(f.calls.walletLookups, 0);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.status, TASK_STATUS.CANCELLED);
  assert.match(f.calls.notifications[0].message, /no refund was issued/);
  assert.doesNotMatch(f.calls.notifications[0].message, /400 credits/);
});

test('rejecting a task restores the 70/30 deduction split exactly', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Duplicate purchase' },
  });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(f.calls.walletIncrements, [{
    id: ID.wallet,
    update: { $inc: { subscriptionCredits: 70, walletCredits: 30 } },
  }]);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.writes[0].type, TRANSACTION_TYPES.REFUND);
  assert.equal(f.calls.writes[0].amount, 100);
  assert.equal(f.calls.writes[0].credits, 100);
  assert.equal(res.body.refundAmount, 100);
  assert.equal(res.body.subscriptionRefund, 70);
  assert.equal(res.body.walletRefund, 30);
  assert.match(f.calls.notifications[0].message, /70 subscription credits and 30 wallet credits have been returned to their original sources/);
  assert.equal(f.calls.commits, 1);
});

test('rejecting a subscription-only task refunds the subscription pool only', async () => {
  const task = pendingTask({
    creditsUsed: 400, creditCost: 400, subscriptionCreditsUsed: 400, walletCreditsUsed: 0,
  });
  const f = fixture({ task });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Unavailable' },
  });

  assert.deepEqual(f.calls.walletIncrements, [{
    id: ID.wallet,
    update: { $inc: { subscriptionCredits: 400, walletCredits: 0 } },
  }]);
  assert.match(f.calls.notifications[0].message, /400 credits have been refunded to your subscription credits/);
});

test('rejecting a wallet-only task refunds the wallet pool only', async () => {
  const task = pendingTask({
    creditsUsed: 400, creditCost: 400, subscriptionCreditsUsed: 0, walletCreditsUsed: 400,
  });
  const f = fixture({ task });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Unavailable' },
  });

  assert.deepEqual(f.calls.walletIncrements, [{
    id: ID.wallet,
    update: { $inc: { subscriptionCredits: 0, walletCredits: 400 } },
  }]);
  assert.match(f.calls.notifications[0].message, /400 credits have been refunded to your wallet/);
});

test('a legacy task with no source split is rejected without guessing a refund', async () => {
  const task = pendingTask({ creditsUsed: 400, creditCost: 400 });
  const f = fixture({ task });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Unavailable' },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, true);
  assert.equal(f.calls.walletLookups, 0);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.status, TASK_STATUS.CANCELLED);
  assert.match(res.body.message, /no recorded credit-source split/);
  assert.match(f.calls.notifications[0].message, /No credits were automatically refunded/);
  assert.doesNotMatch(f.calls.notifications[0].message, /400 credits have been refunded/);
});

test('rejecting a partial subscription-only task requires manual adjustment', async () => {
  const task = withStoredSplit(pendingTask({
    creditsUsed: 300, creditCost: 300, subscriptionCreditsUsed: 300, walletCreditsUsed: 0,
  }), ['subscriptionCreditsUsed']);
  const f = fixture({ task });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Unavailable' },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, true);
  assert.equal(f.calls.walletLookups, 0);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.status, TASK_STATUS.CANCELLED);
  assert.equal(task.creditsRefunded, 0);
  assert.match(res.body.message, /no recorded credit-source split/);
  assert.match(f.calls.notifications[0].message, /No credits were automatically refunded/);
});

test('rejecting a partial wallet-only task whose sum misses the charge requires manual adjustment', async () => {
  const task = withStoredSplit(pendingTask({
    creditsUsed: 1000, creditCost: 1000, subscriptionCreditsUsed: 0, walletCreditsUsed: 300,
  }), ['walletCreditsUsed']);
  const f = fixture({ task });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Unavailable' },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, true);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.status, TASK_STATUS.CANCELLED);
  assert.equal(task.creditsRefunded, 0);
  assert.match(f.calls.notifications[0].message, /No credits were automatically refunded/);
});

test('rejecting a task with a recorded 0/0 split needs no adjustment', async () => {
  const task = withStoredSplit(pendingTask({ creditsUsed: 0, creditCost: 400 }), [
    'subscriptionCreditsUsed', 'walletCreditsUsed',
  ]);
  const f = fixture({ task });
  const res = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Unavailable' },
  });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.refundAmount, 0);
  assert.equal(res.body.requiresManualAdjustment, false, 'a recorded 0/0 is not a missing split');
  assert.equal(res.body.message, 'Task rejected with no refund');
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.status, TASK_STATUS.CANCELLED);
});

test('repeated reject requests refund only once', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task });
  const first = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Duplicate purchase' },
  });
  const second = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Duplicate purchase' },
  });

  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 400);
  assert.match(second.body.error, /Only tasks pending approval/);
  assert.equal(f.calls.walletIncrements.length, 1);
  assert.equal(f.calls.writes.length, 1);
  assert.equal(f.calls.notifications.length, 1);
  assert.equal(f.calls.commits, 1);
});

test('a refunded task cannot be refunded again even if its status is reset', async () => {
  const task = pendingTask({
    creditsUsed: 100, creditCost: 100, subscriptionCreditsUsed: 70, walletCreditsUsed: 30,
  });
  const f = fixture({ task });
  await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Duplicate purchase' },
  });

  // A stale admin tab or a replayed request can still see the old status.
  task.status = TASK_STATUS.PENDING_APPROVAL;
  const second = await f.run('post', '/tasks/:taskId/reject', {
    params: { taskId: ID.task }, body: { reason: 'Duplicate purchase' },
  });

  assert.equal(second.statusCode, 400);
  assert.match(second.body.error, /already refunded/);
  assert.equal(f.calls.walletIncrements.length, 1);
  assert.equal(f.calls.writes.length, 1);
});

// --------------------------------------- task edit financial guard ----

test('task editing cannot change any credit or refund field', async () => {
  const attempts = {
    creditsUsed: 9000,
    subscriptionCreditsUsed: 9000,
    walletCreditsUsed: 9000,
    creditsRefunded: 9000,
    creditsRefundedAt: new Date('2026-01-01T00:00:00Z'),
  };

  for (const [field, value] of Object.entries(attempts)) {
    const task = pendingTask({ status: TASK_STATUS.PENDING });
    const f = fixture({ task });
    const res = await patchTask(f, { title: 'Renamed task', [field]: value });

    assert.equal(res.statusCode, 400, `${field} must be rejected`);
    assert.match(res.body.error, new RegExp(field));
    assert.equal(task[field], pendingTask()[field], `${field} must stay unchanged`);
    assert.equal(task.title, 'Growth Plan', 'a rejected request must not apply its legitimate fields');
    assert.equal(task.saved, undefined, 'a rejected request must not save the task');
  }
});

test('a rejected credit inflation attempt cannot become an unauthorized refund', async () => {
  const task = pendingTask({ status: TASK_STATUS.PENDING });
  const f = fixture({ task });

  // A sub-admin style request: raise the charge, claim a matching split, and
  // clear the refund marker before moving the task to the trash.
  const attempt = await patchTask(f, {
    creditsUsed: 5000,
    subscriptionCreditsUsed: 5000,
    walletCreditsUsed: 0,
    creditsRefunded: 0,
    creditsRefundedAt: null,
  });
  assert.equal(attempt.statusCode, 400);
  assert.equal(task.creditsUsed, 0);

  // The task that remains still refunds nothing through the real trash flow.
  const trashed = await f.run('patch', '/tasks/:taskId/trash', { params: { taskId: ID.task } });
  assert.equal(trashed.statusCode, 200);
  assert.equal(trashed.body.refundAmount, 0);
  assert.equal(trashed.body.requiresManualAdjustment, false);
  assert.deepEqual(f.calls.walletIncrements, []);
  assert.deepEqual(f.calls.writes, []);
  assert.equal(task.creditsRefundedAt, null);
});

test('legitimate task edits still apply and leave the refund state untouched', async () => {
  const task = pendingTask({
    status: TASK_STATUS.PENDING,
    creditsUsed: 300,
    subscriptionCreditsUsed: 200,
    walletCreditsUsed: 100,
  });
  const f = fixture({ task });

  const res = await patchTask(f, {
    title: 'Renamed task',
    publicNotes: 'Updated notes',
    creditCost: 400,
  });

  assert.equal(res.statusCode, 200);
  assert.equal(task.title, 'Renamed task');
  assert.equal(task.publicNotes, 'Updated notes');
  assert.equal(task.creditCost, 400);
  assert.equal(task.creditsUsed, 300);
  assert.equal(task.subscriptionCreditsUsed, 200);
  assert.equal(task.walletCreditsUsed, 100);
  assert.equal(task.saved, true);
});

// ------------------------------------------------- manual credits + copy ----

test('manual admin credit grants still credit the selected pool', async () => {
  const client = { _id: ID.client, role: 'CLIENT', identifier: 'CLI-1' };
  const wallet = { _id: ID.wallet, walletCredits: 100, subscriptionCredits: 50 };
  const increments = [], writes = [], notifications = [];
  const User = {
    findById: id => ({
      populate: async () => ({ role: 'ADMIN', customRole: null }),
      exec: async () => (id === ID.client ? client : null),
    }),
  };
  const Wallet = {
    findOne: () => ({ exec: async () => wallet }),
    findByIdAndUpdate: async (id, update) => { increments.push(plain(update)); return { ...wallet, ...update.$inc }; },
    // D1 moved the balance change into a single conditional update keyed by a
    // filter rather than an id, so the double has to accept that shape. The
    // assertion below still proves the pool selection through `increments`.
    findOneAndUpdate: async (filter, update) => { increments.push(plain(update)); return { ...wallet, ...update.$inc }; },
  };
  const WalletTransaction = {
    create: async doc => { writes.push(doc); return { ...doc, _id: ID.refund, createdAt: new Date(0) }; },
  };
  const createNotification = async payload => { notifications.push(payload); };
  // The route delegates the mutation to the extracted wallet service, which the
  // AI action path calls too. The same fakes are handed to that service so this
  // still proves the real pool selection, ledger row and client notification.
  const { applyWalletAdjustment, WalletActionError } = require('../src/services/crmActions/walletActions');
  const handler = loadHandler('post', '/wallets/:clientId/adjust', {
    User, Wallet, WalletTransaction,
    ROLES: { CLIENT: 'CLIENT' },
    createNotification,
    TRANSACTION_TYPES, NOTIFICATION_TYPES, ENTITY_TYPES,
    WalletActionError,
    applyWalletAdjustment: input => applyWalletAdjustment(input, { User, Wallet, WalletTransaction, createNotification }),
  });
  const res = response();
  await handler({
    user: { id: ID.admin },
    params: { clientId: ID.client },
    body: { credits: 500, description: 'Goodwill bonus' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(increments, [{ $inc: { walletCredits: 500 } }]);
  assert.equal(writes[0].type, TRANSACTION_TYPES.ADMIN_ADJUSTMENT);
  assert.equal(writes[0].credits, 500);
  assert.equal(notifications.length, 1);
});

test('refund paths guard order-linked tasks and never use the price label', () => {
  const trash = routeSource('patch', '/tasks/:taskId/trash');
  const reject = routeSource('post', '/tasks/:taskId/reject');
  const orderReject = routeSource('post', '/orders/:orderId/reject');

  for (const source of [trash, reject]) {
    assert.match(source, /if \(task\.orderId\)/);
    assert.match(source, /const refundAmount = Number\(task\.creditsUsed\) \|\| 0;/);
    assert.doesNotMatch(source, /refundAmount\s*=[^;]*creditCost/);
    // Every task refund is source-wise: the two pools are restored separately.
    assert.match(source, /const subscriptionRefund = Number\(task\.subscriptionCreditsUsed\) \|\| 0;/);
    assert.match(source, /const walletRefund = Number\(task\.walletCreditsUsed\) \|\| 0;/);
    assert.match(source, /const splitRecorded = typeof task\.\$isDefault === 'function'/);
    assert.match(source, /!task\.\$isDefault\('subscriptionCreditsUsed'\) && !task\.\$isDefault\('walletCreditsUsed'\)/);
    assert.match(source, /const hasSourceSplit = splitRecorded && \(subscriptionRefund \+ walletRefund\) === refundAmount;/);
    assert.match(source, /\$inc: \{ subscriptionCredits: subscriptionRefund, walletCredits: walletRefund \}/);
    // Duplicate refunds are impossible: both flows carry the same two guards.
    assert.match(source, /const alreadyRefunded = /);
    assert.match(source, /const requiresManualAdjustment = /);
    assert.match(source, /creditsRefundedAt = new Date\(\)/);
    // The ledger guard inspects completion evidence instead of trusting a
    // generic REFUND row, and runs inside the same session before any write.
    assert.match(source, /WalletTransaction\.findOne\(\{/);
    assert.match(source, /provesCompletedRefund/);
    assert.match(source, /String\(priorRefund\.referenceId\) === String\(task\._id\)/);
    assert.match(source, /String\(priorRefund\.walletId\) === String\(wallet\._id\)/);
    assert.match(source, /priorCredits === refundAmount/);
  }
  assert.match(trash, /type: TRANSACTION_TYPES\.REFUND/);
  assert.match(reject, /type: TRANSACTION_TYPES\.REFUND/);

  assert.match(orderReject, /subscriptionRefund = Number\(order\.subscriptionCreditsUsed\) \|\| 0;/);
  assert.match(orderReject, /walletRefund = Number\(order\.walletCreditsUsed\) \|\| 0;/);
  assert.match(orderReject, /if \(refundTotal > 0 && !requiresManualAdjustment\)/);
  assert.match(orderReject, /const splitReconciles = splitRecorded && refundTotal === orderCharge;/);
  assert.match(orderReject, /requiresManualAdjustment = !splitReconciles && \(orderCharge > 0 \|\| refundTotal > 0\);/);
  assert.match(orderReject, /const splitRecorded = splitPresent && \(typeof order\.\$isDefault !== 'function'/);
  assert.match(orderReject, /!order\.\$isDefault\('subscriptionCreditsUsed'\) && !order\.\$isDefault\('walletCreditsUsed'\)/);
  assert.doesNotMatch(orderReject, /hasSplit/);
  assert.doesNotMatch(orderReject, /walletRefund = order\.totalAmount/);
  assert.doesNotMatch(orderReject, /referenceModel/);
  // A legacy order is never refunded from ledger evidence: the fallback that
  // assigned 100% to wallet credits is gone.
  assert.doesNotMatch(orderReject, /ORDER_PAYMENT/);
  assert.doesNotMatch(orderReject, /WalletTransaction\.findById/);
  assert.doesNotMatch(orderReject, /Math\.min\(/);

  // The admin list payload carries the persisted link the UI guards depend on.
  assert.match(routeSource('get', '/tasks'), /orderId: t\.orderId \? t\.orderId\.toString\(\) : null/);
  assert.doesNotMatch(read(ADMIN), /task\.isPurchased/);
  assert.doesNotMatch(read(ADMIN), /isPurchased:\s*true/);
});

test('the split is persisted at deduction time and exposed to the admin UI', () => {
  const schema = read('src/models/Task.js');
  for (const field of ['subscriptionCreditsUsed', 'walletCreditsUsed', 'creditsRefunded', 'creditsRefundedAt']) {
    assert.match(schema, new RegExp(`^    ${field}: \\{`, 'm'), `${field} must be a Task schema path`);
  }

  const service = read('src/services/taskService.js');
  const snapshots = service.match(/subscriptionCreditsUsed: subDeduct,\r?\n\s*walletCreditsUsed: walletDeduct,/g) || [];
  assert.equal(snapshots.length, 2, 'both task deduction paths must snapshot the split');
  // Subscription-first deduction must stay exactly as it was.
  assert.match(service, /const subDeduct = Math\.min\(availableSubCredits, template\.creditCost\);/);
  assert.match(service, /const walletDeduct = Math\.min\(availableWalletCredits, remainingAfterSub\);/);

  const serializer = routeSource('get', '/tasks');
  assert.match(serializer, /subscriptionCreditsUsed: t\.subscriptionCreditsUsed \|\| 0/);
  assert.match(serializer, /walletCreditsUsed: t\.walletCreditsUsed \|\| 0/);
  assert.match(serializer, /creditsRefundedAt: t\.creditsRefundedAt \|\| null/);
});

test('order approval keeps commission wiring and rejection touches none of it', () => {
  const approve = routeSource('post', '/orders/:orderId/approve');
  assert.match(approve, /creditCost: item\.unitPrice/);
  assert.match(approve, /commissionSource: orderCommissionSource/);
  assert.match(approve, /distributePaymentCommission/);

  const orderReject = routeSource('post', '/orders/:orderId/reject');
  assert.doesNotMatch(orderReject, /distributePaymentCommission|createCommissionWithLedger|reverseCommissionForTask/);

  const trash = routeSource('patch', '/tasks/:taskId/trash');
  assert.match(trash, /reverseCommissionForTask\(task\._id, 'Task trashed'\)/);
});

// Execute the Dashboard's real confirmation and click handler without a browser.
function dashboardRefundFixture({ linkedOrder = null, confirmResult = true, lookupError = null } = {}) {
  const source = read('frontend/admin-panel/src/pages/Dashboard.jsx');
  const helpersStart = source.indexOf('const getTaskRefundInfo =');
  const helpersEnd = source.indexOf('const Dashboard =');
  const handlerStart = source.indexOf('  const handleRejectOrder =');
  const handlerEnd = source.indexOf('  const handleApproveClient =', handlerStart);
  assert.ok(helpersStart >= 0 && helpersEnd > helpersStart);
  assert.ok(handlerStart >= 0 && handlerEnd > handlerStart);
  const calls = { events: [], prompts: [], toasts: [], loading: [] };
  const helpers = vm.runInNewContext(
    `${source.slice(helpersStart, helpersEnd)}\n({ getTaskRefundInfo, isRefundableTask, describeTaskRejectRefund });`,
  );
  const handleRejectOrder = vm.runInNewContext(
    `${source.slice(handlerStart, handlerEnd)}\nhandleRejectOrder;`,
    {
      ...helpers,
      api: {
        get: async url => {
          calls.events.push(['get', url]);
          if (lookupError) throw lookupError;
          return { data: { order: linkedOrder } };
        },
        post: async (url, body) => {
          calls.events.push(['post', url, plain(body)]);
          return { data: { refundAmount: 0, order: { refundAmount: 0 } } };
        },
      },
      confirm: message => {
        calls.events.push(['confirm']);
        calls.prompts.push(message);
        return confirmResult;
      },
      setRejectLoading: value => calls.loading.push(value),
      setRejectingOrderId() {},
      showToast: (...args) => calls.toasts.push(args),
      fetchData: () => calls.events.push(['refresh']),
    },
  );
  return { ...helpers, handleRejectOrder, calls };
}

test('Dashboard recognizes either refund marker, including amount-only refunds', () => {
  const { getTaskRefundInfo, isRefundableTask, describeTaskRejectRefund } = dashboardRefundFixture();
  for (const marker of [
    { creditsRefundedAt: new Date(0), creditsRefunded: 0 },
    { creditsRefundedAt: null, creditsRefunded: 5 },
    { creditsRefundedAt: null, creditsRefunded: '5' },
  ]) {
    for (const split of [
      { subscriptionCreditsUsed: 2, walletCreditsUsed: 3 },
      { subscriptionCreditsUsed: 0, walletCreditsUsed: 0 },
    ]) {
      const task = pendingTask({ creditsUsed: 5, ...split, ...marker });
      assert.equal(getTaskRefundInfo(task).alreadyRefunded, true);
      assert.equal(isRefundableTask(task), false);
      const message = describeTaskRejectRefund(task, false);
      assert.match(message, /already refunded.*no further refund/);
      assert.doesNotMatch(message, /will be returned|adjust.*manually/i);
    }
  }
  for (const creditsRefunded of [0, '0', null, undefined]) {
    assert.equal(getTaskRefundInfo({ creditsRefunded }).alreadyRefunded, false);
  }
});

test('Dashboard preserves standalone split, legacy and zero-credit confirmations', () => {
  const { describeTaskRejectRefund } = dashboardRefundFixture();
  assert.match(describeTaskRejectRefund(pendingTask({ creditsUsed: 5, subscriptionCreditsUsed: 2, walletCreditsUsed: 3 }), false), /2 Subscription Credits \+ 3 Wallet Credits/);
  assert.match(describeTaskRejectRefund(pendingTask({ creditsUsed: 5 }), false), /automatic refund is unavailable.*manually/);
  assert.match(describeTaskRejectRefund(pendingTask({ creditCost: 5000 }), false), /No credits were charged.*no refund will be issued/);
});

test('Dashboard linked confirmations use order deductions, never the task charge or price', () => {
  const { describeTaskRejectRefund } = dashboardRefundFixture();
  for (const [subscription, wallet] of [[300, 700], [1000, 0], [0, 1000]]) {
    const order = walletOrder({ subscriptionCreditsUsed: subscription, walletCreditsUsed: wallet, totalAmount: 9000 });
    const task = pendingTask({ orderId: ID.order, creditsUsed: 0, creditCost: 9000 });
    const message = describeTaskRejectRefund(task, true, order);
    assert.match(message, /If rejection succeeds, 1000 credits will be returned/);
    assert.ok(message.includes(`${subscription} Subscription Credits + ${wallet} Wallet Credits`));
    assert.doesNotMatch(message, /9000 credits|No credits were charged/);
  }
});

test('Dashboard linked zero-credit, legacy and UPI orders never promise a refund', () => {
  const { describeTaskRejectRefund } = dashboardRefundFixture();
  const task = pendingTask({ orderId: ID.order, creditsUsed: 5000 });
  for (const order of [
    walletOrder({ subscriptionCreditsUsed: 0, walletCreditsUsed: 0, splitRecorded: true, transactionId: null }),
    walletOrder({ subscriptionCreditsUsed: 0, walletCreditsUsed: 0, splitRecorded: true, totalAmount: 0 }),
    walletOrder({ paymentMethod: 'UPI', splitRecorded: false, clientPaymentClaimedAt: new Date(0) }),
  ]) {
    const message = describeTaskRejectRefund(task, true, order);
    assert.match(message, /no (?:automatic )?(?:credit )?refund will be issued/i);
    assert.doesNotMatch(message, /credits will be returned|5000/);
  }
});

test('Dashboard linked non-pending orders do not promise rejection or refunds', () => {
  const { describeTaskRejectRefund } = dashboardRefundFixture();
  for (const orderStatus of ['APPROVED', 'IN_PROGRESS', 'COMPLETED', 'REJECTED']) {
    const message = describeTaskRejectRefund({ orderId: ID.order }, true, walletOrder({ orderStatus }));
    assert.match(message, /cannot be rejected.*No refund will be issued/);
    assert.doesNotMatch(message, /credits will be returned|refund is issued once/);
  }
});

test('Dashboard legacy linked orders require manual adjustment, never a guessed refund', () => {
  const { describeTaskRejectRefund } = dashboardRefundFixture();
  const task = pendingTask({ orderId: ID.order, creditsUsed: 0 });
  const order = walletOrder({
    subscriptionCreditsUsed: 0, walletCreditsUsed: 0, splitRecorded: false, transactionId: ID.payment,
  });
  const message = describeTaskRejectRefund(task, true, order);
  assert.match(message, /no recorded credit-source split/);
  assert.match(message, /no automatic credit refund will be issued/);
  assert.match(message, /adjust the client's Subscription or Wallet credits manually/);
  assert.doesNotMatch(message, /credits will be returned|only if the server verifies|capped at the order total/);
  assert.match(describeTaskRejectRefund(task, true), /No refund is guaranteed/);
});

test('Dashboard loads the actual linked order before confirmation and keeps the order reject route', async () => {
  for (const linkedOrder of [
    walletOrder(),
    walletOrder({ subscriptionCreditsUsed: 0, walletCreditsUsed: 0, splitRecorded: false }),
  ]) {
    const f = dashboardRefundFixture({ linkedOrder });
    const task = pendingTask({ orderId: ID.order });
    await f.handleRejectOrder(task);
    assert.deepEqual(f.calls.events, [
      ['get', `/admin/orders/${ID.order}`],
      ['confirm'],
      ['post', `/admin/orders/${ID.order}/reject`, { reason: 'Rejected by admin from dashboard' }],
      ['refresh'],
    ]);
    assert.equal(f.calls.prompts[0], f.describeTaskRejectRefund(task, true, linkedOrder));
    assert.deepEqual(f.calls.loading, [true, false]);
    assert.deepEqual(f.calls.toasts, [['success', 'Order rejected with no refund']]);
  }
});

test('Dashboard cancelling a linked confirmation never submits a rejection', async () => {
  const f = dashboardRefundFixture({ linkedOrder: walletOrder(), confirmResult: false });
  await f.handleRejectOrder(pendingTask({ orderId: ID.order }));
  assert.deepEqual(f.calls.events, [['get', `/admin/orders/${ID.order}`], ['confirm']]);
  assert.deepEqual(f.calls.loading, [true, false]);
  assert.deepEqual(f.calls.toasts, []);
});

test('Dashboard failed or missing order details never produce a guessed confirmation or rejection', async () => {
  for (const options of [{ lookupError: new Error('Lookup failed') }, { linkedOrder: null }]) {
    const f = dashboardRefundFixture(options);
    await f.handleRejectOrder(pendingTask({ orderId: ID.order }));
    assert.deepEqual(f.calls.events, [['get', `/admin/orders/${ID.order}`]]);
    assert.deepEqual(f.calls.prompts, []);
    assert.equal(f.calls.toasts[0][0], 'error');
    assert.deepEqual(f.calls.loading, [true, false]);
  }
});

test('Dashboard standalone task rejection keeps its existing endpoint without an order lookup', async () => {
  const f = dashboardRefundFixture();
  await f.handleRejectOrder(pendingTask());
  assert.deepEqual(f.calls.events, [
    ['confirm'],
    ['post', `/admin/tasks/${ID.task}/reject`, { reason: 'Rejected by admin from dashboard' }],
    ['refresh'],
  ]);
  assert.match(f.calls.prompts[0], /No credits were charged.*no refund will be issued/);
});

test('admin UI only promises refunds that the server can issue', () => {
  const tasks = read('frontend/admin-panel/src/pages/Tasks.jsx');
  assert.match(tasks, /!task\.orderId && !task\.isListedInPlans/);
  assert.doesNotMatch(tasks, /isPurchased/);
  assert.doesNotMatch(tasks, /The client will be refunded \{[^}]*creditCost/);
  assert.match(tasks, /No credits were charged, so no refund will be issued/);
  // The copy is derived from the persisted split, not from the price label.
  assert.match(tasks, /const getTaskRefundInfo = \(task\) =>/);
  assert.match(tasks, /hasSourceSplit: splitRecorded && \(subscription \+ wallet\) === charged/);
  assert.match(tasks, /const approvalRefundInfo = getTaskRefundInfo\(approvalModal\.task\);/);
  assert.match(tasks, /approvalRefundInfo\.charged > 0 && !approvalRefundInfo\.hasSourceSplit/);
  assert.doesNotMatch(tasks, /Number\(approvalModal\.task\?\.creditsUsed\) > 0/);

  // Credit fields are derived state: a generic edit must reject them. The list
  // lives in the shared guard module now, so the pin checks both halves: the
  // exported list still covers every credit/refund field, and the route refuses
  // every field that list contains rather than a hardcoded handful.
  const update = routeSource('patch', '/tasks/:taskId');
  for (const field of ['creditsUsed', 'subscriptionCreditsUsed', 'walletCreditsUsed', 'creditsRefunded', 'creditsRefundedAt']) {
    assert.ok(TASK_FINANCIAL_FIELDS.includes(field), `${field} must be in the protected list`);
  }
  assert.match(update, /TASK_FINANCIAL_FIELDS\.filter\(field => updates\[field\] !== undefined\)/);
  assert.match(update, /if \(attemptedFinancialFields\.length > 0\)/);
  assert.ok(
    update.indexOf('attemptedFinancialFields') < update.indexOf('Object.keys(updates).forEach'),
    'the financial guard must run before the generic field apply',
  );
  assert.match(update, /res\.status\(400\)\.json\(\{[\s\S]*Cannot modify/);

  const dashboard = read('frontend/admin-panel/src/pages/Dashboard.jsx');
  assert.match(dashboard, /handleRejectOrder\(order\)/);
  assert.match(dashboard, /\/admin\/orders\/\$\{order\.orderId\}\/reject/);
  assert.doesNotMatch(dashboard, /Order rejected and wallet refunded/);
  // Refund copy is source-aware, exactly like Tasks.jsx.
  assert.match(dashboard, /const getTaskRefundInfo = \(task\) =>/);
  assert.match(dashboard, /subscriptionCreditsUsed/);
  assert.match(dashboard, /walletCreditsUsed/);
  assert.match(dashboard, /creditsRefundedAt/);
  assert.match(dashboard, /Subscription Credits/);
  assert.match(dashboard, /Wallet Credits/);
  assert.match(dashboard, /no recorded credit-source split/);
  assert.match(dashboard, /No credits were charged for this task, so no refund will be issued/);
  assert.doesNotMatch(dashboard, /credits will be refunded to the client's wallet/);

  // Legacy vs zero is labelled from the server flag, never inferred from 0/0.
  assert.match(tasks, /const splitRecorded = typeof task\?\.splitRecorded === 'boolean'/);
  assert.match(dashboard, /const splitRecorded = typeof task\?\.splitRecorded === 'boolean'/);
  const walletUi = read('frontend/admin-panel/src/pages/Wallet.jsx');
  assert.match(walletUi, /order\.splitRecorded === true/);
  assert.match(walletUi, /Source split not recorded \(legacy\)/);
});

test('admin APIs label legacy splits without changing any numeric value', () => {
  const planOrders = routeSource('get', '/plan-orders');
  assert.match(planOrders, /subscriptionCreditsUsed: order\.subscriptionCreditsUsed \|\| 0/);
  assert.match(planOrders, /walletCreditsUsed: order\.walletCreditsUsed \|\| 0/);
  assert.match(planOrders, /splitRecorded: order\.subscriptionCreditsUsed !== undefined && order\.subscriptionCreditsUsed !== null\s+&& order\.walletCreditsUsed !== undefined && order\.walletCreditsUsed !== null/);

  const orderDetail = routeSource('get', '/orders/:orderId');
  assert.match(orderDetail, /const splitRecorded = order\.subscriptionCreditsUsed !== undefined && order\.subscriptionCreditsUsed !== null\s+&& order\.walletCreditsUsed !== undefined && order\.walletCreditsUsed !== null/);
  assert.match(orderDetail, /order: \{ \.\.\.order, splitRecorded \}/);

  const tasks = routeSource('get', '/tasks');
  assert.match(tasks, /splitRecorded:/);
  // Only a hydrated document can tell a stored 0 from a schema default, and a
  // partial record is unrecorded because both pools are required.
  assert.match(tasks, /!t\.\$isDefault\('subscriptionCreditsUsed'\) && !t\.\$isDefault\('walletCreditsUsed'\)/);
  assert.match(tasks, /t\.subscriptionCreditsUsed !== undefined && t\.subscriptionCreditsUsed !== null\s+&& t\.walletCreditsUsed !== undefined && t\.walletCreditsUsed !== null/);
});

test('client balance displays use the computed pools, never the legacy mirror', () => {
  const dashboard = read('frontend/client-app/src/pages/Dashboard.jsx');
  assert.match(dashboard, /walletData\.totalCredits \?\? \(\(walletData\.walletCredits \|\| 0\) \+ \(walletData\.subscriptionCredits \|\| 0\)\)/);
  assert.doesNotMatch(dashboard, /walletData\.balance/);

  const profile = read('frontend/client-app/src/pages/Profile.jsx');
  assert.match(profile, /walletData\.totalCredits \?\?/);
  assert.doesNotMatch(profile, /walletData\.balance/);
  assert.doesNotMatch(profile, /stats\?\.walletBalance/);

  // The API keeps returning balance for old consumers, but as the computed
  // total, and totalCredits stays the explicit field.
  assert.match(read('src/routes/client.js'), /balance: totalCredits/);
});
