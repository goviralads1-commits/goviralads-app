'use strict';

// =============================================================================
// Manager AI - task and plan action tests (offline).
//
// Same contract as managerAiActions.test.js, applied to the eight task/plan
// tools this milestone adds. What runs for real here: the extracted CRM
// operations (crmActions/taskActions.js, crmActions/planActions.js), every zod
// schema, the proposal executor and its guards, the durable lifecycle store with
// its dedupe and one-token semantics, the real hybrid credit split
// (taskService.computeCreditSplit) and the real plan content gate
// (contentPublicationService.validateContent).
//
// What is substituted: the mongoose model layer, plus the two edges that need a
// live collection - taskService.assignTaskToClient (a multi-document transaction)
// and contentPublicationService.stageContent (new Model().validateSync). Both are
// exercised against a real MongoDB in the isolated suite, so this file proves the
// wiring and the safety contract, and never claims to prove the driver calls.
// =============================================================================

const test = require('node:test');
const assert = require('node:assert/strict');

const { createActionRegistry } = require('../src/services/crmTools/actionRegistry');
const { createManagerActionService } = require('../src/services/ai/managerActions');
const { applyFocusToActionArgs } = require('../src/services/ai/managerContextResolver');
const taskService = require('../src/services/taskService');
const taskActions = require('../src/services/crmActions/taskActions');

const ADMIN_ID = 'a'.repeat(24);
const CLIENT_ID = 'c'.repeat(24);
const OTHER_CLIENT_ID = 'd'.repeat(24);
const TASK_ID = '111111111111111111111111';
const DONE_TASK_ID = '222222222222222222222222';
const PURCHASED_TASK_ID = '999999999999999999999999';
const NEW_TASK_ID = '888888888888888888888888';
const PLAN_ID = '333333333333333333333333';
const LIVE_PLAN_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const EMP_A = '444444444444444444444444';
const EMP_B = '555555555555555555555555';
const GHOST_USER = 'eeeeeeeeeeeeeeeeeeeeeeee';
const CAT_ID = '666666666666666666666666';
const MISSING_CAT_ID = 'ffffffffffffffffffffffff';
const WALLET_ID = '777777777777777777777777';
const MAIN_ADMIN_IDENTIFIER = 'admin@goviralads.com';

const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && !Array.isArray(expected)) {
      if ('$in' in expected) return (expected.$in || []).map(String).includes(String(actual));
      if ('$ne' in expected) return String(actual) !== String(expected.$ne);
      if ('$gte' in expected) return Number(actual) >= Number(expected.$gte);
      if ('$gt' in expected) return new Date(actual) > new Date(expected.$gt);
      return false;
    }
    if (actual === undefined || actual === null) return expected === null || expected === undefined;
    if (actual instanceof Date) return new Date(actual).getTime() === new Date(expected).getTime();
    return String(actual) === String(expected);
  });
}

function makeQuery(resolver) {
  const state = {};
  const query = {
    select(value) { state.select = value; return query; },
    maxTimeMS(value) { state.maxTimeMS = value; return query; },
    lean() { return query; },
    sort() { return query; },
    limit() { return query; },
    exec: async () => resolver(state),
    then(resolve, reject) { return Promise.resolve(resolver(state)).then(resolve, reject); },
  };
  return query;
}

// Shared logical clock, so a saved document really does move updatedAt and the
// optimistic concurrency guards behave the way MongoDB's would.
function makeClock() {
  let value = Date.parse('2026-12-19T10:00:00.000Z');
  return {
    now: () => new Date(value),
    tick: () => new Date((value += 1000)),
  };
}

function asLive(row, clock) {
  Object.defineProperty(row, 'toObject', { value: () => clone(row), enumerable: false, configurable: true });
  Object.defineProperty(row, 'save', {
    value: async () => { row.updatedAt = clock.tick(); return row; },
    enumerable: false,
    configurable: true,
  });
  return row;
}

function makeUserModel(rows, clock) {
  return {
    rows,
    findById(id) {
      return makeQuery(() => {
        const found = rows.find(row => String(row._id) === String(id));
        return found ? asLive(clone(found), clock) : null;
      });
    },
    findOne(filter) {
      return makeQuery(() => {
        const found = rows.find(row => matches(row, filter));
        return found ? clone(found) : null;
      });
    },
    find(filter) {
      return makeQuery(() => rows.filter(row => matches(row, filter)).map(clone));
    },
  };
}

function makeWalletModel(rows) {
  return {
    rows,
    findOne(filter) {
      return makeQuery(() => {
        const found = rows.find(row => matches(row, filter));
        return found ? clone(found) : null;
      });
    },
  };
}

function makeCategoryModel(rows) {
  return {
    rows,
    findById(id) {
      return makeQuery(() => clone(rows.find(row => String(row._id) === String(id)) || null));
    },
  };
}

let syntheticCounter = 0;
function nextSyntheticId() {
  syntheticCounter += 1;
  return `b${String(syntheticCounter).padStart(23, '0')}`;
}

function makeTaskModel(rows, clock) {
  const created = [];
  return {
    rows,
    created,
    findById(id) {
      return makeQuery(() => {
        const found = rows.find(row => String(row._id) === String(id));
        return found ? asLive(found, clock) : null;
      });
    },
    findOne(filter) {
      return makeQuery(() => {
        const found = rows.find(row => matches(row, filter));
        return found ? asLive(found, clock) : null;
      });
    },
    countDocuments(filter) {
      return makeQuery(() => rows.filter(row => matches(row, filter)).length);
    },
    async create(docs) {
      const list = Array.isArray(docs) ? docs : [docs];
      return list.map(doc => {
        const row = { _id: nextSyntheticId(), ...clone(doc), updatedAt: clock.tick() };
        rows.push(row);
        created.push(row);
        return asLive(row, clock);
      });
    },
    findOneAndUpdate(filter, update) {
      return makeQuery(() => {
        const row = rows.find(candidate => matches(candidate, filter));
        if (!row) return null;
        Object.assign(row, update.$set || {});
        row.updatedAt = clock.tick();
        return asLive(row, clock);
      });
    },
  };
}

function makeInquiryModel(rows, clock) {
  return {
    rows,
    countDocuments(filter) {
      return makeQuery(() => rows.filter(row => matches(row, filter)).length);
    },
    // Only used by the plan creation path to prove nothing is written there.
    async create(doc) {
      const row = { _id: 'i'.repeat(24), updatedAt: clock.tick(), ...clone(doc) };
      rows.push(row);
      return row;
    },
  };
}

