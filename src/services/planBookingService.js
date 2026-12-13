// =============================================================================
// PLAN BOOKING SERVICE — daily Task capacity, manual closure, availability
// =============================================================================
// WHAT IS COUNTED: one Task = one unit of capacity. Approval creates exactly
// `item.quantity` Tasks per plan line (see the creation loop in
// routes/admin.js), so an approved order for 4 videos consumes 4 of that plan's
// day. The counter is per PLAN and shared by every client.
//
// WHEN IT IS CONSUMED: only inside the Admin approval transaction. Pending,
// payment-pending and rejected orders never touch the counter, so rejection
// needs no release. Checkout never reserves capacity; it only reads it.
//
// ATOMICITY: reserveApprovalCapacity() is called with the approval session, so
// the capacity increment, the Task documents and the Order status change commit
// or roll back together. Reads and the counter write all use that session.
//
// IDEMPOTENCY: the counter update predicate carries `${orderId}:${planId}`, so a
// retried or duplicated approval can never consume the same capacity twice.
//
// DAY BOUNDARY: the fixed IST business day used by the working-day deadline
// system. A new day gets a new counter, so capacity resets at IST midnight
// without a scheduled job.
// =============================================================================

const PlanBookingDay = require('../models/PlanBookingDay');
const { Order, ORDER_STATUS } = require('../models/Order');
const { Task } = require('../models/Task');

const {
  DEFAULT_BOOKING_STATUS_TEXT,
  businessDayKey,
  businessDayRange,
  normalizeBookingSettings,
  isCapacityControlActive,
  tasksPerPlan,
  approvedTaskCountForPlan,
  planCapacityKey,
  usedCountForDay,
  approvalAlreadyCounted,
  capacityDecision,
  resolveBookingAvailability,
  toCustomerBooking,
} = require('../utils/planBooking');

// Global Bookings ON/OFF. Read-only here: this service never writes the master
// switch, and the master switch never writes a limit or a daily counter.
const bookingMasterService = require('./bookingMasterService');

const BOOKING_FIELDS =
  'title bookingControlEnabled dailyBookingLimit bookingClosedMode bookingReopenAt bookingStatusText';

// The day's APPROVED orders containing this plan, with the quantities that
// became Tasks. `approvedAt` (not createdAt) decides the day: capacity belongs
// to the day the admin actually approved the order.
async function loadApprovedOrders(planId, now, session = null) {
  const { start, end } = businessDayRange(now);
  return Order.find({
    orderStatus: ORDER_STATUS.APPROVED,
    'items.planId': planId,
    approvedAt: { $gte: start, $lt: end },
  })
    .select('_id items approvedAt orderStatus')
    .session(session)
    .lean();
}

// Create (once) today's counter for a plan, seeded with the Tasks of the day's
// already-approved orders. Seeding matters when the control is enabled mid-day:
// Tasks approved earlier today already consume the limit.
async function ensureDayCounter(plan, now = new Date(), session = null) {
  const planId = plan._id || plan.id;
  const dayKey = businessDayKey(now);

  const existing = await PlanBookingDay.findOne({ planId, dayKey }).session(session).lean();
  if (existing) return existing;

  const orders = await loadApprovedOrders(planId, now, session);
  const usedCount = approvedTaskCountForPlan(orders, planId);
  const approvedOrders = [];
  const seen = new Set();
  for (const order of orders) {
    const tasks = approvedTaskCountForPlan([order], planId);
    if (tasks <= 0) continue;
    const key = planCapacityKey(order._id, planId);
    if (seen.has(key)) continue;
    seen.add(key);
    approvedOrders.push({ key, orderId: order._id, planId, tasks, at: order.approvedAt || now });
  }

  try {
    const created = await PlanBookingDay.findOneAndUpdate(
      { planId, dayKey },
      { $setOnInsert: { usedCount, approvedOrders } },
      { upsert: true, new: true, setDefaultsOnInsert: true, session }
    ).lean();
    return created;
  } catch (err) {
    // Two requests raced to seed the same day.
    if (err && err.code === 11000) {
      if (session) {
        // Never continue a transaction after a duplicate-key abort.
        const conflict = new Error('Daily booking capacity is being initialized for this plan. Please retry the approval.');
        conflict.status = 409;
        conflict.code = 'BOOKING_CAPACITY_CONFLICT';
        throw conflict;
      }
      return PlanBookingDay.findOne({ planId, dayKey }).lean();
    }
    throw err;
  }
}

// Read-only count of the day's consumed Tasks for one plan.
async function countTasksToday(planId, now = new Date()) {
  const orders = await loadApprovedOrders(planId, now);
  return approvedTaskCountForPlan(orders, planId);
}

