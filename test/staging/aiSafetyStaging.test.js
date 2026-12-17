'use strict';

// Phase 1 staging verification: AI context allowlist, ownership isolation,
// no-auto-delivery, notification scoping, snapshot expiry and review/audit
// schema foundations. Runs ONLY against a disposable local MongoDB staging DB.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const mongoose = require('mongoose');

// Safe local-only environment: never load dotenv, never use a real key.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase1-staging-test-secret';
process.env.MAIN_ADMIN_IDENTIFIER = process.env.MAIN_ADMIN_IDENTIFIER || 'staging-main-admin@goviralads.test';
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_PASS;
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

const DEFAULT_URI = 'mongodb://127.0.0.1:27031/gva_ai_phase1_staging_safety';
const STAGING_URI = process.env.AI_PHASE1_SAFETY_STAGING_URI || DEFAULT_URI;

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

// ---- Models and services (root node_modules mongoose instance).
const User = require('../../src/models/User');
const { Task } = require('../../src/models/Task');
const { Order } = require('../../src/models/Order');
const { PlanInquiry } = require('../../src/models/PlanInquiry');
const Notification = require('../../src/models/Notification');
const Role = require('../../src/models/Role');
const { AiDraft, AI_DRAFT_STATUS } = require('../../src/models/AiDraft');
const { AiBudgetLock } = require('../../src/models/AiBudgetLock');
const contextBuilder = require('../../src/services/ai/aiContextBuilder');
const {
  PUBLIC_PLAN_FIELDS,
  PUBLIC_TASK_FIELDS,
  pickMessages,
  checkConversationState,
  buildContext,
} = contextBuilder;
const { createAiDraftService, buildConversationKey } = require('../../src/services/ai/aiDraftService');
const aiPricing = require('../../src/services/ai/aiPricing');
const notificationService = require('../../src/services/notificationService');
const pushNotificationService = require('../../src/services/pushNotificationService');

const NOW = new Date('2026-09-15T10:00:00.000Z');
const newId = () => new mongoose.Types.ObjectId();
const sortedKeys = (obj) => Object.keys(obj || {}).sort();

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
    generationDelayMs: 0,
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

function silentLogger() {
  return { log() {}, info() {}, warn() {}, error() {} };
}

