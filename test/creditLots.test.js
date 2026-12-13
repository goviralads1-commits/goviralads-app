'use strict';
// Disconnected schemas and real accounting service with transactional in-memory doubles.
// No MongoDB connections, environment files, application startup or external side effects.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const mongoose = require('mongoose');
const Wallet = require('../src/models/Wallet');
const CreditLot = require('../src/models/CreditLot');
const CreditAllocation = require('../src/models/CreditAllocation');
const { orderFinance } = require('../src/services/orderFinanceService');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const clone = value => JSON.parse(JSON.stringify(value));
const matches = (row, filter) => Object.entries(filter).every(([key, value]) => value && typeof value === 'object' ? value.$gt != null ? row[key] > value.$gt : value.$exists != null ? (row[key] !== undefined) === value.$exists : false : String(row[key]) === String(value));
function fixture() {
  let db = { wallet: { _id: 'wallet', accountingEpoch: 'epoch', walletCredits: 0, subscriptionCredits: 0, subscriptionExpiresAt: '2030-01-01' }, lots: [], events: [] };
  let version = 0, seq = 0, failNextEvent = false;
  const q = fn => ({ s: null, select() { return this; }, lean() { return this; }, session(s) { this.s = s; return this; }, async exec() { assert.ok(this.s?.active); return clone(fn(this.s)); } });
  const mocks = {
    'node:crypto': require('node:crypto'),
    '../models/Wallet': {
      findById: () => q(s => s.db.wallet),
      findOneAndUpdate: (filter, update, options) => { const result = q(s => { if (!matches(s.db.wallet, filter)) return null; Object.assign(s.db.wallet, update.$set); return s.db.wallet; }); result.s = options.session; return result; },
    },
    '../models/CreditLot': {
      find: filter => q(s => s.db.lots.filter(row => matches(row, filter))),
      findOne: filter => q(s => s.db.lots.find(row => matches(row, filter)) || null),
      create: async (rows, { session: s }) => {
        assert.ok(s.active);
        const row = rows[0];
        if (s.db.lots.some(l => l.ledgerId === row.ledgerId || l.sourceModel === row.sourceModel && l.sourceId === row.sourceId)) throw new Error('Duplicate acquisition');
        const lot = { ...clone(row), _id: `lot-${++seq}` }; s.db.lots.push(lot); return [lot];
      },
      updateOne: async (filter, update, { session: s }) => {
        assert.ok(s.active); const row = s.db.lots.find(l => matches(l, filter));
        if (!row) return { modifiedCount: 0 }; Object.assign(row, update.$set); return { modifiedCount: 1 };
      },
    },
    '../models/CreditAllocation': {
      findOne: filter => q(s => s.db.events.find(row => matches(row, filter)) || null),
      create: async (rows, { session: s }) => {
        assert.ok(s.active);
        if (failNextEvent) { failNextEvent = false; throw new Error('Injected event failure'); }
        const row = rows[0];
        if (s.db.events.some(a => a.ledgerId === row.ledgerId || row.originalAllocationId && a.originalAllocationId === row.originalAllocationId)) throw new Error('Duplicate allocation/reversal');
        const event = { ...clone(row), _id: `event-${++seq}` }; s.db.events.push(event); return [event];
      },
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(read('src/services/creditLotService.js'), { module, require(name) { assert.ok(Object.hasOwn(mocks, name), name); return mocks[name]; } });
  const api = module.exports;
  const begin = () => ({ active: true, db: clone(db), version, inTransaction() { return this.active; } });
  const commit = s => { assert.ok(s.active); if (s.version !== version) throw new Error('Write conflict'); db = clone(s.db); version++; s.active = false; };
  const transaction = async work => { const s = begin(); try { const result = await work(s); commit(s); return result; } finally { s.active = false; } };
  async function issue(s, { pool = 'WALLET', paid = 100, base = 100, total = 120, source = `purchase-${++seq}`, legacy = false, recharge = false } = {}) {
    s.db.wallet[pool === 'WALLET' ? 'walletCredits' : 'subscriptionCredits'] += total;
    const ledger = { _id: `issue-${source}`, walletId: 'wallet', referenceId: source, type: recharge ? 'RECHARGE_APPROVED' : 'SUBSCRIPTION_PURCHASE', amount: recharge ? paid : -paid, credits: total, createdAt: new Date('2027-01-01') };
    return api.issuePurchase({ walletId: 'wallet', request: { _id: source, status: 'APPROVED', creditPool: legacy ? undefined : pool, finalPrice: paid, amount: paid, planCredits: base, totalCredits: total }, ledger, sourceModel: recharge ? 'RechargeRequest' : 'SubscriptionRequest', session: s });
  }
  async function spend(s, w, sub, key = `spend-${++seq}`, expiry = false) {
    if (s.db.wallet.walletCredits < w || s.db.wallet.subscriptionCredits < sub) throw new Error('Insufficient credits');
    s.db.wallet.walletCredits -= w; s.db.wallet.subscriptionCredits -= sub;
    return api.consume({ walletId: 'wallet', ledger: { _id: key, walletId: 'wallet', referenceId: expiry ? null : 'order', type: expiry ? 'SUBSCRIPTION_EXPIRED' : 'ORDER_PAYMENT', amount: expiry ? 0 : -(w + sub), credits: -(w + sub) }, walletCredits: w, subscriptionCredits: sub, kind: expiry ? 'EXPIRY' : 'CONSUMPTION', session: s });
  }
  async function reverse(s, event, key = `refund-${++seq}`) {
    s.db.wallet.walletCredits += event.walletCredits; s.db.wallet.subscriptionCredits += event.subscriptionCredits;
    return api.reverse({ walletId: 'wallet', ledger: { _id: key, walletId: 'wallet', referenceId: 'order', type: 'ORDER_REFUND', amount: event.walletCredits + event.subscriptionCredits, credits: event.walletCredits + event.subscriptionCredits }, originalLedgerId: event.ledgerId, walletCredits: event.walletCredits, subscriptionCredits: event.subscriptionCredits, session: s });
  }
  return { api, mocks, transaction, begin, commit, issue, spend, reverse, state: () => clone(db), failEvent: () => { failNextEvent = true; } };
}

async function routeFixture(kind, { failIssue = false, failCommit = false } = {}) {
  const f = fixture(); let seq = 0, effects = 0;
  await f.transaction(async s => {
    s.db.request = { _id: 'purchase', clientId: 'client', status: 'PENDING', amount: 100 };
    s.db.orders = []; s.db.ledger = [];
    if (kind === 'cart') { await f.issue(s); await f.issue(s, { pool: 'SUBSCRIPTION', paid: 30, base: 30, total: 30 }); }
  });
  const query = (fn, s) => ({ s, session(s) { this.s = s; return this; }, populate() { return this; }, select() { return this; }, lean() { return this; }, exec() { return Promise.resolve(fn(this.s)); }, then(yes, no) { return this.exec().then(yes, no); } });
  const startSession = async () => ({
    active: false, inTransaction() { return this.active; },
    startTransaction() { Object.assign(this, f.begin()); },
    async commitTransaction() { if (failCommit) { failCommit = false; throw new Error('Injected commit failure'); } f.commit(this); },
    async abortTransaction() { this.active = false; }, endSession() {},
    async withTransaction(work) { this.startTransaction(); try { await work(); await this.commitTransaction(); } finally { this.active = false; } },
  });
  const walletModel = f.mocks['../models/Wallet'];
  walletModel.findOne = () => query(s => clone((s?.db || f.state()).wallet));
  walletModel.findByIdAndUpdate = (_id, update, options) => query(s => {
    assert.ok(s.active); for (const [key, amount] of Object.entries(update.$inc)) s.db.wallet[key] += amount;
    return clone(s.db.wallet);
  }, options.session);
  const epochUpdate = walletModel.findOneAndUpdate;
  walletModel.findOneAndUpdate = (filter, update, options) => {
    if (!update.$inc) return epochUpdate(filter, update, options);
    return query(s => {
      assert.ok(s.active);
      if (Object.entries(filter).some(([key, value]) => value?.$gte != null && s.db.wallet[key] < value.$gte)) return null;
      if (filter.subscriptionExpiresAt && !(new Date(s.db.wallet.subscriptionExpiresAt) > filter.subscriptionExpiresAt.$gt)) return null;
      for (const [key, amount] of Object.entries(update.$inc)) s.db.wallet[key] += amount;
      return clone(s.db.wallet);
    }, options.session);
  };
  const sideEffect = async () => { effects++; return null; };
  const globals = {
    console: { log() {}, error() {} }, mongoose: { startSession },
    creditLots: { ...f.api, issuePurchase: async args => { const lot = await f.api.issuePurchase(args); if (failIssue) { failIssue = false; throw new Error('Injected issue failure'); } return lot; } },
    User: { findById: () => query(() => ({ role: 'ADMIN', customRole: null })), findOne: () => query(() => ({ role: 'CLIENT' })), find: () => query(() => []) },
    Wallet: walletModel,
    RechargeRequest: { findOneAndUpdate: (filter, update, { session }) => query(s => {
      assert.ok(s.active); if (s.db.request.status !== filter.status) return null;
      Object.assign(s.db.request, update.$set); return clone(s.db.request);
    }, session) },
    WalletTransaction: { create: async (rows, { session }) => {
      assert.ok(session.active); const result = rows.map(row => ({ ...row, _id: `ledger-${++seq}`, createdAt: new Date() }));
      session.db.ledger.push(...clone(result)); return result;
    } },
    Task: { find: () => query(() => [{ _id: 'plan', clientId: null, title: 'Plan', isListedInPlans: true, isActivePlan: true, creditCost: 100 }]) },
    Order: {
      findOne: () => query(() => f.state().orders[0] || null),
      create: async (rows, { session }) => { const row = { ...rows[0], _id: `order-${++seq}`, orderId: 'ORDER', createdAt: new Date() }; session.db.orders.push(row); return [{ ...row, save: async () => { session.db.orders[0].transactionId = session.db.ledger[0]._id; } }]; },
    },
    ...require('../src/utils/planCommerce'),
    RECHARGE_STATUS: { PENDING: 'PENDING', APPROVED: 'APPROVED' }, TRANSACTION_TYPES: { RECHARGE_APPROVED: 'RECHARGE_APPROVED' },
    ORDER_STATUS: { PENDING_APPROVAL: 'PENDING_APPROVAL' }, PAYMENT_STATUS: { PAID: 'PAID' },
    NOTIFICATION_TYPES: {}, ENTITY_TYPES: {}, resolveApprovedRechargeCommission: () => null,
    billingService: { createInvoiceForRecharge: sideEffect }, createNotification: sideEffect,
    pushNotificationService: { sendToRole: sideEffect },
    // Booking control is a read-only pre-check owned by its own service. These
    // tests cover the accounting path, so it reports "open" and writes nothing.
    planBookingService: { assertBookingOpenForPlans: async () => null },
  };
  const source = read(`src/routes/${kind === 'cart' ? 'client' : 'admin'}.js`);
  const route = kind === 'cart' ? '/purchase-cart' : '/recharge-requests/:id/approve';
  const start = source.indexOf(`router.post('${route}',`), end = source.indexOf('\n});', start);
  let handler; vm.runInNewContext(source.slice(start, end + 4), { ...globals, router: { post: (_, fn) => { handler = fn; } } });
  return { ...f, effects: () => effects, invoke: async () => {
    const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await handler({ user: { id: 'client' }, params: { id: 'purchase' }, body: { items: [{ planId: 'plan', quantity: 1 }] } }, res);
    return res;
  } };
}
// Targeted legacy task verification uses the real task, progress and lot services.
// Transaction rollback/retry/conflicts are simulated; no database is contacted.
async function legacyTaskFixture(kind, options = {}) {
  const f = fixture(); let seq = 0, ended = 0, fault = options.failAt;
  await f.transaction(async s => {
    s.db.tasks = []; s.db.ledger = [];
    if (options.unknown) { s.db.wallet.walletCredits = 120; s.db.wallet.subscriptionCredits = 30; }
    else { await f.issue(s); await f.issue(s, { pool: 'SUBSCRIPTION', paid: 30, base: 30, total: 30 }); }
    if (options.expired) s.db.wallet.subscriptionExpiresAt = '2000-01-01';
  });
  const fail = point => { if (fault === point) { fault = null; throw new Error(`Injected ${point}`); } };
  const query = (fn, session) => ({ s: session, session(s) { this.s = s; return this; }, populate() { return this; },
    async exec() { assert.ok(this.s?.active, 'read/write must use active session'); return fn(this.s); },
    then(yes, no) { return this.exec().then(yes, no); } });
  const startSession = async () => ({
    active: false, inTransaction() { return this.active; }, endSession() { ended++; },
    async withTransaction(work) {
      for (let attempt = 0; attempt < 3; attempt++) {
        Object.assign(this, f.begin());
        try {
          const result = await work();
          if (fault === 'retry') { fault = null; throw new Error('Write conflict'); }
          fail('commit'); f.commit(this); return result;
        } catch (error) {
          if (error.message !== 'Write conflict' || attempt === 2) throw error;
        } finally { this.active = false; }
      }
    },
  });
  const walletModel = f.mocks['../models/Wallet'];
  walletModel.findOne = () => query(s => clone(s.db.wallet));
  const epochUpdate = walletModel.findOneAndUpdate;
  walletModel.findOneAndUpdate = (filter, update, opts) => {
    if (!update.$inc) return epochUpdate(filter, update, opts);
    assert.equal(opts.creditAccountingManaged, true); assert.equal(opts.new, true);
    return query(s => {
      if (fault === 'debit-conflict') { fault = null; return null; }
      if (fault === 'expiry') { fault = null; s.db.wallet.subscriptionExpiresAt = '2000-01-01'; }
      for (const field of ['walletCredits', 'subscriptionCredits']) {
        assert.equal(filter[field].$gte, -update.$inc[field]);
        if (s.db.wallet[field] < filter[field].$gte) return null;
      }
      if (update.$inc.subscriptionCredits < 0) assert.ok(filter.subscriptionExpiresAt?.$gt instanceof Date);
      if (filter.subscriptionExpiresAt && !(new Date(s.db.wallet.subscriptionExpiresAt) > filter.subscriptionExpiresAt.$gt)) return null;
      for (const [field, delta] of Object.entries(update.$inc)) s.db.wallet[field] += delta;
      fail('wallet'); return clone(s.db.wallet);
    }, opts.session);
  };
  const document = (row, session) => ({ ...clone(row), save: async ({ session: s } = {}) => {
    assert.equal(s, session); assert.ok(s.active); fail('progress');
    // The progress service mutates the returned document before saving it.
  } });
  const Task = {
    create: async (rows, { session: s }) => {
      assert.ok(s.active); const row = { ...clone(rows[0]), _id: `task-${++seq}` };
      s.db.tasks.push(row); fail('task');
      const doc = document(row, s);
      doc.save = async ({ session }) => { assert.equal(session, s); assert.ok(s.active);
        Object.assign(row, clone(doc)); fail('progress'); };
      return [doc];
    },
    findById: id => query(s => clone(s.db.tasks.find(t => t._id === id))),
    findByIdAndUpdate: async (id, update, { session: s }) => {
      assert.ok(s.active); const row = s.db.tasks.find(t => t._id === id);
      Object.assign(row, update); fail('timeline'); return clone(row);
    },
  };
  const price = options.charge === undefined ? 100 : options.charge;
  const template = { _id: 'template', name: 'Original template', description: 'Snapshot', creditCost: price, isActive: true,
    defaultAssignedUsers: [{ userId: 'employee', percentage: 5 }] };
  const progress = require('../src/services/progressService');
  const mocks = {
    mongoose: { startSession },
    './creditLotService': { ...f.api, consume: async args => { const event = await f.api.consume(args); fail('allocation'); return event; } },
    './progressService': progress,
    '../models/Task': { Task, TASK_STATUS: { PENDING: 'PENDING' } }, '../models/Wallet': walletModel,
    '../models/WalletTransaction': { TRANSACTION_TYPES: { TASK_PURCHASE: 'TASK_PURCHASE', TASK_ASSIGNED: 'TASK_ASSIGNED' },
      WalletTransaction: { create: async (rows, { session: s }) => { assert.ok(s.active);
        const result = rows.map(row => ({ ...clone(row), _id: `ledger-${++seq}` })); s.db.ledger.push(...result); fail('ledger'); return result; } } },
    '../models/TaskTemplate': { findById: () => query(() => template) },
    '../models/User': { findById: () => query(() => ({ role: 'CLIENT', isDeleted: !!options.deleted })) },
    '../models/Employee': { Employee: {}, EMPLOYEE_STATUS: {} },
    '../models/ClientEmployeeAssignment': { ASSIGNMENT_STATUS: { ACTIVE: 'ACTIVE' }, ClientEmployeeAssignment: { find: () => query(() => {
      fail('team'); return [{ employeeId: { userId: 'employee', commissionSettings: { enabled: true, percentage: 5 } } }];
    }) } },
  };
  const module = { exports: {} };
  vm.runInNewContext(read('src/services/taskService.js'), { module, Date, console: { log() {}, error() {} }, require(name) {
    assert.ok(Object.hasOwn(mocks, name), `Unmocked import: ${name}`); return mocks[name];
  } });
  const details = { title: 'Assigned task', creditCost: price, offerPrice: options.offerPrice,
    startDate: new Date(Date.now() - 100000), endDate: new Date(Date.now() + 100000), progressMode: 'AUTO' };
  return { ...f, ended: () => ended, invoke: () => kind === 'purchase'
    ? module.exports.purchaseTaskFromTemplate('client', 'template', details)
    : module.exports.assignTaskToClient('admin', 'client', details) };
}
for (const kind of ['purchase', 'assignment']) {
  test(`legacy task atomicity: ${kind} preserves pools, expiry, pricing, teams and UNKNOWN allocation`, async () => {
    for (const options of [{}, { expired: true }, { unknown: true }, { charge: 0 }, ...(kind === 'assignment' ? [{ offerPrice: 80 }] : [])]) {
      const f = await legacyTaskFixture(kind, options), result = await f.invoke(), state = f.state();
      const charge = options.charge ?? options.offerPrice ?? 100;
      const sub = options.expired ? 0 : Math.min(30, charge), wallet = charge - sub;
      assert.equal(state.wallet.subscriptionCredits, 30 - sub); assert.equal(state.wallet.walletCredits, 120 - wallet);
      assert.equal(state.wallet.accountingEpoch, 'epoch'); assert.equal(result.newBalance, (options.expired ? 0 : 30 - sub) + 120 - wallet);
      assert.equal(state.tasks.length, 1); assert.equal(state.ledger.length, 1); assert.equal(state.events.length, 1);
      assert.equal(Math.abs(result.transaction.amount), charge); assert.ok(result.transaction.amount <= 0); assert.equal(result.task.creditsUsed, charge);
      assert.equal(result.task.subscriptionCreditsUsed, sub); assert.equal(result.task.walletCreditsUsed, wallet);
      assert.equal(result.task.commissionSource, charge ? 'CREDITS' : 'PLAN'); assert.equal(result.task.assignedUsers[0].userId, 'employee');
      assert.equal(state.events[0].ledgerId, result.transaction._id); assert.equal(state.events[0].referenceId, result.task._id);
      assert.equal(state.events[0].subscriptionCredits, sub); assert.equal(state.events[0].walletCredits, wallet);
      assert.equal(state.events[0].unknownWalletCredits, options.unknown ? wallet : 0);
      assert.equal(state.events[0].unknownSubscriptionCredits, options.unknown ? sub : 0);
      if (charge) assert.ok(state.tasks[0].progress > 0);
      assert.equal(f.ended(), 1);
    }
  });
  test(`legacy task atomicity: ${kind} rolls back every failed write and allows a clean retry`, async () => {
    for (const failAt of ['wallet', 'task', 'ledger', 'allocation', 'commit', ...(kind === 'purchase' ? ['timeline'] : ['progress', 'team'])]) {
      const f = await legacyTaskFixture(kind, { failAt }), before = f.state();
      await assert.rejects(f.invoke(), /Injected/); assert.deepEqual(f.state(), before, failAt); assert.equal(f.ended(), 1);
      await f.invoke(); assert.equal(f.state().tasks.length, 1); assert.equal(f.state().ledger.length, 1); assert.equal(f.state().events.length, 1);
    }
  });
  test(`legacy task atomicity: ${kind} retries and competing spends commit no partial or overdraft state`, async () => {
    const retry = await legacyTaskFixture(kind, { failAt: 'retry' }); await retry.invoke();
    assert.equal(retry.state().tasks.length, 1); assert.equal(retry.state().ledger.length, 1); assert.equal(retry.state().events.length, 1);
    const concurrent = await legacyTaskFixture(kind);
    const results = await Promise.allSettled([concurrent.invoke(), concurrent.invoke()]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(concurrent.state().tasks.length, 1); assert.equal(concurrent.state().wallet.walletCredits, 50);
    for (const failAt of ['debit-conflict', 'expiry']) {
      const f = await legacyTaskFixture(kind, { failAt }), before = f.state();
      await assert.rejects(f.invoke(), /Insufficient balance/); assert.deepEqual(f.state(), before);
    }
  });
  test(`legacy task atomicity: ${kind} rejects invalid charges, insufficient balances and deleted clients before writes`, async () => {
    for (const options of [{ charge: -1 }, { charge: NaN }, { charge: Infinity }, { charge: '100' }, { charge: 151 }, { deleted: true }]) {
      const f = await legacyTaskFixture(kind, options), before = f.state();
      await assert.rejects(f.invoke()); assert.deepEqual(f.state(), before); assert.equal(f.ended(), 1);
    }
  });
}
test('legacy task atomicity: allocation accepts only reconciled task debits with a reference', async () => {
  const f = fixture(); await f.transaction(s => f.issue(s));
  for (const ledger of [{ type: 'TASK_PURCHASE', amount: -1 }, { type: 'TASK_ASSIGNED', amount: -2, referenceId: 'task' }, { type: 'MANUAL_DEBIT', amount: -1, referenceId: 'task' }]) {
    const before = f.state();
    await assert.rejects(f.transaction(async s => {
      s.db.wallet.walletCredits--;
      await f.api.consume({ walletId: 'wallet', walletCredits: 1, ledger: { _id: 'debit', walletId: 'wallet', ...ledger }, session: s });
    }), /Consumption ledger/);
    assert.deepEqual(f.state(), before);
  }
});
test('legacy task atomicity: creation routes no longer write progress after the committed service', () => {
  for (const [file, call, end] of [['client', 'purchaseTaskFromTemplate(clientId, templateId, taskOptions)', '// --- Notification Hook'],
    ['admin', 'assignTaskToClient(adminId, clientId, taskDetails)', '// 4. Notification']]) {
    const source = read(`src/routes/${file}.js`), start = source.indexOf(`const result = await ${call}`);
    assert.ok(start >= 0); const finish = source.indexOf(end, start); assert.ok(finish > start);
    assert.doesNotMatch(source.slice(start, finish), /updateTaskProgressAutomatically|\.save\(/);
  }
});

for (const kind of ['cart', 'recharge']) {
  test(`${kind}: actual route and real lot service commit together; repeat request adds no credits or allocations`, async () => {
    const f = await routeFixture(kind); const res = await f.invoke(); assert.equal(res.code, kind === 'cart' ? 201 : 200, JSON.stringify(res.body));
    const state = f.state(); assert.equal(state.ledger.length, 1);
    if (kind === 'cart') { assert.equal(state.events[0].subscriptionCredits, 30); assert.equal(state.events[0].walletCredits, 70); assert.equal(state.events[0].lots.length, 2); }
    else { assert.equal(state.wallet.walletCredits, 100); assert.equal(state.lots.length, 1); }
    assert.equal((await f.invoke()).code, kind === 'cart' ? 409 : 400); assert.deepEqual(f.state(), state);
  });
  test(`${kind}: actual route rolls back failed accounting/commit and permits a clean retry`, async () => {
    const f = await routeFixture(kind, kind === 'cart' ? { failCommit: true } : { failIssue: true }); const before = f.state();
    assert.equal((await f.invoke()).code, 500); assert.deepEqual(f.state(), before); assert.equal(f.effects(), 0);
    assert.equal((await f.invoke()).code, kind === 'cart' ? 201 : 200); assert.equal(f.state().ledger.length, 1);
  });
  test(`${kind}: simultaneous actual handlers cannot commit conflicting wallet/lot writes (simulated)`, async () => {
    const f = await routeFixture(kind); const results = await Promise.all([f.invoke(), f.invoke()]);
    assert.equal(results.filter(r => r.code < 300).length, 1); assert.equal(f.state().ledger.length, 1);
  });
}

test('future wallet and subscription purchases preserve actual paid/base/bonus/source independently', async () => {
  const f = fixture();
  await f.transaction(async s => { await f.issue(s); await f.issue(s, { pool: 'SUBSCRIPTION', paid: 9000, base: 10000, total: 12500 }); });
  const [wallet, sub] = f.state().lots;
  assert.equal(wallet.bonusCredits, 20); assert.equal(wallet.initialExpiresAt, null);
  assert.equal(sub.paidAmount, 9000); assert.equal(sub.baseCredits, 10000); assert.equal(sub.bonusCredits, 2500);
  assert.equal(sub.totalCredits, 12500); assert.equal(sub.initialExpiresAt, '2030-01-01');
  assert.equal(wallet.pool, 'WALLET'); assert.equal(sub.pool, 'SUBSCRIPTION');
  assert.ok(sub.sourceId && sub.ledgerId); assert.equal(sub.currency, 'INR');
});
test('future custom recharge records its explicit issued-credit ledger, not a generic INR conversion', async () => {
  const f = fixture(); await f.transaction(s => f.issue(s, { recharge: true, paid: 250, total: 250, base: 250 }));
  const lot = f.state().lots[0]; assert.equal(lot.sourceModel, 'RechargeRequest'); assert.equal(lot.bonusCredits, 0);
});
test('legacy missing pool and historical opening credits stay UNKNOWN with no synthetic lots', async () => {
  const f = fixture();
  await f.transaction(async s => { s.db.wallet.walletCredits = 500; await f.issue(s, { legacy: true, pool: 'SUBSCRIPTION' }); });
  assert.equal(f.state().lots.length, 0);
  const event = await f.transaction(s => f.spend(s, 100, 20));
  assert.equal(event.unknownWalletCredits, 100); assert.equal(event.unknownSubscriptionCredits, 20); assert.equal(event.lots.length, 0);
});
test('deterministic FIFO ties use lot ID; partial unknown residual is consumed first within pool', async () => {
  const f = fixture();
  await f.transaction(async s => { s.db.wallet.walletCredits = 40; await f.issue(s, { paid: 100, total: 120 }); await f.issue(s, { paid: 60, base: 100, total: 120 }); });
  const event = await f.transaction(s => f.spend(s, 190, 0));
  assert.equal(event.unknownWalletCredits, 40); assert.deepEqual(event.lots.map(p => p.credits), [120, 30]);
  assert.deepEqual(event.lots.map(p => p.acquisitionValue), [100, 15]);
  assert.deepEqual(f.state().lots.map(l => l.remainingCredits), [0, 90]);
});
test('pool separation forbids allocating wallet purchases to subscription consumption', async () => {
  const f = fixture(); await f.transaction(async s => { await f.issue(s); s.db.wallet.subscriptionCredits = 100; });
  const event = await f.transaction(s => f.spend(s, 0, 50));
  assert.equal(event.unknownSubscriptionCredits, 50); assert.equal(event.lots.length, 0); assert.equal(f.state().lots[0].remainingCredits, 120);
});
test('retries cannot duplicate an acquisition and the simulated transaction rolls back the second grant', async () => {
  const f = fixture(); await f.transaction(s => f.issue(s, { source: 'same' })); const before = f.state();
  await assert.rejects(f.transaction(s => f.issue(s, { source: 'same' })), /Duplicate acquisition/);
  assert.deepEqual(f.state(), before);
});
test('allocation failure rolls back debit/lot state and retry succeeds once (simulated)', async () => {
  const f = fixture(); await f.transaction(s => f.issue(s)); const before = f.state(); f.failEvent();
  await assert.rejects(f.transaction(s => f.spend(s, 20, 0, 'retry')), /Injected/); assert.deepEqual(f.state(), before);
  await f.transaction(s => f.spend(s, 20, 0, 'retry')); const after = f.state();
  await assert.rejects(f.transaction(s => f.spend(s, 20, 0, 'retry')), /Duplicate/); assert.deepEqual(f.state(), after);
});
test('concurrent consumers cannot commit the same credits twice; losing transaction retries FIFO (simulated)', async () => {
  const f = fixture(); await f.transaction(s => f.issue(s)); const a = f.begin(), b = f.begin();
  await Promise.all([f.spend(a, 80, 0), f.spend(b, 80, 0)]); f.commit(a);
  assert.throws(() => f.commit(b), /Write conflict/);
  await assert.rejects(f.transaction(s => f.spend(s, 80, 0)), /Insufficient/);
  await f.transaction(s => f.spend(s, 40, 0));
  assert.equal(f.state().lots[0].remainingCredits, 0); assert.equal(f.state().wallet.walletCredits, 0);
});
test('subscription renewal shares current pool expiry; expiry consumes only subscription lots', async () => {
  const f = fixture(); await f.transaction(async s => { await f.issue(s); await f.issue(s, { pool: 'SUBSCRIPTION' }); s.db.wallet.subscriptionExpiresAt = '2031-01-01'; await f.issue(s, { pool: 'SUBSCRIPTION' }); });
  const event = await f.transaction(s => f.spend(s, 0, 240, 'expiry', true));
  assert.equal(event.kind, 'EXPIRY'); assert.equal(event.lots.length, 2);
  assert.equal(f.state().lots[0].remainingCredits, 120); assert.equal(f.state().wallet.walletCredits, 120);
  assert.deepEqual(f.state().lots.slice(1).map(l => l.remainingCredits), [0, 0]);
});
test('reversal restores original lots/pools once without rewriting the original evidence or expiry', async () => {
  const f = fixture(); await f.transaction(async s => { await f.issue(s); await f.issue(s, { pool: 'SUBSCRIPTION' }); });
  const event = await f.transaction(s => f.spend(s, 20, 30));
  const before = f.state().events[0]; await f.transaction(s => f.reverse(s, event));
  assert.deepEqual(f.state().events[0], before); assert.equal(f.state().events[1].originalAllocationId, event._id);
  assert.deepEqual(f.state().lots.map(l => l.remainingCredits), [120, 120]);
  assert.equal(f.state().wallet.subscriptionExpiresAt, '2030-01-01');
  const after = f.state(); await assert.rejects(f.transaction(s => f.reverse(s, event)), /out of range|Duplicate/); assert.deepEqual(f.state(), after);
});
test('reversal after expiry stays in subscription pool with the expired date unchanged', async () => {
  const f = fixture(); await f.transaction(s => f.issue(s, { pool: 'SUBSCRIPTION' }));
  const event = await f.transaction(s => f.spend(s, 0, 30));
  await f.transaction(s => { s.db.wallet.subscriptionExpiresAt = '2020-01-01'; return f.spend(s, 0, 90, 'expired', true); });
  await f.transaction(s => f.reverse(s, event));
  assert.equal(f.state().wallet.walletCredits, 0); assert.equal(f.state().wallet.subscriptionCredits, 30);
  assert.equal(f.state().wallet.subscriptionExpiresAt, '2020-01-01'); assert.equal(f.state().lots[0].remainingCredits, 30);
});
test('unsupported debit/recredit invalidates old lots even if total balance returns to same value', async () => {
  const f = fixture(); await f.transaction(s => f.issue(s));
  await f.transaction(s => { s.db.wallet.accountingEpoch = 'unsupported'; });
  const event = await f.transaction(s => f.spend(s, 20, 0)); assert.equal(event.unknownWalletCredits, 20);
  assert.equal(event.lots.length, 0); await f.transaction(s => f.issue(s, { paid: 20, base: 20, total: 20 }));
  const next = await f.transaction(s => f.spend(s, 110, 0)); assert.equal(next.unknownWalletCredits, 100); assert.equal(next.lots[0].credits, 10);
});
test('reversal across invalidated provenance and legacy reversal both remain UNKNOWN', async () => {
  const f = fixture(); await f.transaction(s => f.issue(s)); const event = await f.transaction(s => f.spend(s, 20, 0));
  await f.transaction(s => { s.db.wallet.accountingEpoch = 'invalidated'; });
  const reversal = await f.transaction(s => f.reverse(s, event)); assert.equal(reversal.unknownWalletCredits, 20); assert.equal(reversal.lots.length, 0);
  const legacy = await f.transaction(s => f.reverse(s, { ledgerId: null, walletCredits: 10, subscriptionCredits: 15 }));
  assert.equal(legacy.unknownSubscriptionCredits, 15); assert.equal(legacy.unknownWalletCredits, 10);
});
test('service refuses nontransactional calls and mismatched ledger evidence', async () => {
  const f = fixture(); assert.throws(() => f.api.managed(null), /transaction/);
  await assert.rejects(f.api.consume({ walletId: 'wallet', session: { inTransaction: () => false } }), /transaction/);
  await assert.rejects(f.transaction(s => f.api.issuePurchase({ walletId: 'wallet', request: { status: 'APPROVED' }, ledger: { _id: 'x', walletId: 'another' }, session: s })), /linkage/);
});
test('known FIFO funding remains distinct from cash revenue and recognized profit; partial unknown costs stay null', () => {
  const order = { totalAmount: 120, walletCreditsUsed: 120, subscriptionCreditsUsed: 0, transactionId: 'pay', paymentMethod: 'WALLET', internalFinancials: { adSpend: 20, serviceCosts: 10 } };
  const allocation = { _id: 'allocation', ledgerId: 'pay', kind: 'CONSUMPTION', walletCredits: 120, subscriptionCredits: 0, unknownWalletCredits: 0, unknownSubscriptionCredits: 0, lots: [{ pool: 'WALLET', credits: 120, acquisitionValue: 100 }] };
  const report = orderFinance(order, [allocation]); assert.equal(report.allocatedPurchaseValue, 100); assert.equal(report.effectiveCreditCost, 100 / 120);
  for (const key of ['recognizedRevenue', 'grossProfit', 'margin', 'cashContribution']) assert.equal(report[key], null);
  assert.equal(report.moneyReceived, 0);
  assert.equal(orderFinance(order, [{ ...allocation, unknownWalletCredits: 10, lots: [{ pool: 'WALLET', credits: 110, acquisitionValue: 80 }] }]).allocatedPurchaseValue, null);
  const reversed = orderFinance(order, [allocation, { kind: 'REVERSAL', originalAllocationId: 'allocation', walletCredits: 120, subscriptionCredits: 0 }]);
  assert.equal(reversed.netCreditsConsumed, 0);
});
test('real Wallet middleware invalidates unsupported query and save writes atomically; managed writes require transactions', async () => {
  for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate']) {
    const query = Wallet[op]({ _id: new mongoose.Types.ObjectId() }, { $inc: { walletCredits: -10 } });
    await query._queryMiddleware.execPre(op, query, []);
    assert.ok(query.getUpdate().$set.accountingEpoch);
  }
  const s = { inTransaction: () => true };
  const managed = Wallet.updateOne({}, { $inc: { subscriptionCredits: -10 } }, { session: s, creditAccountingManaged: true });
  await managed._queryMiddleware.execPre('updateOne', managed, []);
  assert.equal(managed.getUpdate().$set?.accountingEpoch, undefined); assert.equal(managed.getOptions().creditAccountingManaged, undefined);
  const invalid = Wallet.updateOne({}, { $inc: { walletCredits: 1 } }, { creditAccountingManaged: true });
  await assert.rejects(invalid._queryMiddleware.execPre('updateOne', invalid, []), /transaction/);
  const doc = Wallet.hydrate({ _id: new mongoose.Types.ObjectId(), clientId: new mongoose.Types.ObjectId(), walletCredits: 20, accountingEpoch: 'old' });
  doc.walletCredits = 30; await Wallet.schema.s.hooks.execPre('save', doc, []); assert.notEqual(doc.accountingEpoch, 'old');
  assert.equal(Wallet.schema.path('accountingEpoch').options.select, false);
});
test('acquisition evidence is immutable and source/ledger keys are unique; allocations are append-only', async () => {
  for (const field of ['paidAmount', 'baseCredits', 'bonusCredits', 'totalCredits', 'sourceId', 'ledgerId', 'pool']) assert.equal(CreditLot.schema.path(field).options.immutable, true);
  assert.ok(CreditLot.schema.indexes().some(([keys, opts]) => keys.sourceId && opts.unique));
  assert.ok(CreditAllocation.schema.indexes().some(([keys, opts]) => keys.originalAllocationId && opts.unique));
  for (const op of ['updateOne', 'deleteMany', 'findOneAndUpdate']) {
      const query = CreditAllocation[op]({});
      await assert.rejects(query._queryMiddleware.execPre(op, query, []), /append-only/);
    }
  assert.equal(mongoose.connection.readyState, 0);
});
test('Main Admin gates protect all lot/cost responses; client routes never query lot evidence', () => {
  const source = read('src/routes/adminOrderFinance.js');
  assert.match(source, /router.get\('\/orders\/:orderId\/finance', mainAdmin/);
  assert.match(source, /router.patch\('\/orders\/:orderId\/finance', mainAdmin/);
  assert.doesNotMatch(read('src/routes/client.js'), /CreditLot\.find|CreditAllocation\.find/);
});
test('destructive Admin deletion/reset tools fail closed; pending-delete claims cannot remove concurrently approved purchases', () => {
  const { protectFinancialHistory } = require('../src/middleware/financialRetention');
  const response = { status(n) { this.code = n; return this; }, json(data) { this.data = data; return this; } };
  protectFinancialHistory({}, response); assert.equal(response.code, 409);
  for (const file of ['src/routes/admin.js', 'src/routes/adminClientData.js']) assert.match(read(file), /financialRetention'\).protectFinancialHistory/);
  const admin = read('src/routes/admin.js');
  assert.match(admin, /RechargeRequest.findOneAndDelete\(\{ _id: id, status: RECHARGE_STATUS.PENDING \}\)/);
  assert.match(admin, /SubscriptionRequest.findOneAndDelete\(\{ _id: id, status: SUBSCRIPTION_REQUEST_STATUS.PENDING \}\)/);
});