// Prepare today's counters BEFORE the approval transaction starts. Outside a
// transaction an upsert is safe and retryable, which keeps the transactional
// step to plain conditional updates. Failures here are non-fatal: the
// transactional check then reports the plan as not preparable instead of
// approving on a missing counter.
async function prepareDayCountersForOrder(orderId, now = new Date()) {
  if (!orderId) return;
  const order = await Order.findById(orderId).select('items orderStatus').lean();
  if (!order || order.orderStatus !== ORDER_STATUS.PENDING_APPROVAL) return;

  const totals = tasksPerPlan(order.items);
  if (totals.size === 0) return;

  const plans = await Task.find({ _id: { $in: [...totals.keys()] } })
    .select(BOOKING_FIELDS)
    .lean();

  for (const plan of plans) {
    if (!isCapacityControlActive(normalizeBookingSettings(plan))) continue;
    await ensureDayCounter(plan, now);
  }
}

function formatBlockedReason(blocked) {
  const details = blocked.map((entry) => {
    if (entry.reason === 'INITIALIZING') {
      return `"${entry.planTitle}" daily capacity is still initializing.`;
    }
    const tasksLabel = entry.required === 1 ? 'task' : 'tasks';
    return `"${entry.planTitle}" needs ${entry.required} ${tasksLabel} but only ${entry.remaining} of ${entry.limit} daily capacity remains (${entry.used} used).`;
  });
  return `Approval blocked — daily capacity would be exceeded. ${details.join(' ')} No tasks were created. Increase the plan's daily capacity or wait until the next IST business day.`;
}

// Verify and consume this approval's Tasks, inside the approval transaction.
// All-or-nothing: if ANY plan in the order cannot take its whole share, nothing
// is consumed and the caller must abort, so no partial Tasks are ever created.
// Returns { ok, consumed, dayKey } or { ok:false, reason, blocked, dayKey }.
async function reserveApprovalCapacity(order, session, now = new Date()) {
  const requiredByPlan = tasksPerPlan(order && order.items);
  const dayKey = businessDayKey(now);
  if (requiredByPlan.size === 0) return { ok: true, consumed: [], dayKey };

  const planIds = [...requiredByPlan.keys()];
  const plans = await Task.find({ _id: { $in: planIds } })
    .select(BOOKING_FIELDS)
    .session(session)
    .lean();

  const settingsByPlan = new Map();
  const titleByPlan = new Map();
  for (const plan of plans) {
    const settings = normalizeBookingSettings(plan);
    if (!isCapacityControlActive(settings)) continue;
    settingsByPlan.set(String(plan._id), settings);
    titleByPlan.set(String(plan._id), plan.title || 'Plan');
  }
  // No capacity-controlled plan in this order: legacy behaviour, nothing to do.
  if (settingsByPlan.size === 0) return { ok: true, consumed: [], dayKey };

  const counters = await PlanBookingDay.find({ planId: { $in: planIds }, dayKey })
    .session(session)
    .lean();
  const counterByPlan = new Map(counters.map(counter => [String(counter.planId), counter]));

  const entries = [];
  const blocked = [];
  for (const [planId, requiredTasks] of requiredByPlan.entries()) {
    const settings = settingsByPlan.get(planId);
    if (!settings) continue; // plan without capacity control
    const key = planCapacityKey(order._id, planId);
    const counter = counterByPlan.get(planId);

    if (!counter) {
      blocked.push({
        planId,
        planTitle: titleByPlan.get(planId),
        required: requiredTasks,
        used: 0,
        limit: settings.limit,
        remaining: 0,
        reason: 'INITIALIZING',
      });
      continue;
    }

    // Already consumed by this exact order+plan (retry): never count again.
    if (approvalAlreadyCounted(counter, key)) continue;

    const used = usedCountForDay(counter, now);
    const decision = capacityDecision({ limit: settings.limit, used, required: requiredTasks });
    if (!decision.allowed) {
      blocked.push({
        planId,
        planTitle: titleByPlan.get(planId),
        required: decision.required,
        used: decision.used,
        limit: decision.limit,
        remaining: decision.remaining === null ? 0 : decision.remaining,
        reason: 'CAPACITY',
      });
      continue;
    }

    entries.push({ planId, requiredTasks, settings, counter, key });
  }

  if (blocked.length > 0) {
    return { ok: false, reason: formatBlockedReason(blocked), blocked, dayKey };
  }

  const consumed = [];
  for (const entry of entries) {
    const updated = await PlanBookingDay.updateOne(
      {
        _id: entry.counter._id,
        'approvedOrders.key': { $ne: entry.key },
        usedCount: { $lte: entry.settings.limit - entry.requiredTasks },
      },
      {
        $inc: { usedCount: entry.requiredTasks },
        $push: {
          approvedOrders: {
            key: entry.key,
            orderId: order._id,
            planId: entry.planId,
            tasks: entry.requiredTasks,
            at: now,
          },
        },
      },
      session ? { session } : undefined
    );

    const modified = (updated && (updated.modifiedCount ?? updated.nModified)) || 0;
    if (modified > 0) {
      consumed.push({ planId: entry.planId, tasks: entry.requiredTasks });
      continue;
    }

    // The predicate failed: either this exact order+plan was already consumed,
    // or a concurrent approval took the remaining capacity first.
    const fresh = await PlanBookingDay.findOne({ _id: entry.counter._id })
      .session(session)
      .lean();
    if (approvalAlreadyCounted(fresh, entry.key)) {
      consumed.push({ planId: entry.planId, tasks: entry.requiredTasks });
      continue;
    }

    const used = usedCountForDay(fresh, now);
    const remaining = Math.max(0, entry.settings.limit - used);
    const conflict = [{
      planId: entry.planId,
      planTitle: titleByPlan.get(entry.planId),
      required: entry.requiredTasks,
      used,
      limit: entry.settings.limit,
      remaining,
      reason: 'CONCURRENT',
    }];
    return { ok: false, reason: formatBlockedReason(conflict), blocked: conflict, dayKey };
  }

  return { ok: true, consumed, dayKey };
}

