'use strict';

// Shared daily/monthly AI spend accounting. Both the existing client draft
// worker (AiDraft) and Manager AI (AiManagerUsage) record estimated cost here so
// the same hard caps apply across every paid request.

function startOfUtcDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
}

function startOfUtcMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0));
}

// Kept identical to the Phase 1 AiDraft pipeline shape so existing offline
// aggregation fixtures continue to exercise the real query.
const DRAFT_SPEND_PIPELINE = (dayStart, monthStart) => [
  {
    $match: {
      'aiMeta.generatedAt': { $gte: monthStart },
      'aiMeta.estimatedCostUsd': { $gt: 0 },
    },
  },
  {
    $group: {
      _id: null,
      monthCostUsd: { $sum: '$aiMeta.estimatedCostUsd' },
      dayCostUsd: {
        $sum: {
          $cond: [
            { $gte: ['$aiMeta.generatedAt', dayStart] },
            '$aiMeta.estimatedCostUsd',
            0,
          ],
        },
      },
    },
  },
];

const MANAGER_SPEND_PIPELINE = (dayStart, monthStart) => [
  {
    $match: {
      generatedAt: { $gte: monthStart },
      estimatedCostUsd: { $gt: 0 },
    },
  },
  {
    $group: {
      _id: null,
      monthCostUsd: { $sum: '$estimatedCostUsd' },
      dayCostUsd: {
        $sum: {
          $cond: [
            { $gte: ['$generatedAt', dayStart] },
            '$estimatedCostUsd',
            0,
          ],
        },
      },
    },
  },
];

function readCostRow(rows) {
  const row = Array.isArray(rows) && rows[0] ? rows[0] : {};
  return {
    dayCostUsd: Math.max(0, Number(row.dayCostUsd) || 0),
    monthCostUsd: Math.max(0, Number(row.monthCostUsd) || 0),
  };
}

// Matches BUDGET_LEASE_ID in models/AiBudgetLock.js. Kept as a local constant so
// this module stays usable in offline tests that never load Mongoose.
const DEFAULT_LEASE_ID = 'openai_generation';

// Process-local unaccounted cost used only when the shared lock document cannot
// be updated. Durable paid calls are protected by a pre-call reservation, so
// this is only an extra conservative fallback while the process is alive.
const localUnaccounted = [];

function resetLocalUnaccountedForTests() {
  localUnaccounted.length = 0;
}

async function readDebtRow(AiBudgetLock, leaseId) {
  if (!AiBudgetLock || typeof AiBudgetLock.findOne !== 'function') return null;
  let query = AiBudgetLock.findOne(
    { _id: leaseId },
    {
      unaccountedCostUsd: 1,
      accountingDebtAt: 1,
      reservedCostUsd: 1,
      reservedAt: 1,
    }
  );
  if (query && typeof query.lean === 'function') query = query.lean();
  if (query && typeof query.exec === 'function') query = await query.exec();
  return query && typeof query === 'object' ? query : null;
}

function addDebtToSpend(target, costUsd, at, dayStart, monthStart) {
  const cost = Math.max(0, Number(costUsd) || 0);
  if (!(cost > 0)) return;
  const when = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(when.getTime())) return;
  if (when >= monthStart) target.monthCostUsd += cost;
  if (when >= dayStart) target.dayCostUsd += cost;
}

