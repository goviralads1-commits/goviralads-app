'use strict';

// Offline tests only: every module is evaluated in an isolated VM with explicit
// mocks, so no database driver, network client, server startup or .env is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const {
  PAYMENT_COMMISSION_SOURCE,
  PAYMENT_COMMISSION_LABELS,
} = require('../src/config/paymentCommission');

const silentConsole = { log() {}, warn() {}, error() {} };

function evaluate(file, mocks) {
  const module = { exports: {} };
  vm.runInNewContext(read(file), {
    module,
    exports: module.exports,
    console: silentConsole,
    require: (name) => {
      assert.ok(Object.hasOwn(mocks, name), `Unmocked import blocked: ${name}`);
      return mocks[name];
    },
  }, { filename: file, timeout: 2000 });
  return module.exports;
}

function matches(entry, query) {
  return Object.entries(query).every(([key, value]) => entry[key] === value);
}

// In-memory stand-ins for the two ledger models. The commission writer only
// needs findOne({...}) (with .session()), and create().
function buildModelHarness() {
  const commissionLogs = [];
  const ledgerEntries = [];

  const makeQuery = (result) => {
    const thenable = Promise.resolve(result);
    thenable.session = () => thenable;
    return thenable;
  };

  return {
    commissionLogs,
    ledgerEntries,
    CommissionLog: {
      async create(docs) {
        const list = Array.isArray(docs) ? docs : [docs];
        const created = list.map((doc) => {
          const row = { _id: `log-${commissionLogs.length + 1}`, ...doc };
          commissionLogs.push(row);
          return row;
        });
        return Array.isArray(docs) ? created : created[0];
      },
      findOne(query) {
        return makeQuery(commissionLogs.find((row) => matches(row, query)) || null);
      },
    },
    EarningsLedger: {
      async create(docs) {
        const list = Array.isArray(docs) ? docs : [docs];
        const created = list.map((doc) => {
          const row = { _id: `ledger-${ledgerEntries.length + 1}`, ...doc };
          ledgerEntries.push(row);
          return row;
        });
        return Array.isArray(docs) ? created : created[0];
      },
      findOne(query) {
        return makeQuery(ledgerEntries.find((row) => matches(row, query)) || null);
      },
    },
  };
}

function buildCommissionService() {
  const harness = buildModelHarness();
  const mongooseMock = {
    async startSession() {
      return {
        async withTransaction(work) { return work(); },
        endSession() {},
      };
    },
  };
  const service = evaluate('src/services/commissionService.js', {
    mongoose: mongooseMock,
    '../models/CommissionLog': harness.CommissionLog,
    '../models/EarningsLedger': harness.EarningsLedger,
  });
  return { service, harness };
}

// Minimal User stand-in for the Users-section assignment lookup. With no
// userLevelByClient entry the resolver falls through to the existing team, so
// every pre-existing test keeps its original behaviour.
function buildUserModel({ userLevelByClient = {}, eligibleUserIds = null } = {}) {
  const eligible = eligibleUserIds ? new Set(eligibleUserIds.map(String)) : null;
  const chain = (result) => ({
    select() { return this; },
    lean() { return Promise.resolve(result); },
  });

  return {
    findById(id) {
      const rows = userLevelByClient[String(id)] || [];
      return chain({ _id: String(id), commissionRecipients: rows });
    },
    find(query) {
      const ids = ((query && query._id && query._id.$in) || []).map(String);
      const rows = ids
        .filter((id) => !eligible || eligible.has(id))
        .map((id) => ({ _id: id }));
      return chain(rows);
    },
  };
}

function buildPaymentCommissionService({
  recipientsByClient = {},
  userLevelByClient = {},
  eligibleUserIds = null,
  commissionService,
  taskService,
} = {}) {
  const calls = [];
  const service = evaluate('src/services/paymentCommissionService.js', {
    '../config/paymentCommission': { PAYMENT_COMMISSION_SOURCE, PAYMENT_COMMISSION_LABELS },
    '../models/User': buildUserModel({ userLevelByClient, eligibleUserIds }),
    './taskService': taskService || {
      async getClientTeamAssignedUsers(clientId) {
        return recipientsByClient[String(clientId)] || [];
      },
    },
    './commissionService': commissionService || {
      async createCommissionWithLedger(args) {
        calls.push(args);
        return { _id: `log-${calls.length}` };
      },
    },
  });
  return { service, calls };
}

// The REAL getClientTeamAssignedUsers with only the assignment lookup mocked.
// Used to prove the payment resolver and the plan workflow read the SAME
// client-level assignment rows, for both client-creation flows.
function buildTaskService({ assignmentsByClient = {} } = {}) {
  const queries = [];
  const unusedModel = {
    findById() { throw new Error('unexpected model call'); },
  };
  const ClientEmployeeAssignment = {
    find(query) {
      queries.push({ ...query });
      const rows = assignmentsByClient[String(query.clientId)] || [];
      return {
        populate() { return this; },
        async exec() { return rows; },
      };
    },
  };
  const service = evaluate('src/services/taskService.js', {
    mongoose: {}, './creditLotService': {},
    '../models/Task': { Task: {}, TASK_STATUS: {} },
    '../models/Wallet': unusedModel,
    '../models/WalletTransaction': { WalletTransaction: {}, TRANSACTION_TYPES: {} },
    '../models/TaskTemplate': unusedModel,
    '../models/User': unusedModel,
    '../models/Employee': { Employee: {}, EMPLOYEE_STATUS: {} },
    '../models/ClientEmployeeAssignment': {
      ClientEmployeeAssignment,
      ASSIGNMENT_STATUS: { ACTIVE: 'ACTIVE' },
    },
    './progressService': {},
  });
  return { service, queries };
}