// A plan only participates when capacity control is on or it is manually
// closed. Legacy plans resolve to "enabled: false, mode: NONE" and are skipped
// on every path, so their behaviour is byte-for-byte the previous behaviour.
function bookingApplies(settings) {
  return settings.enabled || settings.closedMode !== 'NONE';
}

// Read-only availability for plans already loaded by the caller. Returns null
// when booking is open, or the configured customer-facing status when closed.
// Checkout only reads: capacity is consumed at approval, never here.
async function assertBookingOpenForPlans(plans, now = new Date()) {
  const list = (plans || []).filter(plan => plan && plan._id);
  if (list.length === 0) return null;

  // MASTER SWITCH: when bookings are OFF nothing can be booked, whatever daily
  // capacity remains. Existing per-plan rules are not consulted or changed.
  const masterGate = await bookingMasterService.getBookingMasterGate(now);
  if (masterGate.blocked) {
    return { statusText: masterGate.statusText, planTitle: null, closedBy: 'MASTER' };
  }

  const entries = list
    .map(plan => ({ plan, settings: normalizeBookingSettings(plan) }))
    .filter(entry => bookingApplies(entry.settings));
  if (entries.length === 0) return null;

  const dayKey = businessDayKey(now);
  const capacityEntries = entries.filter(entry => isCapacityControlActive(entry.settings));

  const usedByPlan = new Map();
  if (capacityEntries.length > 0) {
    const counters = await PlanBookingDay.find({
      planId: { $in: capacityEntries.map(entry => entry.plan._id) },
      dayKey,
    }).lean();
    counters.forEach((counter) => {
      usedByPlan.set(String(counter.planId), usedCountForDay(counter, now));
    });
  }

  for (const entry of entries) {
    const state = resolveBookingAvailability(
      entry.settings,
      usedByPlan.get(String(entry.plan._id)) || 0,
      now
    );
    if (!state.available) {
      return {
        statusText: state.statusText,
        planTitle: entry.plan.title || null,
        closedBy: state.closedBy,
      };
    }
  }
  return null;
}

// Same check for a cart/order payload that only carries planIds.
async function assertBookingOpen(items, now = new Date()) {
  const planIds = [...new Set(
    (items || []).map(item => (item && item.planId ? String(item.planId) : '')).filter(Boolean)
  )];
  if (planIds.length === 0) return null;

  const plans = await Task.find({ _id: { $in: planIds } })
    .select(BOOKING_FIELDS)
    .lean();
  return assertBookingOpenForPlans(plans, now);
}

// Customer-facing value for one plan. Never includes a number, and never writes.
async function getCustomerBooking(plan, now = new Date()) {
  const masterGate = await bookingMasterService.getBookingMasterGate(now);
  if (masterGate.blocked) {
    return { available: false, statusText: masterGate.statusText };
  }

  const settings = normalizeBookingSettings(plan);
  if (!bookingApplies(settings)) {
    return { available: true, statusText: null };
  }

  let usedCount = 0;
  if (isCapacityControlActive(settings)) {
    const counter = await PlanBookingDay.findOne({
      planId: plan._id || plan.id,
      dayKey: businessDayKey(now),
    }).lean();
    usedCount = usedCountForDay(counter, now);
  }

  return toCustomerBooking(resolveBookingAvailability(settings, usedCount, now));
}

