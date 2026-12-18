'use strict';
const mongoose = require('mongoose');
// Connector infrastructure ONLY. No CRM records, credentials, raw bearer tokens,
// search text, message bodies, or tool results are stored here.
const schema = new mongoose.Schema({
  _id: { type: String, required: true },
  kind: { type: String, enum: ['pending', 'code', 'grant', 'access', 'refresh', 'rate', 'audit'], required: true },
  data: { type: mongoose.Schema.Types.Mixed, default: {} },
  count: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
}, { timestamps: true, autoCreate: false, autoIndex: false, bufferCommands: false });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
module.exports = mongoose.model('McpSecurityRecord', schema);