// purchaseTaskFromTemplate with an in-memory wallet, so the credit pool that
// actually pays for a plan is observable through the created task. Task ids are
// module-scoped so every purchase is unique: the ledger dedupes on
// sourceTaskId per user, exactly like the real partial unique index.
let TASK_PURCHASE_SEQ = 0;
function buildTaskPurchaseHarness({ wallet, template }) {
  const createdTasks = [];
  const transactions = [];
  const walletState = { _id: 'wallet', ...wallet };
  const session = { active: false, inTransaction() { return this.active; }, endSession() {},
    async withTransaction(work) { this.active = true; try { return await work(); } finally { this.active = false; } } };
  const query = value => ({ session(s) { assert.equal(s, session); return this; },
    async exec() { return value; }, then(yes, no) { return this.exec().then(yes, no); } });

  const Task = {
    async create(rows, options) {
      assert.equal(options.session, session);
      const row = { _id: `task-${++TASK_PURCHASE_SEQ}`, ...rows[0] };
      createdTasks.push(row);
      return [row];
    },
    findById(id) { return query(createdTasks.find(row => row._id === id)); },
    async findByIdAndUpdate(id, update, options) {
      assert.equal(options.session, session); const row = createdTasks.find(task => task._id === id);
      Object.assign(row, update); return row;
    },
  };
  const Wallet = {
    findOne(filter) {
      return query(filter.clientId === walletState.clientId ? walletState : null);
    },
    findOneAndUpdate(filter, update, options) {
      assert.equal(options.session, session); assert.equal(options.creditAccountingManaged, true);
      for (const field of ['walletCredits', 'subscriptionCredits']) {
        if ((walletState[field] || 0) < filter[field].$gte) return query(null);
      }
      for (const [field, delta] of Object.entries(update.$inc || {})) {
        walletState[field] = (walletState[field] || 0) + delta;
      }
      return query(walletState);
    },
  };
  const WalletTransaction = {
    async create(rows, options) { assert.equal(options.session, session); transactions.push(...rows); return rows; },
  };
  const User = {
    findById() { return query({ _id: walletState.clientId, role: 'CLIENT' }); },
  };
  const TaskTemplate = {
    findById() { return query(template); },
  };

  const service = evaluate('src/services/taskService.js', {
    mongoose: { startSession: async () => session },
    './creditLotService': { managed: s => ({ session: s, creditAccountingManaged: true }), consume: async args => {
      assert.equal(args.session, session); assert.equal(session.active, true);
      assert.equal(args.ledger.amount, -(args.subscriptionCredits + args.walletCredits));
    } },
    '../models/Task': { Task, TASK_STATUS: { PENDING: 'PENDING' } },
    '../models/Wallet': Wallet,
    '../models/WalletTransaction': { WalletTransaction, TRANSACTION_TYPES: { TASK_PURCHASE: 'TASK_PURCHASE' } },
    '../models/TaskTemplate': TaskTemplate,
    '../models/User': User,
    '../models/Employee': { Employee: {}, EMPLOYEE_STATUS: {} },
    '../models/ClientEmployeeAssignment': {
      ClientEmployeeAssignment: { find() { throw new Error('not used here'); } },
      ASSIGNMENT_STATUS: { ACTIVE: 'ACTIVE' },
    },
    './progressService': {},
  });
  return { service, createdTasks, transactions, walletState };
}

const countOccurrences = (haystack, needle) => haystack.split(needle).length - 1;

const RIYA = '65f000000000000000000001';
const DEV = '65f000000000000000000002';
const ABC_CLIENT = '65f0000000000000000000aa';
const XYZ_CLIENT = '65f0000000000000000000bb';
const SIGNUP_CLIENT = '65f0000000000000000000c1';
const ADMIN_CLIENT = '65f0000000000000000000c2';

// ---------------------------------------------------------------------------
// Split calculation
// ---------------------------------------------------------------------------

test('₹10,000 split at 80% / 20% yields ₹8,000 and ₹2,000', () => {
  const { service } = buildPaymentCommissionService();
  const result = service.computePaymentCommissionShares(10000, [
    { userId: RIYA, percentage: 80 },
    { userId: DEV, percentage: 20 },
  ]);

  assert.equal(result.base, 10000);
  assert.equal(result.entries.length, 2);
  assert.equal(result.entries[0].userId, RIYA);
  assert.equal(result.entries[0].amount, 8000);
  assert.equal(result.entries[1].userId, DEV);
  assert.equal(result.entries[1].amount, 2000);
  assert.equal(result.total, 10000);
});

test('rounding follows Math.round and never exceeds the payment amount', () => {
  const { service } = buildPaymentCommissionService();

  const thirds = service.computePaymentCommissionShares(10000, [
    { userId: RIYA, percentage: 33.33 },
    { userId: DEV, percentage: 66.67 },
  ]);
  assert.equal(thirds.entries[0].amount, 3333);
  assert.equal(thirds.entries[1].amount, 6667);
  assert.equal(thirds.total, 10000);

  // Misconfigured total above 100% is capped at the money received.
  const over = service.computePaymentCommissionShares(10000, [
    { userId: RIYA, percentage: 80 },
    { userId: DEV, percentage: 40 },
  ]);
  assert.equal(over.entries[0].amount, 8000);
  assert.equal(over.entries[1].amount, 2000);
  assert.equal(over.total, 10000);
});

test('a user holding two roles is credited once, and zero percentages are skipped', () => {
  const { service } = buildPaymentCommissionService();
  const result = service.computePaymentCommissionShares(10000, [
    { userId: RIYA, percentage: 80 },
    { userId: RIYA, percentage: 20 },
    { userId: DEV, percentage: 0 },
  ]);

  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].userId, RIYA);
  assert.equal(result.entries[0].amount, 8000);
});

test('no recipients or no positive base produces no commission', () => {
  const { service } = buildPaymentCommissionService();
  assert.equal(service.computePaymentCommissionShares(10000, []).entries.length, 0);
  assert.equal(service.computePaymentCommissionShares(0, [{ userId: RIYA, percentage: 80 }]).entries.length, 0);
  assert.equal(service.computePaymentCommissionShares(10000, [{ userId: RIYA, percentage: 0 }]).entries.length, 0);
});

// ---------------------------------------------------------------------------
// Verified-payment events
// ---------------------------------------------------------------------------

test('wallet recharge commission only exists after the request is APPROVED', () => {
  const { service } = buildPaymentCommissionService();

  assert.equal(service.resolveApprovedRechargeCommission({ status: 'PENDING', amount: 10000 }), null);
  assert.equal(service.resolveApprovedRechargeCommission({ status: 'REJECTED', amount: 10000 }), null);

  const source = service.resolveApprovedRechargeCommission({
    _id: 'rr-1', clientId: ABC_CLIENT, status: 'APPROVED', amount: 10000,
  });
  assert.equal(source.baseAmount, 10000);
  assert.equal(source.sourcePaymentType, PAYMENT_COMMISSION_SOURCE.CREDITS_RECHARGE);
  assert.equal(source.sourcePaymentId, 'rr-1');
  assert.equal(source.sourceLabel, 'Credits Recharge Commission');
});

