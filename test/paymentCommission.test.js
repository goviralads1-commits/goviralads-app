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

function buildPaymentCommissionService({ recipientsByClient = {}, commissionService, taskService } = {}) {
  const calls = [];
  const service = evaluate('src/services/paymentCommissionService.js', {
    '../config/paymentCommission': { PAYMENT_COMMISSION_SOURCE, PAYMENT_COMMISSION_LABELS },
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
// actually pays for a plan is observable through the created task.
function buildTaskPurchaseHarness({ wallet, template }) {
  const createdTasks = [];
  const transactions = [];
  const walletState = { ...wallet };
  let taskSeq = 0;

  const Task = {
    async create(data) {
      const row = { _id: `task-${++taskSeq}`, ...data };
      createdTasks.push(row);
      return row;
    },
  };
  const Wallet = {
    findOne(query) {
      return { async exec() { return query.clientId === walletState.clientId ? walletState : null; } };
    },
    findByIdAndUpdate(_id, update) {
      for (const [field, delta] of Object.entries(update.$inc || {})) {
        walletState[field] = (walletState[field] || 0) + delta;
      }
      return Promise.resolve(walletState);
    },
    findById() { return Promise.resolve(walletState); },
  };
  const WalletTransaction = {
    async create(data) { transactions.push(data); return data; },
  };
  const User = {
    findById() { return { async exec() { return { _id: walletState.clientId, role: 'CLIENT' }; } }; },
  };
  const TaskTemplate = {
    findById() { return { async exec() { return template; } }; },
  };

  const service = evaluate('src/services/taskService.js', {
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

test('plan-level settlement and projection are suppressed for PAYMENT and CREDITS sourced tasks', async () => {
  const { service, harness } = buildCommissionService();

  for (const commissionSource of ['PAYMENT', 'CREDITS']) {
    const task = {
      _id: `task-suppressed-${commissionSource}`,
      title: `${commissionSource} Plan Task`,
      commissionEarned: null,
      commissionSource,
      assignedUsers: [
        { userId: RIYA, percentage: 80 },
        { userId: DEV, percentage: 20 },
      ],
      commissionBaseAmount: 10000,
    };

    assert.equal(service.isPlanCommissionEligible(task), false);
    assert.equal(service.projectUserCommission(task, RIYA), null);
    const result = await service.settleTaskCommissionOnCompletion(task);
    assert.equal(result.settled, false);
    assert.equal(task.commissionEarned, null);
    assert.equal(task.companyEarning, undefined);
  }

  assert.equal(harness.ledgerEntries.length, 0);
  assert.equal(harness.commissionLogs.length, 0);
});

// ---------------------------------------------------------------------------
// Newly created credits-funded plan purchases earn no plan commission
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

  for (const pool of pools) {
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

    // Completing the purchased plan settles nothing: those credits were
    // already commissioned when the client recharged them.
    task.commissionEarned = null;
    task.assignedUsers = [
      { userId: RIYA, percentage: 80 },
      { userId: DEV, percentage: 20 },
    ];
    task.commissionBaseAmount = 10000;
    assert.equal(commissionService.projectUserCommission(task, RIYA), null, pool.label);
    const settled = await commissionService.settleTaskCommissionOnCompletion(task);
    assert.equal(settled.settled, false, pool.label);
    assert.equal(task.commissionEarned, null, pool.label);
  }

  assert.equal(harness.ledgerEntries.length, 0);
  assert.equal(harness.commissionLogs.length, 0);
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

test('a direct UPI plan purchase earns PAYMENT commission only, never plan commission', async () => {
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

  // The task created by that same approval is PAYMENT-sourced and therefore
  // must not settle a second, plan-level commission.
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

  // Exactly the two payment rows exist; no task-linked PLAN rows at all.
  assert.equal(harness.ledgerEntries.length, 2);
  assert.equal(harness.commissionLogs.length, 2);
  assert.ok(harness.ledgerEntries.every((e) => e.sourcePaymentId === 'order-upi-1'));
  assert.ok(harness.ledgerEntries.every((e) => e.sourceTaskId === undefined));
});

test('a credits recharge earns PAYMENT commission only, and spending those credits earns none', async () => {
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
  assert.equal(settled.settled, false);
  assert.equal(spentTask.commissionEarned, null);

  assert.equal(harness.ledgerEntries.length, 2);
  assert.equal(harness.commissionLogs.length, 2);
  assert.ok(harness.ledgerEntries.every((e) => e.sourcePaymentId === 'rr-1'));
  assert.match(harness.ledgerEntries[0].note, /10000 credits granted/);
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
  // The generic task PATCH must never re-enable plan commission.
  assert.ok(admin.includes('delete updates.commissionSource;'));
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
  assert.ok(commission.includes("return !task.commissionSource || task.commissionSource === 'PLAN';"));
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
