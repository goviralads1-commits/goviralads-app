'use strict';

// Focused offline checks: no .env, database, payment or deployment access.
// They cover the pure Task-capacity rules and assert the source wiring of the
// two lifecycle touch points, so a future edit cannot silently move capacity
// back to checkout or drop the approval transaction.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  DEFAULT_BOOKING_STATUS_TEXT,
  BOOKING_STATUS_TEXT_MAX,
  BOOKING_CLOSED_MODE,
  CAPACITY_ORDER_STATUS,
  businessDayKey,
  businessDayRange,
  sanitizeStatusText,
  normalizeBookingSettings,
  tasksForItem,
  tasksForPlan,
  tasksPerPlan,
  approvedTaskCountForPlan,
  planCapacityKey,
  usedCountForDay,
  approvalAlreadyCounted,
  capacityDecision,
  resolveBookingAvailability,
  toCustomerBooking,
} = require('../src/utils/planBooking');

const ROOT = path.join(__dirname, '..');
const read = (relPath) => fs.readFileSync(path.join(ROOT, relPath), 'utf8');

const settings = (overrides = {}) => normalizeBookingSettings({
  bookingControlEnabled: false,
  dailyBookingLimit: null,
  bookingClosedMode: BOOKING_CLOSED_MODE.NONE,
  bookingReopenAt: null,
  bookingStatusText: DEFAULT_BOOKING_STATUS_TEXT,
  ...overrides,
});

const order = (id, status, items) => ({ _id: id, orderStatus: status, items });

// ---------------------------------------------------------------------------
// Day boundary (business timezone = IST, UTC+05:30, no DST)
// ---------------------------------------------------------------------------
test('business day rolls over at IST midnight, not UTC midnight', () => {
  // 18:29:59Z = 23:59:59 IST on 12 Dec
  assert.equal(businessDayKey(new Date('2026-12-12T18:29:59Z')), '2026-12-12');
  // 18:30:00Z = 00:00:00 IST on 13 Dec
  assert.equal(businessDayKey(new Date('2026-12-12T18:30:00Z')), '2026-12-13');
  // 00:00Z is already 05:30 IST the same calendar date
  assert.equal(businessDayKey(new Date('2026-12-13T00:00:00Z')), '2026-12-13');
});

test('business day range covers exactly the IST calendar day', () => {
  const { start, end } = businessDayRange(new Date('2026-12-13T10:00:00Z'));
  assert.equal(start.toISOString(), '2026-12-12T18:30:00.000Z');
  assert.equal(end.toISOString(), '2026-12-13T18:30:00.000Z');
  assert.equal(end.getTime() - start.getTime(), 24 * 60 * 60 * 1000);
});

// ---------------------------------------------------------------------------
// Capacity is counted in Tasks
// ---------------------------------------------------------------------------
test('an approved order for 4 videos consumes 4 slots', () => {
  const totals = tasksPerPlan([{ planId: 'plan-a', quantity: 4 }]);
  assert.equal(totals.get('plan-a'), 4);

  const decision = capacityDecision({ limit: 10, used: 0, required: 4 });
  assert.equal(decision.allowed, true);
  assert.equal(decision.remaining, 10);
  assert.equal(decision.used + decision.required, 4); // 4 consumed after approval
});

test('3 tasks consume 3 and leave 1 when the limit is 4', () => {
  const required = tasksPerPlan([{ planId: 'plan-a', quantity: 3 }]).get('plan-a');
  assert.equal(required, 3);

  const afterApproval = capacityDecision({ limit: 4, used: 0, required });
  assert.equal(afterApproval.allowed, true);

  const remaining = capacityDecision({ limit: 4, used: afterApproval.used + required, required: 0 });
  assert.equal(remaining.used, 3);
  assert.equal(remaining.remaining, 1);
});

