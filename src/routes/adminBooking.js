// =============================================================================
// ADMIN PLAN BOOKING CONTROL
// =============================================================================
// Operational controls for a published plan's daily Task capacity. These are
// deliberately separate from the plan content endpoints: booking control is
// live operational state, not a public content draft, so changing it must not
// create a publication draft or touch pricing, inclusions or descriptions.
//
// Only Admin-authenticated callers reach these routes. No customer endpoint
// returns any number from here.
// =============================================================================

const express = require('express');
const router = express.Router();

const { authenticateJWT } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/authorization');

const { Task } = require('../models/Task');
const planBookingService = require('../services/planBookingService');
const {
  BOOKING_CLOSED_MODE,
  BOOKING_STATUS_TEXT_MAX,
  sanitizeStatusText,
} = require('../utils/planBooking');

router.use(authenticateJWT);
router.use(requireAdmin);

async function loadPlan(planId) {
  if (!planId) return null;
  return Task.findOne({ _id: planId, isListedInPlans: true }).exec();
}

// GET /admin/plan-booking/:planId — current settings + today's count vs limit
router.get('/:planId', async (req, res) => {
  try {
    const plan = await loadPlan(req.params.planId);
    if (!plan) return res.status(404).json({ error: 'Plan not found' });

    const status = await planBookingService.getAdminBookingStatus(plan);
    return res.status(200).json({ booking: status });
  } catch (err) {
    console.error('[ADMIN/PLAN BOOKING] Status error:', err);
    return res.status(500).json({ error: 'Failed to load booking status' });
  }
});

// PUT /admin/plan-booking/:planId/settings
// body: { bookingControlEnabled, dailyBookingLimit, bookingStatusText }
router.put('/:planId/settings', async (req, res) => {
  try {
    const plan = await loadPlan(req.params.planId);
    if (!plan) return res.status(404).json({ error: 'Plan not found' });

    const body = req.body || {};
    const enabled = body.bookingControlEnabled === true;

    let limit = null;
    if (body.dailyBookingLimit !== undefined && body.dailyBookingLimit !== null && body.dailyBookingLimit !== '') {
      const parsed = Number(body.dailyBookingLimit);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10000) {
        return res.status(400).json({ error: 'Daily Task capacity must be a whole number between 1 and 10000.' });
      }
      limit = parsed;
    }

    if (enabled && !limit) {
      return res.status(400).json({ error: 'Set a daily Task capacity before enabling booking control.' });
    }

    const rawText = typeof body.bookingStatusText === 'string' ? body.bookingStatusText : '';
    if (rawText.length > BOOKING_STATUS_TEXT_MAX) {
      return res.status(400).json({ error: `Closed-status text must be ${BOOKING_STATUS_TEXT_MAX} characters or fewer.` });
    }
    const statusText = sanitizeStatusText(rawText);

    const update = {
      bookingControlEnabled: enabled,
      dailyBookingLimit: limit,
      bookingStatusText: statusText,
    };

    // Turning the control off must never leave a manual closure behind that the
    // customer would still see.
    if (!enabled) {
      update.bookingClosedMode = BOOKING_CLOSED_MODE.NONE;
      update.bookingReopenAt = null;
    }

    plan.set(update);
    await plan.save();

    // Seed today's counter immediately, so the admin panel shows the real
    // count against the new limit rather than zero.
    if (enabled) {
      await planBookingService.ensureDayCounter(plan, new Date());
    }

    const status = await planBookingService.getAdminBookingStatus(plan);
    return res.status(200).json({ booking: status });
  } catch (err) {
    console.error('[ADMIN/PLAN BOOKING] Settings error:', err);
    return res.status(500).json({ error: 'Failed to save booking settings' });
  }
});

// POST /admin/plan-booking/:planId/close
// body: { mode: 'SLOTS_BOOKED' | 'ALL_SLOTS_BOOKED', reopenAt?: ISO string }
router.post('/:planId/close', async (req, res) => {
  try {
    const plan = await loadPlan(req.params.planId);
    if (!plan) return res.status(404).json({ error: 'Plan not found' });

    const mode = (req.body || {}).mode;
    if (mode !== BOOKING_CLOSED_MODE.SLOTS_BOOKED && mode !== BOOKING_CLOSED_MODE.ALL_SLOTS_BOOKED) {
      return res.status(400).json({ error: 'Choose a closure mode: SLOTS_BOOKED or ALL_SLOTS_BOOKED.' });
    }

    let reopenAt = null;
    const rawReopenAt = (req.body || {}).reopenAt;
    if (rawReopenAt) {
      if (mode === BOOKING_CLOSED_MODE.ALL_SLOTS_BOOKED) {
        return res.status(400).json({ error: 'All Slots Booked closes booking until a manual reopen; it has no reopening time.' });
      }
      const parsed = new Date(rawReopenAt);
      if (Number.isNaN(parsed.getTime())) {
        return res.status(400).json({ error: 'The reopening date/time is not valid.' });
      }
      if (parsed.getTime() <= Date.now()) {
        return res.status(400).json({ error: 'The reopening date/time must be in the future.' });
      }
      reopenAt = parsed;
    }

    plan.set({
      bookingClosedMode: mode,
      bookingReopenAt: reopenAt,
      bookingClosedAt: new Date(),
      bookingClosedBy: req.user.id,
    });
    await plan.save();

    const status = await planBookingService.getAdminBookingStatus(plan);
    return res.status(200).json({ booking: status });
  } catch (err) {
    console.error('[ADMIN/PLAN BOOKING] Close error:', err);
    return res.status(500).json({ error: 'Failed to close booking' });
  }
});

// POST /admin/plan-booking/:planId/reopen — restore Book Now immediately
router.post('/:planId/reopen', async (req, res) => {
  try {
    const plan = await loadPlan(req.params.planId);
    if (!plan) return res.status(404).json({ error: 'Plan not found' });

    plan.set({
      bookingClosedMode: BOOKING_CLOSED_MODE.NONE,
      bookingReopenAt: null,
      bookingClosedAt: null,
      bookingClosedBy: null,
    });
    await plan.save();

    const status = await planBookingService.getAdminBookingStatus(plan);
    return res.status(200).json({ booking: status });
  } catch (err) {
    console.error('[ADMIN/PLAN BOOKING] Reopen error:', err);
    return res.status(500).json({ error: 'Failed to reopen booking' });
  }
});

module.exports = router;