// Mirrors the shape of the shipped AiManagerAction collection, including the
// partial unique dedupe index, so a duplicate proposal genuinely loses the race.
function makeActionModel() {
  const rows = [];
  let counter = 0;
  let clock = Date.parse('2026-12-19T10:00:00.000Z');
  const tick = () => new Date((clock += 1000));

  return {
    rows,
    async create(doc) {
      if (doc.activeDedupeKey && rows.some(row => row.activeDedupeKey === doc.activeDedupeKey)) {
        throw Object.assign(new Error('duplicate key'), { code: 11000 });
      }
      const row = { _id: `aa${String(++counter).padStart(22, '0')}`, statusHistory: [], changes: [], impact: {}, ...clone(doc) };
      rows.push(row);
      return clone(row);
    },
    find(filter) {
      return makeQuery(() => rows.filter(row => matches(row, filter)).map(clone));
    },
    findOne(filter) {
      return makeQuery(() => {
        const found = rows.find(row => matches(row, filter));
        return found ? clone(found) : null;
      });
    },
    findOneAndUpdate(filter, update) {
      return makeQuery(() => {
        const row = rows.find(candidate => matches(candidate, filter));
        if (!row) return null;
        if (update.$set) Object.assign(row, update.$set);
        if (update.$push) {
          for (const [key, entry] of Object.entries(update.$push)) {
            row[key] = Array.isArray(row[key]) ? [...row[key], clone(entry)] : [clone(entry)];
          }
        }
        row.updatedAt = tick();
        return clone(row);
      });
    },
  };
}

