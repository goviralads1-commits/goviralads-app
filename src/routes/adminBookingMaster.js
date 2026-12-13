// =============================================================================
// ADMIN GLOBAL BOOKINGS CONTROL
// =============================================================================
// One switch for the whole marketplace: accept new bookings or stop them.
// Deliberately isolated from the per-plan booking routes and from the plan
// content endpoints: toggling this never edits a plan, a daily limit, a
// capacity counter or a publication draft.
//
// Only Admin-authenticated callers reach these routes. No customer endpoint
// returns anything from here except { available, statusText }.
// =============================================================================

const express = require('express');
const router = express.Router();

const { authenticateJWT } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/authorization');
const bookingMasterService = require('../services/bookingMasterService');

router.use(authenticateJWT);
router.use(requireAdmin);

function fail(res, err, fallback) {
  const status = err && err.status ? err.status : 500;
  if (status >= 500) console.error('[ADMIN/BOOKING MASTER]', err);
  return res.status(status).json({ error: status >= 500 ? fallback : err.message });
}

// GET /admin/booking-master — current state + optional reopening schedule
router.get('/', async (req, res) => {
  try {
    const master = await bookingMasterService.getAdminBookingMaster();
    return res.status(200).json({ master });
  } catch (err) {
    return fail(res, err, 'Failed to load the bookings switch');
  }
});

// PUT /admin/booking-master
// body: { enabled: boolean, reopenAt?: ISO string | null }
//   enabled: false -> stops new bookings. reopenAt is OPTIONAL; without it the
//                     switch stays OFF until an Admin turns it back ON.
//   enabled: true  -> resumes new bookings and clears any schedule.
router.put('/', async (req, res) => {
  try {
    const body = req.body || {};
    if (typeof body.enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be true or false.' });
    }

    const master = await bookingMasterService.setBookingMaster(
      { enabled: body.enabled, reopenAt: body.reopenAt },
      req.user.id
    );
    return res.status(200).json({ master });
  } catch (err) {
    return fail(res, err, 'Failed to save the bookings switch');
  }
});

module.exports = router;
