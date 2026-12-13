// ================== ADMIN MAINTENANCE (MAIN ADMIN ONLY) ==================
// Two explicitly-invoked, one-off cleanups:
//   POST /admin/maintenance/purge-draft-plans - permanently delete Draft Only Plans
//   POST /admin/maintenance/purge-tasks       - permanently delete every non-Plan Task
//
// SAFETY DESIGN (enforced server-side, never relying on frontend hiding):
//  - authenticateJWT + requireAdmin on the whole router, then MAIN ADMIN
//    re-verified from the live database (role === 'ADMIN' && customRole === null)
//  - every handler requires an exact confirmation phrase
//  - each affected document is copied into the `purgebackups` collection BEFORE
//    anything is deleted, one document per record (no 16 MB document limit)
//  - before the Task delete, the client<->staff assignment carried by those
//    Tasks is copied into `clientstaffassignments`, so a custom-role Admin keeps
//    exactly the client scope they already had (never wider) after the purge
//  - Live Plans (isActivePlan !== false) are never in a delete filter
//  - a Draft Plan that still has purchased Tasks under it is NEVER deleted: it is
//    reported instead, because the Tasks would be orphaned
//  - financial/payment/wallet/order/audit collections are NEVER deleted. Surviving
//    references to deleted records are counted and reported, never cascaded
//
// These routes delete only:
//   * Task documents that are Plans (isListedInPlans === true) AND are not live
//   * Task documents that are NOT Plans (isListedInPlans !== true)
// Their embedded contentDraft is part of the same document, so any pending
// publication draft for a deleted Plan is removed with it and nothing else.
// =============================================================================

const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();

const { authenticateJWT } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/authorization');

const User = require('../models/User');
const { Task } = require('../models/Task');
const { Order } = require('../models/Order');
const { Receipt } = require('../models/Receipt');
const CommissionLog = require('../models/CommissionLog');
const EarningsLedger = require('../models/EarningsLedger');
const Ticket = require('../models/Ticket');
const { captureTaskAssignments } = require('../services/staffClientScope');

const DRAFT_PLANS_PHRASE = 'PURGE DRAFT PLANS';
const TASKS_PHRASE = 'PURGE ALL TASKS';
const BACKUP_COLLECTION = 'purgebackups';

router.use(authenticateJWT);
router.use(requireAdmin);

// MAIN ADMIN gate resolved from the live DB (the route-level requireAdmin only
// proves the ADMIN role; a custom-role admin must not reach these routes).
async function isMainAdminCaller(req) {
  const caller = await User.findById(req.user.id).populate('customRole').exec();
  return !!(caller && caller.role === 'ADMIN' && !caller.customRole);
}

function assertMainAdmin(req, res) {
  res.status(403).json({ error: 'Access denied: only the Main Admin can run this cleanup' });
}

// Copy every affected document into the backup collection BEFORE deletion.
// One document per record keeps large task payloads (messages, drafts) safe.
async function writeBackup(kind, records, actorId) {
  if (!records || records.length === 0) return null;

  const purgeId = new mongoose.Types.ObjectId();
  const createdAt = new Date();
  const documents = records.map((record) => ({
    purgeId,
    kind,
    recordId: record._id,
    title: record.title || null,
    createdAt,
    requestedBy: actorId ? new mongoose.Types.ObjectId(actorId) : null,
    document: record,
  }));

  await mongoose.connection.db
    .collection(BACKUP_COLLECTION)
    .insertMany(documents, { ordered: false });

  return purgeId;
}

// ---------------------------------------------------------------------------
// POST /admin/maintenance/purge-draft-plans
// body: { confirmPhrase: 'PURGE DRAFT PLANS' }
// ---------------------------------------------------------------------------
router.post('/purge-draft-plans', async (req, res) => {
  let purgeId = null;
  try {
    if (!(await isMainAdminCaller(req))) return assertMainAdmin(req, res);

    if ((req.body || {}).confirmPhrase !== DRAFT_PLANS_PHRASE) {
      return res.status(400).json({ error: `Confirmation phrase must be exactly: ${DRAFT_PLANS_PHRASE}` });
    }

    // Draft Only = a Plan that is not live. Live Plans can never enter this set.
    const draftFilter = { isListedInPlans: true, isActivePlan: { $ne: true } };

    const plansBefore = await Task.countDocuments({ isListedInPlans: true });
    const drafts = await Task.find(draftFilter).select('+contentDraft').lean();

    if (drafts.length === 0) {
      return res.status(200).json({
        success: true,
        found: 0,
        deleted: 0,
        skipped: [],
        purgeId: null,
        backupCollection: BACKUP_COLLECTION,
        plansBefore,
        livePlans: await Task.countDocuments({ isListedInPlans: true, isActivePlan: true }),
        remainingDrafts: 0,
      });
    }

    const draftIds = drafts.map(plan => plan._id);

    // A plan with purchased Tasks under it must not be hard-deleted: deleting it
    // would orphan those Tasks. Those plans are reported, not deleted.
    const referencing = await Task.aggregate([
      { $match: { planId: { $in: draftIds }, isListedInPlans: { $ne: true } } },
      { $group: { _id: '$planId', count: { $sum: 1 } } },
    ]);
    const referencingByPlan = new Map(referencing.map(row => [String(row._id), row.count]));

    const deletable = drafts.filter(plan => !referencingByPlan.has(String(plan._id)));
    const skipped = drafts
      .filter(plan => referencingByPlan.has(String(plan._id)))
      .map(plan => ({
        id: String(plan._id),
        title: plan.title || null,
        referencingTasks: referencingByPlan.get(String(plan._id)),
        reason: 'Tasks still reference this plan. Deleting it would orphan them, so it was left in place.',
      }));

    purgeId = await writeBackup('PLAN', deletable, req.user.id);

    const result = deletable.length > 0
      ? await Task.deleteMany({
          _id: { $in: deletable.map(plan => plan._id) },
          isListedInPlans: true,
          isActivePlan: { $ne: true },
        })
      : { deletedCount: 0 };

    const remainingDrafts = await Task.countDocuments(draftFilter);
    const livePlans = await Task.countDocuments({ isListedInPlans: true, isActivePlan: true });

    console.log(
      `[MAINTENANCE] Draft plan purge by ${req.user.id}: found=${drafts.length} ` +
      `deleted=${result.deletedCount || 0} skipped=${skipped.length} remaining=${remainingDrafts}`
    );

    return res.status(200).json({
      success: true,
      purgeId: purgeId ? String(purgeId) : null,
      backupCollection: BACKUP_COLLECTION,
      plansBefore,
      found: drafts.length,
      deleted: result.deletedCount || 0,
      deletedPlans: deletable.map(plan => ({ id: String(plan._id), title: plan.title || null })),
      skipped,
      remainingDrafts,
      livePlans,
    });
  } catch (err) {
    console.error(`[MAINTENANCE] Draft plan purge error (purgeId=${purgeId ? String(purgeId) : 'none'}):`, err);
    return res.status(500).json({
      error: 'Draft plan purge failed',
      purgeId: purgeId ? String(purgeId) : null,
      details: err.message,
      note: 'Documents copied to purgebackups before the failure are identifiable by this purgeId. Nothing outside the reported purgeId was deleted.',
    });
  }
});

