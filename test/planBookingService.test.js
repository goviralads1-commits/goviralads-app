'use strict';

// =============================================================================
// Behavioural checks for the approval-time capacity transaction
// =============================================================================
// The three Mongoose models are replaced by an in-memory stand-in so the
// approval path can run without a database, .env, payment access or network.
//
// The stand-in deliberately reproduces the two database behaviours this feature
// depends on:
//   * a counter update is a CONDITIONAL write (its predicate is re-evaluated
//     against committed state when the transaction commits);
//   * the losing transaction raises MongoDB's WriteConflict (code 112 with the
//     TransientTransactionError label), which the route maps to a 409.
//
// LIMIT: this is a simulation. A real MongoDB replica-set transaction
// (snapshot isolation, lock contention, oplog rollback) is NOT exercised here.
// See the verification report for what was and was not verified against a real
// server.
// =============================================================================

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MODEL_PATHS = {
  counter: path.join(ROOT, 'src', 'models', 'PlanBookingDay.js'),
  order: path.join(ROOT, 'src', 'models', 'Order.js'),
  task: path.join(ROOT, 'src', 'models', 'Task.js'),
  masterService: path.join(ROOT, 'src', 'services', 'bookingMasterService.js'),
};

// ---------------------------------------------------------------------------
// In-memory state
// ---------------------------------------------------------------------------
const state = {
  counters: [],
  plans: [],
  orders: [],
  calls: [],
  failUpdate: null,
  // Global Bookings ON/OFF as seen by the service under test. ON by default so
  // every capacity assertion below runs exactly as it did before the switch.
  bookingMaster: { blocked: false, statusText: null, reopenAt: null },
};

function reset() {
  state.counters.length = 0;
  state.plans.length = 0;
  state.orders.length = 0;
  state.calls.length = 0;
  state.failUpdate = null;
  state.bookingMaster.blocked = false;
  state.bookingMaster.statusText = null;
  state.bookingMaster.reopenAt = null;
}

function record(op, session, filter) {
  state.calls.push({ op, session: session || null, filter });
}

// Dot-path read that also walks arrays, mirroring how MongoDB matches
// 'approvedOrders.key' against every ledger entry.
function getPath(doc, dotted) {
  let current = doc;
  for (const part of dotted.split('.')) {
    if (Array.isArray(current)) {
      current = current.map(entry => (entry == null ? undefined : entry[part]));
    } else if (current == null) {
      return undefined;
    } else {
      current = current[part];
    }
  }
  return current;
}

function isOperatorObject(value) {
  return value
    && typeof value === 'object'
    && !Array.isArray(value)
    && !(value instanceof Date)
    && Object.keys(value).some(key => key.startsWith('$'));
}

function matches(doc, filter) {
  return Object.entries(filter).every(([dotted, condition]) => {
    const value = getPath(doc, dotted);

    if (isOperatorObject(condition)) {
      if ('$in' in condition) {
        return condition.$in.some(candidate => String(candidate) === String(value));
      }
      if ('$ne' in condition) {
        if (Array.isArray(value)) {
          return !value.some(entry => String(entry) === String(condition.$ne));
        }
        return String(value == null ? '' : value) !== String(condition.$ne);
      }
      if ('$lte' in condition && !(Number(value) <= Number(condition.$lte))) return false;
      if ('$gte' in condition && !(new Date(value).getTime() >= new Date(condition.$gte).getTime())) return false;
      if ('$lt' in condition && !(new Date(value).getTime() < new Date(condition.$lt).getTime())) return false;
      return true;
    }

    if (Array.isArray(value)) return value.some(entry => String(entry) === String(condition));
    return String(value) === String(condition);
  });
}

