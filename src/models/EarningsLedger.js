const mongoose = require('mongoose');
const { isValidPaymentCommissionSource } = require('../config/paymentCommission');

const earningsLedgerSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    type: {
      type: String,
      enum: ['COMMISSION_EARNED', 'COMMISSION_REVERSED', 'ADMIN_BONUS', 'ADMIN_DEDUCT', 'REDEEM_TO_WALLET', 'EXTERNAL_PAYOUT', 'ADMIN_CORRECTION'],
      required: true,
    },
    amount: {
      type: Number,
      required: true,
    },
    sourceTaskId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      default: null,
    },
    // CLIENT-LEVEL PAYMENT COMMISSION — additive linkage for commission earned
    // on verified money received from a client. Empty for task commission and
    // for every historical row.
    sourcePaymentType: {
      type: String,
      default: null,
      validate: {
        validator: isValidPaymentCommissionSource,
        message: 'Invalid payment commission source',
      },
    },
    sourcePaymentId: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
      index: true,
    },
    // Client whose verified payment produced this commission.
    sourceClientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    // Human-readable source label, e.g. "Direct UPI Plan Commission".
    sourceLabel: {
      type: String,
      default: '',
      trim: true,
    },
    sourceCommissionLogId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CommissionLog',
      default: null,
    },
    note: {
      type: String,
      trim: true,
      default: '',
    },
    createdByAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Indexes for efficient queries
earningsLedgerSchema.index({ userId: 1, createdAt: -1 });
earningsLedgerSchema.index({ type: 1 });
earningsLedgerSchema.index({ createdAt: -1 });
// Idempotency index: prevent duplicate COMMISSION_EARNED per user+task
earningsLedgerSchema.index({ userId: 1, sourceTaskId: 1, type: 1 });
// DUPLICATE PREVENTION for payment commission: at most one entry per recipient,
// payment source and ledger type. Partial on sourcePaymentId so task rows (and
// every historical row) are unaffected.
earningsLedgerSchema.index(
  { userId: 1, sourcePaymentType: 1, sourcePaymentId: 1, type: 1 },
  {
    name: 'earnings_payment_unique',
    unique: true,
    partialFilterExpression: { sourcePaymentId: { $type: 'objectId' } },
  }
);

const EarningsLedger = mongoose.model('EarningsLedger', earningsLedgerSchema);

module.exports = EarningsLedger;