test('credit plan commission uses the money paid, never the credits granted', () => {
  const { service } = buildPaymentCommissionService();

  assert.equal(service.resolveApprovedCreditPlanCommission({
    status: 'PENDING', finalPrice: 10000, totalCredits: 15000,
  }), null);

  const source = service.resolveApprovedCreditPlanCommission({
    _id: 'sr-1',
    clientId: ABC_CLIENT,
    status: 'APPROVED',
    finalPrice: 10000,  // money received
    totalCredits: 15000, // includes 5,000 bonus credits
    planName: 'Growth Pack',
  });
  assert.equal(source.baseAmount, 10000);
  assert.notEqual(source.baseAmount, 15000);
  assert.equal(source.creditsGranted, 15000);
  assert.equal(source.sourcePaymentType, PAYMENT_COMMISSION_SOURCE.CREDITS_PLAN);
  // The audit note keeps the money paid as the base and records the grant
  // separately, so a reader can never mistake 15,000 credits for the base.
  const note = service.buildPaymentCommissionNote(source);
  assert.match(note, /\u20b910000 verified payment/);
  assert.match(note, /15000 credits granted/);
  assert.match(note, /commission base is the amount paid/);
});

test('direct UPI plan order only commissions a verified, approved UPI payment', () => {
  const { service } = buildPaymentCommissionService();
  const base = {
    _id: 'order-1',
    clientId: ABC_CLIENT,
    orderStatus: 'APPROVED',
    paymentStatus: 'PAID',
    paymentMethod: 'UPI',
    totalAmount: 10000,
    orderId: 'ORD-1',
  };

  const source = service.resolveApprovedUpiOrderCommission(base);
  assert.equal(source.baseAmount, 10000);
  assert.equal(source.sourcePaymentType, PAYMENT_COMMISSION_SOURCE.UPI_PLAN_ORDER);
  assert.equal(source.sourceLabel, 'Direct UPI Plan Commission');
  assert.equal(source.sourcePaymentId, 'order-1');
  // A UPI plan order grants no credits, so the audit note must not claim any.
  const note = service.buildPaymentCommissionNote(source);
  assert.match(note, /Direct UPI Plan Commission \u2014 \u20b910000 verified payment/);
  assert.doesNotMatch(note, /credits granted/);

  // Wallet / subscription-credit purchase: no new payment commission.
  assert.equal(service.resolveApprovedUpiOrderCommission({ ...base, paymentMethod: 'WALLET' }), null);
  // Pending payment (order created, money not verified yet).
  assert.equal(service.resolveApprovedUpiOrderCommission({ ...base, paymentStatus: 'PENDING' }), null);
  // Order not approved yet.
  assert.equal(service.resolveApprovedUpiOrderCommission({ ...base, orderStatus: 'PENDING_APPROVAL' }), null);
  // Rejected order.
  assert.equal(service.resolveApprovedUpiOrderCommission({ ...base, orderStatus: 'REJECTED', paymentStatus: 'REFUNDED' }), null);
  // Nothing paid.
  assert.equal(service.resolveApprovedUpiOrderCommission({ ...base, totalAmount: 0 }), null);
});

// ---------------------------------------------------------------------------
// Distribution through the REAL commission writer
// ---------------------------------------------------------------------------

test('signup client with Riya 80% / Dev 20% earns ₹8,000 + ₹2,000 on a ₹10,000 recharge', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service } = buildPaymentCommissionService({
    recipientsByClient: { [ABC_CLIENT]: [{ userId: RIYA, percentage: 80 }, { userId: DEV, percentage: 20 }] },
    commissionService,
  });

  const result = await service.distributePaymentCommission({
    clientId: ABC_CLIENT,
    baseAmount: 10000,
    sourcePaymentType: PAYMENT_COMMISSION_SOURCE.CREDITS_RECHARGE,
    sourcePaymentId: 'rr-signup',
    sourceLabel: 'Credits Recharge Commission',
    reference: 'UTR123',
    creditsGranted: 15000,
  });

  assert.equal(result.distributed, true);
  assert.equal(result.total, 10000);
  assert.equal(harness.ledgerEntries.length, 2);
  assert.equal(harness.commissionLogs.length, 2);

  const byUser = Object.fromEntries(harness.ledgerEntries.map((e) => [e.userId, e]));
  assert.equal(byUser[RIYA].amount, 8000);
  assert.equal(byUser[DEV].amount, 2000);
  assert.equal(byUser[RIYA].type, 'COMMISSION_EARNED');
  assert.equal(byUser[RIYA].sourceTaskId, undefined);
  assert.equal(byUser[RIYA].sourcePaymentId, 'rr-signup');
  assert.equal(byUser[RIYA].sourceClientId, ABC_CLIENT);
  assert.equal(byUser[RIYA].sourceLabel, 'Credits Recharge Commission');
  assert.match(byUser[RIYA].note, /15000 credits granted/);

  const log = harness.commissionLogs.find((row) => row.userId === RIYA);
  assert.equal(log.taskId, null);
  assert.equal(log.clientId, ABC_CLIENT);
  assert.equal(log.sourcePaymentType, PAYMENT_COMMISSION_SOURCE.CREDITS_RECHARGE);
  assert.equal(log.sourcePaymentId, 'rr-signup');
  assert.equal(log.baseAmount, 10000);
  assert.equal(log.taskTitle, 'Credits Recharge Commission');
});

test('admin-created client with Riya 80% / Dev 20% earns ₹8,000 + ₹2,000 on a ₹10,000 UPI plan order', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service } = buildPaymentCommissionService({
    recipientsByClient: { [XYZ_CLIENT]: [{ userId: RIYA, percentage: 80 }, { userId: DEV, percentage: 20 }] },
    commissionService,
  });

  const order = {
    _id: 'order-admin-created',
    clientId: XYZ_CLIENT,
    orderId: 'ORD-ADMIN',
    orderStatus: 'APPROVED',
    paymentStatus: 'PAID',
    paymentMethod: 'UPI',
    totalAmount: 10000,
  };
  const source = service.resolveApprovedUpiOrderCommission(order);
  const result = await service.distributePaymentCommission(source);

  assert.equal(result.distributed, true);
  const amounts = harness.ledgerEntries.map((e) => e.amount).sort((a, b) => b - a);
  assert.deepEqual(amounts, [8000, 2000]);
  assert.ok(harness.ledgerEntries.every((e) => e.sourceClientId === XYZ_CLIENT));
  assert.ok(harness.ledgerEntries.every((e) => e.sourceLabel === 'Direct UPI Plan Commission'));
});

