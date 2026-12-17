'use strict';

const { randomUUID } = require('crypto');
const { AiDraft, AI_DRAFT_CHANNELS, AI_DRAFT_STATUS } = require('../../models/AiDraft');
const { AiBudgetLock, BUDGET_LEASE_ID } = require('../../models/AiBudgetLock');
const { getAiConfig } = require('./aiConfig');
const aiPricing = require('./aiPricing');
const aiContextBuilder = require('./aiContextBuilder');
const { getPromptTemplate } = require('./aiPromptBuilder');
const { generateDraft, estimatePromptChars } = require('./aiOpenAIClient');

const NOTIFICATION_AI_DRAFT_READY = 'AI_DRAFT_READY';
const ENTITY_AI_DRAFT = 'AI_DRAFT';

function toIdString(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
}

function startOfUtcDay(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), 0, 0, 0, 0));
}

function startOfUtcMonth(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1, 0, 0, 0, 0));
}

function buildConversationKey(channel, conversationId) {
  return `${channel}:${toIdString(conversationId)}`;
}

function conversationIdFor(channel, draft) {
  return channel === AI_DRAFT_CHANNELS.PLAN_CHAT ? draft.inquiryId : draft.taskId;
}

async function defaultFindMainAdmins() {
  const User = require('../../models/User');
  const { isMainAdminIdentifier } = require('../../config');
  const query = User.find({
    role: 'ADMIN',
    isDeleted: { $ne: true },
    status: 'ACTIVE',
    customRole: null,
  }).select('_id identifier');
  const admins = typeof query.exec === 'function' ? await query.exec() : await query;
  if (!Array.isArray(admins)) return [];
  // Only the actual configured Main Admin account reviews AI drafts; a
  // non-main ADMIN without a custom role must not receive review notices.
  return admins.filter(admin => admin && admin.identifier && isMainAdminIdentifier(admin.identifier));
}

async function defaultCreateNotification(data) {
  const notificationService = require('../notificationService');
  return notificationService.createNotification(data);
}

async function runFindQuery(query, { sort = null, limit = null } = {}) {
  if (!query) return [];
  let current = query;
  if (sort && typeof current.sort === 'function') current = current.sort(sort);
  if (limit && typeof current.limit === 'function') current = current.limit(limit);
  if (typeof current.exec === 'function') return current.exec();
  return current;
}

async function runCountQuery(query) {
  if (typeof query === 'number') return query;
  if (query && typeof query.exec === 'function') return query.exec();
  return query ? await query : 0;
}

function usageIncrements(result) {
  const usage = result?.usage || {};
  return {
    'aiMeta.usage.inputTokens': Math.max(0, Number(usage.inputTokens) || 0),
    'aiMeta.usage.outputTokens': Math.max(0, Number(usage.outputTokens) || 0),
    'aiMeta.usage.totalTokens': Math.max(0, Number(usage.totalTokens) || 0),
    'aiMeta.usage.cachedInputTokens': Math.max(0, Number(usage.cachedInputTokens) || 0),
    'aiMeta.estimatedCostUsd': Math.max(0, Number(result?.estimatedCostUsd) || 0),
  };
}

function usageAvailable(result) {
  return Boolean(result && result.usage && Number(result.usage.totalTokens) > 0);
}

function errorPatch(error, fallbackCode = 'AI_GENERATION_FAILED') {
  return {
    code: error?.code || fallbackCode,
    message: String(error?.message || 'AI draft generation failed').slice(0, 500),
    retryable: typeof error?.retryable === 'boolean' ? error.retryable : true,
  };
}

