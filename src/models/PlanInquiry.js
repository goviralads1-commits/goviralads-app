const mongoose = require('mongoose');

// =============================================================================
// PlanInquiry — dedicated pre-sales conversation model for Plan Support Chat.
//
// Modeled on the proven Task Support Chat pattern (messages embedded in one
// document per conversation), but stored in its OWN collection so Plan
// inquiries never touch the shared public Plan document and never appear in any
// Task surface (client/admin task lists, dashboards, counts, reports,
// commission, or Task Support conversations).
//
// Conversation identity: exactly ONE private thread per (clientId, planId),
// enforced by a compound unique index. Two clients discussing the same Plan
// always get separate conversations; a client re-opening the same Plan reuses
// their single existing thread.
//
// Deliberately simple: NO ticket numbers, NO counters, NO pre-save middleware.
// The message sub-schema mirrors Task.messages ({ sender, senderId, text,
// attachments, createdAt }) so existing Task Chat loading/sending/polling/
// rendering patterns can be reused directly.
// =============================================================================

const planInquiryMessageSchema = new mongoose.Schema({
  sender: {
    type: String,
    enum: ['CLIENT', 'ADMIN'],
    required: true,
  },
  senderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  },
  text: {
    type: String,
    required: true,
    trim: true,
    maxlength: 2000,
  },
  attachments: {
    type: [mongoose.Schema.Types.Mixed],
    default: [],
    // Backward-compatible with the Task Chat convention: legacy string image
    // URLs AND server-validated chat media metadata objects. Mixed is
    // storage-only; media is validated server-side before it is written.
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

const planInquirySchema = new mongoose.Schema(
  {
    // The client who owns this conversation. Always taken from the
    // authenticated user (req.user.id) at the API layer — never from the
    // request body — so conversations cannot leak across accounts.
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    // The marketplace Plan being discussed. A Plan is a Task document with
    // isListedInPlans=true; we only REFERENCE it here — no messages are ever
    // written into the shared Plan document itself.
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      required: true,
      index: true,
    },
    // Embedded conversation thread (same shape as Task.messages).
    messages: {
      type: [planInquiryMessageSchema],
      default: [],
    },
    // Timestamp of the most recent message, for list sorting / unread dots.
    lastMessageAt: {
      type: Date,
      default: null,
    },
    // Admin-controlled support workflow status. Mirrors the vocabulary the Admin
    // Support UI already uses so Plan Support keeps its familiar workflow. This
    // is a plain field — no counters, no ticket numbers, no middleware.
    status: {
      type: String,
      enum: ['OPEN', 'IN_PROGRESS', 'AWAITING_CLIENT', 'RESOLVED', 'CLOSED'],
      default: 'OPEN',
      index: true,
    },
    // Lifecycle links (populated later if/when this inquiry converts to a
    // purchase). The inquiry thread is preserved as-is and only cross-referenced.
    convertedOrderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Order',
      default: null,
    },
    convertedTaskId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// One private conversation per client per plan. The compound unique index both
// prevents duplicate threads and gives an efficient lookup key for
// find-or-create on (clientId, planId).
planInquirySchema.index({ clientId: 1, planId: 1 }, { unique: true });

// Admin Plan Support list sorts every conversation by most-recent activity. The
// aggregation sorts on { lastMessageAt: -1, updatedAt: -1 }, so the index must
// carry BOTH keys in that order; a single-key index cannot fully satisfy a
// two-key sort and would leave a blocking in-memory sort stage.
planInquirySchema.index({ lastMessageAt: -1, updatedAt: -1 });

// Admin Order detail looks inquiries up by the order they converted into. The
// field defaults to null (present on EVERY document), and a sparse index only
// skips documents where the field is entirely MISSING — it would still index all
// the nulls, giving no benefit. A partial index on $type 'objectId' indexes only
// genuinely converted inquiries and still serves find({ convertedOrderId: <id> }).
planInquirySchema.index(
  { convertedOrderId: 1 },
  { partialFilterExpression: { convertedOrderId: { $type: 'objectId' } } }
);

const PlanInquiry = mongoose.model('PlanInquiry', planInquirySchema);

module.exports = {
  PlanInquiry,
};
