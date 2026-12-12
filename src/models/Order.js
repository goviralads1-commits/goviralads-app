const mongoose = require('mongoose');
const orderContentAttachment = require('./orderContentAttachment');

/**
 * ORDER STATUS FLOW:
 * 
 * PENDING_APPROVAL → (Admin Approves) → APPROVED → (Tasks Created) → IN_PROGRESS → COMPLETED
 *                  ↘ (Admin Rejects) → REJECTED (Wallet Refunded)
 */

const ORDER_STATUS = Object.freeze({
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  IN_PROGRESS: 'IN_PROGRESS',
  COMPLETED: 'COMPLETED',
});

const PAYMENT_STATUS = Object.freeze({
  // Only a UPI order starts PENDING: the client has recorded a payment attempt
  // and an admin must verify the bank receipt before the order is approved.
  PENDING: 'PENDING',
  PAID: 'PAID',
  REFUNDED: 'REFUNDED',
});

// Generate unique order ID like "ORD-20240224-A1B2C3"
function generateOrderId() {
  const date = new Date();
  const dateStr = date.toISOString().slice(0, 10).replace(/-/g, '');
  const randomPart = Math.random().toString(36).substring(2, 8).toUpperCase();
  return `ORD-${dateStr}-${randomPart}`;
}

const orderItemSchema = new mongoose.Schema({
  planId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Task',
    required: true,
  },
  planTitle: {
    type: String,
    required: true,
  },
  planImage: {
    type: String,
    default: null,
  },
  planIcon: {
    type: String,
    default: '📦',
  },
  categoryId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'Category',
    default: null,
  },
  categoryName: {
    type: String,
    default: null,
  },
  quantity: {
    type: Number,
    required: true,
    min: 1,
    default: 1,
  },
  unitPrice: {
    type: Number,
    required: true,
    min: 0,
  },
  originalPrice: {
    type: Number,
    default: null,
  },
  totalPrice: {
    type: Number,
    required: true,
    min: 0,
  },
  // Store plan snapshot for reference (in case plan is modified later)
  planSnapshot: {
    upiPrice: { type: Number, default: null },
    estimatedResults: { type: String, default: '' },
    campaignDurationDays: { type: Number, default: null },
    allInclusive: { type: Boolean, default: null },
    serviceConditions: { type: String, default: '' },
    shortfallPolicy: { type: String, default: '' },
    planIncluded: { type: [String], default: [] },
    planExcluded: { type: [String], default: [] },
    planRevisions: { type: Number, default: null },
    description: { type: String, default: '' },
    creditCost: { type: Number, default: 0 },
    // WORKING-DAY DEADLINE SYSTEM: plan delivery duration snapshot (null for legacy plans)
    deliveryDuration: { type: Number, default: null },
    publicNotes: { type: String, default: '' },
    progressMode: { type: String, default: 'AUTO' },
    progressTarget: { type: Number, default: 100 },
    milestones: { type: Array, default: [] },
    autoCompletionCap: { type: Number, default: 100 },
    // Snapshot the Plan's default milestone-edit policy. This is copied to a
    // new Task only when the order is approved; later Plan edits never affect
    // this pending order or any existing Task.
    allowAssignedMilestoneEdit: { type: Boolean, default: false },
    customInputLabel: { type: String, default: '' },
    assignedUsers: { type: Array, default: [] },
    costBreakdown: {
      expenses: { type: Number, default: 0 },
      tax: { type: Number, default: 0 },
      other: { type: Number, default: 0 },
    },
    // Plan default commission setup (for order→task inheritance)
    defaultAssignedUsers: { type: Array, default: [] },
    defaultCommissionRoles: { type: Array, default: [] },
    defaultCostBreakdown: {
      expenses: { type: Number, default: 0 },
      tax: { type: Number, default: 0 },
      other: { type: Number, default: 0 },
    },
    // INTERNAL: Commission basis in ₹ (admin-only, never exposed to client)
    commissionBaseAmount: { type: Number, default: null },
  },
  inputs: [
    {
      link: { type: String, default: '' },
      customInput: { type: String, default: '' },
      attachment: { type: orderContentAttachment, default: undefined, select: false },
    },
  ],
}, { _id: false });

