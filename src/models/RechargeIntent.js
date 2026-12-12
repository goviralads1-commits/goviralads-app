const mongoose = require('mongoose');

// A RechargeIntent is a short-lived, server-issued UPI payment window.
// It holds the authoritative amount and the UPI ID that was shown to the
// client, so the amount/reference can never be tampered with on submission.
// Creating or consuming an intent NEVER touches the wallet or a subscription.
const RECHARGE_INTENT_STATUS = Object.freeze({
  OPEN: 'OPEN',
  CONSUMED: 'CONSUMED',
  EXPIRED: 'EXPIRED',
});

// What the payment is for. A wallet top-up becomes a RechargeRequest on Pay;
// a subscription plan becomes a SubscriptionRequest on Pay; a service-plan
// order (Plans tab / Cart) becomes a PENDING_APPROVAL Order on Pay. The three
// purposes never share an open payment window.
const PAYMENT_INTENT_PURPOSE = Object.freeze({
  WALLET_RECHARGE: 'WALLET_RECHARGE',
  SUBSCRIPTION: 'SUBSCRIPTION',
  PLAN_PURCHASE: 'PLAN_PURCHASE',
});

// Immutable plan + coupon pricing captured when the window is issued, so the
// amount encoded in the QR is exactly the amount recorded on the request even
// if an admin edits the plan while the client is paying.
const subscriptionSnapshotSchema = new mongoose.Schema(
  {
    creditPool: { type: String, enum: ['WALLET', 'SUBSCRIPTION'] },
    planName: { type: String, default: null },
    planPrice: { type: Number, default: 0 },
    planCredits: { type: Number, default: 0 },
    planBonusCredits: { type: Number, default: 0 },
    planValidityDays: { type: Number, default: 30 },
    couponCode: { type: String, default: null },
    couponDiscount: { type: Number, default: 0 },
    finalPrice: { type: Number, default: 0 },
    totalCredits: { type: Number, default: 0 },
  },
  { _id: false }
);

const rechargeIntentSchema = new mongoose.Schema(
  {
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    // What this window pays for. Defaults to a wallet recharge so intents
    // issued before this field existed keep their original meaning.
    purpose: {
      type: String,
      enum: Object.values(PAYMENT_INTENT_PURPOSE),
      default: PAYMENT_INTENT_PURPOSE.WALLET_RECHARGE,
      required: true,
      index: true,
    },
    // Only set for a SUBSCRIPTION window.
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditPlan',
      default: null,
    },
    subscriptionSnapshot: {
      type: subscriptionSnapshotSchema,
      default: null,
    },
    // Only set for a PLAN_PURCHASE window: the exact plans, quantities and
    // client checkout inputs captured when the QR was issued. The Order created
    // on Pay is built from this snapshot, so neither the amount nor the ordered
    // work can change between QR generation and payment.
    cartItems: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
    cartSubtotal: {
      type: Number,
      default: 0,
    },
    planLabel: {
      type: String,
      default: null,
    },
    // Set ONCE, atomically, when the admin has been notified that this client
    // entered UPI checkout (Event A). It is a notification-deduplication marker
    // only: it never implies a payment attempt, approval or success.
    checkoutNotifiedAt: {
      type: Date,
      default: null,
    },
    // Human-readable order reference embedded in the UPI URI (tr/tn).
    reference: {
      type: String,
      required: true,
      trim: true,
      unique: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
    },
    // Snapshot of the configuration used to build the payment URI. If an admin
    // changes the UPI ID later, an already-issued QR still points at the
    // account the client was shown.
    upiIdSnapshot: {
      type: String,
      required: true,
      trim: true,
    },
    upiPayeeNameSnapshot: {
      type: String,
      trim: true,
      default: 'Go Viral Ads',
    },
    upiUri: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: Object.values(RECHARGE_INTENT_STATUS),
      default: RECHARGE_INTENT_STATUS.OPEN,
      required: true,
      index: true,
    },
    consumedAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

// Fast lookups for the single-open-intent rule and for client-side history.
rechargeIntentSchema.index({ clientId: 1, status: 1, createdAt: -1 });
// The single-open-intent rule is scoped per purpose so a plan payment window
// and a wallet top-up window can coexist without expiring each other.
rechargeIntentSchema.index({ clientId: 1, purpose: 1, status: 1, createdAt: -1 });

const RechargeIntent = mongoose.model('RechargeIntent', rechargeIntentSchema);

module.exports = {
  RechargeIntent,
  RECHARGE_INTENT_STATUS,
  PAYMENT_INTENT_PURPOSE,
};
