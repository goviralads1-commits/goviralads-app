'use strict';

const mongoose = require('mongoose');

// One document per paid Manager AI API request. Spend is tracked independently
// of conversations so deleting/archiving a chat can never reset budget usage.
const aiManagerUsageSchema = new mongoose.Schema(
  {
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
    kind: {
      type: String,
      enum: ['CHAT_COMPLETION'],
      default: 'CHAT_COMPLETION',
      required: true,
    },
    model: { type: String, default: null },
    promptVersion: { type: String, default: null },
    requestId: { type: String, default: null },
    finishReason: { type: String, default: null },
    latencyMs: { type: Number, default: null },
    usage: {
      inputTokens: { type: Number, default: 0, min: 0 },
      outputTokens: { type: Number, default: 0, min: 0 },
      totalTokens: { type: Number, default: 0, min: 0 },
      cachedInputTokens: { type: Number, default: 0, min: 0 },
    },
    usageEstimated: { type: Boolean, default: false },
    estimatedCostUsd: { type: Number, default: 0, min: 0 },
    generatedAt: { type: Date, required: true, default: Date.now },
  },
  { timestamps: true }
);

// Shared daily/monthly budget aggregation by actual generation time.
aiManagerUsageSchema.index({ generatedAt: 1 });
aiManagerUsageSchema.index({ ownerId: 1, generatedAt: -1 });

const AiManagerUsage = mongoose.model('AiManagerUsage', aiManagerUsageSchema);

module.exports = { AiManagerUsage };
