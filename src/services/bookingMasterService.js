// =============================================================================
// GLOBAL BOOKINGS ON/OFF — master control service
// =============================================================================
// An independent switch that can stop NEW bookings for a period without
// touching the per-plan Daily Task Limit.
//
// It does not replace or modify the daily capacity system:
//   * Bookings ON  -> every existing capacity rule runs exactly as before.
//   * Bookings OFF -> the master check answers "closed" BEFORE those rules are
//                    consulted, so remaining capacity is irrelevant.
// The stored limits, the PlanBookingDay counters and the approval-time
// reservation are never written by anything in this file.
//
// Reopening is lazy: a document whose reopenAt has passed is cleared on the next
// read, mirroring the per-plan clearExpiredClosure(), so no cron job is needed.
//
// A missing document means ON, which is the behaviour that existed before the
// switch was introduced.
// =============================================================================

const BookingMaster = require('../models/BookingMaster');

const MASTER_KEY = BookingMaster.BOOKING_MASTER_KEY || 'GLOBAL';
const MASTER_CLOSED_STATUS_TEXT = 'Bookings Paused';

function toDate(value) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

// Single internal shape. `blocked` is what every customer path reads.
function shape(doc) {
  const enabled = !doc || doc.enabled !== false;
  return {
    enabled,
    blocked: !enabled,
    statusText: enabled ? null : MASTER_CLOSED_STATUS_TEXT,
    reopenAt: toDate(doc && doc.reopenAt),
    closedAt: toDate(doc && doc.closedAt),
    closedBy: doc && doc.closedBy ? String(doc.closedBy) : null,
    updatedAt: toDate(doc && doc.updatedAt),
  };
}

// Read-only resolution used by every customer availability path. Never creates
// the document, so a store that never used the switch keeps zero writes.
async function getBookingMaster(now = new Date()) {
  const moment = new Date(now);
  let doc;
  try {
    doc = await BookingMaster.findOne({ key: MASTER_KEY }).lean();
  } catch (err) {
    console.error('[BOOKING MASTER] Read failed:', err.message);
    return shape(null);
  }

  if (!doc || doc.enabled !== false) return shape(doc);

  const reopenAt = toDate(doc.reopenAt);
  if (!reopenAt || reopenAt.getTime() > moment.getTime()) return shape(doc);

  // The scheduled reopening has arrived. Clear the closure lazily.
  try {
    const reopened = await BookingMaster.findOneAndUpdate(
      { key: MASTER_KEY, enabled: false, reopenAt: { $ne: null, $lte: moment } },
      {
        $set: {
          enabled: true,
          reopenAt: null,
          closedAt: null,
          closedBy: null,
          reopenedAt: moment,
          reopenedBy: null,
        },
      },
      { new: true }
    ).lean();

    if (reopened) {
      console.log('[BOOKING MASTER] Bookings reopened automatically at', moment.toISOString());
      return shape(reopened);
    }

    // Another request reopened it between the read and the update.
    const fresh = await BookingMaster.findOne({ key: MASTER_KEY }).lean();
    return shape(fresh);
  } catch (err) {
    console.error('[BOOKING MASTER] Auto-reopen failed:', err.message);
    return shape(doc);
  }
}

// Compact view for the customer-facing paths.
async function getBookingMasterGate(now = new Date()) {
  const master = await getBookingMaster(now);
  return {
    blocked: master.blocked,
    statusText: master.statusText,
    reopenAt: master.reopenAt,
  };
}

// Admin view. The label describes what customers would see while OFF.
async function getAdminBookingMaster(now = new Date()) {
  const master = await getBookingMaster(now);
  return {
    ...master,
    statusText: master.statusText || MASTER_CLOSED_STATUS_TEXT,
  };
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

// Switch the master control. `reopenAt` is optional when turning OFF and is
// ignored when turning ON. Validation is server-side: a schedule that is not in
// the future is rejected rather than silently stored.
async function setBookingMaster({ enabled, reopenAt } = {}, actorId = null, now = new Date()) {
  const moment = new Date(now);
  const turnOn = enabled === true;

  let scheduledReopenAt = null;
  if (!turnOn && reopenAt) {
    scheduledReopenAt = toDate(reopenAt);
    if (!scheduledReopenAt) throw badRequest('The automatic reopening date/time is not valid.');
    if (scheduledReopenAt.getTime() <= moment.getTime()) {
      throw badRequest('The automatic reopening date/time must be in the future.');
    }
  }

  const update = turnOn
    ? {
        enabled: true,
        reopenAt: null,
        closedAt: null,
        closedBy: null,
        reopenedAt: moment,
        reopenedBy: actorId || null,
        updatedBy: actorId || null,
      }
    : {
        enabled: false,
        reopenAt: scheduledReopenAt,
        closedAt: moment,
        closedBy: actorId || null,
        updatedBy: actorId || null,
      };

  let doc;
  try {
    doc = await BookingMaster.findOneAndUpdate(
      { key: MASTER_KEY },
      { $set: update },
      { new: true, upsert: true, setDefaultsOnInsert: true, runValidators: true }
    ).lean();
  } catch (err) {
    // Two admins toggled at the same instant and the unique key collided.
    if (err && err.code === 11000) {
      doc = await BookingMaster.findOneAndUpdate({ key: MASTER_KEY }, { $set: update }, { new: true }).lean();
    } else {
      throw err;
    }
  }

  console.log(
    `[BOOKING MASTER] Bookings turned ${turnOn ? 'ON' : 'OFF'} by ${actorId || 'system'}` +
    `${scheduledReopenAt ? ` (auto reopen ${scheduledReopenAt.toISOString()})` : ''}`
  );

  return {
    ...shape(doc),
    statusText: shape(doc).statusText || MASTER_CLOSED_STATUS_TEXT,
  };
}

module.exports = {
  MASTER_CLOSED_STATUS_TEXT,
  getBookingMaster,
  getBookingMasterGate,
  getAdminBookingMaster,
  setBookingMaster,
};
