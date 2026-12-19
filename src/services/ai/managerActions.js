'use strict';

// =============================================================================
// Manager AI action confirmation service.
//
// This is the ONLY code path in Manager AI that can change CRM data, and it is
// reachable only from an explicit authenticated confirm request carrying the
// one-time token returned when the proposal was created. The model has no route
// to it and no way to fabricate a token.
//
// Order of operations for every confirmation:
//   1. re-verify the live Main Admin account,
//   2. atomically claim the PENDING action (owner + token + unexpired),
//   3. re-validate the stored arguments against the action schema,
//   4. run the extracted CRM business operation,
//   5. record exactly what the CRM returned, never what was intended.
// =============================================================================

const { randomUUID } = require('node:crypto');
const { AiManagerAction } = require('../../models/AiManagerAction');
const { crmError, createMainAdminPolicy } = require('../crmTools/policy');
const { createActionRegistry, createActionExecutor } = require('../crmTools/actionRegistry');
const { ACTION_TTL_MS, createActionStore, formatAction } = require('../crmTools/actionStore');
const { isMainAdminAccountRecord } = require('../../middleware/authorization');

// An EXECUTING document older than this means the process died mid-operation.
// The outcome is genuinely unknown, so it is reported as unknown rather than
// silently retried or optimistically marked as success.
const STALE_EXECUTION_MS = 5 * 60 * 1000;
const QUERY_MAX_TIME_MS = 3000;
const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;

function toIdString(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
}

