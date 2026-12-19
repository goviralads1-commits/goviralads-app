'use strict';

const mongoose = require('mongoose');

// One turn in a Manager AI conversation. Only the visible chat text and a
// minimal tool audit summary (tool name + outcome) are stored here; raw tool
// results and provider payloads are never persisted.
const toolCallSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 80 },
    ok: { type: Boolean, default: false },
    code: { type: String, default: null, maxlength: 80 },
  },
  { _id: false }
);

// Render copy of a pending admin action preview. It is display data only: the
// confirmation token lives solely on the AiManagerAction record as a digest and
// is handed to the browser in the live chat response, never stored here.
const proposalCardSchema = new mongoose.Schema(
  {
    actionId: { type: String, required: true, maxlength: 24 },
    action: { type: String, required: true, maxlength: 60 },
    riskLevel: { type: String, enum: ['LOW', 'HIGH'], default: 'HIGH' },
    summary: { type: String, default: '', maxlength: 400 },
    changes: {
      type: [
        {
          field: { type: String, maxlength: 80 },
          from: { type: String, maxlength: 300 },
          to: { type: String, maxlength: 300 },
        },
      ],
      default: [],
    },
    impact: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    expiresAt: { type: Date, default: null },
    reused: { type: Boolean, default: false },
  },
  { _id: false }
);

const aiManagerMessageSchema = new mongoose.Schema(
  {
    conversationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiManagerConversation',
      required: true,
      index: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    role: { type: String, enum: ['USER', 'ASSISTANT'], required: true },
    content: { type: String, required: true, maxlength: 8000 },
    language: { type: String, enum: ['en', 'hi', 'hinglish'], default: 'en' },
    toolCalls: { type: [toolCallSchema], default: [] },
    meta: {
      model: { type: String, default: null },
      promptVersion: { type: String, default: null },
      requestId: { type: String, default: null },
      latencyMs: { type: Number, default: null },
      estimatedCostUsd: { type: Number, default: 0 },
      inputTokens: { type: Number, default: 0 },
      outputTokens: { type: Number, default: 0 },
      toolRounds: { type: Number, default: 0 },
      proposals: { type: [proposalCardSchema], default: [] },
    },
  },
  { timestamps: true }
);

aiManagerMessageSchema.index({ conversationId: 1, createdAt: 1 });
aiManagerMessageSchema.index({ ownerId: 1, createdAt: -1 });

const AiManagerMessage = mongoose.model('AiManagerMessage', aiManagerMessageSchema);

module.exports = { AiManagerMessage };
