'use strict';

// Phase 1 staging verification: MongoDB indexes, duplicate protection, queue /
// multi-worker concurrency, budget safety, disabled-by-default and egress.
// Runs ONLY against a disposable local MongoDB staging database.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const https = require('node:https');
const mongoose = require('mongoose');

// Safe local-only environment: never load dotenv, never use a real key.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase1-staging-test-secret';
process.env.MAIN_ADMIN_IDENTIFIER = process.env.MAIN_ADMIN_IDENTIFIER || 'staging-main-admin@goviralads.test';
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_PASS;
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

const ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_URI = 'mongodb://127.0.0.1:27031/gva_ai_phase1_staging_service';
const STAGING_URI = process.env.AI_PHASE1_STAGING_URI || DEFAULT_URI;

(function assertDisposableStagingUri(uri) {
  const parsed = new URL(uri);
  assert.ok(['127.0.0.1', 'localhost'].includes(parsed.hostname), 'Staging URI must target localhost/127.0.0.1 only');
  const dbName = parsed.pathname.replace(/^\//, '');
  assert.ok(dbName.startsWith('gva_ai_phase1_staging_'), 'Staging URI must use a dedicated gva_ai_phase1_staging_ database');
})(STAGING_URI);

// ---- Egress spy: localhost allowed, every external network call is blocked and recorded.
const egress = {
  externalFetch: [],
  externalHttps: [],
  externalHttp: [],
  localFetch: 0,
  localHttps: 0,
  localHttp: 0,
};
const isLocalHost = (hostname) => hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';

const realFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : (input && input.url) || String(input);
  let hostname = '';
  try { hostname = new URL(url).hostname; } catch (_) { hostname = ''; }
  if (!isLocalHost(hostname)) {
    egress.externalFetch.push(url);
    throw new Error(`BLOCKED_EXTERNAL_EGRESS_FETCH: ${url}`);
  }
  egress.localFetch += 1;
  return realFetch(input, init);
};

function hostOf(urlOrOptions) {
  if (typeof urlOrOptions === 'string') {
    try { return new URL(urlOrOptions).hostname; } catch (_) { return ''; }
  }
  if (urlOrOptions instanceof URL) return urlOrOptions.hostname;
  return (urlOrOptions && (urlOrOptions.hostname || urlOrOptions.host)) || '';
}
for (const [mod, name, bucket] of [[https, 'https', 'externalHttps'], [http, 'http', 'externalHttp']]) {
  const realRequest = mod.request;
  mod.request = function patchedRequest(urlOrOptions, ...rest) {
    const host = hostOf(urlOrOptions);
    if (!isLocalHost(host)) {
      egress[bucket].push(host || String(urlOrOptions));
      throw new Error(`BLOCKED_EXTERNAL_EGRESS_${name.toUpperCase()}: ${host}`);
    }
    egress[`local${name === 'https' ? 'Https' : 'Http'}`] += 1;
    return realRequest.call(this, urlOrOptions, ...rest);
  };
}

// ---- Modules under test (root node_modules mongoose instance).
const { AiDraft, AI_DRAFT_CHANNELS, AI_DRAFT_STATUS } = require('../../src/models/AiDraft');
const { AiBudgetLock, BUDGET_LEASE_ID } = require('../../src/models/AiBudgetLock');
const { getAiConfig, MONTHLY_BUDGET_HARD_CAP_USD } = require('../../src/services/ai/aiConfig');
const aiPricing = require('../../src/services/ai/aiPricing');
const { getPromptTemplate, validateModelOutput } = require('../../src/services/ai/aiPromptBuilder');
const { generateDraft, estimatePromptChars, buildRequestBody, AiOpenAIError } = require('../../src/services/ai/aiOpenAIClient');
const {
  createAiDraftService,
  buildConversationKey,
  startOfUtcDay,
  startOfUtcMonth,
} = require('../../src/services/ai/aiDraftService');

const NOW = new Date('2026-09-15T10:00:00.000Z');
const newId = () => new mongoose.Types.ObjectId();
const CLIENT_ID = newId();
const ADMIN_ID = newId();

const STUB_CONTEXT = Object.freeze({
  channel: 'PLAN_CHAT',
  client: { name: 'Staging Client', preferredLanguage: 'en', languageHint: 'en' },
  conversation: { plan: { title: 'Mock Plan', description: 'Mock plan description' }, latestOrder: null },
  recentMessages: [{ sender: 'CLIENT', text: 'Hello, I need details about this plan.', createdAt: NOW.toISOString() }],
  latestClientMessage: {
    text: 'Hello, I need details about this plan.',
    createdAt: NOW.toISOString(),
    messageId: String(newId()),
  },
});

function stagingConfig(overrides = {}) {
  return {
    enabled: true,
    apiKey: 'sk-staging-mock-key-do-not-use',
    runnable: true,
    model: 'gpt-5.4-mini',
    promptVersion: 'v1',
    responsesUrl: 'https://api.openai.com/v1/responses',
    timeoutMs: 5000,
    maxRetries: 0,
    maxOutputTokens: 600,
    retryBaseDelayMs: 100,
    staleLockMs: 120000,
    maxContextMessages: 20,
    maxContextChars: 12000,
    generationDelayMs: 20000,
    maxDraftsPerClientPerDay: 50,
    dailyBudgetUsd: 2,
    monthlyBudgetUsd: 20,
    contextRetentionDays: 180,
    maxJobAttempts: 2,
    workerIntervalMs: 15000,
    maxJobsPerRun: 5,
    ...overrides,
  };
}

function makeResult(overrides = {}) {
  const model = overrides.model || 'gpt-5.4-mini';
  const pricing = aiPricing.getModelPricing(model, {});
  const inputTokens = overrides.inputTokens === undefined ? 1000 : overrides.inputTokens;
  const outputTokens = overrides.outputTokens === undefined ? 200 : overrides.outputTokens;
  const usage = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cachedInputTokens: 0 };
  return {
    output: {
      draftReply: overrides.draftReply || 'Hello, thank you for your message. Our team will review and respond shortly.',
      language: overrides.language || 'en',
      confidence: overrides.confidence === undefined ? 0.9 : overrides.confidence,
      needsHuman: Boolean(overrides.needsHuman),
      flags: overrides.flags || [],
    },
    usage,
    usageEstimated: false,
    estimatedCostUsd: aiPricing.calculateCostUsd(usage, pricing),
    aiMeta: {
      model,
      requestId: overrides.requestId || 'mock-request-id',
      latencyMs: overrides.latencyMs === undefined ? 12 : overrides.latencyMs,
      finishReason: 'completed',
    },
  };
}

function silentLogger() {
  const logs = [];
  return { logs, logger: { log() {}, info() {}, warn() {}, error: (...args) => logs.push(args.join(' ')) } };
}

function makeService(options = {}) {
  const config = stagingConfig(options.config || {});
  const generateCalls = [];
  const notifications = [];
  const { logs, logger } = options;
  const defaultGenerate = async (args) => {
    generateCalls.push(args);
    return options.result ? options.result() : makeResult();
  };
  const service = createAiDraftService({
    ...(options.overrides || {}),
    getAiConfig: options.getAiConfig || (() => config),
    now: options.now || (() => new Date(NOW)),
    buildContext: options.buildContext || (async () => ({ ok: true, context: STUB_CONTEXT })),
    checkConversationState: options.checkConversationState || (async () => ({ ok: true, state: 'AWAITING_REPLY' })),
    getPromptTemplate: options.getPromptTemplate || getPromptTemplate,
    generateDraft: options.generateDraft || defaultGenerate,
    getModelPricing: (model) => aiPricing.getModelPricing(model, {}),
    findMainAdmins: async () => [{ _id: ADMIN_ID }],
    createNotification: async (data) => {
      notifications.push(data);
      return data;
    },
    logger: logger || silentLogger().logger,
  });
  return { service, config, generateCalls, notifications, logs };
}