function makeStore() {
  const audits = [];
  const buckets = new Map();
  return {
    audits,
    async limit(subject, maximum, windowSeconds = 60) {
      const bucket = Math.floor(Date.now() / (windowSeconds * 1000));
      const count = (buckets.get(`${subject}:${bucket}`) || 0) + 1;
      buckets.set(`${subject}:${bucket}`, count);
      if (count > maximum) throw Object.assign(new Error('CRM connector rate limit exceeded'), { status: 429 });
    },
    async audit(event) {
      audits.push(event);
      if (this.rejectAudit) throw new Error('audit unavailable');
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function operationalTask() {
  return {
    _id: TASK_ID,
    clientId: CLIENT_ID,
    assignedBy: ADMIN_ID,
    title: 'Instagram reel shoot',
    description: 'Shoot and edit one reel for the winter menu',
    publicNotes: '',
    internalNotes: 'Client prefers evening shoots',
    specialInstructions: '',
    priority: 'Medium',
    status: 'ACTIVE',
    startDate: new Date('2026-12-01T00:00:00.000Z'),
    endDate: new Date('2026-12-31T00:00:00.000Z'),
    progressMode: 'MANUAL',
    progressTarget: 100,
    progressAchieved: 30,
    progress: 30,
    showProgressDetails: true,
    assignedTo: EMP_A,
    assignedUsers: [
      { userId: EMP_A, percentage: 60, role: 'EDITOR' },
      { userId: EMP_B, percentage: 40, role: 'CAMERA' },
    ],
    milestones: [
      { name: 'Script approved', percentage: 25, color: '#6366f1', reached: true, reachedAt: new Date('2026-12-05T00:00:00.000Z') },
      { name: 'Shoot done', percentage: 60, color: '#6366f1', reached: false, reachedAt: null },
    ],
    creditCost: 300,
    creditsUsed: 300,
    creditsRefunded: false,
    isListedInPlans: false,
    isDeleted: false,
  };
}

function completedTask() {
  return { ...operationalTask(), _id: DONE_TASK_ID, title: 'Diwali campaign', status: 'COMPLETED', progress: 100, progressAchieved: 100 };
}

function purchasedTask() {
  // The publishable listing owns the dependencies, so the go-live card is the one
  // that has to report them.
  return { ...operationalTask(), _id: PURCHASED_TASK_ID, planId: LIVE_PLAN_ID, status: 'PENDING', isListedInPlans: false };
}

function draftPlan() {
  return {
    _id: PLAN_ID,
    clientId: null,
    assignedBy: ADMIN_ID,
    title: 'Restaurant Launch Pack',
    description: 'Complete launch campaign for one outlet',
    status: 'LISTED',
    isListedInPlans: true,
    isDeleted: false,
    isActivePlan: false,
    visibility: 'PUBLIC',
    categoryId: null,
    category: '',
    creditCost: 1500,
    offerPrice: 1500,
    upiPrice: null,
    progressTarget: 100,
    progress: 0,
    quantity: 20,
    deliveryDuration: 7,
    allowAssignedMilestoneEdit: false,
    planIncluded: [],
    planExcluded: [],
    contentDraft: null,
  };
}

// A listing that already passes the publication completeness gate, so activation
// is allowed and the blocked case stays isolated to the plan above.
function publishablePlan() {
  return {
    ...draftPlan(),
    _id: LIVE_PLAN_ID,
    title: 'Gym Growth Pack',
    description: 'Thirty days of reels and ads for one gym',
    allInclusive: true,
    serviceConditions: 'Client supplies raw footage within 48 hours.',
  };
}

function makeStack(overrides = {}) {
  const clock = makeClock();
  const users = overrides.users || [
    { _id: ADMIN_ID, role: 'ADMIN', identifier: MAIN_ADMIN_IDENTIFIER, customRole: null, status: 'ACTIVE', isDeleted: false },
    { _id: CLIENT_ID, role: 'CLIENT', identifier: 'acme@example.com', status: 'ACTIVE', isDeleted: false, profile: { name: 'Acme Studio' } },
    { _id: OTHER_CLIENT_ID, role: 'CLIENT', identifier: 'other@example.com', status: 'ACTIVE', isDeleted: false, profile: { name: 'Other Studio' } },
    { _id: EMP_A, role: 'EDITOR', identifier: 'asha@example.com', status: 'ACTIVE', isDeleted: false, profile: { name: 'Asha' } },
    { _id: EMP_B, role: 'CAMERA', identifier: 'bilal@example.com', status: 'ACTIVE', isDeleted: false, profile: { name: 'Bilal' } },
  ];
  const wallets = overrides.wallets || [{
    _id: WALLET_ID,
    clientId: CLIENT_ID,
    walletCredits: 300,
    subscriptionCredits: 100,
    subscriptionExpiresAt: new Date('2026-12-31T00:00:00.000Z'),
  }];
  const tasks = overrides.tasks || [operationalTask(), completedTask(), purchasedTask(), draftPlan(), publishablePlan()];
  const categories = overrides.categories || [{ _id: CAT_ID, name: 'Electronics' }];
  const inquiries = overrides.inquiries || [
    { _id: 'i1', planId: LIVE_PLAN_ID, status: 'OPEN' },
    { _id: 'i2', planId: LIVE_PLAN_ID, status: 'CLOSED' },
    { _id: 'i3', planId: LIVE_PLAN_ID, status: 'IN_PROGRESS' },
  ];

  const assignCalls = [];
  const progressSaves = [];
  const stageCalls = [];
  const actionModel = makeActionModel();
  const store = makeStore();
  const notifications = [];
  const taskModel = makeTaskModel(tasks, clock);
  const userModel = makeUserModel(users, clock);
  const walletModel = makeWalletModel(wallets);
  const autoProgress = overrides.autoProgress ?? 45;

  const progressService = {
    calculateProgress(task) {
      if (String(task.progressMode || 'AUTO').toUpperCase() === 'MANUAL') {
        const target = Number(task.progressTarget) || 0;
        if (!target) return 0;
        return ((Number(task.progressAchieved) || 0) / target) * 100;
      }
      return autoProgress;
    },
    async updateTaskProgress(task) {
      const value = Math.round(progressService.calculateProgress(task) * 10) / 10;
      task.progress = value;
      task.milestones = (Array.isArray(task.milestones) ? task.milestones : []).map(milestone => ({
        ...milestone,
        reached: value >= Number(milestone.percentage),
        reachedAt: value >= Number(milestone.percentage) ? clock.now() : null,
      }));
      task.updatedAt = clock.tick();
      progressSaves.push(String(task._id));
      return task;
    },
  };

  // Stands in for the transactional service: the deduction, the task row and the
  // ledger entry either all happen or none do.
  async function assignTaskToClient(adminId, clientId, taskDetails) {
    assignCalls.push({ adminId, clientId, taskDetails: clone(taskDetails) });
    const wallet = wallets.find(row => String(row.clientId) === String(clientId));
    if (!wallet) throw new Error('Client wallet not found');
    const split = taskService.computeCreditSplit(wallet, taskDetails, clock.now());
    if (split.totalAvailable < split.charge) throw new Error('Insufficient balance');
    wallet.subscriptionCredits = split.availableSubCredits - split.subDeduct;
    wallet.walletCredits = split.availableWalletCredits - split.walletDeduct;
    const row = {
      _id: NEW_TASK_ID,
      clientId,
      assignedBy: adminId,
      status: 'PENDING',
      progress: 0,
      isListedInPlans: false,
      isDeleted: false,
      creditsUsed: split.charge,
      subscriptionCreditsUsed: split.subDeduct,
      walletCreditsUsed: split.walletDeduct,
      milestones: [],
      ...clone(taskDetails),
      updatedAt: clock.tick(),
    };
    tasks.push(row);
    taskModel.created.push(row);
    return { task: asLive(row, clock) };
  }

  async function stageContent(Model, filter, kind, values, actor) {
    stageCalls.push({ kind, values: clone(values), actor });
    const row = tasks.find(candidate => String(candidate._id) === String(filter._id));
    if (!row) throw Object.assign(new Error('Content not found'), { status: 404 });
    row.contentDraft = {
      revision: `rev-${stageCalls.length}`,
      values: { ...(row.contentDraft?.values || {}), ...values },
      savedBy: actor,
      savedAt: clock.now(),
    };
    row.updatedAt = clock.tick();
    return asLive(row, clock);
  }

  const registry = createActionRegistry({
    User: userModel,
    wallet: walletModel,
    Task: taskModel,
    Category: makeCategoryModel(categories),
    PlanInquiry: makeInquiryModel(inquiries, clock),
    createNotification: async payload => { notifications.push(payload); return payload; },
    progressService,
    assignTaskToClient,
    stageContent,
    queryTimeout: 3000,
  });

  const service = createManagerActionService({
    User: userModel,
    Wallet: walletModel,
    AiManagerAction: actionModel,
    store,
    registry,
    createNotification: async payload => { notifications.push(payload); return payload; },
    now: () => clock.now(),
  });

  return {
    service,
    registry,
    clock,
    users,
    wallets,
    tasks,
    taskModel,
    categories,
    inquiries,
    actionModel,
    store,
    notifications,
    assignCalls,
    progressSaves,
    stageCalls,
    findTask: id => tasks.find(row => String(row._id) === String(id)),
  };
}

const proposalContext = (extra = {}) => ({ userId: ADMIN_ID, scope: 'crm.action', transport: 'manager_ai', ...extra });

async function propose(stack, name, args, extra = {}) {
  const execute = stack.service.getProposalExecutor(ADMIN_ID);
  const result = await execute(name, args, proposalContext({ requestId: 'req-propose', ...extra }));
  return { actionId: result.output.actionId, token: result.confirmToken, output: result.output };
}

function change(output, field) {
  return output.changes.find(entry => entry.field === field);
}

const VALID_CREATE_TASK = {
  clientId: CLIENT_ID,
  title: 'YouTube Shorts batch',
  creditCost: 250,
  startDate: '2026-12-20',
};

// ---------------------------------------------------------------------------
// Registration surface
// ---------------------------------------------------------------------------

test('every task and plan action is a preview-only proposal with a bounded schema', () => {
  const stack = makeStack();
  const names = stack.registry.names;
  for (const name of [
    'propose_create_task',
    'propose_update_task_details',
    'propose_assign_task',
    'propose_update_task_status',
    'propose_update_task_progress',
    'propose_create_plan',
    'propose_update_plan',
    'propose_edit_plan_details',
  ]) {
    assert.ok(names.includes(name), `${name} must be registered`);
    const definition = stack.registry.get(name);
    assert.ok(['LOW', 'HIGH'].includes(definition.riskLevel));
    assert.deepEqual(definition.requiredSecrets, [], `${name} must never accept an operator secret`);
    assert.equal(typeof definition.preview, 'function');
    assert.equal(typeof definition.execute, 'function');
    // Money-moving creations are HIGH; nothing that can only be undone by a human
    // is silently graded LOW.
    if (name === 'propose_create_task' || name === 'propose_create_plan' || name === 'propose_update_plan') {
      assert.equal(definition.riskLevel, 'HIGH', `${name} must stay HIGH risk`);
    }
  }

  // A plan creation can never be a hidden way to spend client credits, and a task
  // creation can never be a hidden way to publish a marketplace listing.
  assert.equal(stack.registry.get('propose_create_plan').schema.safeParse({
    title: 'A new listing', description: 'Long enough description here', offerPrice: 100, progressTarget: 100, isActivePlan: true,
  }).success, false);
  assert.equal(stack.registry.get('propose_create_task').schema.safeParse({
    ...VALID_CREATE_TASK, isActivePlan: true,
  }).success, false);
});

// ---------------------------------------------------------------------------
// Task creation (§1)
// ---------------------------------------------------------------------------

test('a task proposal reports the real hybrid split and writes nothing until confirmed', async () => {
  const stack = makeStack();
  const { output } = await propose(stack, 'propose_create_task', { ...VALID_CREATE_TASK, assignedUsers: [{ userId: EMP_A, percentage: 60 }] });

  assert.equal(output.executed, false);
  assert.equal(output.requiresConfirmation, true);
  assert.match(output.summary, /Create task "YouTube Shorts batch" for Acme Studio for 250 credits/);
  // 100 subscription credits are consumed first, the remaining 150 come from the wallet.
  assert.equal(change(output, 'Subscription credits').from, '100');
  assert.equal(change(output, 'Subscription credits').to, '0');
  assert.equal(change(output, 'Wallet credits').from, '300');
  assert.equal(change(output, 'Wallet credits').to, '150');
  assert.equal(change(output, 'Total available after').to, '150 credits');
  assert.equal(output.impact.charge, 250);
  assert.equal(output.impact.fromSubscriptionCredits, 100);
  assert.equal(output.impact.fromWalletCredits, 150);
  assert.match(change(output, 'Assigned team').to, /Asha 60%/);

  // Nothing happened in the CRM.
  assert.equal(stack.assignCalls.length, 0);
  assert.equal(stack.wallets[0].walletCredits, 300);
  assert.equal(stack.wallets[0].subscriptionCredits, 100);
  assert.equal(stack.taskModel.created.length, 0);
});

test('a task proposal cannot offer a task the Admin assignment form would reject', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  // The Admin route requires a start date; the schema now does too, so the card is
  // never offered for a creation the CRM would refuse.
  const { startDate, ...noStart } = VALID_CREATE_TASK;
  await assert.rejects(
    () => execute('propose_create_task', noStart, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );

  await assert.rejects(
    () => execute('propose_create_task', { ...VALID_CREATE_TASK, creditCost: undefined }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  await assert.rejects(
    () => execute('propose_create_task', { ...VALID_CREATE_TASK, clientId: CLIENT_ID.repeat(2) }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  // Shares beyond 100% are the Admin form's own rejection.
  await assert.rejects(
    () => execute('propose_create_task', {
      ...VALID_CREATE_TASK,
      assignedUsers: [{ userId: EMP_A, percentage: 70 }, { userId: EMP_B, percentage: 60 }],
    }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS' && /total percentage cannot exceed 100/.test(error.message)
  );
  assert.equal(stack.actionModel.rows.length, 0);
  assert.equal(stack.wallets[0].walletCredits, 300);
});

test('a task proposal refuses a client who cannot pay and names the shortfall', async () => {
  const stack = makeStack();
  await assert.rejects(
    () => propose(stack, 'propose_create_task', { ...VALID_CREATE_TASK, creditCost: 5000 }),
    error => error.code === 'INSUFFICIENT_CREDITS' && /has 400 credits available but the task costs 5000 credits/.test(error.message)
  );
  assert.equal(stack.assignCalls.length, 0);
});

test('confirming a task proposal spends credits exactly once through the CRM service', async () => {
  const stack = makeStack();
  const { actionId, token } = await propose(stack, 'propose_create_task', VALID_CREATE_TASK);

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.executed, true);
  assert.equal(confirmed.action.resultSource, 'crm.assignTaskToClient');
  assert.equal(confirmed.action.result.taskId, NEW_TASK_ID);
  assert.equal(confirmed.action.result.subscriptionCreditsUsed, 100);
  assert.equal(confirmed.action.result.walletCreditsUsed, 150);
  assert.equal(stack.wallets[0].subscriptionCredits, 0);
  assert.equal(stack.wallets[0].walletCredits, 150);
  assert.equal(stack.assignCalls.length, 1);
  assert.equal(stack.assignCalls[0].adminId, ADMIN_ID, 'the actor is the verified Main Admin, never an argument');
  assert.equal(stack.assignCalls[0].taskDetails.startDate, '2026-12-20');

  // A replay is refused, so the wallet can never be charged twice.
  const replay = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token }).catch(error => error);
  assert.equal(replay.code, 'ACTION_ALREADY_FINALIZED');
  assert.equal(stack.wallets[0].walletCredits, 150);
  assert.equal(stack.assignCalls.length, 1);
});

test('a task creation the CRM rejects is recorded as a failure, not a success', async () => {
  // The wallet is drained between the preview and the confirm, so the real
  // service throws 'Insufficient balance' inside the confirmation.
  const stack = makeStack();
  const { actionId, token } = await propose(stack, 'propose_create_task', VALID_CREATE_TASK);
  stack.wallets[0].subscriptionCredits = 0;
  stack.wallets[0].walletCredits = 10;

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.executed, false, 'a rejected CRM write must never report success');
  assert.equal(confirmed.error.code, 'INSUFFICIENT_CREDITS');
  assert.match(confirmed.error.message, /Insufficient credits/);
  assert.equal(stack.actionModel.rows[0].status, 'FAILED');
  assert.equal(stack.taskModel.created.length, 0);
  // The credits the fake service refused to take are still there.
  assert.equal(stack.wallets[0].walletCredits, 10);
});

// ---------------------------------------------------------------------------
// Task detail edit (§1)
// ---------------------------------------------------------------------------

test('a task detail proposal pairs current and proposed values and refuses guarded fields', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const { output } = await propose(stack, 'propose_update_task_details', {
    taskId: TASK_ID, title: 'Instagram reel shoot v2', internalNotes: 'Client prefers morning shoots', priority: 'High',
  });
  assert.equal(change(output, 'Title').from, 'Instagram reel shoot');
  assert.equal(change(output, 'Title').to, 'Instagram reel shoot v2');
  assert.equal(change(output, 'Priority').from, 'Medium');
  assert.equal(change(output, 'Priority').to, 'High');
  assert.equal(output.riskLevel, 'LOW');
  assert.equal(stack.findTask(TASK_ID).title, 'Instagram reel shoot', 'a preview writes nothing');

  // Status, progress, credits and assignment each have their own guarded action.
  for (const rejected of [{ status: 'COMPLETED' }, { progress: 90 }, { creditCost: 1 }, { assignedUsers: [] }, { clientId: OTHER_CLIENT_ID }]) {
    await assert.rejects(
      () => execute('propose_update_task_details', { taskId: TASK_ID, ...rejected }, proposalContext()),
      error => error.code === 'INVALID_ARGUMENTS',
      `${Object.keys(rejected)[0]} must not be reachable through a generic task edit`
    );
  }
  await assert.rejects(
    () => execute('propose_update_task_details', { taskId: TASK_ID }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  await assert.rejects(
    () => execute('propose_update_task_details', { taskId: TASK_ID, priority: 'Medium' }, proposalContext()),
    error => error.code === 'NO_CHANGES'
  );
});

test('a completed task is an immutable record for Manager AI', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);
  // Each action is offered its own legal argument set, so the only thing that can
  // refuse the card is the completed-task lock itself.
  const cases = [
    ['propose_update_task_details', { title: 'Rewrite history' }],
    ['propose_assign_task', { assignedTo: EMP_B }],
    ['propose_update_task_status', { status: 'ACTIVE' }],
    ['propose_update_task_progress', { progressAchieved: 50 }],
  ];
  for (const [name, extra] of cases) {
    await assert.rejects(
      () => execute(name, { taskId: DONE_TASK_ID, ...extra }, proposalContext()),
      error => error.code === 'CONFLICT' && /immutable financial record/.test(error.message),
      `${name} must refuse a completed task`
    );
  }
  assert.equal(stack.actionModel.rows.length, 0);
  assert.equal(stack.findTask(DONE_TASK_ID).progressAchieved, 100, 'the settled record stays untouched');
});

test('confirming a task detail edit writes through the extracted CRM operation', async () => {
  const stack = makeStack();
  const { actionId, token } = await propose(stack, 'propose_update_task_details', { taskId: TASK_ID, description: 'Shoot two reels instead' });

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.action.resultSource, 'crm.applyTaskFields');
  assert.equal(confirmed.action.result.taskId, TASK_ID);
  assert.equal(confirmed.action.result.title, 'Instagram reel shoot');
  // The applied list is read back from the stored document, not from the request.
  assert.deepEqual(confirmed.action.result.applied, [{ field: 'Description', from: 'Shoot and edit one reel for the winter menu', to: 'Shoot two reels instead' }]);
  assert.equal(stack.findTask(TASK_ID).description, 'Shoot two reels instead');
  assert.equal(stack.actionModel.rows[0].status, 'SUCCEEDED');
});

// ---------------------------------------------------------------------------
// Assignment and reassignment (§1)
// ---------------------------------------------------------------------------

test('reassigning a task resolves people, refuses dangling members and clears only with an owner', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const { output } = await propose(stack, 'propose_assign_task', {
    taskId: TASK_ID,
    assignedUsers: [{ userId: EMP_B, percentage: 100 }],
    assignedTo: EMP_B,
  });
  assert.equal(change(output, 'Assigned team').from, 'Asha 60%, Bilal 40%');
  assert.equal(change(output, 'Assigned team').to, 'Bilal 100%');
  assert.equal(output.impact.totalPercentage, 100);

  await assert.rejects(
    () => execute('propose_assign_task', { taskId: TASK_ID, assignedUsers: [{ userId: GHOST_USER, percentage: 50 }] }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS' && /not live CRM user accounts/.test(error.message)
  );
  await assert.rejects(
    () => execute('propose_assign_task', {
      taskId: TASK_ID, assignedUsers: [{ userId: EMP_A, percentage: 50 }, { userId: EMP_A, percentage: 20 }],
    }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS' && /Duplicate userId/.test(error.message)
  );
  await assert.rejects(
    () => execute('propose_assign_task', { taskId: TASK_ID, assignedUsers: [] }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  // Re-proposing the stored team is a no-op, not a confirmation card.
  await assert.rejects(
    () => execute('propose_assign_task', {
      taskId: TASK_ID,
      assignedUsers: [{ userId: EMP_A, percentage: 60 }, { userId: EMP_B, percentage: 40 }],
    }, proposalContext()),
    error => error.code === 'NO_CHANGES'
  );
  assert.equal(stack.findTask(TASK_ID).assignedUsers.length, 2);
});

test('confirming a reassignment writes the team and an explicit null clears the owner', async () => {
  const stack = makeStack();
  const first = await propose(stack, 'propose_assign_task', { taskId: TASK_ID, assignedUsers: [{ userId: EMP_B, percentage: 100 }] });
  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: first.actionId, token: first.token });
  assert.equal(confirmed.action.resultSource, 'crm.applyTaskAssignment');
  assert.deepEqual(confirmed.action.result.assignedUsers, [{ userId: EMP_B, percentage: 100, name: 'Bilal' }]);
  // assignedTo was untouched because it was never proposed.
  assert.equal(String(stack.findTask(TASK_ID).assignedTo), EMP_A);

  const second = await propose(stack, 'propose_assign_task', { taskId: TASK_ID, assignedTo: null });
  assert.equal(change(second.output, 'Task owner').to, '(nobody)');
  await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: second.actionId, token: second.token });
  assert.equal(stack.findTask(TASK_ID).assignedTo, null);
});

// ---------------------------------------------------------------------------
// Status and progress (§1)
// ---------------------------------------------------------------------------

test('task status proposals cover PENDING and ACTIVE and refuse the money-moving ones', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const { output } = await propose(stack, 'propose_update_task_status', { taskId: TASK_ID, status: 'PENDING' });
  assert.equal(change(output, 'Status').from, 'ACTIVE');
  assert.equal(change(output, 'Status').to, 'PENDING');
  // Impact values are normalised for display, so booleans arrive as text.
  assert.equal(String(output.impact.settlesCommission), 'false');

  for (const status of ['COMPLETED', 'CANCELLED', 'TRASH']) {
    await assert.rejects(
      () => execute('propose_update_task_status', { taskId: TASK_ID, status }, proposalContext()),
      error => error.code === 'INVALID_ARGUMENTS',
      `${status} must never be reachable from a proposal`
    );
  }
  await assert.rejects(
    () => execute('propose_update_task_status', { taskId: TASK_ID, status: 'ACTIVE' }, proposalContext()),
    error => error.code === 'NO_CHANGES'
  );
  assert.equal(stack.findTask(TASK_ID).status, 'ACTIVE');
});

