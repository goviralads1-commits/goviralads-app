'use strict';

// Manager AI conversational service (Main Admin CRM assistant).
// Separate from the client AI draft worker: own conversation history, own
// prompt and own tool-calling loop. Shares the model config, OpenAI API key,
// the global AiBudgetLock lease and the combined daily/monthly spend caps.
//
// Read tools are always available. Write capability is opt-in per deployment
// through AI_MANAGER_ACTIONS_ENABLED; even when enabled the model can only
// create a PENDING proposal, never mutate the CRM (see managerActions.js).

const { randomUUID } = require('crypto');
const { AiManagerConversation } = require('../../models/AiManagerConversation');
const { AiManagerMessage } = require('../../models/AiManagerMessage');
const { AiManagerUsage } = require('../../models/AiManagerUsage');
const { AiBudgetLock, BUDGET_LEASE_ID } = require('../../models/AiBudgetLock');
const { getManagerConfig } = require('./managerConfig');
const { buildManagerActionContextInstructions, buildManagerContextInstructions, getManagerPrompt } = require('./managerPrompt');
const { ACTION_TOOL_NAME_SET, TOOL_NAME_SET, buildManagerTools, stripNullArguments } = require('./managerToolCatalog');
const { applyFocusToActionArgs, applyFocusToToolArgs, hasContextIds } = require('./managerContextResolver');
const { createSpendService } = require('./aiSpendService');
const aiPricing = require('./aiPricing');
const { detectLanguageStyle } = require('./aiPromptBuilder');
const { callManagerModel, estimateManagerInputChars, sanitizeProviderMessage } = require('./managerOpenAIClient');
const { createManagerRuntime, MANAGER_TOOL_SCOPE, MANAGER_TRANSPORT } = require('./managerRuntime');

const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;
// The proposal executor refuses anything else; kept here so the dispatch site is
// explicit about which scope each tool family runs under.
const MANAGER_ACTION_SCOPE = 'crm.action';

class ManagerAiError extends Error {
  constructor(code, message, status = 400, details = {}) {
    super(message);
    this.name = 'ManagerAiError';
    this.code = code;
    this.status = status;
    this.isManagerAiError = true;
    this.retryable = Boolean(details.retryable);
    this.details = details;
  }
}

function toIdString(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
}

function isObjectIdString(value) {
  return typeof value === 'string' && OBJECT_ID_REGEX.test(value);
}

// Only the lease holder family is logged; the full owner token stays private.
function describeLeaseHolder(ownerId) {
  const value = String(ownerId || '');
  if (value.startsWith('ai-worker:')) return 'client-ai-worker';
  if (value.startsWith('ai-manager:')) return 'manager-chat';
  if (!value) return 'none';
  return 'other';
}

