// =============================================================================
// PLAN AVAILABILITY SNAPSHOT — last observed availability per plan
// =============================================================================
// The notification rule is TRANSITION based: only unavailable -> available
// produces notifications. Storing the last observed value means a routine page
// refresh, a repeated poll or a server restart can never re-fire a notification
// for a plan that was already available.
//
// A missing row is the "unknown" state: the first pass records the current value
// and deliberately sends nothing, because no transition has been observed yet.
// =============================================================================

const mongoose = require('mongoose');

const planAvailabilitySnapshotSchema = new mongoose.Schema(
  {
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      required: true,
      unique: true,
      index: true,
    },
    // Availability as last observed by the watcher, using the same booking rules
    // the customer endpoint returns (Booking Master + per-plan capacity/closure).
    available: { type: Boolean, required: true },
    lastTransitionAt: { type: Date, default: null },
  },
  { timestamps: true }
);

const PlanAvailabilitySnapshot = mongoose.model('PlanAvailabilitySnapshot', planAvailabilitySnapshotSchema);

module.exports = PlanAvailabilitySnapshot;
