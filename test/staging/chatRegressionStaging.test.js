'use strict';

// Phase 1 staging verification: existing Plan Chat / Task Chat regression,
// authorization, client isolation, non-blocking AI hooks, AI draft review
// permission foundation and zero external API egress.
// Runs ONLY against a disposable local MongoDB staging database.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');

// Safe local-only environment: never load dotenv, never use a real key.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase1-staging-test-secret';
process.env.MAIN_ADMIN_IDENTIFIER = process.env.MAIN_ADMIN_IDENTIFIER || 'staging-main-admin@goviralads.test';
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_PASS;
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AI_ASSISTANT_ENABLED;
delete process.env.OPENAI_API_KEY;

const DEFAULT_URI = 'mongodb://127.0.0.1:27031/gva_ai_phase1_staging_chat';
const STAGING_URI = process.env.AI_PHASE1_CHAT_STAGING_URI || DEFAULT_URI;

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

// ---- Models
const User = require('../../src/models/User');
const { Task } = require('../../src/models/Task');
const { Order } = require('../../src/models/Order');
const { PlanInquiry } = require('../../src/models/PlanInquiry');
const Notification = require('../../src/models/Notification');
const Role = require('../../src/models/Role');
const { AiDraft } = require('../../src/models/AiDraft');
const { AiBudgetLock } = require('../../src/models/AiBudgetLock');

// ---- Side-effect stubs (no FCM, no email provider).
const pushNotificationService = require('../../src/services/pushNotificationService');
const emailService = require('../../src/services/emailService');
const pushCalls = [];
const originalPush = {};
for (const name of ['sendToUser', 'sendMessageToAllAdmins', 'sendPlanMessageToAllAdmins', 'sendPlanMessageToClient', 'sendMessageNotification']) {
  originalPush[name] = pushNotificationService[name];
  pushNotificationService[name] = async (...args) => {
    pushCalls.push({ name, args });
    return { success: true, stubbed: true };
  };
}
const originalEmailSend = emailService.send;
const originalEmailConfigured = emailService.isConfigured;
const emailCalls = [];
emailService.isConfigured = () => false;
emailService.send = async (...args) => {
  emailCalls.push(args);
  return { success: true, stubbed: true };
};

// ---- Routers and middleware
const clientRouter = require('../../src/routes/client');
const adminRouter = require('../../src/routes/admin');
const { authenticateJWT } = require('../../src/middleware/auth');
const { requirePermission } = require('../../src/middleware/permissions');
const aiDraftService = require('../../src/services/ai/aiDraftService');

const NOW = new Date('2026-09-15T10:00:00.000Z');
const newId = () => new mongoose.Types.ObjectId();

function silentLogger() {
  return { log() {}, info() {}, warn() {}, error() {} };
}

// Ephemeral local HTTP server mounting the real routers.
const app = express();
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  // Silence route console noise while keeping real behavior.
  next();
});
app.use('/client', clientRouter);
app.use('/admin', adminRouter);
app.get('/staging/ai-review-check', authenticateJWT, requirePermission('canReviewAiDrafts'), (req, res) => {
  res.status(200).json({ ok: true, userId: req.user.id });
});
app.use((req, res) => res.status(404).json({ error: 'Not found' }));

let server;
let baseUrl;

async function request(method, urlPath, { token, body } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await response.json(); } catch (_) { data = null; }
  return { status: response.status, body: data };
}

