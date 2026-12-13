'use strict';

// =============================================================================
// Global Bookings ON/OFF master switch
// =============================================================================
// The BookingMaster model is replaced by an in-memory stand-in so the switch can
// be exercised without a database, .env, network or the plan capacity models.
//
// Scope note: this file proves the SWITCH (state, schedule, auto-reopen,
// validation). The interaction with the per-plan capacity rules is covered in
// planBookingService.test.js, and the pure capacity maths in planBooking.test.js.
// LIMIT: no real MongoDB replica set is exercised here.
// =============================================================================

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const MODEL_PATH = path.join(ROOT, 'src', 'models', 'BookingMaster.js');

const NOW = new Date('2026-12-13T06:00:00Z');
const HOUR = 60 * 60 * 1000;

const state = {
  doc: null,
  updates: [],
};

function reset() {
  state.doc = null;
  state.updates.length = 0;
}

// Minimal Mongo filter support: equality, $ne and $lte. Only the clauses this
// service actually builds are reproduced.
function matches(doc, filter) {
  if (!doc) return false;
  for (const [field, expected] of Object.entries(filter)) {
    const actual = doc[field];
    if (expected && typeof expected === 'object' && !(expected instanceof Date) && !Array.isArray(expected)) {
      if ('$ne' in expected && actual === expected.$ne) return false;
      if ('$lte' in expected) {
        if (actual == null) return false;
        if (new Date(actual).getTime() > new Date(expected.$lte).getTime()) return false;
      }
      continue;
    }
    if (String(actual) !== String(expected)) return false;
  }
  return true;
}

function query(executor) {
  return { lean: async () => executor() };
}

const BookingMaster = {
  BOOKING_MASTER_KEY: 'GLOBAL',
  findOne(filter) {
    return query(() => (matches(state.doc, filter) ? { ...state.doc } : null));
  },
  findOneAndUpdate(filter, update, options = {}) {
    return query(() => {
      state.updates.push({ filter, update, options });
      if (!state.doc) {
        if (!options.upsert) return null;
        state.doc = {
          key: 'GLOBAL',
          enabled: true,
          reopenAt: null,
          closedAt: null,
          closedBy: null,
          ...update.$set,
        };
      } else if (matches(state.doc, filter)) {
        Object.assign(state.doc, update.$set);
      } else {
        return null;
      }
      state.doc.updatedAt = new Date(NOW);
      return { ...state.doc };
    });
  },
};

const originalLoad = Module._load;
Module._load = function load(request, parent, isMain) {
  let resolved = null;
  try {
    resolved = Module._resolveFilename(request, parent, isMain);
  } catch (err) {
    resolved = null;
  }
  if (resolved === MODEL_PATH) return BookingMaster;
  return originalLoad.call(this, request, parent, isMain);
};

const service = require('../src/services/bookingMasterService');

beforeEach(reset);

// ---------------------------------------------------------------------------
// Default behaviour
// ---------------------------------------------------------------------------
test('no stored document means bookings are ON, exactly as before the switch', async () => {
  const master = await service.getBookingMaster(NOW);
  assert.equal(master.enabled, true);
  assert.equal(master.blocked, false);
  assert.equal(master.statusText, null);

  const gate = await service.getBookingMasterGate(NOW);
  assert.deepEqual(gate, { blocked: false, statusText: null, reopenAt: null });

  // A read never creates the singleton and never writes anything.
  assert.equal(state.doc, null);
  assert.equal(state.updates.length, 0);
});

test('an enabling document keeps bookings open', async () => {
  state.doc = { key: 'GLOBAL', enabled: true, reopenAt: null, closedAt: null, closedBy: null };
  const master = await service.getBookingMaster(NOW);
  assert.equal(master.enabled, true);
  assert.equal(master.blocked, false);
  assert.equal(state.updates.length, 0);
});

// ---------------------------------------------------------------------------
// OFF, with and without a schedule
// ---------------------------------------------------------------------------
test('OFF without a schedule stays OFF until a manual switch ON', async () => {
  state.doc = {
    key: 'GLOBAL', enabled: false, reopenAt: null,
    closedAt: new Date(NOW.getTime() - HOUR), closedBy: 'admin-1',
  };

  const master = await service.getBookingMaster(NOW);
  assert.equal(master.enabled, false);
  assert.equal(master.blocked, true);
  assert.equal(master.statusText, 'Bookings Paused');
  assert.equal(master.reopenAt, null);
  assert.equal(master.closedBy, 'admin-1');

  const gate = await service.getBookingMasterGate(NOW);
  assert.equal(gate.blocked, true);
  assert.equal(gate.statusText, 'Bookings Paused');

  // Nothing is scheduled, so no lazy reopen write happens.
  assert.equal(state.updates.length, 0);
});

