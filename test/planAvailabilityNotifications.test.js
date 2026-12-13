'use strict';

// =============================================================================
// Client-controlled plan availability notifications
// =============================================================================
// The availability service is exercised against in-memory stand-ins for the two
// new models, the plan document, the booking calculation and the notification
// writer. No database, .env, network or Firebase is required.
//
// The stand-ins reproduce the behaviours this feature depends on:
//   * a snapshot write is CONDITIONAL on the previously observed value, so only
//     one pass can act on a transition;
//   * a subscriber claim is a conditional ACTIVE -> NOTIFYING write, so two
//     passes cannot both notify the same client;
//   * buildCustomerBookingMap is the ONLY source of availability, which is the
//     same function the customer plan endpoints use;
//   * range filters ($gte/$lt/$lte) use the same type bracketing as MongoDB, so
//     the retry backoff gate behaves like the real query;
//   * a persisted Notification is the evidence the stuck-NOTIFYING recovery
//     reads, so a recovery can never resend an alert that already exists.
//
// LIMIT: this is a simulation of the persistence semantics, not a real MongoDB
// server. It proves the decision logic and the state transitions, not replica
// set behaviour.
// =============================================================================

const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PATHS = {
  taskModel: path.join(ROOT, 'src', 'models', 'Task.js'),
  snapshotModel: path.join(ROOT, 'src', 'models', 'PlanAvailabilitySnapshot.js'),
  subscriptionModel: path.join(ROOT, 'src', 'models', 'PlanAvailabilitySubscription.js'),
  bookingService: path.join(ROOT, 'src', 'services', 'planBookingService.js'),
  notificationService: path.join(ROOT, 'src', 'services', 'notificationService.js'),
  notificationModel: path.join(ROOT, 'src', 'models', 'Notification.js'),
};

// ---------------------------------------------------------------------------
// In-memory state
// ---------------------------------------------------------------------------
const state = {
  plans: [],
  availability: new Map(), // planId -> { available, statusText }
  // Mirrors the Booking Master: while blocked EVERY plan is unavailable,
  // whatever per-plan capacity remains.
  masterBlocked: false,
  snapshots: [],
  subscriptions: [],
  notifications: [],
  failForClientIds: new Set(), // createNotification throws for these recipients
  // One subscriber's CLAIM write fails (a transient database error on that single
  // row), while every other write still succeeds.
  failClaimForClientIds: new Set(),
  // Reading the subscriber list of one plan fails.
  failSubscriberFindForPlanIds: new Set(),
  // When true, every subscription updateOne throws: reproduces a bookkeeping
  // write dying after the alert was already created (or after a failed send).
  blockSubscriptionWrites: false,
  // Timestamp stamped on created notifications, so recovery timelines are
  // deterministic instead of depending on the wall clock.
  clock: null,
  calls: [],
};

function reset() {
  state.plans.length = 0;
  state.availability.clear();
  state.masterBlocked = false;
  state.snapshots.length = 0;
  state.subscriptions.length = 0;
  state.notifications.length = 0;
  state.failForClientIds.clear();
  state.failClaimForClientIds.clear();
  state.failSubscriberFindForPlanIds.clear();
  state.blockSubscriptionWrites = false;
  state.clock = null;
  state.calls.length = 0;
}

const id = (value) => String(value);

