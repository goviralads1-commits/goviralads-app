// =============================================================================
// STAFF CLIENT SCOPE — one resolver for "which clients may this admin see"
// =============================================================================
// Sources, unioned:
//   1. Task assignment (the existing operational relationship)
//   2. ClientStaffAssignment (the same relationship preserved before a Task
//      purge deleted the Task documents that carried it)
//
// `includeSplit` mirrors the exact Task filter each caller already used:
//   false -> { assignedTo: userId }                     (most admin screens)
//   true  -> { assignedTo: userId } OR { assignedUsers.userId: userId }
//                                                       (client analytics)
// Keeping the two forms distinct is what prevents the purge fix from widening
// anyone's access: a grant copied from `assignedUsers` is never returned to a
// caller that only recognised `assignedTo`.
//
// Fail-closed: a query error is thrown to the caller (which already returns
// 500), never swallowed into an empty scope and never widened to "all".
// =============================================================================

const mongoose = require('mongoose');

const { Task } = require('../models/Task');
const { ClientStaffAssignment, ASSIGNMENT_GRANT } = require('../models/ClientStaffAssignment');

const BASE_TASK_SCOPE = {
  isListedInPlans: { $ne: true },
  clientId: { $ne: null },
};

function taskScopeFilter(userId, includeSplit) {
  if (!includeSplit) {
    return { ...BASE_TASK_SCOPE, assignedTo: userId };
  }
  return {
    ...BASE_TASK_SCOPE,
    $or: [{ assignedTo: userId }, { 'assignedUsers.userId': userId }],
  };
}

// Resolve the client ids a staff member is assigned to, as strings.
// Returns [] for a missing user id without touching the database.
async function resolveAssignedClientIds(userId, options = {}) {
  if (!userId) return [];

  const includeSplit = options.includeSplit === true;
  const grants = includeSplit
    ? [ASSIGNMENT_GRANT.ASSIGNED_TO, ASSIGNMENT_GRANT.ASSIGNED_USERS]
    : [ASSIGNMENT_GRANT.ASSIGNED_TO];

  const [fromTasks, fromSnapshot] = await Promise.all([
    Task.distinct('clientId', taskScopeFilter(userId, includeSplit)),
    ClientStaffAssignment.distinct('clientId', { userId, grants: { $in: grants } }),
  ]);

  return [...new Set(
    [...(fromTasks || []), ...(fromSnapshot || [])]
      .filter(Boolean)
      .map(String)
  )];
}

// Copy the assignments ALREADY PRESENT on the Tasks that are about to be
// deleted. Nothing is inferred, nothing new is granted: without this, the
// assignment would vanish with the Task document.
//
// Returns the number of (user, client) pairs written. Must be awaited BEFORE
// the delete so a failure aborts the purge with nothing deleted.
async function captureTaskAssignments(tasks, purgeId = null) {
  const byKey = new Map();

  const add = (userId, clientId, grant) => {
    if (!userId || !clientId) return;
    const key = `${String(userId)}:${String(clientId)}`;
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        userId: new mongoose.Types.ObjectId(String(userId)),
        clientId: new mongoose.Types.ObjectId(String(clientId)),
        grants: new Set(),
      };
      byKey.set(key, entry);
    }
    entry.grants.add(grant);
  };

  for (const task of tasks || []) {
    // Plan documents are never part of an assignment capture.
    if (!task || task.isListedInPlans === true) continue;
    if (task.assignedTo) add(task.assignedTo, task.clientId, ASSIGNMENT_GRANT.ASSIGNED_TO);
    for (const assignment of task.assignedUsers || []) {
      if (assignment && assignment.userId) {
        add(assignment.userId, task.clientId, ASSIGNMENT_GRANT.ASSIGNED_USERS);
      }
    }
  }

  const records = [...byKey.values()];
  if (records.length === 0) return 0;

  const capturedAt = new Date();
  await ClientStaffAssignment.bulkWrite(
    records.map((record) => ({
      updateOne: {
        filter: { userId: record.userId, clientId: record.clientId },
        update: {
          // Union with any earlier capture: a grant is never revoked here.
          $addToSet: { grants: { $each: [...record.grants] } },
          $set: { capturedAt, purgeId: purgeId || null },
        },
        upsert: true,
      },
    })),
    { ordered: false }
  );

  return records.length;
}

module.exports = {
  resolveAssignedClientIds,
  captureTaskAssignments,
};
