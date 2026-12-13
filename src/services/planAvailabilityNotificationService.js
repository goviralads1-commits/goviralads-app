// =============================================================================
// PLAN AVAILABILITY NOTIFICATIONS — client-controlled, transition based
// =============================================================================
// WHAT THIS DOES
//   A client can subscribe to ONE full plan ("Notify Me When Available"). When
//   that plan actually becomes bookable again, exactly the ACTIVE subscribers of
//   that plan receive one availability notification, and their subscription is
//   deactivated so the client must opt in again if the plan fills up later.
//
// SOURCE OF TRUTH
//   Availability is read from planBookingService.buildCustomerBookingMap — the
//   very same function the customer plan endpoints use. That means Booking
//   Master ON/OFF, the per-plan daily Task limit and manual closures are all
//   honoured exactly as they already are. Nothing here writes a limit, a
//   counter, a closure or an order: this service is read-only on that path.
//
// WHY A SNAPSHOT
//   Only an observed unavailable -> available transition fires notifications.
//   Re-reading an available plan (a page refresh, a repeated poll, a restart)
//   never notifies, so there are no daily reminders and no repeats.
//
// CONCURRENCY + FAILURE
//   Each subscriber row is claimed with a conditional ACTIVE -> NOTIFYING write,
//   so two overlapping passes can never both notify the same client. The row is
//   only marked NOTIFIED after createNotification resolves; a failed send is
//   never recorded as delivered. A failure on ONE subscriber (or on one plan)
//   is contained to that unit: the remaining subscribers, the remaining plans
//   and the retry sweep of the same pass still run.
//
// DELIVERY-TIME AUTHORIZATION
//   Visibility is checked when the client subscribes AND again for every single
//   notification. A plan that has since become hidden, or that no longer targets
//   this client, is never announced: the pending subscription is cancelled
//   instead, so no title, availability or deep link leaks.
//
// RETRY POLICY
//   A failed delivery stays eligible on the SAME transition. The row returns to
//   ACTIVE with deliveryAttempts incremented and nextRetryAt set from a short
//   backoff table, and the pass retries it while the plan is STILL available.
//   No new full -> available transition is required. Once the attempt budget is
//   spent the row stops retrying (and is never marked NOTIFIED); a later real
//   transition gives it a fresh budget. A row whose CLAIM write itself failed
//   recorded no attempt at all, so it is recovered from the transition record
//   instead: the client subscribed before the plan's last observed transition,
//   which means that alert is still owed to them.
//
// STUCK NOTIFYING RECOVERY
//   NOTIFYING is written before createNotification and replaced right after it
//   resolves. If that replacement write (or the process) dies in between, the
//   row can never be claimed again. recoverStaleClaims() reconciles such a row
//   from evidence instead of guessing: if the availability notification this
//   claim would have produced exists, the row is finished as NOTIFIED and
//   NOTHING is sent; if no such notification exists, the row becomes retryable
//   again on the same transition. A claim is only considered stale after
//   STALE_CLAIM_MS, well beyond any realistic createNotification latency.
// =============================================================================

const { Task } = require('../models/Task');
const Notification = require('../models/Notification');
const PlanAvailabilitySnapshot = require('../models/PlanAvailabilitySnapshot');
const PlanAvailabilitySubscription = require('../models/PlanAvailabilitySubscription');
const planBookingService = require('./planBookingService');
const { createNotification, NOTIFICATION_TYPES, ENTITY_TYPES } = require('./notificationService');

const SUBSCRIPTION_STATUS = {
  ACTIVE: 'ACTIVE',
  NOTIFYING: 'NOTIFYING',
  NOTIFIED: 'NOTIFIED',
  CANCELLED: 'CANCELLED',
};

// Only the fields the availability rules and the delivery-time authorization
// check actually read. Without the visibility/targeting fields a hidden plan
// could still be announced to a former subscriber.
const PLAN_BOOKING_FIELDS =
  'title clientId visibility allowedClients targetClients bookingControlEnabled dailyBookingLimit bookingClosedMode bookingReopenAt bookingStatusText';

// Delivery retries for ONE availability transition. Attempt 1 happens on the
// transition pass itself; these are the waits BEFORE attempts 2, 3 and 4.
const MAX_DELIVERY_ATTEMPTS = 4;
const RETRY_DELAYS_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

function retryDelayFor(attempts) {
  if (attempts >= MAX_DELIVERY_ATTEMPTS) return null;
  return RETRY_DELAYS_MS[Math.min(attempts, RETRY_DELAYS_MS.length) - 1];
}