function getPath(doc, dotted) {
  let current = doc;
  for (const part of dotted.split('.')) {
    if (current == null) return undefined;
    current = current[part];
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

function compareValues(left, right) {
  const leftTime = left instanceof Date ? left.getTime() : left;
  const rightTime = right instanceof Date ? right.getTime() : right;
  if (typeof leftTime === 'number' && typeof rightTime === 'number') {
    return leftTime - rightTime;
  }
  return id(leftTime) < id(rightTime) ? -1 : id(leftTime) > id(rightTime) ? 1 : 0;
}

function matchesCondition(value, condition) {
  // MongoDB treats a bare null as "null OR missing", which is how the watcher is
  // scoped to marketplace plans (clientId: null).
  if (condition === null) return value === null || value === undefined;
  if (!isOperatorObject(condition)) return id(value) === id(condition);
  return Object.entries(condition).every(([operator, operand]) => {
    if (operator === '$in') {
      return operand.some(candidate => id(candidate) === id(value));
    }
    if (operator === '$ne') return id(value) !== id(operand);
    // MongoDB type bracketing: an unset/null field never satisfies a Date bound.
    if (value === null || value === undefined) return false;
    if (operator === '$gte') return compareValues(value, operand) >= 0;
    if (operator === '$lte') return compareValues(value, operand) <= 0;
    if (operator === '$lt') return compareValues(value, operand) < 0;
    return true;
  });
}

function matches(doc, filter) {
  return Object.entries(filter || {}).every(([dotted, condition]) => {
    if (dotted === '$or') return condition.some(clause => matches(doc, clause));
    return matchesCondition(getPath(doc, dotted), condition);
  });
}

function applyUpdate(doc, update, isInsert) {
  for (const [operator, fields] of Object.entries(update || {})) {
    if (operator === '$set') {
      Object.assign(doc, fields);
    } else if (operator === '$setOnInsert') {
      if (isInsert) Object.assign(doc, fields);
    } else if (operator === '$inc') {
      for (const [key, amount] of Object.entries(fields)) {
        doc[key] = (Number(doc[key]) || 0) + Number(amount);
      }
    } else {
      throw new Error(`stand-in does not support ${operator}`);
    }
  }
}

function makeQuery(exec) {
  const query = {
    select() { return query; },
    lean() { return Promise.resolve().then(exec); },
    then(onFulfilled, onRejected) { return query.lean().then(onFulfilled, onRejected); },
  };
  return query;
}

// ---------------------------------------------------------------------------
// Model stand-ins
// ---------------------------------------------------------------------------
let subscriptionSequence = 0;

const PlanAvailabilitySubscription = {
  find(filter) {
    return makeQuery(() => {
      state.calls.push({ op: 'subscription.find', filter });
      // Fault injection: reading ONE plan's subscribers fails.
      if (
        filter
        && !isOperatorObject(filter.planId)
        && state.failSubscriberFindForPlanIds.has(id(filter.planId))
      ) {
        throw new Error('subscriber read unavailable');
      }
      return state.subscriptions.filter(doc => matches(doc, filter));
    });
  },
  findOne(filter) {
    return makeQuery(() => {
      state.calls.push({ op: 'subscription.findOne', filter });
      return state.subscriptions.find(doc => matches(doc, filter)) || null;
    });
  },
  findOneAndUpdate(filter, update, options = {}) {
    state.calls.push({ op: 'subscription.findOneAndUpdate', filter, update });
    const existing = state.subscriptions.find(doc => matches(doc, filter));
    if (existing) {
      // Fault injection: THIS subscriber's claim write fails. Only claim writes are
      // targeted (they address one row by _id), never the subscription upsert.
      if (filter._id && state.failClaimForClientIds.has(id(existing.clientId))) {
        return Promise.reject(new Error('claim write unavailable'));
      }
      applyUpdate(existing, update, false);
      return Promise.resolve(existing);
    }
    if (!options.upsert) return Promise.resolve(null);
    const created = {
      _id: `sub-${++subscriptionSequence}`,
      failureCount: 0,
      deliveryAttempts: 0,
      nextRetryAt: null,
      lastFailureAt: null,
      notifiedAt: null,
      cancelledAt: null,
      claimedAt: null,
      notificationId: null,
      ...filter,
    };
    applyUpdate(created, update, true);
    state.subscriptions.push(created);
    return Promise.resolve(created);
  },
  updateOne(filter, update) {
    state.calls.push({ op: 'subscription.updateOne', filter, update });
    if (state.blockSubscriptionWrites) {
      return Promise.reject(new Error('subscription write unavailable'));
    }
    const target = state.subscriptions.find(doc => matches(doc, filter));
    if (!target) return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
    applyUpdate(target, update, false);
    return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
  },
};

const PlanAvailabilitySnapshot = {
  find(filter) {
    return makeQuery(() => {
      const ids = filter?.planId?.$in;
      const rows = state.snapshots.filter(doc => (
        Array.isArray(ids) ? ids.some(candidate => id(candidate) === id(doc.planId)) : true
      ));
      return rows;
    });
  },
  updateOne(filter, update) {
    state.calls.push({ op: 'snapshot.updateOne', filter, update });
    const target = state.snapshots.find(doc => matches(doc, filter));
    if (!target) return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
    applyUpdate(target, update, false);
    return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
  },
  bulkWrite(operations) {
    state.calls.push({ op: 'snapshot.bulkWrite', count: operations.length });
    for (const operation of operations) {
      const { filter, update } = operation.updateOne;
      const exists = state.snapshots.some(doc => id(doc.planId) === id(filter.planId));
      if (exists) continue;
      const created = { planId: filter.planId, lastTransitionAt: null };
      applyUpdate(created, update, true);
      state.snapshots.push(created);
    }
    return Promise.resolve({ ok: 1 });
  },
};

const Task = {
  find(filter) {
    return makeQuery(() => {
      state.calls.push({ op: 'task.find', filter });
      return state.plans.filter(doc => matches(doc, filter));
    });
  },
};

// Read-only view of persisted notifications, used by the stuck-claim recovery.
const Notification = {
  findOne(filter) {
    state.calls.push({ op: 'notification.findOne', filter });
    const query = {
      sort() { return query; },
      select() { return query; },
      lean() {
        const rows = state.notifications
          .filter(doc => matches(doc, filter))
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
        return Promise.resolve(rows[0] || null);
      },
      then(onFulfilled, onRejected) { return query.lean().then(onFulfilled, onRejected); },
    };
    return query;
  },
};

const planBookingService = {
  async buildCustomerBookingMap(plans) {
    state.calls.push({ op: 'buildCustomerBookingMap', plans: plans.map(plan => id(plan._id)) });
    const map = new Map();
    plans.forEach((plan) => {
      // Booking Master OFF closes EVERY plan, exactly like the real service.
      if (state.masterBlocked) {
        map.set(id(plan._id), { available: false, statusText: 'Bookings are temporarily closed' });
        return;
      }
      const entry = state.availability.get(id(plan._id)) || { available: true, statusText: null };
      map.set(id(plan._id), { ...entry });
    });
    return map;
  },
};

const NOTIFICATION_TYPES = { PLAN_AVAILABLE: 'PLAN_AVAILABLE' };
const ENTITY_TYPES = { PLAN: 'PLAN' };

async function createNotification(data) {
  state.calls.push({ op: 'createNotification', data });
  if (state.failForClientIds.has(id(data.recipientId))) {
    throw new Error('push provider unavailable');
  }
  const notification = {
    _id: `notification-${state.notifications.length + 1}`,
    recipientId: data.recipientId,
    type: data.type,
    title: data.title,
    message: data.message,
    relatedEntity: data.relatedEntity,
    createdAt: state.clock ? new Date(state.clock) : new Date(),
  };
  state.notifications.push(notification);
  return notification;
}

// ---------------------------------------------------------------------------
// Install stand-ins, then load the service under test
// ---------------------------------------------------------------------------
const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  let resolved = null;
  try {
    resolved = Module._resolveFilename(request, parent, isMain);
  } catch (err) {
    resolved = null;
  }
  if (resolved === PATHS.taskModel) return { Task };
  if (resolved === PATHS.notificationModel) return Notification;
  if (resolved === PATHS.snapshotModel) return PlanAvailabilitySnapshot;
  if (resolved === PATHS.subscriptionModel) return PlanAvailabilitySubscription;
  if (resolved === PATHS.bookingService) return planBookingService;
  if (resolved === PATHS.notificationService) {
    return { createNotification, NOTIFICATION_TYPES, ENTITY_TYPES };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const service = require('../src/services/planAvailabilityNotificationService');

after(() => {
  Module._load = originalLoad;
});

beforeEach(reset);

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
function definePlan(planId, title = `Plan ${planId}`, overrides = {}) {
  const plan = {
    _id: planId,
    title,
    isListedInPlans: true,
    isActivePlan: true,
    // Marketplace plan by default: the watcher only observes these.
    clientId: null,
    ...overrides,
  };
  state.plans.push(plan);
  return plan;
}

function setAvailable(planId, available, statusText = available ? null : 'Slots Booked') {
  state.availability.set(planId, { available, statusText });
}

function subscriptionFor(clientId, planId) {
  return state.subscriptions.find(
    doc => id(doc.clientId) === id(clientId) && id(doc.planId) === id(planId)
  );
}

function notificationsFor(clientId) {
  return state.notifications.filter(doc => id(doc.recipientId) === id(clientId));
}

// A seeded baseline pass: the plan has been observed as full and nobody was
// notified, which is the normal starting point before a client subscribes.
async function seed(planId, available = false, now = new Date('2026-12-13T06:00:00Z')) {
  setAvailable(planId, available);
  return service.runAvailabilityPass(now);
}

// ---------------------------------------------------------------------------
// 1. Full plan + subscription ON -> notification when available
// ---------------------------------------------------------------------------
test('a subscribed client is notified when a full plan becomes available', async () => {
  definePlan('plan-a', 'Launch Campaign');
  setAvailable('plan-a', false);
  const seeded = await service.runAvailabilityPass();
  assert.equal(seeded.notified, 0, 'the first observation only seeds the baseline');

  const subscribed = await service.setSubscription('client-a', 'plan-a', true);
  assert.deepEqual(subscribed, { subscribed: true });

  setAvailable('plan-a', true);
  const result = await service.runAvailabilityPass();

  assert.equal(result.transitions, 1);
  assert.equal(result.notified, 1);
  assert.equal(result.failed, 0);
  assert.equal(state.notifications.length, 1);

  const notification = state.notifications[0];
  assert.equal(notification.recipientId, 'client-a');
  assert.equal(notification.type, 'PLAN_AVAILABLE');
  assert.match(notification.title, /Launch Campaign/);
  assert.deepEqual(notification.relatedEntity, { entityType: 'PLAN', entityId: 'plan-a' });
});

// ---------------------------------------------------------------------------
// 2. Full plan + subscription OFF -> no notification
// ---------------------------------------------------------------------------
test('a client who never subscribed is not notified', async () => {
  definePlan('plan-a');
  await seed('plan-a', false);

  setAvailable('plan-a', true);
  const result = await service.runAvailabilityPass();

  assert.equal(result.notified, 0);
  assert.equal(state.notifications.length, 0);
});

test('a client who turned the subscription off is not notified', async () => {
  definePlan('plan-a');
  await seed('plan-a', false);

  await service.setSubscription('client-a', 'plan-a', true);
  const off = await service.setSubscription('client-a', 'plan-a', false);
  assert.deepEqual(off, { subscribed: false });
  assert.equal(subscriptionFor('client-a', 'plan-a').status, 'CANCELLED');

  setAvailable('plan-a', true);
  const result = await service.runAvailabilityPass();

  assert.equal(result.notified, 0);
  assert.equal(state.notifications.length, 0);
});

// ---------------------------------------------------------------------------
// 3. Client A subscribes -> Client B receives nothing
// ---------------------------------------------------------------------------
test('one client subscribing never notifies another client', async () => {
  definePlan('plan-a');
  await seed('plan-a', false);

  await service.setSubscription('client-a', 'plan-a', true);
  setAvailable('plan-a', true);
  await service.runAvailabilityPass();

  assert.equal(notificationsFor('client-a').length, 1);
  assert.equal(notificationsFor('client-b').length, 0);
  // Subscriptions are private: B has no subscription for that plan.
  assert.deepEqual(await service.getSubscription('client-b', 'plan-a'), { subscribed: false });
});

test('two subscribed clients of the same plan each receive exactly one alert', async () => {
  definePlan('plan-a');
  await seed('plan-a', false);

  await service.setSubscription('client-a', 'plan-a', true);
  await service.setSubscription('client-b', 'plan-a', true);
  setAvailable('plan-a', true);
  const result = await service.runAvailabilityPass();

  assert.equal(result.notified, 2);
  assert.equal(notificationsFor('client-a').length, 1);
  assert.equal(notificationsFor('client-b').length, 1);
});

// ---------------------------------------------------------------------------
// 4. Subscription to Plan A does not notify for Plan B
// ---------------------------------------------------------------------------
test('a subscription is scoped to its own plan', async () => {
  definePlan('plan-a', 'Plan A');
  definePlan('plan-b', 'Plan B');
  await seed('plan-a', false);
  await seed('plan-b', false);

  await service.setSubscription('client-a', 'plan-a', true);
  setAvailable('plan-a', true);
  setAvailable('plan-b', true);
  const result = await service.runAvailabilityPass();

  assert.equal(result.notified, 1);
  assert.equal(state.notifications.length, 1);
  assert.equal(id(state.notifications[0].relatedEntity.entityId), 'plan-a');
  assert.match(state.notifications[0].title, /Plan A/);
  // Plan B has no subscribers, so it stayed silent.
  assert.equal(subscriptionFor('client-a', 'plan-b'), undefined);
});

// ---------------------------------------------------------------------------
// 5. Repeated availability checks do not send duplicates
// ---------------------------------------------------------------------------
test('repeated checks while the plan stays available send nothing further', async () => {
  definePlan('plan-a');
  await seed('plan-a', false);
  await service.setSubscription('client-a', 'plan-a', true);

  setAvailable('plan-a', true);
  await service.runAvailabilityPass();

  for (let i = 0; i < 5; i += 1) {
    const repeat = await service.runAvailabilityPass();
    assert.equal(repeat.transitions, 0);
    assert.equal(repeat.notified, 0);
  }

  assert.equal(state.notifications.length, 1);
});

test('a fresh baseline is never enough to notify, even for an active subscriber', async () => {
  definePlan('plan-a');
  setAvailable('plan-a', true);
  await service.setSubscription('client-a', 'plan-a', true);

  const result = await service.runAvailabilityPass();

  assert.equal(result.notified, 0);
  assert.equal(state.notifications.length, 0);
  // Still waiting: the client asked while the plan was bookable.
  assert.deepEqual(await service.getSubscription('client-a', 'plan-a'), { subscribed: true });
});

// ---------------------------------------------------------------------------
// 6. After notification the subscription is automatically deactivated
// ---------------------------------------------------------------------------
test('a successful alert deactivates the subscription and records the notification', async () => {
  definePlan('plan-a');
  await seed('plan-a', false);
  await service.setSubscription('client-a', 'plan-a', true);

  setAvailable('plan-a', true);
  await service.runAvailabilityPass();

  const row = subscriptionFor('client-a', 'plan-a');
  assert.equal(row.status, 'NOTIFIED');
  assert.ok(row.notifiedAt instanceof Date);
  assert.equal(id(row.notificationId), id(state.notifications[0]._id));
  assert.deepEqual(await service.getSubscription('client-a', 'plan-a'), { subscribed: false });
});

// ---------------------------------------------------------------------------
// 7. The client can subscribe again if the plan becomes full again
// ---------------------------------------------------------------------------
test('the client can re-subscribe when the plan fills up again', async () => {
  definePlan('plan-a');
  await seed('plan-a', false);
  await service.setSubscription('client-a', 'plan-a', true);

  setAvailable('plan-a', true);
  await service.runAvailabilityPass();
  assert.equal(state.notifications.length, 1);

  // The plan fills up again. This is a true -> false transition: no alert.
  setAvailable('plan-a', false);
  const refill = await service.runAvailabilityPass();
  assert.equal(refill.notified, 0);

  // Re-subscribing reactivates the SAME row (no duplicate subscription).
  const again = await service.setSubscription('client-a', 'plan-a', true);
  assert.deepEqual(again, { subscribed: true });
  assert.equal(state.subscriptions.length, 1);
  assert.equal(subscriptionFor('client-a', 'plan-a').status, 'ACTIVE');

  setAvailable('plan-a', true);
  const second = await service.runAvailabilityPass();
  assert.equal(second.notified, 1);
  assert.equal(state.notifications.length, 2);
});

// ---------------------------------------------------------------------------
// Delivery failure: retried on the SAME transition, never marked delivered
// ---------------------------------------------------------------------------
test('a failed alert is retried on the SAME transition, with no new reopen', async () => {
  definePlan('plan-a');
  await seed('plan-a', false, new Date('2026-12-13T06:00:00Z'));
  await service.setSubscription('client-a', 'plan-a', true);

  state.failForClientIds.add('client-a');
  setAvailable('plan-a', true);
  const transitionAt = new Date('2026-12-13T06:01:00Z');
  const first = await service.runAvailabilityPass(transitionAt);

  assert.equal(first.failed, 1);
  assert.equal(first.notified, 0);
  assert.equal(state.notifications.length, 0);

  const afterFailure = subscriptionFor('client-a', 'plan-a');
  assert.equal(afterFailure.status, 'ACTIVE', 'still eligible on this transition');
  assert.equal(afterFailure.deliveryAttempts, 1);
  assert.equal(afterFailure.failureCount, 1);
  assert.equal(afterFailure.notifiedAt, null);
  assert.equal(afterFailure.notificationId, null);
  assert.ok(afterFailure.lastFailureAt instanceof Date);
  // Backoff is scheduled instead of retrying on the very next pass.
  assert.ok(afterFailure.nextRetryAt instanceof Date);
  assert.ok(afterFailure.nextRetryAt.getTime() > transitionAt.getTime());

  // Inside the backoff window nothing is attempted.
  const tooEarly = await service.runAvailabilityPass(
    new Date(transitionAt.getTime() + 30 * 1000)
  );
  assert.equal(tooEarly.retries, 0);
  assert.equal(tooEarly.failed, 0);

  // The plan never left availability: the retry is the SAME transition.
  state.failForClientIds.clear();
  const retried = await service.runAvailabilityPass(
    new Date(transitionAt.getTime() + 61 * 1000)
  );
  assert.equal(retried.transitions, 0, 'no second full -> available transition was needed');
  assert.equal(retried.retries, 1);
  assert.equal(retried.notified, 1);
  assert.equal(state.notifications.length, 1);
  assert.equal(subscriptionFor('client-a', 'plan-a').status, 'NOTIFIED');
});

test('a successful retry is delivered exactly once', async () => {
  definePlan('plan-a');
  await seed('plan-a', false, new Date('2026-12-13T06:00:00Z'));
  await service.setSubscription('client-a', 'plan-a', true);

  state.failForClientIds.add('client-a');
  setAvailable('plan-a', true);
  const transitionAt = new Date('2026-12-13T06:01:00Z');
  await service.runAvailabilityPass(transitionAt);

  state.failForClientIds.clear();
  await service.runAvailabilityPass(new Date(transitionAt.getTime() + 61 * 1000));
  assert.equal(state.notifications.length, 1);

  // The plan is still available and the row is no longer ACTIVE: every later
  // pass must be silent, so the retry can never duplicate the alert.
  for (let i = 1; i <= 3; i += 1) {
    const repeat = await service.runAvailabilityPass(
      new Date(transitionAt.getTime() + 61 * 1000 + i * 15 * 60 * 1000)
    );
    assert.equal(repeat.transitions, 0);
    assert.equal(repeat.retries, 0);
    assert.equal(repeat.notified, 0);
  }
  assert.equal(state.notifications.length, 1);
  assert.equal(notificationsFor('client-a').length, 1);
});

test('a repeatedly failing alert stops at the retry limit and stays undelivered', async () => {
  definePlan('plan-a');
  await seed('plan-a', false, new Date('2026-12-13T06:00:00Z'));
  await service.setSubscription('client-a', 'plan-a', true);

  state.failForClientIds.add('client-a');
  setAvailable('plan-a', true);

  let now = new Date('2026-12-13T06:01:00Z');
  await service.runAvailabilityPass(now);

  // Walk well past every backoff so each remaining attempt really runs.
  for (let i = 0; i < 10; i += 1) {
    now = new Date(now.getTime() + 20 * 60 * 1000);
    await service.runAvailabilityPass(now);
  }

  const row = subscriptionFor('client-a', 'plan-a');
  assert.equal(row.deliveryAttempts, service.MAX_DELIVERY_ATTEMPTS);
  assert.equal(row.failureCount, service.MAX_DELIVERY_ATTEMPTS);
  assert.equal(row.status, 'ACTIVE', 'never promoted to NOTIFIED');
  assert.equal(row.notifiedAt, null);
  assert.equal(row.notificationId, null);
  assert.equal(row.nextRetryAt, null, 'no retry is pending after the budget is spent');
  assert.equal(state.notifications.length, 0);

  // A later real transition gives the row a fresh budget.
  state.failForClientIds.clear();
  setAvailable('plan-a', false);
  await service.runAvailabilityPass(new Date(now.getTime() + 60 * 1000));
  setAvailable('plan-a', true);
  const reopened = await service.runAvailabilityPass(new Date(now.getTime() + 120 * 1000));
  assert.equal(reopened.notified, 1);
  assert.equal(state.notifications.length, 1);
  assert.equal(subscriptionFor('client-a', 'plan-a').status, 'NOTIFIED');
});

// ---------------------------------------------------------------------------
// Stuck NOTIFYING recovery (alert created, bookkeeping write lost)
// ---------------------------------------------------------------------------
test('a claim stuck in NOTIFYING is reconciled from the existing alert, never resent', async () => {
  definePlan('plan-a');
  const base = new Date();
  state.clock = base; // timestamp stamped on the created notification
  const baselineAt = new Date(base.getTime() - 60 * 60 * 1000);
  const transitionAt = new Date(base.getTime() - 30 * 60 * 1000);

  await seed('plan-a', false, baselineAt);
  await service.setSubscription('client-a', 'plan-a', true);

  // The alert is created, then the NOTIFIED bookkeeping write fails.
  state.blockSubscriptionWrites = true;
  setAvailable('plan-a', true);
  const delivered = await service.runAvailabilityPass(transitionAt);

  assert.equal(delivered.notified, 1, 'createNotification resolved');
  assert.equal(state.notifications.length, 1);

  const stuck = subscriptionFor('client-a', 'plan-a');
  assert.equal(stuck.status, 'NOTIFYING', 'the row is stuck, as reported');
  assert.equal(stuck.notifiedAt, null);
  assert.equal(stuck.notificationId, null);

  state.blockSubscriptionWrites = false;

  // Before the stale threshold the row is left alone (an in-flight send is
  // never interfered with).
  const early = await service.runAvailabilityPass(
    new Date(transitionAt.getTime() + 60 * 1000)
  );
  assert.equal(early.recovered, 0);
  assert.equal(subscriptionFor('client-a', 'plan-a').status, 'NOTIFYING');

  // The plan is full again at recovery time, so this can only be resolved from
  // the stored alert: it must be marked delivered, not sent again.
  setAvailable('plan-a', false);
  const recovered = await service.runAvailabilityPass(
    new Date(transitionAt.getTime() + service.STALE_CLAIM_MS + 1000)
  );

  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.retries, 0);
  assert.equal(state.notifications.length, 1, 'the alert must NOT be resent');

  const row = subscriptionFor('client-a', 'plan-a');
  assert.equal(row.status, 'NOTIFIED');
  assert.equal(id(row.notificationId), id(state.notifications[0]._id));
  assert.deepEqual(row.notifiedAt, base);
  assert.deepEqual(await service.getSubscription('client-a', 'plan-a'), { subscribed: false });
});

test('an abandoned claim with no created alert becomes retryable on the same transition', async () => {
  definePlan('plan-a');
  const base = new Date();
  state.clock = base;
  const baselineAt = new Date(base.getTime() - 60 * 60 * 1000);
  const transitionAt = new Date(base.getTime() - 30 * 60 * 1000);

  await seed('plan-a', false, baselineAt);
  await service.setSubscription('client-a', 'plan-a', true);

  // Claim persisted, createNotification threw, AND the failure bookkeeping write
  // died: the row is left mid-flight with no alert stored.
  state.failForClientIds.add('client-a');
  state.blockSubscriptionWrites = true;
  setAvailable('plan-a', true);
  const crashed = await service.runAvailabilityPass(transitionAt);

  assert.equal(crashed.notified, 0);
  assert.equal(state.notifications.length, 0);
  const stuck = subscriptionFor('client-a', 'plan-a');
  assert.equal(stuck.status, 'NOTIFYING');
  assert.equal(stuck.deliveryAttempts, 1);

  state.failForClientIds.clear();
  state.blockSubscriptionWrites = false;

  // The plan never stopped being available: recovery frees the row and the SAME
  // pass retries it, because no alert was ever created.
  const recovered = await service.runAvailabilityPass(
    new Date(transitionAt.getTime() + service.STALE_CLAIM_MS + 1000)
  );

  assert.equal(recovered.transitions, 0, 'no new availability transition');
  assert.equal(recovered.recovered, 1);
  assert.equal(state.notifications.length, 1, 'exactly one alert is finally created');

  const row = subscriptionFor('client-a', 'plan-a');
  assert.equal(row.status, 'NOTIFIED');
  assert.equal(row.deliveryAttempts, 2, 'the retry budget continues from the abandoned claim');
  assert.equal(id(row.notificationId), id(state.notifications[0]._id));
});

// ---------------------------------------------------------------------------
// Booking Master OFF -> ON
// ---------------------------------------------------------------------------
test('reopening the Booking Master notifies only genuinely bookable plans', async () => {
  definePlan('plan-bookable', 'Bookable Plan');
  definePlan('plan-full', 'Still Full Plan');

  // Admin switched global bookings OFF. Two plans are waiting: one still has
  // daily capacity, the other is full on its own rules.
  state.masterBlocked = true;
  setAvailable('plan-bookable', true);
  setAvailable('plan-full', false);
  const baseline = await service.runAvailabilityPass(new Date('2026-12-13T06:00:00Z'));
  assert.equal(baseline.transitions, 0);

  await service.setSubscription('client-a', 'plan-bookable', true);
  await service.setSubscription('client-b', 'plan-full', true);

  // Master OFF -> ON. Both plans are re-evaluated at once.
  state.masterBlocked = false;
  const reopened = await service.runAvailabilityPass(new Date('2026-12-13T06:01:00Z'));

  assert.equal(reopened.transitions, 1, 'only the genuinely bookable plan reopened');
  assert.equal(reopened.notified, 1);
  assert.equal(notificationsFor('client-a').length, 1);
  assert.equal(
    notificationsFor('client-b').length,
    0,
    'the plan that is still full must not notify even though the master is ON'
  );
  assert.equal(subscriptionFor('client-b', 'plan-full').status, 'ACTIVE');
});

// ---------------------------------------------------------------------------
// Subscribing while the plan is ALREADY available
// ---------------------------------------------------------------------------
test('subscribing while bookable waits for a real fill-up and reopen', async () => {
  definePlan('plan-a');
  setAvailable('plan-a', true);
  await service.runAvailabilityPass(new Date('2026-12-13T06:00:00Z'));

  await service.setSubscription('client-a', 'plan-a', true);

  // Nothing happens while the plan simply stays available. A fresh subscription
  // is not a retry either (deliveryAttempts is 0).
  for (let i = 1; i <= 3; i += 1) {
    const idle = await service.runAvailabilityPass(
      new Date(`2026-12-13T06:0${i}:30Z`)
    );
    assert.equal(idle.transitions, 0);
    assert.equal(idle.retries, 0);
    assert.equal(idle.notified, 0);
  }
  assert.equal(state.notifications.length, 0);
  assert.deepEqual(await service.getSubscription('client-a', 'plan-a'), { subscribed: true });

  // The plan fills up, then opens again: that is the one alert.
  setAvailable('plan-a', false);
  const filled = await service.runAvailabilityPass(new Date('2026-12-13T06:10:00Z'));
  assert.equal(filled.notified, 0, 'filling up never notifies');

  setAvailable('plan-a', true);
  const reopened = await service.runAvailabilityPass(new Date('2026-12-13T06:11:00Z'));
  assert.equal(reopened.transitions, 1);
  assert.equal(reopened.notified, 1);
  assert.equal(state.notifications.length, 1);
});

// ---------------------------------------------------------------------------
// Delivery-time authorization (B1)
// ---------------------------------------------------------------------------
test('a plan hidden after subscribing is cancelled at delivery time and never announced', async () => {
  const plan = definePlan('plan-a', 'Secret Launch');
  await seed('plan-a', false);
  await service.setSubscription('client-a', 'plan-a', true);

  // The plan is hidden from the catalogue while the alert is still pending.
  plan.visibility = 'HIDDEN';
  setAvailable('plan-a', true);
  const result = await service.runAvailabilityPass();

  assert.equal(result.notified, 0);
  assert.equal(result.cancelled, 1);
  assert.equal(state.notifications.length, 0, 'no title, availability or deep link leaks');

  const row = subscriptionFor('client-a', 'plan-a');
  assert.equal(row.status, 'CANCELLED');
  assert.equal(row.notifiedAt, null);
  assert.equal(row.notificationId, null);

  // It is never resurrected by a later reopen either.
  setAvailable('plan-a', false);
  await service.runAvailabilityPass();
  setAvailable('plan-a', true);
  const later = await service.runAvailabilityPass();
  assert.equal(later.notified, 0);
  assert.equal(later.cancelled, 0, 'a CANCELLED row is no longer a candidate');
  assert.equal(state.notifications.length, 0);
});

test('losing SELECTED visibility or client targeting cancels the alert instead of announcing', async () => {
  const selected = definePlan('plan-selected', 'Selected Plan', {
    visibility: 'SELECTED',
    allowedClients: ['client-a'],
  });
  const targeted = definePlan('plan-targeted', 'Targeted Plan', {
    targetClients: ['client-b'],
  });
  setAvailable('plan-selected', false);
  setAvailable('plan-targeted', false);
  await service.runAvailabilityPass();

  await service.setSubscription('client-a', 'plan-selected', true);
  await service.setSubscription('client-b', 'plan-targeted', true);

  // Access is withdrawn while both alerts are still pending.
  selected.allowedClients = ['client-b'];
  targeted.targetClients = ['client-a'];

  setAvailable('plan-selected', true);
  setAvailable('plan-targeted', true);
  const result = await service.runAvailabilityPass();

  assert.equal(result.transitions, 2);
  assert.equal(result.notified, 0);
  assert.equal(result.cancelled, 2);
  assert.equal(state.notifications.length, 0);
  assert.equal(subscriptionFor('client-a', 'plan-selected').status, 'CANCELLED');
  assert.equal(subscriptionFor('client-b', 'plan-targeted').status, 'CANCELLED');
});

test('a plan owned by a client is never observed, so it can never be announced', async () => {
  definePlan('plan-owned', 'Client Owned Plan', { clientId: 'client-b' });
  definePlan('plan-market', 'Marketplace Plan');

  setAvailable('plan-owned', true);
  setAvailable('plan-market', true);
  const result = await service.runAvailabilityPass();

  assert.equal(result.checked, 1, 'only the marketplace plan is watched');
  const bookingCall = state.calls.find(call => call.op === 'buildCustomerBookingMap');
  assert.deepEqual(bookingCall.plans, ['plan-market']);
  assert.equal(state.snapshots.length, 1);
  assert.equal(id(state.snapshots[0].planId), 'plan-market');
});

// ---------------------------------------------------------------------------
// Failure isolation (B2)
// ---------------------------------------------------------------------------
test('a failing claim on one subscriber never blocks the others and stays retryable', async () => {
  definePlan('plan-a');
  const base = new Date();
  await seed('plan-a', false, new Date(base.getTime() - 60 * 1000));

  await service.setSubscription('client-a', 'plan-a', true);
  await service.setSubscription('client-b', 'plan-a', true);
  await service.setSubscription('client-c', 'plan-a', true);

  state.failClaimForClientIds.add('client-b');
  setAvailable('plan-a', true);
  const transitionAt = new Date(base.getTime() + 60 * 1000);
  const first = await service.runAvailabilityPass(transitionAt);

  assert.equal(first.transitions, 1);
  assert.equal(first.failed, 1);
  assert.equal(first.notified, 2);
  assert.equal(first.errors, 0, 'the failure is contained, not a pass error');
  assert.equal(notificationsFor('client-a').length, 1);
  assert.equal(notificationsFor('client-b').length, 0);
  assert.equal(notificationsFor('client-c').length, 1, 'the subscriber AFTER the failing one still got its alert');

  const owed = subscriptionFor('client-b', 'plan-a');
  assert.equal(owed.status, 'ACTIVE');
  assert.equal(owed.deliveryAttempts, 0, 'the claim never landed');

  // The SAME transition is retried from the transition record: no second reopen.
  state.failClaimForClientIds.clear();
  const second = await service.runAvailabilityPass(new Date(transitionAt.getTime() + 60 * 1000));

  assert.equal(second.transitions, 0);
  assert.equal(second.notified, 1);
  assert.equal(notificationsFor('client-b').length, 1);
  assert.equal(subscriptionFor('client-b', 'plan-a').status, 'NOTIFIED');
  assert.equal(state.notifications.length, 3);

  // ...and exactly once.
  const third = await service.runAvailabilityPass(new Date(transitionAt.getTime() + 5 * 60 * 1000));
  assert.equal(third.notified, 0);
  assert.equal(state.notifications.length, 3);
});

test('a failing subscriber read for one plan never aborts the other plans or the pass', async () => {
  definePlan('plan-a', 'Plan A');
  definePlan('plan-b', 'Plan B');
  const base = new Date();
  setAvailable('plan-a', false);
  setAvailable('plan-b', false);
  await service.runAvailabilityPass(new Date(base.getTime() - 60 * 1000));

  await service.setSubscription('client-a', 'plan-a', true);
  await service.setSubscription('client-b', 'plan-b', true);

  state.failSubscriberFindForPlanIds.add('plan-a');
  setAvailable('plan-a', true);
  setAvailable('plan-b', true);
  const transitionAt = new Date(base.getTime() + 60 * 1000);
  const first = await service.runAvailabilityPass(transitionAt);

  assert.equal(first.transitions, 2, 'both plans transitioned');
  assert.equal(first.errors, 1);
  assert.equal(first.notified, 1);
  assert.equal(notificationsFor('client-b').length, 1, 'plan B was not blocked by plan A');
  assert.equal(subscriptionFor('client-a', 'plan-a').status, 'ACTIVE', 'still owed');

  // The next pass still owes plan A's subscriber the alert for that transition.
  state.failSubscriberFindForPlanIds.clear();
  const second = await service.runAvailabilityPass(new Date(transitionAt.getTime() + 60 * 1000));
  assert.equal(second.notified, 1);
  assert.equal(notificationsFor('client-a').length, 1);
  assert.equal(subscriptionFor('client-a', 'plan-a').status, 'NOTIFIED');
});

// ---------------------------------------------------------------------------
// Final-attempt recovery (duplicate-safe)
// ---------------------------------------------------------------------------
test('an abandoned fourth attempt is returned to the budget and delivered exactly once', async () => {
  definePlan('plan-a');
  const base = new Date();
  state.clock = base;
  const baselineAt = new Date(base.getTime() - 60 * 60 * 1000);
  const transitionAt = new Date(base.getTime() - 30 * 60 * 1000);

  await seed('plan-a', false, baselineAt);
  await service.setSubscription('client-a', 'plan-a', true);

  // The plan reopened; the client's FOURTH attempt claimed the row and the
  // process died before the alert was created (no Notification exists).
  setAvailable('plan-a', true);
  state.snapshots[0].available = true;
  state.snapshots[0].lastTransitionAt = transitionAt;
  Object.assign(subscriptionFor('client-a', 'plan-a'), {
    status: 'NOTIFYING',
    deliveryAttempts: service.MAX_DELIVERY_ATTEMPTS,
    claimedAt: new Date(transitionAt.getTime() - 5 * 60 * 1000),
    nextRetryAt: null,
    lastFailureAt: new Date(transitionAt.getTime() - 10 * 60 * 1000),
  });

  const recoveryAt = new Date(transitionAt.getTime() + service.STALE_CLAIM_MS + 1000);
  const recovered = await service.runAvailabilityPass(recoveryAt);

  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.notified, 1);
  assert.equal(state.notifications.length, 1, 'exactly one alert, never a duplicate');

  const row = subscriptionFor('client-a', 'plan-a');
  assert.equal(row.status, 'NOTIFIED');
  assert.equal(row.deliveryAttempts, 4, 'the fourth attempt actually ran');
  assert.equal(id(row.notificationId), id(state.notifications[0]._id));

  const repeat = await service.runAvailabilityPass(new Date(recoveryAt.getTime() + 60 * 1000));
  assert.equal(repeat.notified, 0);
  assert.equal(state.notifications.length, 1);
});

// ---------------------------------------------------------------------------
// Source-of-truth and wiring guards
// ---------------------------------------------------------------------------
test('the pass reads availability only from the shared booking calculation', async () => {
  definePlan('plan-a');
  await seed('plan-a', false);

  const bookingCalls = state.calls.filter(call => call.op === 'buildCustomerBookingMap');
  assert.ok(bookingCalls.length >= 1);
  assert.deepEqual(bookingCalls[0].plans, ['plan-a']);
  // Only live, listed plans are observed.
  const planFind = state.calls.find(call => call.op === 'task.find');
  assert.deepEqual(planFind.filter, { isListedInPlans: true, isActivePlan: true, clientId: null });
  // This service never writes to the plan, the counter or an order.
  const writes = state.calls.filter(call => (
    call.op === 'snapshot.updateOne'
    || call.op === 'subscription.updateOne'
    || call.op === 'subscription.findOneAndUpdate'
  ));
  writes.forEach((call) => {
    assert.notEqual(call.op, 'task.updateOne');
  });
});

test('the subscription endpoint takes the client from the token and the plan from the URL', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'client.js'), 'utf8');
  const start = source.indexOf("router.post('/plans/:planId/availability-subscription'");
  assert.ok(start > -1, 'subscription route is registered');
  const handler = source.slice(start, source.indexOf('\n});', start));
  assert.match(handler, /const clientId = req\.user\.id;/);
  assert.match(handler, /enabled must be true or false/);
  assert.doesNotMatch(handler, /req\.body\.clientId|req\.query\.clientId|req\.params\.clientId/);
});