async function createDraft(overrides = {}) {
  const channel = overrides.channel || AI_DRAFT_CHANNELS.PLAN_CHAT;
  const sourceMessageId = overrides.sourceMessageId || newId();
  const conversationKey = overrides.conversationKey || `${channel}:${newId()}`;
  const base = {
    channel,
    conversationKey,
    activeQueueKey: conversationKey,
    clientId: CLIENT_ID,
    inquiryId: channel === AI_DRAFT_CHANNELS.PLAN_CHAT ? newId() : null,
    taskId: channel === AI_DRAFT_CHANNELS.TASK_CHAT ? newId() : null,
    planId: newId(),
    sourceMessageId,
    sourceSenderId: CLIENT_ID,
    sourceMessageText: 'Hello staging',
    latestClientMessageId: sourceMessageId,
    latestClientMessageText: 'Hello staging',
    triggerMessageIds: [sourceMessageId],
    coalescedMessageIds: [],
    clientMessageCount: 1,
    lastClientMessageAt: NOW,
    status: AI_DRAFT_STATUS.PENDING_GENERATION,
    attempts: 0,
    maxAttempts: 2,
    nextAttemptAt: new Date(NOW.getTime() - 1000),
    auditEvents: [{ type: 'QUEUED_FOR_GENERATION', at: NOW, actorId: null, meta: {} }],
  };
  return AiDraft.create({ ...base, ...overrides });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function indexSignature(key) {
  return JSON.stringify(Object.keys(key).sort().map(k => [k, key[k]]));
}

test.before(async () => {
  await mongoose.connect(STAGING_URI, { serverSelectionTimeoutMS: 10000 });
  await mongoose.connection.dropDatabase();
  await Promise.all([AiDraft.init(), AiBudgetLock.init()]);
});

test.beforeEach(async () => {
  await Promise.all([AiDraft.deleteMany({}), AiBudgetLock.deleteMany({})]);
});

test.after(async () => {
  try {
    await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
  }
});

// =====================================================================
// 1. MongoDB index verification (actual staging DB vs Mongoose models)
// =====================================================================

test('STAGING-INDEX: AiDraft indexes exist and match the current Mongoose model', async () => {
  const raw = await mongoose.connection.db.collection('aidrafts').indexes();
  const report = raw.map(idx => ({
    name: idx.name,
    key: idx.key,
    unique: Boolean(idx.unique),
    partialFilterExpression: idx.partialFilterExpression || null,
  }));

  const expectedExplicit = [
    { key: { channel: 1, sourceMessageId: 1 }, unique: true },
    { key: { channel: 1, triggerMessageIds: 1 }, unique: true },
    { key: { activeQueueKey: 1 }, unique: true, partialFilterExpression: { activeQueueKey: { $type: 'string' } } },
    { key: { status: 1, nextAttemptAt: 1, createdAt: 1 } },
    { key: { status: 1, lockedAt: 1 } },
    { key: { conversationKey: 1, status: 1, createdAt: -1 } },
    { key: { clientId: 1, createdAt: -1 } },
    { key: { inquiryId: 1, createdAt: -1 } },
    { key: { taskId: 1, createdAt: -1 } },
    { key: { 'aiMeta.generatedAt': 1 } },
    { key: { contextExpiresAt: 1 } },
  ];
  const expectedFieldIndexes = [
    { channel: 1 }, { conversationKey: 1 }, { clientId: 1 }, { status: 1 },
  ];

  const bySignature = new Map();
  for (const idx of raw) {
    const sig = indexSignature(idx.key);
    assert.ok(!bySignature.has(sig), `Unexpected duplicate index key definition: ${sig}`);
    bySignature.set(sig, idx);
  }

  for (const exp of expectedExplicit) {
    const idx = bySignature.get(indexSignature(exp.key));
    assert.ok(idx, `Missing expected AiDraft index for key ${JSON.stringify(exp.key)}`);
    assert.equal(Boolean(idx.unique), Boolean(exp.unique), `unique mismatch for ${idx.name}`);
    if (exp.partialFilterExpression) {
      assert.deepEqual(idx.partialFilterExpression, exp.partialFilterExpression, `partial filter mismatch for ${idx.name}`);
    } else {
      assert.equal(idx.partialFilterExpression, undefined, `unexpected partial filter for ${idx.name}`);
    }
  }
  for (const key of expectedFieldIndexes) {
    assert.ok(bySignature.has(indexSignature(key)), `Missing field-level index ${JSON.stringify(key)}`);
  }

  // Every index declared by the Mongoose schema must be present in the DB.
  const declared = AiDraft.schema.indexes();
  for (const [keys, opts] of declared) {
    const idx = bySignature.get(indexSignature(keys));
    assert.ok(idx, `Schema-declared index missing in DB: ${JSON.stringify(keys)}`);
    assert.equal(Boolean(idx.unique), Boolean(opts.unique), `Schema/DB unique mismatch: ${JSON.stringify(keys)}`);
    if (opts.partialFilterExpression) {
      assert.deepEqual(idx.partialFilterExpression, opts.partialFilterExpression);
    }
  }

  // No unexpected non-_id index should exist.
  const expectedCount = 1 + expectedExplicit.length + expectedFieldIndexes.length;
  assert.equal(raw.length, expectedCount, `Unexpected index count; report=${JSON.stringify(report)}`);
  assert.ok(raw.some(idx => idx.name === '_id_'));

  console.log('STAGING_INDEX_REPORT_AIDRAFT ' + JSON.stringify(report));
});

test('STAGING-INDEX: AiBudgetLock indexes and single-document lease behavior', async () => {
  const raw = await mongoose.connection.db.collection('aibudgetlocks').indexes();
  const report = raw.map(idx => ({ name: idx.name, key: idx.key, unique: Boolean(idx.unique) }));
  assert.equal(raw.length, 1, `AiBudgetLock must only have _id_; got ${JSON.stringify(report)}`);
  assert.equal(raw[0].name, '_id_');
  assert.deepEqual(AiBudgetLock.schema.indexes(), []);
  console.log('STAGING_INDEX_REPORT_AIBUDGETLOCK ' + JSON.stringify(report));

  // Single fixed _id means only one lease document can exist.
  await AiBudgetLock.create({ _id: BUDGET_LEASE_ID, ownerId: 'worker-a', expiresAt: new Date(NOW.getTime() + 1000) });
  await assert.rejects(
    () => AiBudgetLock.create({ _id: BUDGET_LEASE_ID, ownerId: 'worker-b', expiresAt: new Date(NOW.getTime() + 1000) }),
    (err) => err && err.code === 11000
  );
  const count = await AiBudgetLock.countDocuments({});
  assert.equal(count, 1);
});

test('STAGING-INDEX: duplicate drafts cannot be inserted (unique source / trigger / activeQueueKey)', async () => {
  const sourceId = newId();
  const existing = await createDraft({ activeQueueKey: null, sourceMessageId: sourceId, triggerMessageIds: [sourceId] });

  // Duplicate channel + sourceMessageId
  await assert.rejects(
    () => createDraft({ activeQueueKey: null, sourceMessageId: sourceId, triggerMessageIds: [newId()] }),
    (err) => err && err.code === 11000
  );
  // Duplicate trigger message id even with a different sourceMessageId
  await assert.rejects(
    () => createDraft({ activeQueueKey: null, sourceMessageId: newId(), triggerMessageIds: [newId(), sourceId] }),
    (err) => err && err.code === 11000
  );
  // Same source/trigger on the other channel is a distinct draft.
  const otherChannel = await createDraft({ channel: 'TASK_CHAT', activeQueueKey: null, sourceMessageId: sourceId, triggerMessageIds: [sourceId] });
  assert.ok(otherChannel._id);

  // Partial unique activeQueueKey: one queued draft per conversation string.
  const queueKey = 'PLAN_CHAT:staging-queue-key';
  const first = await createDraft({ activeQueueKey: queueKey, conversationKey: queueKey });
  await assert.rejects(
    () => createDraft({ activeQueueKey: queueKey, conversationKey: queueKey }),
    (err) => err && err.code === 11000
  );
  // Null / missing activeQueueKey documents are excluded from the partial index.
  await createDraft({ activeQueueKey: null });
  await createDraft({ activeQueueKey: null });
  // Once the queued draft releases its key, a new queued draft for the conversation is allowed.
  await AiDraft.updateOne({ _id: first._id }, { $unset: { activeQueueKey: 1 } });
  const second = await createDraft({ activeQueueKey: queueKey, conversationKey: queueKey });
  assert.ok(second._id);
  assert.equal(await AiDraft.countDocuments({ conversationKey: queueKey, activeQueueKey: queueKey }), 1);
  assert.ok(existing._id);
});

// =====================================================================
// 2. Queue & multi-worker concurrency
// =====================================================================

test('STAGING-CONCURRENCY: two real workers cannot hold the global budget lease at once', async () => {
  const conversationKey = 'PLAN_CHAT:concurrent-two-workers';
  const draft = await createDraft({ conversationKey, activeQueueKey: conversationKey });

  const entered = deferred();
  const gate = deferred();
  const generateA = async (args) => {
    generateCount += 1;
    entered.resolve();
    await gate.promise;
    return makeResult();
  };
  let generateCount = 0;
  const workerA = makeService({ generateDraft: generateA });
  const workerB = makeService({ generateDraft: async () => { generateCount += 1; return makeResult(); }, config: { dailyBudgetUsd: 5, monthlyBudgetUsd: 20 } });

  const runA = workerA.service.runOnce({ now: NOW });
  await entered.promise;

  const lockHeld = await AiBudgetLock.findOne({ _id: BUDGET_LEASE_ID }).lean();
  assert.ok(lockHeld && lockHeld.ownerId, 'worker A must hold the lease while generating');
  assert.ok(lockHeld.expiresAt.getTime() > NOW.getTime(), 'lease must not be expired while held');

  const resultB = await workerB.service.runOnce({ now: NOW });
  assert.equal(resultB.leaseBusy, true);
  assert.equal(resultB.processed, 0);
  assert.equal(generateCount, 1, 'second worker must not call generation while lease is held');

  gate.resolve();
  const resultA = await runA;
  assert.equal(resultA.processed, 1);
  assert.equal(resultA.ready, 1);
  assert.equal(generateCount, 1);

  const stored = await AiDraft.findById(draft._id).lean();
  assert.equal(stored.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(stored.aiMeta.requestId, 'mock-request-id');
  assert.equal(stored.review.decision, 'PENDING');
  assert.equal(stored.delivery.deliveredAt, null);
  assert.equal(stored.delivery.deliveredBy, null);
  assert.equal(stored.auditEvents.some(e => e.type === 'GENERATION_STARTED'), true);
  assert.equal(stored.auditEvents.some(e => e.type === 'DRAFT_READY_FOR_REVIEW'), true);
});

test('STAGING-CONCURRENCY: atomic claim lets only one worker claim the same draft', async () => {
  const conversationKey = 'PLAN_CHAT:atomic-claim';
  const draft = await createDraft({ conversationKey, activeQueueKey: conversationKey });

  // Permissive fake lock lets BOTH workers pass the budget lease gate so the
  // per-draft atomic claim is exercised directly.
  const permissiveLock = {
    findOneAndUpdate: async () => ({ _id: BUDGET_LEASE_ID }),
    updateOne: async () => ({ matchedCount: 1, modifiedCount: 0 }),
    create: async () => ({ _id: BUDGET_LEASE_ID }),
  };
  let generateCount = 0;
  const generate = async () => { generateCount += 1; return makeResult(); };
  const workerA = makeService({ overrides: { AiBudgetLock: permissiveLock }, generateDraft: generate });
  const workerB = makeService({ overrides: { AiBudgetLock: permissiveLock }, generateDraft: generate });

  const [resA, resB] = await Promise.all([
    workerA.service.runOnce({ now: NOW }),
    workerB.service.runOnce({ now: NOW }),
  ]);
  assert.equal(generateCount, 1, 'only one worker may claim and generate the draft');
  assert.equal(resA.processed + resB.processed, 1);
  assert.equal(resA.ready + resB.ready, 1);
  const stored = await AiDraft.findById(draft._id).lean();
  assert.equal(stored.attempts, 1);
  assert.equal(stored.status, AI_DRAFT_STATUS.PENDING_REVIEW);
});

test('STAGING-CONCURRENCY: two workers with separate drafts run serially through the global lease', async () => {
  await createDraft({ conversationKey: 'PLAN_CHAT:serial-a' });
  await createDraft({ conversationKey: 'PLAN_CHAT:serial-b' });
  const workerA = makeService({ config: { maxJobsPerRun: 1 } });
  const workerB = makeService({ config: { maxJobsPerRun: 1 } });
  const [resA, resB] = await Promise.all([
    workerA.service.runOnce({ now: NOW }),
    workerB.service.runOnce({ now: NOW }),
  ]);
  const totalProcessed = resA.processed + resB.processed;
  assert.equal(totalProcessed, 1, 'only one worker runs paid generation at a time');
  assert.equal(workerA.generateCalls.length + workerB.generateCalls.length, 1);
  assert.equal(resA.leaseBusy || resB.leaseBusy, true);
});

test('STAGING-LOCK: lock released after successful processing and after failure', async () => {
  // Success
  await createDraft({ conversationKey: 'PLAN_CHAT:release-success' });
  const okWorker = makeService();
  const okRes = await okWorker.service.runOnce({ now: NOW });
  assert.equal(okRes.ready, 1);
  let lockDoc = await AiBudgetLock.findOne({ _id: BUDGET_LEASE_ID }).lean();
  assert.equal(lockDoc.ownerId, null);
  assert.equal(lockDoc.expiresAt.getTime(), 0);

  // Failure (terminal)
  await AiDraft.deleteMany({});
  await createDraft({ conversationKey: 'PLAN_CHAT:release-failure' });
  const { logger } = silentLogger();
  const failWorker = makeService({
    logger,
    generateDraft: async () => {
      const err = new Error('mock terminal provider failure');
      err.code = 'OPENAI_AUTH_ERROR';
      err.retryable = false;
      throw err;
    },
  });
  const failRes = await failWorker.service.runOnce({ now: NOW });
  assert.equal(failRes.failed, 1);
  lockDoc = await AiBudgetLock.findOne({ _id: BUDGET_LEASE_ID }).lean();
  assert.equal(lockDoc.ownerId, null);
  assert.equal(lockDoc.expiresAt.getTime(), 0);
  const failedDraft = await AiDraft.findOne({}).lean();
  assert.equal(failedDraft.status, AI_DRAFT_STATUS.GENERATION_FAILED);
  assert.equal(failedDraft.error.code, 'OPENAI_AUTH_ERROR');
  assert.equal(failedDraft.activeQueueKey, undefined);
  assert.equal(failedDraft.lockedAt, null);
});

test('STAGING-LOCK: retryable failure schedules a retry, restores queue key and releases lock', async () => {
  const conversationKey = 'PLAN_CHAT:retry-schedule';
  await createDraft({ conversationKey });
  const { logger } = silentLogger();
  let attempts = 0;
  const worker = makeService({
    logger,
    config: { retryBaseDelayMs: 100, maxJobAttempts: 2 },
    generateDraft: async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('mock transient network failure');
        err.code = 'OPENAI_NETWORK_ERROR';
        err.retryable = true;
        throw err;
      }
      return makeResult();
    },
  });
  const first = await worker.service.runOnce({ now: NOW });
  assert.equal(first.retriesScheduled, 1);
  assert.equal(first.failed, 0);
  const draft = await AiDraft.findOne({ conversationKey }).lean();
  assert.equal(draft.status, AI_DRAFT_STATUS.PENDING_GENERATION);
  assert.equal(draft.activeQueueKey, conversationKey);
  assert.equal(draft.lockedAt, null);
  assert.equal(draft.nextAttemptAt.getTime(), NOW.getTime() + 100);
  assert.equal(draft.auditEvents.some(e => e.type === 'GENERATION_RETRY_SCHEDULED'), true);
  let lockDoc = await AiBudgetLock.findOne({ _id: BUDGET_LEASE_ID }).lean();
  assert.equal(lockDoc.ownerId, null);

  const later = new Date(NOW.getTime() + 500);
  const second = await worker.service.runOnce({ now: later });
  assert.equal(second.ready, 1);
  const finalDraft = await AiDraft.findOne({ conversationKey }).lean();
  assert.equal(finalDraft.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(finalDraft.attempts, 2);
  lockDoc = await AiBudgetLock.findOne({ _id: BUDGET_LEASE_ID }).lean();
  assert.equal(lockDoc.ownerId, null);
});

test('STAGING-LOCK: expired lease is recovered atomically; active lease is not stolen', async () => {
  // Active lease belongs to another worker and must block this run.
  await AiBudgetLock.create({
    _id: BUDGET_LEASE_ID,
    ownerId: 'ai-worker:other-live-worker',
    acquiredAt: NOW,
    expiresAt: new Date(NOW.getTime() + 60000),
  });
  await createDraft({ conversationKey: 'PLAN_CHAT:active-lease' });
  const blockedWorker = makeService();
  const blocked = await blockedWorker.service.runOnce({ now: NOW });
  assert.equal(blocked.leaseBusy, true);
  assert.equal(blocked.processed, 0);
  assert.equal(blockedWorker.generateCalls.length, 0);
  let lockDoc = await AiBudgetLock.findOne({ _id: BUDGET_LEASE_ID }).lean();
  assert.equal(lockDoc.ownerId, 'ai-worker:other-live-worker');

  // Expired lease from a crashed worker is taken over.
  await AiBudgetLock.updateOne(
    { _id: BUDGET_LEASE_ID },
    { $set: { ownerId: 'ai-worker:crashed-worker', expiresAt: new Date(NOW.getTime() - 1000) } }
  );
  const recoveryWorker = makeService();
  const recovered = await recoveryWorker.service.runOnce({ now: NOW });
  assert.equal(recovered.processed, 1);
  assert.equal(recovered.ready, 1);
  assert.equal(recovered.leaseBusy, false);
  lockDoc = await AiBudgetLock.findOne({ _id: BUDGET_LEASE_ID }).lean();
  assert.equal(lockDoc.ownerId, null);
  assert.equal(lockDoc.expiresAt.getTime(), 0);
});

test('STAGING-RECOVERY: stale GENERATING draft is requeued and processed; max attempts fails safely', async () => {
  const staleLockedAt = new Date(NOW.getTime() - 120000 - 5000);
  const conversationKey = 'PLAN_CHAT:stale-recover';
  const reQueueDraft = await createDraft({
    conversationKey,
    activeQueueKey: null,
    status: AI_DRAFT_STATUS.GENERATING,
    attempts: 1,
    maxAttempts: 2,
    lockedAt: staleLockedAt,
  });
  const worker = makeService({ config: { maxJobAttempts: 2 } });
  const res = await worker.service.runOnce({ now: NOW });
  assert.equal(res.recovered, 1);
  assert.equal(res.processed, 1);
  assert.equal(res.ready, 1);
  const stored = await AiDraft.findById(reQueueDraft._id).lean();
  assert.equal(stored.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(stored.attempts, 2);
  assert.equal(stored.auditEvents.some(e => e.type === 'STALE_GENERATION_RECOVERED'), true);
  assert.equal(stored.auditEvents.some(e => e.type === 'GENERATION_STARTED'), true);

  // Stale draft that already exhausted attempts becomes GENERATION_FAILED, no API call.
  await AiDraft.deleteMany({});
  const exhaustedKey = 'PLAN_CHAT:stale-exhausted';
  const exhaustedDraft = await createDraft({
    conversationKey: exhaustedKey,
    activeQueueKey: null,
    status: AI_DRAFT_STATUS.GENERATING,
    attempts: 2,
    maxAttempts: 2,
    lockedAt: staleLockedAt,
  });
  const worker2 = makeService();
  const res2 = await worker2.service.runOnce({ now: NOW });
  assert.equal(res2.recovered, 1);
  assert.equal(res2.processed, 0);
  assert.equal(worker2.generateCalls.length, 0);
  const exhausted = await AiDraft.findById(exhaustedDraft._id).lean();
  assert.equal(exhausted.status, AI_DRAFT_STATUS.GENERATION_FAILED);
  assert.equal(exhausted.error.code, 'STALE_GENERATION_LOCK');
  assert.equal(exhausted.auditEvents.some(e => e.type === 'GENERATION_FAILED_STALE_LOCK'), true);
});

test('STAGING-RECOVERY: stale draft is superseded when a newer queued draft owns the conversation', async () => {
  const staleLockedAt = new Date(NOW.getTime() - 120000 - 5000);
  const conversationKey = 'PLAN_CHAT:stale-conflict';
  const stale = await createDraft({
    conversationKey,
    activeQueueKey: null,
    status: AI_DRAFT_STATUS.GENERATING,
    attempts: 1,
    maxAttempts: 2,
    lockedAt: staleLockedAt,
  });
  const newer = await createDraft({ conversationKey, activeQueueKey: conversationKey });
  const worker = makeService();
  const res = await worker.service.runOnce({ now: NOW });
  assert.equal(res.recovered, 1);
  assert.equal(res.ready, 1);
  assert.equal(worker.generateCalls.length, 1);

  const staleStored = await AiDraft.findById(stale._id).lean();
  assert.equal(staleStored.status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(staleStored.supersededReason, 'NEWER_DRAFT_PENDING');
  assert.equal(staleStored.error.code, 'NEWER_DRAFT_PENDING');
  assert.equal(staleStored.lockedAt, null);
  assert.equal(staleStored.activeQueueKey, undefined);
  assert.equal(staleStored.auditEvents.some(e => e.type === 'STALE_GENERATION_SUPERSEDED'), true);

  const newerStored = await AiDraft.findById(newer._id).lean();
  assert.equal(newerStored.status, AI_DRAFT_STATUS.PENDING_REVIEW);
});

test('STAGING-QUEUE: newer pending client messages coalesce into the same draft and duplicates are ignored', async () => {
  const { service } = makeService({ config: { generationDelayMs: 20000 } });
  const taskId = newId();
  const inquiryId = newId();
  const m1 = newId();
  const m2 = newId();
  const first = await service.onClientMessage({
    channel: 'TASK_CHAT', clientId: CLIENT_ID, taskId, sourceMessageId: m1, sender: 'CLIENT', text: 'First message',
  });
  assert.equal(first.enqueued, true);
  assert.equal(first.created, true);
  assert.equal(first.draft.triggerMessageIds.length, 1);
  assert.equal(first.draft.sourceMessageId.toString(), m1.toString());

  const second = await service.onClientMessage({
    channel: 'TASK_CHAT', clientId: CLIENT_ID, taskId, sourceMessageId: m2, sender: 'CLIENT', text: 'Second message',
  });
  assert.equal(second.enqueued, true);
  assert.equal(second.coalesced, true);
  assert.equal(second.draft._id.toString(), first.draft._id.toString());
  assert.deepEqual(second.draft.triggerMessageIds.map(String), [m1.toString(), m2.toString()]);
  assert.equal(second.draft.latestClientMessageId.toString(), m2.toString());
  assert.equal(second.draft.latestClientMessageText, 'Second message');
  assert.equal(second.draft.clientMessageCount, 2);
  assert.equal(second.draft.nextAttemptAt.getTime(), NOW.getTime() + 20000);
  assert.equal(second.draft.auditEvents.some(e => e.type === 'COALESCED_CLIENT_MESSAGE'), true);
  assert.equal(await AiDraft.countDocuments({ channel: 'TASK_CHAT' }), 1);

  // Replaying an already-triggering message is a duplicate, never a new draft.
  const duplicate = await service.onClientMessage({
    channel: 'TASK_CHAT', clientId: CLIENT_ID, taskId, sourceMessageId: m2, sender: 'CLIENT', text: 'Second message',
  });
  assert.equal(duplicate.enqueued, false);
  assert.equal(duplicate.duplicate, true);
  assert.equal(await AiDraft.countDocuments({ channel: 'TASK_CHAT' }), 1);

  // Another conversation/channel gets its own queued draft.
  const planDraft = await service.onClientMessage({
    channel: 'PLAN_CHAT', clientId: CLIENT_ID, inquiryId, planId: newId(), sourceMessageId: m1, sender: 'CLIENT', text: 'Plan message',
  });
  assert.equal(planDraft.enqueued, true);
  assert.equal(planDraft.created, true);
  assert.equal(await AiDraft.countDocuments({}), 2);
});

test('STAGING-QUEUE: newer message during in-flight generation supersedes the generated draft and keeps usage', async () => {
  const conversationKey = 'PLAN_CHAT:supersede-postcheck';
  const draft = await createDraft({ conversationKey });
  let stateCalls = 0;
  const worker = makeService({
    checkConversationState: async () => {
      stateCalls += 1;
      if (stateCalls === 1) return { ok: true, state: 'AWAITING_REPLY' };
      return { ok: false, state: 'NEWER_CLIENT_MESSAGE' };
    },
  });
  const res = await worker.service.runOnce({ now: NOW });
  assert.equal(res.superseded, 1);
  assert.equal(res.ready, 0);
  assert.equal(worker.notifications.length, 0, 'superseded draft must not notify reviewers');
  const stored = await AiDraft.findById(draft._id).lean();
  assert.equal(stored.status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(stored.supersededReason, 'NEWER_CLIENT_MESSAGE');
  assert.equal(stored.error.code, 'NEWER_CLIENT_MESSAGE');
  assert.ok(stored.activeQueueKey == null, 'activeQueueKey must be unset');
  assert.ok(stored.lockedAt == null, 'lockedAt must be unset');
  assert.equal(stored.draftText.length > 0, true, 'generated output stays for audit history');
  assert.equal(stored.contextSnapshot, null);
  assert.ok(stored.aiMeta.estimatedCostUsd > 0, 'cost/usage is retained after supersede');
  assert.ok(stored.aiMeta.usage.totalTokens > 0);
  assert.equal(stored.auditEvents.some(e => e.type === 'DRAFT_GENERATED_BUT_SUPERSEDED'), true);
  assert.equal(stored.auditEvents.some(e => e.type === 'DRAFT_READY_FOR_REVIEW'), false);
});

test('STAGING-QUEUE: onAdminReply supersedes pending, generating and pending-review drafts (audited)', async () => {
  const inquiryId = newId();
  const conversationKey = buildConversationKey('PLAN_CHAT', inquiryId);
  const base = { conversationKey, inquiryId };
  const generating = await createDraft({ ...base, activeQueueKey: null, status: AI_DRAFT_STATUS.GENERATING, lockedAt: NOW });
  const review = await createDraft({ ...base, activeQueueKey: null, status: AI_DRAFT_STATUS.PENDING_REVIEW });
  const pending = await createDraft({ ...base, activeQueueKey: conversationKey, status: AI_DRAFT_STATUS.PENDING_GENERATION });

  const { service } = makeService();
  const result = await service.onAdminReply({ channel: 'PLAN_CHAT', inquiryId, adminId: ADMIN_ID });
  assert.equal(result.updated, 3);

  for (const id of [generating._id, review._id, pending._id]) {
    const stored = await AiDraft.findById(id).lean();
    assert.equal(stored.status, AI_DRAFT_STATUS.SUPERSEDED);
    assert.equal(stored.supersededReason, 'ADMIN_REPLIED');
    assert.equal(stored.error.code, 'ADMIN_ALREADY_REPLIED');
    assert.ok(stored.activeQueueKey == null, 'activeQueueKey must be unset');
    assert.ok(stored.lockedAt == null, 'lockedAt must be unset');
    const event = stored.auditEvents.find(e => e.type === 'SUPERSEDED_ADMIN_REPLIED');
    assert.ok(event, 'supersede audit event must exist');
    assert.equal(String(event.actorId), String(ADMIN_ID));
  }

  const run = await workerNoPending(service);
  assert.equal(run.processed, 0);
});

async function workerNoPending(service) {
  return service.runOnce({ now: NOW });
}

// =====================================================================
// 3. Budget & cost safety
// =====================================================================

function maxCostFor(config) {
  const template = getPromptTemplate(config.promptVersion || 'v1');
  const pricing = aiPricing.getModelPricing(config.model, {});
  return aiPricing.estimateMaxRequestCostUsd({
    inputChars: estimatePromptChars(template, template.buildInput(STUB_CONTEXT)),
    maxOutputTokens: config.maxOutputTokens,
    pricing,
  });
}

test('STAGING-BUDGET: daily preflight rejects before any API request', async () => {
  const worker = makeService();
  const maxCost = maxCostFor(worker.config);
  await createDraft({ conversationKey: 'PLAN_CHAT:daily-budget-1' });
  // Previous spend today leaves less than the conservative max request cost.
  await createDraft({
    conversationKey: 'PLAN_CHAT:daily-budget-spend',
    activeQueueKey: null,
    status: AI_DRAFT_STATUS.PENDING_REVIEW,
    aiMeta: { generatedAt: new Date(NOW.getTime() - 1000), estimatedCostUsd: worker.config.dailyBudgetUsd - maxCost / 2 },
  });
  const res = await worker.service.runOnce({ now: NOW });
  assert.equal(res.budgetSkipped, 1);
  assert.equal(res.ready, 0);
  assert.equal(worker.generateCalls.length, 0, 'no API request may be made after budget rejection');
  assert.equal(worker.notifications.length, 0);
  const skipped = await AiDraft.findOne({ conversationKey: 'PLAN_CHAT:daily-budget-1' }).lean();
  assert.equal(skipped.status, AI_DRAFT_STATUS.BUDGET_SKIPPED);
  assert.equal(skipped.error.code, 'BUDGET_LIMIT');
  assert.ok(skipped.activeQueueKey == null, 'activeQueueKey must be unset');
  assert.ok(skipped.lockedAt == null, 'lockedAt must be unset');
  assert.equal(skipped.aiMeta.estimatedCostUsd, 0);
  assert.equal(skipped.auditEvents.some(e => e.type === 'BUDGET_SKIPPED'), true);
});

test('STAGING-BUDGET: monthly preflight rejects a new day once the month cap is consumed', async () => {
  const config = { dailyBudgetUsd: 2, monthlyBudgetUsd: 20 };
  const worker = makeService({ config });
  const earlierThisMonth = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), 1, 12, 0, 0));
  assert.ok(earlierThisMonth.getTime() < startOfUtcDay(NOW).getTime());
  await createDraft({
    conversationKey: 'PLAN_CHAT:monthly-spend',
    activeQueueKey: null,
    status: AI_DRAFT_STATUS.PENDING_REVIEW,
    aiMeta: { generatedAt: earlierThisMonth, estimatedCostUsd: 19.999 },
  });
  await createDraft({ conversationKey: 'PLAN_CHAT:monthly-candidate' });
  const res = await worker.service.runOnce({ now: NOW });
  assert.equal(res.budgetSkipped, 1);
  assert.equal(worker.generateCalls.length, 0);
  const skipped = await AiDraft.findOne({ conversationKey: 'PLAN_CHAT:monthly-candidate' }).lean();
  assert.equal(skipped.status, AI_DRAFT_STATUS.BUDGET_SKIPPED);
  assert.equal(skipped.error.code, 'BUDGET_LIMIT');

  const summary = await worker.service.spendSummary(NOW);
  assert.equal(summary.dayCostUsd, 0);
  assert.ok(summary.monthCostUsd >= 19.999);
  assert.equal(summary.dayStart.getTime(), startOfUtcDay(NOW).getTime());
  assert.equal(summary.monthStart.getTime(), startOfUtcMonth(NOW).getTime());
});

test('STAGING-BUDGET: conservative token upper bound and cost estimation', () => {
  assert.equal(aiPricing.MAX_TOKENS_PER_CHAR, 3);
  assert.equal(aiPricing.REQUEST_FRAMING_TOKEN_ALLOWANCE, 64);
  assert.equal(aiPricing.estimateInputTokensUpperBound(0), 64);
  assert.equal(aiPricing.estimateInputTokensUpperBound(100), 364);
  assert.equal(aiPricing.estimateInputTokensUpperBound(1000), 3064);

  const pricing = aiPricing.getModelPricing('gpt-5.4-mini', {});
  assert.deepEqual({ input: pricing.input, output: pricing.output, cachedInput: pricing.cachedInput }, { input: 0.75, output: 4.5, cachedInput: 0.075 });
  assert.equal(pricing.knownModel, true);
  // Exact micro-dollar ceiling: 1M input @ 0.75 + 1M output @ 4.50 = 5.25
  assert.equal(aiPricing.calculateCostUsd({ inputTokens: 1000000, outputTokens: 1000000 }, pricing), 5.25);
  // Cached input is capped by input tokens and charged at cached rate.
  // Cached tokens are capped at inputTokens: 1000 input, 5000 claimed cached -> all 1000 cached.
  assert.equal(
    aiPricing.calculateCostUsd({ inputTokens: 1000, cachedInputTokens: 5000, outputTokens: 0 }, pricing),
    0.000075
  );
  // 1000 input with 400 cached: 600 uncached * 0.75/M + 400 cached * 0.075/M = 0.00048
  assert.equal(
    aiPricing.calculateCostUsd({ inputTokens: 1000, cachedInputTokens: 400, outputTokens: 0 }, pricing),
    0.00048
  );
  // Tiny costs round up, never silently to zero.
  assert.ok(aiPricing.calculateCostUsd({ inputTokens: 1, outputTokens: 0 }, pricing) > 0);
  // Unknown model uses the conservative fallback.
  const unknown = aiPricing.getModelPricing('unknown-model', {});
  assert.equal(unknown.knownModel, false);
  assert.deepEqual({ input: unknown.input, output: unknown.output, cachedInput: unknown.cachedInput }, { ...aiPricing.FALLBACK_PRICE_PER_1M });

  const small = aiPricing.estimateMaxRequestCostUsd({ inputChars: 100, maxOutputTokens: 100, pricing });
  const large = aiPricing.estimateMaxRequestCostUsd({ inputChars: 10000, maxOutputTokens: 100, pricing });
  assert.ok(large > small, 'estimated max cost must grow with input size');
  const moreOutput = aiPricing.estimateMaxRequestCostUsd({ inputChars: 100, maxOutputTokens: 1000, pricing });
  assert.ok(moreOutput > small, 'estimated max cost must grow with output token limit');

  // Hard monthly cap: environment can lower but never raise the approved $20 cap.
  assert.equal(MONTHLY_BUDGET_HARD_CAP_USD, 20);
  const raised = getAiConfig({ AI_ASSISTANT_ENABLED: 'true', OPENAI_API_KEY: 'sk-mock', AI_ASSISTANT_MONTHLY_BUDGET_USD: '999', AI_ASSISTANT_DAILY_BUDGET_USD: '999' });
  assert.equal(raised.monthlyBudgetUsd, 20);
  assert.equal(raised.dailyBudgetUsd, 20);
  const lowered = getAiConfig({ AI_ASSISTANT_ENABLED: 'true', OPENAI_API_KEY: 'sk-mock', AI_ASSISTANT_MONTHLY_BUDGET_USD: '5', AI_ASSISTANT_DAILY_BUDGET_USD: '8' });
  assert.equal(lowered.monthlyBudgetUsd, 5);
  assert.equal(lowered.dailyBudgetUsd, 5);
  const disabledByDefault = getAiConfig({ OPENAI_API_KEY: 'sk-mock' });
  assert.equal(disabledByDefault.enabled, false);
  assert.equal(disabledByDefault.runnable, false);
  const flagOnly = getAiConfig({ AI_ASSISTANT_ENABLED: 'TRUE' });
  assert.equal(flagOnly.enabled, true);
  assert.equal(flagOnly.apiKey, '');
  assert.equal(flagOnly.runnable, false);
});

test('STAGING-BUDGET: preflight is conservative (skips when max estimate exceeds cap even if actual would fit)', async () => {
  const config = stagingConfig({ dailyBudgetUsd: 1, monthlyBudgetUsd: 20, maxOutputTokens: 600 });
  const maxCost = maxCostFor(config);
  const pricing = aiPricing.getModelPricing(config.model, {});
  // Simulated actual cost is about half of the conservative max estimate.
  const inputTokens = Math.max(1, Math.ceil(((maxCost / 2) * 1e6) / pricing.input));
  const actualResult = makeResult({ inputTokens, outputTokens: 1 });
  assert.ok(actualResult.estimatedCostUsd < maxCost, 'mock actual cost must be below conservative max');
  const budget = actualResult.estimatedCostUsd * 1.1;
  assert.ok(budget < maxCost, 'budget is enough for actual but not for conservative estimate');
  const worker = makeService({ config: { ...config, dailyBudgetUsd: budget }, result: () => actualResult });
  await createDraft({ conversationKey: 'PLAN_CHAT:conservative-skip' });
  const res = await worker.service.runOnce({ now: NOW });
  assert.equal(res.budgetSkipped, 1);
  assert.equal(worker.generateCalls.length, 0);
});

test('STAGING-BUDGET: successful generation records actual usage, cost and spend summary', async () => {
  const result = makeResult({ inputTokens: 1234, outputTokens: 321, requestId: 'req-usage-1', latencyMs: 42 });
  const worker = makeService({ result: () => result });
  const draft = await createDraft({ conversationKey: 'PLAN_CHAT:usage-record' });
  const res = await worker.service.runOnce({ now: NOW });
  assert.equal(res.ready, 1);
  const stored = await AiDraft.findById(draft._id).lean();
  assert.equal(stored.aiMeta.model, 'gpt-5.4-mini');
  assert.equal(stored.aiMeta.promptVersion, 'v1');
  assert.equal(stored.aiMeta.requestId, 'req-usage-1');
  assert.equal(stored.aiMeta.latencyMs, 42);
  assert.equal(stored.aiMeta.finishReason, 'completed');
  assert.equal(stored.aiMeta.generatedAt.getTime(), NOW.getTime());
  assert.equal(stored.aiMeta.usage.inputTokens, 1234);
  assert.equal(stored.aiMeta.usage.outputTokens, 321);
  assert.equal(stored.aiMeta.usage.totalTokens, 1555);
  assert.equal(stored.aiMeta.usage.cachedInputTokens, 0);
  assert.equal(stored.aiMeta.usage.estimated, false);
  assert.equal(stored.aiMeta.estimatedCostUsd, result.estimatedCostUsd);
  const readyEvent = stored.auditEvents.find(e => e.type === 'DRAFT_READY_FOR_REVIEW');
  assert.ok(readyEvent);
  assert.equal(readyEvent.meta.inputTokens, 1234);
  assert.equal(readyEvent.meta.outputTokens, 321);
  assert.equal(readyEvent.meta.estimatedCostUsd, result.estimatedCostUsd);

  const spend = await worker.service.spendSummary(NOW);
  assert.equal(spend.dayCostUsd, result.estimatedCostUsd);
  assert.equal(spend.monthCostUsd, result.estimatedCostUsd);
});

test('STAGING-BUDGET: a single worker cannot exceed the daily cap across multiple drafts in one run', async () => {
  const baseConfig = stagingConfig({ dailyBudgetUsd: 1, monthlyBudgetUsd: 20, maxOutputTokens: 600 });
  const maxCost = maxCostFor(baseConfig);
  const pricing = aiPricing.getModelPricing(baseConfig.model, {});
  const inputTokens = Math.max(1, Math.ceil(((maxCost / 2) * 1e6) / pricing.input));
  const halfResult = makeResult({ inputTokens, outputTokens: 1 });
  assert.ok(halfResult.estimatedCostUsd > 0 && halfResult.estimatedCostUsd < maxCost, 'mock actual cost below max estimate');
  const budget = maxCost * 1.05;
  assert.ok(halfResult.estimatedCostUsd < budget, 'first request fits');
  const worker = makeService({
    config: { ...baseConfig, dailyBudgetUsd: budget, maxJobsPerRun: 5 },
    result: () => halfResult,
  });
  await createDraft({ conversationKey: 'PLAN_CHAT:cap-draft-1', nextAttemptAt: new Date(NOW.getTime() - 2000) });
  await createDraft({ conversationKey: 'PLAN_CHAT:cap-draft-2', nextAttemptAt: new Date(NOW.getTime() - 1000) });
  const res = await worker.service.runOnce({ now: NOW });
  assert.equal(res.processed, 2);
  assert.equal(res.ready, 1);
  assert.equal(res.budgetSkipped, 1);
  assert.equal(worker.generateCalls.length, 1);
  const spend = await worker.service.spendSummary(NOW);
  assert.ok(spend.dayCostUsd <= budget + 1e-9, `day spend ${spend.dayCostUsd} must not exceed cap ${budget}`);
  const skipped = await AiDraft.findOne({ conversationKey: 'PLAN_CHAT:cap-draft-2' }).lean();
  assert.equal(skipped.status, AI_DRAFT_STATUS.BUDGET_SKIPPED);
});

test('STAGING-BUDGET: no generation when configured budget is already exhausted (zero)', async () => {
  const worker = makeService({ config: { dailyBudgetUsd: 0, monthlyBudgetUsd: 0 } });
  await createDraft({ conversationKey: 'PLAN_CHAT:zero-budget' });
  const res = await worker.service.runOnce({ now: NOW });
  assert.equal(res.budgetSkipped, 1);
  assert.equal(worker.generateCalls.length, 0);
});

test('STAGING-BUDGET: fails closed when the budget lock is unavailable or errors', async () => {
  const draft = await createDraft({ conversationKey: 'PLAN_CHAT:lock-unavailable' });
  const { logger } = silentLogger();

  // Missing lock methods: runOnce must reject before reading due jobs or generating.
  const missingLockWorker = makeService({ overrides: { AiBudgetLock: {} }, logger });
  await assert.rejects(() => missingLockWorker.service.runOnce({ now: NOW }));
  assert.equal(missingLockWorker.generateCalls.length, 0);
  let stored = await AiDraft.findById(draft._id).lean();
  assert.equal(stored.status, AI_DRAFT_STATUS.PENDING_GENERATION);
  assert.equal(stored.attempts, 0);
  assert.equal(stored.aiMeta.estimatedCostUsd, 0);

  // Lock database error: also reject (no generation).
  const failingLockWorker = makeService({
    logger,
    overrides: {
      AiBudgetLock: {
        findOneAndUpdate: async () => { throw new Error('mock lock db unavailable'); },
        updateOne: async () => ({ matchedCount: 0 }),
        create: async () => { throw new Error('mock lock db unavailable'); },
      },
    },
  });
  await assert.rejects(() => failingLockWorker.service.runOnce({ now: NOW }), /mock lock db unavailable/);
  assert.equal(failingLockWorker.generateCalls.length, 0);
  stored = await AiDraft.findById(draft._id).lean();
  assert.equal(stored.status, AI_DRAFT_STATUS.PENDING_GENERATION);
  assert.equal(stored.attempts, 0);
  assert.equal(failingLockWorker.notifications.length, 0);
});

// =====================================================================
// 4. Disabled-by-default, missing key, worker start guard, egress proof
// =====================================================================

test('STAGING-DISABLED: AI_ASSISTANT_ENABLED=false prevents generation and never calls the client', async () => {
  const envConfig = getAiConfig({ AI_ASSISTANT_ENABLED: 'false', OPENAI_API_KEY: 'sk-mock-should-not-be-used' });
  assert.equal(envConfig.enabled, false);
  assert.equal(envConfig.runnable, false);

  const worker = makeService({ getAiConfig: () => envConfig });
  const taskId = newId();
  const enqueue = await worker.service.onClientMessage({
    channel: 'TASK_CHAT', clientId: CLIENT_ID, taskId, sourceMessageId: newId(), sender: 'CLIENT', text: 'Hello when disabled',
  });
  assert.equal(enqueue.enqueued, false);
  assert.equal(enqueue.reason, 'DISABLED');
  await createDraft({ conversationKey: 'TASK_CHAT:disabled-existing', channel: 'TASK_CHAT', taskId });
  const run = await worker.service.runOnce({ now: NOW });
  assert.equal(run.skipped, 'DISABLED');
  assert.equal(run.processed, 0);
  assert.equal(worker.generateCalls.length, 0);
  assert.equal(worker.notifications.length, 0);
  assert.equal(await AiDraft.countDocuments({ status: AI_DRAFT_STATUS.PENDING_REVIEW }), 0);
  const adminReply = await worker.service.onAdminReply({ channel: 'PLAN_CHAT', inquiryId: newId(), adminId: ADMIN_ID });
  assert.equal(adminReply.reason, 'DISABLED');

  // Defense in depth in the OpenAI client itself.
  let fetchCalls = 0;
  const spyFetch = async () => { fetchCalls += 1; throw new Error('fetch must not be called'); };
  const template = getPromptTemplate('v1');
  await assert.rejects(
    () => generateDraft({
      config: { ...envConfig, responsesUrl: envConfig.responsesUrl },
      template,
      context: STUB_CONTEXT,
      pricing: aiPricing.getModelPricing(envConfig.model, {}),
      fetchImpl: spyFetch,
    }),
    (err) => err instanceof AiOpenAIError && err.code === 'AI_DISABLED' && err.retryable === false
  );
  assert.equal(fetchCalls, 0);
});

test('STAGING-MISSING-KEY: missing OPENAI_API_KEY prevents generation with zero network requests', async () => {
  const envConfig = getAiConfig({ AI_ASSISTANT_ENABLED: 'true', OPENAI_API_KEY: '   ' });
  assert.equal(envConfig.enabled, true);
  assert.equal(envConfig.apiKey, '');
  assert.equal(envConfig.runnable, false);

  const worker = makeService({ getAiConfig: () => envConfig });
  const taskId = newId();
  const enqueue = await worker.service.onClientMessage({
    channel: 'TASK_CHAT', clientId: CLIENT_ID, taskId, sourceMessageId: newId(), sender: 'CLIENT', text: 'Hello without key',
  });
  assert.equal(enqueue.enqueued, false);
  assert.equal(enqueue.reason, 'MISSING_API_KEY');
  await createDraft({ conversationKey: 'TASK_CHAT:missing-key-existing', channel: 'TASK_CHAT', taskId });
  const run = await worker.service.runOnce({ now: NOW });
  assert.equal(run.skipped, 'MISSING_API_KEY');
  assert.equal(run.processed, 0);
  assert.equal(worker.generateCalls.length, 0);

  let fetchCalls = 0;
  const spyFetch = async () => { fetchCalls += 1; throw new Error('fetch must not be called'); };
  const template = getPromptTemplate('v1');
  await assert.rejects(
    () => generateDraft({
      config: envConfig,
      template,
      context: STUB_CONTEXT,
      pricing: aiPricing.getModelPricing(envConfig.model, {}),
      fetchImpl: spyFetch,
    }),
    (err) => err instanceof AiOpenAIError && err.code === 'OPENAI_API_KEY_MISSING' && err.retryable === false
  );
  assert.equal(fetchCalls, 0);
});

test('STAGING-WORKER: startAiDraftWorkerJob does not start when disabled or key missing', () => {
  const serverSource = fs.readFileSync(path.join(ROOT, 'src', 'server.js'), 'utf8');
  const match = serverSource.match(/function startAiDraftWorkerJob\(\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'startAiDraftWorkerJob must exist in server.js');

  function runGuard(env) {
    const registered = [];
    const logs = [];
    const sandbox = {
      require: (id) => {
        if (id.includes('aiConfig')) return { getAiConfig: () => getAiConfig(env) };
        if (id.includes('aiDraftService')) return { runOnce: () => {} };
        throw new Error(`unexpected require: ${id}`);
      },
      startBackgroundInterval: (name, fn, ms) => { registered.push({ name, ms, fnType: typeof fn }); },
      console: { log: (...a) => logs.push(a.join(' ')), warn() {}, error: (...a) => logs.push(a.join(' ')) },
    };
    vm.runInNewContext(`${match[0]}\nstartAiDraftWorkerJob();`, sandbox, { filename: 'server-worker-guard.js' });
    return { registered, logs };
  }

  const disabled = runGuard({ AI_ASSISTANT_ENABLED: 'false', OPENAI_API_KEY: 'sk-mock-key' });
  assert.equal(disabled.registered.length, 0, 'worker must not start when disabled');
  assert.match(disabled.logs.join('\n'), /Worker not started/);

  const unset = runGuard({ OPENAI_API_KEY: 'sk-mock-key' });
  assert.equal(unset.registered.length, 0, 'worker must not start when the flag is unset');

  const missingKey = runGuard({ AI_ASSISTANT_ENABLED: 'true' });
  assert.equal(missingKey.registered.length, 0, 'worker must not start without OPENAI_API_KEY');
  assert.match(missingKey.logs.join('\n'), /Worker not started/);

  const enabled = runGuard({ AI_ASSISTANT_ENABLED: 'true', OPENAI_API_KEY: 'sk-mock-key', AI_ASSISTANT_WORKER_INTERVAL_MS: '15000' });
  assert.equal(enabled.registered.length, 1);
  assert.equal(enabled.registered[0].name, 'AI DRAFTS');
  assert.equal(enabled.registered[0].ms, 15000);
  assert.equal(enabled.registered[0].fnType, 'function');
});

test('STAGING-EGRESS: mocked OpenAI client request has no tools/function calling and stays mocked', async () => {
  const config = stagingConfig({ maxRetries: 0, maxOutputTokens: 512 });
  const template = getPromptTemplate('v1');
  const pricing = aiPricing.getModelPricing(config.model, {});

  // Request body contract: no tools, no function calling, no stored conversation.
  const body = buildRequestBody({ config, template, input: template.buildInput(STUB_CONTEXT) });
  assert.equal(body.model, 'gpt-5.4-mini');
  assert.equal(body.store, false);
  assert.equal(body.max_output_tokens, 512);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'tools'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'tool_choice'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'functions'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(body, 'previous_response_id'), false);
  assert.equal(body.text.format.type, 'json_schema');
  assert.equal(body.text.format.strict, true);
  assert.match(body.instructions, /NEVER sent to the client automatically/i);
  assert.match(body.instructions, /no tools, no function calling/i);

  // Mocked provider response: no external network call occurs.
  let fetchCalls = 0;
  let capturedBody = null;
  const mockFetch = async (url, init) => {
    fetchCalls += 1;
    assert.equal(url, 'https://api.openai.com/v1/responses');
    capturedBody = JSON.parse(init.body);
    return new Response(JSON.stringify({
      id: 'resp_mock_staging_1',
      status: 'completed',
      model: 'gpt-5.4-mini',
      output: [{
        type: 'message',
        content: [{
          type: 'output_text',
          text: JSON.stringify({
            draftReply: 'Thank you for reaching out. Our team will review your request and respond manually.',
            language: 'en',
            confidence: 0.88,
            needsHuman: false,
            flags: [],
          }),
        }],
      }],
      usage: { input_tokens: 500, output_tokens: 40, total_tokens: 540, input_tokens_details: { cached_tokens: 0 } },
    }), { status: 200, headers: { 'content-type': 'application/json', 'x-request-id': 'mock-req-header' } });
  };
  const result = await generateDraft({ config, template, context: STUB_CONTEXT, pricing, fetchImpl: mockFetch, sleep: async () => {}, now: () => 1000 });
  assert.equal(fetchCalls, 1);
  assert.equal(result.output.draftReply.startsWith('Thank you for reaching out.'), true);
  assert.equal(result.output.language, 'en');
  assert.equal(result.output.needsHuman, false);
  assert.deepEqual(Array.from(result.output.flags), []);
  assert.equal(result.usage.inputTokens, 500);
  assert.equal(result.usage.outputTokens, 40);
  assert.equal(result.usage.totalTokens, 540);
  assert.equal(result.usageEstimated, false);
  assert.equal(result.estimatedCostUsd, aiPricing.calculateCostUsd({ inputTokens: 500, outputTokens: 40 }, pricing));
  assert.equal(result.aiMeta.requestId, 'mock-req-header');
  assert.equal(result.aiMeta.model, 'gpt-5.4-mini');
  assert.equal(result.aiMeta.finishReason, 'completed');
  assert.equal(Object.prototype.hasOwnProperty.call(capturedBody, 'tools'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(capturedBody, 'previous_response_id'), false);
  assert.equal(capturedBody.store, false);

  // Provider omitted usage -> conservative estimate, never treated as free.
  const noUsageFetch = async () => new Response(JSON.stringify({
    id: 'resp_mock_no_usage',
    status: 'completed',
    model: 'gpt-5.4-mini',
    output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ draftReply: 'Thank you. Team will review.', language: 'en', confidence: 0.7, needsHuman: false, flags: [] }) }] }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });
  const estimated = await generateDraft({ config, template, context: STUB_CONTEXT, pricing, fetchImpl: noUsageFetch, sleep: async () => {}, now: () => 1000 });
  assert.equal(estimated.usageEstimated, true);
  assert.ok(estimated.usage.inputTokens >= aiPricing.estimateInputTokensUpperBound(estimatePromptChars(template, template.buildInput(STUB_CONTEXT))));
  assert.ok(estimated.estimatedCostUsd > 0);

  // Policy-violating output is rejected even if the provider returns it.
  assert.throws(() => validateModelOutput({
    draftReply: 'Your refund has been processed and will be credited today.',
    language: 'en', confidence: 0.99, needsHuman: false, flags: [],
  }), (err) => err && err.code === 'AI_POLICY_VIOLATION');
});

test('STAGING-EGRESS: zero external API egress across the entire staging run', () => {
  console.log('STAGING_EGRESS_REPORT ' + JSON.stringify(egress));
  assert.equal(egress.externalFetch.length, 0, `external fetch calls: ${JSON.stringify(egress.externalFetch)}`);
  assert.equal(egress.externalHttps.length, 0, `external https.request calls: ${JSON.stringify(egress.externalHttps)}`);
  assert.equal(egress.externalHttp.length, 0, `external http.request calls: ${JSON.stringify(egress.externalHttp)}`);
});