test('a progress proposal recalculates the percentage and refuses anything that completes the task', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const { output } = await propose(stack, 'propose_update_task_progress', { taskId: TASK_ID, progressAchieved: 60 });
  assert.equal(change(output, 'Progress').from, '30%');
  assert.equal(change(output, 'Progress').to, '60%');
  assert.equal(output.impact.progressTo, 60);
  assert.equal(stack.findTask(TASK_ID).progressAchieved, 30);

  // Crossing 100% auto-sets COMPLETED and settles commission.
  await assert.rejects(
    () => execute('propose_update_task_progress', { taskId: TASK_ID, progressAchieved: 100 }, proposalContext()),
    error => error.code === 'CONFLICT' && /settles commission/.test(error.message)
  );
  // Manual numbers are meaningless outside MANUAL mode; say so instead of dropping them.
  const auto = stack.findTask(TASK_ID);
  const previousMode = auto.progressMode;
  auto.progressMode = 'AUTO';
  await assert.rejects(
    () => execute('propose_update_task_progress', { taskId: TASK_ID, progressAchieved: 50 }, proposalContext()),
    error => /Switch the task to Manual progress first|Progress target and progress achieved only apply/.test(error.message)
  );
  auto.progressMode = previousMode;
  assert.equal(stack.findTask(TASK_ID).progressAchieved, 30);
});

