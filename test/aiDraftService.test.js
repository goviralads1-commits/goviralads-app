'use strict';

// Offline Phase 1 orchestration tests: no network, no database, no .env and no
// real API key. OpenAI is replaced by an injected fake generator; the AiDraft
// collection is an in-memory model implementing the operators the service uses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const readSource = file => fs.readFileSync(path.join(root, file), 'utf8');
const clone = value => (value === undefined ? undefined : structuredClone(value));

const { createAiDraftService } = require('../src/services/ai/aiDraftService');
const { getAiConfig } = require('../src/services/ai/aiConfig');
const { AiDraft, AI_DRAFT_CHANNELS, AI_DRAFT_STATUS } = require('../src/models/AiDraft');
const { BUDGET_LEASE_ID } = require('../src/models/AiBudgetLock');

// ---------------------------------------------------------------------------
// Minimal in-memory AiDraft model
// ---------------------------------------------------------------------------

function valuesEqual(actual, expected) {
  if (expected === null) return actual === null || actual === undefined;
  if (actual === null || actual === undefined) return false;
  if (actual instanceof Date || expected instanceof Date) {
    return new Date(actual).getTime() === new Date(expected).getTime();
  }
  return String(actual) === String(expected);
}

function collectValues(obj, parts) {
  if (parts.length === 0) return [obj];
  if (obj === null || obj === undefined) return [undefined];
  if (Array.isArray(obj)) return obj.flatMap(item => collectValues(item, parts));
  return collectValues(obj[parts[0]], parts.slice(1));
}

function compareRange(value, boundary) {
  if (value instanceof Date || boundary instanceof Date) {
    return new Date(value).getTime() - new Date(boundary).getTime();
  }
  const left = Number(value);
  const right = Number(boundary);
  if (Number.isFinite(left) && Number.isFinite(right)) return left - right;
  return new Date(value).getTime() - new Date(boundary).getTime();
}

function matchCondition(values, condition) {
  if (condition && typeof condition === 'object' && !Array.isArray(condition) && !(condition instanceof Date)) {
    if ('$ne' in condition) {
      return !values.some(v => (Array.isArray(v)
        ? v.some(item => valuesEqual(item, condition.$ne))
        : valuesEqual(v, condition.$ne)));
    }
    if ('$in' in condition) {
      return values.some(v => (Array.isArray(v)
        ? v.some(item => condition.$in.some(x => valuesEqual(item, x)))
        : condition.$in.some(x => valuesEqual(v, x))));
    }
    if ('$nin' in condition) {
      return !values.some(v => (Array.isArray(v)
        ? v.some(item => condition.$nin.some(x => valuesEqual(item, x)))
        : condition.$nin.some(x => valuesEqual(v, x))));
    }
    if ('$gte' in condition) return values.some(v => compareRange(v, condition.$gte) >= 0);
    if ('$lte' in condition) return values.some(v => compareRange(v, condition.$lte) <= 0);
    if ('$gt' in condition) return values.some(v => compareRange(v, condition.$gt) > 0);
    if ('$lt' in condition) return values.some(v => compareRange(v, condition.$lt) < 0);
    if ('$exists' in condition) {
      return condition.$exists ? values.some(v => v !== undefined) : values.every(v => v === undefined);
    }
  }
  return values.some(v => (Array.isArray(v) ? v.some(item => valuesEqual(item, condition)) : valuesEqual(v, condition)));
}

function matchesFilter(doc, filter = {}) {
  for (const [key, condition] of Object.entries(filter || {})) {
    if (key === '$or') {
      if (!condition.some(part => matchesFilter(doc, part))) return false;
      continue;
    }
    if (!matchCondition(collectValues(doc, key.split('.')), condition)) return false;
  }
  return true;
}

function getAtPath(target, dotPath) {
  let current = target;
  for (const part of dotPath.split('.')) {
    if (current === null || current === undefined) return undefined;
    current = current[part];
  }
  return current;
}

function setAtPath(target, dotPath, value) {
  const parts = dotPath.split('.');
  let current = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (current[part] === null || typeof current[part] !== 'object') current[part] = {};
    current = current[part];
  }
  current[parts[parts.length - 1]] = clone(value);
}

function unsetAtPath(target, dotPath) {
  const parts = dotPath.split('.');
  let current = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    current = current[parts[index]];
    if (current === null || typeof current !== 'object') return;
  }
  delete current[parts[parts.length - 1]];
}

function applyUpdate(target, update) {
  if (!update || typeof update !== 'object') return target;
  if (update.$set) {
    for (const [key, value] of Object.entries(update.$set)) setAtPath(target, key, value);
  }
  if (update.$unset) {
    for (const key of Object.keys(update.$unset)) unsetAtPath(target, key);
  }
  if (update.$inc) {
    for (const [key, delta] of Object.entries(update.$inc)) {
      setAtPath(target, key, (Number(getAtPath(target, key)) || 0) + (Number(delta) || 0));
    }
  }
  if (update.$push) {
    for (const [key, value] of Object.entries(update.$push)) {
      let array = getAtPath(target, key);
      if (!Array.isArray(array)) array = [];
      const items = value && typeof value === 'object' && Array.isArray(value.$each) ? value.$each : [value];
      array.push(...items.map(clone));
      setAtPath(target, key, array);
    }
  }
  if (update.$addToSet) {
    for (const [key, value] of Object.entries(update.$addToSet)) {
      let array = getAtPath(target, key);
      if (!Array.isArray(array)) array = [];
      const items = value && typeof value === 'object' && Array.isArray(value.$each) ? value.$each : [value];
      for (const item of items) {
        if (!array.some(existing => valuesEqual(existing, item))) array.push(clone(item));
      }
      setAtPath(target, key, array);
    }
  }
  return target;
}

function duplicateKeyError() {
  const error = new Error('E11000 duplicate key error collection: aidrafts');
  error.code = 11000;
  return error;
}

function sortComparator(sortSpec) {
  const entries = Object.entries(sortSpec || {});
  return (left, right) => {
    for (const [key, direction] of entries) {
      const a = getAtPath(left, key);
      const b = getAtPath(right, key);
      const av = a instanceof Date ? a.getTime() : a;
      const bv = b instanceof Date ? b.getTime() : b;
      if (av === bv) continue;
      if (av === null || av === undefined) return -1 * direction;
      if (bv === null || bv === undefined) return 1 * direction;
      return (av < bv ? -1 : 1) * direction;
    }
    return 0;
  };
}

