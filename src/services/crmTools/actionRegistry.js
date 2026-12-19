'use strict';

// =============================================================================
// Manager AI admin action registry.
//
// A registered action is a PROPOSAL definition, never a mutation. Each entry
// declares a strict zod schema, produces a server-computed preview, and stores
// a pending action. The execute() half runs only from the authenticated confirm
// path and always delegates to the extracted CRM business operation, so no
// financial or account rule is ever re-implemented for the AI.
//
//   * the model never supplies secrets (passwords) and never sees a stored token,
//   * every argument is re-validated at execution time,
//   * the CRM operation's own return value is the only thing recorded as success.
// =============================================================================

const { z } = require('zod');
const { crmError } = require('./policy');
const {
  applyWalletAdjustment,
  resolvePool,
  resolveWalletAdjustment,
} = require('../crmActions/walletActions');
const {
  createClientAccount,
  snapshotClientFields,
  updateClientAccount,
} = require('../crmActions/clientActions');
const {
  applyTaskAssignment,
  applyTaskFields,
  applyTaskProgress,
  applyTaskStatus,
  assignmentValidationError,
  createTaskForClient,
  loadClientWallet,
  loadEditableTask,
  normalizeMilestones,
  milestoneText,
  milestoneValidationError,
  projectTaskCharge,
  snapshotTaskFields,
  withDrift,
  TASK_EDITABLE_FIELDS,
  TASK_STATUS_ALLOWED_FOR_AI,
  validateTaskCreation,
} = require('../crmActions/taskActions');
const {
  applyPlanOperationalFields,
  assertPlanActivatable,
  countPlanUsage,
  createPlanRecord,
  loadEditablePlan,
  snapshotPlanFields,
  stagePlanContent,
  validatePlanCreation,
} = require('../crmActions/planActions');

const objectId = z.string().regex(/^[a-f\d]{24}$/i, 'Use a CRM record ID returned by a read tool').transform(s => s.toLowerCase());
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a YYYY-MM-DD date');

// Additive ceilings for the AI path only. The HTTP admin routes keep behaving
// exactly as before; an AI-proposed change simply cannot exceed these.
const MAX_CREDITS_PER_ADJUSTMENT = 10000;
const MAX_TEXT_FIELD = 120;
const MAX_TASK_TITLE = 240;
const MAX_TASK_DESCRIPTION = 4000;
const MAX_TASK_NOTES = 2000;
const MAX_TASK_CREDITS = 100000;
const MAX_ASSIGNED_USERS = 20;
const MAX_PLAN_ITEMS = 30;
const MAX_PLAN_TEXT = 2000;
const MAX_MILESTONES = 12;
const TASK_PRIORITIES = ['Low', 'Medium', 'High'];
const PLAN_VISIBILITIES = ['PUBLIC', 'SELECTED', 'HIDDEN'];

const optionalText = (maxLength, description) => ({
  type: ['string', 'null'],
  minLength: 1,
  maxLength,
  description,
});

const ACCOUNT_STATUSES = ['ACTIVE', 'SUSPENDED', 'DISABLED'];

function clean(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function displayValue(value) {
  if (value === null || value === undefined || value === '') return '(empty)';
  if (Array.isArray(value)) {
    if (!value.length) return '(empty list)';
    return value.map(item => (item && typeof item === 'object' ? JSON.stringify(item) : String(item)))
      .join(' | ')
      .slice(0, 200);
  }
  if (typeof value === 'object') return JSON.stringify(value).slice(0, 200);
  return String(value);
}

// Bounded, mock-friendly single-document read.
async function readOne(query, projection, timeout) {
  let shaped = query;
  if (projection && typeof shaped?.select === 'function') shaped = shaped.select(projection);
  if (typeof shaped?.maxTimeMS === 'function') shaped = shaped.maxTimeMS(timeout);
  if (typeof shaped?.exec === 'function') return shaped.exec();
  return shaped;
}

// The extracted CRM operations report precise business failures ("Insufficient
// credits for this adjustment"). Pass those through verbatim so the Admin sees
// the real reason in the preview instead of a generic 503.
const CRM_BUSINESS_CODES = {
  CREDITS_REQUIRED: 'INVALID_ARGUMENTS',
  CREDITS_INVALID: 'INVALID_ARGUMENTS',
  DESCRIPTION_REQUIRED: 'INVALID_ARGUMENTS',
  INSUFFICIENT_CREDITS: 'INSUFFICIENT_CREDITS',
  // D3 — the preview the Admin approved no longer matches the live record.
  PREVIEW_STALE: 'PREVIEW_STALE',
  CLIENT_NOT_FOUND: 'NOT_FOUND',
  WALLET_NOT_FOUND: 'NOT_FOUND',
  USER_NOT_FOUND: 'NOT_FOUND',
  IDENTIFIER_REQUIRED: 'INVALID_ARGUMENTS',
  IDENTIFIER_TAKEN: 'CONFLICT',
  PASSWORD_TOO_SHORT: 'INVALID_ARGUMENTS',
  ROLE_INVALID: 'INVALID_ARGUMENTS',
  // Task and plan business rejections. The message is kept verbatim so the Admin
  // reads the CRM's own reason rather than a generic failure.
  TASK_NOT_FOUND: 'NOT_FOUND',
  PLAN_NOT_FOUND: 'NOT_FOUND',
  TASK_COMPLETED_LOCKED: 'CONFLICT',
  PROGRESS_COMPLETES_TASK: 'CONFLICT',
  PLAN_CHANGED: 'CONFLICT',
  TASK_CREATE_FAILED: 'ACTION_REJECTED',
  ASSIGNMENT_USER_NOT_FOUND: 'INVALID_ARGUMENTS',
  ASSIGNMENT_PERCENTAGE_INVALID: 'INVALID_ARGUMENTS',
  ASSIGNMENT_DUPLICATE: 'INVALID_ARGUMENTS',
  ASSIGNMENT_REQUIRED: 'INVALID_ARGUMENTS',
  CATEGORY_NOT_FOUND: 'INVALID_ARGUMENTS',
  PLAN_VALIDATION_FAILED: 'INVALID_ARGUMENTS',
  IS_A_PLAN: 'INVALID_ARGUMENTS',
  NOT_A_PLAN: 'INVALID_ARGUMENTS',
};

function toCrmError(error) {
  if (error?.isCrmToolError) return error;
  const status = Number(error?.status) || 0;
  const mapped = CRM_BUSINESS_CODES[error?.code];
  if (mapped) return crmError(mapped, String(error.message || 'Action rejected').slice(0, 300), status || 400);
  if (status >= 400 && status < 500) {
    return crmError('ACTION_REJECTED', String(error?.message || 'Action rejected').slice(0, 300), status);
  }
  return null;
}

function createFieldChanges(before, after, fields) {
  const changes = [];
  for (const { key, label } of fields) {
    if (!(key in after)) continue;
    if (String(before[key] ?? '') !== String(after[key] ?? '')) {
      changes.push({ field: label, from: displayValue(before[key]), to: displayValue(after[key]) });
    }
  }
  return changes;
}

// The editable field set Manager AI may propose. `identifier` is deliberately
// absent: changing a login email has no collision guard in the existing admin
// edit flow, so it stays a human-only operation.
const UPDATE_CLIENT_FIELDS = [
  { key: 'name', label: 'Name', zod: z.string().trim().min(1).max(MAX_TEXT_FIELD) },
  { key: 'phone', label: 'Phone', zod: z.string().trim().min(3).max(40) },
  { key: 'company', label: 'Company', zod: z.string().trim().min(1).max(MAX_TEXT_FIELD) },
  { key: 'designation', label: 'Designation', zod: z.string().trim().min(1).max(MAX_TEXT_FIELD) },
  { key: 'status', label: 'Account status', zod: z.enum(ACCOUNT_STATUSES) },
];

function buildUpdateClientShape() {
  const shape = { clientId: objectId };
  for (const field of UPDATE_CLIENT_FIELDS) {
    shape[field.key] = field.zod.optional();
  }
  return shape;
}

function buildUpdatePreferencesShape() {
  return {
    emailNotifications: z.boolean().optional(),
    inAppNotifications: z.boolean().optional(),
    marketingEmails: z.boolean().optional(),
  };
}

function createRegistryEmptyGuard(name, args) {
  if (name === 'propose_update_client') {
    const touched = UPDATE_CLIENT_FIELDS.filter(field => args[field.key] !== undefined);
    const preferences = args.preferences || {};
    const touchedPreferences = Object.keys(preferences).filter(key => preferences[key] !== undefined);
    if (touched.length === 0 && touchedPreferences.length === 0) {
      throw crmError('INVALID_ARGUMENTS', 'Specify at least one field to change', 400);
    }
  }
  if (name === 'propose_update_task_details') {
    if (!TASK_EDITABLE_FIELDS.some(field => args[field] !== undefined)) {
      throw crmError('INVALID_ARGUMENTS', 'Specify at least one task field to change', 400);
    }
  }
  if (name === 'propose_assign_task' && args.assignedUsers === undefined && args.assignedTo === undefined) {
    throw crmError('INVALID_ARGUMENTS', 'Specify the team assignment, the owner, or both', 400);
  }
  if (name === 'propose_update_task_progress' && ['progressMode', 'progressTarget', 'progressAchieved', 'showProgressDetails', 'milestones']
    .every(field => args[field] === undefined)) {
    throw crmError('INVALID_ARGUMENTS', 'Specify at least one progress field to change', 400);
  }
  if (name === 'propose_update_plan' && ['isActivePlan', 'categoryId', 'allowAssignedMilestoneEdit']
    .every(field => args[field] === undefined)) {
    throw crmError('INVALID_ARGUMENTS', 'Specify at least one plan setting to change', 400);
  }
  if (name === 'propose_edit_plan_details' && Object.keys(withoutNulls(args.content)).length === 0) {
    throw crmError('INVALID_ARGUMENTS', 'Specify at least one plan detail to draft', 400);
  }
}

// Drift token shared by every task/plan preview and re-checked by the extracted
// operation at confirmation time, extending the D3 wallet guarantee to records
// that have no balance to compare.
function taskPreconditions(snapshot) {
  return {
    taskId: snapshot.taskId,
    expectedDigest: snapshot.drift,
    expectedFields: {
      status: snapshot.status,
      progress: snapshot.progress,
      progressMode: snapshot.progressMode,
      progressTarget: snapshot.progressTarget,
      progressAchieved: snapshot.progressAchieved,
      assignedTo: snapshot.assignedTo,
      assignment: snapshot.assignment,
      milestones: snapshot.milestones,
    },
  };
}

function planPreconditions(snapshot) {
  return { taskId: snapshot.planId, expectedDigest: snapshot.drift };
}

function formatAssignment(members) {
  const list = Array.isArray(members) ? members : [];
  if (!list.length) return '(nobody)';
  return list.map(member => `${member.name || member.userId} ${Number(member.percentage) || 0}%`).join(', ');
}

function formatCredits(value) {
  const amount = Number(value);
  return Number.isFinite(amount) ? `${amount} credits` : '(none)';
}

// Strict tool schemas force the model to send every nested key, using null for
// "not changing this". Top-level nulls are already stripped before validation, so
// this only has to clean nested envelopes such as a plan content object.
function withoutNulls(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== null && value !== undefined));
}