test('milestone markers may be re-labelled but never faked into a completion', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const { actionId, output, token } = await propose(stack, 'propose_update_task_progress', {
    taskId: TASK_ID,
    progressAchieved: 60,
    milestones: [
      { name: 'Edit delivered', percentage: 80, color: null },
      { name: 'Shoot done', percentage: 60, color: '#22c55e' },
      { name: 'Script approved', percentage: 25 },
    ],
  });
  // Sorted ascending, trimmed and colour-guarded before the Admin ever confirms.
  assert.equal(change(output, 'Milestones').from, 'Script approved:25,Shoot done:60');
  assert.equal(change(output, 'Milestones').to, 'Script approved:25,Shoot done:60,Edit delivered:80');
  assert.equal(output.impact.milestoneCount, 3);
  assert.match(String(output.impact.milestoneNote), /recalculated from the current percentage/);
  assert.equal(stack.findTask(TASK_ID).milestones.length, 2, 'a preview writes nothing');

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.executed, true);
  assert.equal(confirmed.action.result.milestones, 'Script approved:25,Shoot done:60,Edit delivered:80');
  assert.equal(confirmed.action.result.progress, 60);
  const stored = stack.findTask(TASK_ID).milestones;
  assert.equal(stored.length, 3);
  assert.equal(stored[2].color, '#6366f1', 'an unusable colour falls back to the default marker');
  assert.equal(stored[0].reached, true);
  assert.equal(stored[2].reached, false, 'reached states are derived from the live percentage');

  // An empty or malformed list is refused by the schema before the CRM is touched.
  for (const milestones of [[], [{ name: '', percentage: 50 }], [{ name: 'Step', percentage: 0 }],
    [{ name: 'One', percentage: 50 }, { name: 'Two', percentage: 50 }], [{ name: 'Step', percentage: 50.5 }],
    [{ name: 'Step', percentage: 50, color: 'red' }]]) {
    await assert.rejects(
      () => execute('propose_update_task_progress', { taskId: TASK_ID, milestones }, proposalContext()),
      error => error.code === 'INVALID_ARGUMENTS'
    );
  }
  // Twelve markers is the ceiling; thirteen is not offered.
  const twelve = Array.from({ length: 12 }, (unused, index) => ({ name: `Step ${index}`, percentage: index + 1 }));
  await assert.rejects(
    () => execute('propose_update_task_progress', { taskId: TASK_ID, milestones: [...twelve, { name: 'Thirteen', percentage: 13 }] }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  assert.equal(stack.findTask(TASK_ID).milestones.length, 3);
});