test('repeated approval / retry creates the commission only once', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service } = buildPaymentCommissionService({
    recipientsByClient: { [ABC_CLIENT]: [{ userId: RIYA, percentage: 80 }, { userId: DEV, percentage: 20 }] },
    commissionService,
  });

  const payload = {
    clientId: ABC_CLIENT,
    baseAmount: 10000,
    sourcePaymentType: PAYMENT_COMMISSION_SOURCE.UPI_PLAN_ORDER,
    sourcePaymentId: 'order-retry',
    sourceLabel: 'Direct UPI Plan Commission',
  };

  const first = await service.distributePaymentCommission(payload);
  const second = await service.distributePaymentCommission(payload);
  const third = await service.distributePaymentCommission(payload);

  assert.equal(first.distributed, true);
  assert.equal(second.distributed, false);
  assert.equal(third.distributed, false);
  assert.equal(harness.ledgerEntries.length, 2);
  assert.equal(harness.commissionLogs.length, 2);
});

test('a retry with the same payment source but a different recipient set only adds the new recipient', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const recipientsByClient = { [ABC_CLIENT]: [{ userId: RIYA, percentage: 100 }] };
  const { service } = buildPaymentCommissionService({ recipientsByClient, commissionService });

  await service.distributePaymentCommission({
    clientId: ABC_CLIENT,
    baseAmount: 10000,
    sourcePaymentType: PAYMENT_COMMISSION_SOURCE.CREDITS_RECHARGE,
    sourcePaymentId: 'rr-changed',
  });
  assert.equal(harness.ledgerEntries.length, 1);
  assert.equal(harness.ledgerEntries[0].amount, 10000);

  // A later correction adds the second assignee without re-crediting the first.
  recipientsByClient[ABC_CLIENT] = [
    { userId: RIYA, percentage: 80 },
    { userId: DEV, percentage: 20 },
  ];
  await service.distributePaymentCommission({
    clientId: ABC_CLIENT,
    baseAmount: 10000,
    sourcePaymentType: PAYMENT_COMMISSION_SOURCE.CREDITS_RECHARGE,
    sourcePaymentId: 'rr-changed',
  });

  assert.equal(harness.ledgerEntries.length, 2);
  const dev = harness.ledgerEntries.find((e) => e.userId === DEV);
  assert.equal(dev.amount, 2000);
});

test('a client with no client-level assignment gets no payment commission', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service } = buildPaymentCommissionService({
    recipientsByClient: {},
    commissionService,
  });

  const result = await service.distributePaymentCommission({
    clientId: ABC_CLIENT,
    baseAmount: 10000,
    sourcePaymentType: PAYMENT_COMMISSION_SOURCE.CREDITS_RECHARGE,
    sourcePaymentId: 'rr-none',
  });

  assert.equal(result.distributed, false);
  assert.equal(result.reason, 'NO_RECIPIENTS');
  assert.equal(harness.ledgerEntries.length, 0);
  assert.equal(harness.commissionLogs.length, 0);
});

// ---------------------------------------------------------------------------
// Existing plan commission must remain intact
// ---------------------------------------------------------------------------

test('plan-level commission calculation and settlement are unchanged for normal tasks', async () => {
  const { service, harness } = buildCommissionService();
  const task = {
    _id: 'task-plan-1',
    title: 'Plan Task',
    commissionEarned: null,
    assignedUsers: [
      { userId: RIYA, percentage: 80 },
      { userId: DEV, percentage: 20 },
    ],
    commissionBaseAmount: 10000,
  };

  // Read-only projection keeps the existing 80/20 plan split.
  assert.equal(service.projectUserCommission(task, RIYA), 8000);
  assert.equal(service.projectUserCommission(task, DEV), 2000);

  // Settlement still writes the existing plan commission records.
  const result = await service.settleTaskCommissionOnCompletion(task);
  assert.equal(result.settled, true);
  assert.equal(harness.ledgerEntries.length, 2);
  const amounts = harness.ledgerEntries.map((e) => e.amount).sort((a, b) => b - a);
  assert.deepEqual(amounts, [8000, 2000]);
  assert.ok(harness.ledgerEntries.every((e) => e.sourceTaskId === 'task-plan-1'));
  assert.ok(harness.ledgerEntries.every((e) => e.sourcePaymentId === undefined));
  assert.equal(task.commissionEarned, 10000);
});

test('plan commission is independent of payment commission for credits-funded tasks', async () => {
  const { service, harness } = buildCommissionService();

  // CREDITS tasks consume credits => plan credit-consumption commission.
  // PLAN tasks are the legacy zero-credit path and keep their behaviour.
  for (const commissionSource of ['CREDITS', 'PLAN', undefined]) {
    const label = commissionSource || 'legacy';
    const task = {
      _id: `task-independent-${label}`,
      title: `${label} Plan Task`,
      commissionEarned: null,
      ...(commissionSource ? { commissionSource } : {}),
      assignedUsers: [
        { userId: RIYA, percentage: 80 },
        { userId: DEV, percentage: 20 },
      ],
      commissionBaseAmount: 10000,
    };

    // Eligibility never depends on the user-level payment recipients.
    assert.equal(service.isPlanCommissionEligible(task), true, label);
    assert.equal(service.projectUserCommission(task, RIYA), 8000, label);

    const result = await service.settleTaskCommissionOnCompletion(task);
    assert.equal(result.settled, true, label);
    assert.equal(task.commissionEarned, 10000, label);
  }

  assert.equal(harness.ledgerEntries.length, 6);
  assert.equal(harness.commissionLogs.length, 6);
  assert.ok(harness.ledgerEntries.every((e) => typeof e.sourceTaskId === 'string' && e.sourcePaymentId === undefined));
});