/**
 * OpenAI strict mode forces the model to send every declared key, so "do not
 * change this" arrives as an explicit null. Drop those before the arguments are
 * validated, stored, hashed and re-validated on confirm, so a null can never be
 * mistaken for an intended value and two identical proposals that differ only in
 * filler nulls share one dedupe key. Keys listed in clearOnNull are the ones where
 * an explicit null is a deliberate clear (unset a date, unassign the owner).
 */
function dropUnchangedArguments(args, clearOnNull = []) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    if (value === null && !clearOnNull.includes(key)) continue;
    out[key] = value;
  }
  return out;
}

// The descriptive fields Manager AI may propose changing on an operational task.
// Status, progress, assignment and every financial field have their own guarded
// action or are refused outright, so a generic edit can never reach them.
const UPDATE_TASK_DETAIL_FIELDS = [
  { key: 'title', label: 'Title', zod: z.string().trim().min(3).max(MAX_TASK_TITLE) },
  { key: 'description', label: 'Description', zod: z.string().trim().max(MAX_TASK_DESCRIPTION) },
  { key: 'publicNotes', label: 'Public notes', zod: z.string().trim().max(MAX_TASK_NOTES) },
  { key: 'internalNotes', label: 'Internal notes', zod: z.string().trim().max(MAX_TASK_NOTES) },
  { key: 'specialInstructions', label: 'Special instructions', zod: z.string().trim().max(MAX_TASK_NOTES) },
  { key: 'priority', label: 'Priority', zod: z.enum(TASK_PRIORITIES) },
  { key: 'startDate', label: 'Start date', zod: isoDate.nullable() },
  { key: 'endDate', label: 'End date', zod: isoDate.nullable() },
];

// Order-independent text of an assignment list, used only to decide whether the
// team actually changed.
function assignmentText(members) {
  return (Array.isArray(members) ? members : [])
    .map(member => `${String(member.userId || '')}:${Number(member.percentage) || 0}`)
    .sort()
    .join(',');
}

/**
 * Loads a task for preview through the same editable-task rules the write path
 * uses, so a card is never offered for a record the confirmation would reject.
 */
async function loadEditablePreviewTask(TaskModel, taskId) {
  return loadEditableTask(taskId, { TaskModel });
}

/**
 * Recalculates what the stored progress would become, without saving anything.
 * Uses the same pure calculator and the same rounding as the write path, so the
 * percentage shown on the card is the one the CRM will actually store.
 */
function projectProgress(task, args, injectedService) {
  const service = injectedService || require('../progressService');
  const mode = args.progressMode !== undefined ? args.progressMode : task.progressMode;
  const manual = mode === 'MANUAL';
  const view = {
    progressMode: mode,
    startDate: task.startDate,
    endDate: task.endDate,
    autoCompletionCap: task.autoCompletionCap,
    progressTarget: manual && args.progressTarget !== undefined
      ? Math.max(0, Number(args.progressTarget) || 0)
      : task.progressTarget,
    progressAchieved: manual && args.progressAchieved !== undefined
      ? Math.max(0, Number(args.progressAchieved) || 0)
      : task.progressAchieved,
  };
  const value = Math.round(Number(service.calculateProgress(view)) * 10) / 10;
  return { value, completes: value >= 100 && task.status !== 'COMPLETED' };
}