const orderSchema = new mongoose.Schema(
  {
    // Unique human-readable order ID
    orderId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      default: generateOrderId,
    },
    
    // Client who placed the order
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    
    // Order items (plans with quantities)
    items: {
      type: [orderItemSchema],
      required: true,
      validate: {
        validator: function(arr) {
          return arr.length > 0;
        },
        message: 'Order must have at least one item',
      },
    },
    
    // Actual operational expenditure, separate from estimated task commission costs.
    internalFinancials: {
      type: new mongoose.Schema({
        adSpend: { type: Number, min: 0, required: true },
        serviceCosts: { type: Number, min: 0, required: true },
        reason: { type: String, required: true, maxlength: 2000 },
        recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        recordedAt: { type: Date, required: true },
      }, { _id: false }),
      default: undefined,
      select: false,
    },
    // Pricing
    subtotal: {
      type: Number,
      required: true,
      min: 0,
    },
    discount: {
      type: Number,
      default: 0,
      min: 0,
    },
    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },
    
    // Exact source-wise credit split captured at wallet checkout. A rejection
    // refunds each source separately, so subscription credits never come back
    // as wallet credits. Direct UPI orders leave both at 0.
    subscriptionCreditsUsed: {
      type: Number,
      default: 0,
      min: 0,
    },
    walletCreditsUsed: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Payment
    paymentMethod: {
      type: String,
      enum: ['WALLET', 'UPI'],
      default: 'WALLET',
    },
    paymentStatus: {
      type: String,
      enum: Object.values(PAYMENT_STATUS),
      default: PAYMENT_STATUS.PAID,
    },
    // UPI plan orders only: the reference the client paid against and the
    // payment window that produced this order. Both are null for wallet orders.
    paymentReference: {
      type: String,
      default: null,
      trim: true,
    },
    intentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'RechargeIntent',
      default: null,
    },
    // The client's own statement that they completed the UPI transfer. This is
    // an unverified CLAIM only: it never changes paymentStatus/orderStatus and
    // Admin bank-receipt verification stays mandatory. Null until claimed.
    clientPaymentClaimedAt: {
      type: Date,
      default: null,
    },
    // Client-owned suppression of this order's Office/global alerts only.
    // Never changes order history, inbox read state, payment or Admin decisions.
    clientOrderAlertDismissedAt: {
      type: Date,
      default: null,
    },
    // Set only for orders created from a Subscription bundle. It is the
    // idempotency anchor that keeps one bundle from producing two pending
    // orders (see the partial unique index below).
    subscriptionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Subscription',
      default: null,
    },
    transactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WalletTransaction',
      default: null,
    },
    
    // Order Status
    orderStatus: {
      type: String,
      enum: Object.values(ORDER_STATUS),
      default: ORDER_STATUS.PENDING_APPROVAL,
      index: true,
    },
    
    // Admin Actions
    adminNotes: {
      type: String,
      default: '',
      trim: true,
    },
    rejectionReason: {
      type: String,
      default: '',
      trim: true,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    approvedAt: {
      type: Date,
      default: null,
    },
    rejectedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    rejectedAt: {
      type: Date,
      default: null,
    },

    // Archive = hide from the Plan Requests queue only. These fields never take
    // part in payment, approval, refund or task creation, and they are written
    // by their own endpoints so an archive can never change an order status.
    archivedAt: {
      type: Date,
      default: null,
    },
    archivedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    archiveReason: {
      type: String,
      default: '',
      trim: true,
      maxlength: 300,
    },
    
    // Task linkage (populated after approval)
    taskIds: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: 'Task',
      default: [],
    },
    
    // Completion tracking
    completedAt: {
      type: Date,
      default: null,
    },
    
    // Refund tracking
    refundedAt: {
      type: Date,
      default: null,
    },
    refundTransactionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'WalletTransaction',
      default: null,
    },

    // Manual-adjustment tracking for a rejected order whose credit split could
    // not be refunded automatically. Bookkeeping only: these fields never take
    // part in a balance change, a refund, an order status or a payment status.
    manualAdjustmentRequiredAt: {
      type: Date,
      default: null,
    },
    manualAdjustmentReason: {
      type: String,
      enum: ['SPLIT_NOT_RECORDED', 'SPLIT_INCONSISTENT', null],
      default: null,
    },
    manualAdjustmentResolvedAt: {
      type: Date,
      default: null,
    },
    manualAdjustmentResolvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Indexes for common queries
orderSchema.index({ orderStatus: 1, createdAt: -1 });
orderSchema.index({ clientId: 1, createdAt: -1 });
orderSchema.index({ createdAt: -1 });
// One UPI payment window can produce at most one Order. Partial (not sparse)
// because every wallet order stores intentId: null, and a sparse index still
// indexes null — which would allow only ONE such order in the collection.
orderSchema.index(
  { intentId: 1 },
  {
    name: 'order_intent_unique',
    unique: true,
    partialFilterExpression: { intentId: { $type: 'objectId' } },
  }
);
// At most one PENDING_APPROVAL order per client per subscription bundle. The
// predicate is part of the write, so two concurrent purchases cannot both
// create an order (and therefore cannot both deduct credits). Only documents
// that carry a subscriptionId participate, so plan/cart orders are unaffected.
orderSchema.index(
  { clientId: 1, subscriptionId: 1 },
  {
    name: 'order_pending_subscription_unique',
    unique: true,
    partialFilterExpression: {
      subscriptionId: { $type: 'objectId' },
      orderStatus: 'PENDING_APPROVAL',
    },
  }
);

// Pre-save hook to ensure orderId is unique
// NOTE: Using async/await without next() for compatibility with session-based transactions
orderSchema.pre('save', async function() {
  if (this.isNew && !this.orderId) {
    // Generate unique orderId with retry
    let attempts = 0;
    while (attempts < 5) {
      this.orderId = generateOrderId();
      const existing = await this.constructor.findOne({ orderId: this.orderId });
      if (!existing) break;
      attempts++;
    }
  }
  // No next() call - async middleware resolves automatically
});

// Virtual for total items count (considering quantities)
orderSchema.virtual('totalItemsCount').get(function() {
  return this.items.reduce((sum, item) => sum + item.quantity, 0);
});

// Virtual for tasks completion percentage
orderSchema.virtual('completionPercentage').get(function() {
  if (this.taskIds.length === 0) return 0;
  // This would need to be populated with actual task status
  // Will be calculated at runtime when needed
  return null;
});

// Ensure virtuals are included in JSON output
orderSchema.set('toJSON', { virtuals: true });
orderSchema.set('toObject', { virtuals: true });

const Order = mongoose.model('Order', orderSchema);

module.exports = {
  Order,
  ORDER_STATUS,
  PAYMENT_STATUS,
  generateOrderId,
};