test('a PAYMENT-sourced task consumed no credits and never settles a duplicate commission', async () => {
  const { service, harness } = buildCommissionService();
  const task = {
    _id: 'task-payment-sourced',
    title: 'UPI Plan Task',
    commissionEarned: null,
    commissionSource: 'PAYMENT',
    assignedUsers: [{ userId: RIYA, percentage: 80 }],
    commissionBaseAmount: 10000,
  };

  assert.equal(service.isPlanCommissionEligible(task), false);
  assert.equal(service.projectUserCommission(task, RIYA), null);
  const settled = await service.settleTaskCommissionOnCompletion(task);
  assert.equal(settled.settled, false);
  assert.equal(task.commissionEarned, null);
  assert.equal(harness.ledgerEntries.length, 0);
  assert.equal(harness.commissionLogs.length, 0);
});

// ---------------------------------------------------------------------------
// Plan credit-consumption commission (independent of payment commission)
// ---------------------------------------------------------------------------

test('wallet-credit and subscription-credit plan purchases are both created as CREDITS', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const template = { _id: 'plan-1', name: 'Growth Plan', description: 'd', creditCost: 5000, isActive: true };
  const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const pools = [
    {
      label: 'wallet credits only',
      wallet: { clientId: ABC_CLIENT, walletCredits: 15000, subscriptionCredits: 0, subscriptionExpiresAt: null },
      expected: { walletCredits: 10000, subscriptionCredits: 0 },
    },
    {
      label: 'subscription credits only',
      wallet: { clientId: XYZ_CLIENT, walletCredits: 0, subscriptionCredits: 15000, subscriptionExpiresAt: future },
      expected: { subscriptionCredits: 10000, walletCredits: 0 },
    },
  ];

  for (const [idx, pool] of pools.entries()) {
    const { service: taskService, createdTasks, walletState } = buildTaskPurchaseHarness({
      wallet: pool.wallet,
      template,
    });

    const { task } = await taskService.purchaseTaskFromTemplate(pool.wallet.clientId, template._id, {});
    assert.equal(createdTasks.length, 1, pool.label);
    assert.equal(task.commissionSource, 'CREDITS', pool.label);
    for (const [field, expected] of Object.entries(pool.expected)) {
      assert.equal(walletState[field], expected, pool.label);
    }

    // Buying the plan with credits settles nothing by itself. Each completed
    // plan adds two rows (80% + 20%), so only prior iterations may be present.
    assert.equal(task.commissionEarned || null, null, pool.label);
    assert.equal(harness.ledgerEntries.length, idx * 2, pool.label);

    // Completing the purchased plan settles the SEPARATE plan commission on
    // the credits actually consumed by that plan's task.
    task.commissionEarned = null;
    task.assignedUsers = [
      { userId: RIYA, percentage: 80 },
      { userId: DEV, percentage: 20 },
    ];
    task.commissionBaseAmount = 10000;
    assert.equal(commissionService.projectUserCommission(task, RIYA), 8000, pool.label);
    const settled = await commissionService.settleTaskCommissionOnCompletion(task);
    assert.equal(settled.settled, true, pool.label);
    assert.equal(task.commissionEarned, 10000, pool.label);
  }

  // Two credits-funded purchases => two plan commission rows per recipient.
  assert.equal(harness.ledgerEntries.length, 4);
  assert.equal(harness.commissionLogs.length, 4);
  assert.ok(harness.ledgerEntries.every((e) => typeof e.sourceTaskId === 'string'));
  assert.ok(harness.ledgerEntries.every((e) => e.sourcePaymentId === undefined));
});

test('a zero-cost plan purchase consumes no credits and keeps the existing PLAN behaviour', async () => {
  const template = { _id: 'plan-free', name: 'Free Intro', description: '', creditCost: 0, isActive: true };
  const { service, createdTasks } = buildTaskPurchaseHarness({
    wallet: { clientId: ABC_CLIENT, walletCredits: 0, subscriptionCredits: 0, subscriptionExpiresAt: null },
    template,
  });

  await service.purchaseTaskFromTemplate(ABC_CLIENT, template._id, {});
  assert.equal(createdTasks[0].commissionSource, 'PLAN');
});

test('a direct UPI plan purchase earns payment commission only, never plan commission', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service: payment } = buildPaymentCommissionService({
    recipientsByClient: { [ABC_CLIENT]: [{ userId: RIYA, percentage: 80 }, { userId: DEV, percentage: 20 }] },
    commissionService,
  });

  const source = payment.resolveApprovedUpiOrderCommission({
    _id: 'order-upi-1',
    clientId: ABC_CLIENT,
    orderId: 'ORD-UPI-1',
    orderStatus: 'APPROVED',
    paymentStatus: 'PAID',
    paymentMethod: 'UPI',
    totalAmount: 10000,
  });
  const result = await payment.distributePaymentCommission(source);
  assert.equal(result.distributed, true);
  assert.equal(result.base, 10000);

  // The UPI order paid money directly and consumed no credits, so its task has
  // no credit-consumption commission: that money was already commissioned above.
  const task = {
    _id: 'task-order-upi-1',
    title: 'UPI Plan Task',
    commissionEarned: null,
    commissionSource: 'PAYMENT',
    assignedUsers: [
      { userId: RIYA, percentage: 80 },
      { userId: DEV, percentage: 20 },
    ],
    commissionBaseAmount: 10000,
  };
  const settled = await commissionService.settleTaskCommissionOnCompletion(task);
  assert.equal(settled.settled, false);
  assert.equal(task.commissionEarned, null);

  // Exactly the two payment rows exist; no task-linked plan rows at all.
  assert.equal(harness.ledgerEntries.length, 2);
  assert.equal(harness.commissionLogs.length, 2);
  assert.ok(harness.ledgerEntries.every((e) => e.sourcePaymentId === 'order-upi-1'));
  assert.ok(harness.ledgerEntries.every((e) => e.sourceTaskId === undefined));
});