function createActionRegistry(deps = {}) {
  const UserModel = deps.User || require('../../models/User');
  const TaskModel = deps.Task || require('../../models/Task').Task;
  const CategoryModel = deps.Category || require('../../models/Category').Category;
  const PlanInquiryModel = deps.PlanInquiry || require('../../models/PlanInquiry').PlanInquiry;

  // One dependency bag forwarded to every extracted CRM operation so a test can
  // substitute the models without touching the production require graph.
  const crmDeps = {
    User: UserModel,
    Task: TaskModel,
    Category: CategoryModel,
    PlanInquiry: PlanInquiryModel,
    ...(deps.wallet ? { Wallet: deps.wallet } : {}),
    ...(deps.walletTransaction ? { WalletTransaction: deps.walletTransaction } : {}),
    ...(deps.createNotification ? { createNotification: deps.createNotification } : {}),
    ...(deps.progressService ? { progressService: deps.progressService } : {}),
    ...(deps.assignTaskToClient ? { assignTaskToClient: deps.assignTaskToClient } : {}),
    ...(deps.stageContent ? { stageContent: deps.stageContent } : {}),
  };

  async function loadActiveClient(clientId) {
    const client = await readOne(
      UserModel.findOne({ _id: clientId, role: 'CLIENT', isDeleted: { $ne: true } }),
      '_id identifier profile.name status',
      deps.queryTimeout || 3000
    );
    if (!client) throw crmError('NOT_FOUND', 'Client not found or not an active account', 404);
    return client;
  }

  // Resolve the display names behind an assignment so the confirmation card reads
  // as people, not as 24-character object ids.
  async function nameUsers(userIds) {
    const unique = [...new Set(userIds.filter(Boolean))];
    if (!unique.length) return new Map();
    const rows = await readOne(
      UserModel.find({ _id: { $in: unique } }).select('_id identifier profile.name'),
      null,
      deps.queryTimeout || 3000
    );
    return new Map((rows || []).map(row => [String(row._id), String(row.profile?.name || row.identifier || row._id)]));
  }

  /**
   * Preview-side version of the checks inside applyTaskAssignment, so a card is
   * never offered for an assignment the confirmation would reject. Duplicate ids
   * and departed accounts are refused here with the same INVALID_ARGUMENTS class
   * the write path maps them to. Only the PROPOSED members are checked: the
   * current team may legitimately contain someone who has since been deleted, and
   * the Admin still needs to see that name in the "from" column.
   */
  async function assertAssignableUsers(userIds) {
    const ids = [...new Set((userIds || []).filter(Boolean).map(String))];
    if (!ids.length) return;
    const liveRows = await readOne(
      UserModel.find({ _id: { $in: ids }, isDeleted: { $ne: true } }).select('_id'),
      null,
      deps.queryTimeout || 3000
    );
    const live = new Set((liveRows || []).map(row => String(row._id)));
    const missing = ids.filter(id => !live.has(id));
    if (missing.length) {
      throw crmError('INVALID_ARGUMENTS', `These assignees are not live CRM user accounts: ${missing.join(', ')}.`, 400);
    }
  }

  const definitions = [
    {
      name: 'propose_create_client',
      riskLevel: 'HIGH',
      // The initial password is never an AI argument. The Admin types it into
      // the confirmation dialog, it goes straight to the backend, and it is
      // never persisted on the action record.
      requiredSecrets: ['password'],
      description: 'Propose creating a new CLIENT account and its wallet. Nothing is created until the Main Admin confirms the preview in the UI. The initial password cannot be supplied here.',
      schema: z.object({
        identifier: z.string().trim().min(5).max(120).describe('Login email for the new client account'),
        name: z.string().trim().min(1).max(MAX_TEXT_FIELD).optional(),
        phone: z.string().trim().min(3).max(40).optional(),
        company: z.string().trim().min(1).max(MAX_TEXT_FIELD).optional(),
        status: z.enum(ACCOUNT_STATUSES).optional().describe('Defaults to ACTIVE'),
      }).strict(),
      async preview({ args }) {
        const identifier = args.identifier.trim().toLowerCase();
        const taken = await readOne(
          UserModel.findOne({ identifier, isDeleted: { $ne: true } }),
          '_id',
          deps.queryTimeout || 3000
        );
        if (taken) {
          throw crmError('CONFLICT', `An active account already uses ${identifier}`, 409);
        }
        const changes = [
          { field: 'account', from: '(does not exist)', to: identifier },
          { field: 'role', from: '(none)', to: 'CLIENT' },
          { field: 'status', from: '(none)', to: args.status || 'ACTIVE' },
          { field: 'name', from: '(empty)', to: displayValue(clean(args.name)) },
          { field: 'phone', from: '(empty)', to: displayValue(clean(args.phone)) },
          { field: 'company', from: '(empty)', to: displayValue(clean(args.company)) },
          { field: 'wallet', from: '(none)', to: 'created with 0 credits' },
        ];
        return {
          summary: `Create CLIENT account ${identifier}`,
          changes,
          impact: { identifier, role: 'CLIENT', status: args.status || 'ACTIVE', creditsGranted: 0 },
          resourceIds: [],
        };
      },
      async execute({ args, secrets = {} }) {
        const password = typeof secrets.password === 'string' ? secrets.password : '';
        if (password.length < 6) {
          throw crmError('PASSWORD_REQUIRED', 'A password of at least 6 characters must be entered on the confirmation step', 400);
        }
        const { user } = await createClientAccount({
          identifier: args.identifier,
          password,
          role: 'CLIENT',
          status: args.status,
          name: args.name,
          phone: args.phone,
          company: args.company,
        }, crmDeps);

        return {
          resultSource: 'crm.createClientAccount',
          result: {
            clientId: String(user._id),
            identifier: user.identifier,
            role: user.role,
            status: user.status,
            name: user.profile?.name || '',
            walletCreated: true,
          },
        };
      },
    },
    {
      name: 'propose_update_client',
      riskLevel: 'LOW',
      requiredSecrets: [],
      description: 'Propose editing one existing client account (name, phone, company, designation, account status, notification preferences). The preview shows the current value and the proposed value for each field, and nothing is written until the Main Admin confirms it in the pending-action card. Login email cannot be changed here.',
      schema: z.object({
        ...buildUpdateClientShape(),
        preferences: z.object(buildUpdatePreferencesShape()).strict().optional(),
      }).strict(),
      async preview({ args }) {
        createRegistryEmptyGuard('propose_update_client', args);
        const client = await loadActiveClient(args.clientId);
        const before = snapshotClientFields(client);

        const proposed = { ...before };
        for (const field of UPDATE_CLIENT_FIELDS) {
          const requested = clean(args[field.key]);
          if (args[field.key] !== undefined && requested) proposed[field.key] = requested;
        }
        if (args.status !== undefined) proposed.status = args.status;

        const preferences = args.preferences || {};
        const preferenceChanges = [];
        for (const key of Object.keys(preferences)) {
          if (preferences[key] === undefined) continue;
          if (String(before[key]) !== String(preferences[key])) {
            preferenceChanges.push({
              field: `Preference: ${key}`,
              from: displayValue(before[key]),
              to: String(preferences[key]),
            });
          }
        }

        const changes = [
          ...createFieldChanges(before, proposed, UPDATE_CLIENT_FIELDS),
          ...preferenceChanges,
        ];
        if (changes.length === 0) {
          throw crmError('NO_CHANGES', 'The proposed values already match the stored record', 400);
        }

        return {
          summary: `Update client ${client.profile?.name || client.identifier}`,
          changes,
          impact: { clientId: String(client._id), clientName: clean(client.profile?.name) || clean(client.identifier), fields: changes.length },
          resourceIds: [String(client._id)],
          resolveClient: client,
        };
      },
      async execute({ args }) {
        const patch = {};
        for (const field of UPDATE_CLIENT_FIELDS) {
          if (args[field.key] !== undefined) patch[field.key] = String(args[field.key]).trim();
        }
        if (args.preferences) {
          patch.preferences = {};
          for (const key of Object.keys(args.preferences)) {
            if (args.preferences[key] !== undefined) patch.preferences[key] = args.preferences[key];
          }
        }

        const { user, before, after } = await updateClientAccount({ userId: args.clientId, patch }, crmDeps);

        return {
          resultSource: 'crm.updateClientAccount',
          result: {
            clientId: String(user._id),
            identifier: user.identifier,
            status: user.status,
            name: user.profile?.name || '',
            applied: createFieldChanges(before, after, UPDATE_CLIENT_FIELDS),
          },
        };
      },
    },
    {
      name: 'propose_wallet_adjustment',
      riskLevel: 'HIGH',
      requiredSecrets: [],
      description: 'Propose adding or removing credits on one client wallet through the existing admin adjustment flow. Shows the pool, the current balance and the resulting balance, and nothing is credited or debited until the Main Admin confirms it in the pending-action card. Credits are never converted to or from INR.',
      schema: z.object({
        clientId: objectId,
        // Zero is rejected by the schema, not only by the downstream CRM rule,
        // so a tampered or hallucinated no-op can never reach the confirm step.
        credits: z.number().int().min(-MAX_CREDITS_PER_ADJUSTMENT).max(MAX_CREDITS_PER_ADJUSTMENT)
          .refine(value => value !== 0, 'Credits must be a non-zero whole number')
          .describe('Signed whole credits; use a negative number to remove credits'),
        description: z.string().trim().min(5).max(300).describe('Reason shown on the wallet transaction'),
        targetPool: z.enum(['wallet', 'subscription']).optional().describe('Defaults to the non-expiring wallet pool'),
        isHidden: z.boolean().optional().describe('Hide the transaction from the client view; defaults to false'),
      }).strict(),
      async preview({ args }) {
        const resolved = await resolveWalletAdjustment(
          { clientId: args.clientId, credits: args.credits, targetPool: args.targetPool },
          crmDeps
        );
        const { client, wallet, pool, creditAmount, currentValue, resultingValue } = resolved;
        const poolLabel = pool === 'subscriptionCredits' ? 'Subscription credits (expiring)' : 'Wallet credits';

        return {
          summary: `${creditAmount > 0 ? 'Add' : 'Remove'} ${Math.abs(creditAmount)} ${poolLabel} for ${client.profile?.name || client.identifier}`,
          changes: [
            { field: `${poolLabel} balance`, from: String(currentValue), to: String(resultingValue) },
            { field: 'Adjustment reason', from: '(none)', to: args.description.trim() },
            ...(args.isHidden ? [{ field: 'Visible to client', from: 'yes', to: 'no (hidden)' }] : []),
          ],
          impact: {
            clientId: String(client._id),
            clientName: clean(client.profile?.name) || clean(client.identifier),
            pool,
            delta: creditAmount,
            before: currentValue,
            after: resultingValue,
          },
          resourceIds: [String(client._id)],
          // D3 — the balance this card was drawn from. Stored with the proposal and
          // re-checked on confirm, so a drifted wallet blocks the confirmation
          // instead of silently applying a different financial result.
          preconditions: { walletId: String(wallet._id), pool, expectedBalance: currentValue },
        };
      },
      async execute({ args, preconditions }) {
        const applied = await applyWalletAdjustment({
          clientId: args.clientId,
          credits: args.credits,
          description: args.description,
          isHidden: args.isHidden,
          targetPool: args.targetPool,
          preconditions,
        }, crmDeps);

        return {
          resultSource: 'crm.applyWalletAdjustment',
          result: {
            clientId: String(applied.client._id),
            clientIdentifier: applied.client.identifier,
            pool: applied.pool,
            walletCredits: applied.wallet?.walletCredits ?? null,
            subscriptionCredits: applied.wallet?.subscriptionCredits ?? null,
            adjustment: {
              id: String(applied.transaction?._id || ''),
              credits: applied.transaction?.credits ?? applied.creditAmount,
              description: applied.transaction?.description || '',
              isHidden: applied.transaction?.isHidden === true,
              createdAt: applied.transaction?.createdAt || null,
            },
          },
        };
      },
    },
    {
      name: 'propose_create_task',
      riskLevel: 'HIGH',
      requiredSecrets: [],
      description: 'Propose creating one operational task for an existing client through the normal assignment flow, which charges the client wallet. Shows the exact credit split that will be deducted and the remaining balance. Nothing is created or charged until the Main Admin confirms the preview. A task can only be created for a client with enough credits.',
      schema: z.object({
        clientId: objectId,
        title: z.string().trim().min(3).max(MAX_TASK_TITLE),
        creditCost: z.number().int().min(0).max(MAX_TASK_CREDITS).describe('Credits charged to the client for this task'),
        description: z.string().trim().max(MAX_TASK_DESCRIPTION).nullable().optional(),
        publicNotes: z.string().trim().max(MAX_TASK_NOTES).nullable().optional(),
        internalNotes: z.string().trim().max(MAX_TASK_NOTES).nullable().optional(),
        specialInstructions: z.string().trim().max(MAX_TASK_NOTES).nullable().optional(),
        priority: z.enum(TASK_PRIORITIES).nullable().optional().describe('Defaults to Medium'),
        startDate: isoDate.describe('Required: the Admin assignment form requires a start date for every execution task'),
        endDate: isoDate.nullable().optional(),
        progressMode: z.enum(['AUTO', 'MANUAL']).nullable().optional().describe('Defaults to AUTO (calendar based)'),
        progressTarget: z.number().int().min(1).max(MAX_TASK_CREDITS).nullable().optional(),
        progressAchieved: z.number().min(0).max(MAX_TASK_CREDITS).nullable().optional(),
        assignedTo: objectId.nullable().optional().describe('Single accountable user; must be a live CRM user'),
        assignedUsers: z.array(z.object({ userId: objectId, percentage: z.number().min(0).max(100) }).strict())
          .max(MAX_ASSIGNED_USERS).nullable().optional(),
      }).strict(),
      async preview({ args }) {
        const client = await loadActiveClient(args.clientId);
        const wallet = await loadClientWallet(args.clientId, crmDeps);
        const taskDetails = {
          title: args.title.trim(),
          description: clean(args.description),
          creditCost: args.creditCost,
          publicNotes: clean(args.publicNotes),
          internalNotes: clean(args.internalNotes),
          priority: args.priority || 'Medium',
          startDate: args.startDate || null,
          endDate: args.endDate || null,
          progressMode: args.progressMode || 'AUTO',
          progressTarget: args.progressTarget ?? 100,
          progressAchieved: args.progressAchieved ?? 0,
          assignedTo: args.assignedTo || null,
          assignedUsers: args.assignedUsers || [],
        };
        // Run the Admin assignment form's own required-field guard before showing a
        // card, so the AI cannot offer a creation the CRM would reject later.
        const invalid = validateTaskCreation({ ...taskDetails, clientId: args.clientId });
        if (invalid) throw crmError('INVALID_ARGUMENTS', invalid, 400);
        const charge = projectTaskCharge(wallet, taskDetails);
        if (!Number.isFinite(charge.charge) || charge.charge < 0) {
          throw crmError('INVALID_ARGUMENTS', 'The task charge is not a valid credit amount', 400);
        }
        if (!charge.affordable) {
          throw crmError('INSUFFICIENT_CREDITS',
            `This client has ${formatCredits(charge.balanceBefore)} available but the task costs ${formatCredits(charge.charge)}. Top up the wallet first.`, 400);
        }
        const names = await nameUsers([
          taskDetails.assignedTo,
          ...(taskDetails.assignedUsers || []).map(member => member.userId),
        ].filter(Boolean).map(String));
        // The schema already promises "must be a live CRM user"; enforce it here so a
        // task is never created with a dangling assignee who would silently lose
        // their commission share at completion time.
        await assertAssignableUsers([
          taskDetails.assignedTo,
          ...(taskDetails.assignedUsers || []).map(member => member.userId),
        ]);

        const memberList = (taskDetails.assignedUsers || []).map(member => ({
          userId: member.userId,
          percentage: member.percentage,
          name: names.get(member.userId) || '',
        }));

        return {
          summary: `Create task "${taskDetails.title}" for ${client.profile?.name || client.identifier} for ${formatCredits(charge.charge)}`,
          changes: [
            { field: 'Task', from: '(does not exist)', to: taskDetails.title },
            { field: 'Client', from: '(none)', to: clean(client.profile?.name) || clean(client.identifier) },
            { field: 'Charge', from: '(none)', to: formatCredits(charge.charge) },
            { field: 'Subscription credits', from: String(charge.availableSubscriptionCredits), to: String(charge.availableSubscriptionCredits - charge.subscriptionPart) },
            { field: 'Wallet credits', from: String(charge.availableWalletCredits), to: String(charge.availableWalletCredits - charge.walletPart) },
            { field: 'Total available after', from: formatCredits(charge.balanceBefore), to: formatCredits(charge.balanceAfter) },
            { field: 'Priority', from: '(none)', to: taskDetails.priority },
            { field: 'Progress mode', from: '(none)', to: taskDetails.progressMode },
            { field: 'Assigned team', from: '(nobody)', to: formatAssignment(memberList) },
            { field: 'Owner', from: '(nobody)', to: names.get(String(taskDetails.assignedTo)) || '(unset)' },
          ],
          impact: {
            clientId: String(client._id),
            clientName: clean(client.profile?.name) || clean(client.identifier),
            charge: charge.charge,
            fromSubscriptionCredits: charge.subscriptionPart,
            fromWalletCredits: charge.walletPart,
            balanceBefore: charge.balanceBefore,
            balanceAfter: charge.balanceAfter,
          },
          resourceIds: [String(client._id)],
          // No drift token: no task exists yet. The create path is already atomic
          // and balance-guarded inside taskService, and execute() re-reads the
          // client and wallet at confirmation time.
          preconditions: null,
        };
      },
      async execute({ args, actor }) {
        // Recheck the account is still live before spending its credits.
        await loadActiveClient(args.clientId);
        const created = await createTaskForClient({
          adminId: actor.id,
          clientId: args.clientId,
          taskDetails: {
            title: args.title.trim(),
            description: clean(args.description),
            creditCost: args.creditCost,
            publicNotes: clean(args.publicNotes),
            internalNotes: clean(args.internalNotes),
            specialInstructions: clean(args.specialInstructions),
            priority: args.priority || 'Medium',
            startDate: args.startDate || null,
            endDate: args.endDate || null,
            progressMode: args.progressMode || 'AUTO',
            progressTarget: args.progressTarget ?? 100,
            progressAchieved: args.progressAchieved ?? 0,
            assignedTo: args.assignedTo || null,
            assignedUsers: args.assignedUsers || [],
          },
        }, crmDeps);
        const task = created?.task || created;

        return {
          resultSource: 'crm.assignTaskToClient',
          result: {
            taskId: String(task?._id || ''),
            title: task?.title || args.title.trim(),
            clientId: String(args.clientId),
            status: task?.status || '',
            progress: task?.progress ?? null,
            creditsUsed: task?.creditsUsed ?? args.creditCost,
            subscriptionCreditsUsed: task?.subscriptionCreditsUsed ?? null,
            walletCreditsUsed: task?.walletCreditsUsed ?? null,
          },
        };
      },
    },
    {
      name: 'propose_update_task_details',
      riskLevel: 'LOW',
      requiredSecrets: [],
      description: 'Propose editing descriptive fields on one existing operational task (title, description, public notes, internal notes, special instructions, priority, start date, end date). The preview pairs each current value with the proposed one. Status, progress, assignment, credits and financial fields are rejected here. A completed task cannot be edited at all. Nothing changes until the Main Admin confirms the preview in the card.',
      schema: z.object({
        taskId: objectId,
        title: z.string().trim().min(3).max(MAX_TASK_TITLE).nullable().optional(),
        description: z.string().trim().max(MAX_TASK_DESCRIPTION).nullable().optional(),
        publicNotes: z.string().trim().max(MAX_TASK_NOTES).nullable().optional(),
        internalNotes: z.string().trim().max(MAX_TASK_NOTES).nullable().optional(),
        specialInstructions: z.string().trim().max(MAX_TASK_NOTES).nullable().optional(),
        priority: z.enum(TASK_PRIORITIES).nullable().optional(),
        startDate: isoDate.nullable().optional(),
        endDate: isoDate.nullable().optional(),
      }).strict(),
      clearOnNull: ['startDate', 'endDate'],
      async preview({ args }) {
        createRegistryEmptyGuard('propose_update_task_details', args);
        const task = await loadEditablePreviewTask(TaskModel, args.taskId);
        const before = withDrift(snapshotTaskFields(task));
        const proposed = { ...before };
        for (const { key, zod } of UPDATE_TASK_DETAIL_FIELDS) {
          if (args[key] === undefined) continue;
          const validated = zod.parse(args[key]);
          proposed[key] = key === 'startDate' || key === 'endDate'
            ? (validated === null ? '' : validated)
            : (typeof validated === 'string' ? validated.trim() : validated);
        }
        const changes = createFieldChanges(before, proposed, UPDATE_TASK_DETAIL_FIELDS);
        if (!changes.length) throw crmError('NO_CHANGES', 'The proposed values already match the stored task', 400);

        return {
          summary: `Update task details: ${before.title || String(args.taskId)}`,
          changes,
          impact: { taskId: String(args.taskId), title: before.title, status: before.status, fields: changes.length },
          resourceIds: [String(args.taskId)],
          preconditions: taskPreconditions(before),
        };
      },
      async execute({ args, preconditions }) {
        const patch = {};
        for (const { key } of UPDATE_TASK_DETAIL_FIELDS) {
          if (args[key] !== undefined) patch[key] = args[key];
        }
        const { task, before, after } = await applyTaskFields({ taskId: args.taskId, patch, preconditions }, crmDeps);

        return {
          resultSource: 'crm.applyTaskFields',
          result: {
            taskId: String(task._id),
            title: task.title,
            status: task.status,
            applied: createFieldChanges(before, after, UPDATE_TASK_DETAIL_FIELDS),
          },
        };
      },
    },
    {
      name: 'propose_assign_task',
      riskLevel: 'LOW',
      requiredSecrets: [],
      description: 'Propose assigning or reassigning the team and the accountable owner on one existing operational task. Percentages are commission shares and must total at most 100. Every user must be a live CRM account. Changing which client owns a task is not supported; nothing is written until the Main Admin confirms.',
      schema: z.object({
        taskId: objectId,
        assignedUsers: z.array(z.object({ userId: objectId, percentage: z.number().min(0).max(100) }).strict())
          .min(1).max(MAX_ASSIGNED_USERS).nullable().optional(),
        assignedTo: objectId.nullable().optional().describe('Single accountable owner, or null to clear it'),
      }).strict(),
      clearOnNull: ['assignedTo'],
      async preview({ args }) {
        createRegistryEmptyGuard('propose_assign_task', args);
        const task = await loadEditablePreviewTask(TaskModel, args.taskId);
        const before = withDrift(snapshotTaskFields(task));
        const currentMembers = (task.assignedUsers || []).map(member => ({
          userId: String(member.userId || ''),
          percentage: Number(member.percentage) || 0,
        }));
        const proposedIds = [
          ...(args.assignedUsers || []).map(member => member.userId),
          ...(args.assignedTo ? [args.assignedTo] : []),
        ].filter(Boolean).map(String);
        if (args.assignedUsers !== undefined) {
          // A duplicate member or a share total above 100% is the write path's own
          // rejection; showing a card for one would only end in a failed confirm.
          // assignedTo may legally also be on the team, so it is excluded here.
          const teamIds = (args.assignedUsers || []).map(member => String(member.userId));
          if (new Set(teamIds).size !== teamIds.length) {
            throw crmError('INVALID_ARGUMENTS', 'VALIDATION FAILED: Duplicate userId in assignedUsers.', 400);
          }
          const shareError = assignmentValidationError(args.assignedUsers);
          if (shareError) throw crmError('INVALID_ARGUMENTS', shareError, 400);
        }
        await assertAssignableUsers(proposedIds);
        const names = await nameUsers([
          ...proposedIds,
          ...currentMembers.map(member => member.userId),
          before.assignedTo,
        ].filter(Boolean).map(String));
        const beforeText = formatAssignment(currentMembers.map(member => ({
          userId: member.userId, percentage: member.percentage, name: names.get(member.userId) || '',
        })));
        const proposedMembers = (args.assignedUsers || currentMembers).map(member => ({
          userId: String(member.userId),
          percentage: Number(member.percentage) || 0,
          name: names.get(String(member.userId)) || '',
        }));
        const totalPercentage = proposedMembers.reduce((sum, member) => sum + (Number(member.percentage) || 0), 0);
        const changes = [];
        if (args.assignedUsers !== undefined && assignmentText(proposedMembers) !== assignmentText(currentMembers)) {
          changes.push({ field: 'Assigned team', from: beforeText, to: formatAssignment(proposedMembers) });
        }
        if (args.assignedTo !== undefined) {
          const to = args.assignedTo === null ? '(nobody)' : (names.get(String(args.assignedTo)) || String(args.assignedTo));
          const from = before.assignedTo ? (names.get(before.assignedTo) || before.assignedTo) : '(nobody)';
          if (from !== to) changes.push({ field: 'Task owner', from, to });
        }
        if (!changes.length) throw crmError('NO_CHANGES', 'The task already has this assignment', 400);

        return {
          summary: `Assign task "${before.title || String(args.taskId)}"`,
          changes,
          impact: {
            taskId: String(args.taskId),
            title: before.title,
            memberCount: proposedMembers.length,
            totalPercentage,
            status: before.status,
          },
          resourceIds: [String(args.taskId)],
          preconditions: taskPreconditions(before),
        };
      },
      async execute({ args, preconditions }) {
        const applied = await applyTaskAssignment({
          taskId: args.taskId,
          assignedUsers: args.assignedUsers,
          assignedTo: args.assignedTo,
          preconditions,
        }, crmDeps);

        return {
          resultSource: 'crm.applyTaskAssignment',
          result: {
            taskId: String(applied.task._id),
            title: applied.task.title,
            assignedTo: applied.task.assignedTo ? String(applied.task.assignedTo) : null,
            assignedUsers: applied.members,
            progress: applied.task.progress,
            status: applied.task.status,
          },
        };
      },
    },
    {
      name: 'propose_update_task_status',
      riskLevel: 'LOW',
      requiredSecrets: [],
      description: 'Propose moving one operational task between PENDING and ACTIVE only. Completing a task settles commission and cancelling it does not refund the client credits, so neither is available here; those stay manual Admin panel operations. Nothing changes until the Main Admin confirms the preview in the card.',
      schema: z.object({
        taskId: objectId,
        status: z.enum(TASK_STATUS_ALLOWED_FOR_AI),
      }).strict(),
      async preview({ args }) {
        const task = await loadEditablePreviewTask(TaskModel, args.taskId);
        const before = withDrift(snapshotTaskFields(task));
        if (before.status === args.status) {
          throw crmError('NO_CHANGES', `The task is already ${args.status}`, 400);
        }
        return {
          summary: `Set task "${before.title || String(args.taskId)}" to ${args.status}`,
          changes: [{ field: 'Status', from: displayValue(before.status), to: args.status }],
          impact: {
            taskId: String(args.taskId),
            title: before.title,
            from: before.status,
            to: args.status,
            progress: before.progress,
            settlesCommission: false,
            refundsCredits: false,
          },
          resourceIds: [String(args.taskId)],
          preconditions: taskPreconditions(before),
        };
      },
      async execute({ args, preconditions }) {
        const { task } = await applyTaskStatus({ taskId: args.taskId, status: args.status, preconditions }, crmDeps);
        return {
          resultSource: 'crm.applyTaskStatus',
          result: { taskId: String(task._id), title: task.title, status: task.status, progress: task.progress },
        };
      },
    },
    {
      name: 'propose_update_task_progress',
      riskLevel: 'LOW',
      requiredSecrets: [],
      description: 'Propose changing how one operational task is measured and displayed: progress mode, target, achieved value, whether details are shown to the client, and the milestone markers on the progress bar. The preview shows the recalculated percentage. A change that would reach 100 percent and complete the task is refused, because completing settles commission. Nothing changes until the Main Admin confirms the preview in the card.',
      schema: z.object({
        taskId: objectId,
        progressMode: z.enum(['AUTO', 'MANUAL']).nullable().optional(),
        progressTarget: z.number().int().min(1).max(MAX_TASK_CREDITS).nullable().optional(),
        progressAchieved: z.number().min(0).max(MAX_TASK_CREDITS).nullable().optional(),
        showProgressDetails: z.boolean().nullable().optional(),
        milestones: z.array(z.object({
          name: z.string().trim().min(1).max(60),
          percentage: z.number().int().min(1).max(200),
          color: z.string().regex(/^#[0-9a-fA-F]{6}$/, 'Use a #rrggbb colour').nullable().optional(),
        }).strict()).min(1).max(MAX_MILESTONES).nullable().optional(),
      }).strict(),
      async preview({ args }) {
        createRegistryEmptyGuard('propose_update_task_progress', args);
        const task = await loadEditablePreviewTask(TaskModel, args.taskId);
        const before = withDrift(snapshotTaskFields(task));
        // Manual measurements are meaningless while the timeline owns the number.
        // The write path refuses them; refusing here too keeps a doomed card from
        // ever reaching the Admin.
        const modeAfter = args.progressMode !== undefined ? args.progressMode : before.progressMode;
        if (modeAfter !== 'MANUAL' && (args.progressTarget !== undefined || args.progressAchieved !== undefined)) {
          throw crmError('INVALID_ARGUMENTS',
            'Progress target and progress achieved only apply when the task is measured manually. Switch the task to Manual progress first, or propose the mode change in the same card.', 400);
        }
        // applyTaskProgress rejects a malformed marker list on the write path; the
        // same rules run here so two markers at one percentage never become a card.
        if (args.milestones !== undefined) {
          const invalid = milestoneValidationError(args.milestones);
          if (invalid) throw crmError('INVALID_ARGUMENTS', invalid, 400);
        }
        const projected = projectProgress(task, args, deps.progressService);
        if (projected.completes) {
          // CONFLICT, not PROGRESS_COMPLETES_TASK: the same refusal raised inside
          // applyTaskProgress is mapped to CONFLICT by toCrmError, and one rule
          // should reach the Admin under one code.
          throw crmError('CONFLICT',
            `This would put the task at ${projected.value}% and complete it, which settles commission. Complete it from the task page instead.`, 409);
        }
        const changes = [{ field: 'Progress', from: `${before.progress}%`, to: `${projected.value}%` }];
        if (args.progressMode !== undefined && args.progressMode !== before.progressMode) {
          changes.push({ field: 'Progress mode', from: displayValue(before.progressMode), to: args.progressMode });
        }
        if (args.progressTarget !== undefined && String(args.progressTarget ?? '') !== String(before.progressTarget)) {
          changes.push({ field: 'Progress target', from: displayValue(before.progressTarget), to: displayValue(args.progressTarget) });
        }
        if (args.progressAchieved !== undefined && String(args.progressAchieved) !== String(before.progressAchieved)) {
          changes.push({ field: 'Progress achieved', from: displayValue(before.progressAchieved), to: String(args.progressAchieved) });
        }
        if (args.showProgressDetails !== undefined && args.showProgressDetails !== before.showProgressDetails) {
          changes.push({ field: 'Visible to client', from: before.showProgressDetails ? 'yes' : 'no', to: args.showProgressDetails ? 'yes' : 'no' });
        }
        const milestoneList = Array.isArray(args.milestones) ? normalizeMilestones(args.milestones) : null;
        if (milestoneList) {
          changes.push({
            field: 'Milestones',
            from: before.milestones || '(none)',
            to: milestoneText(milestoneList) || '(none)',
          });
        }
        if (changes.length === 1 && changes[0].from === changes[0].to) {
          throw crmError('NO_CHANGES', 'The progress settings already match the proposal', 400);
        }

        return {
          summary: `Update progress settings for "${before.title || String(args.taskId)}"`,
          changes,
          impact: {
            taskId: String(args.taskId),
            title: before.title,
            progressFrom: before.progress,
            progressTo: projected.value,
            status: before.status,
            settlesCommission: false,
            ...(milestoneList ? { milestoneCount: milestoneList.length, milestoneNote: 'Marker reached states are recalculated from the current percentage.' } : {}),
          },
          resourceIds: [String(args.taskId)],
          preconditions: taskPreconditions(before),
        };
      },
      async execute({ args, preconditions }) {
        const { task, projectedProgress } = await applyTaskProgress({
          taskId: args.taskId,
          patch: {
            ...(args.progressMode !== undefined ? { progressMode: args.progressMode } : {}),
            ...(args.progressTarget !== undefined ? { progressTarget: args.progressTarget } : {}),
            ...(args.progressAchieved !== undefined ? { progressAchieved: args.progressAchieved } : {}),
            ...(args.showProgressDetails !== undefined ? { showProgressDetails: args.showProgressDetails } : {}),
            ...(args.milestones !== undefined ? { milestones: args.milestones } : {}),
          },
          preconditions,
        }, crmDeps);

        return {
          resultSource: 'crm.applyTaskProgress',
          result: {
            taskId: String(task._id),
            title: task.title,
            status: task.status,
            progress: task.progress,
            progressMode: task.progressMode,
            progressTarget: task.progressTarget,
            progressAchieved: task.progressAchieved,
            milestones: milestoneText(task.milestones),
            projectedProgress,
          },
        };
      },
    },
    {
      name: 'propose_create_plan',
      riskLevel: 'HIGH',
      requiredSecrets: [],
      description: 'Propose creating a marketplace Plan through the same validation the admin Create Plan form runs. Credit price and INR base price are separate denominations and are never converted. The new listing is saved inactive and unpublished, so no client sees it until an Admin publishes and activates it. Nothing is created until the Main Admin confirms the preview in the card.',
      schema: z.object({
        title: z.string().trim().min(3).max(MAX_TASK_TITLE),
        description: z.string().trim().min(10).max(MAX_TASK_DESCRIPTION),
        offerPrice: z.number().int().min(0).max(MAX_TASK_CREDITS).describe('Credits a client pays for this plan'),
        upiPrice: z.number().min(1).max(1000000).multipleOf(0.01).nullable().optional()
          .describe('Independent INR base price, or null to leave the plan credits-only'),
        progressTarget: z.number().int().min(1).max(MAX_TASK_CREDITS),
        categoryId: objectId.nullable().optional(),
        visibility: z.enum(PLAN_VISIBILITIES).nullable().optional().describe('Defaults to PUBLIC, which is still not live while the plan is inactive'),
        priority: z.enum(TASK_PRIORITIES).nullable().optional(),
        publicNotes: z.string().trim().max(MAX_TASK_NOTES).nullable().optional(),
        internalNotes: z.string().trim().max(MAX_TASK_NOTES).nullable().optional(),
        deliveryDuration: z.number().int().min(1).max(365).nullable().optional(),
        planRevisions: z.number().int().min(0).max(100).nullable().optional(),
        planIncluded: z.array(z.string().trim().min(1).max(200)).max(MAX_PLAN_ITEMS).nullable().optional(),
        planExcluded: z.array(z.string().trim().min(1).max(200)).max(MAX_PLAN_ITEMS).nullable().optional(),
        quantity: z.number().int().min(0).max(100000).nullable().optional(),
        requireLink: z.boolean().nullable().optional(),
        requireCustomInput: z.boolean().nullable().optional(),
        customInputLabel: z.string().trim().max(200).nullable().optional(),
      }).strict(),
      async preview({ args }) {
        // Run the real validation now so the Admin never confirms a card that the
        // CRM is going to reject afterwards.
        const document = validatePlanCreation(args);
        if (document.categoryId) {
          const category = await readOne(
            CategoryModel.findById(document.categoryId).select('_id name'),
            null,
            deps.queryTimeout || 3000
          );
          if (!category) throw crmError('ACTION_REJECTED', 'The selected category does not exist', 400);
        }
        return {
          summary: `Create plan "${document.title}" for ${formatCredits(document.creditCost)}`,
          changes: [
            { field: 'Plan', from: '(does not exist)', to: document.title },
            { field: 'Credit price', from: '(none)', to: formatCredits(document.creditCost) },
            { field: 'INR base price', from: '(none)', to: document.upiPrice == null ? '(credits only)' : `₹${document.upiPrice}` },
            { field: 'Progress target', from: '(none)', to: String(document.progressTarget) },
            { field: 'Category', from: '(none)', to: document.categoryId ? String(document.categoryId) : '(uncategorised)' },
            { field: 'Visibility', from: '(none)', to: document.visibility },
            { field: 'Live on client site', from: '(n/a)', to: 'no - saved inactive and unpublished' },
          ],
          impact: {
            title: document.title,
            creditPrice: document.creditCost,
            inrBasePrice: document.upiPrice ?? null,
            isActivePlan: false,
            publishesAutomatically: false,
          },
          resourceIds: [],
          // Nothing to go stale: the plan does not exist yet.
          preconditions: null,
        };
      },
      async execute({ args, actor }) {
        const { plan } = await createPlanRecord(args, { ...crmDeps, actorId: actor.id });
        return {
          resultSource: 'crm.createPlanRecord',
          result: {
            planId: String(plan._id),
            title: plan.title,
            creditCost: plan.creditCost,
            upiPrice: plan.upiPrice ?? null,
            isActivePlan: plan.isActivePlan === true,
            status: plan.status,
            visibility: plan.visibility,
            livesOnClientSite: false,
          },
        };
      },
    },
    {
      name: 'propose_update_plan',
      riskLevel: 'HIGH',
      requiredSecrets: [],
      description: 'Propose changing the operational settings of one marketplace Plan: whether it is live (isActivePlan), its category, and whether assigned staff may edit its milestones. These apply immediately, unlike plan copy. Prices, credits and description are not editable here; the preview reports how many purchased tasks and open enquiries depend on the plan. Nothing changes until the Main Admin confirms the preview in the card.',
      schema: z.object({
        planId: objectId,
        isActivePlan: z.boolean().nullable().optional(),
        categoryId: objectId.nullable().optional(),
        allowAssignedMilestoneEdit: z.boolean().nullable().optional(),
      }).strict(),
      async preview({ args }) {
        createRegistryEmptyGuard('propose_update_plan', args);
        const plan = await loadEditablePlan(args.planId, { ...crmDeps });
        const before = snapshotPlanFields(plan);
        const usage = await countPlanUsage(args.planId, crmDeps);
        if (args.isActivePlan !== undefined) {
          // Fail the preview, not the confirmation, when the listing is unfinished.
          assertPlanActivatable(plan, { isActivePlan: args.isActivePlan });
        }
        const changes = [];
        if (args.isActivePlan !== undefined && args.isActivePlan !== before.isActivePlan) {
          changes.push({ field: 'Live on client site', from: before.isActivePlan ? 'yes' : 'no', to: args.isActivePlan ? 'yes' : 'no' });
        }
        if (args.categoryId !== undefined && String(args.categoryId || '') !== String(before.categoryId || '')) {
          if (args.categoryId) {
            const category = await readOne(CategoryModel.findById(args.categoryId).select('_id name'), null, deps.queryTimeout || 3000);
            if (!category) throw crmError('ACTION_REJECTED', 'The selected category does not exist', 400);
          }
          changes.push({ field: 'Category', from: before.categoryId || '(uncategorised)', to: args.categoryId || '(uncategorised)' });
        }
        if (args.allowAssignedMilestoneEdit !== undefined && args.allowAssignedMilestoneEdit !== before.allowAssignedMilestoneEdit) {
          changes.push({
            field: 'Staff may edit milestones',
            from: before.allowAssignedMilestoneEdit ? 'yes' : 'no',
            to: args.allowAssignedMilestoneEdit ? 'yes' : 'no',
          });
        }
        if (!changes.length) throw crmError('NO_CHANGES', 'The plan already matches these settings', 400);

        return {
          summary: `Update plan "${before.title || String(args.planId)}"`,
          changes,
          impact: {
            planId: String(args.planId),
            title: before.title,
            purchasedTasks: usage.purchasedTasks,
            openInquiries: usage.openInquiries,
            willGoLive: args.isActivePlan === true && !before.isActivePlan,
            priceChanged: false,
          },
          resourceIds: [String(args.planId)],
          preconditions: planPreconditions(before),
        };
      },
      async execute({ args, preconditions }) {
        const patch = {};
        for (const key of ['isActivePlan', 'categoryId', 'allowAssignedMilestoneEdit']) {
          if (args[key] !== undefined) patch[key] = args[key];
        }
        const { plan, before, after } = await applyPlanOperationalFields({ planId: args.planId, patch, preconditions }, crmDeps);
        return {
          resultSource: 'crm.applyPlanOperationalFields',
          result: {
            planId: String(plan._id),
            title: plan.title,
            isActivePlan: plan.isActivePlan === true,
            categoryId: plan.categoryId ? String(plan.categoryId) : null,
            allowAssignedMilestoneEdit: plan.allowAssignedMilestoneEdit === true,
            status: plan.status,
            changed: Object.keys(patch).filter(key => String(before[key]) !== String(after[key])),
          },
        };
      },
    },
    {
      name: 'propose_edit_plan_details',
      riskLevel: 'LOW',
      requiredSecrets: [],
      description: 'Propose edits to a marketplace Plan listing (title, description, prices, notes, visibility, quantity, delivery time, included/excluded items, revisions). These are saved as an unpublished draft through the existing review flow: clients keep seeing the current published listing until the Admin publishes the draft in the plan review panel. Manager AI cannot publish. Nothing is drafted until the Main Admin confirms the preview in the card.',
      schema: z.object({
        planId: objectId,
        content: z.object({
          title: z.string().trim().min(3).max(MAX_TASK_TITLE).nullable().optional(),
          description: z.string().trim().max(MAX_TASK_DESCRIPTION).nullable().optional(),
          publicNotes: z.string().trim().max(MAX_TASK_NOTES).nullable().optional(),
          offerPrice: z.number().int().min(0).max(MAX_TASK_CREDITS).nullable().optional(),
          creditCost: z.number().int().min(0).max(MAX_TASK_CREDITS).nullable().optional(),
          upiPrice: z.number().min(1).max(1000000).multipleOf(0.01).nullable().optional(),
          originalPrice: z.number().min(0).max(1000000).multipleOf(0.01).nullable().optional(),
          visibility: z.enum(PLAN_VISIBILITIES).nullable().optional(),
          quantity: z.number().int().min(0).max(100000).nullable().optional(),
          deliveryDuration: z.number().int().min(1).max(365).nullable().optional(),
          planRevisions: z.number().int().min(0).max(100).nullable().optional(),
          planIncluded: z.array(z.string().trim().min(1).max(200)).max(MAX_PLAN_ITEMS).nullable().optional(),
          planExcluded: z.array(z.string().trim().min(1).max(200)).max(MAX_PLAN_ITEMS).nullable().optional(),
          requireLink: z.boolean().nullable().optional(),
          requireCustomInput: z.boolean().nullable().optional(),
          customInputLabel: z.string().trim().max(200).nullable().optional(),
        }).strict(),
      }).strict(),
      async preview({ args }) {
        createRegistryEmptyGuard('propose_edit_plan_details', args);
        const plan = await loadEditablePlan(args.planId, { ...crmDeps });
        const before = snapshotPlanFields(plan);
        const usage = await countPlanUsage(args.planId, crmDeps);
        const content = withoutNulls(args.content);
        const liveValues = plan.toObject();
        // stageContent() merges into an existing draft, so the value the Admin is
        // actually replacing is the staged one when there is one.
        const stagedValues = plan.contentDraft?.values || {};
        const changes = Object.entries(content).map(([key, value]) => ({
          field: key,
          from: displayValue(stagedValues[key] !== undefined ? stagedValues[key] : liveValues[key]),
          to: displayValue(value),
        }));
        const touchesPrice = ['offerPrice', 'creditCost', 'upiPrice', 'originalPrice'].some(key => key in content);

        return {
          summary: `Draft plan edits for "${before.title || String(args.planId)}"`,
          changes,
          impact: {
            planId: String(args.planId),
            title: before.title,
            fields: changes.length,
            purchasedTasks: usage.purchasedTasks,
            openInquiries: usage.openInquiries,
            publishedAutomatically: false,
            requiresPublishStep: true,
            replacesExistingDraft: Object.keys(stagedValues).length > 0,
            touchesPrice,
          },
          resourceIds: [String(args.planId)],
          preconditions: planPreconditions(before),
        };
      },
      async execute({ args, actor, preconditions }) {
        const content = withoutNulls(args.content);
        const staged = await stagePlanContent({
          planId: args.planId,
          values: content,
          preconditions,
          actorId: actor.id,
        }, crmDeps);
        return {
          resultSource: 'crm.stagePlanContent',
          result: {
            planId: String(staged.plan._id),
            title: staged.plan.title,
            draftRevision: staged.revision,
            stagedFields: Object.keys(content),
            published: false,
            note: 'Saved as an unpublished draft. Publish it from the plan review panel to show it to clients.',
          },
        };
      },
    },
  ];

  const byName = new Map(definitions.map(definition => [definition.name, definition]));

  return Object.freeze({
    definitions: Object.freeze(definitions.map(definition => Object.freeze({ ...definition }))),
    names: Object.freeze(definitions.map(definition => definition.name)),
    get: name => byName.get(name),
    resolvePool,
  });
}

// The exact object the model receives back from a propose_* call. Nothing in
// here may read as a completed change, and nothing here may carry a secret.
function buildProposalOutput(record, definition, created) {
  return {
    executed: false,
    requiresConfirmation: true,
    status: 'PENDING_CONFIRMATION',
    actionId: String(record._id),
    action: definition.name,
    reused: created.reused === true,
    riskLevel: definition.riskLevel,
    summary: record.summary,
    changes: record.changes,
    impact: record.impact,
    expiresAt: record.expiresAt,
    nextStep: created.reused
      ? 'An identical change is already awaiting confirmation. Tell the Admin to use the pending confirmation card; do not describe the change as done.'
      : 'Present this exact preview to the Admin and tell them nothing has changed yet. The change only runs if they confirm it in the UI.',
  };
}

/**
 * Proposal executor. Mirrors createToolExecutor's guard set, but the scope is
 * `crm.action` and the only side effect is a PENDING audit document.
 */
function createActionExecutor({ registry, verifyActor, store, actionStore, proposalsPerMinute = 10, now = () => Date.now() }) {
  let running = 0;
  return async function executeAction(name, input, context) {
    const started = now();
    const definition = registry.get(name);
    const operation = definition ? definition.name : 'unknown_action';
    const requestId = context?.requestId || '';
    let actor;
    let resourceIds = [];
    let acquired = false;

    try {
      if (!context || context.scope !== 'crm.action') {
        throw crmError('FORBIDDEN', 'Action scope required', 403);
      }
      actor = await verifyActor(context.userId);
      await store.limit(`actions:${actor.id}`, proposalsPerMinute);
      if (!definition) throw crmError('UNKNOWN_ACTION', 'Only registered admin actions may be proposed', 404);

      const parsed = definition.schema.safeParse(input == null ? {} : input);
      if (!parsed.success) {
        throw crmError('INVALID_ARGUMENTS', 'Invalid arguments: use the action schema and a CRM record ID from a read tool');
      }
      const args = dropUnchangedArguments(parsed.data, definition.clearOnNull);

      if (running >= 2) throw crmError('BUSY', 'At most two action proposals may run concurrently', 429);
      running++;
      acquired = true;

      await store.audit({ requestId, actorId: actor.id, operation, outcome: 'STARTED', resourceIds, transport: context.transport });

      const preview = await definition.preview({ args, actor });
      resourceIds = Array.isArray(preview?.resourceIds) ? preview.resourceIds : [];

      const created = await actionStore.createPending({
        ownerId: actor.id,
        conversationId: context.conversationId || null,
        requestId,
        transport: context.transport,
        action: definition.name,
        args,
        riskLevel: definition.riskLevel,
        summary: preview.summary,
        changes: preview.changes,
        impact: preview.impact,
        preconditions: preview.preconditions,
      });

      const record = created.doc;
      await store.audit({
        requestId,
        actorId: actor.id,
        operation,
        outcome: 'SUCCESS',
        resourceIds,
        durationMs: now() - started,
        transport: context.transport,
      });

      const output = buildProposalOutput(record, definition, created);
      return {
        // The model only ever sees `output`; the one-time confirmation token is
        // returned alongside it so the service can hand it to the Admin's
        // browser without it ever entering the conversation or the transcript.
        confirmToken: created.token || null,
        output,
      };
    } catch (error) {
      // A connector rate-limit rejection must stay a RATE_LIMIT, exactly like the
      // read executor, so the Admin sees a retryable answer instead of a generic
      // rejection. Checked before the business-code table, which would otherwise
      // swallow the 429 as ACTION_REJECTED.
      const rateLimited = error && !error.isCrmToolError && error.status === 429;
      const mapped = rateLimited
        ? crmError('RATE_LIMIT', 'Action rate limit exceeded; try again in a minute', 429)
        : toCrmError(error);
      const safe = mapped || (error.isCrmToolError
        ? error
        : crmError(
          error.status === 429 ? 'RATE_LIMIT' : 'ACTION_PREVIEW_FAILED',
          error.status === 429 ? 'Action rate limit exceeded' : 'Action preview could not be computed',
          error.status === 429 ? 429 : 503
        ));
      try {
        await store.audit({
          requestId,
          actorId: actor?.id,
          operation,
          outcome: 'DENIED_OR_FAILED',
          code: safe.code,
          resourceIds,
          durationMs: now() - started,
          transport: context?.transport,
        });
      } catch {
        throw crmError('AUDIT_UNAVAILABLE', 'Action audit unavailable; proposal denied', 503);
      }
      throw safe;
    } finally {
      if (acquired) running--;
    }
  };
}

module.exports = {
  MAX_CREDITS_PER_ADJUSTMENT,
  UPDATE_CLIENT_FIELDS,
  buildProposalOutput,
  createActionExecutor,
  createActionRegistry,
};

