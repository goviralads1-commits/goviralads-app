'use strict';

// =============================================================================
// ADMIN MAINTENANCE PURGES — ordering, scope and failure reporting
// =============================================================================
// express, mongoose and every model are replaced by in-memory stand-ins, so the
// two destructive handlers run without a database, .env, network or server.
//
// What is proven here:
//  - Main Admin re-verification and the exact confirmation phrase are required
//    BEFORE any model is queried;
//  - the backup is written before the delete, and the client<->staff assignment
//    snapshot is written between them (never after);
//  - the Task delete can never match a Plan, and the Draft delete can never
//    match a live Plan;
//  - a Draft Plan with referencing Tasks is reported, never deleted;
//  - a failure after the backup still returns the purgeId that identifies it.
// LIMIT: deleteMany is stubbed, so MongoDB's non-transactional partial delete
// is not simulated; the response contract for that case is.
// =============================================================================

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const modelPath = (name) => path.join(ROOT, 'src', 'models', `${name}.js`);

const state = {};

function reset() {
  Object.assign(state, {
    events: [],
    find: [],
    countCalls: [],
    deleteCalls: [],
    inserted: [],
    findResult: [],
    aggregateResult: [],
    counts: { Order: 3, Receipt: 4, CommissionLog: 5, EarningsLedger: 6, Ticket: 7 },
    caller: { role: 'ADMIN', customRole: null },
    captured: 0,
    deleteError: null,
    oidSeq: 0,
  });
}

class FakeObjectId {
  constructor(value) {
    if (value === undefined) {
      state.oidSeq += 1;
      this.value = `oid-${state.oidSeq}`;
    } else {
      this.value = String(value);
    }
  }
  toString() {
    return this.value;
  }
}

const Task = {
  find(filter) {
    state.find.push(filter);
    return {
      select() {
        return this;
      },
      lean: async () => state.findResult,
    };
  },
  aggregate(pipeline) {
    state.events.push('aggregate');
    return Promise.resolve(state.aggregateResult);
  },
  countDocuments(filter) {
    state.countCalls.push(filter);
    if (filter.isListedInPlans === true && filter.isActivePlan === true) return Promise.resolve(25);
    if (filter.isListedInPlans === true && filter.isActivePlan && filter.isActivePlan.$ne === true) {
      return Promise.resolve(1);
    }
    if (filter.isListedInPlans === true) return Promise.resolve(49);
    return Promise.resolve(0);
  },
  deleteMany(filter) {
    state.events.push('delete');
    state.deleteCalls.push(filter);
    if (state.deleteError) return Promise.reject(state.deleteError);
    const ids = filter && filter._id && Array.isArray(filter._id.$in) ? filter._id.$in : [];
    return Promise.resolve({ deletedCount: ids.length });
  },
};

const countModel = (name) => ({
  countDocuments() {
    return Promise.resolve(state.counts[name] || 0);
  },
});

const User = {
  findById() {
    return {
      populate() {
        return this;
      },
      exec: async () => state.caller,
    };
  },
};

const routes = {};
const expressStub = {
  Router: () => ({
    use() {},
    post(routePath, handler) {
      routes[routePath] = handler;
    },
  }),
};

const mongooseStub = {
  Types: { ObjectId: FakeObjectId },
  connection: {
    db: {
      collection() {
        return {
          insertMany(documents) {
            state.events.push('backup');
            state.inserted.push(...documents);
            return Promise.resolve({ insertedCount: documents.length });
          },
        };
      },
    },
  },
};

const staffClientScopeStub = {
  captureTaskAssignments: async () => {
    state.events.push('capture');
    return state.captured;
  },
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'express') return expressStub;
  if (request === 'mongoose') return mongooseStub;

  let resolved = null;
  try {
    resolved = Module._resolveFilename(request, parent, isMain);
  } catch (err) {
    resolved = null;
  }

  if (resolved === modelPath('User')) return User;
  if (resolved === modelPath('Task')) return { Task };
  if (resolved === modelPath('Order')) return { Order: countModel('Order') };
  if (resolved === modelPath('Receipt')) return { Receipt: countModel('Receipt') };
  if (resolved === modelPath('CommissionLog')) return countModel('CommissionLog');
  if (resolved === modelPath('EarningsLedger')) return countModel('EarningsLedger');
  if (resolved === modelPath('Ticket')) return countModel('Ticket');
  if (resolved === path.join(ROOT, 'src', 'services', 'staffClientScope.js')) return staffClientScopeStub;
  if (resolved === path.join(ROOT, 'src', 'middleware', 'auth.js')) return { authenticateJWT: () => {} };
  if (resolved === path.join(ROOT, 'src', 'middleware', 'authorization.js')) return { requireAdmin: () => {} };

  return originalLoad.call(this, request, parent, isMain);
};

require('../src/routes/adminMaintenance');

function makeRes() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function call(routePath, body) {
  const res = makeRes();
  return routes[routePath]({ user: { id: 'admin-1' }, body }, res).then(() => res);
}

beforeEach(reset);

// ---------------------------------------------------------------------------
// Access gates
// ---------------------------------------------------------------------------
test('the Task purge refuses a wrong confirmation phrase before touching a model', async () => {
  const res = await call('/purge-tasks', { confirmPhrase: 'purge all tasks' });

  assert.equal(res.statusCode, 400);
  assert.equal(state.find.length, 0);
  assert.equal(state.events.length, 0);
});

