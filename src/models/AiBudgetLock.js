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
    // Conservative amount pre-charged before a paid call and released only
    // after its usage row (or debt) is durably stored. Left in place on any
    // failure or crash so a restarted process still counts the spend.
    reservedCostUsd: { type: Number, default: 0 },
    reservedAt: { type: Date, default: null },
    // Paid cost whose usage row could not be written, kept as shared debt.
    unaccountedCostUsd: { type: Number, default: 0 },
    accountingDebtAt: { type: Date, default: null },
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