function buildTitle(message) {
  const normalized = String(message || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return 'New conversation';
  return normalized.length > 80 ? `${normalized.slice(0, 79)}…` : normalized;
}

async function runQuery(query) {
  if (!query) return null;
  if (typeof query.exec === 'function') return query.exec();
  return query;
}

async function findMany(Model, filter, { select = null, sort = null, limit = null } = {}) {
  let query = Model.find(filter);
  if (select && typeof query.select === 'function') query = query.select(select);
  if (sort && typeof query.sort === 'function') query = query.sort(sort);
  if (limit && typeof query.limit === 'function') query = query.limit(limit);
  if (typeof query.lean === 'function') query = query.lean();
  return runQuery(query);
}

async function findOne(Model, filter, select = null) {
  let query = Model.findOne(filter);
  if (select && typeof query.select === 'function') query = query.select(select);
  if (typeof query.lean === 'function') query = query.lean();
  return runQuery(query);
}

function toStoredContext(source) {
  const context = source?.context || source || {};
  const pick = value => (value === undefined || value === null || value === '' ? null : toIdString(value) || null);
  return { clientId: pick(context.clientId), planId: pick(context.planId), taskId: pick(context.taskId) };
}

function formatConversation(doc) {
  const source = doc || {};
  return {
    id: toIdString(source._id),
    title: source.title || 'New conversation',
    language: source.language || 'en',
    status: source.status || 'ACTIVE',
    messageCount: Number(source.messageCount) || 0,
    lastMessageAt: source.lastMessageAt || null,
    lastMessagePreview: source.lastMessagePreview || '',
    context: toStoredContext(source.context),
    createdAt: source.createdAt || null,
    updatedAt: source.updatedAt || null,
  };
}

function formatMessage(doc) {
  const source = doc || {};
  const meta = source.meta || {};
  return {
    id: toIdString(source._id),
    role: source.role === 'ASSISTANT' ? 'ASSISTANT' : 'USER',
    content: source.content || '',
    language: source.language || 'en',
    toolCalls: Array.isArray(source.toolCalls)
      ? source.toolCalls.map(call => ({
        name: call?.name || 'unknown_tool',
        ok: Boolean(call?.ok),
        code: call?.code || null,
      }))
      : [],
    meta: {
      model: meta.model || null,
      promptVersion: meta.promptVersion || null,
      requestId: meta.requestId || null,
      latencyMs: meta.latencyMs ?? null,
      estimatedCostUsd: Number(meta.estimatedCostUsd) || 0,
      inputTokens: Number(meta.inputTokens) || 0,
      outputTokens: Number(meta.outputTokens) || 0,
      toolRounds: Number(meta.toolRounds) || 0,
      proposals: Array.isArray(meta.proposals) ? meta.proposals : [],
    },
    createdAt: source.createdAt || null,
  };
}

function createManagerService(overrides = {}) {
  const defaultModels = overrides.AiDraft === undefined && overrides.AiManagerUsage === undefined;
  const deps = {
    AiManagerConversation: overrides.AiManagerConversation || AiManagerConversation,
    AiManagerMessage: overrides.AiManagerMessage || AiManagerMessage,
    AiManagerUsage: overrides.AiManagerUsage || AiManagerUsage,
    AiBudgetLock: overrides.AiBudgetLock || AiBudgetLock,
    getManagerConfig: overrides.getManagerConfig || (() => getManagerConfig()),
    getPrompt: overrides.getPrompt || getManagerPrompt,
    buildTools: overrides.buildTools || buildManagerTools,
    runtime: overrides.runtime || createManagerRuntime(),
    actions: overrides.actions !== undefined ? overrides.actions : null,
    callModel: overrides.callModel || callManagerModel,
    getModelPricing: overrides.getModelPricing || (model => aiPricing.getModelPricing(model)),
    logger: overrides.logger || console,
    now: overrides.now || (() => new Date()),
  };
  // Production aggregates real client drafts + manager usage. Offline tests
  // that inject fake models never hit a real database collection.
  deps.spendService = overrides.spendService || createSpendService({
    AiDraft: overrides.AiDraft !== undefined
      ? overrides.AiDraft
      : (defaultModels ? require('../../models/AiDraft').AiDraft : null),
    AiManagerUsage: overrides.AiManagerUsage !== undefined
      ? overrides.AiManagerUsage
      : (defaultModels ? deps.AiManagerUsage : null),
    AiBudgetLock: deps.AiBudgetLock,
    now: deps.now,
  });

  function loggerError(...args) {
    try {
      deps.logger.error(...args);
    } catch (error) {
      // Logging must never break a request.
    }
  }

  // The action service is built lazily and only when the deployment opts into
  // write proposals, so the shipped read-only configuration keeps its exact
  // existing behaviour and never touches the AiManagerAction collection.
  let lazyActionService = null;
  function resolveActionService() {
    if (deps.actions) return deps.actions;
    if (!lazyActionService) {
      lazyActionService = require('./managerActions').createManagerActionService();
    }
    return lazyActionService;
  }

  function buildBudgetLeaseOwnerId() {
    return `ai-manager:${randomUUID()}`;
  }

  // Reuses the exact same single-document lease as the client draft worker, so
  // a Manager AI request and a client draft run can never authorize paid calls
  // against the same remaining budget concurrently.
  async function acquireBudgetLease(nowDate, config) {
    if (!deps.AiBudgetLock) return { acquired: false, reason: 'BUDGET_LEASE_UNAVAILABLE' };
    const ownerId = buildBudgetLeaseOwnerId();
    const expiresAt = new Date(nowDate.getTime() + config.staleLockMs);
    const set = { ownerId, acquiredAt: nowDate, expiresAt };
    const updated = await deps.AiBudgetLock.findOneAndUpdate(
      {
        _id: BUDGET_LEASE_ID,
        $or: [
          { expiresAt: { $lte: nowDate } },
          { expiresAt: null },
        ],
      },
      { $set: set },
      { new: true }
    );
    if (updated) return { acquired: true, ownerId, expiresAt };
    try {
      await deps.AiBudgetLock.create({ _id: BUDGET_LEASE_ID, ...set });
      return { acquired: true, ownerId, expiresAt };
    } catch (error) {
      if (error && error.code === 11000) {
        const busy = { acquired: false, reason: 'BUDGET_LEASE_BUSY' };
        // Best-effort diagnostics only: read who holds the lease and until when.
        try {
          let holder = deps.AiBudgetLock.findOne({ _id: BUDGET_LEASE_ID });
          if (holder && typeof holder.lean === 'function') holder = holder.lean();
          if (holder && typeof holder.exec === 'function') holder = await holder.exec();
          else if (holder && typeof holder.then === 'function') holder = await holder;
          if (holder && typeof holder === 'object') {
            busy.holderKind = describeLeaseHolder(holder.ownerId);
            busy.holderExpiresAt = holder.expiresAt instanceof Date
              ? holder.expiresAt.toISOString()
              : (holder.expiresAt ? String(holder.expiresAt) : null);
          }
        } catch (readError) {
          // Never let diagnostics change the busy outcome.
        }
        return busy;
      }
      throw error;
    }
  }

  async function renewBudgetLease(lease, config, nowDate) {
    if (!lease || !lease.acquired || !deps.AiBudgetLock) return false;
    const result = await deps.AiBudgetLock.updateOne(
      { _id: BUDGET_LEASE_ID, ownerId: lease.ownerId },
      { $set: { expiresAt: new Date(nowDate.getTime() + config.staleLockMs) } }
    );
    const matched = result?.matchedCount ?? result?.modifiedCount ?? 0;
    return Number(matched) > 0;
  }

  async function releaseBudgetLease(lease) {
    if (!lease || !lease.acquired || !deps.AiBudgetLock) return;
    try {
      await deps.AiBudgetLock.updateOne(
        { _id: BUDGET_LEASE_ID, ownerId: lease.ownerId },
        { $set: { ownerId: null, expiresAt: new Date(0) } }
      );
    } catch (error) {
      loggerError('[AI MANAGER] budget lease release failed (non-fatal):', error?.message || error);
    }
  }

  async function getStatus() {
    const config = deps.getManagerConfig();
    let spend;
    try {
      spend = await deps.spendService.spendSummary(deps.now());
    } catch (error) {
      loggerError('[AI MANAGER] shared spend read failed:', error?.message || error);
      throw new ManagerAiError('AI_BUDGET_UNAVAILABLE', 'Shared AI budget could not be verified', 503, { retryable: true });
    }
    let toolCount = 0;
    try {
      toolCount = deps.buildTools(deps.runtime.registry).length;
    } catch (error) {
      toolCount = 0;
    }
    const actionsEnabled = Boolean(config.actionsEnabled);
    let actionToolCount = 0;
    if (actionsEnabled) {
      try {
        actionToolCount = deps.buildTools(deps.runtime.registry, resolveActionService().registry).length - toolCount;
      } catch (error) {
        actionToolCount = 0;
      }
    }
    return {
      enabled: config.enabled,
      runnable: config.runnable,
      model: config.model,
      promptVersion: config.promptVersion,
      // True while every tool is a read; false once proposals are exposed.
      readOnly: !actionsEnabled,
      actionsEnabled,
      actionTools: actionToolCount,
      tools: toolCount,
      limits: {
        dailyBudgetUsd: config.dailyBudgetUsd,
        monthlyBudgetUsd: config.monthlyBudgetUsd,
        maxToolRounds: config.maxToolRounds,
        maxMessageChars: config.maxMessageChars,
        maxHistoryMessages: config.maxHistoryMessages,
        requestsPerMinute: config.requestsPerMinute,
        ...(actionsEnabled ? {
          actionProposalsPerMinute: config.actionProposalsPerMinute,
          actionConfirmationWindowMs: config.actionConfirmationWindowMs,
        } : {}),
      },
      spend: {
        dayCostUsd: spend.dayCostUsd,
        monthCostUsd: spend.monthCostUsd,
        dayStart: spend.dayStart,
        monthStart: spend.monthStart,
        remainingDailyUsd: Math.max(0, config.dailyBudgetUsd - spend.dayCostUsd),
        remainingMonthlyUsd: Math.max(0, config.monthlyBudgetUsd - spend.monthCostUsd),
        dailyExceeded: spend.dayCostUsd >= config.dailyBudgetUsd,
        monthlyExceeded: spend.monthCostUsd >= config.monthlyBudgetUsd,
      },
    };
  }

  function resolveAdminId(adminId) {
    if (!isObjectIdString(adminId)) {
      throw new ManagerAiError('FORBIDDEN', 'Verified Main Admin required', 403);
    }
    return adminId;
  }

  async function listConversations({ adminId, limit } = {}) {
    const ownerId = resolveAdminId(adminId);
    const config = deps.getManagerConfig();
    const requested = Number.parseInt(String(limit ?? ''), 10);
    const bounded = Number.isFinite(requested)
      ? Math.min(config.maxConversations, Math.max(1, requested))
      : Math.min(20, config.maxConversations);
    const rows = await findMany(
      deps.AiManagerConversation,
      { ownerId, status: 'ACTIVE' },
      {
        select: 'title language status messageCount lastMessageAt lastMessagePreview context createdAt updatedAt',
        sort: { updatedAt: -1, _id: -1 },
        limit: bounded,
      }
    );
    return { conversations: (Array.isArray(rows) ? rows : []).map(formatConversation) };
  }

  async function getConversation({ adminId, conversationId } = {}) {
    const ownerId = resolveAdminId(adminId);
    if (!isObjectIdString(conversationId)) {
      throw new ManagerAiError('INVALID_CONVERSATION_ID', 'Invalid conversation ID', 400);
    }
    const conversation = await findOne(
      deps.AiManagerConversation,
      { _id: conversationId, ownerId, status: 'ACTIVE' }
    );
    if (!conversation) {
      throw new ManagerAiError('CONVERSATION_NOT_FOUND', 'Conversation not found', 404);
    }
    const rows = await findMany(
      deps.AiManagerMessage,
      { conversationId: conversation._id, ownerId },
      {
        select: 'role content language toolCalls meta createdAt',
        sort: { createdAt: 1, _id: 1 },
        limit: 200,
      }
    );
    return {
      conversation: formatConversation(conversation),
      messages: (Array.isArray(rows) ? rows : []).map(formatMessage),
    };
  }

  async function recordUsage({ adminId, conversationId, config, prompt, source, nowDate, toolRounds, fallbackCostUsd = 0, reservedCostUsd = 0 }) {
    // The conservative pre-call charge is released only after the real cost is
    // durably stored (usage row or shared debt). If any write fails, the
    // reservation is intentionally left on the lock document so a restarted
    // process still counts the paid request against the shared budget.
    const reservedAmount = Math.max(0, Number(reservedCostUsd) || 0);
    async function releaseReservation() {
      if (!(reservedAmount > 0)) return 'NONE';
      if (!deps.spendService || typeof deps.spendService.releaseReservedCost !== 'function') return 'RETAINED';
      try {
        const result = await deps.spendService.releaseReservedCost({ costUsd: reservedAmount });
        if (!result?.released) {
          loggerError('[AI MANAGER] reservation release not confirmed; keeping reserved budget:', {
            reservation: 'RETAINED',
            reason: result?.reason || 'unknown',
          });
          return 'RETAINED';
        }
        return 'RELEASED';
      } catch (error) {
        loggerError('[AI MANAGER] reservation release failed; keeping reserved budget:', {
          reservation: 'RETAINED',
          reason: error?.message || String(error),
        });
        return 'RETAINED';
      }
    }

    // A provider 4xx rejection (other than a timeout/abort) was refused before
    // inference and carries no billable usage. It must neither create a usage
    // row nor consume the conservative fallback charge; only its own pre-call
    // reservation is released.
    if (source?.unbilled === true) {
      const reservation = await releaseReservation();
      return { recorded: false, skipped: 'unbilled', reservation };
    }

    const usage = source?.usage;
    const explicitCost = Math.max(0, Number(source?.estimatedCostUsd) || 0);
    const fallback = Math.max(0, Number(fallbackCostUsd) || 0);
    const totalTokens = Number(usage?.totalTokens) || 0;
    // A billed request must never be counted as free. If the client did not
    // return usage/cost, fall back to the conservative preflight projection for
    // this request.
    const useFallback = !usage || (totalTokens <= 0 && explicitCost <= 0) || explicitCost <= 0;
    const estimatedCostUsd = useFallback ? Math.max(explicitCost, fallback) : explicitCost;
    if (!(estimatedCostUsd > 0)) {
      const reservation = await releaseReservation();
      return { recorded: false, reservation };
    }
    const usageDoc = useFallback && (!usage || totalTokens <= 0)
      ? { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 }
      : usage;
    const doc = {
      ownerId: adminId,
      conversationId: conversationId || null,
      kind: 'CHAT_COMPLETION',
      model: source?.aiMeta?.model || config.model,
      promptVersion: prompt.version,
      requestId: source?.aiMeta?.requestId || null,
      finishReason: source?.aiMeta?.finishReason || null,
      latencyMs: source?.aiMeta?.latencyMs ?? null,
      usage: {
        inputTokens: Math.max(0, Number(usageDoc?.inputTokens) || 0),
        outputTokens: Math.max(0, Number(usageDoc?.outputTokens) || 0),
        totalTokens: Math.max(0, Number(usageDoc?.totalTokens) || 0),
        cachedInputTokens: Math.max(0, Number(usageDoc?.cachedInputTokens) || 0),
      },
      usageEstimated: Boolean(source?.usageEstimated) || useFallback,
      estimatedCostUsd,
      generatedAt: nowDate,
    };
    try {
      await deps.AiManagerUsage.create(doc);
      const reservation = await releaseReservation();
      return { recorded: true, reservation };
    } catch (error) {
      loggerError('[AI MANAGER] usage record failed; recording shared budget debt:', error?.message || error);
    }

    // The paid call already happened. Store its cost as unaccounted debt on the
    // shared budget lock so future preflights cannot bypass the budget. The
    // pre-call reservation is released only after that debt is durable.
    let debt = { persisted: false, local: false };
    if (deps.spendService && typeof deps.spendService.recordUnaccountedCost === 'function') {
      try {
        debt = await deps.spendService.recordUnaccountedCost({ costUsd: estimatedCostUsd, nowDate });
      } catch (error) {
        debt = { persisted: false, local: false };
      }
    }
    if (debt && debt.persisted) {
      const reservation = await releaseReservation();
      return { recorded: false, debt: 'PERSISTED', reservation };
    }
    // Debt could not be persisted: leave the durable pre-call reservation in
    // place (it is at least the conservative maximum cost) and fail closed.
    throw new ManagerAiError('AI_BUDGET_ACCOUNTING_FAILED', 'AI usage could not be recorded; request cancelled to protect the shared budget.', 503, { retryable: true });
  }

  // Safe, structured provider diagnostics for server logs. Never includes the
  // API key, authorization headers, prompts or CRM payloads.
  function buildProviderDiagnostics(error, { config, round, reservation } = {}) {
    const rawMessage = error?.providerErrorMessage || error?.message || '';
    const httpStatus = error?.status ?? null;
    let billed = 'unknown';
    if (error?.unbilled === true) billed = false;
    else if (httpStatus === 200) billed = true;
    return {
      code: error?.code || 'OPENAI_API_ERROR',
      httpStatus,
      providerErrorType: error?.providerErrorType || null,
      providerErrorCode: error?.providerErrorCode || null,
      providerErrorParam: error?.providerErrorParam || null,
      providerMessage: sanitizeProviderMessage(rawMessage) || null,
      providerRequestId: error?.requestId || null,
      failureKind: error?.failureKind || null,
      retryable: Boolean(error?.retryable),
      attempts: error?.attempts ?? null,
      timeoutMs: error?.timeoutMs ?? null,
      networkError: error?.networkError || null,
      incompleteReason: error?.incompleteReason || null,
      model: config?.model || null,
      round: Number(round) || null,
      billed,
      reservation: reservation || 'NONE',
    };
  }

  function mapModelError(error) {
    if (error?.isManagerAiError) return error;
    const code = error?.code || 'OPENAI_API_ERROR';
    if (code === 'OPENAI_RATE_LIMITED') {
      return new ManagerAiError('AI_MANAGER_RATE_LIMITED', 'The AI provider is rate limiting requests. Please retry shortly.', 429, { retryable: true, retryAfterSeconds: 10 });
    }
    if (code === 'OPENAI_TIMEOUT') {
      return new ManagerAiError('AI_MANAGER_TIMEOUT', 'The AI provider timed out. Please retry.', 504, { retryable: true });
    }
    if (code === 'OPENAI_AUTH_ERROR' || code === 'OPENAI_API_KEY_MISSING') {
      return new ManagerAiError('AI_MANAGER_AUTH_ERROR', 'AI provider authentication failed. Check server configuration.', 502, { retryable: false });
    }
    if (code === 'OPENAI_REFUSAL') {
      return new ManagerAiError('AI_MANAGER_REFUSAL', 'The AI provider declined to answer this request.', 422, { retryable: false });
    }
    return new ManagerAiError('AI_MANAGER_PROVIDER_ERROR', 'The AI provider request failed. Please retry.', error?.retryable ? 503 : 502, { retryable: Boolean(error?.retryable) });
  }

  async function resolveFocusContext(input) {
    if (!deps.runtime || typeof deps.runtime.resolveContext !== 'function') {
      throw new ManagerAiError('AI_MANAGER_MISCONFIGURED', 'Manager AI context resolver is unavailable', 503);
    }
    return deps.runtime.resolveContext(input);
  }

  async function updateConversationContext(input = {}) {
    const { adminId, conversationId } = input || {};
    const ownerId = resolveAdminId(adminId);
    if (!isObjectIdString(conversationId)) {
      throw new ManagerAiError('INVALID_CONVERSATION_ID', 'Invalid conversation ID', 400);
    }
    if (!Object.prototype.hasOwnProperty.call(input, 'context') || input.context === undefined) {
      throw new ManagerAiError('INVALID_CONTEXT', 'Context is required', 400);
    }
    const conversation = await findOne(
      deps.AiManagerConversation,
      { _id: conversationId, ownerId, status: 'ACTIVE' }
    );
    if (!conversation) {
      throw new ManagerAiError('CONVERSATION_NOT_FOUND', 'Conversation not found', 404);
    }
    const resolved = await resolveFocusContext(input.context);
    const stored = toStoredContext(resolved);
    await deps.AiManagerConversation.updateOne(
      { _id: conversation._id, ownerId, status: 'ACTIVE' },
      { $set: { context: stored } }
    );
    const fresh = await findOne(
      deps.AiManagerConversation,
      { _id: conversation._id, ownerId }
    ).catch(() => null);
    const formatted = formatConversation(fresh || { ...conversation, context: stored });
    return { conversation: formatted, context: formatted.context, labels: resolved?.labels || null };
  }

  // Proposal tools are the only write-adjacent surface. Their result is split:
  // `output` goes back into the model input, the confirmation token and the
  // preview card go only to the Admin's browser via the chat response.
  async function runProposalTool({ call, actionService, ownerId, requestId, conversationId, focusContext, executedTools, proposals }) {
    if (!actionService || typeof actionService.getProposalExecutor !== 'function') {
      const payload = { error: { code: 'ACTIONS_UNAVAILABLE', message: 'Admin actions are unavailable right now. Nothing was changed.' } };
      executedTools.push({ name: call.name, ok: false, code: 'ACTIONS_UNAVAILABLE' });
      return payload;
    }
    let args = null;
    try {
      args = JSON.parse(call.arguments === '' ? '{}' : call.arguments);
    } catch (error) {
      args = null;
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      const payload = { error: { code: 'INVALID_ARGUMENTS', message: 'Action arguments must be a JSON object.' } };
      executedTools.push({ name: call.name, ok: false, code: 'INVALID_ARGUMENTS' });
      return payload;
    }
    const scoped = applyFocusToActionArgs(call.name, args, focusContext);
    if (!scoped.ok) {
      executedTools.push({ name: call.name, ok: false, code: scoped.error.code });
      return { error: scoped.error };
    }
    try {
      const executeProposal = actionService.getProposalExecutor(ownerId);
      const proposal = await executeProposal(call.name, stripNullArguments(scoped.args), {
        userId: ownerId,
        scope: MANAGER_ACTION_SCOPE,
        transport: MANAGER_TRANSPORT,
        conversationId,
        requestId,
      });
      const output = proposal?.output || null;
      if (output && output.actionId) {
        proposals.push({
          actionId: output.actionId,
          action: output.action,
          riskLevel: output.riskLevel,
          summary: output.summary,
          changes: output.changes,
          impact: output.impact,
          expiresAt: output.expiresAt,
          reused: output.reused === true,
          status: 'PENDING',
          confirmToken: proposal.confirmToken || null,
        });
      }
      executedTools.push({ name: call.name, ok: Boolean(output), code: output ? null : 'ACTION_PROPOSAL_FAILED' });
      return output || { error: { code: 'ACTION_PROPOSAL_FAILED', message: 'The change could not be prepared.' } };
    } catch (error) {
      const code = error?.code || 'ACTION_PROPOSAL_FAILED';
      executedTools.push({ name: call.name, ok: false, code });
      return {
        error: {
          code,
          message: String(error?.message || 'The change could not be prepared').slice(0, 200),
        },
      };
    }
  }

  async function chat(request = {}) {
    const { adminId, conversationId, message } = request || {};
    const requestId = typeof request?.requestId === 'string' ? request.requestId.slice(0, 64) : randomUUID();
    const contextProvided = Boolean(request) && Object.prototype.hasOwnProperty.call(request, 'context') && request.context !== undefined;
    const ownerId = resolveAdminId(adminId);
    const config = deps.getManagerConfig();
    if (!config.enabled) {
      throw new ManagerAiError('AI_MANAGER_DISABLED', 'Manager AI is disabled by configuration', 503);
    }
    if (!config.apiKey) {
      throw new ManagerAiError('OPENAI_API_KEY_MISSING', 'OpenAI API key is not configured', 503);
    }
    if (typeof message !== 'string') {
      throw new ManagerAiError('INVALID_MESSAGE', 'Message must be text', 400);
    }
    const text = message.trim();
    if (!text) {
      throw new ManagerAiError('INVALID_MESSAGE', 'Message is required', 400);
    }
    if (text.length > config.maxMessageChars) {
      throw new ManagerAiError('MESSAGE_TOO_LONG', `Message exceeds ${config.maxMessageChars} characters`, 400);
    }
    if (conversationId !== undefined && conversationId !== null && conversationId !== '' && !isObjectIdString(conversationId)) {
      throw new ManagerAiError('INVALID_CONVERSATION_ID', 'Invalid conversation ID', 400);
    }

    let prompt;
    try {
      prompt = deps.getPrompt(config.promptVersion);
    } catch (error) {
      throw new ManagerAiError('AI_MANAGER_MISCONFIGURED', 'Manager AI prompt configuration is invalid', 503);
    }
    // Write proposals are only exposed when the deployment explicitly opts in.
    const actionService = config.actionsEnabled ? resolveActionService() : null;
    let tools;
    try {
      tools = actionService
        ? deps.buildTools(deps.runtime.registry, actionService.registry)
        : deps.buildTools(deps.runtime.registry);
    } catch (error) {
      throw new ManagerAiError('AI_MANAGER_MISCONFIGURED', 'Manager AI tool catalog is unavailable', 503);
    }
    if (!Array.isArray(tools) || tools.length === 0) {
      throw new ManagerAiError('AI_MANAGER_MISCONFIGURED', 'Manager AI tool catalog is empty', 503);
    }

    // Per-admin request rate limit (shares the connector rate-limit store).
    try {
      await deps.runtime.ensureStore();
      await deps.runtime.store.limit(`manager-chat:${ownerId}`, config.requestsPerMinute);
    } catch (error) {
      if (error?.status === 429) {
        throw new ManagerAiError('AI_MANAGER_RATE_LIMITED', 'Too many Manager AI requests. Please wait a minute and try again.', 429, { retryable: true, retryAfterSeconds: 60 });
      }
      loggerError('[AI MANAGER] security store unavailable:', error?.message || error);
      throw new ManagerAiError('AI_MANAGER_UNAVAILABLE', 'Manager AI security storage is unavailable', 503, { retryable: true });
    }

    let conversation = null;
    if (conversationId) {
      conversation = await findOne(deps.AiManagerConversation, { _id: conversationId, ownerId, status: 'ACTIVE' });
      if (!conversation) {
        throw new ManagerAiError('CONVERSATION_NOT_FOUND', 'Conversation not found', 404);
      }
    }

    // Focus context: an explicit context (including null/empty to clear) is
    // resolved and persisted; otherwise an existing conversation keeps using
    // its stored focus for follow-up questions. A focus that no longer
    // resolves is cleared instead of failing the chat.
    let contextInfo = null;
    let updateStoredContext = false;
    if (contextProvided) {
      contextInfo = await resolveFocusContext(request.context);
      updateStoredContext = true;
    } else if (conversation) {
      const storedFocus = toStoredContext(conversation.context);
      if (hasContextIds(storedFocus)) {
        try {
          contextInfo = await resolveFocusContext(storedFocus);
        } catch (error) {
          if (error?.code === 'CONTEXT_NOT_FOUND' || error?.code === 'CONTEXT_MISMATCH' || error?.code === 'INVALID_CONTEXT') {
            loggerError('[AI MANAGER] stored focus context is no longer valid; clearing focus:', error?.message || error);
            contextInfo = null;
            updateStoredContext = true;
          } else {
            throw error;
          }
        }
      }
    }
    const activeStoredContext = toStoredContext(contextInfo);
    const activeContext = hasContextIds(activeStoredContext) ? contextInfo : null;
    let instructions = activeContext
      ? `${prompt.instructions}${buildManagerContextInstructions(activeContext)}`
      : prompt.instructions;

    // When proposals are live, tell the model which changes are already awaiting
    // confirmation so it cannot describe a pending action as finished work. A
    // failure here is non-fatal: the chat continues without the briefing.
    if (actionService) {
      try {
        const pendingActions = await actionService.listPendingForContext({
          adminId: ownerId,
          conversationId: conversation?._id || conversationId || null,
        });
        instructions += buildManagerActionContextInstructions(pendingActions);
      } catch (error) {
        loggerError('[AI MANAGER] pending action briefing unavailable (non-fatal):', error?.message || error);
      }
    }

    // Recent conversation history (owner-scoped) becomes model input.
    let history = [];
    if (conversation) {
      const rows = await findMany(
        deps.AiManagerMessage,
        { conversationId: conversation._id, ownerId },
        { select: 'role content createdAt', sort: { createdAt: -1, _id: -1 }, limit: config.maxHistoryMessages }
      );
      history = (Array.isArray(rows) ? rows : []).slice().reverse();
    }
    const input = history.map(row => ({
      role: row.role === 'ASSISTANT' ? 'assistant' : 'user',
      content: String(row.content || ''),
    }));
    input.push({ role: 'user', content: text });

    const nowDate = deps.now();
    const pricing = deps.getModelPricing(config.model);
    let lease;
    try {
      lease = await acquireBudgetLease(nowDate, config);
    } catch (error) {
      loggerError('[AI MANAGER] budget lease acquire failed:', error?.message || error);
      throw new ManagerAiError('AI_BUDGET_LOCK_UNAVAILABLE', 'AI budget lock is unavailable; request cancelled', 503, { retryable: true });
    }
    if (!lease.acquired) {
      if (lease.reason === 'BUDGET_LEASE_BUSY') {
        loggerError('[AI MANAGER] shared budget lease busy:', {
          reason: 'BUDGET_LEASE_BUSY',
          holderKind: lease.holderKind || 'unknown',
          holderExpiresAt: lease.holderExpiresAt || null,
          now: nowDate.toISOString(),
          retryAfterSeconds: 5,
        });
        throw new ManagerAiError('AI_BUDGET_BUSY', 'Another AI request is using the shared budget lock. Please retry shortly.', 503, { retryable: true, retryAfterSeconds: 5 });
      }
      throw new ManagerAiError('AI_BUDGET_LOCK_UNAVAILABLE', 'AI budget lock is unavailable', 503, { retryable: true });
    }

    const totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0 };
    let totalCostUsd = 0;
    let totalUsageEstimated = false;
    let toolRounds = 0;
    let modelRounds = 0;
    let finalText = '';
    let lastMeta = null;
    let lastSpend = { dayCostUsd: 0, monthCostUsd: 0 };
    const executedTools = [];
    const proposals = [];
    const maxRounds = Math.max(0, Number(config.maxToolRounds) || 0);

    try {
      while (true) {
        const isFinalRound = modelRounds >= maxRounds;
        if (modelRounds > 0) {
          let renewed = false;
          try {
            renewed = await renewBudgetLease(lease, config, deps.now());
          } catch (error) {
            loggerError('[AI MANAGER] budget lease renew failed:', error?.message || error);
          }
          if (!renewed) {
            throw new ManagerAiError('AI_BUDGET_LOCK_LOST', 'AI budget lock was lost; request cancelled', 503, { retryable: true });
          }
        }
        const requestTools = isFinalRound ? null : tools;
        const toolChoice = isFinalRound ? 'none' : 'auto';

        // Combined daily/monthly budget preflight before EVERY paid request,
        // while the shared lease is held.
        const inputChars = estimateManagerInputChars({
          instructions,
          input,
          tools: requestTools,
        });
        const projectedMaxCostUsd = aiPricing.estimateMaxRequestCostUsd({
          inputChars,
          maxOutputTokens: config.maxOutputTokens,
          pricing,
        });
        let spend;
        try {
          spend = await deps.spendService.spendSummary(deps.now());
        } catch (error) {
          loggerError('[AI MANAGER] shared spend read failed; failing closed:', error?.message || error);
          throw new ManagerAiError('AI_BUDGET_UNAVAILABLE', 'Shared AI budget could not be verified; request cancelled', 503, { retryable: true });
        }
        lastSpend = spend;
        const budget = deps.spendService.evaluateBudget({
          spend,
          projectedMaxCostUsd,
          dailyBudgetUsd: config.dailyBudgetUsd,
          monthlyBudgetUsd: config.monthlyBudgetUsd,
        });
        if (!budget.allowed) {
          throw new ManagerAiError('AI_BUDGET_EXCEEDED', 'The shared daily or monthly AI budget limit would be exceeded.', 429, {
            retryable: false,
            budget: {
              dayCostUsd: spend.dayCostUsd,
              monthCostUsd: spend.monthCostUsd,
              dailyBudgetUsd: config.dailyBudgetUsd,
              monthlyBudgetUsd: config.monthlyBudgetUsd,
              projectedMaxCostUsd,
              dailyExceeded: budget.dailyExceeded,
              monthlyExceeded: budget.monthlyExceeded,
            },
          });
        }

        let result;
        // Durably pre-charge the conservative maximum cost of this paid call
        // while the lease is held. This must succeed before the provider is
        // called so a crash, restart or later DB write failure can never
        // forget the request or allow the shared budget to be bypassed.
        let reservation;
        try {
          if (!deps.spendService || typeof deps.spendService.reserveCost !== 'function') {
            reservation = { reserved: false, reason: 'LOCK_UNAVAILABLE' };
          } else {
            reservation = await deps.spendService.reserveCost({
              costUsd: projectedMaxCostUsd,
              ownerId: lease.ownerId,
              nowDate: deps.now(),
            });
          }
        } catch (error) {
          loggerError('[AI MANAGER] budget reservation failed; failing closed:', error?.message || error);
          reservation = { reserved: false, reason: 'WRITE_FAILED' };
        }
        if (!reservation || !reservation.reserved) {
          if (reservation?.reason === 'LEASE_NOT_HELD') {
            throw new ManagerAiError('AI_BUDGET_LOCK_LOST', 'AI budget lock was lost; request cancelled', 503, { retryable: true });
          }
          throw new ManagerAiError('AI_BUDGET_LOCK_UNAVAILABLE', 'AI budget reservation is unavailable; request cancelled', 503, { retryable: true });
        }
        try {
          result = await deps.callModel({
            config,
            instructions,
            input,
            tools: requestTools,
            toolChoice,
            pricing,
          });
        } catch (error) {
          const round = modelRounds + 1;
          let usageOutcome;
          try {
            usageOutcome = await recordUsage({
              adminId: ownerId,
              conversationId: conversation?._id || null,
              config,
              prompt,
              source: error,
              nowDate: deps.now(),
              toolRounds,
              fallbackCostUsd: projectedMaxCostUsd,
              reservedCostUsd: projectedMaxCostUsd,
            });
          } catch (usageError) {
            // The reservation is deliberately retained when accounting fails closed.
            loggerError('[AI MANAGER] provider request failed:', {
              ...buildProviderDiagnostics(error, { config, round, reservation: 'RETAINED' }),
              usageError: usageError?.code || 'AI_BUDGET_ACCOUNTING_FAILED',
            });
            throw usageError;
          }
          loggerError('[AI MANAGER] provider request failed:', buildProviderDiagnostics(error, {
            config,
            round,
            reservation: usageOutcome?.reservation || 'NONE',
          }));
          throw mapModelError(error);
        }
        modelRounds += 1;
        await recordUsage({
          adminId: ownerId,
          conversationId: conversation?._id || null,
          config,
          prompt,
          source: result,
          nowDate: deps.now(),
          toolRounds,
          fallbackCostUsd: projectedMaxCostUsd,
          reservedCostUsd: projectedMaxCostUsd,
        });
        const usage = result?.usage || {};
        totalUsage.inputTokens += Math.max(0, Number(usage.inputTokens) || 0);
        totalUsage.outputTokens += Math.max(0, Number(usage.outputTokens) || 0);
        totalUsage.totalTokens += Math.max(0, Number(usage.totalTokens) || 0);
        totalUsage.cachedInputTokens += Math.max(0, Number(usage.cachedInputTokens) || 0);
        totalCostUsd += Math.max(0, Number(result?.estimatedCostUsd) || 0);
        totalUsageEstimated = totalUsageEstimated || Boolean(result?.usageEstimated);
        lastMeta = result?.aiMeta || lastMeta;

        const calls = Array.isArray(result?.toolCalls) ? result.toolCalls : [];
        if (!isFinalRound && calls.length > 0) {
          toolRounds += 1;
          for (const call of calls) {
            input.push({
              type: 'function_call',
              call_id: call.callId,
              name: call.name,
              arguments: call.arguments,
            });
            let outputPayload;
            // A read-only deployment never builds an action service, so a
            // propose_* name falls through to the existing UNKNOWN_TOOL branch.
            // That keeps the shipped contract byte-identical and never hints to
            // the model that a write surface exists elsewhere.
            if (actionService && ACTION_TOOL_NAME_SET.has(call.name)) {
              outputPayload = await runProposalTool({
                call,
                actionService,
                ownerId,
                requestId,
                conversationId: conversation?._id || null,
                focusContext: activeContext?.context || null,
                executedTools,
                proposals,
              });
            } else if (!TOOL_NAME_SET.has(call.name)) {
              outputPayload = { error: { code: 'UNKNOWN_TOOL', message: 'Only registered read-only CRM tools are available.' } };
              executedTools.push({ name: call.name, ok: false, code: 'UNKNOWN_TOOL' });
            } else {
              let args = null;
              try {
                args = JSON.parse(call.arguments === '' ? '{}' : call.arguments);
              } catch (error) {
                args = null;
              }
              if (!args || typeof args !== 'object' || Array.isArray(args)) {
                outputPayload = { error: { code: 'INVALID_ARGUMENTS', message: 'Tool arguments must be a JSON object.' } };
                executedTools.push({ name: call.name, ok: false, code: 'INVALID_ARGUMENTS' });
              } else {
                const scoped = applyFocusToToolArgs(call.name, args, activeContext?.context || null);
                if (!scoped.ok) {
                  outputPayload = { error: scoped.error };
                  executedTools.push({ name: call.name, ok: false, code: scoped.error.code });
                } else {
                  try {
                    const execute = deps.runtime.getExecutor(ownerId);
                    const toolResult = await execute(call.name, stripNullArguments(scoped.args), {
                      userId: ownerId,
                      scope: MANAGER_TOOL_SCOPE,
                      transport: MANAGER_TRANSPORT,
                    });
                    outputPayload = toolResult;
                    executedTools.push({ name: call.name, ok: true, code: null });
                  } catch (error) {
                    const code = error?.code || 'CRM_READ_FAILED';
                    outputPayload = {
                      error: {
                        code,
                        message: String(error?.message || 'CRM read unavailable').slice(0, 200),
                      },
                    };
                    executedTools.push({ name: call.name, ok: false, code });
                  }
                }
              }
            }
            input.push({
              type: 'function_call_output',
              call_id: call.callId,
              output: JSON.stringify(outputPayload),
            });
          }
          continue;
        }
        finalText = String(result?.text || '').trim();
        break;
      }
    } finally {
      await releaseBudgetLease(lease);
    }

    if (!finalText) {
      throw new ManagerAiError('AI_MANAGER_EMPTY_REPLY', 'The AI provider returned no answer. Please retry.', 502, { retryable: true });
    }

    const language = detectLanguageStyle(text);
    if (!conversation) {
      conversation = await deps.AiManagerConversation.create({
        ownerId,
        title: buildTitle(text),
        language,
        status: 'ACTIVE',
        messageCount: 0,
        lastMessageAt: null,
        lastMessagePreview: '',
        context: activeStoredContext,
      });
      // Proposals prepared during this turn were stored before the conversation
      // existed. Link them now so the conversation's action history (used to
      // rehydrate confirmation cards after a reload) includes its first cards.
      if (actionService && typeof actionService.attachConversation === 'function' && proposals.length > 0) {
        try {
          await actionService.attachConversation({
            adminId: ownerId,
            conversationId: String(conversation._id),
            actionIds: proposals.map(proposal => proposal.actionId).filter(Boolean),
          });
        } catch (error) {
          loggerError('[AI MANAGER] could not link proposals to the new conversation:', error?.message || error);
        }
      }
    }
    const userMessage = await deps.AiManagerMessage.create({
      conversationId: conversation._id,
      ownerId,
      role: 'USER',
      content: text,
      language,
      toolCalls: [],
      meta: {},
    });
    const assistantMessage = await deps.AiManagerMessage.create({
      conversationId: conversation._id,
      ownerId,
      role: 'ASSISTANT',
      content: finalText.slice(0, 8000),
      language: detectLanguageStyle(finalText),
      toolCalls: executedTools,
      meta: {
        model: lastMeta?.model || config.model,
        promptVersion: prompt.version,
        requestId: lastMeta?.requestId || null,
        latencyMs: lastMeta?.latencyMs ?? null,
        estimatedCostUsd: Number(totalCostUsd.toFixed(6)),
        inputTokens: totalUsage.inputTokens,
        outputTokens: totalUsage.outputTokens,
        toolRounds,
        // Preview cards are transcript data so the Admin can see what was
        // offered. The confirmation token is deliberately excluded: it only ever
        // travels in this one HTTP response.
        proposals: proposals.map(proposal => ({
          actionId: proposal.actionId,
          action: proposal.action,
          riskLevel: proposal.riskLevel,
          summary: proposal.summary,
          changes: proposal.changes,
          impact: proposal.impact,
          expiresAt: proposal.expiresAt,
          reused: proposal.reused,
        })),
      },
    });
    const completedAt = deps.now();
    try {
      await deps.AiManagerConversation.updateOne(
        { _id: conversation._id, ownerId },
        {
          $inc: { messageCount: 2 },
          $set: {
            language,
            lastMessageAt: completedAt,
            lastMessagePreview: finalText.slice(0, 240),
            ...(updateStoredContext ? { context: activeStoredContext } : {}),
          },
        }
      );
    } catch (error) {
      loggerError('[AI MANAGER] conversation summary update failed (non-fatal):', error?.message || error);
    }
    const freshConversation = await findOne(
      deps.AiManagerConversation,
      { _id: conversation._id, ownerId }
    ).catch(() => null);
    let finalSpend;
    try {
      finalSpend = await deps.spendService.spendSummary(deps.now());
    } catch (error) {
      loggerError('[AI MANAGER] final spend read failed:', error?.message || error);
      finalSpend = {
        dayCostUsd: lastSpend.dayCostUsd + totalCostUsd,
        monthCostUsd: lastSpend.monthCostUsd + totalCostUsd,
      };
    }

    return {
      conversation: formatConversation(freshConversation || conversation),
      userMessage: formatMessage(userMessage),
      message: formatMessage(assistantMessage),
      usage: {
        model: lastMeta?.model || config.model,
        promptVersion: prompt.version,
        rounds: modelRounds,
        toolRounds,
        inputTokens: totalUsage.inputTokens,
        outputTokens: totalUsage.outputTokens,
        estimatedCostUsd: Number(totalCostUsd.toFixed(6)),
        usageEstimated: totalUsageEstimated,
      },
      toolCalls: executedTools,
      proposals,
      budget: {
        dayCostUsd: finalSpend.dayCostUsd,
        monthCostUsd: finalSpend.monthCostUsd,
        dailyBudgetUsd: config.dailyBudgetUsd,
        monthlyBudgetUsd: config.monthlyBudgetUsd,
        remainingDailyUsd: Math.max(0, config.dailyBudgetUsd - finalSpend.dayCostUsd),
        remainingMonthlyUsd: Math.max(0, config.monthlyBudgetUsd - finalSpend.monthCostUsd),
      },
    };
  }

  return {
    getStatus,
    listConversations,
    getConversation,
    updateConversationContext,
    chat,
  };
}

const defaultService = createManagerService();

// Cheap, DB-free check used by the routes so the action endpoints can refuse
// cleanly when the deployment has not opted into write proposals.
function actionsEnabled() {
  try {
    return Boolean(getManagerConfig().actionsEnabled);
  } catch (error) {
    return false;
  }
}

module.exports = {
  ManagerAiError,
  actionsEnabled,
  createManagerService,
  formatConversation,
  formatMessage,
  getStatus: (...args) => defaultService.getStatus(...args),
  listConversations: (...args) => defaultService.listConversations(...args),
  getConversation: (...args) => defaultService.getConversation(...args),
  updateConversationContext: (...args) => defaultService.updateConversationContext(...args),
  chat: (...args) => defaultService.chat(...args),
};