// ---------------------------------------------------------------------------
// Plans (§2)
// ---------------------------------------------------------------------------

test('a plan proposal keeps credits and rupees as separate denominations and never goes live', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const { output } = await propose(stack, 'propose_create_plan', {
    title: 'Clinic Awareness Pack',
    description: 'Fifteen days of reels and posts for one clinic',
    offerPrice: 1200,
    upiPrice: 4999.5,
    progressTarget: 100,
    categoryId: CAT_ID,
    planIncluded: ['  6 reels  ', '2 stories'],
  });
  assert.equal(change(output, 'Credit price').to, '1200 credits');
  assert.equal(change(output, 'INR base price').to, '₹4999.5');
  assert.equal(change(output, 'Live on client site').to, 'no - saved inactive and unpublished');
  assert.equal(String(output.impact.isActivePlan), 'false');
  assert.equal(String(output.impact.publishesAutomatically), 'false');
  assert.equal(stack.taskModel.created.length, 0);

  // An unconfigured INR price stays credits-only rather than being derived, and a
  // credit price is never invented from the rupee price.
  const creditsOnly = await propose(stack, 'propose_create_plan', {
    title: 'Studio Starter Pack', description: 'A short evergreen starter listing', offerPrice: 400, progressTarget: 50, upiPrice: null,
  }, { requestId: 'req-two' });
  assert.equal(change(creditsOnly.output, 'INR base price').to, '(credits only)');

  const base = { title: 'Broken Pack', description: 'A long enough description for validation', offerPrice: 100, progressTarget: 100 };
  const incomplete = [
    ['progressTarget', { progressTarget: undefined }],
    ['description', { description: 'short' }],
    ['offerPrice', { offerPrice: -5 }],
    ['upiPrice below the ₹1 floor', { upiPrice: 0.5 }],
    ['a scheduled listing', { startDate: '2026-01-01' }],
  ];
  for (const [label, patch] of incomplete) {
    const args = { ...base, ...patch };
    if (args.progressTarget === undefined) delete args.progressTarget;
    await assert.rejects(
      () => execute('propose_create_plan', args, proposalContext()),
      error => error.code === 'INVALID_ARGUMENTS',
      `${label} must be refused before a card exists`
    );
  }
  assert.equal(stack.actionModel.rows.length, 2);
});

test('confirming a plan proposal creates an inactive listing owned by the actor', async () => {
  const stack = makeStack();
  const { actionId, token } = await propose(stack, 'propose_create_plan', {
    title: 'Clinic Awareness Pack',
    description: 'Fifteen days of reels and posts for one clinic',
    offerPrice: 1200,
    progressTarget: 100,
    categoryId: CAT_ID,
    planIncluded: ['6 reels'],
  });

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.executed, true);
  assert.equal(confirmed.action.resultSource, 'crm.createPlanRecord');
  assert.equal(confirmed.action.result.isActivePlan, false);
  assert.equal(confirmed.action.result.livesOnClientSite, false);
  assert.equal(confirmed.action.result.status, 'LISTED');

  const created = stack.taskModel.created[0];
  assert.equal(created.isListedInPlans, true);
  assert.equal(created.clientId, null);
  assert.equal(created.startDate, null);
  assert.equal(created.assignedBy, ADMIN_ID);
  assert.equal(created.category, 'Electronics');
  assert.deepEqual(created.planIncluded, ['6 reels']);
  assert.equal(created.creditCost, 1200);
  assert.equal(created.upiPrice, null, 'a credits-only listing has no derived rupee price');
  // No client wallet moved.
  assert.equal(stack.wallets[0].walletCredits, 300);
});

test('a plan proposal against a nonexistent or dangling target is refused with the CRM reason', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  await assert.rejects(
    () => execute('propose_update_plan', { planId: 'cccc'.padEnd(24, '0'), isActivePlan: true }, proposalContext()),
    error => error.code === 'NOT_FOUND'
  );
  // An operational task is not a marketplace listing.
  await assert.rejects(
    () => execute('propose_update_plan', { planId: TASK_ID, isActivePlan: true }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS' && /not a marketplace plan/.test(error.message)
  );
  await assert.rejects(
    () => execute('propose_create_plan', {
      title: 'Bad Category Pack', description: 'A long enough description here', offerPrice: 100, progressTarget: 100, categoryId: MISSING_CAT_ID,
    }, proposalContext()),
    error => error.code === 'ACTION_REJECTED' && /category does not exist/.test(error.message)
  );
});

test('plan pricing and copy are never writable live, and a go-live toggle respects the publish gate', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  // Prices and copy belong to the draft lane, not this action.
  for (const patch of [{ offerPrice: 1 }, { title: 'Renamed live' }, { creditCost: 1 }, { visibility: 'HIDDEN' }]) {
    await assert.rejects(
      () => execute('propose_update_plan', { planId: PLAN_ID, ...patch }, proposalContext()),
      error => error.code === 'INVALID_ARGUMENTS',
      `${Object.keys(patch)[0]} must never be writable as a live plan setting`
    );
  }
  // Activating an incomplete listing is blocked by the real publication gate, at
  // preview time rather than after the Admin presses confirm.
  await assert.rejects(
    () => execute('propose_update_plan', { planId: PLAN_ID, isActivePlan: true }, proposalContext()),
    error => error.code === 'ACTION_REJECTED' && /inclusions and service conditions/.test(error.message)
  );
  assert.equal(stack.findTask(PLAN_ID).isActivePlan, false);
  await assert.rejects(
    () => execute('propose_update_plan', { planId: LIVE_PLAN_ID, allowAssignedMilestoneEdit: false }, proposalContext()),
    error => error.code === 'NO_CHANGES'
  );

  // A complete listing activates, and the dependency picture travels with the card.
  const { actionId, output, token } = await propose(stack, 'propose_update_plan', {
    planId: LIVE_PLAN_ID, isActivePlan: true, categoryId: CAT_ID, allowAssignedMilestoneEdit: true,
  });
  assert.equal(change(output, 'Live on client site').to, 'yes');
  assert.equal(output.impact.purchasedTasks, 1);
  assert.equal(output.impact.openInquiries, 2);
  assert.equal(String(output.impact.priceChanged), 'false');
  assert.equal(stack.findTask(LIVE_PLAN_ID).isActivePlan, false, 'a preview writes nothing');

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.executed, true);
  assert.equal(confirmed.action.resultSource, 'crm.applyPlanOperationalFields');
  assert.equal(confirmed.action.result.isActivePlan, true);
  assert.equal(confirmed.action.result.categoryId, CAT_ID);
  assert.equal(confirmed.action.result.allowAssignedMilestoneEdit, true);
  const livePlan = stack.findTask(LIVE_PLAN_ID);
  assert.equal(livePlan.isActivePlan, true);
  assert.equal(livePlan.category, 'Electronics');
  assert.equal(livePlan.creditCost, 1500, 'activating a plan must not touch its price');
  assert.equal(stack.stageCalls.length, 0, 'an operational toggle must not stage a draft');
});