test('a credits recharge earns payment commission, and spending those credits earns plan commission', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service: payment } = buildPaymentCommissionService({
    recipientsByClient: { [ABC_CLIENT]: [{ userId: RIYA, percentage: 80 }, { userId: DEV, percentage: 20 }] },
    commissionService,
  });

  const recharge = payment.resolveApprovedRechargeCommission({
    _id: 'rr-1',
    clientId: ABC_CLIENT,
    status: 'APPROVED',
    amount: 10000,
    paymentReference: 'UTR-1',
  });
  const result = await payment.distributePaymentCommission(recharge);
  assert.equal(result.distributed, true);
  assert.equal(result.base, 10000);

  const spentTask = {
    _id: 'task-from-recharge',
    title: 'Plan bought with credits',
    commissionEarned: null,
    commissionSource: 'CREDITS',
    assignedUsers: [
      { userId: RIYA, percentage: 80 },
      { userId: DEV, percentage: 20 },
    ],
    commissionBaseAmount: 10000,
  };
  const settled = await commissionService.settleTaskCommissionOnCompletion(spentTask);
  assert.equal(settled.settled, true);
  assert.equal(spentTask.commissionEarned, 10000);

  assert.equal(harness.ledgerEntries.length, 4);
  assert.equal(harness.commissionLogs.length, 4);
  const paymentRows = harness.ledgerEntries.filter((e) => e.sourcePaymentId === 'rr-1');
  const planRows = harness.ledgerEntries.filter((e) => e.sourceTaskId === 'task-from-recharge');
  assert.equal(paymentRows.length, 2);
  assert.equal(planRows.length, 2);
  // The recharge note keeps documenting the amount paid as the base.
  assert.match(paymentRows[0].note, /10000 credits granted/);
});

test('existing historical PLAN commission records are never re-settled or modified', async () => {
  const { service, harness } = buildCommissionService();

  // Records written before this change: no commissionSource on the task and
  // the commission already settled.
  harness.commissionLogs.push({
    _id: 'legacy-log-1',
    userId: RIYA,
    taskId: 'task-historic',
    taskTitle: 'Legacy Task',
    amount: 8000,
    commissionType: 'percentage',
    commissionValue: 80,
  });
  harness.ledgerEntries.push({
    _id: 'legacy-ledger-1',
    userId: RIYA,
    type: 'COMMISSION_EARNED',
    amount: 8000,
    sourceTaskId: 'task-historic',
    sourceCommissionLogId: 'legacy-log-1',
  });
  const snapshot = JSON.stringify({ logs: harness.commissionLogs, ledger: harness.ledgerEntries });

  const historicalTask = {
    _id: 'task-historic',
    title: 'Legacy Task',
    commissionEarned: 8000,
    assignedUsers: [
      { userId: RIYA, percentage: 80 },
      { userId: DEV, percentage: 20 },
    ],
    commissionBaseAmount: 10000,
  };

  // Absent commissionSource = historical document, still PLAN-eligible.
  assert.equal(service.isPlanCommissionEligible(historicalTask), true);
  const settled = await service.settleTaskCommissionOnCompletion(historicalTask);
  assert.equal(settled.settled, false);
  assert.equal(historicalTask.commissionEarned, 8000);
  assert.equal(JSON.stringify({ logs: harness.commissionLogs, ledger: harness.ledgerEntries }), snapshot);
});

// ---------------------------------------------------------------------------
// Client-level assignment at creation (signup + admin-created)
// ---------------------------------------------------------------------------

test('signup-created and admin-created clients resolve the same assigned-user percentages', async () => {
  const riya = { _id: 'emp-riya', userId: RIYA, commissionSettings: { enabled: false, percentage: 0 } };
  const dev = { _id: 'emp-dev', userId: DEV, commissionSettings: { enabled: true, percentage: 20 } };
  // Both creation flows produce a normal CLIENT user; the assignment rows below
  // are the only configuration, exactly as Admin -> Client Detail writes them.
  const buildAssignments = (clientId) => ([
    // Assignment-level override wins over the Employee default.
    { _id: `${clientId}-a1`, clientId, employeeId: riya, commissionSettings: { enabled: true, percentage: 80 } },
    // No override: falls back to the Employee default.
    { _id: `${clientId}-a2`, clientId, employeeId: dev, commissionSettings: { enabled: false, percentage: 0 } },
    // Employee without a linked User account is skipped.
    { _id: `${clientId}-a3`, clientId, employeeId: { _id: 'emp-none', userId: null }, commissionSettings: { enabled: true, percentage: 50 } },
  ]);

  const { service: taskService, queries } = buildTaskService({
    assignmentsByClient: {
      [SIGNUP_CLIENT]: buildAssignments(SIGNUP_CLIENT),
      [ADMIN_CLIENT]: buildAssignments(ADMIN_CLIENT),
    },
  });

  for (const clientId of [SIGNUP_CLIENT, ADMIN_CLIENT]) {
    const resolved = await taskService.getClientTeamAssignedUsers(clientId);
    // Array.from keeps the comparison in this realm (the resolver runs in a VM).
    assert.deepEqual(
      Array.from(resolved, (row) => [String(row.userId), row.percentage]),
      [[RIYA, 80], [DEV, 20]],
    );
  }
  assert.deepEqual(queries.map((q) => [q.clientId, q.status]), [
    [SIGNUP_CLIENT, 'ACTIVE'],
    [ADMIN_CLIENT, 'ACTIVE'],
  ]);

  // The payment resolver consumes those exact rows end to end.
  const { service: commissionService, harness } = buildCommissionService();
  const { service: payment } = buildPaymentCommissionService({ taskService, commissionService });
  const source = payment.resolveApprovedRechargeCommission({
    _id: 'rr-assignments',
    clientId: ADMIN_CLIENT,
    status: 'APPROVED',
    amount: 10000,
  });
  const result = await payment.distributePaymentCommission(source);
  assert.equal(result.distributed, true);
  const amounts = Object.fromEntries(harness.ledgerEntries.map((e) => [e.userId, e.amount]));
  assert.deepEqual(amounts, { [RIYA]: 8000, [DEV]: 2000 });
});

// ---------------------------------------------------------------------------
// Users-section assignment (Admin -> Users -> Edit User)
// ---------------------------------------------------------------------------

const AMIT = '65f000000000000000000003';
const KABIR = '65f000000000000000000004';