function makeResult(overrides = {}) {
  const model = 'gpt-5.4-mini';
  const usage = { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, cachedInputTokens: 0 };
  return {
    output: {
      draftReply: overrides.draftReply || 'Thank you for reaching out. Our team will review and reply shortly.',
      language: 'en',
      confidence: 0.9,
      needsHuman: false,
      flags: [],
    },
    usage,
    usageEstimated: false,
    estimatedCostUsd: aiPricing.calculateCostUsd(usage, aiPricing.getModelPricing(model, {})),
    aiMeta: { model, requestId: 'mock-request-id', latencyMs: 12, finishReason: 'completed' },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// Stub push delivery so no FCM side effects are attempted; capture payloads.
const pushCalls = [];
const originalSendToUser = pushNotificationService.sendToUser;
pushNotificationService.sendToUser = async (...args) => {
  pushCalls.push(args);
  return { success: true, stubbed: true };
};

async function createClient({ name, identifier, language = 'en', isDeleted = false } = {}) {
  const suffix = newId().toHexString().slice(-8);
  return User.create({
    identifier: identifier || `staging-client-${suffix}@goviralads.test`,
    passwordHash: 'staging-hash-not-a-real-password',
    role: 'CLIENT',
    status: 'ACTIVE',
    isDeleted,
    profile: {
      name: name || `Staging Client ${suffix}`,
      language,
      phone: '9999999999',
      company: 'CLIENT_COMPANY_SECRET_MARKER',
      designation: 'Director',
    },
    billing: {
      name: 'BILLING_NAME_SECRET_MARKER',
      email: 'billing-client-secret@goviralads.test',
      phone: '8888888888',
      address: 'BILLING_ADDRESS_SECRET_MARKER',
      gstNumber: 'GST_SECRET_MARKER',
    },
  });
}

async function createAdmin({ identifier, customRole = null, status = 'ACTIVE', isDeleted = false } = {}) {
  const suffix = newId().toHexString().slice(-8);
  return User.create({
    identifier: identifier || `staging-admin-${suffix}@goviralads.test`,
    passwordHash: 'staging-hash-not-a-real-password',
    role: 'ADMIN',
    customRole,
    status,
    isDeleted,
    profile: { name: `Staging Admin ${suffix}`, language: 'en' },
  });
}

async function createPlan(overrides = {}) {
  return Task.create({
    title: 'Staging Plan',
    description: 'Plan description for staging.',
    creditCost: 100,
    status: 'LISTED',
    priority: 'Medium',
    isListedInPlans: true,
    isActivePlan: true,
    clientId: null,
    visibility: 'PUBLIC',
    estimatedResults: 'Expected reach 10k',
    campaignDurationDays: 14,
    allInclusive: true,
    serviceConditions: 'Service conditions public text',
    shortfallPolicy: 'Shortfall policy public text',
    publicNotes: 'PLAN_PUBLIC_NOTE',
    planIncluded: ['Included A', 'Included B'],
    planExcluded: ['Excluded A'],
    planRevisions: 2,
    deliveryDuration: 5,
    progressMode: 'AUTO',
    progressTarget: 100,
    internalNotes: 'INTERNAL_SECRET_PLAN_NOTE',
    specialInstructions: 'INTERNAL_SPECIAL_INSTRUCTIONS',
    commissionValue: 42,
    commissionEarned: 999,
    commissionBaseAmount: 12345,
    ...overrides,
  });
}

async function createOrder(clientId, plan, overrides = {}) {
  return Order.create({
    orderId: `ORD-STAGING-${newId().toHexString().slice(-8).toUpperCase()}`,
    clientId,
    items: [{
      planId: plan._id,
      planTitle: plan.title,
      quantity: 2,
      unitPrice: 500,
      totalPrice: 1000,
    }],
    subtotal: 1000,
    discount: 0,
    totalAmount: 1000,
    paymentMethod: 'UPI',
    paymentStatus: 'PAID',
    paymentReference: 'SENSITIVE_UPI_REFERENCE_XYZ',
    orderStatus: 'APPROVED',
    adminNotes: 'ORDER_ADMIN_SECRET',
    ...overrides,
  });
}

async function createClientTask(clientId, plan, order, overrides = {}) {
  return Task.create({
    clientId,
    title: 'Client Task',
    description: 'Client task description',
    creditCost: 100,
    status: 'ACTIVE',
    priority: 'Medium',
    progress: 40,
    progressTarget: 100,
    showProgressDetails: true,
    deadline: new Date(NOW.getTime() + 5 * 86400000),
    deliveryDuration: 5,
    publicNotes: 'TASK_PUBLIC_NOTE',
    planIncluded: ['Task included A'],
    planExcluded: ['Task excluded A'],
    planRevisions: 1,
    estimatedResults: 'Task estimated results',
    campaignDurationDays: 14,
    allInclusive: false,
    serviceConditions: 'Task service conditions',
    shortfallPolicy: 'Task shortfall policy',
    milestones: [
      { name: 'Kickoff', percentage: 50, color: '#123456', reached: true, reachedAt: NOW },
      { name: 'Delivery', percentage: 100, reached: false },
    ],
    clientContentSubmitted: true,
    requireClientContent: false,
    finalDeliveredAt: null,
    internalNotes: 'TASK_INTERNAL_SECRET',
    specialInstructions: 'TASK_SPECIAL_INSTRUCTION_SECRET',
    commissionValue: 30,
    commissionEarned: 55,
    commissionBaseAmount: 4321,
    planId: plan._id,
    orderId: order._id,
    ...overrides,
  });
}

async function createInquiry(clientId, planId, messages) {
  const inquiry = await PlanInquiry.create({
    clientId,
    planId,
    messages: messages || [],
    lastMessageAt: messages && messages.length ? messages[messages.length - 1].createdAt : null,
  });
  return PlanInquiry.findById(inquiry._id);
}

function clientMessage(text, createdAt = NOW, senderId = null) {
  return { sender: 'CLIENT', senderId, text, attachments: [], createdAt };
}

function adminMessage(text, createdAt = NOW, senderId = null) {
  return { sender: 'ADMIN', senderId, text, attachments: [], createdAt };
}

async function createDraftRecord(overrides = {}) {
  const channel = overrides.channel || 'PLAN_CHAT';
  const conversationId = channel === 'PLAN_CHAT' ? overrides.inquiryId : overrides.taskId;
  const sourceMessageId = overrides.sourceMessageId || newId();
  const base = {
    channel,
    conversationKey: buildConversationKey(channel, conversationId || newId()),
    activeQueueKey: null,
    clientId: overrides.clientId,
    inquiryId: channel === 'PLAN_CHAT' ? overrides.inquiryId || null : null,
    taskId: channel === 'TASK_CHAT' ? overrides.taskId || null : null,
    planId: overrides.planId || null,
    sourceMessageId,
    sourceSenderId: overrides.clientId,
    sourceMessageText: 'staging text',
    latestClientMessageId: overrides.latestClientMessageId || sourceMessageId,
    latestClientMessageText: 'staging text',
    triggerMessageIds: [sourceMessageId],
    status: AI_DRAFT_STATUS.PENDING_REVIEW,
    auditEvents: [{ type: 'QUEUED_FOR_GENERATION', at: NOW, actorId: null, meta: {} }],
  };
  return AiDraft.create({ ...base, ...overrides });
}

test.before(async () => {
  await mongoose.connect(STAGING_URI, { serverSelectionTimeoutMS: 10000 });
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.init(), Task.init(), Order.init(), PlanInquiry.init(),
    Notification.init(), Role.init(), AiDraft.init(), AiBudgetLock.init(),
  ]);
});

test.beforeEach(async () => {
  await Promise.all([
    AiDraft.deleteMany({}), AiBudgetLock.deleteMany({}), User.deleteMany({}),
    Task.deleteMany({}), Order.deleteMany({}), PlanInquiry.deleteMany({}),
    Notification.deleteMany({}), Role.deleteMany({}),
  ]);
  pushCalls.length = 0;
});

test.after(async () => {
  pushNotificationService.sendToUser = originalSendToUser;
  try {
    await mongoose.connection.dropDatabase();
  } finally {
    await mongoose.disconnect();
  }
});

// =====================================================================
// 1. Context builder allowlist & sensitive data exclusion
// =====================================================================

