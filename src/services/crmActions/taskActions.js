'use strict';

// =============================================================================
// Extracted CRM task operations.
//
// The admin task routes and the Manager AI action tools share ONE implementation
// of every task write, so an AI-proposed change obeys exactly the rules the HTTP
// endpoints enforce - never a parallel copy that can drift.
//
//   * `applyTaskFields`     mirrors the PATCH /admin/tasks/:taskId guard set,
//   * `applyTaskAssignment` mirrors its assignedUsers validation,
//   * `applyTaskStatus`     mirrors PATCH /admin/tasks/:taskId/status,
//   * `applyTaskProgress`   mirrors PATCH /admin/tasks/:taskId/progress,
//   * `createTaskForClient` delegates to taskService.assignTaskToClient, which is
//     the same transactional deduction the "Assign Task" button runs.
//
// Concurrency contract
//   Every mutation re-reads the live document, refuses a write whose preview has
//   drifted (`PREVIEW_STALE`), and never allows a completed task - an immutable
//   financial record - to be edited.
//
// Authorization stays with the caller, exactly as in clientActions.
// =============================================================================

const crypto = require('node:crypto');
const { Task, TASK_STATUS } = require('../../models/Task');
const User = require('../../models/User');
const Wallet = require('../../models/Wallet');
const progressService = require('../progressService');
const taskService = require('../taskService');

class TaskActionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'TaskActionError';
    this.status = status;
    this.code = code;
  }
}

// -----------------------------------------------------------------------------
// Guard sets lifted from PATCH /admin/tasks/:taskId so the route and the AI path
// cannot disagree about what a generic edit may touch.
// -----------------------------------------------------------------------------

/** Fixed at creation; a generic edit must never rewrite them. */
const TASK_IMMUTABLE_FIELDS = Object.freeze(['_id', 'clientId', 'assignedBy', 'commissionSource']);

/**
 * Written only by the purchase / assignment / refund flows. Changing one would
 * let a later trash or reject credit a refund that never happened.
 */
const TASK_FINANCIAL_FIELDS = Object.freeze([
  'creditsUsed',
  'subscriptionCreditsUsed',
  'walletCreditsUsed',
  'creditsRefunded',
  'creditsRefundedAt',
]);

/**
 * Accounting lock: a COMPLETED task is an immutable financial record. These are
 * the fields the existing editor already blocks on completed tasks; Manager AI
 * refuses the whole edit instead, because completing a task settles commission.
 */
const TASK_COMPLETED_BLOCKED_FIELDS = Object.freeze([
  'assignedUsers',
  'assignedTo',
  'commissionValue',
  'commissionType',
  'commissionBaseAmount',
  'defaultCommissionRoles',
  'costBreakdown',
]);

/** Plain descriptive fields - no money, no assignment, no progress. */
const TASK_EDITABLE_FIELDS = Object.freeze([
  'title',
  'description',
  'publicNotes',
  'internalNotes',
  'priority',
  'startDate',
  'endDate',
  'specialInstructions',
]);

/**
 * The only statuses Manager AI may set directly. COMPLETED settles commission and
 * CANCELLED does NOT refund the credits the client already paid, so both stay
 * human-only operations driven from the Admin panel, where the refund and
 * reversal flows run.
 */
const TASK_STATUS_ALLOWED_FOR_AI = Object.freeze([TASK_STATUS.PENDING, TASK_STATUS.ACTIVE]);

/**
 * The assignment share rules the admin editor enforces, in one place so the HTTP
 * route and the AI path cannot drift. Returns the route's existing wording, or
 * null when the list is acceptable. Duplicate detection stays out of here on
 * purpose: the admin PATCH never had it, so adding it would change Admin panel
 * behaviour; `applyTaskAssignment` checks duplicates as an extra AI-path guard.
 */
