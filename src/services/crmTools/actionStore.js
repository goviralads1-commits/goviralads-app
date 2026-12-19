'use strict';

// =============================================================================
// Durable lifecycle for Manager AI proposed actions.
//
// Everything that could cause a mutation to run twice is handled here, in one
// place, with atomic single-document transitions:
//   * a proposal is deduplicated on (owner, action, canonical args) while it is
//     still PENDING, so a retried tool call reuses the same pending action,
//   * confirmation requires an unguessable token that is only ever stored as a
//     SHA-256 digest,
//   * the PENDING -> EXECUTING transition is a single findOneAndUpdate, so
//     concurrent confirm attempts produce exactly one winner,
//   * PENDING proposals carry an expiry the same update enforces, and
//   * every terminal state clears expiresAt so the document survives as audit.
// =============================================================================

const { createHash, randomBytes } = require('node:crypto');
const { AiManagerAction, MAX_CHANGE_FIELDS, safeText } = require('../../models/AiManagerAction');

const ACTION_TTL_MS = 10 * 60 * 1000;
const QUERY_MAX_TIME_MS = 3000;

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function newToken() {
  return randomBytes(32).toString('base64url');
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function buildArgsHash(action, args) {
  return digest(`${action}:${canonicalJson(args)}`);
}

function buildDedupeKey(ownerId, action, argsHash) {
  return digest(`${String(ownerId).toLowerCase()}|${action}|${argsHash}`);
}

// Bounds the preview payload before it is written to a permanent audit record.
function normalizeChanges(changes) {
  if (!Array.isArray(changes)) return [];
  return changes
    .filter(change => change && typeof change === 'object' && change.field)
    .slice(0, MAX_CHANGE_FIELDS)
    .map(change => ({
      field: safeText(change.field, 80),
      from: safeText(change.from),
      to: safeText(change.to),
    }));
}

function normalizeImpact(impact) {
  if (!impact || typeof impact !== 'object' || Array.isArray(impact)) return {};
  const entries = Object.entries(impact).filter(([, value]) => value !== null && value !== undefined);
  const clean = {};
  for (const [key, value] of entries.slice(0, 24)) {
    clean[safeText(key, 40) || 'value'] = typeof value === 'number' ? value : safeText(value);
  }
  return clean;
}

// D3 — only the bounded fields the confirm path can actually re-check are
// persisted. Anything else a caller tries to smuggle in is dropped, so the
// precondition can never become an arbitrary-payload channel.
//
// The wallet trio carries the balance the card was drawn from. The task/plan
// tokens carry a digest over the state a task or plan preview depended on, so the
// same stale-confirmation protection covers those actions too.
const PRECONDITION_EXPECTED_KEYS = Object.freeze([
  'status', 'progress', 'progressMode', 'progressTarget', 'progressAchieved', 'assignedTo', 'assignment', 'milestones',
]);

// The two list fingerprints need more room than a scalar field name.
const PRECONDITION_FIELD_LIMITS = { assignment: 500, milestones: 900 };

function normalizePreconditions(preconditions) {
  if (!preconditions || typeof preconditions !== 'object' || Array.isArray(preconditions)) return null;
  const walletId = safeText(preconditions.walletId, 64);
  const pool = safeText(preconditions.pool, 40);
  const expectedBalance = typeof preconditions.expectedBalance === 'number' && Number.isFinite(preconditions.expectedBalance)
    ? preconditions.expectedBalance
    : null;
  const taskId = safeText(preconditions.taskId, 64);
  const expectedDigest = safeText(preconditions.expectedDigest, 64);
  const source = preconditions.expectedFields;
  const expectedFields = source && typeof source === 'object' && !Array.isArray(source)
    ? Object.fromEntries(PRECONDITION_EXPECTED_KEYS
      .filter(key => source[key] !== undefined && source[key] !== null)
      .map(key => [key, safeText(String(source[key]), PRECONDITION_FIELD_LIMITS[key] || 80)]))
    : null;
  if (!walletId && !pool && expectedBalance === null && !expectedDigest) return null;
  return {
    walletId,
    pool,
    expectedBalance,
    ...(taskId ? { taskId } : {}),
    ...(expectedDigest ? { expectedDigest, ...(expectedFields ? { expectedFields } : {}) } : {}),
  };
}

function formatAction(doc, { includeToken = false, token = null } = {}) {
  if (!doc) return null;
  const source = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  return {
    id: String(source._id),
    action: source.action,
    riskLevel: source.riskLevel,
    status: source.status,
    summary: source.summary || '',
    changes: normalizeChanges(source.changes),
    impact: source.impact || {},
    conversationId: source.conversationId ? String(source.conversationId) : null,
    createdAt: source.createdAt || null,
    expiresAt: source.expiresAt || null,
    confirmedAt: source.confirmedAt || null,
    executedAt: source.executedAt || null,
    cancelledAt: source.cancelledAt || null,
    result: source.result ?? null,
    resultSource: source.resultSource || '',
    errorCode: source.errorCode || null,
    errorMessage: source.errorMessage || null,
    // The raw token is only ever returned to the very caller that created the
    // proposal, never on a subsequent read.
    ...(includeToken && token ? { confirmToken: token } : {}),
  };
}

function createActionStore({ Action = AiManagerAction, now = () => new Date(), ttlMs = ACTION_TTL_MS } = {}) {
  function lean(query) {
    return typeof query?.maxTimeMS === 'function' ? query.maxTimeMS(QUERY_MAX_TIME_MS).lean() : query;
  }

  async function findActive({ ownerId, dedupeKey }) {
    let query = Action.findOne({ ownerId, dedupeKey, status: 'PENDING' });
    query = typeof query?.sort === 'function' ? query.sort({ createdAt: -1 }) : query;
    return lean(query).exec();
  }

  async function get({ ownerId, actionId }) {
    if (!/^[a-f\d]{24}$/i.test(String(actionId || ''))) return null;
    return lean(Action.findOne({ _id: actionId, ownerId })).exec();
  }

  /**
   * Creates, or reuses, the pending proposal for one identical change. Returns
   * the stored document plus the one-time confirmation token. A reused proposal
   * cannot hand back the original token (only its digest was stored), so the
   * caller receives `reused: true` and must surface the existing action instead.
   */
  async function createPending({
    ownerId,
    conversationId = null,
    requestId = '',
    transport = 'manager_ai',
    action,
    args,
    riskLevel = 'HIGH',
    summary = '',
    changes = [],
    impact = {},
    preconditions = null,
  }) {
    const argsHash = buildArgsHash(action, args);
    const dedupeKey = buildDedupeKey(ownerId, action, argsHash);

    const existing = await findActive({ ownerId, dedupeKey });
    if (existing) {
      return { created: false, reused: true, doc: existing, token: null, dedupeKey, argsHash };
    }

    const token = newToken();
    const nowDate = now();
    const record = {
      ownerId,
      conversationId,
      requestId: safeText(requestId, 64),
      transport: safeText(transport, 40),
      action,
      riskLevel,
      args,
      argsHash,
      dedupeKey,
      activeDedupeKey: dedupeKey,
      summary: safeText(summary, 400),
      changes: normalizeChanges(changes),
      impact: normalizeImpact(impact),
      preconditions: normalizePreconditions(preconditions),
      status: 'PENDING',
      statusHistory: [{ status: 'PENDING', at: nowDate, actorId: ownerId, note: 'proposed' }],
      confirmTokenHash: hashToken(token),
      expiresAt: new Date(nowDate.getTime() + ttlMs),
    };

    try {
      const doc = await Action.create(record);
      return { created: true, reused: false, doc, token, dedupeKey, argsHash };
    } catch (error) {
      // Lost a race against an identical proposal: reuse the winner's record.
      if (error?.code === 11000) {
        const winner = await findActive({ ownerId, dedupeKey });
        if (winner) return { created: false, reused: true, doc: winner, token: null, dedupeKey, argsHash };
      }
      throw error;
    }
  }

  /**
   * Atomic confirmation claim. Matches only a live PENDING document that still
   * belongs to this owner, has not expired and carries the presented token
   * digest. Exactly one concurrent caller can win.
   */
  async function claimForExecution({ ownerId, actionId, token }) {
    const nowDate = now();
    const filter = {
      _id: actionId,
      ownerId,
      status: 'PENDING',
      expiresAt: { $gt: nowDate },
      confirmTokenHash: hashToken(token),
    };
    let query = Action.findOneAndUpdate(
      filter,
      {
        $set: { status: 'EXECUTING', activeDedupeKey: null, confirmedBy: ownerId, confirmedAt: nowDate },
        $push: { statusHistory: { status: 'EXECUTING', at: nowDate, actorId: ownerId, note: 'confirmed' } },
      },
      { new: true }
    );
    if (typeof query?.maxTimeMS === 'function') query = query.maxTimeMS(QUERY_MAX_TIME_MS);
    const claimed = await query.exec();
    if (claimed) return { ok: true, doc: claimed };

    // Unattributed re-read purely to report the precise reason. Never leaks an
    // action owned by somebody else.
    const current = await get({ ownerId, actionId });
    if (!current) return { ok: false, code: 'ACTION_NOT_FOUND', message: 'Action not found or no longer available', status: 404 };
    if (current.status !== 'PENDING') {
      return {
        ok: false,
        code: current.status === 'EXECUTING' ? 'ACTION_ALREADY_RUNNING' : 'ACTION_ALREADY_FINALIZED',
        message: current.status === 'EXECUTING'
          ? 'This action is already being executed'
          : `This action has already been ${String(current.status).toLowerCase()}`,
        status: 409,
        actionStatus: current.status,
      };
    }
    if (current.expiresAt && new Date(current.expiresAt) <= nowDate) {
      await markExpired({ ownerId, actionId });
      return { ok: false, code: 'ACTION_EXPIRED', message: 'The confirmation window closed. Ask again.', status: 410 };
    }
    return { ok: false, code: 'INVALID_CONFIRMATION_TOKEN', message: 'Confirmation token rejected', status: 403 };
  }

  async function settle({ actionId, ownerId = null, status, result = null, resultSource = '', errorCode = null, errorMessage = null, note = '' }) {
    const nowDate = now();
    const payload = {
      status,
      // Reaching a terminal state removes the TTL marker, so the audit record
      // is kept permanently.
      expiresAt: null,
      activeDedupeKey: null,
      executedAt: nowDate,
      result: result === null ? null : JSON.parse(JSON.stringify(result)),
      resultSource: safeText(resultSource, 80),
      errorCode: errorCode ? safeText(errorCode, 60) : null,
      errorMessage: errorMessage ? safeText(errorMessage, 400) : null,
    };
    const filter = { _id: actionId, status: 'EXECUTING' };
    // The claim already bound the EXECUTING state to one owner; restating it
    // here keeps every terminal write owner-scoped as well.
    if (ownerId) filter.ownerId = ownerId;
    let query = Action.findOneAndUpdate(
      filter,
      { $set: payload, $push: { statusHistory: { status, at: nowDate, note: safeText(note, 300) } } },
      { new: true }
    );
    if (typeof query?.maxTimeMS === 'function') query = query.maxTimeMS(QUERY_MAX_TIME_MS);
    return query.exec();
  }

  async function cancel({ ownerId, actionId, reason = '' }) {
    const nowDate = now();
    let query = Action.findOneAndUpdate(
      { _id: actionId, ownerId, status: 'PENDING' },
      {
        $set: { status: 'CANCELLED', activeDedupeKey: null, expiresAt: null, cancelledBy: ownerId, cancelledAt: nowDate },
        $push: { statusHistory: { status: 'CANCELLED', at: nowDate, actorId: ownerId, note: safeText(reason, 300) || 'cancelled' } },
      },
      { new: true }
    );
    if (typeof query?.maxTimeMS === 'function') query = query.maxTimeMS(QUERY_MAX_TIME_MS);
    return query.exec();
  }

  async function markExpired({ ownerId, actionId }) {
    const nowDate = now();
    let query = Action.findOneAndUpdate(
      { _id: actionId, ownerId, status: 'PENDING', expiresAt: { $lte: nowDate } },
      {
        $set: { status: 'EXPIRED', activeDedupeKey: null, expiresAt: null },
        $push: { statusHistory: { status: 'EXPIRED', at: nowDate, actorId: ownerId, note: 'expired' } },
      },
      { new: true }
    );
    if (typeof query?.maxTimeMS === 'function') query = query.maxTimeMS(QUERY_MAX_TIME_MS);
    return query.exec();
  }

  /**
   * Issues a fresh confirmation token for a still-PENDING action owned by this
   * admin. Used when the browser lost the original token (reload, new device).
   * The previous token stops working immediately because only one digest is
   * stored. The plaintext token is never persisted anywhere.
   */
  async function rotateToken({ ownerId, actionId }) {
    if (!/^[a-f\d]{24}$/i.test(String(actionId || ''))) return null;
    const token = newToken();
    let query = Action.findOneAndUpdate(
      { ownerId, _id: actionId, status: 'PENDING', expiresAt: { $gt: now() } },
      { $set: { confirmTokenHash: hashToken(token) } },
      { new: true }
    );
    if (typeof query?.maxTimeMS === 'function') query = query.maxTimeMS(QUERY_MAX_TIME_MS);
    const updated = await query.exec();
    return updated ? token : null;
  }

  async function listRecent({ ownerId, conversationId = null, limit = 20, status = null }) {
    const filter = { ownerId };
    if (conversationId) filter.conversationId = conversationId;
    if (status) filter.status = status;
    let query = Action.find(filter);
    query = typeof query?.sort === 'function' ? query.sort({ createdAt: -1 }) : query;
    query = typeof query?.limit === 'function' ? query.limit(limit) : query;
    return lean(query).exec();
  }

  return {
    ACTION_TTL_MS,
    buildArgsHash,
    buildDedupeKey,
    cancel,
    claimForExecution,
    createPending,
    findActive,
    get,
    hashToken,
    listRecent,
    markExpired,
    rotateToken,
    settle,
  };
}

module.exports = {
  ACTION_TTL_MS,
  buildArgsHash,
  buildDedupeKey,
  canonicalJson,
  createActionStore,
  digest,
  formatAction,
  hashToken,
  newToken,
};