test('STAGING-CONTEXT: PLAN_CHAT context includes only allowlisted fields', async () => {
  const client = await createClient({ name: 'Asha Client', language: 'en' });
  const plan = await createPlan();
  const order = await createOrder(client._id, plan);
  const htmlText = 'Hello <script>alert("xss")</script><b>bold</b> <style>.a{color:red}</style> plan question';
  const inquiry = await createInquiry(client._id, plan._id, [
    clientMessage(htmlText, new Date(NOW.getTime() - 60000), client._id),
  ]);
  const latest = inquiry.messages[0];
  const orderBefore = await Order.findById(order._id).lean();

  const config = stagingConfig();
  const result = await buildContext({
    draft: {
      channel: 'PLAN_CHAT',
      clientId: client._id,
      inquiryId: inquiry._id,
      planId: plan._id,
      sourceMessageId: latest._id,
      latestClientMessageId: latest._id,
    },
    config,
  });

  assert.equal(result.ok, true);
  const ctx = result.context;
  assert.deepEqual(sortedKeys(ctx), ['channel', 'client', 'conversation', 'latestClientMessage', 'recentMessages']);
  assert.deepEqual(sortedKeys(ctx.client), ['languageHint', 'name', 'preferredLanguage']);
  assert.deepEqual(sortedKeys(ctx.conversation), ['latestOrder', 'plan']);
  assert.deepEqual(sortedKeys(ctx.conversation.plan), [...PUBLIC_PLAN_FIELDS].sort());
  assert.deepEqual(sortedKeys(ctx.conversation.latestOrder), ['createdAt', 'items', 'orderStatus', 'paymentStatus']);
  assert.deepEqual(sortedKeys(ctx.conversation.latestOrder.items[0]), ['planTitle', 'quantity']);

  // Allowlisted public values are present; progressTarget now survives the pick.
  assert.equal(ctx.conversation.plan.title, 'Staging Plan');
  assert.equal(ctx.conversation.plan.publicNotes, 'PLAN_PUBLIC_NOTE');
  assert.equal(ctx.conversation.plan.progressTarget, 100);
  assert.equal(ctx.conversation.latestOrder.orderStatus, 'APPROVED');
  assert.equal(ctx.conversation.latestOrder.paymentStatus, 'PAID');
  assert.equal(ctx.conversation.latestOrder.items[0].planTitle, 'Staging Plan');
  assert.equal(ctx.conversation.latestOrder.items[0].quantity, 2);
  assert.equal(ctx.client.name, 'Asha Client');
  assert.equal(ctx.client.preferredLanguage, 'en');

  // HTML/script tags are stripped from untrusted client text.
  assert.ok(!ctx.latestClientMessage.text.includes('<script'));
  assert.ok(!ctx.latestClientMessage.text.includes('<b>'));
  assert.ok(ctx.latestClientMessage.text.includes('Hello'));
  assert.ok(ctx.latestClientMessage.text.includes('bold'));
  assert.ok(ctx.latestClientMessage.text.includes('plan question'));

  // No sensitive data crosses the boundary.
  const serialized = JSON.stringify(ctx);
  for (const marker of [
    'INTERNAL_SECRET_PLAN_NOTE',
    'INTERNAL_SPECIAL_INSTRUCTIONS',
    'SENSITIVE_UPI_REFERENCE_XYZ',
    'ORDER_ADMIN_SECRET',
    'CLIENT_COMPANY_SECRET_MARKER',
    'BILLING_NAME_SECRET_MARKER',
    'BILLING_ADDRESS_SECRET_MARKER',
    'GST_SECRET_MARKER',
    'billing-client-secret@goviralads.test',
    '9999999999',
    '8888888888',
    'staging-hash-not-a-real-password',
    'commission',
    'COMPANY',
  ]) {
    assert.ok(!serialized.includes(marker), `Sensitive marker leaked into PLAN_CHAT context: ${marker}`);
  }

  // Order record is not mutated by context building.
  const orderAfter = await Order.findById(order._id).lean();
  assert.equal(orderAfter.paidStatus, undefined);
  assert.equal(orderAfter.paymentStatus, orderBefore.paymentStatus);
});

test('STAGING-CONTEXT: TASK_CHAT context includes only allowlisted fields', async () => {
  const client = await createClient({ name: 'Ravi Client', language: 'hi' });
  const plan = await createPlan();
  const order = await createOrder(client._id, plan);
  const task = await createClientTask(client._id, plan, order, {
    messages: [clientMessage('Hindi message about task', new Date(NOW.getTime() - 30000), client._id)],
  });
  // Reload to read generated message _id.
  const loadedTask = await Task.findById(task._id);
  const latest = loadedTask.messages[loadedTask.messages.length - 1];

  const result = await buildContext({
    draft: {
      channel: 'TASK_CHAT',
      clientId: client._id,
      taskId: task._id,
      planId: plan._id,
      sourceMessageId: latest._id,
      latestClientMessageId: latest._id,
    },
    config: stagingConfig(),
  });

  assert.equal(result.ok, true);
  const ctx = result.context;
  assert.deepEqual(sortedKeys(ctx), ['channel', 'client', 'conversation', 'latestClientMessage', 'recentMessages']);
  assert.deepEqual(sortedKeys(ctx.conversation), ['latestOrder', 'plan', 'task']);
  assert.deepEqual(sortedKeys(ctx.conversation.task), [...PUBLIC_TASK_FIELDS].sort());
  assert.deepEqual(sortedKeys(ctx.conversation.task.milestones[0]), ['name', 'percentage', 'reached', 'reachedAt']);
  assert.equal(ctx.conversation.task.title, 'Client Task');
  assert.equal(ctx.conversation.task.progress, 40);
  assert.equal(ctx.conversation.task.milestones.length, 2);
  assert.equal(ctx.conversation.task.milestones[0].color, undefined);
  assert.deepEqual(sortedKeys(ctx.conversation.plan), [...PUBLIC_PLAN_FIELDS].sort());
  assert.equal(ctx.conversation.latestOrder.items[0].quantity, 2);
  assert.equal(ctx.client.preferredLanguage, 'hi');
  assert.equal(ctx.client.languageHint, 'en');

  const serialized = JSON.stringify(ctx);
  for (const marker of [
    'TASK_INTERNAL_SECRET',
    'TASK_SPECIAL_INSTRUCTION_SECRET',
    'INTERNAL_SECRET_PLAN_NOTE',
    'INTERNAL_SPECIAL_INSTRUCTIONS',
    'SENSITIVE_UPI_REFERENCE_XYZ',
    'ORDER_ADMIN_SECRET',
    'CLIENT_COMPANY_SECRET_MARKER',
    'BILLING_ADDRESS_SECRET_MARKER',
    'commission',
    '#123456',
  ]) {
    assert.ok(!serialized.includes(marker), `Sensitive marker leaked into TASK_CHAT context: ${marker}`);
  }
});

