'use strict';

const mongoose = require('mongoose');

// =============================================================================
// Manager AI proposed admin actions.
//
// One document serves three purposes at once:
//   1. the confirmation queue (what the Admin must approve before anything moves),
//   2. the immutable record of what the server computed the change to be
//      (summary + before/after field list + financial impact), and
//   3. the permanent audit trail (who proposed it, who approved it, what the CRM
//      backend actually returned, and when).
//
// Manager AI itself can NEVER write to the CRM. A tool call only ever creates a
// PENDING document here. The mutation happens exclusively on the explicit
// confirm path, which is plain authenticated code with no model involvement.
//
// PENDING and EXPIRED documents are temporary and expire on their own. Once an
// action reaches a terminal state its expiresAt is cleared so the audit record
// survives.
// =============================================================================

const ACTION_STATUSES = Object.freeze([
  'PENDING',
  'EXECUTING',
  'SUCCEEDED',
  'FAILED',
  'CANCELLED',
  'EXPIRED',
]);

// Only PENDING may still be confirmed or cancelled. Everything below is final.
const ACTION_TERMINAL_STATUSES = Object.freeze(['SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED']);

const ACTION_RISK_LEVELS = Object.freeze(['LOW', 'HIGH']);

const MAX_SUMMARY_CHARS = 400;
const MAX_FIELD_CHARS = 80;
const MAX_VALUE_CHARS = 300;
const MAX_CHANGE_FIELDS = 24;

// Every stored value is coerced to a short single-line string. Secrets, tokens
// and oversized CRM blobs must never end up in an audit document.
function safeText(value, maxLength = MAX_VALUE_CHARS) {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

const actionChangeSchema = new mongoose.Schema(
  {
    field: { type: String, required: true, maxlength: MAX_FIELD_CHARS },
    from: { type: String, default: '', maxlength: MAX_VALUE_CHARS },
    to: { type: String, default: '', maxlength: MAX_VALUE_CHARS },
  },
  { _id: false }
);

const actionStatusEventSchema = new mongoose.Schema(
  {
    status: { type: String, enum: ACTION_STATUSES, required: true },
    at: { type: Date, default: Date.now },
    actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    note: { type: String, default: '', maxlength: MAX_VALUE_CHARS },
  },
  { _id: false }
);

// D3 — the exact server-observed state a preview was computed from, so a later
// confirmation can prove it is still approving the same numbers. Typed and
// bounded on purpose: it must never become a channel for arbitrary payloads.
//
// The wallet trio carries the balance the card was drawn from. The task/plan trio
// covers the non-financial actions: `expectedDigest` is a short fingerprint over
// the whole state the preview read, and `expectedFields` is the matching flat
// snapshot kept only so the conflict message can name what actually moved.
const actionExpectedFieldsSchema = new mongoose.Schema(
  {
    status: { type: String, default: '', maxlength: 40 },
    progress: { type: String, default: '', maxlength: 80 },
    progressMode: { type: String, default: '', maxlength: 40 },
    progressTarget: { type: String, default: '', maxlength: 80 },
    progressAchieved: { type: String, default: '', maxlength: 80 },
    assignedTo: { type: String, default: '', maxlength: 80 },
    assignment: { type: String, default: '', maxlength: 500 },
    milestones: { type: String, default: '', maxlength: 900 },
  },
  { _id: false }
);

const actionPreconditionSchema = new mongoose.Schema(
  {
    walletId: { type: String, default: '', maxlength: 64 },
    pool: { type: String, default: '', maxlength: 40 },
    expectedBalance: { type: Number, default: null },
    taskId: { type: String, default: '', maxlength: 64 },
    expectedDigest: { type: String, default: '', maxlength: 64 },
    expectedFields: { type: actionExpectedFieldsSchema, default: null },
  },
  { _id: false }
);

const aiManagerActionSchema = new mongoose.Schema(
  {
    // The Main Admin who owns the conversation. Every read and transition below
    // is filtered on this field, so one admin can never confirm another's action.
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiManagerConversation',
      default: null,
    },
    requestId: { type: String, default: '', maxlength: 64 },
    transport: { type: String, default: 'manager_ai', maxlength: 40 },

    // Registered action name from the action registry, e.g. propose_wallet_adjustment.
    action: { type: String, required: true, maxlength: 80 },
    riskLevel: { type: String, enum: ACTION_RISK_LEVELS, default: 'HIGH' },

    // Server-normalized arguments. The model's raw JSON is never stored or used;
    // this is the zod-parsed canonical shape that execution re-validates.
    args: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    argsHash: { type: String, required: true, maxlength: 64 },

    // sha256 of owner + action + argsHash. `activeDedupeKey` mirrors it while the
    // document is still PENDING so a retried proposal reuses the existing action
    // instead of creating a second one; it is cleared on every terminal state so
    // a genuinely new request for the same change is still possible later.
    dedupeKey: { type: String, required: true, maxlength: 64 },
    activeDedupeKey: { type: String, default: null, maxlength: 64 },

    summary: { type: String, default: '', maxlength: MAX_SUMMARY_CHARS },
    changes: { type: [actionChangeSchema], default: [] },
    // Structured, bounded financial/operational impact for the preview UI.
    impact: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },

    // Written by the server when the preview is built and compared again when the
    // Admin confirms. null means the action carries no staleness precondition.
    preconditions: { type: actionPreconditionSchema, default: null },

    status: { type: String, enum: ACTION_STATUSES, default: 'PENDING' },
    statusHistory: { type: [actionStatusEventSchema], default: [] },

    // Confirmation secret. Only the SHA-256 digest is stored and it is excluded
    // from queries by default, so a leaked document cannot be replayed.
    confirmTokenHash: { type: String, default: null, maxlength: 64, select: false },

    // PENDING proposals die on this deadline. Terminal records null it out and
    // therefore survive as audit history.
    expiresAt: { type: Date, default: null },

    confirmedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    confirmedAt: { type: Date, default: null },
    executedAt: { type: Date, default: null },
    cancelledBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    cancelledAt: { type: Date, default: null },

    // Filled ONLY from the CRM operation's own return value. Nothing in this
    // field can be written by the model.
    result: { type: mongoose.Schema.Types.Mixed, default: null },
    resultSource: { type: String, default: '', maxlength: 80 },
    errorCode: { type: String, default: null, maxlength: 60 },
    errorMessage: { type: String, default: null, maxlength: 400 },
  },
  { timestamps: true }
);

// At most one live proposal per identical change per admin.
aiManagerActionSchema.index(
  { ownerId: 1, activeDedupeKey: 1 },
  { unique: true, partialFilterExpression: { activeDedupeKey: { $type: 'string' } } }
);
aiManagerActionSchema.index({ ownerId: 1, createdAt: -1 });
aiManagerActionSchema.index({ conversationId: 1, createdAt: -1 });
// Sweeps abandoned PENDING proposals. Terminal documents have no expiresAt and
// are therefore never collected.
aiManagerActionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, partialFilterExpression: { expiresAt: { $type: 'date' } } });

const AiManagerAction = mongoose.model('AiManagerAction', aiManagerActionSchema);

module.exports = {
  AiManagerAction,
  ACTION_STATUSES,
  ACTION_TERMINAL_STATUSES,
  ACTION_RISK_LEVELS,
  MAX_CHANGE_FIELDS,
  MAX_SUMMARY_CHARS,
  safeText,
};
