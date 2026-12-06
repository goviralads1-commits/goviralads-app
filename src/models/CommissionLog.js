const mongoose = require('mongoose');
const { isValidPaymentCommissionSource } = require('../config/paymentCommission');

const commissionLogSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    // Task commission (the existing plan workflow) always carries a taskId.
    // Payment commission (verified money received) is linked to the payment
    // source below instead, so taskId is required only for task rows.
    taskId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      required: function () { return !this.sourcePaymentId; },
      default: null,
      index: true,
    },
    taskTitle: {
      type: String,
      required: true,
    },
    // CLIENT-LEVEL PAYMENT COMMISSION — additive and empty for every existing
    // task commission row, so historical records are untouched.
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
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
    // Human-readable source label, e.g. "Credits Recharge Commission".
    sourceLabel: {
      type: String,
      default: '',
      trim: true,
    },
    // Actual verified INR payment the percentage was applied to.
    baseAmount: {
      type: Number,
      default: null,
      min: 0,
    },
    amount: {
      type: Number,
      required: true,
      min: 0,
    },
    commissionType: {
      type: String,
      enum: ['percentage', 'fixed'],
      required: true,
    },
    commissionValue: {
      type: Number,
      required: true,
    },
  },
  {
    timestamps: true, // Adds createdAt and updatedAt
  }
);

// Compound index for efficient queries
commissionLogSchema.index({ userId: 1, createdAt: -1 });
commissionLogSchema.index({ createdAt: -1 });
// DUPLICATE PREVENTION: at most one payment commission per recipient and
// payment source. Partial on sourcePaymentId so task rows (and every
// historical row) are unaffected.
commissionLogSchema.index(
  { userId: 1, sourcePaymentType: 1, sourcePaymentId: 1 },
  {
    name: 'commission_payment_unique',
    unique: true,
    partialFilterExpression: { sourcePaymentId: { $type: 'objectId' } },
  }
);

const CommissionLog = mongoose.model('CommissionLog', commissionLogSchema);

module.exports = CommissionLog;