function createInMemoryDraftModel({ now = () => new Date() } = {}) {
  const documents = new Map();
  let sequence = 0;

  function defaultDoc() {
    sequence += 1;
    return {
      _id: `draft-${sequence}`,
      status: AI_DRAFT_STATUS.PENDING_GENERATION,
      attempts: 0,
      maxAttempts: 2,
      triggerMessageIds: [],
      coalescedMessageIds: [],
      clientMessageCount: 1,
      auditEvents: [],
      aiMeta: {
        model: null,
        promptVersion: null,
        requestId: null,
        latencyMs: null,
        finishReason: null,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedInputTokens: 0, estimated: false },
        estimatedCostUsd: 0,
        generatedAt: null,
      },
      contextSnapshot: null,
      contextRetentionDays: 180,
      contextExpiresAt: null,
      review: { reviewerId: null, decision: 'PENDING', note: null, reviewedAt: null },
      edits: [],
      deliveredText: '',
      delivery: { deliveredBy: null, deliveredAt: null, notificationId: null, channelMessageId: null },
      error: { code: null, message: null, retryable: null },
      supersededReason: null,
      draftText: '',
      language: null,
      confidence: null,
      needsHuman: false,
      flags: [],
      lockedAt: null,
      lastAttemptAt: null,
      activeQueueKey: null,
      createdAt: now(),
      updatedAt: now(),
    };
  }

  function normalize(data = {}) {
    const defaults = defaultDoc();
    const source = clone(data) || {};
    const merged = { ...defaults, ...source };
    if (!merged._id) merged._id = `draft-${++sequence}`;

    const rawAiMeta = source.aiMeta || {};
    merged.aiMeta = {
      ...defaults.aiMeta,
      ...clone(rawAiMeta),
      usage: { ...defaults.aiMeta.usage, ...(clone(rawAiMeta.usage) || {}) },
    };
    merged.review = { ...defaults.review, ...(clone(source.review) || {}) };
    merged.delivery = { ...defaults.delivery, ...(clone(source.delivery) || {}) };
    merged.error = { ...defaults.error, ...(clone(source.error) || {}) };
    merged.createdAt = source.createdAt ? clone(source.createdAt) : now();
    merged.updatedAt = now();
    return merged;
  }

  function assertUnique(candidate, ignoreId = null) {
    for (const doc of documents.values()) {
      if (ignoreId !== null && String(doc._id) === String(ignoreId)) continue;
      if (doc.channel === candidate.channel && String(doc.sourceMessageId) === String(candidate.sourceMessageId)) {
        throw duplicateKeyError();
      }
      if (doc.channel === candidate.channel) {
        const docTriggers = Array.isArray(doc.triggerMessageIds) ? doc.triggerMessageIds : [];
        const candidateTriggers = Array.isArray(candidate.triggerMessageIds) ? candidate.triggerMessageIds : [];
        for (const triggerId of candidateTriggers) {
          if (docTriggers.some(existing => valuesEqual(existing, triggerId))) throw duplicateKeyError();
        }
      }
      if (
        typeof doc.activeQueueKey === 'string' && doc.activeQueueKey &&
        typeof candidate.activeQueueKey === 'string' && candidate.activeQueueKey &&
        doc.activeQueueKey === candidate.activeQueueKey
      ) {
        throw duplicateKeyError();
      }
    }
  }

  async function create(data) {
    const doc = normalize(data);
    assertUnique(doc);
    documents.set(String(doc._id), doc);
    return clone(doc);
  }

  function find(filter = {}) {
    let sortSpec = null;
    let limitCount = null;
    const query = {
      sort(spec) { sortSpec = spec; return query; },
      limit(count) { limitCount = count; return query; },
      exec: async () => {
        let results = [...documents.values()].filter(doc => matchesFilter(doc, filter)).map(clone);
        if (sortSpec) results.sort(sortComparator(sortSpec));
        if (limitCount !== null && limitCount !== undefined) results = results.slice(0, limitCount);
        return results;
      },
    };
    return query;
  }

  async function findOne(filter = {}) {
    const doc = [...documents.values()].find(item => matchesFilter(item, filter));
    return doc ? clone(doc) : null;
  }

  async function findOneAndUpdate(filter, update) {
    const doc = [...documents.values()].find(item => matchesFilter(item, filter));
    if (!doc) return null;
    const candidate = clone(doc);
    applyUpdate(candidate, update);
    candidate.updatedAt = now();
    assertUnique(candidate, doc._id);
    documents.set(String(doc._id), candidate);
    return clone(candidate);
  }

  async function updateOne(filter, update) {
    const doc = [...documents.values()].find(item => matchesFilter(item, filter));
    if (!doc) return { modifiedCount: 0, matchedCount: 0 };
    const candidate = clone(doc);
    applyUpdate(candidate, update);
    candidate.updatedAt = now();
    assertUnique(candidate, doc._id);
    documents.set(String(doc._id), candidate);
    return { modifiedCount: 1, matchedCount: 1 };
  }

  async function updateMany(filter, update) {
    const matches = [...documents.values()].filter(item => matchesFilter(item, filter));
    for (const doc of matches) {
      const candidate = clone(doc);
      applyUpdate(candidate, update);
      candidate.updatedAt = now();
      assertUnique(candidate, doc._id);
      documents.set(String(doc._id), candidate);
    }
    return { modifiedCount: matches.length, matchedCount: matches.length };
  }

  async function countDocuments(filter = {}) {
    return [...documents.values()].filter(doc => matchesFilter(doc, filter)).length;
  }

  async function aggregate(pipeline = []) {
    const matchStage = pipeline.find(stage => stage.$match);
    const groupStage = pipeline.find(stage => stage.$group);
    const rows = [...documents.values()].filter(doc => matchesFilter(doc, matchStage ? matchStage.$match : {}));
    if (!groupStage) return rows.map(clone);
    const group = groupStage.$group || {};
    const monthSum = group.monthCostUsd && group.monthCostUsd.$sum;
    const dayCond = group.dayCostUsd && group.dayCostUsd.$sum && group.dayCostUsd.$sum.$cond;
    let monthCostUsd = 0;
    let dayCostUsd = 0;
    for (const row of rows) {
      const resolve = expression => (
        typeof expression === 'string' && expression.startsWith('$')
          ? getAtPath(row, expression.slice(1))
          : expression
      );
      monthCostUsd += Number(resolve(monthSum)) || 0;
      if (dayCond) {
        const gte = dayCond[0].$gte;
        const actual = new Date(getAtPath(row, gte[0].slice(1))).getTime();
        const boundary = new Date(gte[1]).getTime();
        if (actual >= boundary) dayCostUsd += Number(resolve(dayCond[1])) || 0;
      }
    }
    return [{ _id: null, monthCostUsd, dayCostUsd }];
  }

  return {
    create,
    find,
    findOne,
    findOneAndUpdate,
    updateOne,
    updateMany,
    countDocuments,
    aggregate,
    snapshot: () => [...documents.values()].map(clone),
    get: id => {
      const doc = documents.get(String(id));
      return doc ? clone(doc) : null;
    },
  };
}

function createInMemoryBudgetLockModel() {
  let document = null;

  async function findOneAndUpdate(filter, update) {
    if (!document || !matchesFilter(document, filter)) return null;
    const next = clone(document);
    applyUpdate(next, update);
    next.updatedAt = new Date();
    document = next;
    return clone(document);
  }

  async function create(data) {
    const id = String(data._id);
    if (document && String(document._id) === id) throw duplicateKeyError();
    document = { ...clone(data), _id: id, updatedAt: new Date() };
    return clone(document);
  }

  async function updateOne(filter, update) {
    if (!document || !matchesFilter(document, filter)) {
      return { matchedCount: 0, modifiedCount: 0 };
    }
    const next = clone(document);
    applyUpdate(next, update);
    next.updatedAt = new Date();
    document = next;
    return { matchedCount: 1, modifiedCount: 1 };
  }

  return {
    findOneAndUpdate,
    create,
    updateOne,
    snapshot: () => (document ? clone(document) : null),
    setRaw: value => { document = value ? clone(value) : null; },
  };
}

// ---------------------------------------------------------------------------
// Test world with mocked OpenAI, model reads and notifications
// ---------------------------------------------------------------------------

const BASE_ENV = {
  AI_ASSISTANT_ENABLED: 'true',
  OPENAI_API_KEY: 'test-key-never-real',
  OPENAI_MODEL: 'gpt-5.4-mini',
  AI_ASSISTANT_PROMPT_VERSION: 'v1',
  OPENAI_TIMEOUT_MS: '5000',
  OPENAI_MAX_RETRIES: '0',
  OPENAI_MAX_OUTPUT_TOKENS: '200',
  OPENAI_RETRY_BASE_DELAY_MS: '1000',
  AI_ASSISTANT_GENERATION_DELAY_MS: '20000',
  AI_ASSISTANT_CONTEXT_RETENTION_DAYS: '30',
  AI_ASSISTANT_MAX_JOB_ATTEMPTS: '2',
  AI_ASSISTANT_DAILY_BUDGET_USD: '2',
  AI_ASSISTANT_MONTHLY_BUDGET_USD: '20',
};

function makeConfig(overrides = {}) {
  return getAiConfig({ ...BASE_ENV, ...overrides });
}

const SAMPLE_CONTEXT = {
  channel: 'PLAN_CHAT',
  client: { name: 'Client A', preferredLanguage: null, languageHint: 'en' },
  conversation: { plan: { title: 'Public Plan' }, latestOrder: null },
  recentMessages: [
    { sender: 'CLIENT', text: 'What is included?', createdAt: '2026-03-10T09:55:00.000Z' },
  ],
  latestClientMessage: { text: 'What is included?', createdAt: '2026-03-10T09:55:00.000Z', messageId: 'msg-1' },
};