test('Users-section recipients take precedence over the client team with individual percentages', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service: payment } = buildPaymentCommissionService({
    // The legacy employee team would pay 80/20; it must be ignored once the
    // client has Users-section recipients.
    recipientsByClient: { [ABC_CLIENT]: [{ userId: RIYA, percentage: 80 }, { userId: DEV, percentage: 20 }] },
    userLevelByClient: { [ABC_CLIENT]: [{ userId: RIYA, percentage: 10 }, { userId: AMIT, percentage: 5 }] },
    eligibleUserIds: [RIYA, AMIT],
    commissionService,
  });

  const result = await payment.distributePaymentCommission(
    payment.resolveApprovedRechargeCommission({
      _id: 'rr-user-level', clientId: ABC_CLIENT, status: 'APPROVED', amount: 10000,
    })
  );

  assert.equal(result.distributed, true);
  assert.equal(result.base, 10000);
  const amounts = Object.fromEntries(harness.ledgerEntries.map((e) => [e.userId, e.amount]));
  assert.deepEqual(amounts, { [RIYA]: 1000, [AMIT]: 500 });
  assert.equal(harness.commissionLogs.length, 2);
  assert.ok(harness.ledgerEntries.every((e) => e.sourcePaymentId === 'rr-user-level'));
  assert.ok(harness.ledgerEntries.every((e) => e.sourceClientId === ABC_CLIENT));
  assert.ok(harness.ledgerEntries.every((e) => e.sourceTaskId === undefined));
});

test('a client with no Users-section recipients keeps the existing team fallback', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service: payment } = buildPaymentCommissionService({
    recipientsByClient: { [XYZ_CLIENT]: [{ userId: RIYA, percentage: 80 }, { userId: DEV, percentage: 20 }] },
    commissionService,
  });

  const result = await payment.distributePaymentCommission(
    payment.resolveApprovedRechargeCommission({
      _id: 'rr-fallback', clientId: XYZ_CLIENT, status: 'APPROVED', amount: 5000,
    })
  );

  assert.equal(result.distributed, true);
  const amounts = Object.fromEntries(harness.ledgerEntries.map((e) => [e.userId, e.amount]));
  assert.deepEqual(amounts, { [RIYA]: 4000, [DEV]: 1000 });
});

test('the paying client is never a recipient and ineligible users are not payable', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service: payment } = buildPaymentCommissionService({
    userLevelByClient: {
      [ABC_CLIENT]: [
        { userId: ABC_CLIENT, percentage: 40 }, // the payer: dropped
        { userId: RIYA, percentage: 10 },       // eligible
        { userId: KABIR, percentage: 30 },      // suspended / deleted: dropped
      ],
    },
    eligibleUserIds: [RIYA],
    commissionService,
  });

  const result = await payment.distributePaymentCommission(
    payment.resolveApprovedRechargeCommission({
      _id: 'rr-eligibility', clientId: ABC_CLIENT, status: 'APPROVED', amount: 10000,
    })
  );

  assert.equal(result.distributed, true);
  assert.equal(harness.ledgerEntries.length, 1);
  assert.equal(harness.ledgerEntries[0].userId, RIYA);
  assert.equal(harness.ledgerEntries[0].amount, 1000);
  assert.ok(harness.ledgerEntries.every((e) => e.userId !== ABC_CLIENT));
});

test('re-approving the same payment never duplicates commission', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service: payment } = buildPaymentCommissionService({
    userLevelByClient: { [ABC_CLIENT]: [{ userId: RIYA, percentage: 10 }] },
    eligibleUserIds: [RIYA],
    commissionService,
  });

  const source = payment.resolveApprovedUpiOrderCommission({
    _id: 'order-retry', clientId: ABC_CLIENT, orderId: 'ORD-RETRY',
    orderStatus: 'APPROVED', paymentStatus: 'PAID', paymentMethod: 'UPI', totalAmount: 10000,
  });
  const first = await payment.distributePaymentCommission(source);
  const second = await payment.distributePaymentCommission(source);

  assert.equal(first.distributed, true);
  assert.equal(second.distributed, false);
  assert.equal(second.entries.length, 0);
  assert.equal(harness.ledgerEntries.length, 1);
  assert.equal(harness.commissionLogs.length, 1);
});

test('payment commission and plan credit-consumption commission coexist for different recipients', async () => {
  const { service: commissionService, harness } = buildCommissionService();
  const { service: payment } = buildPaymentCommissionService({
    userLevelByClient: { [ABC_CLIENT]: [{ userId: RIYA, percentage: 10 }] },
    eligibleUserIds: [RIYA],
    commissionService,
  });

  // ₹10,000 recharge -> Riya 10% = ₹1,000, based on money received.
  const payResult = await payment.distributePaymentCommission(
    payment.resolveApprovedRechargeCommission({
      _id: 'rr-both', clientId: ABC_CLIENT, status: 'APPROVED', amount: 10000,
    })
  );
  assert.equal(payResult.distributed, true);

  // 2,000 credits consumed on an Editor plan configured with Amit at 5% -> 100.
  const editorTask = {
    _id: 'task-editor-both',
    title: 'Editor Plan',
    commissionEarned: null,
    commissionSource: 'CREDITS',
    assignedUsers: [{ userId: AMIT, percentage: 5 }],
    commissionBaseAmount: 2000,
  };
  const settled = await commissionService.settleTaskCommissionOnCompletion(editorTask);
  assert.equal(settled.settled, true);
  assert.equal(editorTask.commissionEarned, 100);
  assert.equal(editorTask.companyEarning, 1900);

  const byUser = Object.fromEntries(harness.ledgerEntries.map((e) => [e.userId, e.amount]));
  assert.deepEqual(byUser, { [RIYA]: 1000, [AMIT]: 100 });
  assert.equal(harness.ledgerEntries.length, 2);

  // Distinguishable internally: the payment row links the payment, the plan
  // row links the task.
  const riyaRow = harness.ledgerEntries.find((e) => e.userId === RIYA);
  const amitRow = harness.ledgerEntries.find((e) => e.userId === AMIT);
  assert.equal(riyaRow.sourcePaymentId, 'rr-both');
  assert.equal(riyaRow.sourceTaskId, undefined);
  assert.equal(amitRow.sourceTaskId, 'task-editor-both');
  assert.equal(amitRow.sourcePaymentId, undefined);
});

// ---------------------------------------------------------------------------
// Wiring / source guarantees
// ---------------------------------------------------------------------------