test('OFF with a future schedule stays OFF and reports the schedule', async () => {
  const reopenAt = new Date(NOW.getTime() + 10 * 24 * HOUR);
  state.doc = { key: 'GLOBAL', enabled: false, reopenAt, closedAt: new Date(NOW), closedBy: 'admin-1' };

  const master = await service.getBookingMaster(NOW);
  assert.equal(master.blocked, true);
  assert.equal(master.reopenAt.getTime(), reopenAt.getTime());
  assert.equal(state.updates.length, 0);
});

test('OFF whose schedule has arrived reopens automatically, once', async () => {
  state.doc = {
    key: 'GLOBAL', enabled: false,
    reopenAt: new Date(NOW.getTime() - 1000),
    closedAt: new Date(NOW.getTime() - 2 * HOUR),
    closedBy: 'admin-1',
  };

  const master = await service.getBookingMaster(NOW);
  assert.equal(master.enabled, true);
  assert.equal(master.blocked, false);
  assert.equal(master.reopenAt, null);
  assert.equal(state.doc.enabled, true);
  assert.equal(state.doc.reopenAt, null);
  assert.equal(state.doc.closedBy, null);

  // The stored state now agrees with what was returned: a second read is a
  // plain ON read with no further write.
  const writesAfterReopen = state.updates.length;
  const again = await service.getBookingMaster(NOW);
  assert.equal(again.enabled, true);
  assert.equal(state.updates.length, writesAfterReopen);
});

// ---------------------------------------------------------------------------
// Switching
// ---------------------------------------------------------------------------
test('switching OFF with no schedule stores the closure and refuses to invent a schedule', async () => {
  const master = await service.setBookingMaster({ enabled: false }, 'admin-1', NOW);

  assert.equal(master.enabled, false);
  assert.equal(master.blocked, true);
  assert.equal(master.reopenAt, null);

  assert.equal(state.doc.enabled, false);
  assert.equal(state.doc.reopenAt, null);
  assert.equal(state.doc.closedBy, 'admin-1');
  assert.ok(state.doc.closedAt instanceof Date);
  // Never scheduled automatically by default.
  assert.equal(state.doc.reopenAt, null);
});

test('switching OFF may store an optional reopening time', async () => {
  const reopenAt = new Date(NOW.getTime() + 14 * 24 * HOUR);
  const master = await service.setBookingMaster(
    { enabled: false, reopenAt: reopenAt.toISOString() },
    'admin-1',
    NOW
  );

  assert.equal(master.enabled, false);
  assert.equal(master.reopenAt.getTime(), reopenAt.getTime());
  assert.equal(state.doc.reopenAt.getTime(), reopenAt.getTime());
});

test('a reopening time that is not in the future is rejected', async () => {
  await assert.rejects(
    () => service.setBookingMaster(
      { enabled: false, reopenAt: new Date(NOW.getTime() - HOUR).toISOString() },
      'admin-1',
      NOW
    ),
    (err) => err.status === 400
  );

  assert.equal(state.doc, null);
  assert.equal(state.updates.length, 0);
});

test('an invalid reopening time is rejected', async () => {
  await assert.rejects(
    () => service.setBookingMaster({ enabled: false, reopenAt: 'not-a-date' }, 'admin-1', NOW),
    (err) => err.status === 400
  );
  assert.equal(state.doc, null);
});

test('switching ON clears the closure and any schedule', async () => {
  state.doc = {
    key: 'GLOBAL', enabled: false,
    reopenAt: new Date(NOW.getTime() + HOUR),
    closedAt: new Date(NOW.getTime() - HOUR),
    closedBy: 'admin-1',
  };

  const master = await service.setBookingMaster({ enabled: true }, 'admin-2', NOW);

  assert.equal(master.enabled, true);
  assert.equal(master.blocked, false);
  assert.equal(master.reopenAt, null);

  assert.equal(state.doc.enabled, true);
  assert.equal(state.doc.reopenAt, null);
  assert.equal(state.doc.closedAt, null);
  assert.equal(state.doc.closedBy, null);
  assert.equal(state.doc.reopenedBy, 'admin-2');
});

test('the admin view always exposes a readable status label', async () => {
  const on = await service.getAdminBookingMaster(NOW);
  assert.equal(on.statusText, service.MASTER_CLOSED_STATUS_TEXT);

  state.doc = { key: 'GLOBAL', enabled: false, reopenAt: null, closedAt: new Date(NOW), closedBy: null };
  const off = await service.getAdminBookingMaster(NOW);
  assert.equal(off.enabled, false);
  assert.equal(off.statusText, 'Bookings Paused');
});