test('another client consumes the remaining 1 slot (capacity is per plan, shared)', () => {
  // The counter has no client dimension: the same plan's day is shared.
  const first = capacityDecision({ limit: 4, used: 0, required: 3 });
  const usedAfterFirst = first.used + first.required;

  const secondClient = capacityDecision({ limit: 4, used: usedAfterFirst, required: 1 });
  assert.equal(secondClient.allowed, true);
  assert.equal(secondClient.remaining, 1);

  const usedAfterSecond = secondClient.used + secondClient.required;
  assert.equal(usedAfterSecond, 4);
  assert.equal(resolveBookingAvailability(settings({ bookingControlEnabled: true, dailyBookingLimit: 4 }), usedAfterSecond).available, false);
});

test('an order requiring 2 is blocked when only 1 remains', () => {
  const decision = capacityDecision({ limit: 4, used: 3, required: 2 });
  assert.equal(decision.allowed, false);
  assert.equal(decision.remaining, 1);
  assert.equal(decision.required, 2);
});

test('pending, payment-pending and rejected orders consume zero', () => {
  const orders = [
    order('o1', 'PENDING_APPROVAL', [{ planId: 'plan-a', quantity: 5 }]),
    order('o2', 'PENDING', [{ planId: 'plan-a', quantity: 4 }]),
    order('o3', 'REJECTED', [{ planId: 'plan-a', quantity: 3 }]),
    order('o4', 'IN_PROGRESS', [{ planId: 'plan-a', quantity: 2 }]),
    order('o5', undefined, [{ planId: 'plan-a', quantity: 1 }]),
  ];
  assert.equal(approvedTaskCountForPlan(orders, 'plan-a'), 0);
});

test('approved orders seed the day with their Task counts', () => {
  const orders = [
    order('o1', CAPACITY_ORDER_STATUS, [{ planId: 'plan-a', quantity: 4 }]),
    order('o2', CAPACITY_ORDER_STATUS, [{ planId: 'plan-a', quantity: 3 }]),
  ];
  assert.equal(approvedTaskCountForPlan(orders, 'plan-a'), 7);
});

test('an order with several lines of one plan is additive', () => {
  assert.equal(
    tasksForPlan([
      { planId: 'plan-a', quantity: 2 },
      { planId: 'plan-a', quantity: 1 },
      { planId: 'plan-b', quantity: 9 },
    ], 'plan-a'),
    3
  );
});

test('multiple plans are counted independently', () => {
  const totals = tasksPerPlan([
    { planId: 'plan-a', quantity: 4 },
    { planId: 'plan-b', quantity: 2 },
  ]);
  assert.equal(totals.get('plan-a'), 4);
  assert.equal(totals.get('plan-b'), 2);

  const planAFull = capacityDecision({ limit: 4, used: 4, required: 1 });
  const planBAvailable = capacityDecision({ limit: 4, used: 2, required: 1 });
  assert.equal(planAFull.allowed, false);
  assert.equal(planBAvailable.allowed, true);
});

test('invalid quantities create no capacity demand', () => {
  assert.equal(tasksForItem({ quantity: 0 }), 0);
  assert.equal(tasksForItem({ quantity: -3 }), 0);
  assert.equal(tasksForItem({ quantity: 'abc' }), 0);
  assert.equal(tasksForItem(null), 0);
  assert.equal(tasksForItem({ quantity: 2.5 }), 3); // mirrors `i < quantity`
  assert.equal(tasksPerPlan([{ planId: 'plan-a', quantity: 0 }]).size, 0);
});

test('the order+plan idempotency key never double counts', () => {
  const key = planCapacityKey('order-1', 'plan-a');
  assert.equal(key, 'order-1:plan-a');

  const counter = {
    dayKey: '2026-12-12',
    usedCount: 4,
    approvedOrders: [{ key, tasks: 4 }],
  };
  assert.equal(approvalAlreadyCounted(counter, key), true);
  assert.equal(approvalAlreadyCounted(counter, planCapacityKey('order-1', 'plan-b')), false);
  assert.equal(approvalAlreadyCounted(counter, planCapacityKey('order-2', 'plan-a')), false);
  assert.equal(approvalAlreadyCounted(null, key), false);
});

