const mongoose = require('mongoose');

// A RechargeIntent is a short-lived, server-issued UPI payment window.
// It holds the authoritative amount and the UPI ID that was shown to the
// client, so the amount/reference can never be tampered with on submission.
// Creating or consuming an intent NEVER touches the wallet.
const RECHARGE_INTENT_STATUS = Object.freeze({
  OPEN: 'OPEN',
  CONSUMED: 'CONSUMED',
  EXPIRED: 'EXPIRED',
});

const rechargeIntentSchema = new mongoose.Schema(
  {
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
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

const RechargeIntent = mongoose.model('RechargeIntent', rechargeIntentSchema);

module.exports = {
  RechargeIntent,
  RECHARGE_INTENT_STATUS,
};
