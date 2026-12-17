const mongoose = require('mongoose');

const AI_DRAFT_CHANNELS = Object.freeze({
  PLAN_CHAT: 'PLAN_CHAT',
  TASK_CHAT: 'TASK_CHAT',
});

/**
 * Phase 1 uses QUEUED/GENERATING/REVIEW/FAILED/SKIPPED states only.
 * Review/delivery states are reserved so permanent draft documents can move
 * through the Phase 2 review workflow without changing this model.
 */
const AI_DRAFT_STATUS = Object.freeze({
  PENDING_GENERATION: 'PENDING_GENERATION',
  GENERATING: 'GENERATING',
  PENDING_REVIEW: 'PENDING_REVIEW',
  GENERATION_FAILED: 'GENERATION_FAILED',
  BUDGET_SKIPPED: 'BUDGET_SKIPPED',
  SUPERSEDED: 'SUPERSEDED',
  SKIPPED: 'SKIPPED',
  // Reserved for Phase 2 review/delivery.
  APPROVED: 'APPROVED',
  EDITED_APPROVED: 'EDITED_APPROVED',
  REJECTED: 'REJECTED',
  DELIVERED: 'DELIVERED',
  DELIVERY_FAILED: 'DELIVERY_FAILED',
});

const AI_DRAFT_LANGUAGES = Object.freeze(['en', 'hi', 'hinglish']);