function successResult({
  language = 'en',
  reply = 'Thank you for your message. Our team will review this and reply manually.',
  cost = 0.001,
} = {}) {
  return {
    output: { draftReply: reply, language, confidence: 0.87, needsHuman: false, flags: [] },
    usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cachedInputTokens: 0 },
    usageEstimated: false,
    estimatedCostUsd: cost,
    aiMeta: {
      model: 'gpt-5.4-mini',
      promptVersion: 'v1',
      requestId: 'req-test-1',
      latencyMs: 25,
      finishReason: 'completed',
    },
  };
}

function createWorld(options = {}) {
  let currentNow = new Date(options.now || '2026-03-10T10:00:00.000Z');
  const clock = () => new Date(currentNow);
  const model = options.model || createInMemoryDraftModel({ now: clock });
  const budgetLock = options.budgetLock || createInMemoryBudgetLockModel();
  let config = options.config || makeConfig(options.env);
  const admins = options.admins || [{ _id: 'admin-1' }, { _id: 'admin-2' }];
  const notifications = [];
  const generateCalls = [];
  const buildContextCalls = [];
  const stateChecks = [];
  const loggerErrors = [];

  const customGenerate = options.generateDraft || (async () => successResult());
  const customBuildContext = options.buildContext || (async ({ draft }) => ({
    ok: true,
    context: {
      ...clone(SAMPLE_CONTEXT),
      latestClientMessage: {
        text: draft.latestClientMessageText,
        createdAt: clock().toISOString(),
        messageId: draft.latestClientMessageId,
      },
    },
  }));
  let stateImpl = options.checkConversationState || (async () => ({ ok: true, state: 'AWAITING_REPLY' }));

  const generateDraft = async args => {
    generateCalls.push({ config: args.config, context: clone(args.context), template: args.template });
    return customGenerate(args);
  };
  const buildContext = async args => {
    buildContextCalls.push({ draft: clone(args.draft) });
    return customBuildContext(args);
  };
  const checkConversationState = async args => {
    stateChecks.push({ draftId: args.draft && args.draft._id, expected: args.expectedLatestClientMessageId });
    return stateImpl(args);
  };

  const service = createAiDraftService({
    AiDraft: model,
    AiBudgetLock: budgetLock,
    getAiConfig: () => config,
    buildContext,
    checkConversationState,
    generateDraft,
    findMainAdmins: async () => clone(admins),
    createNotification: async data => {
      notifications.push(clone(data));
      return { _id: `notif-${notifications.length}` };
    },
    logger: { error: (...args) => loggerErrors.push(args.map(String).join(' ')) },
    now: clock,
  });

  return {
    model,
    budgetLock,
    service,
    notifications,
    generateCalls,
    buildContextCalls,
    stateChecks,
    loggerErrors,
    getConfig: () => config,
    setConfig: next => { config = next; },
    now: clock,
    setNow: value => { currentNow = new Date(value); },
    advanceMs: ms => { currentNow = new Date(currentNow.getTime() + ms); },
    setCheckState: fn => { stateImpl = fn; },
    draft: id => model.get(id),
  };
}