test('plan copy edits are staged as a draft and never published by Manager AI', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const { output, token } = await propose(stack, 'propose_edit_plan_details', {
    planId: PLAN_ID,
    content: { title: 'Restaurant Launch Pack 2027', offerPrice: 1800, upiPrice: 9999, planIncluded: ['8 reels'], visibility: 'SELECTED' },
  });
  assert.equal(output.riskLevel, 'LOW');
  assert.equal(change(output, 'title').to, 'Restaurant Launch Pack 2027');
  assert.equal(String(output.impact.publishedAutomatically), 'false');
  assert.equal(String(output.impact.requiresPublishStep), 'true');
  assert.equal(String(output.impact.touchesPrice), 'true');
  assert.equal(stack.findTask(PLAN_ID).title, 'Restaurant Launch Pack', 'the live listing keeps its published copy');

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: output.actionId, token });
  assert.equal(confirmed.executed, true,
    `staging was refused: ${confirmed.error ? `${confirmed.error.code} - ${confirmed.error.message}` : confirmed.action.errorCode}`);
  assert.equal(confirmed.action.resultSource, 'crm.stagePlanContent');
  assert.equal(confirmed.action.result.published, false);
  assert.match(confirmed.action.result.note, /Publish it from the plan review panel/);
  assert.equal(stack.stageCalls.length, 1);
  assert.equal(stack.findTask(PLAN_ID).title, 'Restaurant Launch Pack', 'staging must not touch published fields');
  assert.equal(stack.findTask(PLAN_ID).contentDraft.values.title, 'Restaurant Launch Pack 2027');

  // Operational controls are not publishable copy.
  await assert.rejects(
    () => execute('propose_edit_plan_details', { planId: PLAN_ID, content: { isActivePlan: true } }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  await assert.rejects(
    () => execute('propose_edit_plan_details', { planId: PLAN_ID, content: {} }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
});

// ---------------------------------------------------------------------------
// Shared safety guarantees (§4)
// ---------------------------------------------------------------------------

test('a preview that went stale is refused and names what moved', async () => {
  const stack = makeStack();
  const taskRef = await propose(stack, 'propose_update_task_status', { taskId: TASK_ID, status: 'PENDING' });
  // Somebody else moves the task while the card is open.
  const live = stack.findTask(TASK_ID);
  live.progressAchieved = 95;
  live.milestones = [{ name: 'Delivered', percentage: 90, color: '#6366f1', reached: false, reachedAt: null }];
  live.updatedAt = new Date('2026-12-19T11:00:00.000Z');

  const refused = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: taskRef.actionId, token: taskRef.token });
  assert.equal(refused.executed, false);
  assert.equal(refused.error.code, 'PREVIEW_STALE');
  assert.match(refused.error.message, /Progress milestones changed/);
  assert.match(refused.error.message, /Nothing was changed/);
  assert.equal(stack.findTask(TASK_ID).status, 'ACTIVE');
  assert.equal(stack.actionModel.rows[0].status, 'FAILED');

  // The plan digest covers its price and category too.
  const planRef = await propose(stack, 'propose_update_plan', { planId: LIVE_PLAN_ID, allowAssignedMilestoneEdit: true });
  const livePlan = stack.findTask(LIVE_PLAN_ID);
  livePlan.creditCost = 2000;
  livePlan.updatedAt = new Date('2026-12-19T11:30:00.000Z');
  const planRefused = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: planRef.actionId, token: planRef.token });
  assert.equal(planRefused.error.code, 'PREVIEW_STALE');
  assert.equal(stack.findTask(LIVE_PLAN_ID).allowAssignedMilestoneEdit, false);
});

test('identical proposals collapse into one pending card and never queue twice', async () => {
  const stack = makeStack();
  const first = await propose(stack, 'propose_create_task', VALID_CREATE_TASK);
  const second = await propose(stack, 'propose_create_task', VALID_CREATE_TASK);
  assert.equal(second.output.reused, true);
  assert.equal(second.output.actionId, first.output.actionId);
  assert.equal(second.token, null);
  assert.equal(stack.actionModel.rows.length, 1);

  // OpenAI strict mode fills untouched keys with null. A null-only difference must
  // not create a second card for the same change.
  const third = await propose(stack, 'propose_update_task_status', { taskId: TASK_ID, status: 'PENDING' });
  const fourth = await propose(stack, 'propose_update_task_status', { taskId: TASK_ID, status: 'PENDING' });
  assert.equal(fourth.output.actionId, third.output.actionId);
  assert.equal(stack.actionModel.rows.length, 2);
});

test('two concurrent confirmations of one task proposal apply exactly once', async () => {
  const stack = makeStack();
  const { actionId, token } = await propose(stack, 'propose_update_task_details', { taskId: TASK_ID, priority: 'High' });

  const outcomes = await Promise.allSettled([
    stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token }),
    stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token }),
  ]);
  assert.equal(outcomes.filter(entry => entry.status === 'fulfilled').length, 1);
  assert.equal(stack.findTask(TASK_ID).priority, 'High');
  assert.equal(stack.actionModel.rows[0].status, 'SUCCEEDED');
});

test('a combined request can propose several task and plan changes in one turn', async () => {
  const stack = makeStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);
  const calls = [
    ['propose_create_task', { ...VALID_CREATE_TASK, title: 'First combined task' }],
    ['propose_update_task_status', { taskId: TASK_ID, status: 'PENDING' }],
    ['propose_update_plan', { planId: LIVE_PLAN_ID, allowAssignedMilestoneEdit: true }],
  ];
  const results = [];
  for (const [name, args] of calls) results.push(await execute(name, args, proposalContext()));

  assert.equal(results.length, 3);
  assert.equal(new Set(results.map(entry => entry.output.actionId)).size, 3);
  assert.equal(results.every(entry => entry.output.executed === false && entry.confirmToken), true);
  assert.equal(stack.actionModel.rows.length, 3);
  // Each card still confirms independently, and only the confirmed one writes.
  await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: results[2].output.actionId, token: results[2].confirmToken });
  assert.equal(stack.findTask(LIVE_PLAN_ID).allowAssignedMilestoneEdit, true);
  assert.equal(stack.findTask(TASK_ID).status, 'ACTIVE');
  assert.equal(stack.assignCalls.length, 0);
});