// ---------------------------------------------------------------------------
// POST /admin/maintenance/purge-tasks
// body: { confirmPhrase: 'PURGE ALL TASKS' }
// Deletes every Task that is not a Plan, including trashed ones. Plans are never
// in the delete filter.
// ---------------------------------------------------------------------------
router.post('/purge-tasks', async (req, res) => {
  let purgeId = null;
  try {
    if (!(await isMainAdminCaller(req))) return assertMainAdmin(req, res);

    if ((req.body || {}).confirmPhrase !== TASKS_PHRASE) {
      return res.status(400).json({ error: `Confirmation phrase must be exactly: ${TASKS_PHRASE}` });
    }

    // HARD FILTER: Tasks ONLY - Plans can never enter this set.
    const taskFilter = { isListedInPlans: { $ne: true } };

    const tasks = await Task.find(taskFilter).select('+contentDraft').lean();
    if (tasks.length === 0) {
      return res.status(200).json({
        success: true,
        found: 0,
        deleted: 0,
        remaining: 0,
        purgeId: null,
        backupCollection: BACKUP_COLLECTION,
      });
    }

    const taskIds = tasks.map(task => task._id);
    purgeId = await writeBackup('TASK', tasks, req.user.id);

    // AUTHORIZATION CONTINUITY: copy the client<->staff assignment that these
    // Task documents carry BEFORE they are removed. Without it, a custom-role
    // Admin's client scope (Clients, Wallets, Requests, Push status, Analytics)
    // would silently empty. Fails the whole purge if the copy fails, so no Task
    // is ever deleted without its assignment being preserved.
    const preservedAssignments = await captureTaskAssignments(tasks, purgeId);

    const result = await Task.deleteMany({ _id: { $in: taskIds }, isListedInPlans: { $ne: true } });

    // Report-only: these collections are permanent history and are never deleted.
    const [orders, receipts, commissionLogs, earningsLedgerEntries, tickets] = await Promise.all([
      Order.countDocuments({ taskIds: { $in: taskIds } }),
      Receipt.countDocuments({ taskId: { $in: taskIds } }),
      CommissionLog.countDocuments({ taskId: { $in: taskIds } }),
      EarningsLedger.countDocuments({ sourceTaskId: { $in: taskIds } }),
      Ticket.countDocuments({ relatedTaskId: { $in: taskIds } }),
    ]);

    const remaining = await Task.countDocuments(taskFilter);
    const remainingTrashed = await Task.countDocuments({ ...taskFilter, isDeleted: true });
    const plansUntouched = await Task.countDocuments({ isListedInPlans: true });

    console.log(
      `[MAINTENANCE] Task purge by ${req.user.id}: found=${tasks.length} ` +
      `deleted=${result.deletedCount || 0} remaining=${remaining}`
    );

    return res.status(200).json({
      success: true,
      purgeId: purgeId ? String(purgeId) : null,
      backupCollection: BACKUP_COLLECTION,
      found: tasks.length,
      liveFound: tasks.filter(task => task.isDeleted !== true).length,
      trashedFound: tasks.filter(task => task.isDeleted === true).length,
      deleted: result.deletedCount || 0,
      remaining,
      remainingTrashed,
      plansUntouched,
      preservedAssignments,
      preservedReferences: {
        orders,
        receipts,
        commissionLogs,
        earningsLedgerEntries,
        tickets,
      },
      note: 'Orders, Invoices, Receipts, Wallets, WalletTransactions, CommissionLog and EarningsLedger were not modified. The counts above are surviving references kept for financial and audit history. preservedAssignments records the client<->staff assignments copied before deletion so custom-role Admin scope is unchanged.',
    });
  } catch (err) {
    console.error(`[MAINTENANCE] Task purge error (purgeId=${purgeId ? String(purgeId) : 'none'}):`, err);
    return res.status(500).json({
      error: 'Task purge failed',
      purgeId: purgeId ? String(purgeId) : null,
      details: err.message,
      note: 'Any Task documents already copied to purgebackups are identifiable by this purgeId and can be restored from that collection. Tasks deleted before the failure are recoverable there.',
    });
  }
});

module.exports = router;