// Batch form used by the marketplace list serializers.
async function buildCustomerBookingMap(plans, now = new Date()) {
  const map = new Map();
  if (!Array.isArray(plans) || plans.length === 0) return map;

  // MASTER SWITCH: one read closes every plan on the page. The daily capacity
  // counters are not loaded, read or modified on this path.
  const masterGate = await bookingMasterService.getBookingMasterGate(now);
  if (masterGate.blocked) {
    plans.forEach((plan) => {
      if (plan && plan._id) {
        map.set(String(plan._id), { available: false, statusText: masterGate.statusText });
      }
    });
    return map;
  }

  const entries = plans.map(plan => ({
    plan,
    planId: String(plan._id),
    settings: normalizeBookingSettings(plan),
  }));

  const capacityEntries = entries.filter(entry => isCapacityControlActive(entry.settings));
  const dayKey = businessDayKey(now);

  const usedByPlan = new Map();
  if (capacityEntries.length > 0) {
    const counters = await PlanBookingDay.find({
      planId: { $in: capacityEntries.map(entry => entry.plan._id) },
      dayKey,
    }).lean();
    counters.forEach((counter) => {
      usedByPlan.set(String(counter.planId), usedCountForDay(counter, now));
    });
  }

  entries.forEach((entry) => {
    if (!bookingApplies(entry.settings)) {
      map.set(entry.planId, { available: true, statusText: null });
      return;
    }
    const state = resolveBookingAvailability(
      entry.settings,
      usedByPlan.get(entry.planId) || 0,
      now
    );
    map.set(entry.planId, toCustomerBooking(state));
  });

  return map;
}

// Lazily clear a temporary closure whose reopen time has passed, so stored
// state never contradicts the observed availability. The passed plan object is
// updated in memory too, so the caller reads the cleared state immediately.
async function clearExpiredClosure(plan, now = new Date()) {
  if (!plan) return;
  const settings = normalizeBookingSettings(plan);
  if (settings.closedMode !== 'SLOTS_BOOKED') return;
  if (!settings.reopenAt || settings.reopenAt.getTime() > new Date(now).getTime()) return;

  try {
    await Task.updateOne(
      { _id: plan._id || plan.id, bookingClosedMode: 'SLOTS_BOOKED', bookingReopenAt: settings.reopenAt },
      { $set: { bookingClosedMode: 'NONE', bookingReopenAt: null } }
    );
    plan.bookingClosedMode = 'NONE';
    plan.bookingReopenAt = null;
  } catch (err) {
    console.error('[PLAN BOOKING] Auto-reopen cleanup failed:', err.message);
  }
}

// Full admin view: this is the only place the numbers are returned.
async function getAdminBookingStatus(plan, now = new Date()) {
  const settings = normalizeBookingSettings(plan);
  await clearExpiredClosure(plan, now);

  const planId = plan._id || plan.id;
  const usedCount = isCapacityControlActive(settings)
    ? usedCountForDay(await ensureDayCounter(plan, now), now)
    : await countTasksToday(planId, now);

  const refreshed = normalizeBookingSettings(plan);
  const state = resolveBookingAvailability(refreshed, usedCount, now);
  const masterGate = await bookingMasterService.getBookingMasterGate(now);

  return {
    planId: String(planId),
    dayKey: businessDayKey(now),
    bookingControlEnabled: refreshed.enabled,
    dailyBookingLimit: refreshed.limit || null,
    bookingClosedMode: refreshed.closedMode,
    bookingReopenAt: refreshed.reopenAt,
    bookingStatusText: refreshed.statusText,
    available: state.available && !masterGate.blocked,
    closedBy: masterGate.blocked ? 'MASTER' : state.closedBy,
    todayUsed: usedCount,
    todayRemaining: refreshed.limit > 0 ? Math.max(0, refreshed.limit - usedCount) : null,
    // MASTER SWITCH is reported separately so the per-plan limit and today's
    // numbers stay exactly what they are while it is ON.
    masterBookingsEnabled: !masterGate.blocked,
    masterReopenAt: masterGate.reopenAt || null,
  };
}

module.exports = {
  DEFAULT_BOOKING_STATUS_TEXT,
  bookingApplies,
  assertBookingOpen,
  assertBookingOpenForPlans,
  prepareDayCountersForOrder,
  reserveApprovalCapacity,
  getCustomerBooking,
  buildCustomerBookingMap,
  getAdminBookingStatus,
  ensureDayCounter,
  countTasksToday,
  clearExpiredClosure,
};