function createAiDraftService(overrides = {}) {
  const deps = {
    AiDraft: overrides.AiDraft || AiDraft,
    AiBudgetLock: overrides.AiBudgetLock || AiBudgetLock,
    getAiConfig: overrides.getAiConfig || (() => getAiConfig()),
    buildContext: overrides.buildContext || aiContextBuilder.buildContext,
    checkConversationState: overrides.checkConversationState || aiContextBuilder.checkConversationState,
    getPromptTemplate: overrides.getPromptTemplate || getPromptTemplate,
    generateDraft: overrides.generateDraft || generateDraft,
    getModelPricing: overrides.getModelPricing || (model => aiPricing.getModelPricing(model)),
    findMainAdmins: overrides.findMainAdmins || defaultFindMainAdmins,
    createNotification: overrides.createNotification || defaultCreateNotification,
    notificationTypes: overrides.notificationTypes || { AI_DRAFT_READY: NOTIFICATION_AI_DRAFT_READY },
    entityTypes: overrides.entityTypes || { AI_DRAFT: ENTITY_AI_DRAFT },
    logger: overrides.logger || console,
    now: overrides.now || (() => new Date()),
  };

  function loggerError(...args) {
    try {
      deps.logger.error(...args);
    } catch (error) {
      // Logging must never break a request or worker pass.
    }
  }

  function terminalDecisionForState(state) {
    if (state === 'ADMIN_ALREADY_REPLIED') {
      return {
        status: AI_DRAFT_STATUS.SUPERSEDED,
        reason: 'ADMIN_REPLIED',
        event: 'DRAFT_SUPERSEDED_ADMIN_REPLIED',
        message: 'An Admin already replied before generation',
      };
    }
    if (state === 'NEWER_CLIENT_MESSAGE') {
      return {
        status: AI_DRAFT_STATUS.SUPERSEDED,
        reason: 'NEWER_CLIENT_MESSAGE',
        event: 'DRAFT_SUPERSEDED_NEWER_MESSAGE',
        message: 'A newer client message superseded this draft',
      };
    }
    return {
      status: AI_DRAFT_STATUS.SKIPPED,
      reason: state || 'CONTEXT_UNAVAILABLE',
      event: 'GENERATION_SKIPPED',
      message: `Draft generation skipped: ${state || 'CONTEXT_UNAVAILABLE'}`,
    };
  }

  async function markTerminalWithoutGeneration(draft, decision, config, nowDate) {
    const set = {
      status: decision.status,
      supersededReason: decision.reason || null,
      error: {
        code: decision.reason || 'GENERATION_SKIPPED',
        message: String(decision.message || decision.reason || 'Draft skipped').slice(0, 500),
        retryable: false,
      },
    };
    await deps.AiDraft.updateOne(
      { _id: draft._id, status: AI_DRAFT_STATUS.GENERATING },
      {
        $set: set,
        $unset: { lockedAt: 1, activeQueueKey: 1 },
        $push: {
          auditEvents: {
            type: decision.event || 'GENERATION_SKIPPED',
            at: nowDate,
            actorId: null,
            meta: {
              reason: decision.reason || null,
              status: decision.status,
              contextRetentionDays: config.contextRetentionDays,
            },
          },
        },
      }
    );
  }

  async function spendSummary(nowDate) {
    const dayStart = startOfUtcDay(nowDate);
    const monthStart = startOfUtcMonth(nowDate);
    const rows = await deps.AiDraft.aggregate([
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
    ]);
    const row = Array.isArray(rows) && rows[0] ? rows[0] : {};
    return {
      dayCostUsd: Math.max(0, Number(row.dayCostUsd) || 0),
      monthCostUsd: Math.max(0, Number(row.monthCostUsd) || 0),
      dayStart,
      monthStart,
    };
  }

  function buildBudgetLeaseOwnerId() {
    return `ai-worker:${randomUUID()}`;
  }

  /**
   * Acquires the global paid-request lease. MongoDB's atomic single-document
   * update allows exactly one worker to hold this lease, so only that worker
   * can run budget preflight and call OpenAI. Expired leases from crashed
   * workers are taken over atomically.
   */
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
      if (error && error.code === 11000) return { acquired: false, reason: 'BUDGET_LEASE_BUSY' };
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
      loggerError('[AI ASSISTANT] budget lease release failed (non-fatal):', error?.message || error);
    }
  }

  async function notifyReviewers(draft) {
    let admins = [];
    try {
      admins = await deps.findMainAdmins();
    } catch (error) {
      loggerError('[AI ASSISTANT] reviewer lookup failed (non-fatal):', error?.message || error);
      return 0;
    }
    let notified = 0;
    for (const admin of admins || []) {
      const recipientId = admin?._id || admin;
      if (!recipientId) continue;
      try {
        await deps.createNotification({
          recipientId,
          type: deps.notificationTypes.AI_DRAFT_READY || NOTIFICATION_AI_DRAFT_READY,
          title: 'AI draft ready for review',
          message: `A new ${draft.channel === AI_DRAFT_CHANNELS.PLAN_CHAT ? 'Plan Chat' : 'Task Chat'} draft is waiting for Main Admin review.`,
          relatedEntity: {
            entityType: deps.entityTypes.AI_DRAFT || ENTITY_AI_DRAFT,
            entityId: draft._id,
          },
          notifyByEmail: false,
          notifyByPush: true,
          pushUrl: `/ai-inbox?draftId=${toIdString(draft._id)}`,
        });
        notified += 1;
      } catch (error) {
        loggerError('[AI ASSISTANT] reviewer notification failed (non-fatal):', error?.message || error);
      }
    }
    return notified;
  }

  async function expireContextSnapshots(nowDate = deps.now()) {
    const query = {
      contextSnapshot: { $ne: null },
      contextExpiresAt: { $lte: nowDate },
    };
    const update = {
      $set: { contextSnapshot: null },
      $push: {
        auditEvents: {
          type: 'CONTEXT_SNAPSHOT_EXPIRED',
          at: nowDate,
          actorId: null,
          meta: { reason: 'RETENTION_EXPIRED' },
        },
      },
    };
    if (typeof deps.AiDraft.updateMany !== 'function') return 0;
    const result = await deps.AiDraft.updateMany(query, update);
    return Number(result?.modifiedCount) || 0;
  }

  async function recoverStaleLocks(nowDate, config) {
    const threshold = new Date(nowDate.getTime() - config.staleLockMs);
    const stale = await runFindQuery(
      deps.AiDraft.find({ status: AI_DRAFT_STATUS.GENERATING, lockedAt: { $lte: threshold } }),
      { limit: config.maxJobsPerRun }
    );
    let recovered = 0;
    for (const draft of stale || []) {
      const attempts = Number(draft.attempts) || 0;
      const maxAttempts = Math.max(1, Number(draft.maxAttempts) || config.maxJobAttempts);
      if (attempts >= maxAttempts) {
        const failed = await deps.AiDraft.updateOne(
          { _id: draft._id, status: AI_DRAFT_STATUS.GENERATING },
          {
            $set: {
              status: AI_DRAFT_STATUS.GENERATION_FAILED,
              lockedAt: null,
              error: {
                code: 'STALE_GENERATION_LOCK',
                message: 'Generation lock expired after maximum attempts',
                retryable: false,
              },
            },
            $unset: { activeQueueKey: 1 },
            $push: {
              auditEvents: {
                type: 'GENERATION_FAILED_STALE_LOCK',
                at: nowDate,
                actorId: null,
                meta: { attempts },
              },
            },
          }
        );
        if (Number(failed?.modifiedCount) > 0) recovered += 1;
        continue;
      }
      try {
        const requeued = await deps.AiDraft.updateOne(
          { _id: draft._id, status: AI_DRAFT_STATUS.GENERATING },
          {
            $set: {
              status: AI_DRAFT_STATUS.PENDING_GENERATION,
              // Restore queue ownership so the cleared queue key cannot allow
              // a second pending draft for the same conversation.
              activeQueueKey: draft.conversationKey,
              lockedAt: null,
              nextAttemptAt: nowDate,
            },
            $push: {
              auditEvents: {
                type: 'STALE_GENERATION_RECOVERED',
                at: nowDate,
                actorId: null,
                meta: { attempts },
              },
            },
          }
        );
        if (Number(requeued?.modifiedCount) > 0) recovered += 1;
      } catch (error) {
        if (!error || error.code !== 11000) throw error;
        // A newer pending draft already owns this conversation's queue key.
        // Keep the stale draft as permanent history and let the newer one run.
        const superseded = await deps.AiDraft.updateOne(
          { _id: draft._id, status: AI_DRAFT_STATUS.GENERATING },
          {
            $set: {
              status: AI_DRAFT_STATUS.SUPERSEDED,
              supersededReason: 'NEWER_DRAFT_PENDING',
              lockedAt: null,
              error: {
                code: 'NEWER_DRAFT_PENDING',
                message: 'A newer queued draft owns this conversation',
                retryable: false,
              },
            },
            $unset: { activeQueueKey: 1 },
            $push: {
              auditEvents: {
                type: 'STALE_GENERATION_SUPERSEDED',
                at: nowDate,
                actorId: null,
                meta: { attempts },
              },
            },
          }
        );
        if (Number(superseded?.modifiedCount) > 0) recovered += 1;
      }
    }
    return recovered;
  }

  async function onClientMessage(input = {}) {
    const channel = input.channel;
    const sender = input.sender || 'CLIENT';
    if (sender !== 'CLIENT') {
      return { enqueued: false, reason: 'ADMIN_MESSAGE_IGNORED' };
    }
    if (!Object.values(AI_DRAFT_CHANNELS).includes(channel)) {
      return { enqueued: false, reason: 'INVALID_CHANNEL' };
    }
    const clientId = input.clientId;
    const sourceMessageId = input.sourceMessageId;
    const conversationId = channel === AI_DRAFT_CHANNELS.PLAN_CHAT ? input.inquiryId : input.taskId;
    if (!clientId || !sourceMessageId || !conversationId) {
      return { enqueued: false, reason: 'INVALID_MESSAGE_REFERENCE' };
    }
    const text = String(input.text || '').trim().slice(0, 2000);
    if (!text || text === '[Image]' || text === '[Image attachment]') {
      return { enqueued: false, reason: 'NO_TEXT_CONTENT' };
    }

    const config = deps.getAiConfig();
    if (!config.enabled) return { enqueued: false, reason: 'DISABLED' };
    if (!config.apiKey) return { enqueued: false, reason: 'MISSING_API_KEY' };

    const nowDate = deps.now();
    const dayStart = startOfUtcDay(nowDate);
    const recentCount = await runCountQuery(deps.AiDraft.countDocuments({
      clientId,
      createdAt: { $gte: dayStart },
      status: { $nin: [AI_DRAFT_STATUS.SKIPPED, AI_DRAFT_STATUS.SUPERSEDED] },
    }));
    if (Number(recentCount) >= config.maxDraftsPerClientPerDay) {
      return { enqueued: false, reason: 'CLIENT_DAILY_DRAFT_LIMIT' };
    }

    const duplicate = await deps.AiDraft.findOne({
      channel,
      $or: [
        { sourceMessageId },
        { triggerMessageIds: sourceMessageId },
      ],
    });
    if (duplicate) {
      return { enqueued: false, duplicate: true, draft: duplicate };
    }

    const conversationKey = buildConversationKey(channel, conversationId);
    const dueAt = new Date(nowDate.getTime() + config.generationDelayMs);
    const coalesceFilter = {
      channel,
      conversationKey,
      status: AI_DRAFT_STATUS.PENDING_GENERATION,
      triggerMessageIds: { $ne: sourceMessageId },
    };
    const coalesceUpdate = {
      $addToSet: {
        triggerMessageIds: sourceMessageId,
        coalescedMessageIds: sourceMessageId,
      },
      $set: {
        latestClientMessageId: sourceMessageId,
        latestClientMessageText: text,
        sourceSenderId: clientId,
        nextAttemptAt: dueAt,
        lastClientMessageAt: nowDate,
      },
      $inc: { clientMessageCount: 1 },
      $push: {
        auditEvents: {
          type: 'COALESCED_CLIENT_MESSAGE',
          at: nowDate,
          actorId: null,
          meta: {
            messageId: toIdString(sourceMessageId),
            debounceMs: config.generationDelayMs,
          },
        },
      },
    };

    let coalesced = null;
    if (typeof deps.AiDraft.findOneAndUpdate === 'function') {
      coalesced = await deps.AiDraft.findOneAndUpdate(coalesceFilter, coalesceUpdate, { new: true });
    }
    if (coalesced) {
      return { enqueued: true, coalesced: true, draft: coalesced };
    }

    const draftData = {
      channel,
      conversationKey,
      activeQueueKey: conversationKey,
      clientId,
      inquiryId: channel === AI_DRAFT_CHANNELS.PLAN_CHAT ? input.inquiryId : null,
      taskId: channel === AI_DRAFT_CHANNELS.TASK_CHAT ? input.taskId : null,
      planId: input.planId || null,
      sourceMessageId,
      sourceSenderId: clientId,
      sourceMessageText: text,
      latestClientMessageId: sourceMessageId,
      latestClientMessageText: text,
      triggerMessageIds: [sourceMessageId],
      coalescedMessageIds: [],
      clientMessageCount: 1,
      lastClientMessageAt: nowDate,
      status: AI_DRAFT_STATUS.PENDING_GENERATION,
      attempts: 0,
      maxAttempts: config.maxJobAttempts,
      nextAttemptAt: dueAt,
      contextRetentionDays: config.contextRetentionDays,
      auditEvents: [{
        type: 'QUEUED_FOR_GENERATION',
        at: nowDate,
        actorId: null,
        meta: {
          channel,
          debounceMs: config.generationDelayMs,
          coalesced: false,
        },
      }],
    };

    try {
      const draft = await deps.AiDraft.create(draftData);
      return { enqueued: true, coalesced: false, created: true, draft };
    } catch (error) {
      if (!error || error.code !== 11000) throw error;
      const raced = await deps.AiDraft.findOne({
        channel,
        $or: [
          { sourceMessageId },
          { triggerMessageIds: sourceMessageId },
        ],
      });
      if (raced) return { enqueued: false, duplicate: true, draft: raced };
      if (typeof deps.AiDraft.findOneAndUpdate === 'function') {
        const racedCoalesce = await deps.AiDraft.findOneAndUpdate(coalesceFilter, coalesceUpdate, { new: true });
        if (racedCoalesce) return { enqueued: true, coalesced: true, draft: racedCoalesce };
      }
      return { enqueued: false, reason: 'DUPLICATE_QUEUE_CONFLICT' };
    }
  }

  function notifyClientMessage(payload) {
    setImmediate(() => {
      try {
        Promise.resolve(onClientMessage(payload)).catch(error => {
          loggerError('[AI ASSISTANT] enqueue failed (non-fatal):', error?.message || error);
        });
      } catch (error) {
        loggerError('[AI ASSISTANT] enqueue hook failed (non-fatal):', error?.message || error);
      }
    });
  }

  async function accountUsageAfterStatusChange(draft, result, nowDate, auditType) {
    if (!usageAvailable(result)) return;
    await deps.AiDraft.updateOne(
      { _id: draft._id },
      {
        $inc: usageIncrements(result),
        $set: {
          'aiMeta.usage.estimated': Boolean(result.usageEstimated),
          'aiMeta.model': result.aiMeta?.model || null,
          'aiMeta.promptVersion': result.aiMeta?.promptVersion || null,
          'aiMeta.requestId': result.aiMeta?.requestId || null,
          'aiMeta.latencyMs': result.aiMeta?.latencyMs ?? null,
          'aiMeta.finishReason': result.aiMeta?.finishReason || null,
          'aiMeta.generatedAt': nowDate,
        },
        $push: {
          auditEvents: {
            type: auditType,
            at: nowDate,
            actorId: null,
            meta: {
              inputTokens: Number(result.usage.inputTokens) || 0,
              outputTokens: Number(result.usage.outputTokens) || 0,
              estimatedCostUsd: Number(result.estimatedCostUsd) || 0,
            },
          },
        },
      }
    );
  }

  async function handleGenerationFailure(draft, error, config, nowDate, contextForAudit = null) {
    const attempts = Number(draft.attempts) || 0;
    const maxAttempts = Math.max(1, Number(draft.maxAttempts) || config.maxJobAttempts);
    const retryable = typeof error?.retryable === 'boolean' ? error.retryable : true;
    const patch = errorPatch(error);
    const failureResult = {
      usage: error?.usage || null,
      estimatedCostUsd: Number(error?.estimatedCostUsd) || 0,
      usageEstimated: Boolean(error?.usageEstimated),
      aiMeta: error?.aiMeta || null,
    };
    const hasUsage = usageAvailable(failureResult);
    const usageSet = hasUsage ? {
      $inc: usageIncrements(failureResult),
      $set: {
        'aiMeta.usage.estimated': Boolean(failureResult.usageEstimated),
        'aiMeta.model': failureResult.aiMeta?.model || config.model,
        'aiMeta.promptVersion': config.promptVersion,
        'aiMeta.requestId': failureResult.aiMeta?.requestId || null,
        'aiMeta.latencyMs': failureResult.aiMeta?.latencyMs ?? null,
        'aiMeta.finishReason': failureResult.aiMeta?.finishReason || null,
        'aiMeta.generatedAt': nowDate,
      },
    } : {};

    if (retryable && attempts < maxAttempts) {
      const retryDelayMs = Math.min(30000, Math.max(0, config.retryBaseDelayMs) * (2 ** Math.max(0, attempts - 1)));
      const nextAttemptAt = new Date(nowDate.getTime() + retryDelayMs);
      try {
        const retryResult = await deps.AiDraft.updateOne(
          { _id: draft._id, status: AI_DRAFT_STATUS.GENERATING },
          {
            ...usageSet,
            $set: {
              ...(usageSet.$set || {}),
              status: AI_DRAFT_STATUS.PENDING_GENERATION,
              activeQueueKey: draft.conversationKey,
              lockedAt: null,
              nextAttemptAt,
              error: { ...patch, retryable: true },
            },
            $push: {
              auditEvents: {
                type: 'GENERATION_RETRY_SCHEDULED',
                at: nowDate,
                actorId: null,
                meta: { attempts, code: patch.code, retryInMs: retryDelayMs },
              },
            },
          }
        );
        if (Number(retryResult?.modifiedCount) === 0) {
          await accountUsageAfterStatusChange(draft, failureResult, nowDate, 'GENERATION_FAILED_AFTER_STATUS_CHANGE');
        }
        return { status: 'PENDING_GENERATION', retryScheduled: true };
      } catch (retryError) {
        if (retryError?.code !== 11000) throw retryError;
        // A newer pending draft owns the conversation queue. Keep this draft's
        // failure/usage as permanent history and let the newer draft proceed.
        await deps.AiDraft.updateOne(
          { _id: draft._id, status: AI_DRAFT_STATUS.GENERATING },
          {
            ...usageSet,
            $set: {
              ...(usageSet.$set || {}),
              status: AI_DRAFT_STATUS.SUPERSEDED,
              supersededReason: 'NEWER_DRAFT_PENDING',
              lockedAt: null,
              error: { ...patch, retryable: true },
            },
            $unset: { activeQueueKey: 1 },
            $push: {
              auditEvents: {
                type: 'GENERATION_RETRY_SUPERSEDED',
                at: nowDate,
                actorId: null,
                meta: { attempts, code: patch.code },
              },
            },
          }
        );
        return { status: AI_DRAFT_STATUS.SUPERSEDED, retryScheduled: false };
      }
    }

    const failed = await deps.AiDraft.updateOne(
      { _id: draft._id, status: AI_DRAFT_STATUS.GENERATING },
      {
        ...usageSet,
        $set: {
          ...(usageSet.$set || {}),
          status: AI_DRAFT_STATUS.GENERATION_FAILED,
          lockedAt: null,
          error: { ...patch, retryable: false },
        },
        $unset: { activeQueueKey: 1 },
        $push: {
          auditEvents: {
            type: 'GENERATION_FAILED',
            at: nowDate,
            actorId: null,
            meta: {
              attempts,
              code: patch.code,
              retryable: false,
              contextAvailable: Boolean(contextForAudit),
            },
          },
        },
      }
    );
    if (Number(failed?.modifiedCount) === 0) {
      await accountUsageAfterStatusChange(draft, failureResult, nowDate, 'GENERATION_FAILED_AFTER_STATUS_CHANGE');
    }
    return { status: AI_DRAFT_STATUS.GENERATION_FAILED, retryScheduled: false };
  }

  async function processClaimedDraft(draft, config, nowDate) {
    const pricing = deps.getModelPricing(config.model);
    const targetClientMessageId = draft.latestClientMessageId;
    let contextResult;
    try {
      contextResult = await deps.buildContext({ draft, config });
    } catch (error) {
      return handleGenerationFailure(draft, error, config, nowDate);
    }
    if (!contextResult || !contextResult.ok) {
      const decision = terminalDecisionForState(contextResult?.reason);
      await markTerminalWithoutGeneration(draft, decision, config, nowDate);
      return { status: decision.status, reason: decision.reason };
    }
    const context = contextResult.context;

    let template;
    try {
      template = deps.getPromptTemplate(config.promptVersion);
    } catch (error) {
      return handleGenerationFailure(draft, error, config, nowDate, context);
    }

    // Hard budget preflight before every API request. The projected maximum
    // uses a deliberately conservative token upper bound and is evaluated
    // while the global budget lease is held, so concurrent workers cannot
    // both authorize against the same remaining budget.
    const previewInput = template.buildInput(context);
    const estimatedMaxCostUsd = aiPricing.estimateMaxRequestCostUsd({
      inputChars: estimatePromptChars(template, previewInput),
      maxOutputTokens: config.maxOutputTokens,
      pricing,
    });
    const spend = await spendSummary(nowDate);
    const dailyExceeded = spend.dayCostUsd + estimatedMaxCostUsd > config.dailyBudgetUsd + 1e-9;
    const monthlyExceeded = spend.monthCostUsd + estimatedMaxCostUsd > config.monthlyBudgetUsd + 1e-9;
    if (dailyExceeded || monthlyExceeded) {
      const decision = {
        status: AI_DRAFT_STATUS.BUDGET_SKIPPED,
        reason: 'BUDGET_LIMIT',
        event: 'BUDGET_SKIPPED',
        message: 'AI draft skipped because the daily or monthly budget cap would be exceeded',
      };
      await markTerminalWithoutGeneration(draft, decision, config, nowDate);
      return { status: decision.status, reason: decision.reason };
    }

    // Re-check immediately before the paid request in case an Admin replied or
    // a newer client message arrived while context/budget was being prepared.
    try {
      const preCallState = await deps.checkConversationState({
        draft,
        expectedLatestClientMessageId: targetClientMessageId,
      });
      if (!preCallState.ok) {
        const decision = terminalDecisionForState(preCallState.state);
        await markTerminalWithoutGeneration(draft, decision, config, nowDate);
        return { status: decision.status, reason: decision.reason };
      }
    } catch (error) {
      return handleGenerationFailure(draft, error, config, nowDate, context);
    }

    let result;
    try {
      result = await deps.generateDraft({ config, template, context, pricing });
    } catch (error) {
      return handleGenerationFailure(draft, error, config, nowDate, context);
    }

    // Post-generation stale check: an Admin reply or newer client message may
    // have arrived while the API call was in flight. Cost/usage is retained.
    let postState = { ok: true };
    try {
      postState = await deps.checkConversationState({
        draft,
        expectedLatestClientMessageId: targetClientMessageId,
      });
    } catch (error) {
      postState = { ok: false, state: 'STATE_CHECK_FAILED' };
    }

    const aiMetaSet = {
      'aiMeta.model': result.aiMeta?.model || config.model,
      'aiMeta.promptVersion': template.version,
      'aiMeta.requestId': result.aiMeta?.requestId || null,
      'aiMeta.latencyMs': result.aiMeta?.latencyMs ?? null,
      'aiMeta.finishReason': result.aiMeta?.finishReason || 'completed',
      'aiMeta.usage.estimated': Boolean(result.usageEstimated),
      'aiMeta.generatedAt': nowDate,
    };
    const outputSet = {
      draftText: result.output.draftReply,
      language: result.output.language,
      confidence: result.output.confidence,
      needsHuman: result.output.needsHuman,
      flags: result.output.flags,
    };
    const auditMeta = {
      inputTokens: Number(result.usage?.inputTokens) || 0,
      outputTokens: Number(result.usage?.outputTokens) || 0,
      estimatedCostUsd: Number(result.estimatedCostUsd) || 0,
      language: result.output.language,
      needsHuman: result.output.needsHuman,
    };

    if (!postState.ok) {
      const decision = terminalDecisionForState(postState.state);
      const updated = await deps.AiDraft.findOneAndUpdate(
        { _id: draft._id, status: AI_DRAFT_STATUS.GENERATING },
        {
          $inc: usageIncrements(result),
          $set: {
            ...aiMetaSet,
            ...outputSet,
            status: decision.status,
            supersededReason: decision.reason || null,
            error: {
              code: decision.reason || postState.state,
              message: decision.message,
              retryable: false,
            },
            contextSnapshot: null,
            contextExpiresAt: null,
          },
          $unset: { lockedAt: 1, activeQueueKey: 1 },
          $push: {
            auditEvents: {
              type: 'DRAFT_GENERATED_BUT_SUPERSEDED',
              at: nowDate,
              actorId: null,
              meta: { ...auditMeta, reason: decision.reason || postState.state },
            },
          },
        },
        { new: true }
      );
      if (!updated) {
        await accountUsageAfterStatusChange(draft, result, nowDate, 'DRAFT_GENERATED_AFTER_STATUS_CHANGE');
      }
      return { status: decision.status, reason: decision.reason || postState.state, notified: 0 };
    }

    const retentionDays = Number(config.contextRetentionDays) || 0;
    const storeContext = retentionDays > 0;
    const contextExpiresAt = storeContext
      ? new Date(nowDate.getTime() + retentionDays * 24 * 60 * 60 * 1000)
      : null;

    const updated = await deps.AiDraft.findOneAndUpdate(
      { _id: draft._id, status: AI_DRAFT_STATUS.GENERATING },
      {
        $inc: usageIncrements(result),
        $set: {
          ...aiMetaSet,
          ...outputSet,
          status: AI_DRAFT_STATUS.PENDING_REVIEW,
          supersededReason: null,
          error: { code: null, message: null, retryable: null },
          contextRetentionDays: retentionDays,
          contextSnapshot: storeContext ? context : null,
          contextExpiresAt,
          review: {
            reviewerId: null,
            decision: 'PENDING',
            note: null,
            reviewedAt: null,
          },
        },
        $unset: { lockedAt: 1, activeQueueKey: 1 },
        $push: {
          auditEvents: {
            type: 'DRAFT_READY_FOR_REVIEW',
            at: nowDate,
            actorId: null,
            meta: auditMeta,
          },
        },
      },
      { new: true }
    );

    if (!updated) {
      await accountUsageAfterStatusChange(draft, result, nowDate, 'DRAFT_GENERATED_AFTER_STATUS_CHANGE');
      return { status: AI_DRAFT_STATUS.SUPERSEDED, notified: 0 };
    }

    const notified = await notifyReviewers(updated);
    return { status: AI_DRAFT_STATUS.PENDING_REVIEW, notified, draftId: updated._id };
  }

  async function runOnce(options = {}) {
    const config = deps.getAiConfig();
    if (!config.enabled) return { skipped: 'DISABLED', processed: 0 };
    if (!config.apiKey) return { skipped: 'MISSING_API_KEY', processed: 0 };
    const nowDate = options.now instanceof Date ? options.now : deps.now();

    const expiredSnapshots = await expireContextSnapshots(nowDate);
    const recovered = await recoverStaleLocks(nowDate, config);

    const summary = {
      processed: 0,
      ready: 0,
      superseded: 0,
      skipped: 0,
      failed: 0,
      budgetSkipped: 0,
      retriesScheduled: 0,
      recovered,
      expiredSnapshots,
      leaseBusy: false,
    };

    // Only one backend worker may run paid generation at a time. The lease is
    // acquired before reading budget spend and released after all usage/cost
    // writes for this run, which makes the daily/monthly hard caps exact even
    // with multiple worker instances.
    const lease = await acquireBudgetLease(nowDate, config);
    if (!lease.acquired) {
      if (lease.reason !== 'BUDGET_LEASE_BUSY') {
        loggerError('[AI ASSISTANT] budget lease unavailable (non-fatal):', lease.reason || 'unknown');
      }
      summary.leaseBusy = lease.reason === 'BUDGET_LEASE_BUSY';
      return summary;
    }

    try {
      const due = await runFindQuery(
        deps.AiDraft.find({
          status: AI_DRAFT_STATUS.PENDING_GENERATION,
          nextAttemptAt: { $lte: nowDate },
        }),
        { sort: { nextAttemptAt: 1, createdAt: 1 }, limit: config.maxJobsPerRun }
      );

      let iteration = 0;
      for (const draft of due || []) {
        iteration += 1;
        if (iteration > 1) {
          // Extend the lease before every additional paid request using the
          // real clock so a long run never outlives its own lease.
          const renewed = await renewBudgetLease(lease, config, deps.now());
          if (!renewed) {
            loggerError('[AI ASSISTANT] budget lease lost before next draft');
            break;
          }
        }

        const claimed = await deps.AiDraft.findOneAndUpdate(
          {
            _id: draft._id,
            status: AI_DRAFT_STATUS.PENDING_GENERATION,
            nextAttemptAt: { $lte: nowDate },
          },
          {
            $set: {
              status: AI_DRAFT_STATUS.GENERATING,
              lockedAt: nowDate,
              lastAttemptAt: nowDate,
            },
            $unset: { activeQueueKey: 1 },
            $inc: { attempts: 1 },
            $push: {
              auditEvents: {
                type: 'GENERATION_STARTED',
                at: nowDate,
                actorId: null,
                meta: { attempt: (Number(draft.attempts) || 0) + 1 },
              },
            },
          },
          { new: true }
        );
        if (!claimed) continue;
        summary.processed += 1;
        let outcome;
        try {
          outcome = await processClaimedDraft(claimed, config, nowDate);
        } catch (error) {
          loggerError('[AI ASSISTANT] draft processing error (non-fatal):', error?.message || error);
          try {
            outcome = await handleGenerationFailure(claimed, error, config, nowDate);
          } catch (failureError) {
            loggerError('[AI ASSISTANT] failure bookkeeping error (non-fatal):', failureError?.message || failureError);
            outcome = { status: AI_DRAFT_STATUS.GENERATION_FAILED };
          }
        }
        switch (outcome.status) {
          case AI_DRAFT_STATUS.PENDING_REVIEW: summary.ready += 1; break;
          case AI_DRAFT_STATUS.SUPERSEDED: summary.superseded += 1; break;
          case AI_DRAFT_STATUS.BUDGET_SKIPPED: summary.budgetSkipped += 1; break;
          case AI_DRAFT_STATUS.SKIPPED: summary.skipped += 1; break;
          case AI_DRAFT_STATUS.PENDING_GENERATION:
            if (outcome.retryScheduled) summary.retriesScheduled += 1;
            break;
          default: summary.failed += 1; break;
        }
      }
    } finally {
      await releaseBudgetLease(lease);
    }
    return summary;
  }

  async function onAdminReply(input = {}) {
    const config = deps.getAiConfig();
    if (!config.enabled) return { updated: 0, reason: 'DISABLED' };
    const channel = input.channel;
    if (!Object.values(AI_DRAFT_CHANNELS).includes(channel)) {
      return { updated: 0, reason: 'INVALID_CHANNEL' };
    }
    const conversationId = channel === AI_DRAFT_CHANNELS.PLAN_CHAT ? input.inquiryId : input.taskId;
    if (!conversationId) return { updated: 0, reason: 'INVALID_CONVERSATION' };
    const conversationKey = buildConversationKey(channel, conversationId);
    const nowDate = deps.now();
    if (typeof deps.AiDraft.updateMany !== 'function') return { updated: 0 };
    const result = await deps.AiDraft.updateMany(
      {
        conversationKey,
        status: {
          $in: [
            AI_DRAFT_STATUS.PENDING_GENERATION,
            AI_DRAFT_STATUS.GENERATING,
            AI_DRAFT_STATUS.PENDING_REVIEW,
          ],
        },
      },
      {
        $set: {
          status: AI_DRAFT_STATUS.SUPERSEDED,
          supersededReason: 'ADMIN_REPLIED',
          error: {
            code: 'ADMIN_ALREADY_REPLIED',
            message: 'An Admin replied manually before this draft was delivered',
            retryable: false,
          },
        },
        $unset: { lockedAt: 1, activeQueueKey: 1 },
        $push: {
          auditEvents: {
            type: 'SUPERSEDED_ADMIN_REPLIED',
            at: nowDate,
            actorId: input.adminId || null,
            meta: { channel },
          },
        },
      }
    );
    return { updated: Number(result?.modifiedCount) || 0 };
  }

  return {
    onClientMessage,
    notifyClientMessage,
    onAdminReply,
    runOnce,
    expireContextSnapshots,
    spendSummary,
    notifyReviewers,
  };
}

const defaultService = createAiDraftService();

module.exports = {
  createAiDraftService,
  buildConversationKey,
  startOfUtcDay,
  startOfUtcMonth,
  conversationIdFor,
  onClientMessage: (...args) => defaultService.onClientMessage(...args),
  notifyClientMessage: (...args) => defaultService.notifyClientMessage(...args),
  onAdminReply: (...args) => defaultService.onAdminReply(...args),
  runOnce: (...args) => defaultService.runOnce(...args),
  expireContextSnapshots: (...args) => defaultService.expireContextSnapshots(...args),
  spendSummary: (...args) => defaultService.spendSummary(...args),
  notifyReviewers: (...args) => defaultService.notifyReviewers(...args),
};

