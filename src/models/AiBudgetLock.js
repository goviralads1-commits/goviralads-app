'use strict';

const mongoose = require('mongoose');

/**
 * Global single-document lease that serializes paid AI generation calls across
 * every backend worker instance. The budget preflight and the actual usage
 * write both happen while this lease is held, so concurrent workers cannot
 * authorize two requests against the same remaining budget.
 *
 * Only one fixed document exists (`_id: 'openai_generation'`). An expired
 * lease (crashed worker) is atomically taken over by the next worker.
 */
const BUDGET_LEASE_ID = 'openai_generation';

const aiBudgetLockSchema = new mongoose.Schema(
  {
    _id: { type: String },
    ownerId: { type: String, default: null },
    acquiredAt: { type: Date, default: null },
    expiresAt: { type: Date, default: null },
  },
  {
    timestamps: true,
  }
);

const AiBudgetLock = mongoose.model('AiBudgetLock', aiBudgetLockSchema);

module.exports = {
  AiBudgetLock,
  BUDGET_LEASE_ID,
};