test('STAGING-CONTEXT: cross-client conversation ownership is rejected', async () => {
  const clientA = await createClient({ name: 'Owner Client' });
  const clientB = await createClient({ name: 'Other Client' });
  const plan = await createPlan();
  const order = await createOrder(clientA._id, plan);
  const task = await createClientTask(clientA._id, plan, order, {
    messages: [clientMessage('Private message from client A', NOW, clientA._id)],
  });
  const loadedTask = await Task.findById(task._id);
  const msgId = loadedTask.messages[0]._id;
  const inquiry = await createInquiry(clientA._id, plan._id, [clientMessage('Private inquiry A', NOW, clientA._id)]);
  const inquiryMsgId = inquiry.messages[0]._id;

  // Client B's draft pointing at client A's task.
  const taskState = await checkConversationState({
    draft: { channel: 'TASK_CHAT', clientId: clientB._id, taskId: task._id, sourceMessageId: msgId, latestClientMessageId: msgId },
  });
  assert.deepEqual([taskState.ok, taskState.state], [false, 'OWNERSHIP_NOT_VERIFIED']);

  const taskCtx = await buildContext({
    draft: { channel: 'TASK_CHAT', clientId: clientB._id, taskId: task._id, sourceMessageId: msgId, latestClientMessageId: msgId },
    config: stagingConfig(),
  });
  assert.deepEqual([taskCtx.ok, taskCtx.reason], [false, 'OWNERSHIP_NOT_VERIFIED']);

  // Client B's draft pointing at client A's plan inquiry.
  const planState = await checkConversationState({
    draft: { channel: 'PLAN_CHAT', clientId: clientB._id, inquiryId: inquiry._id, sourceMessageId: inquiryMsgId, latestClientMessageId: inquiryMsgId },
  });
  assert.deepEqual([planState.ok, planState.state], [false, 'OWNERSHIP_NOT_VERIFIED']);

  const planCtx = await buildContext({
    draft: { channel: 'PLAN_CHAT', clientId: clientB._id, inquiryId: inquiry._id, planId: plan._id, sourceMessageId: inquiryMsgId, latestClientMessageId: inquiryMsgId },
    config: stagingConfig(),
  });
  assert.deepEqual([planCtx.ok, planCtx.reason], [false, 'OWNERSHIP_NOT_VERIFIED']);

  // Sanity: client A's own draft resolves.
  const own = await checkConversationState({
    draft: { channel: 'PLAN_CHAT', clientId: clientA._id, inquiryId: inquiry._id, sourceMessageId: inquiryMsgId, latestClientMessageId: inquiryMsgId },
  });
  assert.deepEqual([own.ok, own.state], [true, 'AWAITING_REPLY']);
});

test('STAGING-CONTEXT: conversation state guards reject stale, replied, empty and unlisted targets', async () => {
  const client = await createClient();
  const plan = await createPlan();
  const hiddenPlan = await createPlan({ title: 'Unlisted Plan', isListedInPlans: false });
  const deletedClient = await createClient({ name: 'Deleted Client', isDeleted: true });

  // Admin already replied.
  const repliedInquiry = await createInquiry(client._id, plan._id, [
    clientMessage('Hi', new Date(NOW.getTime() - 60000), client._id),
    adminMessage('Hello from admin', NOW, null),
  ]);
  const repliedState = await checkConversationState({
    draft: {
      channel: 'PLAN_CHAT', clientId: client._id, inquiryId: repliedInquiry._id,
      sourceMessageId: repliedInquiry.messages[0]._id,
      latestClientMessageId: repliedInquiry.messages[0]._id,
    },
  });
  assert.deepEqual([repliedState.ok, repliedState.state], [false, 'ADMIN_ALREADY_REPLIED']);

  // Newer client message than expected.
  const newerPlan = await createPlan({ title: 'Newer Plan' });
  const newerInquiry = await createInquiry(client._id, newerPlan._id, [
    clientMessage('First', new Date(NOW.getTime() - 60000), client._id),
    clientMessage('Newer', NOW, client._id),
  ]);
  const newerState = await checkConversationState({
    draft: {
      channel: 'PLAN_CHAT', clientId: client._id, inquiryId: newerInquiry._id,
      sourceMessageId: newerInquiry.messages[0]._id,
      latestClientMessageId: newerInquiry.messages[0]._id,
    },
    expectedLatestClientMessageId: newerInquiry.messages[0]._id,
  });
  assert.deepEqual([newerState.ok, newerState.state], [false, 'NEWER_CLIENT_MESSAGE']);

  // Source message not present in conversation.
  const sourceMissing = await checkConversationState({
    draft: {
      channel: 'PLAN_CHAT', clientId: client._id, inquiryId: newerInquiry._id,
      sourceMessageId: newId(), latestClientMessageId: newerInquiry.messages[1]._id,
    },
  });
  assert.deepEqual([sourceMissing.ok, sourceMissing.state], [false, 'SOURCE_MESSAGE_NOT_FOUND']);

  // Empty conversation.
  const emptyPlan = await createPlan({ title: 'Empty Plan' });
  const emptyInquiry = await createInquiry(client._id, emptyPlan._id, []);
  const emptyState = await checkConversationState({
    draft: { channel: 'PLAN_CHAT', clientId: client._id, inquiryId: emptyInquiry._id, sourceMessageId: newId() },
  });
  assert.deepEqual([emptyState.ok, emptyState.state], [false, 'EMPTY_CONVERSATION']);

  // Plan not listed publicly.
  const listedInquiry = await createInquiry(client._id, hiddenPlan._id, [clientMessage('Question', NOW, client._id)]);
  const msg = listedInquiry.messages[0]._id;
  const hiddenCtx = await buildContext({
    draft: {
      channel: 'PLAN_CHAT', clientId: client._id, inquiryId: listedInquiry._id, planId: hiddenPlan._id,
      sourceMessageId: msg, latestClientMessageId: msg,
    },
    config: stagingConfig(),
  });
  assert.deepEqual([hiddenCtx.ok, hiddenCtx.reason], [false, 'PLAN_NOT_FOUND']);

  // Unsupported channel.
  const unsupported = await buildContext({
    draft: { channel: 'SMS', clientId: client._id, sourceMessageId: msg },
    config: stagingConfig(),
  });
  assert.deepEqual([unsupported.ok, unsupported.reason], [false, 'UNSUPPORTED_CHANNEL']);

  // Deleted client account.
  const deletedInquiry = await createInquiry(deletedClient._id, plan._id, [clientMessage('Hi', NOW, deletedClient._id)]);
  const deletedMsg = deletedInquiry.messages[0]._id;
  const deletedCtx = await buildContext({
    draft: {
      channel: 'PLAN_CHAT', clientId: deletedClient._id, inquiryId: deletedInquiry._id, planId: plan._id,
      sourceMessageId: deletedMsg, latestClientMessageId: deletedMsg,
    },
    config: stagingConfig(),
  });
  assert.deepEqual([deletedCtx.ok, deletedCtx.reason], [false, 'OWNERSHIP_NOT_VERIFIED']);
});

