'use strict';

// =============================================================================
// STAFF CLIENT SCOPE — authorization continuity across a Task purge
// =============================================================================
// The Task and ClientStaffAssignment models are replaced by in-memory stand-ins,
// so the resolver and the capture step run without a database, .env or network.
//
// What is proven here:
//  - the resolver unions Task assignments with the pre-purge snapshot;
//  - the two Task assignment forms stay separate, so a caller that only ever
//    recognised `assignedTo` can never receive `assignedUsers` scope;
//  - the capture copies only assignments that already exist and never invents
//    one, so the visible client set is identical before and after a purge.
// LIMIT: no real MongoDB is exercised (no unique-index race, no upsert result).
// =============================================================================

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TASK_PATH = path.join(ROOT, 'src', 'models', 'Task.js');
const ASSIGNMENT_PATH = path.join(ROOT, 'src', 'models', 'ClientStaffAssignment.js');

const state = {
  taskCalls: [],
  snapshotCalls: [],
  taskClients: [],
  snapshotClients: [],
  writes: [],
};

function reset() {
  state.taskCalls.length = 0;
  state.snapshotCalls.length = 0;
  state.taskClients = [];
  state.snapshotClients = [];
  state.writes.length = 0;
}

const Task = {
  distinct(field, filter) {
    state.taskCalls.push({ field, filter });
    return Promise.resolve(state.taskClients);
  },
};

const ClientStaffAssignment = {
  distinct(field, filter) {
    state.snapshotCalls.push({ field, filter });
    return Promise.resolve(state.snapshotClients);
  },
  bulkWrite(ops, options) {
    state.writes.push({ ops, options });
    return Promise.resolve({ ok: 1 });
  },
};

class FakeObjectId {
  constructor(value) {
    this.value = value === undefined ? 'generated' : String(value);
  }
  toString() {
    return this.value;
  }
}

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  if (request === 'mongoose') return { Types: { ObjectId: FakeObjectId } };
  let resolved = null;
  try {
    resolved = Module._resolveFilename(request, parent, isMain);
  } catch (err) {
    resolved = null;
  }
  if (resolved === TASK_PATH) return { Task };
  if (resolved === ASSIGNMENT_PATH) {
    return {
      ClientStaffAssignment,
      ASSIGNMENT_GRANT: { ASSIGNED_TO: 'assignedTo', ASSIGNED_USERS: 'assignedUsers' },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const scope = require('../src/services/staffClientScope');

beforeEach(reset);

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------
test('a missing user id returns an empty scope without querying anything', async () => {
  const ids = await scope.resolveAssignedClientIds(null);
  assert.deepEqual(ids, []);
  assert.equal(state.taskCalls.length, 0);
  assert.equal(state.snapshotCalls.length, 0);
});

test('the single-assignment mode reads only assignedTo and the assignedTo grant', async () => {
  state.taskClients = ['c1'];
  state.snapshotClients = ['c1', 'c2'];

  const ids = await scope.resolveAssignedClientIds('u1');

  assert.deepEqual(ids.sort(), ['c1', 'c2']);
  assert.deepEqual(state.taskCalls[0].filter, {
    isListedInPlans: { $ne: true },
    clientId: { $ne: null },
    assignedTo: 'u1',
  });
  assert.deepEqual(state.snapshotCalls[0].filter, {
    userId: 'u1',
    grants: { $in: ['assignedTo'] },
  });
});

test('the split-assignment mode reads both forms', async () => {
  state.taskClients = ['c1'];
  state.snapshotClients = [];

  await scope.resolveAssignedClientIds('u1', { includeSplit: true });

  assert.deepEqual(state.taskCalls[0].filter.$or, [
    { assignedTo: 'u1' },
    { 'assignedUsers.userId': 'u1' },
  ]);
  assert.deepEqual(state.snapshotCalls[0].filter.grants, {
    $in: ['assignedTo', 'assignedUsers'],
  });
});

test('results are de-duplicated, stringified and null-free', async () => {
  state.taskClients = ['c1', null, 'c1'];
  state.snapshotClients = ['c2', null];

  const ids = await scope.resolveAssignedClientIds('u1');
  assert.deepEqual(ids.sort(), ['c1', 'c2']);
  assert.ok(ids.every((id) => typeof id === 'string'));
});

// ---------------------------------------------------------------------------
// Capture (runs before the Task documents are deleted)
// ---------------------------------------------------------------------------
test('capture copies both existing assignment forms, one record per pair', async () => {
  const tasks = [
    { _id: 't1', clientId: 'c1', assignedTo: 'u1' },
    { _id: 't2', clientId: 'c1', assignedUsers: [{ userId: 'u1' }, { userId: 'u2' }] },
  ];

  const count = await scope.captureTaskAssignments(tasks, 'purge-1');

  assert.equal(count, 2);
  assert.equal(state.writes.length, 1);
  assert.equal(state.writes[0].options.ordered, false);

  const ops = state.writes[0].ops;
  assert.equal(ops.length, 2);

  const u1 = ops.find((op) => op.updateOne.filter.userId.value === 'u1');
  const u2 = ops.find((op) => op.updateOne.filter.userId.value === 'u2');
  assert.deepEqual(u1.updateOne.filter.clientId.value, 'c1');
  assert.deepEqual([...u1.updateOne.update.$addToSet.grants.$each].sort(), ['assignedTo', 'assignedUsers']);
  assert.deepEqual([...u2.updateOne.update.$addToSet.grants.$each], ['assignedUsers']);
  assert.equal(u1.updateOne.update.$set.purgeId, 'purge-1');
  assert.equal(u1.updateOne.upsert, true);
});

test('capture never includes a plan document or a task without a client', async () => {
  const tasks = [
    { _id: 'p1', clientId: 'c9', assignedTo: 'u1', isListedInPlans: true },
    { _id: 't1', clientId: null, assignedTo: 'u1' },
    { _id: 't2', clientId: 'c1', assignedTo: null, assignedUsers: [] },
  ];

  const count = await scope.captureTaskAssignments(tasks, 'purge-1');

  assert.equal(count, 0);
  assert.equal(state.writes.length, 0);
});

test('an empty result set writes nothing', async () => {
  const count = await scope.captureTaskAssignments([], 'purge-1');
  assert.equal(count, 0);
  assert.equal(state.writes.length, 0);
});

test('a re-run unions grants instead of replacing them', async () => {
  // $addToSet is the only grant mutation used, so an earlier grant can never be
  // dropped by a later purge that sees only the other form.
  await scope.captureTaskAssignments(
    [{ _id: 't1', clientId: 'c1', assignedUsers: [{ userId: 'u1' }] }],
    'purge-2'
  );

  const op = state.writes[0].ops[0];
  assert.deepEqual(Object.keys(op.updateOne.update).sort(), ['$addToSet', '$set']);
  assert.equal(op.updateOne.update.$set.purgeId, 'purge-2');
});