function assignmentValidationError(assignedUsers) {
  const list = Array.isArray(assignedUsers) ? assignedUsers : [];
  const totalPct = list.reduce((sum, member) => sum + (Number(member && member.percentage) || 0), 0);
  if (totalPct > 100) return 'VALIDATION FAILED: assignedUsers total percentage cannot exceed 100.';
  for (const member of list) {
    if ((Number(member && member.percentage) || 0) < 0) {
      return 'VALIDATION FAILED: assignedUsers percentage cannot be negative.';
    }
  }
  return null;
}

/**
 * The required-field rules the admin "Assign Task" branch enforces before it
 * reaches taskService.assignTaskToClient. The service itself only guards the
 * money, so this is the part an AI-proposed creation would otherwise bypass.
 * Returns the route's existing wording, or null when the task is acceptable.
 */
function validateTaskCreation(candidate = {}) {
  if (!candidate.clientId) return 'TASK VALIDATION FAILED: Client ID is required for execution instances.';
  if (!candidate.title || !String(candidate.title).trim()) return 'TASK VALIDATION FAILED: Title is required.';
  if (!candidate.startDate) return 'TASK VALIDATION FAILED: Start Date is required for execution.';
  if (candidate.creditCost === undefined || candidate.creditCost === null) {
    return 'TASK VALIDATION FAILED: Credit Cost is required.';
  }
  // An execution instance must never double as a marketplace listing toggle.
  if (candidate.isActivePlan === true) {
    return 'TASK VALIDATION FAILED: Execution instances cannot be marked as Active Plans.';
  }
  return assignmentValidationError(candidate.assignedUsers);
}

/**
 * Progress markers are labels on the bar; they never feed calculateProgress and
 * updateTaskProgress() recomputes reached/reachedAt from the live percentage on
 * every call. So editing them cannot move money or fake a completion, but a bad
 * entry (duplicate step, 0%) would render a marker that can never be reached, so
 * the shape is checked here and shared by the preview and the write.
 */
const MILESTONE_MAX = 12;
const MILESTONE_NAME_MAX = 60;

function milestoneValidationError(milestones) {
  if (!Array.isArray(milestones)) return 'VALIDATION FAILED: Milestones must be a list.';
  if (milestones.length > MILESTONE_MAX) return `VALIDATION FAILED: A task can have at most ${MILESTONE_MAX} milestones.`;
  const steps = new Set();
  for (const milestone of milestones) {
    const name = String((milestone && milestone.name) || '').trim();
    const percentage = Number(milestone && milestone.percentage);
    if (!name || name.length > MILESTONE_NAME_MAX) {
      return `VALIDATION FAILED: Every milestone needs a name of 1-${MILESTONE_NAME_MAX} characters.`;
    }
    if (!Number.isInteger(percentage) || percentage < 1 || percentage > 200) {
      return `VALIDATION FAILED: Milestone "${name}" needs a whole percentage between 1 and 200.`;
    }
    if (steps.has(percentage)) return `VALIDATION FAILED: Two milestones sit at ${percentage}%.`;
    steps.add(percentage);
  }
  return null;
}