test('the availability watcher is started by the server', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
  assert.match(source, /function startPlanAvailabilityNotificationJob\(\)/);
  assert.match(source, /startBackgroundInterval\('PLAN AVAILABILITY', \(\) => runAvailabilityPass\(\), 60 \* 1000\)/);
  assert.match(source, /startPlanAvailabilityNotificationJob\(\);/);
});

test('the notification type and plan deep link are registered', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'services', 'notificationService.js'), 'utf8');
  assert.match(source, /PLAN_AVAILABLE: 'PLAN_AVAILABLE'/);
  assert.match(source, /PLAN: 'PLAN'/);
  assert.match(source, /case ENTITY_TYPES\.PLAN: return entityId \? `\/plans\/\$\{entityId\}` : '\/plans';/);
});

test('the subscription endpoint reports whether the plan is bookable right now', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'client.js'), 'utf8');
  const start = source.indexOf("router.post('/plans/:planId/availability-subscription'");
  const handler = source.slice(start, source.indexOf('\n});', start));
  // The feedback must reflect the SAME booking verdict the customer endpoints
  // use, instead of claiming the alert will fire immediately.
  assert.match(handler, /planBookingService\.getCustomerBooking\(plan\)/);
  assert.match(handler, /planAvailableNow: booking\.available !== false/);
});