test('STAGING-CONTEXT: message selection respects count and character bounds', () => {
  const messages = [];
  for (let i = 0; i < 10; i += 1) {
    messages.push({ sender: 'CLIENT', text: `Message number ${i}`, createdAt: new Date(NOW.getTime() + i * 1000) });
  }
  const limited = pickMessages(messages, 3, 12000);
  assert.equal(limited.length, 3);
  assert.deepEqual(limited.map(m => m.text), ['Message number 7', 'Message number 8', 'Message number 9']);

  const tiny = pickMessages(messages, 20, 5);
  assert.equal(tiny.length, 1);
  assert.equal(tiny[0].text, 'M');

  const result = pickMessages(messages, 20, 12000);
  assert.equal(result.length, 10);
  assert.equal(result[0].text, 'Message number 0');
  assert.equal(result[9].text, 'Message number 9');
});

// =====================================================================
// 2. End-to-end real service: context -> mocked generation -> pending review
// =====================================================================

test('STAGING-SAFETY: end-to-end PLAN_CHAT draft stays pending review and notifies only main admins', async () => {
  const client = await createClient({ name: 'Staging Client E2E', language: 'en' });
  const plan = await createPlan();
  await createOrder(client._id, plan);
  const mainAdmin = await createAdmin({ identifier: 'staging-main-admin@goviralads.test' });
  const customRole = await Role.create({ name: 'Support Role', displayName: 'Support Role', permissions: { canReviewAiDrafts: true } });
  const customAdmin = await createAdmin({ customRole: customRole._id });
  const disabledAdmin = await createAdmin({ status: 'DISABLED' });
  const deletedAdmin = await createAdmin({ isDeleted: true });
  const inquiry = await createInquiry(client._id, plan._id, [
    clientMessage('Original client question about plan', new Date(NOW.getTime() - 60000), client._id),
  ]);
  const sourceMessage = inquiry.messages[0];
  const messagesBefore = inquiry.messages.map(m => String(m._id));

  let generateCalls = 0;
  const config = stagingConfig();
  const service = createAiDraftService({
    getAiConfig: () => config,
    generateDraft: async (args) => {
      generateCalls += 1;
      assert.equal(args.template.version, 'v1');
      assert.equal(args.context.channel, 'PLAN_CHAT');
      return makeResult({ draftReply: 'STAGING AI DRAFT REPLY - NOT SENT' });
    },
    now: () => new Date(NOW),
    logger: silentLogger(),
  });

  const enqueue = await service.onClientMessage({
    channel: 'PLAN_CHAT',
    clientId: client._id,
    inquiryId: inquiry._id,
    planId: plan._id,
    sourceMessageId: sourceMessage._id,
    sender: 'CLIENT',
    text: sourceMessage.text,
  });
  assert.equal(enqueue.enqueued, true);
  assert.equal(enqueue.created, true);

  const summary = await service.runOnce();
  assert.equal(summary.processed, 1);
  assert.equal(summary.ready, 1);
  assert.equal(generateCalls, 1);

  const draft = await AiDraft.findById(enqueue.draft._id).lean();
  assert.equal(draft.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(draft.draftText, 'STAGING AI DRAFT REPLY - NOT SENT');
  assert.equal(draft.review.decision, 'PENDING');
  assert.equal(draft.review.reviewerId, null);
  assert.equal(draft.review.reviewedAt, null);
  assert.equal(draft.deliveredText, '');
  assert.equal(draft.delivery.deliveredAt, null);
  assert.equal(draft.delivery.deliveredBy, null);
  assert.equal(draft.delivery.notificationId, null);
  assert.equal(draft.delivery.channelMessageId, null);
  assert.ok(draft.contextSnapshot);
  assert.equal(draft.contextSnapshot.latestClientMessage.text, 'Original client question about plan');
  assert.ok(draft.contextExpiresAt instanceof Date);
  assert.equal(draft.contextExpiresAt.getTime(), NOW.getTime() + 180 * 86400000);
  const auditTypes = draft.auditEvents.map(e => e.type);
  assert.ok(auditTypes.includes('QUEUED_FOR_GENERATION'));
  assert.ok(auditTypes.includes('GENERATION_STARTED'));
  assert.ok(auditTypes.includes('DRAFT_READY_FOR_REVIEW'));

  // Manual chat history is untouched: no AI text was appended or delivered.
  const inquiryAfter = await PlanInquiry.findById(inquiry._id).lean();
  assert.deepEqual(inquiryAfter.messages.map(m => String(m._id)), messagesBefore);
  assert.ok(!JSON.stringify(inquiryAfter.messages).includes('STAGING AI DRAFT REPLY'));

  // Only the active main admin is notified; notification has no draft content.
  const notifications = await Notification.find({}).lean();
  assert.equal(notifications.length, 1);
  const notif = notifications[0];
  assert.equal(String(notif.recipientId), String(mainAdmin._id));
  assert.equal(notif.type, 'AI_DRAFT_READY');
  assert.equal(notif.title, 'AI draft ready for review');
  assert.equal(notif.message, 'A new Plan Chat draft is waiting for Main Admin review.');
  assert.equal(String(notif.relatedEntity.entityId), String(draft._id));
  assert.equal(notif.relatedEntity.entityType, 'AI_DRAFT');
  const notifSerialized = JSON.stringify(notif);
  assert.ok(!notifSerialized.includes('STAGING AI DRAFT REPLY'));
  assert.ok(!notifSerialized.includes('Original client question'));
  assert.ok(!notifications.some(n => String(n.recipientId) === String(customAdmin._id)));
  assert.ok(!notifications.some(n => String(n.recipientId) === String(disabledAdmin._id)));
  assert.ok(!notifications.some(n => String(n.recipientId) === String(deletedAdmin._id)));
  assert.ok(!notifications.some(n => String(n.recipientId) === String(client._id)));

  // Push payload also carries no draft content and deep-links to review inbox.
  assert.equal(pushCalls.length, 1);
  const [pushRecipient, pushBody, pushOptions] = pushCalls[0];
  assert.equal(pushRecipient, String(mainAdmin._id));
  assert.equal(pushBody.title, 'AI draft ready for review');
  assert.equal(pushOptions.url, `/ai-inbox?draftId=${draft._id}`);
  assert.ok(!JSON.stringify(pushBody).includes('STAGING AI DRAFT REPLY'));

  // Notification scoping: client sees nothing, cannot mark admin notification read.
  const clientNotifs = await notificationService.getNotificationsForUser(client._id);
  assert.equal(clientNotifs.length, 0);
  assert.equal(await notificationService.getUnreadCount(client._id), 0);
  assert.equal(await notificationService.getUnreadCount(mainAdmin._id), 1);
  await assert.rejects(() => notificationService.markNotificationAsRead(notif._id, client._id));
  await assert.rejects(() => notificationService.markNotificationAsRead(notif._id, customAdmin._id));
  const marked = await notificationService.markNotificationAsRead(notif._id, mainAdmin._id);
  assert.equal(marked.isRead, true);
  assert.equal(await notificationService.getUnreadCount(mainAdmin._id), 0);
});

test('STAGING-SAFETY: in-flight newer client message supersedes older draft; newer draft uses latest message', async () => {
  const client = await createClient({ name: 'Supersede Client' });
  const plan = await createPlan();
  await createOrder(client._id, plan);
  await createAdmin({ identifier: 'staging-main-admin@goviralads.test' });
  const inquiry = await createInquiry(client._id, plan._id, [
    clientMessage('First client message', new Date(NOW.getTime() - 60000), client._id),
  ]);
  const firstMessage = inquiry.messages[0];

  const gate = deferred();
  let callCount = 0;
  const seenInputs = [];
  const config = stagingConfig();
  const service = createAiDraftService({
    getAiConfig: () => config,
    generateDraft: async (args) => {
      callCount += 1;
      seenInputs.push(args.context);
      if (callCount === 1) {
        // While generation is in flight, the client sends a newer message.
        const updated = await PlanInquiry.findByIdAndUpdate(
          inquiry._id,
          { $push: { messages: clientMessage('Second newer client message', NOW, client._id) }, $set: { lastMessageAt: NOW } },
          { new: true }
        );
        const secondMessage = updated.messages[updated.messages.length - 1];
        const enqueueSecond = await service.onClientMessage({
          channel: 'PLAN_CHAT',
          clientId: client._id,
          inquiryId: inquiry._id,
          planId: plan._id,
          sourceMessageId: secondMessage._id,
          sender: 'CLIENT',
          text: secondMessage.text,
        });
        assert.equal(enqueueSecond.enqueued, true);
        assert.equal(enqueueSecond.created, true);
        gate.enqueued = enqueueSecond.draft._id;
        await gate.promise;
      }
      return makeResult({ draftReply: `DRAFT-${callCount}` });
    },
    now: () => new Date(NOW),
    logger: silentLogger(),
  });

  const firstEnqueue = await service.onClientMessage({
    channel: 'PLAN_CHAT',
    clientId: client._id,
    inquiryId: inquiry._id,
    planId: plan._id,
    sourceMessageId: firstMessage._id,
    sender: 'CLIENT',
    text: firstMessage.text,
  });

  const firstRunPromise = service.runOnce();
  // Wait until the second message was enqueued while call 1 is still in flight.
  for (let i = 0; i < 200 && !gate.enqueued; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.ok(gate.enqueued, 'Expected second draft to be enqueued while first generation was in flight');
  gate.resolve();
  const firstSummary = await firstRunPromise;
  assert.equal(firstSummary.processed, 1);
  assert.equal(firstSummary.superseded, 1);
  assert.equal(firstSummary.ready, 0);

  const firstDraft = await AiDraft.findById(firstEnqueue.draft._id).lean();
  assert.equal(firstDraft.status, AI_DRAFT_STATUS.SUPERSEDED);
  assert.equal(firstDraft.supersededReason, 'NEWER_CLIENT_MESSAGE');
  assert.equal(firstDraft.draftText, 'DRAFT-1');
  assert.ok(firstDraft.aiMeta.estimatedCostUsd > 0);
  assert.equal(firstDraft.aiMeta.usage.totalTokens, 1200);
  assert.ok(firstDraft.auditEvents.some(e => e.type === 'DRAFT_GENERATED_BUT_SUPERSEDED'));
  assert.equal(await Notification.countDocuments({ type: 'AI_DRAFT_READY' }), 0);
  assert.equal(seenInputs[0].latestClientMessage.text, 'First client message');

  // Second worker pass processes the newer draft with the newest message.
  const secondSummary = await service.runOnce();
  assert.equal(secondSummary.processed, 1);
  assert.equal(secondSummary.ready, 1);
  assert.equal(secondSummary.superseded, 0);
  const secondDraft = await AiDraft.findById(gate.enqueued).lean();
  assert.equal(secondDraft.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(secondDraft.draftText, 'DRAFT-2');
  assert.equal(secondDraft.contextSnapshot.latestClientMessage.text, 'Second newer client message');
  assert.equal(seenInputs[1].latestClientMessage.text, 'Second newer client message');
  assert.equal(await Notification.countDocuments({ type: 'AI_DRAFT_READY' }), 1);
  const storedInquiry = await PlanInquiry.findById(inquiry._id).lean();
  assert.equal(storedInquiry.messages.length, 2);
  assert.equal(storedInquiry.messages[1].sender, 'CLIENT');
});

test('STAGING-SAFETY: context snapshot retention expiry clears snapshot but keeps draft and audit trail', async () => {
  const client = await createClient({ name: 'Retention Client' });
  const plan = await createPlan();
  await createOrder(client._id, plan);
  await createAdmin({ identifier: 'staging-main-admin@goviralads.test' });
  const inquiry = await createInquiry(client._id, plan._id, [
    clientMessage('Retention question', new Date(NOW.getTime() - 1000), client._id),
  ]);
  const msg = inquiry.messages[0];
  const config = stagingConfig({ contextRetentionDays: 30 });
  const service = createAiDraftService({
    getAiConfig: () => config,
    generateDraft: async () => makeResult(),
    now: () => new Date(NOW),
    logger: silentLogger(),
  });
  const enqueue = await service.onClientMessage({
    channel: 'PLAN_CHAT', clientId: client._id, inquiryId: inquiry._id, planId: plan._id,
    sourceMessageId: msg._id, sender: 'CLIENT', text: msg.text,
  });
  const summary = await service.runOnce();
  assert.equal(summary.ready, 1);

  const before = await AiDraft.findById(enqueue.draft._id).lean();
  assert.ok(before.contextSnapshot);
  assert.equal(before.contextExpiresAt.getTime(), NOW.getTime() + 30 * 86400000);

  // Not yet expired.
  const early = await service.expireContextSnapshots(new Date(NOW.getTime() + 29 * 86400000));
  assert.equal(early, 0);
  assert.ok((await AiDraft.findById(enqueue.draft._id).lean()).contextSnapshot);

  const expiredCount = await service.expireContextSnapshots(new Date(NOW.getTime() + 31 * 86400000));
  assert.equal(expiredCount, 1);
  const after = await AiDraft.findById(enqueue.draft._id).lean();
  assert.equal(after.contextSnapshot, null);
  assert.equal(after.status, AI_DRAFT_STATUS.PENDING_REVIEW);
  assert.equal(after.draftText, before.draftText);
  assert.ok(after.auditEvents.some(e => e.type === 'CONTEXT_SNAPSHOT_EXPIRED' && e.meta.reason === 'RETENTION_EXPIRED'));
  assert.ok(after.auditEvents.some(e => e.type === 'DRAFT_READY_FOR_REVIEW'));
  assert.equal(await service.expireContextSnapshots(new Date(NOW.getTime() + 32 * 86400000)), 0);

  // Retention of 0 days never stores a snapshot.
  await AiDraft.deleteMany({});
  const noRetentionConfig = stagingConfig({ contextRetentionDays: 0 });
  const serviceNoRetention = createAiDraftService({
    getAiConfig: () => noRetentionConfig,
    generateDraft: async () => makeResult(),
    now: () => new Date(NOW),
    logger: silentLogger(),
  });
  const second = await serviceNoRetention.onClientMessage({
    channel: 'PLAN_CHAT', clientId: client._id, inquiryId: inquiry._id, planId: plan._id,
    sourceMessageId: msg._id, sender: 'CLIENT', text: msg.text,
  });
  const secondSummary = await serviceNoRetention.runOnce();
  assert.equal(secondSummary.ready, 1);
  const stored = await AiDraft.findById(second.draft._id).lean();
  assert.equal(stored.contextSnapshot, null);
  assert.equal(stored.contextExpiresAt, null);
});

test('STAGING-SAFETY: review, edit and audit-history schema foundations behave correctly', async () => {
  const client = await createClient();
  const plan = await createPlan();
  const inquiry = await createInquiry(client._id, plan._id, [clientMessage('Review schema question', NOW, client._id)]);
  const sourceId = inquiry.messages[0]._id;
  const reviewerId = newId();

  const draft = await createDraftRecord({
    clientId: client._id,
    inquiryId: inquiry._id,
    planId: plan._id,
    sourceMessageId: sourceId,
    latestClientMessageId: sourceId,
    draftText: 'AI generated draft text',
    language: 'en',
    aiMeta: { model: 'gpt-5.4-mini', promptVersion: 'v1', estimatedCostUsd: 0.001, generatedAt: NOW },
  });

  // Approval foundation: status + review metadata persist, no delivery fields.
  draft.status = AI_DRAFT_STATUS.APPROVED;
  draft.review = { reviewerId, decision: 'APPROVED', note: 'Looks accurate', reviewedAt: NOW };
  draft.auditEvents.push({ type: 'APPROVED_BY_REVIEWER', at: NOW, actorId: reviewerId, meta: { source: 'staging-review' } });
  await draft.save();
  const approved = await AiDraft.findById(draft._id).lean();
  assert.equal(approved.status, 'APPROVED');
  assert.equal(approved.review.decision, 'APPROVED');
  assert.equal(String(approved.review.reviewerId), String(reviewerId));
  assert.equal(approved.review.note, 'Looks accurate');
  assert.equal(approved.delivery.deliveredAt, null);
  assert.equal(approved.delivery.deliveredBy, null);
  assert.equal(approved.delivery.notificationId, null);
  assert.equal(approved.delivery.channelMessageId, null);
  assert.equal(approved.deliveredText, '');
  assert.equal(approved.auditEvents.length, 2);

  // Edit foundation: edited text history persists separately from original draftText.
  approved.status = 'EDITED_APPROVED';
  approved.review.decision = 'EDITED';
  approved.review.note = 'Tightened wording';
  approved.edits = [{ text: 'Edited reply text', editedBy: reviewerId, editedAt: NOW }];
  approved.auditEvents.push({ type: 'EDITED_BY_REVIEWER', at: NOW, actorId: reviewerId, meta: { chars: 17 } });
  await AiDraft.findByIdAndUpdate(draft._id, {
    $set: {
      status: approved.status,
      review: approved.review,
      edits: approved.edits,
    },
    $push: { auditEvents: { type: 'EDITED_BY_REVIEWER', at: NOW, actorId: reviewerId, meta: { chars: 17 } } },
  }, { runValidators: true });
  const edited = await AiDraft.findById(draft._id).lean();
  assert.equal(edited.status, 'EDITED_APPROVED');
  assert.equal(edited.draftText, 'AI generated draft text');
  assert.equal(edited.edits.length, 1);
  assert.equal(edited.edits[0].text, 'Edited reply text');
  assert.equal(String(edited.edits[0].editedBy), String(reviewerId));
  assert.equal(edited.review.decision, 'EDITED');
  assert.equal(edited.auditEvents.length, 3);

  // Rejection foundation.
  const rejected = await AiDraft.findByIdAndUpdate(draft._id, {
    $set: {
      status: 'REJECTED',
      review: { reviewerId, decision: 'REJECTED', note: 'Incorrect plan detail', reviewedAt: NOW },
    },
    $push: { auditEvents: { type: 'REJECTED_BY_REVIEWER', at: NOW, actorId: reviewerId, meta: {} } },
  }, { runValidators: true, new: true }).lean();
  assert.equal(rejected.status, 'REJECTED');
  assert.equal(rejected.review.decision, 'REJECTED');
  assert.equal(rejected.auditEvents.length, 4);

  // Schema validation rejects invalid review decisions, audit events and edits.
  const invalidReviewDoc = new AiDraft(rejected);
  invalidReviewDoc.review.decision = 'AUTO_APPROVED';
  await assert.rejects(() => invalidReviewDoc.validate(), /review\.decision|enum/i);

  const invalidAuditDoc = new AiDraft(rejected);
  invalidAuditDoc.auditEvents = [{ at: NOW }];
  await assert.rejects(() => invalidAuditDoc.validate(), /type/i);

  const invalidEditDoc = new AiDraft(rejected);
  invalidEditDoc.edits = [{ text: '', editedBy: reviewerId, editedAt: NOW }];
  await assert.rejects(() => invalidEditDoc.validate(), /text/i);

  // Phase 1 service never moves a draft to DELIVERED / DELIVERY_FAILED on its own.
  const source = require('node:fs').readFileSync(
    path.resolve(__dirname, '..', '..', 'src', 'services', 'ai', 'aiDraftService.js'),
    'utf8'
  );
  const serviceSection = source.slice(0, source.indexOf('module.exports'));
  const deliveredAssignments = serviceSection.match(/status:\s*AI_DRAFT_STATUS\.(DELIVERED|DELIVERY_FAILED)/g) || [];
  assert.equal(deliveredAssignments.length, 0);
  const { buildRequestBody } = require('../../src/services/ai/aiOpenAIClient');
  const { getPromptTemplate } = require('../../src/services/ai/aiPromptBuilder');
  const requestBody = buildRequestBody({ config: stagingConfig(), template: getPromptTemplate('v1'), input: 'staging input' });
  assert.deepEqual(Object.keys(requestBody).sort(), ['input', 'instructions', 'max_output_tokens', 'model', 'store', 'text']);
  assert.equal(requestBody.store, false);
  assert.equal(requestBody.tools, undefined);
  assert.equal(requestBody.tool_choice, undefined);
  assert.equal(requestBody.functions, undefined);
  assert.equal(requestBody.function_call, undefined);
  assert.equal(requestBody.previous_response_id, undefined);
});

// =====================================================================
// 3. Zero external egress proof
// =====================================================================

test('STAGING-EGRESS: no external network call was made during safety verification', () => {
  const report = { ...egress };
  console.log(`STAGING_SAFETY_EGRESS_REPORT ${JSON.stringify(report)}`);
  assert.deepEqual(report.externalFetch, []);
  assert.deepEqual(report.externalHttps, []);
  assert.deepEqual(report.externalHttp, []);
});