const auditEventSchema = new mongoose.Schema(
  {
    type: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    at: {
      type: Date,
      default: Date.now,
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    meta: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  { _id: false }
);

const editSchema = new mongoose.Schema(
  {
    text: { type: String, required: true, maxlength: 4000 },
    editedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    editedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const aiDraftSchema = new mongoose.Schema(
  {
    channel: {
      type: String,
      enum: Object.values(AI_DRAFT_CHANNELS),
      required: true,
      index: true,
    },
    // Stable server-derived conversation identity:
    // PLAN_CHAT:<PlanInquiry._id> or TASK_CHAT:<Task._id>.
    conversationKey: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    // Present only while a queued (PENDING_GENERATION) draft exists. The unique
    // partial index below allows at most one queued draft per conversation.
    activeQueueKey: {
      type: String,
      trim: true,
      default: null,
    },
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    inquiryId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PlanInquiry',
      default: null,
    },
    taskId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      default: null,
    },
    planId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      default: null,
    },

    // Source/trigger tracking. sourceMessageId is the first triggering client
    // message; triggerMessageIds includes coalesced consecutive client messages.
    sourceMessageId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    sourceSenderId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    sourceMessageText: {
      type: String,
      default: '',
      maxlength: 2000,
    },
    latestClientMessageId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
    },
    latestClientMessageText: {
      type: String,
      default: '',
      maxlength: 2000,
    },
    triggerMessageIds: {
      type: [mongoose.Schema.Types.ObjectId],
      default: [],
    },
    coalescedMessageIds: {
      type: [mongoose.Schema.Types.ObjectId],
      default: [],
    },
    clientMessageCount: {
      type: Number,
      default: 1,
      min: 1,
    },
    lastClientMessageAt: {
      type: Date,
      default: null,
    },

    status: {
      type: String,
      enum: Object.values(AI_DRAFT_STATUS),
      default: AI_DRAFT_STATUS.PENDING_GENERATION,
      required: true,
      index: true,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    maxAttempts: {
      type: Number,
      default: 2,
      min: 1,
    },
    nextAttemptAt: {
      type: Date,
      default: Date.now,
    },
    lockedAt: {
      type: Date,
      default: null,
    },
    lastAttemptAt: {
      type: Date,
      default: null,
    },
    error: {
      code: { type: String, default: null },
      message: { type: String, default: null },
      retryable: { type: Boolean, default: null },
    },
    supersededReason: {
      type: String,
      default: null,
    },

    // Permanent generated output. Draft text is never auto-sent to a client.
    draftText: {
      type: String,
      default: '',
      maxlength: 4000,
    },
    language: {
      type: String,
      enum: [...AI_DRAFT_LANGUAGES, null],
      default: null,
    },
    confidence: {
      type: Number,
      default: null,
      min: 0,
      max: 1,
    },
    needsHuman: {
      type: Boolean,
      default: false,
    },
    flags: {
      type: [String],
      default: [],
    },
    aiMeta: {
      model: { type: String, default: null },
      promptVersion: { type: String, default: null },
      requestId: { type: String, default: null },
      latencyMs: { type: Number, default: null },
      finishReason: { type: String, default: null },
      usage: {
        inputTokens: { type: Number, default: 0 },
        outputTokens: { type: Number, default: 0 },
        totalTokens: { type: Number, default: 0 },
        cachedInputTokens: { type: Number, default: 0 },
        estimated: { type: Boolean, default: false },
      },
      estimatedCostUsd: { type: Number, default: 0 },
      generatedAt: { type: Date, default: null },
    },

    // Allowlisted CRM context snapshot. Expired snapshots are cleared while the
    // draft and permanent audit events remain.
    contextSnapshot: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    contextRetentionDays: {
      type: Number,
      default: 180,
      min: 0,
    },
    contextExpiresAt: {
      type: Date,
      default: null,
    },

    // Permanent review/edit/delivery audit foundations for Phase 2.
    review: {
      reviewerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      decision: {
        type: String,
        enum: ['PENDING', 'APPROVED', 'EDITED', 'REJECTED'],
        default: 'PENDING',
      },
      note: { type: String, default: null, maxlength: 2000 },
      reviewedAt: { type: Date, default: null },
    },
    edits: {
      type: [editSchema],
      default: [],
    },
    deliveredText: {
      type: String,
      default: '',
      maxlength: 4000,
    },
    delivery: {
      deliveredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      deliveredAt: { type: Date, default: null },
      notificationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Notification', default: null },
      channelMessageId: { type: mongoose.Schema.Types.ObjectId, default: null },
    },
    auditEvents: {
      type: [auditEventSchema],
      default: [],
    },
  },
  {
    timestamps: true,
  }
);

// One draft document per triggering client message per channel.
aiDraftSchema.index({ channel: 1, sourceMessageId: 1 }, { unique: true });
// A message can belong to at most one draft even after coalescing; enforced in
// MongoDB as well as by the service duplicate check.
aiDraftSchema.index({ channel: 1, triggerMessageIds: 1 }, { unique: true });
// One queued draft per conversation; GENERATING/terminal docs unset this field.
aiDraftSchema.index(
  { activeQueueKey: 1 },
  { unique: true, partialFilterExpression: { activeQueueKey: { $type: 'string' } } }
);
// Worker due-job polling and recovery. createdAt is included so the
// { nextAttemptAt: 1, createdAt: 1 } sort is fully index-backed on ties.
aiDraftSchema.index({ status: 1, nextAttemptAt: 1, createdAt: 1 });
aiDraftSchema.index({ status: 1, lockedAt: 1 });
// Conversation/client history and duplicate checks.
aiDraftSchema.index({ conversationKey: 1, status: 1, createdAt: -1 });
aiDraftSchema.index({ clientId: 1, createdAt: -1 });
aiDraftSchema.index({ inquiryId: 1, createdAt: -1 });
aiDraftSchema.index({ taskId: 1, createdAt: -1 });
// Budget aggregation by actual generation time.
aiDraftSchema.index({ 'aiMeta.generatedAt': 1 });
// Snapshot expiry sweeper.
aiDraftSchema.index({ contextExpiresAt: 1 });

const AiDraft = mongoose.model('AiDraft', aiDraftSchema);

module.exports = {
  AiDraft,
  AI_DRAFT_CHANNELS,
  AI_DRAFT_STATUS,
  AI_DRAFT_LANGUAGES,
};