function createManagerActionService(overrides = {}) {
  const User = overrides.User || require('../../models/User');
  const Wallet = overrides.Wallet || require('../../models/Wallet');
  const Action = overrides.AiManagerAction || AiManagerAction;
  const store = overrides.store || require('../crmTools/securityStore').createSecurityStore(
    overrides.SecurityRecord || require('../../models/McpSecurityRecord')
  );
  const now = overrides.now || (() => new Date());

  const registry = overrides.registry || createActionRegistry({
    User,
    wallet: Wallet,
    ...(overrides.WalletTransaction ? { walletTransaction: overrides.WalletTransaction } : {}),
    ...(overrides.createNotification ? { createNotification: overrides.createNotification } : {}),
    queryTimeout: QUERY_MAX_TIME_MS,
  });
  const actionTtlMs = Number(overrides.actionTtlMs) > 0 ? Number(overrides.actionTtlMs) : ACTION_TTL_MS;
  const proposalsPerMinute = Number(overrides.proposalsPerMinute) > 0 ? Number(overrides.proposalsPerMinute) : 10;
  // The confirmation queue gets its own bucket. Proposals are already bounded, but
  // confirm / reissue / cancel were unlimited: every rejected attempt writes a
  // permanent audit row, so a buggy or hostile client could amplify DB writes and
  // hammer the token check without ever spending the proposal allowance. A real
  // admin clicks a handful of cards a minute, so 30 is generous.
  const confirmationsPerMinute = Number(overrides.confirmationsPerMinute) > 0 ? Number(overrides.confirmationsPerMinute) : 30;
  const actionStore = overrides.actionStore || createActionStore({ Action, now: () => now(), ttlMs: actionTtlMs });
  const proposalExecutors = new Map();

  async function audit(event) {
    try {
      await store.audit(event);
      return true;
    } catch (error) {
      return false;
    }
  }

  // Fail closed, exactly like the read connector: a tripped limit surfaces as
  // RATE_LIMIT and an unusable security store refuses the mutation outright rather
  // than silently skipping the check.
  async function guardConfirmationQueue(actorId) {
    try {
      await store.limit(`action-confirm:${actorId}`, confirmationsPerMinute);
    } catch (error) {
      if (error && error.status === 429) {
        throw crmError('RATE_LIMIT', 'Too many action attempts; try again in a minute', 429);
      }
      throw crmError('AUDIT_UNAVAILABLE', 'Action confirmation is unavailable right now; nothing was changed.', 503);
    }
  }

  function verifyMainAdmin(adminId) {
    const verifyActor = createMainAdminPolicy({
      User,
      isMainAdminAccountRecord,
      config: { adminId: String(adminId), queryTimeout: QUERY_MAX_TIME_MS },
    });
    // Re-reads the live account on every call, exactly like the read connector.
    return verifyActor(String(adminId));
  }

  // Transitions an abandoned EXECUTING document to a terminal, honest state.
  async function reconcileStale(doc) {
    if (!doc || doc.status !== 'EXECUTING') return doc;
    const startedAt = new Date(doc.confirmedAt || doc.updatedAt || doc.createdAt || 0).getTime();
    if (!Number.isFinite(startedAt) || now().getTime() - startedAt < STALE_EXECUTION_MS) return doc;
    const settled = await actionStore.settle({
      actionId: doc._id,
      ownerId: doc.ownerId,
      status: 'FAILED',
      errorCode: 'EXECUTION_OUTCOME_UNKNOWN',
      errorMessage: 'Execution was interrupted; the CRM outcome could not be verified. Check the record before retrying.',
      note: 'reconciled stale execution',
    }).catch(() => null);
    return settled || doc;
  }

  async function listActions({ adminId, conversationId = null, limit = 20 } = {}) {
    const actor = await verifyMainAdmin(adminId);
    const requested = Number.parseInt(String(limit ?? ''), 10);
    const bounded = Number.isFinite(requested) ? Math.min(50, Math.max(1, requested)) : 20;
    const rows = await actionStore.listRecent({
      ownerId: actor.id,
      conversationId: conversationId && OBJECT_ID_REGEX.test(String(conversationId)) ? conversationId : null,
      limit: bounded,
    });
    return { actions: (rows || []).map(row => formatAction(row)) };
  }

  // Bounded, owner-scoped read used to brief the model on what is already
  // awaiting confirmation. It does not re-verify the account (the caller is
  // already behind the Main Admin guard) and it never returns a token.
  async function listPendingForContext({ adminId, conversationId = null, limit = 5 } = {}) {
    const ownerId = String(adminId);
    const rows = await actionStore.listRecent({
      ownerId,
      conversationId: conversationId && OBJECT_ID_REGEX.test(String(conversationId)) ? conversationId : null,
      limit: Math.min(10, Math.max(1, Number(limit) || 5)),
      status: 'PENDING',
    });
    return (rows || []).map(row => formatAction(row)).filter(Boolean);
  }

  async function getAction({ adminId, actionId } = {}) {
    const actor = await verifyMainAdmin(adminId);
    const doc = await actionStore.get({ ownerId: actor.id, actionId });
    if (!doc) throw crmError('ACTION_NOT_FOUND', 'Action not found', 404);
    const settled = await reconcileStale(doc);
    return { action: formatAction(settled) };
  }

  // A proposal made on the first turn of a brand-new conversation is stored
  // before the conversation document exists, so it starts with no
  // conversationId. Once the conversation is created the chat service calls
  // this to link those proposals, which keeps the per-conversation action
  // history complete (it is what rehydrates confirmation cards after a page
  // reload). Only unlinked rows owned by this Admin are touched: a reused
  // PENDING action from an earlier conversation keeps its original link.
  async function attachConversation({ adminId, conversationId, actionIds = [] } = {}) {
    const ownerId = String(adminId || '');
    if (!ownerId || !OBJECT_ID_REGEX.test(String(conversationId || ''))) return { attached: 0 };
    const ids = (Array.isArray(actionIds) ? actionIds : [])
      .map(id => String(id || ''))
      .filter(id => OBJECT_ID_REGEX.test(id));
    if (ids.length === 0) return { attached: 0 };
    const result = await Action.updateMany(
      { _id: { $in: ids }, ownerId, conversationId: null },
      { $set: { conversationId } }
    );
    return { attached: Number(result?.modifiedCount ?? result?.matchedCount ?? 0) };
  }

  /**
   * Explicit Admin confirmation. `token` must be the one issued with the
   * proposal; `secrets` carries operator-only values (e.g. a new account
   * password) that are used once and never written to the action record.
   */
  async function confirmAction({ adminId, actionId, token, secrets = {} } = {}) {
    const requestId = randomUUID();
    const actor = await verifyMainAdmin(adminId);
    await guardConfirmationQueue(actor.id);
    if (!token || typeof token !== 'string') {
      throw crmError('CONFIRMATION_REQUIRED', 'A confirmation token is required', 403);
    }

    const claimed = await actionStore.claimForExecution({ ownerId: actor.id, actionId, token });
    if (!claimed.ok) {
      await audit({ requestId, actorId: actor.id, operation: claimed.code, outcome: 'DENIED_OR_FAILED', transport: 'manager_ai' });
      throw crmError(claimed.code, claimed.message, claimed.status);
    }

    const doc = claimed.doc;
    const definition = registry.get(doc.action);
    if (!definition) {
      const settled = await actionStore.settle({
        actionId: doc._id,
        ownerId: actor.id,
        status: 'FAILED',
        errorCode: 'UNKNOWN_ACTION',
        errorMessage: 'The registered action no longer exists; nothing was changed.',
        note: 'unknown action',
      });
      await audit({ requestId, actorId: actor.id, operation: String(doc.action), outcome: 'DENIED_OR_FAILED', code: 'UNKNOWN_ACTION', transport: 'manager_ai' });
      return { action: formatAction(settled || doc), executed: false };
    }

    // Defense in depth: arguments are re-parsed from the stored canonical form,
    // never taken on trust from the proposal step.
    const revalidated = definition.schema.safeParse(doc.args == null ? {} : doc.args);
    if (!revalidated.success) {
      const settled = await actionStore.settle({
        actionId: doc._id,
        ownerId: actor.id,
        status: 'FAILED',
        errorCode: 'INVALID_ARGUMENTS',
        errorMessage: 'Stored arguments failed re-validation; nothing was changed.',
        note: 'revalidation failed',
      });
      await audit({ requestId, actorId: actor.id, operation: definition.name, outcome: 'DENIED_OR_FAILED', code: 'INVALID_ARGUMENTS', transport: 'manager_ai' });
      return { action: formatAction(settled || doc), executed: false };
    }

    let outcome;
    try {
      // The stored preview state travels with the execution so a wallet that moved
      // after the Admin read the card is refused rather than re-priced.
      outcome = await definition.execute({ args: revalidated.data, actor, secrets, preconditions: doc.preconditions || null });
    } catch (error) {
      const code = error?.isCrmToolError ? error.code : (error?.code || 'ACTION_EXECUTION_FAILED');
      const message = String(error?.message || 'The CRM rejected this action').slice(0, 400);
      const settled = await actionStore.settle({
        actionId: doc._id,
        ownerId: actor.id,
        status: 'FAILED',
        errorCode: code,
        errorMessage: message,
        note: 'execution rejected',
      });
      await audit({ requestId, actorId: actor.id, operation: definition.name, outcome: 'DENIED_OR_FAILED', code, transport: 'manager_ai' });
      if (!settled) {
        // The audit row itself could not be finalized; report the failure without
        // pretending the mutation is safely recorded.
        throw crmError('ACTION_AUDIT_FAILED', 'The action failed and could not be recorded. Verify the CRM state before retrying.', 503);
      }
      return { action: formatAction(settled), executed: false, error: { code, message } };
    }

    const settled = await actionStore.settle({
      actionId: doc._id,
      ownerId: actor.id,
      status: 'SUCCEEDED',
      result: outcome?.result ?? null,
      resultSource: outcome?.resultSource || 'crm',
      note: 'executed',
    });
    await audit({
      requestId,
      actorId: actor.id,
      operation: definition.name,
      outcome: 'SUCCESS',
      resourceIds: [toIdString(doc.args?.clientId), toIdString(doc.args?.userId)].filter(Boolean),
      transport: 'manager_ai',
    });

    return { action: formatAction(settled || doc), executed: true };
  }

  // Replaces a lost confirmation token for a still-pending action. Returns only
  // the new token; nothing about the action changes and nothing is logged.
  async function reissueToken({ adminId, actionId } = {}) {
    const actor = await verifyMainAdmin(adminId);
    await guardConfirmationQueue(actor.id);
    const doc = await actionStore.get({ ownerId: actor.id, actionId });
    if (!doc) throw crmError('ACTION_NOT_FOUND', 'Action not found', 404);
    if (doc.status !== 'PENDING') {
      throw crmError('ACTION_NOT_CONFIRMABLE', `An action that is already ${doc.status} has no confirmation token`, 409);
    }
    const token = await actionStore.rotateToken({ ownerId: actor.id, actionId: doc._id });
    if (!token) throw crmError('ACTION_EXPIRED', 'The confirmation window closed. Ask again.', 410);
    await audit({
      requestId: randomUUID(),
      actorId: actor.id,
      operation: String(doc.action),
      outcome: 'SUCCESS',
      code: 'TOKEN_REISSUED',
      transport: 'manager_ai',
    });
    return { actionId: String(doc._id), confirmToken: token };
  }

  async function cancelAction({ adminId, actionId, reason = '' } = {}) {
    const actor = await verifyMainAdmin(adminId);
    await guardConfirmationQueue(actor.id);
    const doc = await actionStore.get({ ownerId: actor.id, actionId });
    if (!doc) throw crmError('ACTION_NOT_FOUND', 'Action not found', 404);
    if (doc.status !== 'PENDING') {
      throw crmError('ACTION_NOT_CANCELLABLE', `An action that is already ${doc.status} cannot be cancelled`, 409);
    }
    const cancelled = await actionStore.cancel({ ownerId: actor.id, actionId, reason });
    await audit({
      requestId: randomUUID(),
      actorId: actor.id,
      operation: String(doc.action),
      outcome: 'DENIED_OR_FAILED',
      code: 'CANCELLED_BY_ADMIN',
      transport: 'manager_ai',
    });
    return { action: formatAction(cancelled || doc), cancelled: true };
  }

  function buildProposalExecutor({ adminId }) {
    const verifyActor = createMainAdminPolicy({
      User,
      isMainAdminAccountRecord,
      config: { adminId: String(adminId), queryTimeout: QUERY_MAX_TIME_MS },
    });
    return createActionExecutor({
      registry,
      verifyActor,
      store,
      actionStore,
      proposalsPerMinute,
      now: () => now().getTime(),
    });
  }

  // One executor per Main Admin, mirroring the read connector's cached executor.
  function getProposalExecutor(adminId) {
    const key = String(adminId);
    if (!proposalExecutors.has(key)) proposalExecutors.set(key, buildProposalExecutor({ adminId: key }));
    return proposalExecutors.get(key);
  }

  return {
    ACTION_TTL_MS,
    STALE_EXECUTION_MS,
    attachConversation,
    buildProposalExecutor,
    cancelAction,
    confirmAction,
    getAction,
    getProposalExecutor,
    listActions,
    listPendingForContext,
    reissueToken,
    registry,
  };
}

const defaultService = createManagerActionService();

module.exports = {
  ACTION_TTL_MS,
  STALE_EXECUTION_MS,
  createManagerActionService,
  formatAction,
  attachConversation: (...args) => defaultService.attachConversation(...args),
  buildProposalExecutor: (...args) => defaultService.buildProposalExecutor(...args),
  cancelAction: (...args) => defaultService.cancelAction(...args),
  confirmAction: (...args) => defaultService.confirmAction(...args),
  getAction: (...args) => defaultService.getAction(...args),
  getProposalExecutor: (...args) => defaultService.getProposalExecutor(...args),
  listActions: (...args) => defaultService.listActions(...args),
  listPendingForContext: (...args) => defaultService.listPendingForContext(...args),
  reissueToken: (...args) => defaultService.reissueToken(...args),
  registry: defaultService.registry,
};