function createSpendService({ AiDraft, AiManagerUsage, AiBudgetLock = null, leaseId = DEFAULT_LEASE_ID, now = () => new Date() } = {}) {
  async function spendSummary(nowDate = now()) {
    const date = nowDate instanceof Date ? nowDate : new Date(nowDate);
    const dayStart = startOfUtcDay(date);
    const monthStart = startOfUtcMonth(date);
    let dayCostUsd = 0;
    let monthCostUsd = 0;

    if (AiDraft && typeof AiDraft.aggregate === 'function') {
      const draft = readCostRow(await AiDraft.aggregate(DRAFT_SPEND_PIPELINE(dayStart, monthStart)));
      dayCostUsd += draft.dayCostUsd;
      monthCostUsd += draft.monthCostUsd;
    }
    if (AiManagerUsage && typeof AiManagerUsage.aggregate === 'function') {
      const manager = readCostRow(await AiManagerUsage.aggregate(MANAGER_SPEND_PIPELINE(dayStart, monthStart)));
      dayCostUsd += manager.dayCostUsd;
      monthCostUsd += manager.monthCostUsd;
    }

    // Paid calls whose usage row failed to persist are stored as unaccounted
    // debt on the shared budget-lock document and always count toward both caps.
    const target = { dayCostUsd, monthCostUsd };
    const debtRow = await readDebtRow(AiBudgetLock, leaseId);
    if (debtRow) {
      addDebtToSpend(target, debtRow.unaccountedCostUsd, debtRow.accountingDebtAt, dayStart, monthStart);
      // Pre-charged paid calls stay counted until their cost is durably settled,
      // so a crash/restart cannot forget an unaccounted request.
      addDebtToSpend(target, debtRow.reservedCostUsd, debtRow.reservedAt, dayStart, monthStart);
    }
    for (const entry of localUnaccounted) {
      addDebtToSpend(target, entry.costUsd, entry.at, dayStart, monthStart);
    }

    return {
      dayCostUsd: target.dayCostUsd,
      monthCostUsd: target.monthCostUsd,
      dayStart,
      monthStart,
    };
  }

  /**
   * Durably pre-charges the conservative maximum cost of one paid model call on
   * the shared lock document while the lease is held. Must succeed BEFORE the
   * provider is called; if this write fails the caller fails closed without a
   * paid request. The charge is released only after usage/debt is durable.
   */
  async function reserveCost({ costUsd, ownerId, nowDate = now() } = {}) {
    const cost = Math.max(0, Number(costUsd) || 0);
    if (!(cost > 0)) return { reserved: false, reason: 'NO_COST' };
    if (!AiBudgetLock || typeof AiBudgetLock.updateOne !== 'function') {
      return { reserved: false, reason: 'LOCK_UNAVAILABLE' };
    }
    const date = nowDate instanceof Date ? nowDate : new Date(nowDate);
    const filter = { _id: leaseId };
    if (ownerId) filter.ownerId = ownerId;
    try {
      const result = await AiBudgetLock.updateOne(filter, {
        $inc: { reservedCostUsd: cost },
        $set: { reservedAt: date },
      });
      const matched = result?.matchedCount ?? result?.modifiedCount ?? 0;
      if (!(Number(matched) > 0)) return { reserved: false, reason: 'LEASE_NOT_HELD' };
      return { reserved: true, costUsd: cost };
    } catch (error) {
      return { reserved: false, reason: 'WRITE_FAILED' };
    }
  }

  /**
   * Releases only the reservation created by reserveCost for one paid call.
   * Uses $inc so a stale reservation from an earlier crashed request is never
   * erased. A failed release simply leaves the conservative charge in place.
   */
  async function releaseReservedCost({ costUsd } = {}) {
    const cost = Math.max(0, Number(costUsd) || 0);
    if (!(cost > 0)) return { released: false, reason: 'NO_COST' };
    if (!AiBudgetLock || typeof AiBudgetLock.updateOne !== 'function') {
      return { released: false, reason: 'LOCK_UNAVAILABLE' };
    }
    try {
      const result = await AiBudgetLock.updateOne(
        { _id: leaseId },
        { $inc: { reservedCostUsd: -cost } }
      );
      const matched = result?.matchedCount ?? result?.modifiedCount ?? 0;
      if (!(Number(matched) > 0)) return { released: false, reason: 'NOT_MATCHED' };
      return { released: true };
    } catch (error) {
      return { released: false, reason: 'WRITE_FAILED' };
    }
  }

  /**
   * Records the cost of a paid request whose usage row could not be written.
   * Persists it on the shared budget-lock document so every process sees it;
   * falls back to an in-process debt if the write fails so the cost is never
   * silently forgotten.
   */
  async function recordUnaccountedCost({ costUsd, nowDate = now() } = {}) {
    const cost = Math.max(0, Number(costUsd) || 0);
    if (!(cost > 0)) return { persisted: false, local: false, reason: 'NO_COST' };
    const date = nowDate instanceof Date ? nowDate : new Date(nowDate);
    if (AiBudgetLock && typeof AiBudgetLock.updateOne === 'function') {
      try {
        await AiBudgetLock.updateOne(
          { _id: leaseId },
          { $inc: { unaccountedCostUsd: cost }, $set: { accountingDebtAt: date } }
        );
        return { persisted: true, local: false };
      } catch (error) {
        // Fall through to the process-local debt below.
      }
    }
    localUnaccounted.push({ costUsd: cost, at: date });
    return { persisted: false, local: true };
  }

  function evaluateBudget({ spend, projectedMaxCostUsd, dailyBudgetUsd, monthlyBudgetUsd }) {
    const projected = Math.max(0, Number(projectedMaxCostUsd) || 0);
    const dayTotal = (Number(spend?.dayCostUsd) || 0) + projected;
    const monthTotal = (Number(spend?.monthCostUsd) || 0) + projected;
    const dailyExceeded = dayTotal > Number(dailyBudgetUsd || 0) + 1e-9;
    const monthlyExceeded = monthTotal > Number(monthlyBudgetUsd || 0) + 1e-9;
    return {
      allowed: !dailyExceeded && !monthlyExceeded,
      dailyExceeded,
      monthlyExceeded,
      dayTotal,
      monthTotal,
    };
  }

  return { spendSummary, evaluateBudget, reserveCost, releaseReservedCost, recordUnaccountedCost };
}

module.exports = {
  startOfUtcDay,
  startOfUtcMonth,
  DRAFT_SPEND_PIPELINE,
  MANAGER_SPEND_PIPELINE,
  createSpendService,
  resetLocalUnaccountedForTests,
};
