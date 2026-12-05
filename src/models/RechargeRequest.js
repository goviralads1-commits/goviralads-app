const mongoose = require('mongoose');

const RECHARGE_STATUS = Object.freeze({
  PENDING: 'PENDING',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
});

const rechargeRequestSchema = new mongoose.Schema(
  {
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
    },
    paymentReference: {
      type: String,
      required: true,
      trim: true,
    },
    // Server-issued order reference for UPI recharges. Sparse so legacy
    // requests created before this field existed stay valid; unique so one
    // payment window can never produce two recharge requests.
    reference: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },
    // The payment intent this request was created from (UPI flow only).
    intentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'RechargeIntent',
      default: null,
    },
    // How the client attempted to pay. Additive and optional so legacy manual
    // UTR requests keep working unchanged. createdAt is the attempt timestamp.
    paymentMethod: {
      type: String,
      trim: true,
      default: null,
    },
    status: {
      type: String,
      enum: Object.values(RECHARGE_STATUS),
      default: RECHARGE_STATUS.PENDING,
      required: true,
      index: true,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

const RechargeRequest = mongoose.model('RechargeRequest', rechargeRequestSchema);

module.exports = {
  RechargeRequest,
  RECHARGE_STATUS,
};