test('the Task purge refuses a custom-role admin before touching a model', async () => {
  state.caller = { role: 'ADMIN', customRole: { _id: 'role-1' } };

  const res = await call('/purge-tasks', { confirmPhrase: 'PURGE ALL TASKS' });

  assert.equal(res.statusCode, 403);
  assert.equal(state.find.length, 0);
  assert.equal(state.events.length, 0);
});

test('the Draft purge refuses a wrong confirmation phrase', async () => {
  const res = await call('/purge-draft-plans', { confirmPhrase: 'PURGE ALL TASKS' });
  assert.equal(res.statusCode, 400);
  assert.equal(state.find.length, 0);
});

// ---------------------------------------------------------------------------
// Task purge
// ---------------------------------------------------------------------------
test('backup, then assignment snapshot, then delete — and Plans are never matched', async () => {
  state.findResult = [
    { _id: 't1', clientId: 'c1', assignedTo: 'u1', isDeleted: false },
    { _id: 't2', clientId: 'c1', assignedTo: 'u1', isDeleted: true },
  ];
  state.captured = 1;

  const res = await call('/purge-tasks', { confirmPhrase: 'PURGE ALL TASKS' });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(state.events.filter((event) => event !== 'aggregate'), ['backup', 'capture', 'delete']);

  assert.deepEqual(state.find[0], { isListedInPlans: { $ne: true } });
  assert.deepEqual(state.deleteCalls[0], {
    _id: { $in: ['t1', 't2'] },
    isListedInPlans: { $ne: true },
  });

  assert.equal(state.inserted.length, 2);
  assert.equal(state.inserted[0].kind, 'TASK');
  assert.equal(state.inserted[0].recordId, 't1');

  assert.equal(res.body.found, 2);
  assert.equal(res.body.liveFound, 1);
  assert.equal(res.body.trashedFound, 1);
  assert.equal(res.body.deleted, 2);
  assert.equal(res.body.preservedAssignments, 1);
  assert.equal(res.body.backupCollection, 'purgebackups');
  assert.ok(res.body.purgeId);
  assert.deepEqual(res.body.preservedReferences, {
    orders: 3,
    receipts: 4,
    commissionLogs: 5,
    earningsLedgerEntries: 6,
    tickets: 7,
  });
});

test('an empty Task purge deletes nothing and writes no backup', async () => {
  state.findResult = [];

  const res = await call('/purge-tasks', { confirmPhrase: 'PURGE ALL TASKS' });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.found, 0);
  assert.equal(res.body.deleted, 0);
  assert.equal(res.body.purgeId, null);
  assert.deepEqual(state.events, []);
});

test('a delete failure returns the purgeId of the backup that was already written', async () => {
  state.findResult = [{ _id: 't1', clientId: 'c1', assignedTo: 'u1' }];
  state.deleteError = new Error('network error');

  const res = await call('/purge-tasks', { confirmPhrase: 'PURGE ALL TASKS' });

  assert.equal(res.statusCode, 500);
  assert.equal(res.body.purgeId, state.inserted[0].purgeId.toString());
  assert.equal(res.body.details, 'network error');
  assert.match(res.body.note, /purgebackups/);
  // The assignment snapshot ran before the failed delete, never after it.
  assert.deepEqual(state.events.filter((event) => event !== 'aggregate'), ['backup', 'capture', 'delete']);
});

// ---------------------------------------------------------------------------
// Draft plan purge
// ---------------------------------------------------------------------------
test('only non-live Plans are deleted, and a Plan with referencing Tasks is skipped', async () => {
  state.findResult = [
    { _id: 'p1', title: 'Draft A', isListedInPlans: true, isActivePlan: false },
    { _id: 'p2', title: 'Draft B', isListedInPlans: true },
  ];
  state.aggregateResult = [{ _id: 'p2', count: 3 }];

  const res = await call('/purge-draft-plans', { confirmPhrase: 'PURGE DRAFT PLANS' });

  assert.equal(res.statusCode, 200);
  assert.deepEqual(state.events.filter((event) => event !== 'aggregate'), ['backup', 'delete']);

  assert.deepEqual(state.find[0], { isListedInPlans: true, isActivePlan: { $ne: true } });
  assert.deepEqual(state.deleteCalls[0], {
    _id: { $in: ['p1'] },
    isListedInPlans: true,
    isActivePlan: { $ne: true },
  });

  assert.equal(res.body.found, 2);
  assert.equal(res.body.deleted, 1);
  assert.equal(res.body.skipped.length, 1);
  assert.equal(res.body.skipped[0].id, 'p2');
  assert.equal(res.body.skipped[0].referencingTasks, 3);
  assert.equal(res.body.plansBefore, 49);
  assert.equal(res.body.livePlans, 25);
  assert.equal(res.body.remainingDrafts, 1);
});

test('a Draft purge with no matching draft writes no backup and deletes nothing', async () => {
  state.findResult = [];

  const res = await call('/purge-draft-plans', { confirmPhrase: 'PURGE DRAFT PLANS' });

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.found, 0);
  assert.equal(res.body.deleted, 0);
  assert.equal(state.deleteCalls.length, 0);
  assert.deepEqual(state.events, []);
});