function signToken(user) {
  return jwt.sign(
    { sub: String(user._id), role: user.role, identifier: user.identifier },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' }
  );
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function createClient({ name, identifier } = {}) {
  const suffix = newId().toHexString().slice(-8);
  return User.create({
    identifier: identifier || `staging-chat-client-${suffix}@goviralads.test`,
    passwordHash: 'staging-hash-not-a-real-password',
    role: 'CLIENT',
    status: 'ACTIVE',
    profile: { name: name || `Chat Client ${suffix}`, language: 'en' },
  });
}

async function createAdmin({ identifier, customRole = null, status = 'ACTIVE' } = {}) {
  const suffix = newId().toHexString().slice(-8);
  return User.create({
    identifier: identifier || `staging-chat-admin-${suffix}@goviralads.test`,
    passwordHash: 'staging-hash-not-a-real-password',
    role: 'ADMIN',
    customRole,
    status,
    profile: { name: `Chat Admin ${suffix}` },
  });
}

async function createPlan(overrides = {}) {
  return Task.create({
    title: 'Staging Chat Plan',
    description: 'Public plan description',
    creditCost: 100,
    status: 'LISTED',
    priority: 'Medium',
    isListedInPlans: true,
    isActivePlan: true,
    clientId: null,
    visibility: 'PUBLIC',
    internalNotes: 'PLAN_INTERNAL_SECRET_NOT_FOR_CHAT',
    ...overrides,
  });
}

async function createClientTask(clientId, overrides = {}) {
  return Task.create({
    clientId,
    title: 'Staging Chat Task',
    description: 'Task description',
    creditCost: 100,
    status: 'ACTIVE',
    priority: 'Medium',
    internalNotes: 'TASK_INTERNAL_SECRET_NOT_FOR_CHAT',
    ...overrides,
  });
}

function collectRoutePaths(router) {
  const found = [];
  const stack = router && router.stack ? router.stack : [];
  for (const layer of stack) {
    if (layer.route) {
      found.push({ path: layer.route.path, methods: Object.keys(layer.route.methods || {}) });
    } else if (layer.handle && layer.handle.stack) {
      found.push(...collectRoutePaths(layer.handle));
    }
  }
  return found;
}

test.before(async () => {
  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
  await mongoose.connect(STAGING_URI, { serverSelectionTimeoutMS: 10000 });
  await mongoose.connection.dropDatabase();
  await Promise.all([
    User.init(), Task.init(), Order.init(), PlanInquiry.init(),
    Notification.init(), Role.init(), AiDraft.init(), AiBudgetLock.init(),
  ]);
});

test.beforeEach(async () => {
  delete process.env.AI_ASSISTANT_ENABLED;
  delete process.env.OPENAI_API_KEY;
  await Promise.all([
    AiDraft.deleteMany({}), AiBudgetLock.deleteMany({}), User.deleteMany({}),
    Task.deleteMany({}), Order.deleteMany({}), PlanInquiry.deleteMany({}),
    Notification.deleteMany({}), Role.deleteMany({}),
  ]);
  pushCalls.length = 0;
  emailCalls.length = 0;
});

test.after(async () => {
  delete process.env.AI_ASSISTANT_ENABLED;
  delete process.env.OPENAI_API_KEY;
  pushNotificationService.sendToUser = originalPush.sendToUser;
  pushNotificationService.sendMessageToAllAdmins = originalPush.sendMessageToAllAdmins;
  pushNotificationService.sendPlanMessageToAllAdmins = originalPush.sendPlanMessageToAllAdmins;
  pushNotificationService.sendPlanMessageToClient = originalPush.sendPlanMessageToClient;
  pushNotificationService.sendMessageNotification = originalPush.sendMessageNotification;
  emailService.isConfigured = originalEmailConfigured;
  emailService.send = originalEmailSend;
  try {
    if (server) await new Promise(resolve => server.close(resolve));
    if (mongoose.connection.readyState === 1) await mongoose.connection.dropDatabase();
  } finally {
    if (mongoose.connection.readyState === 1) await mongoose.disconnect();
  }
});

// =====================================================================
// 1. Manual Plan Chat & Task Chat regression
// =====================================================================

test('STAGING-CHAT: Plan Chat client/admin manual messages persist and history stays intact', async () => {
  const client = await createClient({ name: 'Plan Chat Client' });
  const admin = await createAdmin({ identifier: 'staging-main-admin@goviralads.test' });
  const plan = await createPlan();
  const clientToken = signToken(client);
  const adminToken = signToken(admin);
  const savedIds = [];

  // First client message creates the private thread.
  const first = await request('POST', '/client/plan-inquiries', {
    token: clientToken,
    body: { planId: String(plan._id), message: 'Hello, I have a question about this plan.' },
  });
  assert.equal(first.status, 201);
  assert.equal(first.body.inquiry.plan.title, 'Staging Chat Plan');
  assert.equal(first.body.inquiry.messages.length, 1);
  assert.equal(first.body.inquiry.messages[0].senderRole, 'CLIENT');
  assert.equal(first.body.inquiry.messages[0].message, 'Hello, I have a question about this plan.');
  savedIds.push(first.body.inquiry.messages[0].id);
  const inquiryId = first.body.inquiry.id;

  // Second client message reuses the same thread and keeps history.
  const second = await request('POST', '/client/plan-inquiries', {
    token: clientToken,
    body: { planId: String(plan._id), message: 'Second client message.' },
  });
  assert.equal(second.status, 200);
  assert.equal(second.body.inquiry.id, inquiryId);
  assert.equal(second.body.inquiry.messages.length, 2);
  savedIds.push(second.body.inquiry.messages[1].id);
  assert.equal(second.body.inquiry.messages[0].id, savedIds[0]);

  // Client fetch keeps both messages.
  const clientGet = await request('GET', `/client/plan-inquiries/${plan._id}`, { token: clientToken });
  assert.equal(clientGet.status, 200);
  assert.equal(clientGet.body.inquiry.messages.length, 2);
  assert.deepEqual(clientGet.body.inquiry.messages.map(m => m.id), savedIds);

  // Admin reads the same thread.
  const adminGet = await request('GET', `/admin/plan-inquiries/${inquiryId}`, { token: adminToken });
  assert.equal(adminGet.status, 200);
  assert.equal(adminGet.body.inquiry.messages.length, 2);
  assert.equal(adminGet.body.inquiry.client.id, String(client._id));

  // Admin manual reply is appended atomically and visible to the client.
  const reply = await request('POST', `/admin/plan-inquiries/${inquiryId}/reply`, {
    token: adminToken,
    body: { message: 'Manual admin reply from staging.' },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.inquiry.messages.length, 3);
  assert.equal(reply.body.inquiry.messages[2].senderRole, 'ADMIN');
  assert.equal(reply.body.inquiry.messages[2].message, 'Manual admin reply from staging.');
  savedIds.push(reply.body.inquiry.messages[2].id);

  const afterReply = await request('GET', `/client/plan-inquiries/${plan._id}`, { token: clientToken });
  assert.equal(afterReply.status, 200);
  assert.deepEqual(afterReply.body.inquiry.messages.map(m => m.id), savedIds);
  assert.deepEqual(
    afterReply.body.inquiry.messages.map(m => m.message),
    [
      'Hello, I have a question about this plan.',
      'Second client message.',
      'Manual admin reply from staging.',
    ]
  );

  // Existing manual chat behavior: admin PLAN_MESSAGE notification to client, no AI draft/notification.
  const clientNotifs = await Notification.find({ recipientId: client._id }).lean();
  assert.equal(clientNotifs.length, 1);
  assert.equal(clientNotifs[0].type, 'PLAN_MESSAGE');
  assert.equal(await AiDraft.countDocuments({}), 0);
  assert.equal(await Notification.countDocuments({ type: 'AI_DRAFT_READY' }), 0);
  assert.ok(pushCalls.some(c => c.name === 'sendPlanMessageToAllAdmins'));
  assert.ok(pushCalls.some(c => c.name === 'sendPlanMessageToClient'));
});

test('STAGING-CHAT: Task Chat client/admin manual messages persist and history stays intact', async () => {
  const client = await createClient({ name: 'Task Chat Client' });
  const admin = await createAdmin();
  const task = await createClientTask(client._id);
  const clientToken = signToken(client);
  const adminToken = signToken(admin);

  const first = await request('POST', `/client/tasks/${task._id}/message`, {
    token: clientToken,
    body: { text: 'Hello task chat from client.' },
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.success, true);
  assert.equal(first.body.message.sender, 'CLIENT');
  assert.equal(first.body.message.text, 'Hello task chat from client.');
  const firstStored = await Task.findById(task._id).lean();
  const firstMessageId = String(firstStored.messages[0]._id);

  const second = await request('POST', `/client/tasks/${task._id}/message`, {
    token: clientToken,
    body: { text: 'Second task chat message.' },
  });
  assert.equal(second.status, 200);
  const secondStored = await Task.findById(task._id).lean();
  const secondMessageId = String(secondStored.messages[1]._id);

  const clientGet = await request('GET', `/client/tasks/${task._id}/messages`, { token: clientToken });
  assert.equal(clientGet.status, 200);
  assert.equal(clientGet.body.totalMessages, 2);
  // Pagination slices from the end but keeps chronological order within the page.
  assert.deepEqual(clientGet.body.messages.map(m => m.text), ['Hello task chat from client.', 'Second task chat message.']);

  const adminGet = await request('GET', `/admin/tasks/${task._id}/messages`, { token: adminToken });
  assert.equal(adminGet.status, 200);
  assert.equal(adminGet.body.messages.length, 2);

  const reply = await request('POST', `/admin/tasks/${task._id}/message`, {
    token: adminToken,
    body: { text: 'Manual admin task reply.' },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.message.sender, 'ADMIN');
  const replyStored = await Task.findById(task._id).lean();
  const replyId = String(replyStored.messages[2]._id);

  const afterReply = await request('GET', `/client/tasks/${task._id}/messages`, { token: clientToken });
  assert.equal(afterReply.status, 200);
  assert.equal(afterReply.body.totalMessages, 3);
  assert.deepEqual(
    afterReply.body.messages.map(m => m.text),
    ['Hello task chat from client.', 'Second task chat message.', 'Manual admin task reply.']
  );
  const storedTask = await Task.findById(task._id).lean();
  assert.deepEqual(storedTask.messages.map(m => String(m._id)), [firstMessageId, secondMessageId, replyId]);

  // Existing notifications: admin TASK_MESSAGE to client, no AI artifacts.
  const clientNotifs = await Notification.find({ recipientId: client._id }).lean();
  assert.equal(clientNotifs.length, 1);
  assert.equal(clientNotifs[0].type, 'TASK_MESSAGE');
  assert.equal(await AiDraft.countDocuments({}), 0);
  assert.equal(await Notification.countDocuments({ type: 'AI_DRAFT_READY' }), 0);
  assert.ok(pushCalls.some(c => c.name === 'sendMessageToAllAdmins'));
  assert.ok(pushCalls.some(c => c.name === 'sendMessageNotification'));
});

// =====================================================================
// 2. Authorization, client isolation and AI review permission gate
// =====================================================================

test('STAGING-AUTH: chat endpoints enforce authentication, roles and client ownership', async () => {
  const clientA = await createClient({ name: 'Client A' });
  const clientB = await createClient({ name: 'Client B' });
  const admin = await createAdmin();
  const plan = await createPlan();
  const taskA = await createClientTask(clientA._id);
  const tokenA = signToken(clientA);
  const tokenB = signToken(clientB);
  const adminToken = signToken(admin);

  // Client A starts a plan inquiry and a task chat.
  const planMsg = await request('POST', '/client/plan-inquiries', {
    token: tokenA, body: { planId: String(plan._id), message: 'Private plan question from A' },
  });
  assert.equal(planMsg.status, 201);
  const taskMsg = await request('POST', `/client/tasks/${taskA._id}/message`, {
    token: tokenA, body: { text: 'Private task message from A' },
  });
  assert.equal(taskMsg.status, 200);

  // Missing token is rejected on client and admin endpoints.
  assert.equal((await request('GET', `/client/plan-inquiries/${plan._id}`)).status, 401);
  assert.equal((await request('GET', `/admin/plan-inquiries/${planMsg.body.inquiry.id}`)).status, 401);
  assert.equal((await request('GET', `/client/tasks/${taskA._id}/messages`)).status, 401);

  // Role boundaries.
  assert.equal((await request('GET', `/admin/tasks/${taskA._id}/messages`, { token: tokenA })).status, 403);
  assert.equal((await request('GET', `/admin/plan-inquiries/${planMsg.body.inquiry.id}`, { token: tokenA })).status, 403);
  assert.equal((await request('POST', `/admin/plan-inquiries/${planMsg.body.inquiry.id}/reply`, {
    token: tokenA, body: { message: 'Client cannot reply as admin' },
  })).status, 403);
  assert.equal((await request('GET', `/client/plan-inquiries/${plan._id}`, { token: adminToken })).status, 403);
  assert.equal((await request('GET', `/client/tasks/${taskA._id}/messages`, { token: adminToken })).status, 403);

  // Client B cannot read or write client A's task chat.
  assert.equal((await request('GET', `/client/tasks/${taskA._id}/messages`, { token: tokenB })).status, 403);
  assert.equal((await request('POST', `/client/tasks/${taskA._id}/message`, {
    token: tokenB, body: { text: 'Client B intrusion attempt' },
  })).status, 403);
  const taskAfter = await Task.findById(taskA._id).lean();
  assert.equal(taskAfter.messages.length, 1);
  assert.equal(taskAfter.messages[0].text, 'Private task message from A');

  // Client B never sees client A's plan inquiry; their own thread is separate.
  const bGet = await request('GET', `/client/plan-inquiries/${plan._id}`, { token: tokenB });
  assert.equal(bGet.status, 200);
  assert.equal(bGet.body.inquiry, null);

  const bPost = await request('POST', '/client/plan-inquiries', {
    token: tokenB, body: { planId: String(plan._id), message: 'Client B own question' },
  });
  assert.equal(bPost.status, 201);
  assert.notEqual(bPost.body.inquiry.id, planMsg.body.inquiry.id);
  assert.equal(bPost.body.inquiry.messages.length, 1);
  assert.equal(await PlanInquiry.countDocuments({ planId: plan._id }), 2);

  const bList = await request('GET', '/client/plan-inquiries', { token: tokenB });
  assert.equal(bList.status, 200);
  assert.equal(bList.body.inquiries.length, 1);
  assert.equal(bList.body.inquiries[0].id, bPost.body.inquiry.id);
  assert.equal(bList.body.inquiries[0].latestMessage.message, 'Client B own question');

  // Client A's thread still contains only A's message.
  const aGet = await request('GET', `/client/plan-inquiries/${plan._id}`, { token: tokenA });
  assert.equal(aGet.status, 200);
  assert.equal(aGet.body.inquiry.messages.length, 1);
  assert.equal(aGet.body.inquiry.messages[0].message, 'Private plan question from A');
});

test('STAGING-AUTH: AI draft review permission gate allows main admin and denies other roles', async () => {
  const mainAdmin = await createAdmin({ identifier: 'staging-main-admin@goviralads.test' });
  const defaultRole = await Role.create({
    name: 'Default Sub Admin Role',
    displayName: 'Default Sub Admin Role',
    permissions: { canReviewAiDrafts: false },
  });
  const reviewRole = await Role.create({
    name: 'AI Review Role',
    displayName: 'AI Review Role',
    permissions: { canReviewAiDrafts: true },
  });
  const subAdminDefault = await createAdmin({ customRole: defaultRole._id });
  const subAdminExplicit = await createAdmin({ customRole: reviewRole._id });
  const client = await createClient();

  const mainRes = await request('GET', '/staging/ai-review-check', { token: signToken(mainAdmin) });
  assert.equal(mainRes.status, 200);
  assert.equal(mainRes.body.ok, true);

  const deniedRes = await request('GET', '/staging/ai-review-check', { token: signToken(subAdminDefault) });
  assert.equal(deniedRes.status, 403);
  assert.match(deniedRes.body.error, /Permission denied: canReviewAiDrafts/);

  // Explicit foundation: custom role granted canReviewAiDrafts is allowed by the permission middleware.
  const explicitRes = await request('GET', '/staging/ai-review-check', { token: signToken(subAdminExplicit) });
  assert.equal(explicitRes.status, 200);

  const clientRes = await request('GET', '/staging/ai-review-check', { token: signToken(client) });
  assert.equal(clientRes.status, 403);

  assert.equal((await request('GET', '/staging/ai-review-check')).status, 401);

  // Phase 2: AI draft review endpoints exist ONLY on the admin router and are
  // guarded by the strict Main Admin account check. The client router exposes none.
  const adminAiPaths = collectRoutePaths(adminRouter).map(r => String(r.path));
  assert.ok(adminAiPaths.includes('/:draftId/approve'), 'Admin AI approve route must exist');
  assert.ok(adminAiPaths.includes('/:draftId/edit-approve'), 'Admin AI edit-approve route must exist');
  assert.ok(adminAiPaths.includes('/:draftId/reject'), 'Admin AI reject route must exist');
  assert.ok(adminAiPaths.includes('/:draftId/audit'), 'Admin AI audit route must exist');

  const aiRoutePattern = /(ai[-_/]?(draft|review|inbox))/i;
  const clientAiRoutes = collectRoutePaths(clientRouter).filter(r => aiRoutePattern.test(String(r.path)));
  assert.deepEqual(clientAiRoutes, []);

  const adminToken = signToken(mainAdmin);
  const clientToken = signToken(client);
  assert.equal((await request('GET', '/admin/ai-drafts', { token: adminToken })).status, 200);
  // Strict Main Admin account requirement: sub-admins are denied even when their
  // custom role has canReviewAiDrafts:true.
  assert.equal((await request('GET', '/admin/ai-drafts', { token: signToken(subAdminDefault) })).status, 403);
  assert.equal((await request('GET', '/admin/ai-drafts', { token: signToken(subAdminExplicit) })).status, 403);
  assert.equal((await request('GET', '/admin/ai-drafts', { token: signToken(client) })).status, 403);
  assert.equal((await request('GET', '/admin/ai-drafts')).status, 401);
  assert.equal((await request('GET', '/client/ai-drafts', { token: clientToken })).status, 404);
});

// =====================================================================
// 3. AI hooks: disabled = no drafts; enabled enqueues only (no auto-delivery)
// =====================================================================

test('STAGING-AI-HOOKS: disabled AI never creates drafts and never blocks manual chat', async () => {
  const client = await createClient();
  const admin = await createAdmin();
  const plan = await createPlan();
  const task = await createClientTask(client._id);
  const clientToken = signToken(client);
  const adminToken = signToken(admin);

  const planPost = await request('POST', '/client/plan-inquiries', {
    token: clientToken, body: { planId: String(plan._id), message: 'AI disabled plan message' },
  });
  assert.equal(planPost.status, 201);

  const taskPost = await request('POST', `/client/tasks/${task._id}/message`, {
    token: clientToken, body: { text: 'AI disabled task message' },
  });
  assert.equal(taskPost.status, 200);

  await sleep(80);
  assert.equal(await AiDraft.countDocuments({}), 0);

  const reply = await request('POST', `/admin/plan-inquiries/${planPost.body.inquiry.id}/reply`, {
    token: adminToken, body: { message: 'Manual reply with AI disabled' },
  });
  assert.equal(reply.status, 200);
  const taskReply = await request('POST', `/admin/tasks/${task._id}/message`, {
    token: adminToken, body: { text: 'Manual task reply with AI disabled' },
  });
  assert.equal(taskReply.status, 200);
  await sleep(80);
  assert.equal(await AiDraft.countDocuments({}), 0);
  assert.equal(await Notification.countDocuments({ type: 'AI_DRAFT_READY' }), 0);
});

test('STAGING-AI-HOOKS: enabled hooks enqueue drafts only; manual admin replies supersede without delivery', async () => {
  const client = await createClient();
  const admin = await createAdmin({ identifier: 'staging-main-admin@goviralads.test' });
  const plan = await createPlan();
  const task = await createClientTask(client._id);
  const clientToken = signToken(client);
  const adminToken = signToken(admin);

  process.env.AI_ASSISTANT_ENABLED = 'true';
  process.env.OPENAI_API_KEY = 'sk-staging-mock-key-do-not-use';
  try {
    // Plan Chat client message enqueues a pending draft; nothing is generated or delivered.
    const planPost = await request('POST', '/client/plan-inquiries', {
      token: clientToken, body: { planId: String(plan._id), message: 'Plan question for AI queue' },
    });
    assert.equal(planPost.status, 201);
    const inquiryId = planPost.body.inquiry.id;
    const planMessageId = planPost.body.inquiry.messages[0].id;
    await sleep(120);

    const planDraft = await AiDraft.findOne({ channel: 'PLAN_CHAT' }).lean();
    assert.ok(planDraft, 'Expected PLAN_CHAT draft to be queued by the existing chat hook');
    assert.equal(planDraft.status, 'PENDING_GENERATION');
    assert.equal(String(planDraft.clientId), String(client._id));
    assert.equal(String(planDraft.inquiryId), inquiryId);
    assert.equal(String(planDraft.sourceMessageId), planMessageId);
    assert.equal(planDraft.draftText, '');
    assert.equal(planDraft.deliveredText, '');
    assert.equal(planDraft.delivery.deliveredAt, null);
    assert.ok(planDraft.auditEvents.some(e => e.type === 'QUEUED_FOR_GENERATION'));
    assert.equal(await Notification.countDocuments({ type: 'AI_DRAFT_READY' }), 0);

    // Manual admin reply supersedes the queued draft; manual reply itself succeeds.
    const planReply = await request('POST', `/admin/plan-inquiries/${inquiryId}/reply`, {
      token: adminToken, body: { message: 'Admin manual reply before any AI generation' },
    });
    assert.equal(planReply.status, 200);
    await sleep(150);
    const planDraftAfter = await AiDraft.findById(planDraft._id).lean();
    assert.equal(planDraftAfter.status, 'SUPERSEDED');
    assert.equal(planDraftAfter.supersededReason, 'ADMIN_REPLIED');
    assert.equal(planDraftAfter.deliveredText, '');
    assert.ok(planDraftAfter.auditEvents.some(e => e.type === 'SUPERSEDED_ADMIN_REPLIED' && String(e.actorId) === String(admin._id)));

    // The manual thread contains only the real manual messages, never AI content.
    const inquiryAfter = await PlanInquiry.findById(inquiryId).lean();
    assert.equal(inquiryAfter.messages.length, 2);
    assert.deepEqual(inquiryAfter.messages.map(m => m.sender), ['CLIENT', 'ADMIN']);
    assert.equal(inquiryAfter.messages[1].text, 'Admin manual reply before any AI generation');

    // Task Chat client message enqueues TASK_CHAT draft; manual admin reply supersedes it.
    const taskPost = await request('POST', `/client/tasks/${task._id}/message`, {
      token: clientToken, body: { text: 'Task question for AI queue' },
    });
    assert.equal(taskPost.status, 200);
    await sleep(120);
    const taskDraft = await AiDraft.findOne({ channel: 'TASK_CHAT' }).lean();
    assert.ok(taskDraft, 'Expected TASK_CHAT draft to be queued by the existing chat hook');
    assert.equal(taskDraft.status, 'PENDING_GENERATION');
    assert.equal(String(taskDraft.taskId), String(task._id));
    assert.equal(String(taskDraft.clientId), String(client._id));

    const taskReply = await request('POST', `/admin/tasks/${task._id}/message`, {
      token: adminToken, body: { text: 'Admin manual task reply before any AI generation' },
    });
    assert.equal(taskReply.status, 200);
    await sleep(150);
    const taskDraftAfter = await AiDraft.findById(taskDraft._id).lean();
    assert.equal(taskDraftAfter.status, 'SUPERSEDED');
    assert.equal(taskDraftAfter.supersededReason, 'ADMIN_REPLIED');

    const storedTask = await Task.findById(task._id).lean();
    assert.deepEqual(storedTask.messages.map(m => m.sender), ['CLIENT', 'ADMIN']);
    assert.equal(storedTask.messages[1].text, 'Admin manual task reply before any AI generation');

    // No AI_DRAFT_READY notifications (generation never ran) and no notification carries AI text.
    assert.equal(await Notification.countDocuments({ type: 'AI_DRAFT_READY' }), 0);
    const allNotifications = await Notification.find({}).lean();
    assert.ok(allNotifications.every(n => n.type !== 'AI_DRAFT_READY'));
  } finally {
    delete process.env.AI_ASSISTANT_ENABLED;
    delete process.env.OPENAI_API_KEY;
  }
});

test('STAGING-AI-HOOKS: throwing or rejecting AI hooks never break manual Plan/Task chat', async () => {
  const client = await createClient();
  const admin = await createAdmin();
  const plan = await createPlan();
  const task = await createClientTask(client._id);
  const clientToken = signToken(client);
  const adminToken = signToken(admin);

  const originalNotify = aiDraftService.notifyClientMessage;
  const originalOnAdminReply = aiDraftService.onAdminReply;
  try {
    // Synchronous throw from the client-message AI hook.
    aiDraftService.notifyClientMessage = () => { throw new Error('AI hook exploded'); };
    const planPost = await request('POST', '/client/plan-inquiries', {
      token: clientToken, body: { planId: String(plan._id), message: 'Plan message with broken AI hook' },
    });
    assert.equal(planPost.status, 201);
    assert.equal(planPost.body.inquiry.messages[0].message, 'Plan message with broken AI hook');

    const taskPost = await request('POST', `/client/tasks/${task._id}/message`, {
      token: clientToken, body: { text: 'Task message with broken AI hook' },
    });
    assert.equal(taskPost.status, 200);
    assert.equal(taskPost.body.message.text, 'Task message with broken AI hook');

    // Synchronous throw from the admin-reply stale hook.
    aiDraftService.onAdminReply = () => { throw new Error('Stale hook exploded'); };
    const planReply = await request('POST', `/admin/plan-inquiries/${planPost.body.inquiry.id}/reply`, {
      token: adminToken, body: { message: 'Admin plan reply despite broken stale hook' },
    });
    assert.equal(planReply.status, 200);
    const taskReply = await request('POST', `/admin/tasks/${task._id}/message`, {
      token: adminToken, body: { text: 'Admin task reply despite broken stale hook' },
    });
    assert.equal(taskReply.status, 200);

    // Async rejection from the admin-reply stale hook.
    aiDraftService.onAdminReply = () => Promise.reject(new Error('Stale hook async rejection'));
    const planReply2 = await request('POST', `/admin/plan-inquiries/${planPost.body.inquiry.id}/reply`, {
      token: adminToken, body: { message: 'Second admin reply despite async rejection' },
    });
    assert.equal(planReply2.status, 200);
    await sleep(80);

    // Manual history was saved regardless of hook failures.
    const storedInquiry = await PlanInquiry.findById(planPost.body.inquiry.id).lean();
    assert.deepEqual(storedInquiry.messages.map(m => m.sender), ['CLIENT', 'ADMIN', 'ADMIN']);
    const storedTask = await Task.findById(task._id).lean();
    assert.deepEqual(storedTask.messages.map(m => m.sender), ['CLIENT', 'ADMIN']);
  } finally {
    aiDraftService.notifyClientMessage = originalNotify;
    aiDraftService.onAdminReply = originalOnAdminReply;
  }
});

// =====================================================================
// 4. Zero external egress proof
// =====================================================================

test('STAGING-CHAT-EGRESS: no external network call was made during chat regression', () => {
  const report = { ...egress };
  console.log(`STAGING_CHAT_EGRESS_REPORT ${JSON.stringify(report)}`);
  assert.deepEqual(report.externalFetch, []);
  assert.deepEqual(report.externalHttps, []);
  assert.deepEqual(report.externalHttp, []);
  assert.ok(report.localFetch > 0, 'Expected local HTTP requests to the staging test server');
});
