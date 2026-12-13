// =============================================================================
// PLAN AVAILABILITY SUBSCRIPTION — one client, one plan
// =============================================================================
// A client can ask to be told when a FULL plan opens again. The subscription is
// strictly per client and per plan (the unique compound index is the guarantee),
// so subscribing to one plan can never enroll the client in another.
//
// LIFECYCLE:
//   ACTIVE     -> waiting for the plan to become bookable again
//   NOTIFYING  -> claimed by one notification pass (never claim twice)
//   NOTIFIED   -> the availability notification was created successfully, so the
//                 subscription is deactivated; the client may subscribe again
//   CANCELLED  -> the client turned it off, or lost access to the plan before it
//                 reopened (hidden / no longer targeted), in which case nothing
//                 about the plan is sent
// A claim left in NOTIFYING (a write or process died between the claim and the
// NOTIFIED write) is reconciled later: NOTIFIED if the alert exists, otherwise
// ACTIVE again so the same transition can retry, with the attempt that claim
// consumed returned to the budget. See recoverStaleClaims().
// A delivery failure returns the row to ACTIVE and increments failureCount: a
// failed send is never recorded as delivered.
//
// RETRY BOOKKEEPING
//   deliveryAttempts counts the delivery tries made for the CURRENT availability
//   transition, nextRetryAt is the earliest moment the retry sweep may try again
//   (the backoff), and lastFailureAt records the last error. A new transition or
//   a fresh subscription resets them, so the retry budget can never leak across
//   availability windows. A row whose claim write never landed keeps 0 attempts
//   and is recovered from the transition record instead.
// =============================================================================

const mongoose = require('mongoose');

const PLAN_AVAILABILITY_SUBSCRIPTION_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  NOTIFYING: 'NOTIFYING',
  NOTIFIED: 'NOTIFIED',
  CANCELLED: 'CANCELLED',
});

const planAvailabilitySubscriptionSchema = new mongoose.Schema(
  {
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      required: true,
      index: true,
    },
    status: {
      type: String,
      enum: Object.values(PLAN_AVAILABILITY_SUBSCRIPTION_STATUS),
      default: PLAN_AVAILABILITY_SUBSCRIPTION_STATUS.ACTIVE,
      index: true,
    },
    subscribedAt: { type: Date, default: Date.now },
    notifiedAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    // Set when a pass claims the row; a stale claim is never re-claimed, which is
    // what keeps concurrent passes from creating two notifications.
    claimedAt: { type: Date, default: null },
    notificationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Notification',
      default: null,
    },
    failureCount: { type: Number, default: 0 },
    // Delivery tries for the current unavailable -> available transition.
    deliveryAttempts: { type: Number, default: 0 },
    // Earliest moment a retry is allowed. null means no retry is pending.
    nextRetryAt: { type: Date, default: null },
    lastFailureAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// ONE subscription per client+plan. Re-subscribing updates this same row.
planAvailabilitySubscriptionSchema.index({ clientId: 1, planId: 1 }, { unique: true });
// Notification pass: every ACTIVE subscriber of one plan.
planAvailabilitySubscriptionSchema.index({ planId: 1, status: 1 });

const PlanAvailabilitySubscription = mongoose.model(
  'PlanAvailabilitySubscription',
  planAvailabilitySubscriptionSchema
);

module.exports = PlanAvailabilitySubscription;
module.exports.PLAN_AVAILABILITY_SUBSCRIPTION_STATUS = PLAN_AVAILABILITY_SUBSCRIPTION_STATUS;