test('turning an alert off is handled before the plan visibility gate', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src', 'routes', 'client.js'), 'utf8');
  const start = source.indexOf("router.post('/plans/:planId/availability-subscription'");
  assert.ok(start > -1, 'subscription route is registered');
  const handler = source.slice(start, source.indexOf('\n});', start));

  const offBranch = handler.indexOf('if (enabled === false)');
  const gate = handler.indexOf('loadPlanForClientAlert(');
  assert.ok(offBranch > -1, 'OFF has its own branch');
  assert.ok(gate > -1, 'ON still checks the plan visibility');
  // A hidden/delisted plan must never trap a pending alert: OFF is answered
  // before the gate, while still scoped to the authenticated client.
  assert.ok(offBranch < gate, 'OFF is answered BEFORE the visibility gate');
  assert.match(handler, /setSubscription\(clientId, req\.params\.planId, false\)/);
  assert.match(handler, /planAvailableNow: null/);
  assert.doesNotMatch(handler, /req\.body\.clientId|req\.query\.clientId|req\.params\.clientId/);
});

test('the plan page explains that an alert taken while bookable waits for a reopen', () => {
  const source = fs.readFileSync(
    path.join(ROOT, 'frontend', 'client-app', 'src', 'pages', 'PlanDetail.jsx'),
    'utf8'
  );
  // The card also renders when an alert is already saved on an available plan,
  // so the client can always see or undo it.
  assert.match(source, /\{\(bookingClosed \|\| alertSubscribed\) && \(/);
  assert.match(
    source,
    /Your alert only fires after it fills up and opens again/
  );
  assert.match(source, /planAvailableNow/);
  assert.match(
    source,
    /you'll only be alerted if it fills up and opens again/
  );
});

// Every place an availability alert is rendered must offer "Don't Notify" and a
// route to the plan.
test('both notification surfaces offer Don\'t Notify and open the plan', () => {
  const surfaces = [
    path.join(ROOT, 'frontend', 'client-app', 'src', 'pages', 'Notifications.jsx'),
    path.join(ROOT, 'frontend', 'client-app', 'src', 'components', 'Header.jsx'),
  ];
  surfaces.forEach((file) => {
    const source = fs.readFileSync(file, 'utf8');
    assert.match(source, /const handleDontNotify = async/, `${file} handles opt-out`);
    assert.match(source, /availability-subscription`, \{ enabled: false \}/, `${file} calls the OFF endpoint`);
    assert.match(source, /entityType === 'PLAN'/, `${file} deep-links the plan`);
    assert.match(source, /Don't Notify/, `${file} shows the option`);
  });
});