// ---------------------------------------------------------------------------
// Admin limit changes
// ---------------------------------------------------------------------------
test('increasing the limit immediately opens more inventory', () => {
  const used = 4;
  const beforeIncrease = settings({ bookingControlEnabled: true, dailyBookingLimit: 4 });
  assert.equal(resolveBookingAvailability(beforeIncrease, used).available, false);

  const afterIncrease = settings({ bookingControlEnabled: true, dailyBookingLimit: 10 });
  assert.equal(resolveBookingAvailability(afterIncrease, used).available, true);
  assert.equal(capacityDecision({ limit: 10, used, required: 6 }).allowed, true);
});

test('reducing the limit does not change the Tasks already counted', () => {
  const used = 7; // seven Tasks already exist
  const reduced = settings({ bookingControlEnabled: true, dailyBookingLimit: 3 });
  const state = resolveBookingAvailability(reduced, used);
  assert.equal(state.available, false);
  assert.equal(state.used, 7); // existing Tasks are untouched

  // Any further approval is blocked while used > limit.
  assert.equal(capacityDecision({ limit: 3, used, required: 1 }).allowed, false);
  assert.equal(capacityDecision({ limit: 3, used, required: 0 }).remaining, 0);
});

// ---------------------------------------------------------------------------
// Daily availability + closure modes
// ---------------------------------------------------------------------------
test('booking closes exactly when the used Tasks reach the limit', () => {
  const s = settings({ bookingControlEnabled: true, dailyBookingLimit: 4 });
  assert.equal(resolveBookingAvailability(s, 3).available, true);
  const full = resolveBookingAvailability(s, 4);
  assert.equal(full.available, false);
  assert.equal(full.closedBy, 'DAILY_CAPACITY');
  assert.equal(full.statusText, 'Slots Booked');
});

test('the next IST business day resets capacity', () => {
  const s = settings({ bookingControlEnabled: true, dailyBookingLimit: 2 });
  const yesterdayCounter = { dayKey: '2026-12-11', usedCount: 2, approvedOrders: [] };
  const today = new Date('2026-12-12T06:00:00Z'); // 11:30 IST on 12 Dec

  assert.equal(usedCountForDay(yesterdayCounter, today), 0);
  assert.equal(resolveBookingAvailability(s, usedCountForDay(yesterdayCounter, today), today).available, true);

  const stillToday = { dayKey: businessDayKey(today), usedCount: 2, approvedOrders: [] };
  assert.equal(usedCountForDay(stillToday, today), 2);
  assert.equal(resolveBookingAvailability(s, usedCountForDay(stillToday, today), today).available, false);
});

test('a plan without booking fields keeps booking open', () => {
  const state = resolveBookingAvailability(normalizeBookingSettings({}), 99);
  assert.equal(state.available, true);
  assert.deepEqual(toCustomerBooking(state), { available: true, statusText: null });
});

test('capacity control off means the limit is never enforced', () => {
  const state = resolveBookingAvailability(
    settings({ dailyBookingLimit: 4, bookingControlEnabled: false }),
    50
  );
  assert.equal(state.available, true);
});

test('the customer payload never contains numbers', () => {
  const s = settings({ bookingControlEnabled: true, dailyBookingLimit: 4 });
  const payload = toCustomerBooking(resolveBookingAvailability(s, 4));
  assert.deepEqual(payload, { available: false, statusText: 'Slots Booked' });
  assert.deepEqual(Object.keys(payload).sort(), ['available', 'statusText']);
});

test('All Slots Booked closes indefinitely until a manual reopen', () => {
  const s = settings({ bookingClosedMode: BOOKING_CLOSED_MODE.ALL_SLOTS_BOOKED });
  const later = resolveBookingAvailability(s, 0, new Date('2030-01-01T00:00:00Z'));
  assert.equal(later.available, false);
  assert.equal(later.closedBy, 'MANUAL_ALL_SLOTS');
  assert.equal(later.autoReopenAt, null);
});

test('Slots Booked with a future reopen time stays closed until then', () => {
  const now = new Date('2026-12-12T10:00:00Z');
  const s = settings({
    bookingClosedMode: BOOKING_CLOSED_MODE.SLOTS_BOOKED,
    bookingReopenAt: new Date('2026-12-12T12:00:00Z'),
  });
  const state = resolveBookingAvailability(s, 0, now);
  assert.equal(state.available, false);
  assert.equal(state.closedBy, 'MANUAL_SLOTS');
  assert.equal(state.autoReopenAt.toISOString(), '2026-12-12T12:00:00.000Z');
});

