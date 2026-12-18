'use strict';

const mongoose = require('mongoose');

// Manager AI conversation owned by exactly one Main Admin. Completely separate
// from the client AI draft system and its review inbox.
const aiManagerConversationSchema = new mongoose.Schema(
  {
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    title: { type: String, default: 'New conversation', maxlength: 120 },
    language: { type: String, enum: ['en', 'hi', 'hinglish'], default: 'en' },
    status: { type: String, enum: ['ACTIVE', 'ARCHIVED'], default: 'ACTIVE' },
    messageCount: { type: Number, default: 0, min: 0 },
    lastMessageAt: { type: Date, default: null },
    lastMessagePreview: { type: String, default: '', maxlength: 240 },
  },
  { timestamps: true }
);

aiManagerConversationSchema.index({ ownerId: 1, status: 1, updatedAt: -1 });

const AiManagerConversation = mongoose.model('AiManagerConversation', aiManagerConversationSchema);

module.exports = { AiManagerConversation };