// Age at which a NOTIFYING claim is treated as abandoned. Far above any realistic
// createNotification latency, so an in-flight send is never interfered with.
const STALE_CLAIM_MS = 15 * 60 * 1000;

// How long after a transition an alert that never recorded an attempt is still
// owed. Bounds a late delivery to a recent reopen instead of announcing a plan
// that reopened days ago.
const RETRY_LOOKBACK_MS = 24 * 60 * 60 * 1000;

// Delivery-time authorization for ONE client, using the same rules the plan
// endpoints apply. A subscription taken while the plan was visible must not
// outlive the client's access to it.
function isPlanVisibleToClient(plan, clientId) {
  if (!plan) return false;
  // Marketplace plans only: a plan owned by a client is never announced.
  if (plan.clientId != null) return false;
  const visibility = plan.visibility || 'PUBLIC';
  if (visibility === 'HIDDEN') return false;
  const client = String(clientId);
  if (visibility === 'SELECTED') {
    const allowed = (plan.allowedClients || []).some(candidate => String(candidate) === client);
    if (!allowed) return false;
  }
  if (plan.targetClients && plan.targetClients.length > 0) {
    const targeted = plan.targetClients.some(candidate => String(candidate) === client);
    if (!targeted) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Client-facing subscription state (always scoped to the authenticated client)
// ---------------------------------------------------------------------------
async function getSubscription(clientId, planId) {
  const row = await PlanAvailabilitySubscription.findOne({ clientId, planId })
    .select('status')
    .lean();
  return { subscribed: !!row && row.status === SUBSCRIPTION_STATUS.ACTIVE };
}

async function setSubscription(clientId, planId, enabled, now = new Date()) {
  if (enabled) {
    // One row per client+plan: re-subscribing reactivates the SAME row, so a
    // previously notified/cancelled subscription never duplicates.
    await PlanAvailabilitySubscription.findOneAndUpdate(
      { clientId, planId },
      {
        $set: {
          status: SUBSCRIPTION_STATUS.ACTIVE,
          subscribedAt: now,
          notifiedAt: null,
          cancelledAt: null,
          claimedAt: null,
          notificationId: null,
          // A new request always starts with a clean retry budget: a stale
          // attempt counter from an earlier delivery must never make a brand
          // new subscription look like a retry.
          deliveryAttempts: 0,
          nextRetryAt: null,
          lastFailureAt: null,
        },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } else {
    await PlanAvailabilitySubscription.updateOne(
      // NOTIFIED is included so an explicit "Don't Notify" on an already
      // delivered alert is recorded as the client's choice rather than ignored.
      { clientId, planId, status: { $in: [SUBSCRIPTION_STATUS.ACTIVE, SUBSCRIPTION_STATUS.NOTIFYING, SUBSCRIPTION_STATUS.NOTIFIED] } },
      { $set: { status: SUBSCRIPTION_STATUS.CANCELLED, cancelledAt: now } }
    );
  }
  return getSubscription(clientId, planId);
}

// ---------------------------------------------------------------------------
// One delivery attempt for one subscriber row
// ---------------------------------------------------------------------------
// The ACTIVE -> NOTIFYING claim is the duplicate guard: overlapping passes and
// two subscribers of the same plan can never both send. deliveryAttempts counts
// the tries for the CURRENT transition, so a retry can never loop forever.
async function deliverAvailabilityAlert({ subscriber, plan, now, isRetry }) {
  const planId = plan._id;
  const planTitle = plan.title || 'This plan';

  // A transition starts a fresh budget (attempt 1); a retry adds to it.
  const claim = isRetry
    ? {
        $set: { status: SUBSCRIPTION_STATUS.NOTIFYING, claimedAt: now },
        $inc: { deliveryAttempts: 1 },
      }
    : {
        $set: {
          status: SUBSCRIPTION_STATUS.NOTIFYING,
          claimedAt: now,
          deliveryAttempts: 1,
        },
      };

  let claimed = null;
  try {
    claimed = await PlanAvailabilitySubscription.findOneAndUpdate(
      { _id: subscriber._id, status: SUBSCRIPTION_STATUS.ACTIVE },
      claim,
      { new: true }
    );
  } catch (err) {
    // Nothing was sent and no attempt was recorded: the row stays ACTIVE and is
    // recovered from the transition record on a later pass.
    console.error(
      `[AVAILABILITY] Could not claim subscription ${subscriber._id} for plan ${planId}:`,
      err.message
    );
    return { notified: 0, failed: 1, cancelled: 0 };
  }
  if (!claimed) return { notified: 0, failed: 0, cancelled: 0 };

  // Delivery-time authorization. The claim is taken FIRST, so a cancel here can
  // never race a concurrent send for the same row.
  if (!isPlanVisibleToClient(plan, claimed.clientId)) {
    try {
      await PlanAvailabilitySubscription.updateOne(
        { _id: claimed._id, status: SUBSCRIPTION_STATUS.NOTIFYING, claimedAt: now },
        {
          $set: {
            status: SUBSCRIPTION_STATUS.CANCELLED,
            cancelledAt: now,
            nextRetryAt: null,
          },
        }
      );
    } catch (err) {
      // Left NOTIFYING: the stale-claim recovery reconciles it, and the
      // eligibility check runs again before anything could ever be sent.
      console.error(
        `[AVAILABILITY] Could not cancel ineligible subscription ${claimed._id}:`,
        err.message
      );
    }
    return { notified: 0, failed: 0, cancelled: 1 };
  }

  let notification = null;
  try {
    notification = await createNotification({
      recipientId: claimed.clientId,
      type: NOTIFICATION_TYPES.PLAN_AVAILABLE,
      title: `${planTitle} is available again`,
      message: `A booking slot just opened for "${planTitle}". Book now before it fills up.`,
      relatedEntity: { entityType: ENTITY_TYPES.PLAN, entityId: planId },
      notifyByPush: true,
      pushUrl: `/plans/${planId}`,
    });
  } catch (err) {
    // NOT delivered: back to ACTIVE so the SAME transition can retry it, with a
    // backoff so a broken provider is not hammered every pass. It is never
    // marked as notified.
    const attempts = Number(claimed.deliveryAttempts) || 1;
    const delayMs = retryDelayFor(attempts);
    console.error(
      `[AVAILABILITY] Notification failed (attempt ${attempts}/${MAX_DELIVERY_ATTEMPTS}) for plan ${planId} / client ${claimed.clientId}:`,
      err.message
    );
    try {
      await PlanAvailabilitySubscription.updateOne(
        // claimedAt ties the write to THIS claim: a late completion can never
        // overwrite a newer claim on the same row.
        { _id: claimed._id, status: SUBSCRIPTION_STATUS.NOTIFYING, claimedAt: now },
        {
          $set: {
            status: SUBSCRIPTION_STATUS.ACTIVE,
            lastFailureAt: now,
            // null once the budget is spent: the row stays ACTIVE but is no
            // longer retried until a later transition starts a new budget.
            nextRetryAt: delayMs == null ? null : new Date(now.getTime() + delayMs),
          },
          $inc: { failureCount: 1 },
        }
      );
    } catch (writeErr) {
      // The row stays NOTIFYING and can never be claimed again, so no duplicate
      // can be sent. recoverStaleClaims() reconciles it from the stored alert,
      // or makes it retryable, on a later pass.
      console.error(
        `[AVAILABILITY] Could not record the failed attempt for subscription ${claimed._id}:`,
        writeErr.message
      );
    }
    return { notified: 0, failed: 1, cancelled: 0 };
  }

  // Delivered: deactivate this subscription. This write is deliberately kept
  // OUTSIDE the failure branch — a successful send must never be returned to
  // ACTIVE, because the next pass would then send a second copy.
  try {
    await PlanAvailabilitySubscription.updateOne(
      // claimedAt ties the write to THIS claim: a late completion can never
      // overwrite a newer claim on the same row.
      { _id: claimed._id, status: SUBSCRIPTION_STATUS.NOTIFYING, claimedAt: now },
      {
        $set: {
          status: SUBSCRIPTION_STATUS.NOTIFIED,
          notifiedAt: now,
          notificationId: notification ? notification._id : null,
          nextRetryAt: null,
        },
      }
    );
  } catch (err) {
    // One alert was already created; leave the row NOTIFYING rather than risk a
    // duplicate by reverting it to ACTIVE.
    console.error(
      `[AVAILABILITY] Alert created but subscription ${claimed._id} could not be deactivated:`,
      err.message
    );
  }
  return { notified: 1, failed: 0, cancelled: 0 };
}

// ---------------------------------------------------------------------------
// Recovery for a claim stuck in NOTIFYING
// ---------------------------------------------------------------------------
// The alert itself is already durable in the Notification collection, so the
// safe way out is to look for it rather than to resend. Only an alert created
// at/after the claim can belong to it, so an older alert for the same plan is
// never mistaken for this delivery.
async function findDeliveredAlert(row) {
  return Notification.findOne({
    recipientId: row.clientId,
    type: NOTIFICATION_TYPES.PLAN_AVAILABLE,
    'relatedEntity.entityType': ENTITY_TYPES.PLAN,
    'relatedEntity.entityId': row.planId,
    createdAt: { $gte: row.claimedAt },
  })
    .sort({ createdAt: 1 })
    .select('_id createdAt')
    .lean();
}

// Reconcile claims abandoned between the claim write and the NOTIFIED write.
//   * alert found     -> finish as NOTIFIED, send nothing (no duplicate)
//   * alert not found -> back to ACTIVE and due now, so the SAME transition can
//                        retry it; the attempt that claim consumed is returned to
//                        the budget, capped below the limit so an abandoned FINAL
//                        attempt can still be delivered
async function recoverStaleClaims(now = new Date()) {
  const cutoff = new Date(now.getTime() - STALE_CLAIM_MS);

  const stale = await PlanAvailabilitySubscription.find({
    status: SUBSCRIPTION_STATUS.NOTIFYING,
    claimedAt: { $lte: cutoff },
  })
    .select('clientId planId claimedAt deliveryAttempts')
    .lean();

  let recoveredDelivered = 0;
  let recoveredRetryable = 0;

  for (const row of stale) {
    // Conditional on the exact claim inspected, so two recovering passes (or a
    // late completion of the original claim) cannot both act on it.
    const claimFilter = {
      _id: row._id,
      status: SUBSCRIPTION_STATUS.NOTIFYING,
      claimedAt: row.claimedAt,
    };

    // One row that cannot be reconciled must not stop the others.
    try {
      let delivered = null;
      try {
        delivered = await findDeliveredAlert(row);
      } catch (err) {
        // Cannot tell whether the alert exists: leave the row untouched rather
        // than risk a duplicate. The next pass runs the check again.
        console.error(
          `[AVAILABILITY] Could not verify delivery for subscription ${row._id}:`,
          err.message
        );
        continue;
      }

      if (delivered) {
        const result = await PlanAvailabilitySubscription.updateOne(claimFilter, {
          $set: {
            status: SUBSCRIPTION_STATUS.NOTIFIED,
            notifiedAt: delivered.createdAt || now,
            notificationId: delivered._id,
            nextRetryAt: null,
          },
        });
        if (result && result.modifiedCount) {
          recoveredDelivered += 1;
          console.log(
            `[AVAILABILITY] Recovered subscription ${row._id} as NOTIFIED from the existing alert (nothing resent)`
          );
        }
        continue;
      }

      // No alert exists, so the claim never delivered. Give back the attempt it
      // consumed: an abandoned FINAL attempt would otherwise sit at the attempt
      // limit, where the sweep excludes it, and could never deliver at all. The
      // row is now due on the SAME transition, with the remaining budget intact.
      const attempts = Math.min(
        Number(row.deliveryAttempts) || 0,
        MAX_DELIVERY_ATTEMPTS - 1
      );
      const result = await PlanAvailabilitySubscription.updateOne(claimFilter, {
        $set: {
          status: SUBSCRIPTION_STATUS.ACTIVE,
          nextRetryAt: now,
          deliveryAttempts: attempts,
        },
      });
      if (result && result.modifiedCount) {
        recoveredRetryable += 1;
        console.log(
          `[AVAILABILITY] Recovered subscription ${row._id} as retryable (no alert was created)`
        );
      }
    } catch (err) {
      // Left untouched for the next pass: it stays NOTIFYING, so it can never be
      // claimed twice and no duplicate is possible.
      console.error(
        `[AVAILABILITY] Could not reconcile subscription ${row._id}:`,
        err.message
      );
    }
  }

  return { recoveredDelivered, recoveredRetryable };
}

// Every ACTIVE subscriber of one plan, on a real unavailable -> available
// transition. The transition path always starts a fresh attempt budget. A
// failure for one subscriber is contained so the rest of the list still runs.
async function notifySubscribersForPlan(plan, now = new Date()) {
  const subscribers = await PlanAvailabilitySubscription.find({
    planId: plan._id,
    status: SUBSCRIPTION_STATUS.ACTIVE,
  })
    .select('clientId')
    .lean();

  let notified = 0;
  let failed = 0;
  let cancelled = 0;

  for (const subscriber of subscribers) {
    try {
      const result = await deliverAvailabilityAlert({ subscriber, plan, now, isRetry: false });
      notified += result.notified;
      failed += result.failed;
      cancelled += result.cancelled;
    } catch (err) {
      // Never let one subscriber stop the clients behind it in the list.
      failed += 1;
      console.error(
        `[AVAILABILITY] Delivery for subscriber ${subscriber._id} on plan ${plan._id} failed:`,
        err.message
      );
    }
  }

  return { notified, failed, cancelled };
}

// ---------------------------------------------------------------------------
// Retry sweep for the CURRENT availability window
// ---------------------------------------------------------------------------
// Only plans that are STILL genuinely bookable are considered, so a failed alert
// waits for the next transition instead of firing into a plan that filled up
// again. Two kinds of rows are due here:
//   * deliveryAttempts >= 1: an earlier try failed and nextRetryAt has elapsed.
//   * deliveryAttempts === 0: the CLAIM itself never landed (a database error on
//     that single write, or the process died between the snapshot flip and the
//     fan-out), so no attempt was recorded. Such a row is recognised from the
//     transition record — the client subscribed BEFORE the plan's last observed
//     transition — and is still owed that one alert. A subscription taken while
//     the plan was already available has subscribedAt AFTER that transition, so
//     it stays silent until the plan really fills up and reopens.
async function retryPendingDeliveries(plans, now = new Date(), transitionByPlan = new Map()) {
  if (!plans.length) return { notified: 0, failed: 0, cancelled: 0, retries: 0 };

  const due = await PlanAvailabilitySubscription.find({
    planId: { $in: plans.map(plan => plan._id) },
    status: SUBSCRIPTION_STATUS.ACTIVE,
    deliveryAttempts: { $gte: 1, $lt: MAX_DELIVERY_ATTEMPTS },
    nextRetryAt: { $lte: now },
  })
    .select('clientId planId deliveryAttempts')
    .lean();

  // Rows whose claim never recorded an attempt, bounded to a recent reopen so an
  // alert is never announced for a transition that happened days ago.
  const lookbackStart = now.getTime() - RETRY_LOOKBACK_MS;
  const owedClauses = [];
  for (const plan of plans) {
    const transitionAt = transitionByPlan.get(String(plan._id));
    if (!transitionAt) continue;
    if (new Date(transitionAt).getTime() < lookbackStart) continue;
    owedClauses.push({ planId: plan._id, subscribedAt: { $lte: new Date(transitionAt) } });
  }

  const owed = owedClauses.length === 0
    ? []
    : await PlanAvailabilitySubscription.find({
        status: SUBSCRIPTION_STATUS.ACTIVE,
        deliveryAttempts: 0,
        $or: owedClauses,
      })
        .select('clientId planId deliveryAttempts')
        .lean();

  const planById = new Map(plans.map(plan => [String(plan._id), plan]));
  let notified = 0;
  let failed = 0;
  let cancelled = 0;
  let retries = 0;

  for (const row of [...due, ...owed]) {
    const plan = planById.get(String(row.planId));
    if (!plan) continue;
    retries += 1;
    try {
      const result = await deliverAvailabilityAlert({ subscriber: row, plan, now, isRetry: true });
      notified += result.notified;
      failed += result.failed;
      cancelled += result.cancelled;
    } catch (err) {
      // One broken row never stops the rest of the sweep.
      failed += 1;
      console.error(
        `[AVAILABILITY] Retry for subscription ${row._id} on plan ${row.planId} failed:`,
        err.message
      );
    }
  }

  return { notified, failed, cancelled, retries };
}

// ---------------------------------------------------------------------------
// One availability pass: observe every live plan, act only on real transitions
// ---------------------------------------------------------------------------
async function runAvailabilityPass(now = new Date()) {
  // Reconcile claims abandoned by an earlier crash BEFORE doing new work, so a
  // row freed here can be retried by this same pass. A recovery failure must not
  // cancel the pass: nothing in it can send a duplicate.
  let recovered = 0;
  try {
    const recovery = await recoverStaleClaims(now);
    recovered = recovery.recoveredDelivered + recovery.recoveredRetryable;
  } catch (err) {
    console.error('[AVAILABILITY] Claim recovery failed; continuing with this pass:', err.message);
  }

  // Marketplace plans only: a plan owned by a client is never announced.
  const plans = await Task.find({ isListedInPlans: true, isActivePlan: true, clientId: null })
    .select(PLAN_BOOKING_FIELDS)
    .lean();

  if (!plans.length) {
    return {
      checked: 0,
      transitions: 0,
      notified: 0,
      failed: 0,
      cancelled: 0,
      retries: 0,
      recovered,
      errors: 0,
    };
  }

  // Same availability calculation the customer endpoints use (Booking Master +
  // daily Task limit + manual closure). Never writes anything.
  const bookingByPlan = await planBookingService.buildCustomerBookingMap(plans, now);

  const snapshots = await PlanAvailabilitySnapshot.find({ planId: { $in: plans.map(plan => plan._id) } })
    .select('planId available lastTransitionAt')
    .lean();
  const snapshotByPlan = new Map(snapshots.map(row => [String(row.planId), row]));
  // Last transition observed BEFORE this pass: the retry sweep uses it to tell a
  // subscription taken while the plan was closed (owed an alert) from one taken
  // while it was already bookable (must stay silent).
  const transitionByPlan = new Map(
    snapshots.map(row => [String(row.planId), row.lastTransitionAt || null])
  );

  const seedOps = [];
  const transitions = [];
  // Plans that are genuinely bookable right now: the only plans whose failed
  // alerts may be retried in this window.
  const availablePlans = [];

  for (const plan of plans) {
    const planId = String(plan._id);
    const booking = bookingByPlan.get(planId);
    // No booking verdict means availability is unknown for this pass: never
    // guess "available", because that would fire a false transition.
    if (!booking) continue;
    const available = booking.available !== false;
    if (available) availablePlans.push(plan);
    const previous = snapshotByPlan.get(planId);

    if (!previous) {
      // First observation: record the baseline, notify nobody.
      seedOps.push({
        updateOne: {
          filter: { planId: plan._id },
          update: { $setOnInsert: { available } },
          upsert: true,
        },
      });
      continue;
    }

    if (previous.available === available) continue;
    transitions.push({ plan, from: previous.available, to: available });
  }

  if (seedOps.length > 0) {
    try {
      await PlanAvailabilitySnapshot.bulkWrite(seedOps, { ordered: false });
    } catch (err) {
      // A concurrent pass seeded the same plan first; the rows are equivalent.
      if (!err || err.code !== 11000) throw err;
    }
  }

  let notified = 0;
  let failed = 0;
  let cancelled = 0;
  let errors = 0;
  let transitionCount = 0;

  for (const { plan, from, to } of transitions) {
    // Conditional write is the cross-process guard: only the pass that flips the
    // stored value acts on it. Each plan is isolated, so one failure cannot skip
    // the plans (and the retry sweep) that come after it.
    try {
      const flipped = await PlanAvailabilitySnapshot.updateOne(
        { planId: plan._id, available: from },
        { $set: { available: to, lastTransitionAt: now } }
      );
      if (!flipped || !flipped.modifiedCount) continue;

      if (from === false && to === true) {
        transitionCount += 1;
        const result = await notifySubscribersForPlan(plan, now);
        notified += result.notified;
        failed += result.failed;
        cancelled += result.cancelled;
      }
    } catch (err) {
      errors += 1;
      console.error(
        `[AVAILABILITY] Transition handling failed for plan ${plan._id}:`,
        err.message
      );
    }
  }

  // Same-transition retries. Runs AFTER the transition work, so a row that just
  // failed has nextRetryAt in the future and is not immediately retried.
  let retried = { notified: 0, failed: 0, cancelled: 0, retries: 0 };
  try {
    retried = await retryPendingDeliveries(availablePlans, now, transitionByPlan);
    notified += retried.notified;
    failed += retried.failed;
    cancelled += retried.cancelled;
  } catch (err) {
    errors += 1;
    console.error('[AVAILABILITY] Retry sweep failed:', err.message);
  }

  if (transitionCount > 0 || notified > 0 || failed > 0 || cancelled > 0 || retried.retries > 0) {
    console.log(
      `[AVAILABILITY] checked=${plans.length} transitions=${transitionCount} retries=${retried.retries} notified=${notified} failed=${failed} cancelled=${cancelled}`
    );
  }

  return {
    checked: plans.length,
    transitions: transitionCount,
    retries: retried.retries,
    recovered,
    notified,
    failed,
    cancelled,
    errors,
  };
}

module.exports = {
  SUBSCRIPTION_STATUS,
  MAX_DELIVERY_ATTEMPTS,
  STALE_CLAIM_MS,
  getSubscription,
  setSubscription,
  notifySubscribersForPlan,
  retryPendingDeliveries,
  recoverStaleClaims,
  runAvailabilityPass,
};
