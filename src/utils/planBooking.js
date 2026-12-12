// =============================================================================
// PLAN BOOKING CONTROL — pure rules (no database access)
// =============================================================================
// Admin controls a per-plan daily capacity and can close booking manually.
// Customers only ever see { available, statusText }: the daily limit, the used
// count and the remaining capacity stay internal.
//
// CAPACITY UNIT: one Task. Approval creates exactly `item.quantity` Tasks per
// plan line, so an approved order for 4 videos consumes 4 of that plan's daily
// capacity (3 videos consumes 3). Capacity belongs to the PLAN and is shared by
// every client; it is never counted per client or per order.
//
// WHEN IT IS CONSUMED: only at Admin approval. Pending, payment-pending and
// rejected orders consume nothing.
//
// DAY BOUNDARY: the business timezone (IST, fixed +05:30) already used by the
// working-day deadline system. The server's own timezone is never consulted.
// =============================================================================

const { BUSINESS_TZ_OFFSET_MIN, toBusinessDayParts } = require('./workingDays');

const DEFAULT_BOOKING_STATUS_TEXT = 'Slots Booked';
const BOOKING_STATUS_TEXT_MAX = 60;

// The only order status that consumes capacity (kept in sync with
// models/Order ORDER_STATUS.APPROVED).
const CAPACITY_ORDER_STATUS = 'APPROVED';

const BOOKING_CLOSED_MODE = {
  NONE: 'NONE',
  // Temporarily closed: optionally reopens automatically at bookingReopenAt.
  SLOTS_BOOKED: 'SLOTS_BOOKED',
  // Closed indefinitely: only a manual reopen releases it.
  ALL_SLOTS_BOOKED: 'ALL_SLOTS_BOOKED',
};

const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(value) {
  return String(value).padStart(2, '0');
}

// 'YYYY-MM-DD' calendar date in the business timezone.
function businessDayKey(date = new Date()) {
  const parts = toBusinessDayParts(new Date(date));
  return `${parts.year}-${pad2(parts.month + 1)}-${pad2(parts.day)}`;
}

// Exact UTC instants bounding that business day. IST has no DST, so a fixed
// 24-hour span is correct.
function businessDayRange(date = new Date()) {
  const parts = toBusinessDayParts(new Date(date));
  const startMs = Date.UTC(parts.year, parts.month, parts.day, 0, 0, 0)
    - BUSINESS_TZ_OFFSET_MIN * 60 * 1000;
  return { start: new Date(startMs), end: new Date(startMs + DAY_MS) };
}

// The customer-facing closed text. Empty/blank input falls back to the default
// instead of rendering an empty status, and the text is capped so it cannot
// break the card layout.
function sanitizeStatusText(value) {
  const text = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
  return text ? text.slice(0, BOOKING_STATUS_TEXT_MAX) : DEFAULT_BOOKING_STATUS_TEXT;
}

// Normalize the admin-configured fields of a plan document. Legacy plans have
// none of these fields, so they resolve to "control off, never closed".
function normalizeBookingSettings(plan) {
  const raw = plan || {};
  const limit = Number.isInteger(raw.dailyBookingLimit) && raw.dailyBookingLimit > 0
    ? raw.dailyBookingLimit
    : 0;
  const closedMode = Object.values(BOOKING_CLOSED_MODE).includes(raw.bookingClosedMode)
    ? raw.bookingClosedMode
    : BOOKING_CLOSED_MODE.NONE;
  let reopenAt = null;
  if (raw.bookingReopenAt) {
    const parsed = new Date(raw.bookingReopenAt);
    if (!Number.isNaN(parsed.getTime())) reopenAt = parsed;
  }
  return {
    enabled: raw.bookingControlEnabled === true,
    limit,
    closedMode,
    reopenAt,
    statusText: sanitizeStatusText(raw.bookingStatusText),
  };
}

function isCapacityControlActive(settings) {
  return Boolean(settings && settings.enabled && settings.limit > 0);
}

// Tasks one order item will create. Mirrors the approval loop
// (`for (let i = 0; i < item.quantity; i++) Task.create(...)`), so a quantity of
// 2.5 creates 3 Tasks and a missing/zero quantity creates none.
function tasksForItem(item) {
  if (!item) return 0;
  const quantity = Number(item.quantity);
  if (!Number.isFinite(quantity) || quantity <= 0) return 0;
  return Math.ceil(quantity);
}

// Tasks a list of order items will create for one plan. Several lines of the
// same plan are additive; other plans are ignored.
function tasksForPlan(items, planId) {
  const target = String(planId || '');
  if (!target) return 0;
  let total = 0;
  for (const item of items || []) {
    if (!item || !item.planId || String(item.planId) !== target) continue;
    total += tasksForItem(item);
  }
  return total;
}

// Tasks an approval will create, grouped by plan. This is exactly what the
// approval loop creates, and it is the amount of daily capacity consumed.
function tasksPerPlan(items) {
  const totals = new Map();
  for (const item of items || []) {
    if (!item || !item.planId) continue;
    const planId = String(item.planId);
    const tasks = tasksForItem(item);
    if (tasks <= 0) continue;
    totals.set(planId, (totals.get(planId) || 0) + tasks);
  }
  return totals;
}