let messageCounter = 0;
function clientMessage(overrides = {}) {
  messageCounter += 1;
  return {
    channel: 'PLAN_CHAT',
    clientId: 'client-a',
    inquiryId: 'inquiry-a',
    planId: 'plan-1',
    sourceMessageId: `msg-${messageCounter}`,
    sender: 'CLIENT',
    text: `Client question ${messageCounter}`,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Model indexes and enqueue guards
// ---------------------------------------------------------------------------

test('AiDraft model defines duplicate-prevention, queue, history and retention indexes', () => {
  const indexes = AiDraft.schema.indexes();
  const hasIndex = (fields, predicate = () => true) => indexes.some(([indexFields, options]) => (
    JSON.stringify(indexFields) === JSON.stringify(fields) && predicate(options || {})
  ));

  assert.equal(hasIndex({ channel: 1, sourceMessageId: 1 }, options => options.unique === true), true);
  assert.equal(hasIndex({ channel: 1, triggerMessageIds: 1 }, options => options.unique === true), true);
  assert.equal(hasIndex({ activeQueueKey: 1 }, options => (
    options.unique === true && options.partialFilterExpression?.activeQueueKey?.$type === 'string'
  )), true);
  assert.equal(hasIndex({ status: 1, nextAttemptAt: 1, createdAt: 1 }), true);
  assert.equal(hasIndex({ status: 1, lockedAt: 1 }), true);
  assert.equal(hasIndex({ conversationKey: 1, status: 1, createdAt: -1 }), true);
  assert.equal(hasIndex({ clientId: 1, createdAt: -1 }), true);
  assert.equal(hasIndex({ 'aiMeta.generatedAt': 1 }), true);
  assert.equal(hasIndex({ contextExpiresAt: 1 }), true);
});

test('enqueue ignores Admin messages, invalid input and disabled/missing-key config', async () => {
  const disabled = createWorld({ config: makeConfig({ AI_ASSISTANT_ENABLED: 'false' }) });
  const disabledResult = await disabled.service.onClientMessage(clientMessage());
  assert.deepEqual(disabledResult, { enqueued: false, reason: 'DISABLED' });
  assert.equal(disabled.model.snapshot().length, 0);

  const noKey = createWorld({ config: makeConfig({ OPENAI_API_KEY: '' }) });
  assert.equal((await noKey.service.onClientMessage(clientMessage())).reason, 'MISSING_API_KEY');
  assert.equal(noKey.model.snapshot().length, 0);

  const world = createWorld();
  assert.equal((await world.service.onClientMessage(clientMessage({ sender: 'ADMIN' }))).reason, 'ADMIN_MESSAGE_IGNORED');
  assert.equal((await world.service.onClientMessage(clientMessage({ channel: 'EMAIL' }))).reason, 'INVALID_CHANNEL');
  assert.equal((await world.service.onClientMessage(clientMessage({ sourceMessageId: '' }))).reason, 'INVALID_MESSAGE_REFERENCE');
  assert.equal((await world.service.onClientMessage(clientMessage({ inquiryId: '' }))).reason, 'INVALID_MESSAGE_REFERENCE');
  assert.equal((await world.service.onClientMessage(clientMessage({ text: '' }))).reason, 'NO_TEXT_CONTENT');
  assert.equal((await world.service.onClientMessage(clientMessage({ text: '[Image]' }))).reason, 'NO_TEXT_CONTENT');
  assert.equal(world.model.snapshot().length, 0);
  assert.equal(world.generateCalls.length, 0);
});

// ---------------------------------------------------------------------------
// Debounce, coalescing, duplicate prevention, no auto-delivery
// ---------------------------------------------------------------------------

test('debounce coalesces consecutive client messages into one draft and one OpenAI call', async () => {
  const world = createWorld();
  const first = clientMessage({ text: 'What is included in my plan?' });
  const created = await world.service.onClientMessage(first);
  assert.equal(created.enqueued, true);
  assert.equal(created.created, true);
  const draftId = created.draft._id;
  assert.equal(created.draft.status, AI_DRAFT_STATUS.PENDING_GENERATION);
  assert.equal(created.draft.activeQueueKey, 'PLAN_CHAT:inquiry-a');
  assert.equal(created.draft.clientMessageCount, 1);
  assert.equal(created.draft.nextAttemptAt.getTime(), world.now().getTime() + world.getConfig().generationDelayMs);

  world.advanceMs(5000);
  const second = clientMessage({ text: 'And how many revisions?' });
  const coalesced = await world.service.onClientMessage(second);
  assert.equal(coalesced.enqueued, true);
  assert.equal(coalesced.coalesced, true);
  assert.equal(coalesced.draft._id, draftId);
  assert.equal(coalesced.draft.clientMessageCount, 2);
  assert.deepEqual(coalesced.draft.triggerMessageIds, [first.sourceMessageId, second.sourceMessageId]);
  assert.equal(coalesced.draft.latestClientMessageId, second.sourceMessageId);
  assert.equal(coalesced.draft.latestClientMessageText, second.text);
  assert.equal(coalesced.draft.nextAttemptAt.getTime(), world.now().getTime() + world.getConfig().generationDelayMs);
  assert.equal(world.model.snapshot().length, 1);
  assert.equal(world.generateCalls.length, 0);

  // Still inside the debounce window: no API call.
  let summary = await world.service.runOnce({ now: world.now() });
  assert.equal(summary.processed, 0);
  assert.equal(world.generateCalls.length, 0);

  world.setNow(new Date(coalesced.draft.nextAttemptAt));
  summary = await world.service.runOnce({ now: world.now() });
  assert.equal(summary.processed, 1);
  assert.equal(summary.ready, 1);
  assert.equal(world.generateCalls.length, 1);

  const finalDraft = world.draft(draftId);
  assert.equal(finalDraft.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.match(finalDraft.draftText, /review this/);
  assert.equal(finalDraft.language, 'en');
  assert.equal(finalDraft.aiMeta.usage.totalTokens, 150);
  assert.equal(finalDraft.aiMeta.usage.inputTokens, 120);
  assert.equal(finalDraft.aiMeta.usage.outputTokens, 30);
  assert.equal(finalDraft.aiMeta.estimatedCostUsd, 0.001);
  assert.equal(finalDraft.aiMeta.requestId, 'req-test-1');
  assert.equal(finalDraft.aiMeta.model, 'gpt-5.4-mini');
  assert.equal(finalDraft.aiMeta.promptVersion, 'v1');
  assert.equal(finalDraft.aiMeta.generatedAt.getTime(), world.now().getTime());
  assert.equal(finalDraft.contextSnapshot.latestClientMessage.text, second.text);
  assert.equal(finalDraft.contextExpiresAt.getTime(), world.now().getTime() + 30 * 24 * 60 * 60 * 1000);
  assert.equal(finalDraft.review.decision, 'PENDING');
  assert.equal(finalDraft.error.code, null);
  assert.equal(finalDraft.lockedAt, undefined);
  assert.equal(finalDraft.activeQueueKey, undefined);
  assert.deepEqual(finalDraft.auditEvents.map(event => event.type), [
    'QUEUED_FOR_GENERATION',
    'COALESCED_CLIENT_MESSAGE',
    'GENERATION_STARTED',
    'DRAFT_READY_FOR_REVIEW',
  ]);

  // Both triggering messages are owned by the same draft: duplicate prevention.
  const duplicateFirst = await world.service.onClientMessage(first);
  assert.equal(duplicateFirst.enqueued, false);
  assert.equal(duplicateFirst.duplicate, true);
  const duplicateSecond = await world.service.onClientMessage(second);
  assert.equal(duplicateSecond.duplicate, true);
  assert.equal(world.model.snapshot().length, 1);

  // No regeneration of a finished draft.
  summary = await world.service.runOnce({ now: world.now() });
  assert.equal(summary.processed, 0);
  assert.equal(world.generateCalls.length, 1);

  // Main-admin reviewer notifications only; nothing is sent to the client.
  assert.equal(world.notifications.length, 2);
  assert.deepEqual(world.notifications.map(notification => notification.recipientId), ['admin-1', 'admin-2']);
  for (const notification of world.notifications) {
    assert.equal(notification.type, 'AI_DRAFT_READY');
    assert.equal(notification.relatedEntity.entityType, 'AI_DRAFT');
    assert.equal(notification.relatedEntity.entityId, draftId);
    assert.equal(notification.notifyByEmail, false);
    assert.equal(notification.notifyByPush, true);
    assert.equal(notification.pushUrl, `/ai-inbox?draftId=${draftId}`);
  }
  assert.equal(world.notifications.some(notification => notification.recipientId === 'client-a'), false);
  assert.notEqual(finalDraft.status, AI_DRAFT_STATUS.DELIVERED);
  assert.equal(finalDraft.delivery.deliveredAt, null);
  assert.equal(world.loggerErrors.length, 0);
});

test('a new client message after review creates a fresh draft and daily per-client limit applies', async () => {
  const world = createWorld({ config: makeConfig({ AI_ASSISTANT_MAX_DRAFTS_PER_CLIENT_PER_DAY: '2' }) });
  const first = await world.service.onClientMessage(clientMessage({ text: 'First question' }));
  world.setNow(new Date(first.draft.nextAttemptAt));
  await world.service.runOnce({ now: world.now() });
  assert.equal(world.generateCalls.length, 1);

  const second = await world.service.onClientMessage(clientMessage({ text: 'Second question' }));
  assert.equal(second.enqueued, true);
  assert.equal(second.created, true);
  assert.notEqual(second.draft._id, first.draft._id);
  assert.equal(second.draft.conversationKey, 'PLAN_CHAT:inquiry-a');
  assert.equal(world.model.snapshot().length, 2);

  const third = await world.service.onClientMessage(clientMessage({ text: 'Third question' }));
  assert.equal(third.enqueued, false);
  assert.equal(third.reason, 'CLIENT_DAILY_DRAFT_LIMIT');
  assert.equal(world.model.snapshot().length, 2);
  assert.equal(world.generateCalls.length, 1);
});

test('service stores English, Hindi and Hinglish drafts with matching language metadata', async () => {
  const cases = [
    { language: 'en', reply: 'Thank you. Our team will review this and reply manually.' },
    { language: 'hi', reply: 'धन्यवाद। हमारी टीम इसकी समीक्षा करके मैन्युअल रूप से उत्तर देगी।' },
    { language: 'hinglish', reply: 'Dhanyavaad. Team is request ko review karke manually reply karegi.' },
  ];
  for (const item of cases) {
    const world = createWorld({
      generateDraft: async () => successResult({ language: item.language, reply: item.reply }),
    });
    const queued = await world.service.onClientMessage(clientMessage({ text: `Question for ${item.language}` }));
    world.setNow(new Date(queued.draft.nextAttemptAt));
    const summary = await world.service.runOnce({ now: world.now() });
    assert.equal(summary.ready, 1, item.language);
    const stored = world.draft(queued.draft._id);
    assert.equal(stored.language, item.language);
    assert.equal(stored.draftText, item.reply);
    assert.equal(stored.contextSnapshot.latestClientMessage.text, `Question for ${item.language}`);
    assert.equal(world.notifications.length, 2);
  }
});

test('drafts and context snapshots remain scoped to their own client', async () => {
  const world = createWorld();
  const first = await world.service.onClientMessage(clientMessage({
    clientId: 'client-a', inquiryId: 'inquiry-a', text: 'Client A question',
  }));
  const second = await world.service.onClientMessage(clientMessage({
    clientId: 'client-b', inquiryId: 'inquiry-b', text: 'Client B question',
  }));
  assert.equal(first.created, true);
  assert.equal(second.created, true);
  assert.notEqual(first.draft._id, second.draft._id);
  assert.equal(second.draft.clientId, 'client-b');
  assert.equal(second.draft.conversationKey, 'PLAN_CHAT:inquiry-b');

  world.setNow(new Date(Math.max(first.draft.nextAttemptAt.getTime(), second.draft.nextAttemptAt.getTime())));
  const summary = await world.service.runOnce({ now: world.now() });
  assert.equal(summary.ready, 2);
  assert.equal(world.generateCalls.length, 2);
  assert.equal(world.draft(first.draft._id).contextSnapshot.latestClientMessage.text, 'Client A question');
  assert.equal(world.draft(second.draft._id).contextSnapshot.latestClientMessage.text, 'Client B question');
  assert.equal(world.notifications.length, 4);
  assert.equal(
    world.notifications.some(notification => notification.recipientId === 'client-a' || notification.recipientId === 'client-b'),
    false
  );
});

// ---------------------------------------------------------------------------
// Admin manual reply conflicts
// ---------------------------------------------------------------------------

test('Admin manual reply supersedes pending drafts and stale generation without notification', async () => {
  const pre = createWorld();
  const queued = await pre.service.onClientMessage(clientMessage({ text: 'Pre-generation question' }));
  const superseded = await pre.service.onAdminReply({
    channel: 'PLAN_CHAT', inquiryId: 'inquiry-a', adminId: 'admin-1',
  });
  assert.equal(superseded.updated, 1);
  assert.equal(pre.generateCalls.length, 0);
  const preDraft = pre.draft(queued.draft._id);
  assert.equal(preDraft.status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(preDraft.supersededReason, 'ADMIN_REPLIED');
  assert.equal(preDraft.error.code, 'ADMIN_ALREADY_REPLIED');
  assert.equal(preDraft.activeQueueKey, undefined);
  assert.equal(preDraft.auditEvents.at(-1).type, 'SUPERSEDED_ADMIN_REPLIED');
  assert.equal(preDraft.auditEvents.at(-1).actorId, 'admin-1');
  pre.setNow(new Date(queued.draft.nextAttemptAt));
  const preSummary = await pre.service.runOnce({ now: pre.now() });
  assert.equal(preSummary.processed, 0);
  assert.equal(pre.generateCalls.length, 0);
  assert.equal(pre.notifications.length, 0);

  // Real concurrency: Admin replies while the OpenAI request is in flight.
  let inFlightWorld;
  inFlightWorld = createWorld({
    generateDraft: async () => {
      await inFlightWorld.service.onAdminReply({
        channel: 'PLAN_CHAT', inquiryId: 'inquiry-a', adminId: 'admin-2',
      });
      inFlightWorld.setCheckState(async () => ({ ok: false, state: 'ADMIN_ALREADY_REPLIED' }));
      return successResult({ reply: 'Draft that must not be reviewed.' });
    },
  });
  const inFlightQueued = await inFlightWorld.service.onClientMessage(clientMessage({ text: 'In-flight question' }));
  inFlightWorld.setNow(new Date(inFlightQueued.draft.nextAttemptAt));
  const inFlightSummary = await inFlightWorld.service.runOnce({ now: inFlightWorld.now() });
  assert.equal(inFlightSummary.superseded, 1);
  assert.equal(inFlightSummary.ready, 0);
  assert.equal(inFlightWorld.generateCalls.length, 1);
  assert.equal(inFlightWorld.notifications.length, 0);
  const inFlightDraft = inFlightWorld.draft(inFlightQueued.draft._id);
  assert.equal(inFlightDraft.status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(inFlightDraft.supersededReason, 'ADMIN_REPLIED');
  assert.equal(inFlightDraft.aiMeta.usage.totalTokens, 150);
  assert.equal(inFlightDraft.aiMeta.estimatedCostUsd, 0.001);
  assert.equal(inFlightDraft.auditEvents.some(event => event.type === 'SUPERSEDED_ADMIN_REPLIED'), true);
  assert.equal(inFlightDraft.auditEvents.at(-1).type, 'DRAFT_GENERATED_AFTER_STATUS_CHANGE');

  // Post-generation state check alone also discards the draft safely.
  let staleWorld;
  staleWorld = createWorld({
    generateDraft: async () => {
      staleWorld.setCheckState(async () => ({ ok: false, state: 'ADMIN_ALREADY_REPLIED' }));
      return successResult({ reply: 'Stale draft.' });
    },
  });
  const staleQueued = await staleWorld.service.onClientMessage(clientMessage({ text: 'Stale question' }));
  staleWorld.setNow(new Date(staleQueued.draft.nextAttemptAt));
  const staleSummary = await staleWorld.service.runOnce({ now: staleWorld.now() });
  assert.equal(staleSummary.superseded, 1);
  assert.equal(staleWorld.notifications.length, 0);
  const staleDraft = staleWorld.draft(staleQueued.draft._id);
  assert.equal(staleDraft.status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(staleDraft.supersededReason, 'ADMIN_REPLIED');
  assert.equal(staleDraft.draftText, 'Stale draft.');
  assert.equal(staleDraft.contextSnapshot, null);
  assert.equal(staleDraft.aiMeta.estimatedCostUsd, 0.001);
  assert.equal(staleDraft.auditEvents.at(-1).type, 'DRAFT_GENERATED_BUT_SUPERSEDED');

  // A manual reply after a draft reached PENDING_REVIEW also closes it.
  const reviewed = createWorld();
  const reviewQueued = await reviewed.service.onClientMessage(clientMessage({ text: 'Review question' }));
  reviewed.setNow(new Date(reviewQueued.draft.nextAttemptAt));
  await reviewed.service.runOnce({ now: reviewed.now() });
  assert.equal(reviewed.draft(reviewQueued.draft._id).status, AI_DRAFT_STATUS.PENDING_REVIEW);
  const closed = await reviewed.service.onAdminReply({
    channel: 'PLAN_CHAT', inquiryId: 'inquiry-a', adminId: 'admin-1',
  });
  assert.equal(closed.updated, 1);
  assert.equal(reviewed.draft(reviewQueued.draft._id).status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(reviewed.draft(reviewQueued.draft._id).supersededReason, 'ADMIN_REPLIED');
});

// ---------------------------------------------------------------------------
// Hard budget enforcement
// ---------------------------------------------------------------------------

test('hard budget preflight skips generation before any API call for daily and monthly caps', async () => {
  const daily = createWorld();
  await daily.model.create({
    channel: AI_DRAFT_CHANNELS.PLAN_CHAT,
    conversationKey: 'PLAN_CHAT:old',
    clientId: 'client-old',
    sourceMessageId: 'old-daily',
    latestClientMessageId: 'old-daily',
    status: AI_DRAFT_STATUS.PENDING_REVIEW,
    aiMeta: { generatedAt: daily.now(), estimatedCostUsd: 1.9999 },
  });
  const dailyQueued = await daily.service.onClientMessage(clientMessage({ text: 'Daily budget question' }));
  daily.setNow(new Date(dailyQueued.draft.nextAttemptAt));
  const dailySummary = await daily.service.runOnce({ now: daily.now() });
  assert.equal(dailySummary.budgetSkipped, 1);
  assert.equal(daily.generateCalls.length, 0);
  const dailyDraft = daily.draft(dailyQueued.draft._id);
  assert.equal(dailyDraft.status, AI_DRAFT_STATUS.BUDGET_SKIPPED);
  assert.equal(dailyDraft.error.code, 'BUDGET_LIMIT');
  assert.equal(dailyDraft.auditEvents.at(-1).type, 'BUDGET_SKIPPED');
  assert.equal(dailyDraft.activeQueueKey, undefined);
  assert.equal(daily.notifications.length, 0);
  const dailySpend = await daily.service.spendSummary(daily.now());
  assert.equal(dailySpend.dayCostUsd, 1.9999);
  assert.equal(dailySpend.monthCostUsd, 1.9999);

  const monthly = createWorld();
  await monthly.model.create({
    channel: AI_DRAFT_CHANNELS.PLAN_CHAT,
    conversationKey: 'PLAN_CHAT:old-month',
    clientId: 'client-old',
    sourceMessageId: 'old-month',
    latestClientMessageId: 'old-month',
    status: AI_DRAFT_STATUS.PENDING_REVIEW,
    aiMeta: {
      generatedAt: new Date('2026-03-02T12:00:00.000Z'),
      estimatedCostUsd: 19.9999,
    },
  });
  const monthlyQueued = await monthly.service.onClientMessage(clientMessage({ text: 'Monthly budget question' }));
  monthly.setNow(new Date(monthlyQueued.draft.nextAttemptAt));
  const monthlySummary = await monthly.service.runOnce({ now: monthly.now() });
  assert.equal(monthlySummary.budgetSkipped, 1);
  assert.equal(monthly.generateCalls.length, 0);
  assert.equal(monthly.draft(monthlyQueued.draft._id).status, AI_DRAFT_STATUS.BUDGET_SKIPPED);
  assert.equal(monthly.notifications.length, 0);
  const monthlySpend = await monthly.service.spendSummary(monthly.now());
  assert.equal(monthlySpend.dayCostUsd, 0);
  assert.ok(monthlySpend.monthCostUsd >= 19.9999);
});

// ---------------------------------------------------------------------------
// Retry, failure handling, stale lock recovery, retention
// ---------------------------------------------------------------------------

test('concurrent workers share one budget lease and cannot overshoot the daily cap', async () => {
  const sharedModel = createInMemoryDraftModel();
  const sharedBudgetLock = createInMemoryBudgetLockModel();
  const env = { AI_ASSISTANT_DAILY_BUDGET_USD: '1', AI_ASSISTANT_MONTHLY_BUDGET_USD: '20' };

  let firstStartedResolve;
  const firstStarted = new Promise(resolve => { firstStartedResolve = resolve; });
  let releaseFirstResolve;
  const releaseFirst = new Promise(resolve => { releaseFirstResolve = resolve; });
  let secondGenerateCalls = 0;

  const workerA = createWorld({
    model: sharedModel,
    budgetLock: sharedBudgetLock,
    env,
    generateDraft: async () => {
      firstStartedResolve();
      await releaseFirst;
      return successResult({ reply: 'Worker A draft.', cost: 0.999 });
    },
  });
  const workerB = createWorld({
    model: sharedModel,
    budgetLock: sharedBudgetLock,
    env: { ...env, AI_ASSISTANT_GENERATION_DELAY_MS: '30000' },
    generateDraft: async () => {
      secondGenerateCalls += 1;
      return successResult({ reply: 'Worker B draft.', cost: 0.999 });
    },
  });

  const queuedA = await workerA.service.onClientMessage(clientMessage({
    clientId: 'client-a', inquiryId: 'inquiry-a', text: 'Worker A question',
  }));
  const queuedB = await workerB.service.onClientMessage(clientMessage({
    clientId: 'client-b', inquiryId: 'inquiry-b', text: 'Worker B question',
  }));
  // B's draft becomes due 10s after A's, so A's run never claims B's job.
  workerA.setNow(new Date(queuedA.draft.nextAttemptAt));
  workerB.setNow(new Date(queuedB.draft.nextAttemptAt));
  assert.ok(queuedB.draft.nextAttemptAt.getTime() > queuedA.draft.nextAttemptAt.getTime());

  const runA = workerA.service.runOnce({ now: workerA.now() });
  await firstStarted;
  assert.equal(sharedBudgetLock.snapshot().ownerId.startsWith('ai-worker:'), true);

  // Second worker cannot acquire the lease while the first paid call is in flight.
  const busyRun = await workerB.service.runOnce({ now: workerB.now() });
  assert.equal(busyRun.leaseBusy, true);
  assert.equal(busyRun.processed, 0);
  assert.equal(secondGenerateCalls, 0);
  assert.equal(sharedModel.get(queuedB.draft._id).status, AI_DRAFT_STATUS.PENDING_GENERATION);
  assert.equal(workerA.generateCalls.length, 1);

  releaseFirstResolve();
  const summaryA = await runA;
  assert.equal(summaryA.leaseBusy, false);
  assert.equal(summaryA.ready, 1);
  assert.equal(workerA.generateCalls.length, 1);
  assert.equal(workerA.draft(queuedA.draft._id).status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(sharedBudgetLock.snapshot().ownerId, null);
  assert.equal(new Date(sharedBudgetLock.snapshot().expiresAt).getTime(), 0);

  // Worker B retries after A's cost is persisted; the hard cap blocks it without
  // a second paid request (0.999 spent + conservative projection > 1.00 cap).
  const cappedRun = await workerB.service.runOnce({ now: workerB.now() });
  assert.equal(cappedRun.leaseBusy, false);
  assert.equal(cappedRun.budgetSkipped, 1);
  assert.equal(secondGenerateCalls, 0);
  const cappedDraft = workerB.draft(queuedB.draft._id);
  assert.equal(cappedDraft.status, AI_DRAFT_STATUS.BUDGET_SKIPPED);
  assert.equal(cappedDraft.error.code, 'BUDGET_LIMIT');
  assert.equal(cappedDraft.activeQueueKey, undefined);
  assert.equal(sharedBudgetLock.snapshot().ownerId, null);
});

test('budget lease is held by an active owner, taken over only after expiry and released after a run', async () => {
  const sharedModel = createInMemoryDraftModel();
  const sharedBudgetLock = createInMemoryBudgetLockModel();
  const world = createWorld({ model: sharedModel, budgetLock: sharedBudgetLock });
  const queued = await world.service.onClientMessage(clientMessage({ text: 'Lease expiry question' }));
  world.setNow(new Date(queued.draft.nextAttemptAt));
  const nowDate = world.now();

  // Active lease owned by another worker: this worker does not generate.
  sharedBudgetLock.setRaw({
    _id: BUDGET_LEASE_ID,
    ownerId: 'ai-worker:other-instance',
    acquiredAt: nowDate,
    expiresAt: new Date(nowDate.getTime() + 60000),
  });
  const activeRun = await world.service.runOnce({ now: nowDate });
  assert.equal(activeRun.leaseBusy, true);
  assert.equal(activeRun.processed, 0);
  assert.equal(world.generateCalls.length, 0);
  assert.equal(world.draft(queued.draft._id).status, AI_DRAFT_STATUS.PENDING_GENERATION);
  assert.equal(sharedBudgetLock.snapshot().ownerId, 'ai-worker:other-instance');

  // Crashed worker's expired lease is atomically taken over and then released.
  sharedBudgetLock.setRaw({
    _id: BUDGET_LEASE_ID,
    ownerId: 'ai-worker:crashed-instance',
    acquiredAt: new Date(nowDate.getTime() - 10 * 60 * 1000),
    expiresAt: new Date(nowDate.getTime() - 1000),
  });
  const takeoverRun = await world.service.runOnce({ now: nowDate });
  assert.equal(takeoverRun.leaseBusy, false);
  assert.equal(takeoverRun.ready, 1);
  assert.equal(world.generateCalls.length, 1);
  assert.equal(sharedBudgetLock.snapshot().ownerId, null);
  assert.equal(new Date(sharedBudgetLock.snapshot().expiresAt).getTime(), 0);

  // No lease document yet: the first worker bootstraps it and releases it.
  sharedBudgetLock.setRaw(null);
  const second = await world.service.onClientMessage(clientMessage({ text: 'Second lease question' }));
  world.setNow(new Date(second.draft.nextAttemptAt));
  const bootstrapRun = await world.service.runOnce({ now: world.now() });
  assert.equal(bootstrapRun.leaseBusy, false);
  assert.equal(bootstrapRun.ready, 1);
  assert.equal(world.generateCalls.length, 2);
  assert.equal(sharedBudgetLock.snapshot().ownerId, null);
});

test('retryable failures schedule retries; exhausted and non-retryable failures retain audit and usage', async () => {
  let attempts = 0;
  const retry = createWorld({
    env: { AI_ASSISTANT_MAX_JOB_ATTEMPTS: '2', OPENAI_RETRY_BASE_DELAY_MS: '1000' },
    generateDraft: async () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error('OpenAI request timed out');
        error.code = 'OPENAI_TIMEOUT';
        error.retryable = true;
        throw error;
      }
      return successResult({ reply: 'Recovered reply.' });
    },
  });
  const queued = await retry.service.onClientMessage(clientMessage({ text: 'Retry question' }));
  const dueAt = new Date(queued.draft.nextAttemptAt);
  retry.setNow(dueAt);
  const firstSummary = await retry.service.runOnce({ now: retry.now() });
  assert.equal(firstSummary.retriesScheduled, 1);
  assert.equal(firstSummary.ready, 0);
  assert.equal(retry.generateCalls.length, 1);
  const waiting = retry.draft(queued.draft._id);
  assert.equal(waiting.status, AI_DRAFT_STATUS.PENDING_GENERATION);
  assert.equal(waiting.attempts, 1);
  assert.equal(waiting.activeQueueKey, 'PLAN_CHAT:inquiry-a');
  assert.equal(waiting.error.code, 'OPENAI_TIMEOUT');
  assert.equal(waiting.error.retryable, true);
  assert.equal(waiting.auditEvents.at(-1).type, 'GENERATION_RETRY_SCHEDULED');
  assert.equal(waiting.nextAttemptAt.getTime(), dueAt.getTime() + 1000);
  assert.equal(retry.notifications.length, 0);

  retry.setNow(new Date(dueAt.getTime() + 500));
  const earlySummary = await retry.service.runOnce({ now: retry.now() });
  assert.equal(earlySummary.processed, 0);
  assert.equal(retry.generateCalls.length, 1);

  retry.setNow(new Date(dueAt.getTime() + 1000));
  const secondSummary = await retry.service.runOnce({ now: retry.now() });
  assert.equal(secondSummary.ready, 1);
  assert.equal(retry.generateCalls.length, 2);
  const done = retry.draft(queued.draft._id);
  assert.equal(done.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(done.attempts, 2);
  assert.equal(done.draftText, 'Recovered reply.');
  assert.equal(done.auditEvents.filter(event => event.type === 'GENERATION_STARTED').length, 2);

  // Retryable failure with maxJobAttempts=1 is terminal.
  let exhaustedCalls = 0;
  const exhausted = createWorld({
    env: { AI_ASSISTANT_MAX_JOB_ATTEMPTS: '1' },
    generateDraft: async () => {
      exhaustedCalls += 1;
      const error = new Error('rate limited');
      error.code = 'OPENAI_RATE_LIMITED';
      error.retryable = true;
      throw error;
    },
  });
  const exhaustedQueued = await exhausted.service.onClientMessage(clientMessage({ text: 'Exhausted question' }));
  exhausted.setNow(new Date(exhaustedQueued.draft.nextAttemptAt));
  const exhaustedSummary = await exhausted.service.runOnce({ now: exhausted.now() });
  assert.equal(exhaustedSummary.failed, 1);
  assert.equal(exhaustedCalls, 1);
  const exhaustedDraft = exhausted.draft(exhaustedQueued.draft._id);
  assert.equal(exhaustedDraft.status, AI_DRAFT_STATUS.GENERATION_FAILED);
  assert.equal(exhaustedDraft.error.code, 'OPENAI_RATE_LIMITED');
  assert.equal(exhaustedDraft.error.retryable, false);
  assert.equal(exhaustedDraft.activeQueueKey, undefined);
  exhausted.setNow(new Date(exhausted.now().getTime() + 60000));
  const exhaustedAgain = await exhausted.service.runOnce({ now: exhausted.now() });
  assert.equal(exhaustedAgain.processed, 0);
  assert.equal(exhaustedCalls, 1);

  // Rejected model output was still billed: usage/cost is retained permanently.
  const billed = createWorld({
    generateDraft: async () => {
      const error = new Error('AI output contains a disallowed promise');
      error.code = 'AI_POLICY_VIOLATION';
      error.retryable = false;
      error.usage = { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 0 };
      error.estimatedCostUsd = 0.003;
      error.usageEstimated = false;
      error.aiMeta = { model: 'gpt-5.4-mini', requestId: 'req-billed', latencyMs: 12, finishReason: 'completed' };
      throw error;
    },
  });
  const billedQueued = await billed.service.onClientMessage(clientMessage({ text: 'Policy question' }));
  billed.setNow(new Date(billedQueued.draft.nextAttemptAt));
  const billedSummary = await billed.service.runOnce({ now: billed.now() });
  assert.equal(billedSummary.failed, 1);
  const billedDraft = billed.draft(billedQueued.draft._id);
  assert.equal(billedDraft.status, AI_DRAFT_STATUS.GENERATION_FAILED);
  assert.equal(billedDraft.error.code, 'AI_POLICY_VIOLATION');
  assert.equal(billedDraft.error.retryable, false);
  assert.equal(billedDraft.aiMeta.usage.totalTokens, 120);
  assert.equal(billedDraft.aiMeta.usage.inputTokens, 100);
  assert.equal(billedDraft.aiMeta.usage.outputTokens, 20);
  assert.equal(billedDraft.aiMeta.estimatedCostUsd, 0.003);
  assert.equal(billedDraft.aiMeta.requestId, 'req-billed');
  assert.equal(billedDraft.aiMeta.generatedAt.getTime(), billed.now().getTime());
  assert.equal(billedDraft.auditEvents.at(-1).type, 'GENERATION_FAILED');
  assert.equal(billed.notifications.length, 0);
  const billedSpend = await billed.service.spendSummary(billed.now());
  assert.equal(billedSpend.monthCostUsd, 0.003);
  assert.equal(billedSpend.dayCostUsd, 0.003);
});

test('stale GENERATING locks are recovered safely, retried or failed after max attempts', async () => {
  const recoveredWorld = createWorld();
  const oldLock = new Date(recoveredWorld.now().getTime() - 10 * 60 * 1000);
  const stale = await recoveredWorld.model.create({
    channel: AI_DRAFT_CHANNELS.PLAN_CHAT,
    conversationKey: 'PLAN_CHAT:inquiry-a',
    clientId: 'client-a',
    inquiryId: 'inquiry-a',
    planId: 'plan-1',
    sourceMessageId: 'stale-recover',
    latestClientMessageId: 'stale-recover',
    latestClientMessageText: 'Stale recover question',
    triggerMessageIds: ['stale-recover'],
    status: AI_DRAFT_STATUS.GENERATING,
    attempts: 1,
    maxAttempts: 2,
    lockedAt: oldLock,
    nextAttemptAt: recoveredWorld.now(),
  });
  const recoveredSummary = await recoveredWorld.service.runOnce({ now: recoveredWorld.now() });
  assert.equal(recoveredSummary.recovered, 1);
  assert.equal(recoveredSummary.processed, 1);
  assert.equal(recoveredSummary.ready, 1);
  assert.equal(recoveredWorld.generateCalls.length, 1);
  const recovered = recoveredWorld.draft(stale._id);
  assert.equal(recovered.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(recovered.attempts, 2);
  assert.equal(recovered.lockedAt, undefined);
  assert.equal(recovered.auditEvents.some(event => event.type === 'STALE_GENERATION_RECOVERED'), true);

  const exhaustedWorld = createWorld();
  const oldLock2 = new Date(exhaustedWorld.now().getTime() - 10 * 60 * 1000);
  const staleFailed = await exhaustedWorld.model.create({
    channel: AI_DRAFT_CHANNELS.PLAN_CHAT,
    conversationKey: 'PLAN_CHAT:inquiry-a',
    clientId: 'client-a',
    inquiryId: 'inquiry-a',
    planId: 'plan-1',
    sourceMessageId: 'stale-failed',
    latestClientMessageId: 'stale-failed',
    latestClientMessageText: 'Stale failed question',
    triggerMessageIds: ['stale-failed'],
    status: AI_DRAFT_STATUS.GENERATING,
    attempts: 2,
    maxAttempts: 2,
    lockedAt: oldLock2,
    nextAttemptAt: exhaustedWorld.now(),
  });
  const failedSummary = await exhaustedWorld.service.runOnce({ now: exhaustedWorld.now() });
  assert.equal(failedSummary.recovered, 1);
  assert.equal(failedSummary.processed, 0);
  assert.equal(exhaustedWorld.generateCalls.length, 0);
  const failedDraft = exhaustedWorld.draft(staleFailed._id);
  assert.equal(failedDraft.status, AI_DRAFT_STATUS.GENERATION_FAILED);
  assert.equal(failedDraft.error.code, 'STALE_GENERATION_LOCK');
  assert.equal(failedDraft.lockedAt, null);
  assert.equal(failedDraft.auditEvents.at(-1).type, 'GENERATION_FAILED_STALE_LOCK');
});

test('stale GENERATING recovery defers to a newer pending draft without duplicating the queue key', async () => {
  const world = createWorld();
  const oldLock = new Date(world.now().getTime() - 10 * 60 * 1000);
  const stale = await world.model.create({
    channel: AI_DRAFT_CHANNELS.PLAN_CHAT,
    conversationKey: 'PLAN_CHAT:inquiry-a',
    clientId: 'client-a',
    inquiryId: 'inquiry-a',
    planId: 'plan-1',
    sourceMessageId: 'stale-conflict-old',
    latestClientMessageId: 'stale-conflict-old',
    latestClientMessageText: 'Old stale question',
    triggerMessageIds: ['stale-conflict-old'],
    status: AI_DRAFT_STATUS.GENERATING,
    attempts: 1,
    maxAttempts: 2,
    lockedAt: oldLock,
    nextAttemptAt: world.now(),
    activeQueueKey: null,
  });
  const newer = await world.model.create({
    channel: AI_DRAFT_CHANNELS.PLAN_CHAT,
    conversationKey: 'PLAN_CHAT:inquiry-a',
    clientId: 'client-a',
    inquiryId: 'inquiry-a',
    planId: 'plan-1',
    sourceMessageId: 'stale-conflict-new',
    latestClientMessageId: 'stale-conflict-new',
    latestClientMessageText: 'Newer question',
    triggerMessageIds: ['stale-conflict-new'],
    status: AI_DRAFT_STATUS.PENDING_GENERATION,
    attempts: 0,
    maxAttempts: 2,
    activeQueueKey: 'PLAN_CHAT:inquiry-a',
    nextAttemptAt: world.now(),
  });

  const summary = await world.service.runOnce({ now: world.now() });
  assert.equal(summary.recovered, 1);
  assert.equal(summary.processed, 1);
  assert.equal(summary.ready, 1);
  assert.equal(world.generateCalls.length, 1);
  const oldDraft = world.draft(stale._id);
  assert.equal(oldDraft.status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(oldDraft.supersededReason, 'NEWER_DRAFT_PENDING');
  assert.equal(oldDraft.error.code, 'NEWER_DRAFT_PENDING');
  assert.equal(oldDraft.activeQueueKey, undefined);
  assert.equal(oldDraft.auditEvents.at(-1).type, 'STALE_GENERATION_SUPERSEDED');
  assert.equal(world.draft(newer._id).status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(world.buildContextCalls.length, 1);
  assert.equal(world.buildContextCalls[0].draft._id, newer._id);
});

test('context snapshots expire by configurable retention while draft and audit history remain', async () => {
  const world = createWorld({ env: { AI_ASSISTANT_CONTEXT_RETENTION_DAYS: '30' } });
  const queued = await world.service.onClientMessage(clientMessage({ text: 'Retention question' }));
  const runAt = new Date(queued.draft.nextAttemptAt);
  world.setNow(runAt);
  await world.service.runOnce({ now: world.now() });
  const generated = world.draft(queued.draft._id);
  assert.ok(generated.contextSnapshot);
  assert.equal(generated.contextExpiresAt.getTime(), runAt.getTime() + 30 * 24 * 60 * 60 * 1000);

  world.setNow(new Date(generated.contextExpiresAt.getTime() + 1000));
  const summary = await world.service.runOnce({ now: world.now() });
  assert.equal(summary.expiredSnapshots, 1);
  const expired = world.draft(queued.draft._id);
  assert.equal(expired.contextSnapshot, null);
  assert.equal(expired.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.match(expired.draftText, /review this/);
  assert.equal(expired.aiMeta.usage.totalTokens, 150);
  assert.equal(expired.aiMeta.estimatedCostUsd, 0.001);
  assert.equal(expired.auditEvents.some(event => event.type === 'DRAFT_READY_FOR_REVIEW'), true);
  assert.equal(expired.auditEvents.at(-1).type, 'CONTEXT_SNAPSHOT_EXPIRED');

  const noSnapshot = createWorld({ env: { AI_ASSISTANT_CONTEXT_RETENTION_DAYS: '0' } });
  const noSnapshotQueued = await noSnapshot.service.onClientMessage(clientMessage({ text: 'No snapshot question' }));
  noSnapshot.setNow(new Date(noSnapshotQueued.draft.nextAttemptAt));
  await noSnapshot.service.runOnce({ now: noSnapshot.now() });
  const noSnapshotDraft = noSnapshot.draft(noSnapshotQueued.draft._id);
  assert.equal(noSnapshotDraft.contextSnapshot, null);
  assert.equal(noSnapshotDraft.contextExpiresAt, null);
  assert.equal(noSnapshotDraft.status, AI_DRAFT_STATUS.PENDING_REVIEW);
});

test('context ownership failures skip generation and pre-call stale checks prevent API calls', async () => {
  const ownership = createWorld({
    buildContext: async () => ({ ok: false, reason: 'OWNERSHIP_NOT_VERIFIED' }),
  });
  const ownershipQueued = await ownership.service.onClientMessage(clientMessage({
    text: 'Cross-client attempt', clientId: 'client-a', inquiryId: 'inquiry-b',
  }));
  ownership.setNow(new Date(ownershipQueued.draft.nextAttemptAt));
  const ownershipSummary = await ownership.service.runOnce({ now: ownership.now() });
  assert.equal(ownershipSummary.skipped, 1);
  assert.equal(ownership.generateCalls.length, 0);
  const ownershipDraft = ownership.draft(ownershipQueued.draft._id);
  assert.equal(ownershipDraft.status, AI_DRAFT_STATUS.SKIPPED);
  assert.equal(ownershipDraft.error.code, 'OWNERSHIP_NOT_VERIFIED');
  assert.equal(ownership.notifications.length, 0);

  const adminReplied = createWorld({
    buildContext: async () => ({ ok: false, reason: 'ADMIN_ALREADY_REPLIED' }),
  });
  const adminQueued = await adminReplied.service.onClientMessage(clientMessage({ text: 'Already answered' }));
  adminReplied.setNow(new Date(adminQueued.draft.nextAttemptAt));
  const adminSummary = await adminReplied.service.runOnce({ now: adminReplied.now() });
  assert.equal(adminSummary.superseded, 1);
  assert.equal(adminReplied.generateCalls.length, 0);
  const adminDraft = adminReplied.draft(adminQueued.draft._id);
  assert.equal(adminDraft.status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(adminDraft.supersededReason, 'ADMIN_REPLIED');
  assert.equal(adminDraft.auditEvents.at(-1).type, 'DRAFT_SUPERSEDED_ADMIN_REPLIED');
  assert.equal(adminReplied.notifications.length, 0);

  const preCall = createWorld();
  let preCallChecks = 0;
  preCall.setCheckState(async () => {
    preCallChecks += 1;
    return { ok: false, state: 'NEWER_CLIENT_MESSAGE' };
  });
  const preCallQueued = await preCall.service.onClientMessage(clientMessage({ text: 'Superseded before call' }));
  preCall.setNow(new Date(preCallQueued.draft.nextAttemptAt));
  const preCallSummary = await preCall.service.runOnce({ now: preCall.now() });
  assert.equal(preCallSummary.superseded, 1);
  assert.equal(preCall.generateCalls.length, 0);
  const preCallDraft = preCall.draft(preCallQueued.draft._id);
  assert.equal(preCallDraft.status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(preCallDraft.supersededReason, 'NEWER_CLIENT_MESSAGE');
  assert.equal(preCallDraft.auditEvents.at(-1).type, 'DRAFT_SUPERSEDED_NEWER_MESSAGE');
  assert.equal(preCall.notifications.length, 0);
  assert.equal(preCallChecks >= 1, true);
});

// ---------------------------------------------------------------------------
// Static safety contracts
// ---------------------------------------------------------------------------

test('AI services never write CRM chat records or auto-deliver to clients', () => {
  const serviceSource = readSource('src/services/ai/aiDraftService.js');
  const contextSource = readSource('src/services/ai/aiContextBuilder.js');
  const openAiSource = readSource('src/services/ai/aiOpenAIClient.js');
  const routeClient = readSource('src/routes/client.js');
  const routeAdmin = readSource('src/routes/admin.js');

  // The service only mutates AiDraft and the AiBudgetLock lease document; no
  // conversation/delivery transport exists.
  const mutations = serviceSource.match(/([A-Za-z0-9_.]+)\.(create|updateOne|updateMany|findOneAndUpdate)\(/g) || [];
  assert.ok(mutations.length > 0);
  for (const call of mutations) assert.match(call, /^deps\.(AiDraft|AiBudgetLock)\./);
  assert.match(serviceSource, /deps\.AiBudgetLock\.findOneAndUpdate\(/);
  assert.doesNotMatch(serviceSource, /PlanInquiry|Task\.|sendMessageNotification|pushNotificationService|emailService|resend|DELIVERED/);
  assert.doesNotMatch(contextSource, /\.(create|save|updateOne|updateMany|findOneAndUpdate|deleteOne|insertMany)\(/);
  assert.doesNotMatch(openAiSource, /\btools\s*:|functions\s*:|previous_response_id\s*:/);

  // Existing route hooks are error-isolated and non-blocking.
  assert.equal((routeClient.match(/notifyClientMessage\(\{/g) || []).length, 2);
  assert.equal((routeClient.match(/\[AI ASSISTANT\] .* enqueue hook error \(non-blocking\)/g) || []).length, 2);
  assert.equal((routeAdmin.match(/Promise\.resolve\(onAdminReply\(\{/g) || []).length, 2);
  // Each hook has two isolated catch paths (promise catch and outer try/catch).
  assert.equal((routeAdmin.match(/\[AI ASSISTANT\] .* stale hook error \(non-blocking\)/g) || []).length, 4);
});