test('task and plan proposals enforce Main Admin authority and Focus isolation', async () => {
  const stack = makeStack();
  const asClient = stack.service.getProposalExecutor(CLIENT_ID);
  await assert.rejects(
    () => asClient('propose_create_task', VALID_CREATE_TASK, proposalContext()),
    error => error.code === 'FORBIDDEN' && error.status === 403
  );
  const scoped = stack.service.getProposalExecutor(ADMIN_ID);
  await assert.rejects(
    () => scoped('propose_assign_task', { taskId: TASK_ID, assignedTo: EMP_B }, { userId: ADMIN_ID, scope: 'crm.read' }),
    error => error.code === 'FORBIDDEN'
  );
  assert.equal(stack.actionModel.rows.length, 0);

  // Focus on one client blocks a task charged to another; Focus on one task blocks
  // an action against a different task. Nothing is ever auto-filled.
  const clientFocus = { clientId: CLIENT_ID };
  assert.equal(applyFocusToActionArgs('propose_create_task', { ...VALID_CREATE_TASK, clientId: OTHER_CLIENT_ID }, clientFocus).ok, false);
  assert.equal(applyFocusToActionArgs('propose_create_task', VALID_CREATE_TASK, clientFocus).ok, true);
  const taskFocus = { taskId: TASK_ID };
  for (const name of ['propose_update_task_details', 'propose_assign_task', 'propose_update_task_status', 'propose_update_task_progress']) {
    assert.equal(applyFocusToActionArgs(name, { taskId: DONE_TASK_ID }, taskFocus).ok, false, `${name} must respect the focused task`);
    assert.equal(applyFocusToActionArgs(name, { taskId: TASK_ID }, taskFocus).ok, true);
  }
  const planFocus = { planId: PLAN_ID };
  for (const name of ['propose_update_plan', 'propose_edit_plan_details']) {
    assert.equal(applyFocusToActionArgs(name, { planId: LIVE_PLAN_ID }, planFocus).ok, false, `${name} must respect the focused plan`);
    const detached = applyFocusToActionArgs(name, {}, planFocus);
    assert.equal(detached.ok, true);
    assert.equal('planId' in detached.args, false, 'a focused plan is never silently written into a write argument');
  }
});

// ---------------------------------------------------------------------------
// Structural guarantees that only hold in the source
// ---------------------------------------------------------------------------

test('the audit model declares the task and plan precondition fields', () => {
  const { AiManagerAction } = require('../src/models/AiManagerAction');
  assert.ok(AiManagerAction.schema.path('preconditions.taskId'), 'preconditions.taskId must be declared');
  assert.ok(AiManagerAction.schema.path('preconditions.expectedDigest'), 'preconditions.expectedDigest must be declared');
  assert.ok(AiManagerAction.schema.path('preconditions.expectedFields.milestones'),
    'a preview must be stale-checked against the milestone list, so the path has to exist');
  for (const key of ['status', 'progress', 'progressMode', 'progressTarget', 'progressAchieved', 'assignedTo', 'assignment']) {
    assert.ok(AiManagerAction.schema.path(`preconditions.expectedFields.${key}`), `expectedFields.${key} must be declared`);
  }
});

test('the admin task routes delegate their guards to the extracted operations', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../src/routes/admin.js'), 'utf8');

  assert.match(source, /require\('\.\.\/services\/crmActions\/taskActions'\)/);
  assert.match(source, /TASK_IMMUTABLE_FIELDS[\s\S]{0,120}delete updates\[field\]/);
  assert.match(source, /TASK_FINANCIAL_FIELDS\.filter/);
  assert.match(source, /TASK_COMPLETED_BLOCKED_FIELDS/);
  assert.match(source, /validateTaskCreation\(\{[\s\S]{0,200}isActivePlan/);

  // The guard sets live in exactly one place, and the shared helpers are exported
  // so the AI path and the HTTP path cannot drift apart.
  assert.equal(typeof taskActions.validateTaskCreation, 'function');
  assert.equal(typeof taskActions.assignmentValidationError, 'function');
  assert.equal(typeof taskActions.milestoneValidationError, 'function');
  assert.equal(typeof taskActions.normalizeMilestones, 'function');
  assert.deepEqual([...taskActions.TASK_STATUS_ALLOWED_FOR_AI].sort(), ['ACTIVE', 'PENDING']);
  assert.equal(taskActions.TASK_IMMUTABLE_FIELDS.includes('clientId'), true);
  assert.equal(taskActions.TASK_FINANCIAL_FIELDS.includes('creditsUsed'), true);
  assert.equal(taskActions.TASK_EDITABLE_FIELDS.some(field => ['status', 'progress', 'creditCost'].includes(field)), false);
});

test('plan creation validation is shared with the admin route instead of reimplemented', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../src/routes/admin.js'), 'utf8');

  // The assignment route runs both extracted validators, so the AI cannot offer a
  // record the Admin form would refuse and the two can never drift apart.
  assert.match(source, /validateTaskCreation\(\{[^)]*isActivePlan[^)]*\}\)/);
  assert.match(source, /validatePlanCreation\(/);
  assert.match(source, /require\('\.\.\/services\/crmActions\/planActions'\)/);
  // The old inline copies of the required-field rules are gone from the route.
  assert.equal(source.includes("'TASK VALIDATION FAILED: Start Date is required for execution.'"), false);

  const planModule = require('../src/services/crmActions/planActions');
  // A plan is an evergreen marketplace listing owned by nobody.
  assert.equal(planModule.validatePlanCreation({ title: 'X', progressTarget: 10, offerPrice: 1 }).clientId, null);
  assert.throws(() => planModule.validatePlanCreation({ title: 'X', progressTarget: 10, offerPrice: 1, startDate: '2026-01-01' }), /evergreen/i);
  assert.throws(() => planModule.validatePlanCreation({ title: 'X', progressTarget: 10, offerPrice: 1, clientId: CLIENT_ID }), /cannot have a clientId/i);
  assert.throws(() => planModule.validatePlanCreation({ title: 'X', progressTarget: 10, upiPrice: 0.5 }), /Base Price must be at least/i);
  // Pricing is never derived: an absent credit price is not invented from upiPrice.
  assert.throws(() => planModule.validatePlanCreation({ title: 'X', progressTarget: 10, upiPrice: 500 }), /Offer Price \(credits\) is required/i);
  const built = planModule.validatePlanCreation({ title: ' Pack ', progressTarget: 10, offerPrice: 100 });
  assert.equal(built.title, 'Pack');
  assert.equal(built.isActivePlan, false);
  assert.equal(built.status, 'LISTED');

  // The task validator carries the same required-field set the HTTP route uses.
  assert.equal(taskActions.validateTaskCreation({ clientId: CLIENT_ID, title: 'x', startDate: '2026-01-01', creditCost: 1 }), null);
  assert.match(String(taskActions.validateTaskCreation({ clientId: CLIENT_ID, title: 'x', creditCost: 1 })), /Start Date is required/);
  assert.match(String(taskActions.validateTaskCreation({ title: 'x', startDate: '2026-01-01', creditCost: 1 })), /Client ID is required/);
  assert.match(String(taskActions.validateTaskCreation({ clientId: CLIENT_ID, startDate: '2026-01-01', creditCost: 1 })), /Title is required/);
  assert.match(String(taskActions.validateTaskCreation({ clientId: CLIENT_ID, title: 'x', startDate: '2026-01-01' })), /Credit Cost is required/);
  assert.match(String(taskActions.validateTaskCreation({
    clientId: CLIENT_ID, title: 'x', startDate: '2026-01-01', creditCost: 1, isActivePlan: true,
  })), /Active Plans/);
});