test('Slots Booked reopens automatically once the reopen time passes', () => {
  const s = settings({
    bookingClosedMode: BOOKING_CLOSED_MODE.SLOTS_BOOKED,
    bookingReopenAt: new Date('2026-12-12T12:00:00Z'),
  });
  assert.equal(resolveBookingAvailability(s, 0, new Date('2026-12-12T12:00:01Z')).available, true);
});

test('an expired temporary closure still respects a full day', () => {
  const s = settings({
    bookingControlEnabled: true,
    dailyBookingLimit: 4,
    bookingClosedMode: BOOKING_CLOSED_MODE.SLOTS_BOOKED,
    bookingReopenAt: new Date('2026-12-12T12:00:00Z'),
  });
  const state = resolveBookingAvailability(s, 4, new Date('2026-12-12T13:00:00Z'));
  assert.equal(state.available, false);
  assert.equal(state.closedBy, 'DAILY_CAPACITY');
});

test('closed status text defaults to Slots Booked and is preserved', () => {
  assert.equal(sanitizeStatusText(''), DEFAULT_BOOKING_STATUS_TEXT);
  assert.equal(sanitizeStatusText('   '), DEFAULT_BOOKING_STATUS_TEXT);
  assert.equal(sanitizeStatusText(undefined), DEFAULT_BOOKING_STATUS_TEXT);
  assert.equal(sanitizeStatusText('  Fully  Booked  '), 'Fully Booked');
  assert.equal(sanitizeStatusText('Next Batch Opens Monday'), 'Next Batch Opens Monday');
});

test('custom status text is what the customer receives', () => {
  const s = settings({
    bookingClosedMode: BOOKING_CLOSED_MODE.SLOTS_BOOKED,
    bookingStatusText: 'Bookings Paused',
  });
  assert.deepEqual(toCustomerBooking(resolveBookingAvailability(s, 0)), {
    available: false,
    statusText: 'Bookings Paused',
  });
});

test('status text is capped to a layout-safe length', () => {
  assert.equal(sanitizeStatusText('x'.repeat(BOOKING_STATUS_TEXT_MAX + 40)).length, BOOKING_STATUS_TEXT_MAX);
});

test('invalid platform settings normalize to the safe defaults', () => {
  const normalized = normalizeBookingSettings({
    bookingControlEnabled: 'yes',
    dailyBookingLimit: -3,
    bookingClosedMode: 'SOMETHING_ELSE',
    bookingReopenAt: 'not-a-date',
    bookingStatusText: null,
  });
  assert.equal(normalized.enabled, false);
  assert.equal(normalized.limit, 0);
  assert.equal(normalized.closedMode, BOOKING_CLOSED_MODE.NONE);
  assert.equal(normalized.reopenAt, null);
  assert.equal(normalized.statusText, DEFAULT_BOOKING_STATUS_TEXT);
});

// ---------------------------------------------------------------------------
// Lifecycle wiring (source assertions)
// ---------------------------------------------------------------------------
const serviceSource = read('src/services/planBookingService.js');
const clientRoutesSource = read('src/routes/client.js');
const adminRoutesSource = read('src/routes/admin.js');
const counterModelSource = read('src/models/PlanBookingDay.js');

test('checkout never reserves, increments or releases daily capacity', () => {
  assert.doesNotMatch(clientRoutesSource, /reserveApprovalCapacity/);
  assert.doesNotMatch(clientRoutesSource, /reserveDailyCapacity/);
  assert.doesNotMatch(clientRoutesSource, /releaseReservations/);
  assert.doesNotMatch(clientRoutesSource, /bookingReservation/);
  assert.doesNotMatch(serviceSource, /reserveDailyCapacity/);
  assert.doesNotMatch(serviceSource, /recordApproval/);
});

