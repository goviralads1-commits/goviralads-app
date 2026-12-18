'use strict';

// Focus context resolver for Manager AI. The Admin picks a Client, Plan or Task
// in the Support Focus selector. Only canonical IDs are persisted on the
// conversation; every reference is re-validated here with the same read-only
// CRM filters used by the manager tools before it can guide a prompt or tool
// call. No write permissions or extra record access are introduced.

const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;
const CONTEXT_KEYS = Object.freeze(['clientId', 'planId', 'taskId']);
const MAX_LABEL_LENGTH = 160;

const ACTIVE_CLIENT_FILTER = Object.freeze({ role: 'CLIENT', isDeleted: { $ne: true } });
const OPERATIONAL_TASK_FILTER = Object.freeze({ isListedInPlans: { $ne: true }, isDeleted: { $ne: true } });
const MARKETPLACE_PLAN_FILTER = Object.freeze({ isListedInPlans: true, clientId: null, isDeleted: { $ne: true } });

const CLIENT_SCOPED_TOOLS = new Set([
  'get_client_summary',
  'list_tasks',
  'list_orders',
  'get_order',
  'get_wallet',
  'list_wallet_transactions',
  'get_client_report',
  'get_task',
  'get_task_progress',
]);
const TASK_SCOPED_TOOLS = new Set(['get_task', 'get_task_progress']);

function contextError(code, message, status = 400) {
  const error = new Error(message);
  error.name = 'ManagerAiError';
  error.code = code;
  error.status = status;
  error.isManagerAiError = true;
  error.retryable = false;
  error.details = {};
  return error;
}

function normalizeContextInput(input) {
  const empty = { clientId: null, planId: null, taskId: null };
  if (input === null || input === undefined) return empty;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw contextError('INVALID_CONTEXT', 'Context must be an object with clientId, planId or taskId');
  }
  const keys = Object.keys(input);
  if (keys.some(key => !CONTEXT_KEYS.includes(key))) {
    throw contextError('INVALID_CONTEXT', 'Only clientId, planId and taskId are accepted');
  }
  const normalized = { ...empty };
  for (const key of CONTEXT_KEYS) {
    const value = input[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value !== 'string' || !OBJECT_ID_REGEX.test(value)) {
      throw contextError('INVALID_CONTEXT', `Invalid ${key}`);
    }
    normalized[key] = value;
  }
  return normalized;
}

function hasContextIds(context) {
  return Boolean(context && (context.clientId || context.planId || context.taskId));
}

function cleanLabel(value) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_LABEL_LENGTH);
}

async function findOneLean(Model, filter, select, maxTimeMS) {
  let query = Model.findOne(filter);
  if (query && select && typeof query.select === 'function') query = query.select(select);
  if (query && typeof query.maxTimeMS === 'function') query = query.maxTimeMS(maxTimeMS);
  if (query && typeof query.lean === 'function') query = query.lean();
  if (query && typeof query.exec === 'function') return query.exec();
  return query;
}

function createManagerContextResolver({ User, Task, queryTimeout = 3000 } = {}) {
  const timeout = Number(queryTimeout) > 0 ? Number(queryTimeout) : 3000;

  async function resolveClient(clientId) {
    const row = await findOneLean(
      User,
      { ...ACTIVE_CLIENT_FILTER, _id: clientId },
      '_id profile.name status',
      timeout
    );
    if (!row) throw contextError('CONTEXT_NOT_FOUND', 'Selected client was not found', 404);
    return row;
  }

  async function resolve(input) {
    const normalized = normalizeContextInput(input);
    if (!hasContextIds(normalized)) {
      return { context: normalized, labels: { client: null, plan: null, task: null } };
    }

    let clientId = normalized.clientId;
    let task = null;
    if (normalized.taskId) {
      task = await findOneLean(
        Task,
        { ...OPERATIONAL_TASK_FILTER, _id: normalized.taskId },
        '_id title clientId',
        timeout
      );
      if (!task) throw contextError('CONTEXT_NOT_FOUND', 'Selected task was not found', 404);
      const taskClientId = task.clientId ? String(task.clientId) : null;
      if (taskClientId) {
        if (clientId && clientId !== taskClientId) {
          throw contextError('CONTEXT_MISMATCH', 'Selected task belongs to a different client than the selected client', 400);
        }
        clientId = taskClientId;
      }
    }

    let client = null;
    if (clientId) client = await resolveClient(clientId);

    let plan = null;
    if (normalized.planId) {
      plan = await findOneLean(
        Task,
        { ...MARKETPLACE_PLAN_FILTER, _id: normalized.planId },
        '_id title',
        timeout
      );
      if (!plan) throw contextError('CONTEXT_NOT_FOUND', 'Selected plan was not found', 404);
    }

    const context = {
      clientId: clientId || null,
      planId: normalized.planId,
      taskId: normalized.taskId,
    };
    return {
      context,
      labels: {
        client: client ? { id: context.clientId, name: cleanLabel(client.profile?.name) || 'Client' } : null,
        plan: plan ? { id: context.planId, title: cleanLabel(plan.title) || 'Plan' } : null,
        task: task ? { id: context.taskId, title: cleanLabel(task.title) || 'Task', clientId: task.clientId ? String(task.clientId) : null } : null,
      },
    };
  }

  return { normalize: normalizeContextInput, resolve };
}

// Constrains model-provided tool arguments to the active Focus context so a
// conversation focused on one client/task/plan cannot query a different one.
// Missing focused IDs are injected; conflicting IDs are rejected before any
// CRM read happens.
function applyFocusToToolArgs(toolName, args, context) {
  const source = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const next = { ...source };
  const clientId = context?.clientId ? String(context.clientId) : null;
  const planId = context?.planId ? String(context.planId) : null;
  const taskId = context?.taskId ? String(context.taskId) : null;

  if (CLIENT_SCOPED_TOOLS.has(toolName) && clientId) {
    if (next.clientId && String(next.clientId) !== clientId) {
      return {
        ok: false,
        error: { code: 'CONTEXT_MISMATCH', message: 'Tool requested a different client than the current Focus context.' },
      };
    }
    next.clientId = clientId;
  }

  if (TASK_SCOPED_TOOLS.has(toolName) && taskId) {
    if (next.taskId && String(next.taskId) !== taskId) {
      return {
        ok: false,
        error: { code: 'CONTEXT_MISMATCH', message: 'Tool requested a different task than the current Focus context.' },
      };
    }
    next.taskId = taskId;
  }

  if (toolName === 'get_plan' && planId) {
    if (next.planId && String(next.planId) !== planId) {
      return {
        ok: false,
        error: { code: 'CONTEXT_MISMATCH', message: 'Tool requested a different plan than the current Focus context.' },
      };
    }
    next.planId = planId;
  }

  return { ok: true, args: next };
}

module.exports = {
  ACTIVE_CLIENT_FILTER,
  OPERATIONAL_TASK_FILTER,
  MARKETPLACE_PLAN_FILTER,
  applyFocusToToolArgs,
  createManagerContextResolver,
  hasContextIds,
  normalizeContextInput,
};