function applyUpdate(doc, update, isInsert) {
  for (const [operator, fields] of Object.entries(update)) {
    if (operator === '$inc') {
      for (const [key, amount] of Object.entries(fields)) {
        doc[key] = (Number(doc[key]) || 0) + Number(amount);
      }
    } else if (operator === '$push') {
      for (const [key, entry] of Object.entries(fields)) {
        if (!Array.isArray(doc[key])) doc[key] = [];
        doc[key].push(entry);
      }
    } else if (operator === '$setOnInsert') {
      if (isInsert) Object.assign(doc, fields);
    } else if (operator === '$set') {
      Object.assign(doc, fields);
    } else {
      throw new Error(`stand-in does not support ${operator}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Query/collection stand-ins
// ---------------------------------------------------------------------------
function makeQuery(exec) {
  const query = {
    _session: null,
    select() { return query; },
    session(value) { query._session = value; return query; },
    lean() { return Promise.resolve().then(() => exec(query._session)); },
    then(onFulfilled, onRejected) { return query.lean().then(onFulfilled, onRejected); },
  };
  return query;
}

function commitBuffer(session) {
  // MongoDB applies a transaction's conditional writes only if the predicate
  // still holds at commit time; the loser of a race gets a WriteConflict.
  for (const operation of session.buffer) {
    if (operation.kind !== 'counter') continue;
    if (!state.counters.some(doc => matches(doc, operation.filter))) {
      const conflict = new Error('WriteConflict');
      conflict.code = 112;
      conflict.errorLabels = ['TransientTransactionError'];
      throw conflict;
    }
  }
  for (const operation of session.buffer) {
    const target = state.counters.find(doc => matches(doc, operation.filter));
    applyUpdate(target, operation.update, false);
  }
  session.buffer = [];
}

let sessionSequence = 0;

function startSession() {
  const session = {
    id: `session-${++sessionSequence}`,
    inTx: false,
    buffer: [],
    result: null,
    startTransaction() {
      session.inTx = true;
      session.buffer = [];
      session.result = null;
    },
    async commitTransaction() {
      if (!session.inTx) throw new Error('commitTransaction without an active transaction');
      commitBuffer(session);
      session.inTx = false;
      session.result = 'commit';
    },
    async abortTransaction() {
      session.buffer = [];
      session.inTx = false;
      session.result = 'abort';
    },
    endSession() {
      session.ended = true;
    },
  };
  return session;
}

const PlanBookingDay = {
  find(filter) {
    return makeQuery((session) => {
      record('counter.find', session, filter);
      return state.counters.filter(doc => matches(doc, filter));
    });
  },
  findOne(filter) {
    return makeQuery((session) => {
      record('counter.findOne', session, filter);
      return state.counters.find(doc => matches(doc, filter)) || null;
    });
  },
  findOneAndUpdate(filter, update, options = {}) {
    return makeQuery((session) => {
      record('counter.findOneAndUpdate', session, filter);
      const existing = state.counters.find(doc => matches(doc, filter));
      if (existing) return existing;
      if (!options.upsert) return null;
      const created = {
        _id: `counter-${state.counters.length + 1}`,
        planId: filter.planId,
        dayKey: filter.dayKey,
        usedCount: 0,
        approvedOrders: [],
      };
      applyUpdate(created, update, true);
      state.counters.push(created);
      return created;
    });
  },
  updateOne(filter, update, options = {}) {
    const session = options.session || null;
    record('counter.updateOne', session, filter);
    if (state.failUpdate) {
      const failure = state.failUpdate;
      state.failUpdate = null;
      return Promise.reject(failure);
    }
    const target = state.counters.find(doc => matches(doc, filter));
    if (!target) return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });

    if (session && session.inTx) {
      session.buffer.push({ kind: 'counter', filter, update });
      return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
    }
    applyUpdate(target, update, false);
    return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
  },
};

const Task = {
  find(filter) {
    return makeQuery((session) => {
      record('task.find', session, filter);
      return state.plans.filter(doc => matches(doc, filter));
    });
  },
  updateOne() {
    return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
  },
};

const Order = {
  find(filter) {
    return makeQuery((session) => {
      record('order.find', session, filter);
      return state.orders.filter(doc => matches(doc, filter));
    });
  },
  findById(id) {
    return makeQuery((session) => {
      record('order.findById', session, filterForId(id));
      return state.orders.find(doc => String(doc._id) === String(id)) || null;
    });
  },
};

function filterForId(id) {
  return { _id: id };
}

const ORDER_STATUS = {
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
};

// ---------------------------------------------------------------------------
// Install the stand-ins, then load the service under test
// ---------------------------------------------------------------------------
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  let resolved = null;
  try {
    resolved = Module._resolveFilename(request, parent, isMain);
  } catch (err) {
    resolved = null;
  }
  if (resolved === MODEL_PATHS.counter) return PlanBookingDay;
  if (resolved === MODEL_PATHS.order) return { Order, ORDER_STATUS };
  if (resolved === MODEL_PATHS.task) return { Task };
  if (resolved === MODEL_PATHS.masterService) {
    return { getBookingMasterGate: async () => ({ ...state.bookingMaster }) };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const service = require('../src/services/planBookingService');
const { businessDayKey } = require('../src/utils/planBooking');

after(() => {
  Module._load = originalLoad;
});

beforeEach(reset);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
// 11:30 IST on 12 Dec 2026 and 11:30 IST on 13 Dec 2026.
const DAY_ONE = new Date('2026-12-12T06:00:00Z');
const DAY_ONE_LATE = new Date('2026-12-12T18:29:00Z'); // 23:59 IST 12 Dec
const DAY_TWO_EARLY = new Date('2026-12-12T18:31:00Z'); // 00:01 IST 13 Dec
const DAY_TWO = new Date('2026-12-13T06:00:00Z');

function definePlan(id, options = {}) {
  const plan = {
    _id: id,
    title: options.title || `Plan ${id}`,
    bookingControlEnabled: options.enabled !== false,
    dailyBookingLimit: options.limit || 0,
    bookingClosedMode: 'NONE',
    bookingReopenAt: null,
    bookingStatusText: 'Slots Booked',
  };
  state.plans.push(plan);
  return plan;
}

function orderDoc(id, items, status = ORDER_STATUS.PENDING_APPROVAL) {
  return { _id: id, orderStatus: status, items };
}

function line(planId, quantity) {
  return { planId, quantity };
}

function counterFor(planId, now = DAY_ONE) {
  const dayKey = businessDayKey(now);
  return state.counters.find(doc => String(doc.planId) === String(planId) && doc.dayKey === dayKey);
}

async function prepare(planId, now = DAY_ONE) {
  const plan = state.plans.find(doc => String(doc._id) === String(planId));
  return service.ensureDayCounter(plan, now);
}

// Mirrors the route: verify+consume inside the session, then commit or abort.
async function approve(order, now = DAY_ONE) {
  const session = startSession();
  session.startTransaction();
  try {
    const result = await service.reserveApprovalCapacity(order, session, now);
    if (!result.ok) {
      await session.abortTransaction();
      return { ...result, committed: false, session };
    }
    await session.commitTransaction();
    return { ...result, committed: true, session };
  } catch (err) {
    await session.abortTransaction();
    throw err;
  }
}

function counterWrites() {
  return state.calls.filter(call => call.op === 'counter.updateOne');
}

// ---------------------------------------------------------------------------
// 1. Capacity is measured in the Tasks an approval creates
// ---------------------------------------------------------------------------
test('an approved order for 4 videos consumes 4 of the plan day', async () => {
  definePlan('plan-a', { limit: 10 });
  await prepare('plan-a');

  const result = await approve(orderDoc('order-1', [line('plan-a', 4)]));

  assert.equal(result.ok, true);
  assert.equal(result.committed, true);
  assert.deepEqual(result.consumed, [{ planId: 'plan-a', tasks: 4 }]);
  assert.equal(counterFor('plan-a').usedCount, 4);
  assert.deepEqual(
    counterFor('plan-a').approvedOrders.map(entry => ({ key: entry.key, tasks: entry.tasks })),
    [{ key: 'order-1:plan-a', tasks: 4 }]
  );
});

test('3 tasks consume 3, leaving 1, and another client takes the last 1', async () => {
  definePlan('plan-a', { limit: 4 });
  await prepare('plan-a');

  const first = await approve(orderDoc('order-1', [line('plan-a', 3)]));
  assert.equal(first.ok, true);
  assert.equal(counterFor('plan-a').usedCount, 3);

  // A different client's order: the counter has no client dimension.
  const second = await approve(orderDoc('order-2', [line('plan-a', 1)]));
  assert.equal(second.ok, true);
  assert.equal(counterFor('plan-a').usedCount, 4);
  assert.equal(counterFor('plan-a').approvedOrders.length, 2);

  const third = await approve(orderDoc('order-3', [line('plan-a', 1)]));
  assert.equal(third.ok, false);
  assert.equal(third.committed, false);
  assert.match(third.reason, /"Plan plan-a" needs 1 task but only 0 of 4 daily capacity remains \(4 used\)/);
  assert.equal(counterFor('plan-a').usedCount, 4);
});

test('an order requiring 2 is blocked entirely when only 1 remains', async () => {
  definePlan('plan-a', { limit: 4 });
  await prepare('plan-a');
  await approve(orderDoc('order-1', [line('plan-a', 3)]));

  const before = counterFor('plan-a').usedCount;
  const writesBefore = counterWrites().length;

  const blocked = await approve(orderDoc('order-2', [line('plan-a', 2)]));

  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /needs 2 tasks but only 1 of 4 daily capacity remains \(3 used\)/);
  assert.deepEqual(blocked.blocked.map(entry => entry.reason), ['CAPACITY']);
  assert.equal(counterFor('plan-a').usedCount, before, 'no capacity is partially consumed');
  assert.equal(counterWrites().length, writesBefore, 'no counter write is attempted when blocked');
});

test('two lines of the same plan are added together for one approval', async () => {
  definePlan('plan-a', { limit: 4 });
  await prepare('plan-a');

  const result = await approve(orderDoc('order-1', [line('plan-a', 2), line('plan-a', 1)]));

  assert.equal(result.ok, true);
  assert.deepEqual(result.consumed, [{ planId: 'plan-a', tasks: 3 }]);
  assert.equal(counterFor('plan-a').usedCount, 3);
});

// ---------------------------------------------------------------------------
// 2. Only approval consumes capacity
// ---------------------------------------------------------------------------
test('pending, payment-pending and rejected orders consume zero', async () => {
  definePlan('plan-a', { limit: 4 });
  state.orders.push(
    { _id: 'o-pending', orderStatus: ORDER_STATUS.PENDING_APPROVAL, items: [line('plan-a', 5)], approvedAt: DAY_ONE },
    { _id: 'o-rejected', orderStatus: ORDER_STATUS.REJECTED, items: [line('plan-a', 4)], approvedAt: DAY_ONE },
    { _id: 'o-payment', orderStatus: 'PAYMENT_PENDING', items: [line('plan-a', 3)], approvedAt: DAY_ONE }
  );

  assert.equal(await service.countTasksToday('plan-a', DAY_ONE), 0);

  // Preparing counters for a still-pending order seeds an empty day.
  await service.prepareDayCountersForOrder('o-pending', DAY_ONE);
  assert.equal(counterFor('plan-a').usedCount, 0);
});

test('the day seed counts approved orders only, for that plan and that IST day', async () => {
  definePlan('plan-a', { limit: 10 });
  state.orders.push(
    { _id: 'o-ok', orderStatus: ORDER_STATUS.APPROVED, items: [line('plan-a', 3)], approvedAt: DAY_ONE },
    { _id: 'o-other-plan', orderStatus: ORDER_STATUS.APPROVED, items: [line('plan-b', 9)], approvedAt: DAY_ONE },
    { _id: 'o-yesterday', orderStatus: ORDER_STATUS.APPROVED, items: [line('plan-a', 7)], approvedAt: DAY_TWO },
    { _id: 'o-pending', orderStatus: ORDER_STATUS.PENDING_APPROVAL, items: [line('plan-a', 5)], approvedAt: DAY_ONE }
  );

  assert.equal(await service.countTasksToday('plan-a', DAY_ONE), 3);

  await prepare('plan-a', DAY_ONE);
  assert.equal(counterFor('plan-a', DAY_ONE).usedCount, 3);
  assert.deepEqual(
    counterFor('plan-a', DAY_ONE).approvedOrders.map(entry => entry.key),
    ['o-ok:plan-a']
  );
});

// ---------------------------------------------------------------------------
// 3. One transaction: capacity, Tasks and the order status
// ---------------------------------------------------------------------------
test('every read and write of the approval path receives the transaction session', async () => {
  definePlan('plan-a', { limit: 10 });
  await prepare('plan-a');
  state.calls.length = 0;

  const session = startSession();
  session.startTransaction();
  const result = await service.reserveApprovalCapacity(orderDoc('order-1', [line('plan-a', 4)]), session, DAY_ONE);
  await session.commitTransaction();

  assert.equal(result.ok, true);
  const transactional = state.calls.filter(call => call.op !== 'order.findById');
  assert.ok(transactional.some(call => call.op === 'task.find'));
  assert.ok(transactional.some(call => call.op === 'counter.find'));
  assert.ok(transactional.some(call => call.op === 'counter.updateOne'));
  assert.ok(
    transactional.every(call => call.session === session),
    'no capacity read or write escapes the approval session'
  );
});

test('a failure after consuming capacity leaves nothing committed once the transaction aborts', async () => {
  definePlan('plan-a', { limit: 10 });
  await prepare('plan-a');
  await approve(orderDoc('order-1', [line('plan-a', 2)]));
  const committedBefore = counterFor('plan-a').usedCount;

  const session = startSession();
  session.startTransaction();
  const reserved = await service.reserveApprovalCapacity(orderDoc('order-2', [line('plan-a', 4)]), session, DAY_ONE);
  assert.equal(reserved.ok, true);

  // Task creation fails inside the same transaction: the route aborts.
  await session.abortTransaction();

  assert.equal(counterFor('plan-a').usedCount, committedBefore);
  assert.equal(counterFor('plan-a').approvedOrders.length, 1);
  assert.equal(session.result, 'abort');
});

test('a counter write error propagates so the route can abort the approval', async () => {
  definePlan('plan-a', { limit: 10 });
  await prepare('plan-a');

  const session = startSession();
  session.startTransaction();
  state.failUpdate = new Error('simulated write failure');

  await assert.rejects(
    () => service.reserveApprovalCapacity(orderDoc('order-1', [line('plan-a', 4)]), session, DAY_ONE),
    /simulated write failure/
  );
  await session.abortTransaction();
  assert.equal(counterFor('plan-a').usedCount, 0);
});

test('a plan without capacity control is left untouched', async () => {
  definePlan('plan-legacy', { enabled: false, limit: 4 });
  await prepare('plan-legacy');

  const result = await approve(orderDoc('order-1', [line('plan-legacy', 9)]));

  assert.equal(result.ok, true);
  assert.deepEqual(result.consumed, []);
  assert.equal(counterWrites().length, 0);
  assert.equal(counterFor('plan-legacy').usedCount, 0);
});

// ---------------------------------------------------------------------------
// 4. Idempotency and concurrency
// ---------------------------------------------------------------------------
test('a duplicate approval cannot double count the same order and plan', async () => {
  definePlan('plan-a', { limit: 4 });
  await prepare('plan-a');

  await approve(orderDoc('order-1', [line('plan-a', 4)]));
  assert.equal(counterFor('plan-a').usedCount, 4);

  // Retry of the very same order while the day is already full: still a no-op,
  // never a second consumption and never a capacity block.
  const duplicate = await approve(orderDoc('order-1', [line('plan-a', 4)]));

  assert.equal(duplicate.ok, true);
  assert.deepEqual(duplicate.consumed, []);
  assert.equal(counterFor('plan-a').usedCount, 4);
  assert.equal(counterFor('plan-a').approvedOrders.length, 1);
});

test('concurrent approvals can never exceed the remaining capacity', async () => {
  definePlan('plan-a', { limit: 4 });
  await prepare('plan-a');
  await approve(orderDoc('seed', [line('plan-a', 3)]));
  assert.equal(counterFor('plan-a').usedCount, 3);

  const sessionOne = startSession();
  const sessionTwo = startSession();
  sessionOne.startTransaction();
  sessionTwo.startTransaction();

  const [first, second] = await Promise.all([
    service.reserveApprovalCapacity(orderDoc('race-1', [line('plan-a', 1)]), sessionOne, DAY_ONE),
    service.reserveApprovalCapacity(orderDoc('race-2', [line('plan-a', 1)]), sessionTwo, DAY_ONE),
  ]);

  // Both pre-checks see the same single remaining slot.
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);

  await sessionOne.commitTransaction();
  await assert.rejects(
    () => sessionTwo.commitTransaction(),
    err => err.code === 112 && err.errorLabels.includes('TransientTransactionError')
  );
  await sessionTwo.abortTransaction();

  assert.equal(counterFor('plan-a').usedCount, 4, 'the day never exceeds its limit');
  assert.equal(counterFor('plan-a').approvedOrders.length, 2);
});

// ---------------------------------------------------------------------------
// 5. Multiple plans
// ---------------------------------------------------------------------------
test('multiple plans are counted independently', async () => {
  definePlan('plan-a', { limit: 4 });
  definePlan('plan-b', { limit: 4 });
  await prepare('plan-a');
  await prepare('plan-b');

  await approve(orderDoc('order-a', [line('plan-a', 4)]));

  const planB = await approve(orderDoc('order-b', [line('plan-b', 2)]));
  assert.equal(planB.ok, true);
  assert.equal(counterFor('plan-b').usedCount, 2);

  const planAFull = await approve(orderDoc('order-a2', [line('plan-a', 1)]));
  assert.equal(planAFull.ok, false);
  assert.equal(counterFor('plan-a').usedCount, 4);
});

test('an order spanning a full plan and a free plan creates nothing at all', async () => {
  definePlan('plan-a', { limit: 4 });
  definePlan('plan-b', { limit: 4 });
  await prepare('plan-a');
  await prepare('plan-b');
  await approve(orderDoc('order-a', [line('plan-a', 4)]));

  const writesBefore = counterWrites().length;
  const result = await approve(orderDoc('order-mixed', [line('plan-a', 1), line('plan-b', 1)]));

  assert.equal(result.ok, false);
  assert.equal(result.blocked.length, 1);
  assert.equal(result.blocked[0].planId, 'plan-a');
  assert.equal(counterFor('plan-b').usedCount, 0, 'the free plan is not partially consumed');
  assert.equal(counterWrites().length, writesBefore, 'no counter is written for a blocked order');
});

// ---------------------------------------------------------------------------
// 6. Admin limit changes
// ---------------------------------------------------------------------------
test('raising the limit immediately opens the extra inventory', async () => {
  const plan = definePlan('plan-a', { limit: 4 });
  await prepare('plan-a');
  await approve(orderDoc('order-1', [line('plan-a', 4)]));

  const closed = await approve(orderDoc('order-2', [line('plan-a', 1)]));
  assert.equal(closed.ok, false);

  plan.dailyBookingLimit = 10;

  const reopened = await approve(orderDoc('order-3', [line('plan-a', 6)]));
  assert.equal(reopened.ok, true);
  assert.equal(counterFor('plan-a').usedCount, 10);
});

test('lowering the limit keeps existing Tasks and blocks further approvals', async () => {
  const plan = definePlan('plan-a', { limit: 10 });
  await prepare('plan-a');
  await approve(orderDoc('order-1', [line('plan-a', 4)]));

  plan.dailyBookingLimit = 3;

  const blocked = await approve(orderDoc('order-2', [line('plan-a', 1)]));
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /only 0 of 3 daily capacity remains \(4 used\)/);

  // The already-approved work is neither deleted nor reversed.
  assert.equal(counterFor('plan-a').usedCount, 4);
  assert.equal(counterFor('plan-a').approvedOrders.length, 1);

  // Raising it again above the used amount unblocks immediately.
  plan.dailyBookingLimit = 5;
  const unblocked = await approve(orderDoc('order-3', [line('plan-a', 1)]));
  assert.equal(unblocked.ok, true);
  assert.equal(counterFor('plan-a').usedCount, 5);
});

// ---------------------------------------------------------------------------
// 7. IST midnight reset
// ---------------------------------------------------------------------------
test('capacity resets at IST midnight and the previous day is preserved', async () => {
  definePlan('plan-a', { limit: 4 });

  await prepare('plan-a', DAY_ONE_LATE);
  const late = await approve(orderDoc('order-1', [line('plan-a', 4)]), DAY_ONE_LATE);
  assert.equal(late.ok, true);
  assert.equal(counterFor('plan-a', DAY_ONE_LATE).usedCount, 4);
  assert.equal(businessDayKey(DAY_ONE_LATE), '2026-12-12');

  await prepare('plan-a', DAY_TWO_EARLY);
  assert.equal(businessDayKey(DAY_TWO_EARLY), '2026-12-13');
  assert.equal(counterFor('plan-a', DAY_TWO_EARLY).usedCount, 0);

  const nextDay = await approve(orderDoc('order-2', [line('plan-a', 4)]), DAY_TWO_EARLY);
  assert.equal(nextDay.ok, true);
  assert.equal(counterFor('plan-a', DAY_TWO_EARLY).usedCount, 4);
  assert.equal(counterFor('plan-a', DAY_ONE_LATE).usedCount, 4, 'the previous day is untouched');
});

test('a counter from another day never counts against today', async () => {
  definePlan('plan-a', { limit: 4 });
  await prepare('plan-a', DAY_TWO);

  const stale = { dayKey: '2026-12-12', usedCount: 4, approvedOrders: [] };

  const { usedCountForDay } = require('../src/utils/planBooking');
  assert.equal(usedCountForDay(stale, DAY_TWO), 0);
});

// ---------------------------------------------------------------------------
// 8. Global Bookings ON/OFF master switch
// ---------------------------------------------------------------------------
// The switch is an override IN FRONT of the per-plan capacity rules. The tests
// above prove the capacity behaviour itself is unchanged while it is ON.
test('master ON leaves the per-plan capacity rules in charge', async () => {
  const plan = definePlan('plan-a', { limit: 4 });
  await prepare('plan-a', DAY_TWO);

  const block = await service.assertBookingOpenForPlans([plan], DAY_TWO);
  assert.equal(block, null, 'daily capacity is still available');

  assert.deepEqual(await service.getCustomerBooking(plan, DAY_TWO), { available: true, statusText: null });
});

test('master ON still blocks once the plan daily capacity is exhausted', async () => {
  const plan = definePlan('plan-a', { limit: 2 });
  await prepare('plan-a', DAY_TWO);
  await approve(orderDoc('order-1', [line('plan-a', 2)]), DAY_TWO);

  const block = await service.assertBookingOpenForPlans([plan], DAY_TWO);
  assert.equal(block.closedBy, 'DAILY_CAPACITY');

  assert.deepEqual(await service.getCustomerBooking(plan, DAY_TWO), {
    available: false,
    statusText: 'Slots Booked',
  });
});

test('master OFF blocks booking even though daily capacity is available', async () => {
  const plan = definePlan('plan-a', { limit: 4 });
  await prepare('plan-a', DAY_TWO);
  state.bookingMaster.blocked = true;
  state.bookingMaster.statusText = 'Bookings Paused';

  const block = await service.assertBookingOpenForPlans([plan], DAY_TWO);
  assert.equal(block.closedBy, 'MASTER');
  assert.equal(block.statusText, 'Bookings Paused');

  assert.deepEqual(await service.getCustomerBooking(plan, DAY_TWO), {
    available: false,
    statusText: 'Bookings Paused',
  });

  const map = await service.buildCustomerBookingMap([plan], DAY_TWO);
  assert.deepEqual(map.get('plan-a'), { available: false, statusText: 'Bookings Paused' });

  // Nothing was consumed or released while the switch was OFF.
  assert.equal(counterFor('plan-a', DAY_TWO).usedCount, 0);
});

test('turning the master switch back ON restores the existing capacity rules', async () => {
  const plan = definePlan('plan-a', { limit: 4 });
  await prepare('plan-a', DAY_TWO);

  state.bookingMaster.blocked = true;
  state.bookingMaster.statusText = 'Bookings Paused';
  assert.equal((await service.getCustomerBooking(plan, DAY_TWO)).available, false);

  state.bookingMaster.blocked = false;
  state.bookingMaster.statusText = null;
  assert.deepEqual(await service.getCustomerBooking(plan, DAY_TWO), { available: true, statusText: null });
});