test('only the three verified payment events call the payment distributor', () => {
  const admin = read('src/routes/admin.js');
  const calls = admin.match(/distributePaymentCommission\(/g) || [];
  assert.equal(calls.length, 3);

  assert.ok(admin.includes('resolveApprovedRechargeCommission(updatedRequest)'));
  assert.ok(admin.includes('resolveApprovedCreditPlanCommission(updatedRequest)'));
  assert.ok(admin.includes('resolveApprovedUpiOrderCommission(order)'));
  // UPI-order tasks carry PAYMENT; wallet/subscription-credit order tasks carry
  // CREDITS; a zero-credit order keeps the legacy PLAN default. Neither of the
  // first two may settle plan commission.
  assert.ok(admin.includes('const orderCommissionSource = order.paymentMethod === \'UPI\''));
  assert.ok(admin.includes(": (orderCreditsSpent > 0 ? 'CREDITS' : 'PLAN');"));
  assert.ok(admin.includes('commissionSource: orderCommissionSource,'));
  // Both admin completion paths use the shared eligibility gate.
  assert.equal(countOccurrences(admin, 'isPlanCommissionEligible(task)'), 2);
  assert.ok(!admin.includes("task.commissionSource !== 'PAYMENT'"));
  // The generic task PATCH must never re-enable plan commission. The strip now
  // runs through the shared immutable-field list that the Admin route iterates
  // and the Manager AI path imports, so the pin follows it: the route must clear
  // every field in that list, and the list must still name commissionSource.
  assert.ok(admin.includes('for (const field of TASK_IMMUTABLE_FIELDS) delete updates[field];'));
  assert.match(
    read('src/services/crmActions/taskActions.js'),
    /const TASK_IMMUTABLE_FIELDS = Object\.freeze\(\[[^\]]*'commissionSource'/,
    'commissionSource must stay in the shared immutable-field list',
  );
});

test('credits-funded task creation is tagged at every wallet-deducting path', () => {
  const taskService = read('src/services/taskService.js');
  const tag = "(subDeduct + walletDeduct) > 0 ? 'CREDITS' : 'PLAN'";
  // Both credits-deducting creation paths: client purchase + admin assignment.
  assert.equal(countOccurrences(taskService, tag), 2);

  // The two legacy admin routes create tasks without touching any wallet, so
  // they must not be tagged as credits-funded.
  const admin = read('src/routes/admin.js');
  assert.ok(!admin.includes("commissionSource: 'CREDITS'"));

  // The model accepts the new source and the ONE shared gate honours it.
  const taskModel = read('src/models/Task.js');
  assert.ok(taskModel.includes("enum: ['PLAN', 'PAYMENT', 'CREDITS']"));
  const commission = read('src/services/commissionService.js');
  assert.ok(commission.includes('if (!isPlanCommissionEligible(task)) return null;'));
  // Direct-money (PAYMENT) tasks consume no credits; everything else settles.
  assert.ok(commission.includes("return task.commissionSource !== 'PAYMENT';"));
});

test('the Users-section assignment is the only recipient mechanism exposed to admins', () => {
  const admin = read('src/routes/admin.js');
  assert.ok(admin.includes("router.put('/users/:userId/commission-recipients'"));
  // Recipients must be existing eligible CLIENT users: never Admin, never a
  // Designation/Commission Role lookup.
  assert.ok(admin.includes('commissionRecipients'));
  assert.ok(!admin.includes("commissionRecipients.role = 'ADMIN'"));

  const payment = read('src/services/paymentCommissionService.js');
  // Users-section rows are authoritative; the Employee-based team only remains
  // as a fallback for clients that were never configured there.
  const precedence = payment.indexOf('resolveUserLevelRecipients(clientId)');
  const fallback = payment.indexOf('getClientTeamAssignedUsers(clientId)');
  assert.ok(precedence > -1 && fallback > precedence);

  const profile = read('frontend/admin-panel/src/pages/Profile.jsx');
  assert.ok(profile.includes('Payment Commission Recipients'));
  assert.ok(profile.includes('/commission-recipients'));
  // Designation / Commission Role is no longer part of commission assignment.
  assert.ok(!profile.includes('Designation (Commission Role)'));
  // The legacy Client Settings card and the Employee assignment UI must not be
  // rendered on this screen any more.
  assert.ok(!profile.includes('>Account Settings<'));
  assert.ok(!profile.includes('/admin/employees'));
  assert.ok(!profile.includes('designation-options'));
  // Plan-level commission stays in Plan settings, never in User Edit.
  assert.ok(!profile.includes('Plan Commission Recipients'));
  // Upload-folder functionality is still required by the client app, so it is
  // kept (as its own slim section) and still saved on the same endpoint.
  assert.ok(profile.includes('Default Upload Folder'));
  assert.ok(profile.includes('handleSaveClientSettings'));
  assert.ok(profile.includes('defaultUploadFolder: clientSettings.defaultUploadFolder.trim()'));

  const planDetail = read('frontend/admin-panel/src/pages/PlanDetail.jsx');
  assert.ok(planDetail.includes('api.patch(`/admin/tasks/${planId}`'));
  assert.ok(planDetail.includes('Plan Commission Recipients'));
});

test('client earnings endpoints expose the payment source label', () => {
  const client = read('src/routes/client.js');
  assert.ok(client.includes("sourcePaymentType: l.sourcePaymentType || null"));
  assert.ok(client.includes("sourceLabel: e.sourceLabel || null"));
  assert.ok(client.includes("{ sourceClientId: new mongoose.Types.ObjectId(requestedClientId) }"));
});

test('the earnings UI shows the payment source label in the existing location', () => {
  const ledger = read('frontend/client-app/src/pages/EarningsLedger.jsx');
  assert.ok(ledger.includes('const displayLabel = entry.sourceLabel'));
  const earnings = read('frontend/client-app/src/pages/Earnings.jsx');
  assert.ok(earnings.includes('/client/my-commissions'));
});

test('modified backend files are syntactically valid', () => {
  for (const file of [
    'src/config/paymentCommission.js',
    'src/models/CommissionLog.js',
    'src/models/EarningsLedger.js',
    'src/models/Task.js',
    'src/services/commissionService.js',
    'src/services/taskService.js',
    'src/services/paymentCommissionService.js',
    'src/routes/admin.js',
    'src/routes/client.js',
  ]) {
    new vm.Script(read(file), { filename: file });
  }
});