test('approval capacity, Task creation and order save share one transaction', () => {
  const approveStart = adminRoutesSource.indexOf("router.post('/orders/:orderId/approve'");
  const rejectStart = adminRoutesSource.indexOf("router.post('/orders/:orderId/reject'");
  assert.ok(approveStart > -1 && rejectStart > approveStart);
  const approveBlock = adminRoutesSource.slice(approveStart, rejectStart);

  const reserveAt = approveBlock.indexOf('planBookingService.reserveApprovalCapacity(order, session)');
  const taskCreateAt = approveBlock.indexOf('Task.create([taskData], { session })');
  const orderSaveAt = approveBlock.indexOf('order.save({ session })');
  const commitAt = approveBlock.indexOf('await session.commitTransaction();');

  assert.ok(reserveAt > -1, 'capacity is consumed in the approval route');
  assert.ok(taskCreateAt > reserveAt, 'capacity is consumed before Tasks are created');
  assert.ok(orderSaveAt > taskCreateAt, 'the approved status is saved with the same session');
  assert.ok(commitAt > orderSaveAt, 'all three are committed together');
  assert.match(approveBlock.slice(0, reserveAt), /if \(order\.orderStatus !== ORDER_STATUS\.PENDING_APPROVAL\)/);
});

test('a blocked approval aborts without creating Tasks', () => {
  const approveStart = adminRoutesSource.indexOf("router.post('/orders/:orderId/approve'");
  const rejectStart = adminRoutesSource.indexOf("router.post('/orders/:orderId/reject'");
  const approveBlock = adminRoutesSource.slice(approveStart, rejectStart);

  const blockAt = approveBlock.indexOf('if (!capacity.ok)');
  assert.ok(blockAt > -1);
  const afterBlock = approveBlock.slice(blockAt, blockAt + 500);
  assert.match(afterBlock, /await session\.abortTransaction\(\)/);
  assert.match(afterBlock, /res\.status\(409\)/);
  assert.match(afterBlock, /capacity\.reason/);
});

test('an approval failure rolls the transaction back', () => {
  const approveStart = adminRoutesSource.indexOf("router.post('/orders/:orderId/approve'");
  const rejectStart = adminRoutesSource.indexOf("router.post('/orders/:orderId/reject'");
  const approveBlock = adminRoutesSource.slice(approveStart, rejectStart);
  assert.match(approveBlock, /\} catch \(err\) \{\s*await session\.abortTransaction\(\);/);
});

test('the counter is incremented by the number of Tasks with an order+plan guard', () => {
  assert.match(serviceSource, /\$inc: \{ usedCount: entry\.requiredTasks \}/);
  assert.match(serviceSource, /'approvedOrders\.key': \{ \$ne: entry\.key \}/);
  assert.match(serviceSource, /usedCount: \{ \$lte: entry\.settings\.limit - entry\.requiredTasks \}/);
  assert.match(serviceSource, /planCapacityKey\(order\._id, planId\)/);
});

test('the counter model stores Task counts and order+plan keys', () => {
  assert.match(counterModelSource, /usedCount/);
  assert.match(counterModelSource, /tasks:/);
  assert.match(counterModelSource, /key:/);
  assert.doesNotMatch(counterModelSource, /reservations/);
});

test('rejection never touches the capacity counter', () => {
  const rejectStart = adminRoutesSource.indexOf("router.post('/orders/:orderId/reject'");
  assert.ok(rejectStart > -1);
  const nextRoute = adminRoutesSource.indexOf('\nrouter.', rejectStart + 10);
  const rejectBlock = adminRoutesSource.slice(rejectStart, nextRoute > -1 ? nextRoute : undefined);
  assert.ok(rejectBlock.length > 0);
  assert.doesNotMatch(rejectBlock, /reserveApprovalCapacity|recordApproval|releaseForOrder|releaseReservations/);
});

test('customer reads never seed or write the counter', () => {
  const customerFn = serviceSource.slice(
    serviceSource.indexOf('async function getCustomerBooking'),
    serviceSource.indexOf('async function buildCustomerBookingMap')
  );
  assert.ok(customerFn.length > 0);
  assert.doesNotMatch(customerFn, /ensureDayCounter|updateOne|findOneAndUpdate/);
});