// Tasks already consumed today by APPROVED orders of one plan, from plain order
// documents. Used to seed a day's counter; non-approved orders contribute 0.
function approvedTaskCountForPlan(orders, planId) {
  const target = String(planId || '');
  if (!target) return 0;
  const seen = new Set();
  let total = 0;
  for (const order of orders || []) {
    if (!order || order.orderStatus !== CAPACITY_ORDER_STATUS) continue;
    const orderId = order._id || order.id;
    if (orderId) {
      const key = String(orderId);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    total += tasksForPlan(order.items, target);
  }
  return total;
}

// Idempotency key for one order's consumption of one plan's capacity. An order
// can contain several lines of the same plan and is still counted once.
function planCapacityKey(orderId, planId) {
  if (!orderId || !planId) return '';
  return `${String(orderId)}:${String(planId)}`;
}

// The stored count is only valid for the business day it belongs to. A counter
// from a previous IST day therefore reads as zero, which is what resets the
// capacity automatically at midnight without a scheduled job.
function usedCountForDay(counter, now = new Date()) {
  if (!counter) return 0;
  if (counter.dayKey && counter.dayKey !== businessDayKey(now)) return 0;
  const used = Number(counter.usedCount);
  return Number.isFinite(used) && used > 0 ? Math.floor(used) : 0;
}

// Idempotency helper: a key already present in the day's ledger must never be
// consumed again, whatever the caller retries.
function approvalAlreadyCounted(counter, key) {
  const target = key ? String(key) : '';
  if (!target || !counter || !Array.isArray(counter.approvedOrders)) return false;
  return counter.approvedOrders.some(entry => entry && String(entry.key) === target);
}

// Can this approval consume `required` Tasks when `used` are already consumed?
// Used both for the pre-check and for the admin-facing block reason.
function capacityDecision({ limit, used, required }) {
  const safeLimit = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.floor(Number(limit))
    : 0;
  const safeUsed = Number.isFinite(Number(used)) && Number(used) > 0
    ? Math.floor(Number(used))
    : 0;
  const safeRequired = Number.isFinite(Number(required)) && Number(required) > 0
    ? Math.ceil(Number(required))
    : 0;

  const remaining = safeLimit > 0 ? Math.max(0, safeLimit - safeUsed) : null;
  return {
    allowed: safeRequired <= (remaining === null ? Number.POSITIVE_INFINITY : remaining),
    limit: safeLimit,
    used: safeUsed,
    required: safeRequired,
    remaining,
  };
}

// Decide whether booking is open right now.
//   usedCount = Tasks already consumed for the current business day
// Manual closure wins over capacity; an expired temporary closure falls through
// to the capacity check, which is what makes auto-reopen work without a cron.
function resolveBookingAvailability(settings, usedCount = 0, now = new Date()) {
  const nowMs = new Date(now).getTime();
  const used = Number.isFinite(Number(usedCount)) && Number(usedCount) > 0
    ? Math.floor(Number(usedCount))
    : 0;
  const statusText = settings?.statusText || DEFAULT_BOOKING_STATUS_TEXT;

  const closed = (closedBy, autoReopenAt) => ({
    available: false,
    closedBy,
    statusText,
    autoReopenAt: autoReopenAt || null,
    used,
    limit: settings?.limit || 0,
  });

  if (settings?.closedMode === BOOKING_CLOSED_MODE.ALL_SLOTS_BOOKED) {
    return closed('MANUAL_ALL_SLOTS', null);
  }

  if (settings?.closedMode === BOOKING_CLOSED_MODE.SLOTS_BOOKED) {
    const reopenAt = settings.reopenAt;
    if (!reopenAt || reopenAt.getTime() > nowMs) {
      return closed('MANUAL_SLOTS', reopenAt && reopenAt.getTime() > nowMs ? reopenAt : null);
    }
    // Reopen time has passed: booking is open again unless capacity says no.
  }

  if (isCapacityControlActive(settings) && used >= settings.limit) {
    return closed('DAILY_CAPACITY', null);
  }

  return {
    available: true,
    closedBy: null,
    statusText: null,
    autoReopenAt: null,
    used,
    limit: settings?.limit || 0,
  };
}

// The single value a customer may ever receive.
function toCustomerBooking(state) {
  return {
    available: state.available !== false,
    statusText: state.available === false
      ? (state.statusText || DEFAULT_BOOKING_STATUS_TEXT)
      : null,
  };
}

module.exports = {
  DEFAULT_BOOKING_STATUS_TEXT,
  BOOKING_STATUS_TEXT_MAX,
  CAPACITY_ORDER_STATUS,
  BOOKING_CLOSED_MODE,
  businessDayKey,
  businessDayRange,
  sanitizeStatusText,
  normalizeBookingSettings,
  isCapacityControlActive,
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
};