/** Mirrors the admin progress route's normalization, minus the silent fallbacks. */
function normalizeMilestones(milestones) {
  return milestones.map(milestone => ({
    name: String(milestone.name).trim().slice(0, MILESTONE_NAME_MAX),
    percentage: Number(milestone.percentage),
    color: /^[#][0-9a-fA-F]{6}$/.test(String(milestone.color || '')) ? String(milestone.color) : '#6366f1',
    reached: false,
    reachedAt: null,
  })).sort((a, b) => a.percentage - b.percentage);
}

function dateKey(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString().slice(0, 10);
}

function toId(value) {
  return value === undefined || value === null ? '' : String(value);
}

/** Order-independent, bounded fingerprint of an assignment list. */
function assignmentDigest(assignedUsers) {
  const list = Array.isArray(assignedUsers) ? assignedUsers : [];
  return list
    .map(member => `${toId(member && member.userId)}:${Number(member && member.percentage) || 0}`)
    .sort()
    .join(',');
}

/** Order-dependent fingerprint of the marker list, names and steps only. */
function milestoneText(milestones) {
  const list = Array.isArray(milestones) ? milestones : [];
  return list
    .map(milestone => `${String((milestone && milestone.name) || '').trim().slice(0, 60)}:${Number(milestone && milestone.percentage) || 0}`)
    .join(',');
}

/**
 * Short, stable digest over the task state a preview was drawn from. Stored with
 * the proposal and recomputed at confirmation, so any concurrent change - not
 * only the fields this action writes - invalidates the card the Admin approved.
 */
function taskDriftDigest(snapshot) {
  const material = [
    snapshot.status,
    snapshot.progress,
    snapshot.progressMode,
    snapshot.progressTarget,
    snapshot.progressAchieved,
    snapshot.assignedTo,
    snapshot.assignment,
    snapshot.milestones,
    snapshot.updatedAt,
  ].join('|');
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/** Flat, comparable view used for honest before/after previews. */
function snapshotTaskFields(task) {
  const source = task && typeof task.toObject === 'function' ? task.toObject() : (task || {});
  return {
    taskId: toId(source._id),
    title: source.title ?? '',
    description: source.description ?? '',
    publicNotes: source.publicNotes ?? '',
    internalNotes: source.internalNotes ?? '',
    specialInstructions: source.specialInstructions ?? '',
    priority: source.priority ?? '',
    startDate: dateKey(source.startDate),
    endDate: dateKey(source.endDate),
    status: source.status ?? '',
    progress: Number(source.progress) || 0,
    progressMode: source.progressMode ?? '',
    progressTarget: Number(source.progressTarget) || 0,
    progressAchieved: Number(source.progressAchieved) || 0,
    showProgressDetails: source.showProgressDetails === true,
    assignedTo: toId(source.assignedTo),
    assignment: assignmentDigest(source.assignedUsers),
    milestones: milestoneText(source.milestones),
    creditCost: Number(source.creditCost) || 0,
    creditsUsed: Number(source.creditsUsed) || 0,
    creditsRefunded: source.creditsRefunded === true,
    orderId: toId(source.orderId),
    isListedInPlans: source.isListedInPlans === true,
    isDeleted: source.isDeleted === true,
    updatedAt: source.updatedAt ? new Date(source.updatedAt).toISOString() : '',
    drift: '',
  };
}

function withDrift(snapshot) {
  return { ...snapshot, drift: taskDriftDigest(snapshot) };
}

// -----------------------------------------------------------------------------
// Loads
// -----------------------------------------------------------------------------

/**
 * Loads an operational task (never a marketplace Plan) that is still editable.
 * `lockedOk` is only used by reads that merely report the lock to the Admin.
 */
async function loadEditableTask(taskId, { TaskModel = Task, expectPlan = false, allowCompleted = false } = {}) {
  const task = await TaskModel.findById(taskId).exec();
  if (!task || task.isDeleted === true) {
    throw new TaskActionError(404, 'TASK_NOT_FOUND', 'Task not found');
  }
  const isPlan = task.isListedInPlans === true && !task.clientId;
  if (expectPlan && !isPlan) {
    throw new TaskActionError(400, 'NOT_A_PLAN', 'This record is an operational task, not a marketplace plan.');
  }
  if (!expectPlan && isPlan) {
    throw new TaskActionError(400, 'IS_A_PLAN', 'Use a plan action for a marketplace listing.');
  }
  if (!allowCompleted && task.status === TASK_STATUS.COMPLETED) {
    throw new TaskActionError(409, 'TASK_COMPLETED_LOCKED',
      'This task is completed. A completed task is an immutable financial record, so it can only be changed through the existing reopen flow.');
  }
  return task;
}

/**
 * D3-equivalent drift check for tasks and plans. Compares the digest captured
 * when the card was drawn against the live record, and names the fields that
 * actually moved so the Admin gets a useful conflict instead of a silent re-price.
 */
function assertTaskPreviewCurrent(preconditions, live, { label = 'task' } = {}) {
  if (!preconditions || typeof preconditions !== 'object') return;
  const expectedDigest = typeof preconditions.expectedDigest === 'string' ? preconditions.expectedDigest : '';
  const recordId = typeof preconditions.taskId === 'string' ? preconditions.taskId : '';
  if (!expectedDigest) return;
  if (recordId && recordId !== live.taskId && recordId !== live.planId) {
    throw new TaskActionError(409, 'PREVIEW_STALE',
      `This proposal points at a different ${label} than the one that was previewed. Nothing was changed. Please generate a fresh preview before confirming.`);
  }
  if (expectedDigest === live.drift) return;

  const fieldNames = {
    status: 'Status',
    progress: 'Progress',
    progressMode: 'Progress mode',
    progressTarget: 'Progress target',
    progressAchieved: 'Progress achieved',
    assignedTo: 'Assigned user',
    assignment: 'Team assignment',
    milestones: 'Progress milestones',
  };
  const stored = preconditions.expectedFields && typeof preconditions.expectedFields === 'object'
    ? preconditions.expectedFields
    : null;
  const moved = stored
    ? Object.keys(fieldNames).filter(key => String(stored[key] ?? '') !== String(live[key] ?? '')).map(key => fieldNames[key])
    : [];
  const detail = moved.length ? ` (${[...new Set(moved)].join(', ')} changed)` : '';
  throw new TaskActionError(409, 'PREVIEW_STALE',
    `The ${label} changed after this preview was generated${detail}. Nothing was changed. Please generate a fresh preview before confirming.`);
}

// -----------------------------------------------------------------------------
// Field edit
// -----------------------------------------------------------------------------

/**
 * Rejects any attempt to smuggle a guarded field through a generic edit, with
 * the same wording the HTTP route has always used.
 */
function assertNoGuardedFields(patch) {
  const immutable = TASK_IMMUTABLE_FIELDS.filter(field => patch[field] !== undefined);
  if (immutable.length) {
    throw new TaskActionError(400, 'TASK_FIELD_PROTECTED', `Cannot modify ${immutable.join(', ')} through task editing.`);
  }
  const financial = TASK_FINANCIAL_FIELDS.filter(field => patch[field] !== undefined);
  if (financial.length) {
    throw new TaskActionError(400, 'TASK_FIELD_PROTECTED',
      `Cannot modify ${financial.join(', ')} through task editing. These fields are written only by the purchase and refund flows.`);
  }
  const onCompleted = TASK_COMPLETED_BLOCKED_FIELDS.filter(field => patch[field] !== undefined);
  if (onCompleted.length) {
    throw new TaskActionError(400, 'TASK_FIELD_PROTECTED', `Cannot modify ${onCompleted.join(', ')} on completed tasks.`);
  }
}

/**
 * Applies a whitelisted descriptive-field edit. The route keeps its own
 * pass-through behaviour for the full editor; this entry point is the narrower,
 * value-checked path shared with Manager AI.
 */
async function applyTaskFields({ taskId, patch = {}, preconditions = null }, deps = {}) {
  const TaskModel = deps.Task || Task;
  assertNoGuardedFields(patch);

  const unknown = Object.keys(patch).filter(field => !TASK_EDITABLE_FIELDS.includes(field));
  if (unknown.length) {
    throw new TaskActionError(400, 'TASK_FIELD_NOT_EDITABLE', `These fields are not editable through this action: ${unknown.join(', ')}.`);
  }

  const task = await loadEditableTask(taskId, { TaskModel });
  const before = withDrift(snapshotTaskFields(task));
  assertTaskPreviewCurrent(preconditions, before);

  for (const [field, value] of Object.entries(patch)) {
    task[field] = typeof value === 'string' ? value.trim() : value;
  }
  if (patch.startDate !== undefined) task.startDate = patch.startDate ? new Date(patch.startDate) : null;
  if (patch.endDate !== undefined) task.endDate = patch.endDate ? new Date(patch.endDate) : null;

  await task.save();
  return { task, before, after: withDrift(snapshotTaskFields(task)) };
}

// -----------------------------------------------------------------------------
// Assignment
// -----------------------------------------------------------------------------

/**
 * Replaces the team assignment on one task. Mirrors the route validations: total
 * share may not exceed 100, no negative share, no duplicate member. Every member
 * must be a live user account, because a dangling userId silently loses that
 * person's commission at completion time.
 */
async function applyTaskAssignment({ taskId, assignedUsers = [], assignedTo, preconditions = null }, deps = {}) {
  const TaskModel = deps.Task || Task;
  const UserModel = deps.User || User;

  if (!Array.isArray(assignedUsers) || assignedUsers.length === 0) {
    if (assignedTo === undefined) {
      throw new TaskActionError(400, 'ASSIGNMENT_REQUIRED', 'Assign at least one team member with a percentage share.');
    }
    // Clearing the whole team is only allowed together with a primary assignee,
    // so a task can never end up with nobody accountable for it.
    assignedUsers = [];
  }

  const shareError = assignmentValidationError(assignedUsers);
  if (shareError) {
    throw new TaskActionError(400, 'ASSIGNMENT_PERCENTAGE_INVALID', shareError);
  }

  const task = await loadEditableTask(taskId, { TaskModel });
  const before = withDrift(snapshotTaskFields(task));
  assertTaskPreviewCurrent(preconditions, before);

  const requestedIds = assignedUsers.map(member => toId(member && member.userId)).filter(Boolean);
  const primaryId = assignedTo === null || assignedTo === '' ? '' : toId(assignedTo);
  if (primaryId && !requestedIds.includes(primaryId)) requestedIds.push(primaryId);
  if (requestedIds.length !== new Set(requestedIds).size) {
    throw new TaskActionError(400, 'ASSIGNMENT_DUPLICATE', 'VALIDATION FAILED: Duplicate userId in assignedUsers.');
  }

  const UserModelForQuery = UserModel;
  const found = requestedIds.length
    ? await UserModelForQuery.find({ _id: { $in: requestedIds }, isDeleted: { $ne: true } }).select('_id role status identifier profile.name').lean().exec()
    : [];
  const byId = new Map(found.map(row => [String(row._id), row]));
  const missing = requestedIds.filter(id => !byId.has(id));
  if (missing.length) {
    throw new TaskActionError(400, 'ASSIGNMENT_USER_NOT_FOUND', `These assignees are not live CRM user accounts: ${missing.join(', ')}.`);
  }

  const normalized = assignedUsers.map(member => ({
    userId: toId(member.userId),
    percentage: Number(member.percentage) || 0,
    role: member.role || (byId.get(toId(member.userId)) ? byId.get(toId(member.userId)).role : '') || '',
  }));

  task.assignedUsers = normalized;
  // assignedTo is the single accountable owner. Setting it to null unassigns.
  if (assignedTo !== undefined) task.assignedTo = primaryId || null;
  await task.save();

  return {
    task,
    before,
    after: withDrift(snapshotTaskFields(task)),
    members: normalized.map(member => ({
      userId: member.userId,
      percentage: member.percentage,
      name: (byId.get(member.userId)?.profile?.name || byId.get(member.userId)?.identifier || '').slice(0, 120),
    })),
  };
}

// -----------------------------------------------------------------------------
// Status
// -----------------------------------------------------------------------------

/**
 * Sets a task back to PENDING or forward to ACTIVE. Deliberately narrower than
 * the HTTP route: COMPLETED settles plan commission and CANCELLED leaves the
 * client's deducted credits unrefunded, so neither is reachable here.
 */
async function applyTaskStatus({ taskId, status, preconditions = null }, deps = {}) {
  const TaskModel = deps.Task || Task;
  if (!TASK_STATUS_ALLOWED_FOR_AI.includes(status)) {
    throw new TaskActionError(400, 'STATUS_NOT_ALLOWED',
      `Manager AI may only set ${TASK_STATUS_ALLOWED_FOR_AI.join(' or ')}. Completing a task settles commission and cancelling it does not refund the client's credits, so those stay manual.`);
  }
  const task = await loadEditableTask(taskId, { TaskModel });
  const before = withDrift(snapshotTaskFields(task));
  assertTaskPreviewCurrent(preconditions, before);
  if (task.status === status) {
    throw new TaskActionError(400, 'NO_CHANGES', `The task is already ${status}.`);
  }

  task.status = status;
  await task.save();
  return { task, before, after: withDrift(snapshotTaskFields(task)) };
}

// -----------------------------------------------------------------------------
// Progress
// -----------------------------------------------------------------------------

/**
 * Mirrors PATCH /admin/tasks/:taskId/progress. progressService.updateTaskProgress()
 * saves the document itself, so the "this would complete the task" guard has to run
 * on a pure calculation BEFORE it is called - otherwise the completing write would
 * already be persisted when the error is thrown. Crossing 100% auto-sets COMPLETED
 * and settles commission, which is why it stays out of reach here.
 */
async function applyTaskProgress({ taskId, patch = {}, preconditions = null }, deps = {}) {
  const TaskModel = deps.Task || Task;
  const progress = deps.progressService || progressService;

  const unknown = Object.keys(patch).filter(field => !['progressMode', 'progressTarget', 'progressAchieved', 'showProgressDetails', 'milestones'].includes(field));
  if (unknown.length) {
    throw new TaskActionError(400, 'PROGRESS_FIELD_NOT_EDITABLE', `These progress fields are not editable through this action: ${unknown.join(', ')}.`);
  }
  if (patch.milestones !== undefined) {
    const invalid = milestoneValidationError(patch.milestones);
    if (invalid) throw new TaskActionError(400, 'MILESTONE_INVALID', invalid);
  }

  const task = await loadEditableTask(taskId, { TaskModel });
  const before = withDrift(snapshotTaskFields(task));
  assertTaskPreviewCurrent(preconditions, before);

  if (patch.progressMode !== undefined) task.progressMode = patch.progressMode;
  // The decision is made on the EFFECTIVE mode, not on what this patch happens to
  // send. A task that is already MANUAL must accept a new achieved count without
  // the caller repeating the mode, exactly like PATCH /admin/tasks/:taskId/progress.
  const effectiveMode = String(task.progressMode || '').toUpperCase();
  if (effectiveMode === 'MANUAL') {
    if (patch.progressTarget !== undefined) task.progressTarget = Math.max(0, Number(patch.progressTarget) || 0);
    if (patch.progressAchieved !== undefined) task.progressAchieved = Math.max(0, Number(patch.progressAchieved) || 0);
  } else if (patch.progressTarget !== undefined || patch.progressAchieved !== undefined) {
    // The existing route only accepts manual values in MANUAL mode; in AUTO the
    // timeline owns the number and a supplied value is silently ignored. Say so
    // instead of quietly dropping it.
    throw new TaskActionError(400, 'PROGRESS_MODE_REQUIRED',
      'Progress target and progress achieved only apply when the task is measured manually. Switch the task to Manual progress first.');
  }
  if (patch.showProgressDetails !== undefined) task.showProgressDetails = Boolean(patch.showProgressDetails);
  if (patch.milestones !== undefined) task.milestones = normalizeMilestones(patch.milestones);

  // Same rounding updateTaskProgress applies, evaluated before any write.
  const projected = Math.round(progress.calculateProgress(task) * 10) / 10;
  if (projected >= 100 && task.status !== TASK_STATUS.COMPLETED) {
    throw new TaskActionError(409, 'PROGRESS_COMPLETES_TASK',
      `This change would put the task at ${projected}% and complete it, which settles commission. Nothing was changed. Complete it from the task page instead.`);
  }

  await progress.updateTaskProgress(task);
  return { task, before, after: withDrift(snapshotTaskFields(task)), projectedProgress: task.progress };
}

// -----------------------------------------------------------------------------
// Creation
// -----------------------------------------------------------------------------

/**
 * The client wallet a new task would be charged against. Read-only; the actual
 * deduction happens inside taskService's transaction.
 */
async function loadClientWallet(clientId, deps = {}) {
  const WalletModel = deps.Wallet || Wallet;
  const wallet = await WalletModel.findOne({ clientId }).exec();
  if (!wallet) throw new TaskActionError(404, 'WALLET_NOT_FOUND', 'Client wallet not found');
  return wallet;
}

/**
 * Read-only projection of the hybrid deduction so the preview can show which pool
 * pays and what balance remains. Shares taskService.computeCreditSplit with the
 * real write, so the card cannot promise a split the service would not perform.
 */
function projectTaskCharge(wallet, taskDetails, now = new Date()) {
  const split = taskService.computeCreditSplit(wallet, taskDetails, now);
  return {
    charge: split.charge,
    subscriptionPart: split.subDeduct,
    walletPart: split.walletDeduct,
    availableSubscriptionCredits: split.availableSubCredits,
    availableWalletCredits: split.availableWalletCredits,
    balanceBefore: split.totalAvailable,
    balanceAfter: split.totalAvailable - split.charge,
    affordable: split.totalAvailable >= split.charge,
    shortfall: Math.max(0, split.charge - split.totalAvailable),
  };
}

/**
 * Creates an operational task for a client through the same transactional
 * service the admin route uses: one transaction deducts the hybrid pools, creates
 * the task and its ledger row, and consumes the credit lots.
 */
async function createTaskForClient({ adminId, clientId, taskDetails }, deps = {}) {
  const assign = deps.assignTaskToClient || taskService.assignTaskToClient;
  try {
    return await assign(adminId, clientId, taskDetails);
  } catch (error) {
    throw mapTaskServiceError(error);
  }
}

/** Translates taskService's plain Errors into typed, status-carrying results. */
function mapTaskServiceError(error) {
  if (error instanceof TaskActionError) return error;
  const message = String(error && error.message ? error.message : 'The CRM rejected this task');
  if (/insufficient balance/i.test(message)) {
    return new TaskActionError(400, 'INSUFFICIENT_CREDITS', 'Insufficient credits for this task.');
  }
  if (/invalid task charge/i.test(message)) {
    return new TaskActionError(400, 'CREDITS_INVALID', message);
  }
  if (/client wallet not found/i.test(message)) {
    return new TaskActionError(404, 'WALLET_NOT_FOUND', 'Client wallet not found');
  }
  if (/client not found/i.test(message)) {
    return new TaskActionError(404, 'CLIENT_NOT_FOUND', 'Client not found');
  }
  return new TaskActionError(500, 'TASK_CREATE_FAILED', message);
}

module.exports = {
  TaskActionError,
  TASK_IMMUTABLE_FIELDS,
  TASK_FINANCIAL_FIELDS,
  TASK_COMPLETED_BLOCKED_FIELDS,
  TASK_EDITABLE_FIELDS,
  TASK_STATUS_ALLOWED_FOR_AI,
  applyTaskAssignment,
  applyTaskFields,
  applyTaskProgress,
  applyTaskStatus,
  assignmentDigest,
  assignmentValidationError,
  milestoneText,
  assertNoGuardedFields,
  assertTaskPreviewCurrent,
  createTaskForClient,
  dateKey,
  loadClientWallet,
  loadEditableTask,
  mapTaskServiceError,
  MILESTONE_MAX,
  milestoneValidationError,
  normalizeMilestones,
  projectTaskCharge,
  snapshotTaskFields,
  taskDriftDigest,
  toId,
  validateTaskCreation,
  withDrift,
};

