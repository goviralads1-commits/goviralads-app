'use strict';

// Phase 2 staging verification: Admin AI Approval Inbox & review workflow.
// Runs ONLY against a disposable local MongoDB staging database.
// No real OpenAI calls, no external egress, no production credentials.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const jwt = require('jsonwebtoken');
const express = require('express');
const mongoose = require('mongoose');

// Safe local-only environment: never load dotenv, never use a real key.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase2-staging-test-secret';
process.env.MAIN_ADMIN_IDENTIFIER = process.env.MAIN_ADMIN_IDENTIFIER || 'staging-phase2-main-admin@goviralads.test';
delete process.env.RESEND_API_KEY;
delete process.env.SMTP_PASS;
delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
delete process.env.AI_ASSISTANT_ENABLED;
delete process.env.OPENAI_API_KEY;

const MAIN_ADMIN_IDENTIFIER = process.env.MAIN_ADMIN_IDENTIFIER;
const DEFAULT_URI = 'mongodb://127.0.0.1:27031/gva_ai_phase2_staging_review';
const STAGING_URI = process.env.AI_PHASE2_STAGING_URI || DEFAULT_URI;

(function assertDisposableStagingUri(uri) {
  const parsed = new URL(uri);
  assert.ok(['127.0.0.1', 'localhost'].includes(parsed.hostname), 'Staging URI must target localhost/127.0.0.1 only');
  const dbName = parsed.pathname.replace(/^\//, '');
  assert.ok(dbName.startsWith('gva_ai_phase2_staging_'), 'Staging URI must use a dedicated gva_ai_phase2_staging_ database');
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
const { PlanInquiry } = require('../../src/models/PlanInquiry');
const Notification = require('../../src/models/Notification');
const Role = require('../../src/models/Role');
const { Employee } = require('../../src/models/Employee');
const { ClientEmployeeAssignment } = require('../../src/models/ClientEmployeeAssignment');
const { AiDraft } = require('../../src/models/AiDraft');
const { createAiReviewService, deliveryIdsFor } = require('../../src/services/ai/aiReviewService');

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

// ---- Routers
const clientRouter = require('../../src/routes/client');
const adminRouter = require('../../src/routes/admin');

const newId = () => new mongoose.Types.ObjectId();
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const app = express();
app.use(express.json({ limit: '1mb' }));
app.use('/client', clientRouter);
app.use('/admin', adminRouter);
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

function signToken(user, override = {}) {
  return jwt.sign(
    {
      sub: String(user._id),
      role: user.role,
      identifier: user.identifier,
      ...override,
    },
    process.env.JWT_SECRET,
    { algorithm: 'HS256', expiresIn: '1h' }
  );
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

async function createClient({ name, identifier } = {}) {
  const suffix = newId().toHexString().slice(-8);
  return User.create({
    identifier: identifier || `staging-p2-client-${suffix}@goviralads.test`,
    passwordHash: 'staging-hash-not-a-real-password',
    role: 'CLIENT',
    status: 'ACTIVE',
    profile: { name: name || `P2 Client ${suffix}`, language: 'en' },
  });
}

async function createAdmin({ identifier, customRole = null, status = 'ACTIVE', isDeleted = false } = {}) {
  const suffix = newId().toHexString().slice(-8);
  return User.create({
    identifier: identifier || `staging-p2-admin-${suffix}@goviralads.test`,
    passwordHash: 'staging-hash-not-a-real-password',
    role: 'ADMIN',
    customRole,
    status,
    isDeleted,
    profile: { name: `P2 Admin ${suffix}` },
  });
}

async function createMainAdmin() {
  return createAdmin({ identifier: MAIN_ADMIN_IDENTIFIER });
}

async function createPlan(overrides = {}) {
  return Task.create({
    title: 'P2 Staging Plan',
    description: 'Public plan description',
    creditCost: 100,
    status: 'LISTED',
    priority: 'Medium',
    isListedInPlans: true,
    isActivePlan: true,
    clientId: null,
    visibility: 'PUBLIC',
    internalNotes: 'PLAN_INTERNAL_SECRET',
    ...overrides,
  });
}

async function createClientTask(clientId, overrides = {}) {
  return Task.create({
    clientId,
    title: 'P2 Staging Task',
    description: 'Task description',
    creditCost: 100,
    status: 'ACTIVE',
    priority: 'Medium',
    internalNotes: 'TASK_INTERNAL_SECRET',
    ...overrides,
  });
}

async function createInquiry(client, plan, messages = []) {
  return PlanInquiry.create({
    clientId: client._id,
    planId: plan._id,
    messages: messages.map(m => ({
      sender: m.sender || 'CLIENT',
      senderId: m.senderId || client._id,
      text: m.text,
      createdAt: m.createdAt || new Date(),
    })),
    lastMessageAt: new Date(),
  });
}

async function createDraft(overrides = {}) {
  const suffix = newId().toHexString().slice(-8);
  const sourceMessageId = overrides.sourceMessageId || newId();
  return AiDraft.create({
    channel: 'PLAN_CHAT',
    conversationKey: `TEST:${suffix}`,
    clientId: overrides.clientId,
    inquiryId: overrides.inquiryId !== undefined ? overrides.inquiryId : null,
    taskId: overrides.taskId !== undefined ? overrides.taskId : null,
    planId: overrides.planId !== undefined ? overrides.planId : null,
    sourceMessageId,
    latestClientMessageId: overrides.latestClientMessageId || sourceMessageId,
    sourceMessageText: 'Client question',
    latestClientMessageText: 'Client question',
    triggerMessageIds: overrides.triggerMessageIds || [sourceMessageId],
    status: 'PENDING_REVIEW',
    draftText: 'Suggested reply',
    language: 'en',
    confidence: 0.9,
    needsHuman: false,
    flags: [],
    ...overrides,
  });
}

async function setCreatedAt(draftId, isoDate) {
  await AiDraft.collection.updateOne({ _id: draftId }, { $set: { createdAt: new Date(isoDate) } });
}

async function setStatusDirect(draftId, status, extra = {}) {
  await AiDraft.collection.updateOne({ _id: draftId }, { $set: { status, ...extra } });
}

const clientDeliveryPushCalls = () => pushCalls.filter(call =>
  ['sendPlanMessageToClient', 'sendMessageNotification'].includes(call.name)
);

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
    User.init(), Task.init(), PlanInquiry.init(), Notification.init(), Role.init(),
    AiDraft.init(), Employee.init(), ClientEmployeeAssignment.init(),
  ]);
});

test.beforeEach(async () => {
  delete process.env.AI_ASSISTANT_ENABLED;
  delete process.env.OPENAI_API_KEY;
  await Promise.all([
    AiDraft.deleteMany({}), User.deleteMany({}), Task.deleteMany({}),
    PlanInquiry.deleteMany({}), Notification.deleteMany({}), Role.deleteMany({}),
    Employee.deleteMany({}), ClientEmployeeAssignment.deleteMany({}),
  ]);
  pushCalls.length = 0;
  emailCalls.length = 0;
});

test.after(async () => {
  delete process.env.AI_ASSISTANT_ENABLED;
  delete process.env.OPENAI_API_KEY;
  for (const name of Object.keys(originalPush)) {
    pushNotificationService[name] = originalPush[name];
  }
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
// 1. Strict Main Admin-only authorization
// =====================================================================

test('PHASE2-AUTH: only the actual Main Admin account can access AI draft review APIs', async () => {
  const mainAdmin = await createMainAdmin();
  const client = await createClient({ name: 'AI Inbox Client' });
  const plan = await createPlan({ title: 'AI Inbox Plan' });
  const inquiry = await createInquiry(client, plan, [{ text: 'Client asks about pricing' }]);

  const defaultRole = await Role.create({
    name: 'P2 Default Role',
    displayName: 'P2 Default Role',
    permissions: { canReviewAiDrafts: false },
  });
  const reviewRole = await Role.create({
    name: 'P2 AI Review Role',
    displayName: 'P2 AI Review Role',
    permissions: { canReviewAiDrafts: true, canEditPlans: true },
  });
  const subAdminDefault = await createAdmin({ customRole: defaultRole._id });
  const subAdminExplicit = await createAdmin({ customRole: reviewRole._id });

  // Assigned sub-admin: custom role + Employee record + active client assignment.
  const assignedAdmin = await createAdmin({ customRole: reviewRole._id });
  const employee = await Employee.create({
    name: 'Assigned Sub Admin',
    identifier: `assigned-${newId().toHexString().slice(-8)}@goviralads.test`,
    userId: assignedAdmin._id,
  });
  await ClientEmployeeAssignment.create({
    clientId: client._id,
    employeeId: employee._id,
    role: 'ACCOUNT_MANAGER',
    assignedBy: mainAdmin._id,
  });

  const mainToken = signToken(mainAdmin);
  const draft = await createDraft({
    clientId: client._id,
    inquiryId: inquiry._id,
    planId: plan._id,
    draftText: 'Suggested pricing reply',
  });

  // ---- Positive: actual Main Admin can use every read API.
  assert.equal((await request('GET', '/admin/ai-drafts', { token: mainToken })).status, 200);
  assert.equal((await request('GET', '/admin/ai-drafts/counts', { token: mainToken })).status, 200);
  assert.equal((await request('GET', `/admin/ai-drafts/${draft._id}`, { token: mainToken })).status, 200);
  assert.equal((await request('GET', `/admin/ai-drafts/${draft._id}/audit`, { token: mainToken })).status, 200);

  // ---- Positive: Main Admin permission response exposes strict inbox flag without weakening flags.
  const mainPerms = await request('GET', '/admin/me/permissions', { token: mainToken });
  assert.equal(mainPerms.status, 200);
  assert.equal(mainPerms.body.isMainAdmin, true);
  assert.equal(mainPerms.body.canAccessAiInbox, true);
  assert.ok(mainPerms.body.permissions && Object.values(mainPerms.body.permissions).every(v => v === true));

  // ---- Negative: sub-admin with explicit canReviewAiDrafts:true gets no inbox flag
  // and keeps their existing custom-role permission payload unchanged.
  const explicitPerms = await request('GET', '/admin/me/permissions', { token: signToken(subAdminExplicit) });
  assert.equal(explicitPerms.status, 200);
  assert.equal(explicitPerms.body.isMainAdmin, false);
  assert.equal(explicitPerms.body.canAccessAiInbox, false);
  assert.equal(explicitPerms.body.permissions.canReviewAiDrafts, true);
  assert.equal(explicitPerms.body.permissions.canEditPlans, true);

  const deniedTokens = {
    subAdminDefault: signToken(subAdminDefault),
    subAdminExplicit: signToken(subAdminExplicit),
    assignedAdmin: signToken(assignedAdmin),
    client: signToken(client),
  };

  // Every review/list/detail/audit endpoint is 403 for all non-qualifying accounts.
  for (const [label, token] of Object.entries(deniedTokens)) {
    const listRes = await request('GET', '/admin/ai-drafts', { token });
    assert.equal(listRes.status, 403, `${label} list must be denied`);
    assert.equal((await request('GET', '/admin/ai-drafts/counts', { token })).status, 403, `${label} counts must be denied`);
    assert.equal((await request('GET', `/admin/ai-drafts/${draft._id}`, { token })).status, 403, `${label} detail must be denied`);
    assert.equal((await request('GET', `/admin/ai-drafts/${draft._id}/audit`, { token })).status, 403, `${label} audit must be denied`);
    assert.equal((await request('POST', `/admin/ai-drafts/${draft._id}/approve`, { token, body: {} })).status, 403, `${label} approve must be denied`);
    assert.equal((await request('POST', `/admin/ai-drafts/${draft._id}/edit-approve`, { token, body: { editedText: 'Sneaky edit' } })).status, 403, `${label} edit-approve must be denied`);
    assert.equal((await request('POST', `/admin/ai-drafts/${draft._id}/reject`, { token, body: { reason: 'Sneaky reject' } })).status, 403, `${label} reject must be denied`);
    assert.equal((await request('POST', `/admin/ai-drafts/${draft._id}/retry-delivery`, { token, body: {} })).status, 403, `${label} retry must be denied`);
  }

  // The Main Admin identifier account is denied when disabled, deleted or given a custom role.
  await User.updateOne({ _id: mainAdmin._id }, { $set: { status: 'SUSPENDED' } });
  assert.equal((await request('GET', '/admin/ai-drafts', { token: mainToken })).status, 403, 'disabled Main Admin must be denied');
  await User.updateOne({ _id: mainAdmin._id }, { $set: { status: 'ACTIVE', isDeleted: true } });
  assert.equal((await request('GET', '/admin/ai-drafts', { token: mainToken })).status, 403, 'deleted Main Admin must be denied');
  await User.updateOne({ _id: mainAdmin._id }, { $set: { isDeleted: false, customRole: reviewRole._id } });
  assert.equal((await request('GET', '/admin/ai-drafts', { token: mainToken })).status, 403, 'Main Admin identifier with custom role must be denied');
  await User.updateOne({ _id: mainAdmin._id }, { $set: { customRole: null } });
  assert.equal((await request('GET', '/admin/ai-drafts', { token: mainToken })).status, 200);

  // Spoofed token identifier (sub-admin id claiming Main Admin identifier) is denied.
  const spoofedToken = signToken(subAdminExplicit, { identifier: MAIN_ADMIN_IDENTIFIER });
  assert.equal((await request('GET', '/admin/ai-drafts', { token: spoofedToken })).status, 403);

  // Token identifier mismatch on the genuine Main Admin id is denied.
  const mismatchedMainToken = signToken(mainAdmin, { identifier: 'someone-else@goviralads.test' });
  assert.equal((await request('GET', '/admin/ai-drafts', { token: mismatchedMainToken })).status, 403);

  // Unauthenticated requests are 401; client router exposes no AI draft route.
  assert.equal((await request('GET', '/admin/ai-drafts')).status, 401);
  assert.equal((await request('POST', `/admin/ai-drafts/${draft._id}/approve`, { body: {} })).status, 401);
  assert.equal((await request('GET', '/admin/ai-drafts', { token: signToken(client) })).status, 403);
  assert.equal((await request('GET', '/client/ai-drafts', { token: signToken(client) })).status, 404);
  const clientAiRoutes = collectRoutePaths(clientRouter)
    .filter(r => /(ai[-_/]?(draft|review|inbox))/i.test(String(r.path)));
  assert.deepEqual(clientAiRoutes, []);

  // Denied actions caused zero state changes: draft still pending, no message/notification sent.
  const afterDenied = await AiDraft.findById(draft._id).lean();
  assert.equal(afterDenied.status, 'PENDING_REVIEW');
  assert.equal(afterDenied.edits.length, 0);
  const afterInquiry = await PlanInquiry.findById(inquiry._id).lean();
  assert.equal(afterInquiry.messages.length, 1);
  assert.equal(await Notification.countDocuments({}), 0);
  assert.equal(clientDeliveryPushCalls().length, 0);

  // ---- Positive: Main Admin can complete review actions.
  const approveRes = await request('POST', `/admin/ai-drafts/${draft._id}/approve`, { token: mainToken, body: { note: 'Looks good' } });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.body.success, true);
  assert.equal(approveRes.body.delivered, true);
  const stored = await AiDraft.findById(draft._id).lean();
  assert.equal(stored.status, 'DELIVERED');
  assert.equal(String(stored.review.reviewerId), String(mainAdmin._id));
});

// =====================================================================
// 2. Listing, filters, search, pagination and limits
// =====================================================================

test('PHASE2-LIST: pending draft listing, filters, search, pagination and limits', async () => {
  const mainAdmin = await createMainAdmin();
  const token = signToken(mainAdmin);
  const clientA = await createClient({ name: 'Alpha Searchable Client' });
  const clientB = await createClient({ name: 'Beta Client' });
  const planA = await createPlan({ title: 'Alpha Plan' });
  const planB = await createPlan({ title: 'Beta Plan' });
  const inquiryA = await createInquiry(clientA, planA, [{ text: 'Alpha client question' }]);
  const taskB = await createClientTask(clientB._id, { title: 'Beta Task' });

  const d1 = await createDraft({
    clientId: clientA._id, inquiryId: inquiryA._id, planId: planA._id,
    draftText: 'Shipping timeline answer', latestClientMessageText: 'When will my order ship?',
    language: 'en', createdAt: new Date('2026-01-10T10:00:00.000Z'),
    aiMeta: { requestId: 'INTERNAL_AI_REQUEST_SECRET' },
    contextSnapshot: {
      channel: 'PLAN_CHAT',
      client: { name: 'Alpha Searchable Client' },
      internalSecret: 'DO_NOT_LEAK_SNAPSHOT',
    },
  });
  const d2 = await createDraft({
    clientId: clientB._id, taskId: taskB._id, channel: 'TASK_CHAT',
    conversationKey: `TASK_CHAT:${taskB._id}`,
    draftText: 'Task chat answer', latestClientMessageText: 'How is my video going?',
    language: 'hi', createdAt: new Date('2026-01-12T10:00:00.000Z'),
    aiMeta: { requestId: 'INTERNAL_AI_REQUEST_SECRET_2' },
  });
  const d3 = await createDraft({
    clientId: clientA._id, inquiryId: inquiryA._id, planId: planA._id,
    draftText: 'Rejected answer', status: 'REJECTED',
    createdAt: new Date('2026-01-14T10:00:00.000Z'),
  });
  const d4 = await createDraft({
    clientId: clientA._id, inquiryId: inquiryA._id, planId: planA._id,
    draftText: 'Delivery failed answer', status: 'DELIVERY_FAILED',
    createdAt: new Date('2026-01-15T10:00:00.000Z'),
  });
  await setCreatedAt(d1._id, '2026-01-10T10:00:00.000Z');
  await setCreatedAt(d2._id, '2026-01-12T10:00:00.000Z');
  await setCreatedAt(d3._id, '2026-01-14T10:00:00.000Z');
  await setCreatedAt(d4._id, '2026-01-15T10:00:00.000Z');

  // Default: PENDING_REVIEW only, newest first.
  const defaultList = await request('GET', '/admin/ai-drafts', { token });
  assert.equal(defaultList.status, 200);
  assert.deepEqual(defaultList.body.drafts.map(d => d.id), [String(d2._id), String(d1._id)]);
  assert.equal(defaultList.body.meta.status === undefined, true);
  assert.equal(defaultList.body.meta.total, 2);
  assert.equal(defaultList.body.meta.pendingReview, 2);
  assert.equal(defaultList.body.meta.page, 1);
  assert.equal(defaultList.body.meta.limit, 20);
  assert.equal(defaultList.body.meta.filters.status, 'PENDING_REVIEW');
  assert.equal(defaultList.body.meta.filters.channel, 'ALL');

  // List rows are safe serialized views: no raw snapshot / aiMeta / audit internals leak.
  const serialized = JSON.stringify(defaultList.body);
  assert.ok(!serialized.includes('DO_NOT_LEAK_SNAPSHOT'), 'raw context snapshot must never be exposed');
  assert.ok(!serialized.includes('INTERNAL_AI_REQUEST_SECRET'), 'internal aiMeta must never be exposed');
  const row = defaultList.body.drafts.find(d => d.id === String(d1._id));
  assert.equal(row.contextSnapshot, undefined);
  assert.equal(row.aiMeta, undefined);
  assert.equal(row.auditEvents, undefined);
  assert.equal(row.channelLabel, 'Plan Chat');
  assert.equal(row.client.name, 'Alpha Searchable Client');
  assert.equal(row.conversationRef.title, 'Alpha Plan');
  assert.equal(row.language, 'en');

  // Channel filters.
  const planOnly = await request('GET', '/admin/ai-drafts?channel=PLAN_CHAT', { token });
  assert.equal(planOnly.status, 200);
  assert.deepEqual(planOnly.body.drafts.map(d => d.id), [String(d1._id)]);
  const taskOnly = await request('GET', '/admin/ai-drafts?channel=TASK_CHAT', { token });
  assert.equal(taskOnly.status, 200);
  assert.deepEqual(taskOnly.body.drafts.map(d => d.id), [String(d2._id)]);
  assert.equal(taskOnly.body.drafts[0].conversationRef.title, 'Beta Task');

  // Status filters (specific, ALL, and pending).
  const rejectedOnly = await request('GET', '/admin/ai-drafts?status=REJECTED', { token });
  assert.equal(rejectedOnly.status, 200);
  assert.deepEqual(rejectedOnly.body.drafts.map(d => d.id), [String(d3._id)]);
  const failedOnly = await request('GET', '/admin/ai-drafts?status=DELIVERY_FAILED', { token });
  assert.equal(failedOnly.status, 200);
  assert.deepEqual(failedOnly.body.drafts.map(d => d.id), [String(d4._id)]);
  const allStatuses = await request('GET', '/admin/ai-drafts?status=ALL', { token });
  assert.equal(allStatuses.status, 200);
  assert.equal(allStatuses.body.drafts.length, 4);
  assert.deepEqual(allStatuses.body.drafts.map(d => d.id), [
    String(d4._id), String(d3._id), String(d2._id), String(d1._id),
  ]);

  // Date filters.
  const dateRange = await request('GET', '/admin/ai-drafts?status=ALL&from=2026-01-11&to=2026-01-14', { token });
  assert.equal(dateRange.status, 200);
  assert.deepEqual(dateRange.body.drafts.map(d => d.id), [String(d3._id), String(d2._id)]);
  const sameDay = await request('GET', '/admin/ai-drafts?status=ALL&from=2026-01-10&to=2026-01-10', { token });
  assert.equal(sameDay.status, 200);
  assert.deepEqual(sameDay.body.drafts.map(d => d.id), [String(d1._id)]);

  // Search: message text, draft text, and client name.
  const searchMessage = await request('GET', `/admin/ai-drafts?search=${encodeURIComponent('order ship')}`, { token });
  assert.equal(searchMessage.status, 200);
  assert.deepEqual(searchMessage.body.drafts.map(d => d.id), [String(d1._id)]);
  const searchDraft = await request('GET', `/admin/ai-drafts?search=${encodeURIComponent('Task chat answer')}`, { token });
  assert.equal(searchDraft.status, 200);
  assert.deepEqual(searchDraft.body.drafts.map(d => d.id), [String(d2._id)]);
  const searchClient = await request('GET', `/admin/ai-drafts?search=${encodeURIComponent('Beta Client')}`, { token });
  assert.equal(searchClient.status, 200);
  assert.deepEqual(searchClient.body.drafts.map(d => d.id), [String(d2._id)]);
  // Regex metacharacters in search are escaped (no regex error / injection).
  const searchRegexChars = await request('GET', `/admin/ai-drafts?search=${encodeURIComponent('a+b(c)[d]')}`, { token });
  assert.equal(searchRegexChars.status, 200);
  assert.equal(searchRegexChars.body.drafts.length, 0);

  // Pagination + limit clamping.
  const page1 = await request('GET', '/admin/ai-drafts?status=ALL&limit=2&page=1', { token });
  assert.equal(page1.status, 200);
  assert.deepEqual(page1.body.drafts.map(d => d.id), [String(d4._id), String(d3._id)]);
  assert.equal(page1.body.meta.total, 4);
  assert.equal(page1.body.meta.totalPages, 2);
  const page2 = await request('GET', '/admin/ai-drafts?status=ALL&limit=2&page=2', { token });
  assert.equal(page2.status, 200);
  assert.deepEqual(page2.body.drafts.map(d => d.id), [String(d2._id), String(d1._id)]);
  const clamped = await request('GET', '/admin/ai-drafts?status=ALL&limit=500', { token });
  assert.equal(clamped.status, 200);
  assert.equal(clamped.body.meta.limit, 100);

  // Validation errors.
  assert.equal((await request('GET', '/admin/ai-drafts?status=BOGUS', { token })).status, 400);
  assert.equal((await request('GET', '/admin/ai-drafts?channel=EMAIL', { token })).status, 400);
  assert.equal((await request('GET', '/admin/ai-drafts?page=0', { token })).status, 400);
  assert.equal((await request('GET', '/admin/ai-drafts?page=abc', { token })).status, 400);
  assert.equal((await request('GET', '/admin/ai-drafts?limit=0', { token })).status, 400);
  assert.equal((await request('GET', '/admin/ai-drafts?from=not-a-date', { token })).status, 400);
  const reversed = await request('GET', '/admin/ai-drafts?status=ALL&from=2026-02-01&to=2026-01-01', { token });
  assert.equal(reversed.status, 400);
  assert.equal(reversed.body.code, 'INVALID_DATE_RANGE');

  // Counts endpoint reflects pending + delivery-failed queue.
  const counts = await request('GET', '/admin/ai-drafts/counts', { token });
  assert.equal(counts.status, 200);
  assert.equal(counts.body.counts.pendingReview, 2);
  assert.equal(counts.body.counts.deliveryFailed, 1);
});

// =====================================================================
// 3. Detail, conversation context and cross-client isolation
// =====================================================================

test('PHASE2-DETAIL: draft detail returns scoped conversation context and blocks cross-client leakage', async () => {
  const mainAdmin = await createMainAdmin();
  const token = signToken(mainAdmin);
  const clientA = await createClient({ name: 'Client A' });
  const clientB = await createClient({ name: 'Client B' });
  const planA = await createPlan({ title: 'Plan A' });
  const planB = await createPlan({ title: 'Plan B' });
  const inquiryA = await createInquiry(clientA, planA, [
    { text: 'A private question about Plan A' },
    { sender: 'ADMIN', senderId: mainAdmin._id, text: 'A prior admin reply' },
    { text: 'A latest message' },
  ]);
  const inquiryB = await createInquiry(clientB, planB, [
    { text: 'B SECRET MESSAGE NOT FOR CLIENT A' },
  ]);
  const taskB = await createClientTask(clientB._id, {
    title: 'Client B Secret Task',
    messages: [
      { sender: 'CLIENT', senderId: clientB._id, text: 'B task secret message', createdAt: new Date() },
    ],
  });

  // Draft for client A with a context snapshot containing extra non-allowlisted secrets.
  const draftA = await createDraft({
    clientId: clientA._id,
    inquiryId: inquiryA._id,
    planId: planA._id,
    draftText: 'Reply for A',
    draftText_original: undefined,
    sourceMessageText: 'A private question about Plan A',
    latestClientMessageText: 'A latest message',
    contextSnapshot: {
      channel: 'PLAN_CHAT',
      client: { name: 'Client A', internalClientSecret: 'CLIENT_SECRET_VALUE' },
      conversation: {
        plan: { title: 'Plan A', internalNotes: 'PLAN_INTERNAL_SECRET' },
        internalSecret: 'SNAPSHOT_INTERNAL_SECRET',
      },
      recentMessages: [{ sender: 'CLIENT', text: 'A private question about Plan A', createdAt: new Date() }],
      latestClientMessage: { text: 'A latest message', createdAt: new Date() },
      apiKey: 'sk-should-never-leak',
    },
    aiMeta: { requestId: 'OPENAI_INTERNAL_REQUEST_ID', model: 'gpt-internal' },
    contextExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  });

  const detailRes = await request('GET', `/admin/ai-drafts/${draftA._id}`, { token });
  assert.equal(detailRes.status, 200);
  const detail = detailRes.body.draft;
  assert.equal(detail.id, String(draftA._id));
  assert.equal(detail.conversationAccessible, true);
  assert.equal(detail.conversationRef.title, 'Plan A');
  assert.deepEqual(
    detail.conversationHistory.map(m => m.text),
    ['A private question about Plan A', 'A prior admin reply', 'A latest message']
  );
  assert.equal(detail.context.channel, 'PLAN_CHAT');
  assert.equal(detail.context.client.name, 'Client A');
  assert.equal(detail.context.conversation.plan.title, 'Plan A');
  assert.equal(detail.context.conversation.plan.internalNotes, undefined);
  assert.equal(detail.context.apiKey, undefined);
  assert.equal(detail.contextSnapshot, undefined);
  assert.equal(detail.aiMeta, undefined);
  const detailJson = JSON.stringify(detailRes.body);
  assert.ok(!detailJson.includes('B SECRET MESSAGE NOT FOR CLIENT A'), 'other client conversation must not leak');
  assert.ok(!detailJson.includes('Client B Secret Task'), 'other client task title must not leak');
  assert.ok(!detailJson.includes('OPENAI_INTERNAL_REQUEST_ID'), 'internal AI meta must not leak');
  assert.ok(!detailJson.includes('sk-should-never-leak'), 'internal AI config/keys must not leak');
  assert.ok(!detailJson.includes('CLIENT_SECRET_VALUE'));
  assert.ok(!detailJson.includes('SNAPSHOT_INTERNAL_SECRET'));
  // Validation errors.
  assert.equal((await request('GET', '/admin/ai-drafts/not-an-objectid', { token })).status, 400);
  assert.equal((await request('GET', `/admin/ai-drafts/${newId()}`, { token })).status, 404);
  assert.equal((await request('GET', `/admin/ai-drafts/${draftA._id}/audit`, { token })).status, 200);
  assert.equal((await request('GET', `/admin/ai-drafts/${newId()}/audit`, { token })).status, 404);
  assert.equal((await request('GET', '/admin/ai-drafts/bad-id/audit', { token })).status, 400);

  // Cross-client tampered Task draft (client A owns draft, task belongs to client B).
  const tamperedTaskDraft = await createDraft({
    clientId: clientA._id,
    channel: 'TASK_CHAT',
    taskId: taskB._id,
    conversationKey: `TASK_CHAT:${taskB._id}`,
    planId: null,
    draftText: 'Cross client reply attempt',
  });
  const tamperedRes = await request('GET', `/admin/ai-drafts/${tamperedTaskDraft._id}`, { token });
  assert.equal(tamperedRes.status, 200);
  assert.equal(tamperedRes.body.draft.conversationAccessible, false);
  assert.deepEqual(tamperedRes.body.draft.conversationHistory, []);
  assert.equal(tamperedRes.body.draft.context, null);
  assert.equal(tamperedRes.body.draft.conversationRef.title, null);
  assert.equal(tamperedRes.body.draft.conversationRef.taskTitle, null);
  const tamperedJson = JSON.stringify(tamperedRes.body);
  assert.ok(!tamperedJson.includes('Client B Secret Task'));
  assert.ok(!tamperedJson.includes('B task secret message'));

  // Expired context snapshot: context is cleared, live scoped history remains visible.
  const expiredDraft = await createDraft({
    clientId: clientA._id,
    inquiryId: inquiryA._id,
    planId: planA._id,
    draftText: 'Expired snapshot reply',
    contextSnapshot: {
      channel: 'PLAN_CHAT',
      recentMessages: [{ sender: 'CLIENT', text: 'A latest message', createdAt: new Date() }],
    },
    contextExpiresAt: new Date(Date.now() - 60 * 1000),
  });
  const expiredRes = await request('GET', `/admin/ai-drafts/${expiredDraft._id}`, { token });
  assert.equal(expiredRes.status, 200);
  assert.equal(expiredRes.body.draft.context, null);
  assert.equal(expiredRes.body.draft.conversationAccessible, true);
  assert.equal(expiredRes.body.draft.conversationHistory.length, 3);
});

// =====================================================================
// 4. Approve — Plan Chat exactly-once delivery
// =====================================================================

test('PHASE2-PLAN-APPROVE: approve delivers exactly one Plan Chat message and notification', async () => {
  const mainAdmin = await createMainAdmin();
  const token = signToken(mainAdmin);
  const client = await createClient({ name: 'Plan Approve Client' });
  const plan = await createPlan({ title: 'Approve Plan' });
  const inquiry = await createInquiry(client, plan, [
    { text: 'Client asks about delivery time' },
    { sender: 'ADMIN', senderId: mainAdmin._id, text: 'Existing manual admin reply' },
  ]);
  const originalDraftText = 'AI suggested delivery timeline reply';
  const draft = await createDraft({
    clientId: client._id,
    inquiryId: inquiry._id,
    planId: plan._id,
    draftText: originalDraftText,
    latestClientMessageText: 'Client asks about delivery time',
  });

  // No AI reply exists before explicit approval.
  const before = await PlanInquiry.findById(inquiry._id).lean();
  assert.equal(before.messages.length, 2);
  assert.equal(await Notification.countDocuments({}), 0);

  const approveRes = await request('POST', `/admin/ai-drafts/${draft._id}/approve`, {
    token,
    body: { note: 'Verified with client history' },
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.body.success, true);
  assert.equal(approveRes.body.delivered, true);
  assert.equal(approveRes.body.alreadyDelivered, false);
  assert.equal(approveRes.body.deliveryError, null);

  const returned = approveRes.body.draft;
  assert.equal(returned.status, 'DELIVERED');
  assert.equal(returned.draftText, originalDraftText, 'original AI text must be preserved');
  assert.equal(returned.deliveredText, originalDraftText);
  assert.equal(returned.review.decision, 'APPROVED');
  assert.equal(returned.review.note, 'Verified with client history');
  assert.equal(String(returned.review.reviewerId), String(mainAdmin._id));
  assert.ok(returned.review.reviewedAt);
  assert.equal(returned.review.reviewer.name, mainAdmin.profile.name);
  assert.equal(returned.delivery.deliveredBy, String(mainAdmin._id));
  assert.ok(returned.delivery.deliveredAt);
  assert.equal(returned.edits.length, 0);

  // Exactly one ADMIN message was appended with the deterministic message id.
  const after = await PlanInquiry.findById(inquiry._id).lean();
  assert.equal(after.messages.length, 3);
  const appended = after.messages[2];
  const expectedIds = deliveryIdsFor(draft._id);
  assert.equal(String(appended._id), String(expectedIds.messageId));
  assert.equal(appended.sender, 'ADMIN');
  assert.equal(String(appended.senderId), String(mainAdmin._id));
  assert.equal(appended.text, originalDraftText);
  assert.equal(String(returned.delivery.channelMessageId), String(expectedIds.messageId));
  assert.ok(after.lastMessageAt);

  // Existing sender types / prior history untouched.
  assert.equal(after.messages[0].sender, 'CLIENT');
  assert.equal(after.messages[0].text, 'Client asks about delivery time');
  assert.equal(after.messages[1].text, 'Existing manual admin reply');

  // Exactly one client notification through the existing notification service.
  const notifications = await Notification.find({ recipientId: client._id }).lean();
  assert.equal(notifications.length, 1);
  assert.equal(String(notifications[0]._id), String(expectedIds.notificationId));
  assert.equal(notifications[0].type, 'PLAN_MESSAGE');
  assert.equal(notifications[0].relatedEntity.entityType, 'PLAN_INQUIRY');
  assert.equal(String(notifications[0].relatedEntity.entityId), String(plan._id));
  assert.equal(String(returned.delivery.notificationId), String(expectedIds.notificationId));

  // Existing push infrastructure invoked once for the client.
  assert.equal(clientDeliveryPushCalls().length, 1);
  assert.equal(clientDeliveryPushCalls()[0].name, 'sendPlanMessageToClient');
  assert.equal(emailCalls.length, 0);

  // Audit trail records reviewer/action/timestamp.
  const auditRes = await request('GET', `/admin/ai-drafts/${draft._id}/audit`, { token });
  assert.equal(auditRes.status, 200);
  assert.equal(auditRes.body.audit.status, 'DELIVERED');
  assert.equal(auditRes.body.audit.review.decision, 'APPROVED');
  assert.equal(auditRes.body.audit.review.note, 'Verified with client history');
  const eventTypes = auditRes.body.audit.events.map(e => e.type);
  assert.deepEqual(eventTypes, ['APPROVED', 'DELIVERED']);
  for (const event of auditRes.body.audit.events) {
    assert.equal(String(event.actorId), String(mainAdmin._id));
    assert.equal(event.actor.name, mainAdmin.profile.name);
    assert.ok(event.at);
  }
  assert.equal(auditRes.body.audit.events[0].meta.note, 'Verified with client history');
  assert.equal(auditRes.body.audit.events[1].meta.channelMessageId, String(expectedIds.messageId));

  // Duplicate approval attempt is rejected and sends nothing.
  const duplicate = await request('POST', `/admin/ai-drafts/${draft._id}/approve`, { token, body: {} });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.code, 'DRAFT_NOT_PENDING_REVIEW');
  assert.equal(duplicate.body.currentStatus, 'DELIVERED');
  const afterDuplicate = await PlanInquiry.findById(inquiry._id).lean();
  assert.equal(afterDuplicate.messages.length, 3);
  assert.equal(await Notification.countDocuments({ recipientId: client._id }), 1);
  assert.equal(clientDeliveryPushCalls().length, 1);

  // Retry after successful delivery is idempotent: no duplicate message/notification/audit.
  const retryAfterDelivered = await request('POST', `/admin/ai-drafts/${draft._id}/retry-delivery`, { token, body: {} });
  assert.equal(retryAfterDelivered.status, 200);
  assert.equal(retryAfterDelivered.body.delivered, true);
  assert.equal(retryAfterDelivered.body.alreadyDelivered, true);
  assert.equal((await PlanInquiry.findById(inquiry._id).lean()).messages.length, 3);
  assert.equal(await Notification.countDocuments({ recipientId: client._id }), 1);
  assert.equal((await AiDraft.findById(draft._id).lean()).auditEvents.length, 2);

  // No unrelated CRM/task/payment writes happened.
  const planAfter = await Task.findById(plan._id).lean();
  assert.equal(planAfter.title, 'Approve Plan');
  assert.equal(planAfter.creditCost, 100);
  assert.equal(planAfter.status, 'LISTED');
  assert.equal(await Task.countDocuments({ clientId: client._id, isListedInPlans: { $ne: true } }), 0);

  // No external egress, no OpenAI key use.
  assert.equal(egress.externalFetch.length, 0);
  assert.equal(egress.externalHttps.length, 0);
  assert.equal(egress.externalHttp.length, 0);
  assert.equal(process.env.AI_ASSISTANT_ENABLED, undefined);
});

// =====================================================================
// 5. Edit & Approve — Task Chat with validation
// =====================================================================

test('PHASE2-TASK-EDIT-APPROVE: edit & approve preserves original and delivers edited text exactly once', async () => {
  const mainAdmin = await createMainAdmin();
  const token = signToken(mainAdmin);
  const client = await createClient({ name: 'Task Edit Client' });
  const task = await createClientTask(client._id, {
    title: 'Edit Approve Task',
    messages: [
      { sender: 'CLIENT', senderId: client._id, text: 'Any update on my video?', createdAt: new Date() },
    ],
  });
  const originalDraftText = 'AI draft saying video is almost done';
  const editedText = 'Edited by Main Admin: your video will be ready tomorrow.';
  const draft = await createDraft({
    clientId: client._id,
    channel: 'TASK_CHAT',
    taskId: task._id,
    conversationKey: `TASK_CHAT:${task._id}`,
    planId: null,
    draftText: originalDraftText,
    latestClientMessageText: 'Any update on my video?',
  });

  const res = await request('POST', `/admin/ai-drafts/${draft._id}/edit-approve`, {
    token,
    body: { editedText, note: 'Reworded for clarity' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.delivered, true);
  const returned = res.body.draft;
  assert.equal(returned.status, 'DELIVERED');
  assert.equal(returned.draftText, originalDraftText, 'original AI-generated text must remain intact');
  assert.equal(returned.deliveredText, editedText);
  assert.equal(returned.review.decision, 'EDITED');
  assert.equal(returned.review.note, 'Reworded for clarity');
  assert.equal(String(returned.review.reviewerId), String(mainAdmin._id));
  assert.equal(returned.edits.length, 1);
  assert.equal(returned.edits[0].text, editedText);
  assert.equal(String(returned.edits[0].editedBy), String(mainAdmin._id));
  assert.ok(returned.edits[0].editedAt);

  const afterTask = await Task.findById(task._id).lean();
  assert.equal(afterTask.messages.length, 2);
  const appended = afterTask.messages[1];
  const expectedIds = deliveryIdsFor(draft._id);
  assert.equal(String(appended._id), String(expectedIds.messageId));
  assert.equal(appended.sender, 'ADMIN');
  assert.equal(String(appended.senderId), String(mainAdmin._id));
  assert.equal(appended.text, editedText);
  assert.equal(String(returned.delivery.channelMessageId), String(expectedIds.messageId));
  // Task data itself is not modified beyond the chat message.
  assert.equal(afterTask.title, 'Edit Approve Task');
  assert.equal(afterTask.status, 'ACTIVE');
  assert.equal(afterTask.creditCost, 100);

  const notifications = await Notification.find({ recipientId: client._id }).lean();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].type, 'TASK_MESSAGE');
  assert.equal(notifications[0].relatedEntity.entityType, 'TASK');
  assert.equal(String(notifications[0].relatedEntity.entityId), String(task._id));
  assert.equal(notifications[0].title, 'New message on: Edit Approve Task');
  assert.equal(notifications[0].message, editedText);
  assert.equal(clientDeliveryPushCalls().length, 1);
  assert.equal(clientDeliveryPushCalls()[0].name, 'sendMessageNotification');

  const auditRes = await request('GET', `/admin/ai-drafts/${draft._id}/audit`, { token });
  assert.equal(auditRes.status, 200);
  assert.deepEqual(auditRes.body.audit.events.map(e => e.type), ['EDITED_APPROVED', 'DELIVERED']);
  assert.equal(auditRes.body.audit.events[0].meta.decision, 'EDITED');
  assert.equal(auditRes.body.audit.events[0].meta.note, 'Reworded for clarity');
  assert.equal(auditRes.body.audit.edits.length, 1);
  assert.equal(auditRes.body.audit.edits[0].text, editedText);
  assert.equal(auditRes.body.audit.delivery.channelMessageId, String(expectedIds.messageId));

  // Duplicate / conflicting actions on a delivered draft are rejected.
  const duplicateEdit = await request('POST', `/admin/ai-drafts/${draft._id}/edit-approve`, {
    token, body: { editedText: 'Second edit attempt' },
  });
  assert.equal(duplicateEdit.status, 409);
  const rejectAfterDelivery = await request('POST', `/admin/ai-drafts/${draft._id}/reject`, { token, body: { reason: 'Too late' } });
  assert.equal(rejectAfterDelivery.status, 409);
  assert.equal((await Task.findById(task._id).lean()).messages.length, 2);
  assert.equal(await Notification.countDocuments({ recipientId: client._id }), 1);

  // Validation: empty edit, too-long edit, invalid note type.
  const draft2 = await createDraft({
    clientId: client._id, channel: 'TASK_CHAT', taskId: task._id,
    conversationKey: `TASK_CHAT:${task._id}:second`, planId: null,
    draftText: 'Second AI draft',
  });
  const emptyEdit = await request('POST', `/admin/ai-drafts/${draft2._id}/edit-approve`, { token, body: { editedText: '   ' } });
  assert.equal(emptyEdit.status, 400);
  assert.equal(emptyEdit.body.code, 'EDITED_TEXT_REQUIRED');
  const longEdit = await request('POST', `/admin/ai-drafts/${draft2._id}/edit-approve`, { token, body: { editedText: 'x'.repeat(2001) } });
  assert.equal(longEdit.status, 400);
  assert.equal(longEdit.body.code, 'EDITED_TEXT_TOO_LONG');
  const badNote = await request('POST', `/admin/ai-drafts/${draft2._id}/edit-approve`, { token, body: { editedText: 'Valid text', note: 12345 } });
  assert.equal(badNote.status, 400);
  assert.equal(badNote.body.code, 'INVALID_NOTE');
  const invalidId = await request('POST', '/admin/ai-drafts/bad-id/approve', { token, body: {} });
  assert.equal(invalidId.status, 400);
  assert.equal(invalidId.body.code, 'INVALID_ID');
  assert.equal((await AiDraft.findById(draft2._id).lean()).status, 'PENDING_REVIEW', 'failed validation must not transition status');

  // Validation: approve a draft with empty AI text.
  const emptyDraft = await createDraft({
    clientId: client._id, channel: 'TASK_CHAT', taskId: task._id,
    conversationKey: `TASK_CHAT:${task._id}:empty`, planId: null,
    draftText: '',
  });
  const emptyApprove = await request('POST', `/admin/ai-drafts/${emptyDraft._id}/approve`, { token, body: {} });
  assert.equal(emptyApprove.status, 400);
  assert.equal(emptyApprove.body.code, 'DRAFT_TEXT_EMPTY');
  assert.equal((await AiDraft.findById(emptyDraft._id).lean()).status, 'PENDING_REVIEW');

  // Unknown draft id -> 404.
  assert.equal((await request('POST', `/admin/ai-drafts/${newId()}/approve`, { token, body: {} })).status, 404);
  assert.equal((await request('POST', `/admin/ai-drafts/${newId()}/reject`, { token, body: {} })).status, 404);
  assert.equal((await request('POST', `/admin/ai-drafts/${newId()}/retry-delivery`, { token, body: {} })).status, 404);
});

// =====================================================================
// 6. Reject
// =====================================================================

test('PHASE2-REJECT: reject marks draft rejected and never sends any message', async () => {
  const mainAdmin = await createMainAdmin();
  const token = signToken(mainAdmin);
  const client = await createClient({ name: 'Reject Client' });
  const plan = await createPlan({ title: 'Reject Plan' });
  const inquiry = await createInquiry(client, plan, [{ text: 'Client message before rejection' }]);
  const draft = await createDraft({
    clientId: client._id,
    inquiryId: inquiry._id,
    planId: plan._id,
    draftText: 'AI draft that should not be sent',
  });

  const res = await request('POST', `/admin/ai-drafts/${draft._id}/reject`, {
    token,
    body: { reason: 'Incorrect tone and unverified promise' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.draft.status, 'REJECTED');
  assert.equal(res.body.draft.review.decision, 'REJECTED');
  assert.equal(res.body.draft.review.note, 'Incorrect tone and unverified promise');
  assert.equal(String(res.body.draft.review.reviewerId), String(mainAdmin._id));
  assert.equal(res.body.draft.deliveredText, '');

  const afterInquiry = await PlanInquiry.findById(inquiry._id).lean();
  assert.equal(afterInquiry.messages.length, 1);
  assert.equal(await Notification.countDocuments({}), 0);
  assert.equal(clientDeliveryPushCalls().length, 0);

  // Rejected drafts cannot be approved or retried.
  assert.equal((await request('POST', `/admin/ai-drafts/${draft._id}/approve`, { token, body: {} })).status, 409);
  assert.equal((await request('POST', `/admin/ai-drafts/${draft._id}/edit-approve`, { token, body: { editedText: 'Try anyway' } })).status, 409);
  const retry = await request('POST', `/admin/ai-drafts/${draft._id}/retry-delivery`, { token, body: {} });
  assert.equal(retry.status, 409);
  assert.equal(retry.body.code, 'DRAFT_NOT_DELIVERY_FAILED');
  assert.equal((await PlanInquiry.findById(inquiry._id).lean()).messages.length, 1);

  // Audit records the reviewer, reason and timestamp.
  const auditRes = await request('GET', `/admin/ai-drafts/${draft._id}/audit`, { token });
  assert.equal(auditRes.status, 200);
  const events = auditRes.body.audit.events;
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'REJECTED');
  assert.equal(events[0].meta.reason, 'Incorrect tone and unverified promise');
  assert.equal(String(events[0].actorId), String(mainAdmin._id));
  assert.equal(events[0].actor.identifier, MAIN_ADMIN_IDENTIFIER);
  assert.ok(events[0].at);
});

// =====================================================================
// 7. Concurrency protection
// =====================================================================

test('PHASE2-CONCURRENCY: concurrent review actions produce exactly one delivery and one winner', async () => {
  const mainAdmin = await createMainAdmin();
  const token = signToken(mainAdmin);
  const client = await createClient({ name: 'Concurrency Client' });
  const plan = await createPlan({ title: 'Concurrency Plan' });
  const inquiry = await createInquiry(client, plan, [{ text: 'Concurrent approval question' }]);
  const draftText = 'Only one copy of this reply may be delivered';
  const draft = await createDraft({
    clientId: client._id,
    inquiryId: inquiry._id,
    planId: plan._id,
    draftText,
  });

  const [first, second, third] = await Promise.all([
    request('POST', `/admin/ai-drafts/${draft._id}/approve`, { token, body: { note: 'First' } }),
    request('POST', `/admin/ai-drafts/${draft._id}/approve`, { token, body: { note: 'Second' } }),
    request('POST', `/admin/ai-drafts/${draft._id}/edit-approve`, { token, body: { editedText: 'Competing edited reply' } }),
  ]);
  const statuses = [first.status, second.status, third.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409, 409], `expected one winner and two conflicts, got ${statuses.join(',')}`);
  const winner = [first, second, third].find(r => r.status === 200);
  assert.equal(winner.body.delivered, true);

  const storedDraft = await AiDraft.findById(draft._id).lean();
  assert.equal(storedDraft.status, 'DELIVERED');
  const afterInquiry = await PlanInquiry.findById(inquiry._id).lean();
  const adminMessages = afterInquiry.messages.filter(m => m.sender === 'ADMIN');
  assert.equal(adminMessages.length, 1, 'exactly one client message must be created');
  assert.equal(adminMessages[0].text, storedDraft.deliveredText);
  assert.equal(await Notification.countDocuments({ recipientId: client._id }), 1);
  assert.equal(clientDeliveryPushCalls().length, 1);
  const auditTypes = storedDraft.auditEvents.map(e => e.type);
  assert.equal(auditTypes.filter(t => t === 'DELIVERED').length, 1);
  assert.equal(auditTypes.filter(t => t === 'APPROVED' || t === 'EDITED_APPROVED').length, 1);

  // Concurrent approve vs reject on a fresh draft: exactly one decision wins and
  // the outcome is internally consistent.
  const draft2 = await createDraft({
    clientId: client._id,
    inquiryId: inquiry._id,
    planId: plan._id,
    draftText: 'Approve versus reject reply',
  });
  const [approveAttempt, rejectAttempt] = await Promise.all([
    request('POST', `/admin/ai-drafts/${draft2._id}/approve`, { token, body: {} }),
    request('POST', `/admin/ai-drafts/${draft2._id}/reject`, { token, body: { reason: 'Race reject' } }),
  ]);
  assert.deepEqual([approveAttempt.status, rejectAttempt.status].sort((a, b) => a - b), [200, 409]);
  const storedDraft2 = await AiDraft.findById(draft2._id).lean();
  const inquiryAfter2 = await PlanInquiry.findById(inquiry._id).lean();
  const totalAdminMessages = inquiryAfter2.messages.filter(m => m.sender === 'ADMIN').length;
  const draft2MessageId = String(deliveryIdsFor(draft2._id).messageId);
  const draft2MessagePresent = inquiryAfter2.messages.some(m => String(m._id) === draft2MessageId);
  if (storedDraft2.status === 'DELIVERED') {
    assert.equal(draft2MessagePresent, true);
    assert.equal(totalAdminMessages, 2);
  } else {
    assert.equal(storedDraft2.status, 'REJECTED');
    assert.equal(draft2MessagePresent, false);
    assert.equal(totalAdminMessages, 1);
  }
});

// =====================================================================
// 8. Delivery failure, retention and safe retry
// =====================================================================

test('PHASE2-DELIVERY-FAILURE: failed delivery retains draft and retry recovers exactly once', async () => {
  const mainAdmin = await createMainAdmin();
  const token = signToken(mainAdmin);
  const client = await createClient({ name: 'Failure Client' });
  const otherClient = await createClient({ name: 'Other Client' });
  const plan = await createPlan({ title: 'Failure Plan' });
  const missingInquiryId = newId();
  const approvedText = 'Approved reply awaiting safe retry';
  const draft = await createDraft({
    clientId: client._id,
    inquiryId: missingInquiryId,
    planId: plan._id,
    draftText: approvedText,
  });

  // Approval succeeds as a decision, delivery fails because the conversation is missing.
  const approveRes = await request('POST', `/admin/ai-drafts/${draft._id}/approve`, { token, body: { note: 'Approve then fail' } });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.body.success, true);
  assert.equal(approveRes.body.delivered, false);
  assert.equal(approveRes.body.alreadyDelivered, false);
  assert.equal(approveRes.body.deliveryError.code, 'CONVERSATION_NOT_FOUND');
  const failed = approveRes.body.draft;
  assert.equal(failed.status, 'DELIVERY_FAILED');
  assert.equal(failed.deliveredText, approvedText, 'approved text is preserved for recovery');
  assert.equal(failed.draftText, approvedText, 'original AI text preserved');
  assert.equal(failed.review.decision, 'APPROVED');
  assert.equal(failed.review.note, 'Approve then fail');
  assert.equal(failed.error.code, 'CONVERSATION_NOT_FOUND');
  assert.equal(failed.error.retryable, true);
  assert.deepEqual(failed.edits, []);
  assert.equal(await Notification.countDocuments({}), 0);
  assert.equal(clientDeliveryPushCalls().length, 0);

  // Audit retains approval + failure details.
  const auditAfterFailure = await request('GET', `/admin/ai-drafts/${draft._id}/audit`, { token });
  assert.equal(auditAfterFailure.status, 200);
  assert.deepEqual(auditAfterFailure.body.audit.events.map(e => e.type), ['APPROVED', 'DELIVERY_FAILED']);
  assert.equal(auditAfterFailure.body.audit.events[1].meta.code, 'CONVERSATION_NOT_FOUND');
  assert.equal(auditAfterFailure.body.audit.events[1].meta.message.includes('not found'), true);

  // Failed drafts appear in counts / list filters and detail still shows review data.
  const counts = await request('GET', '/admin/ai-drafts/counts', { token });
  assert.equal(counts.body.counts.deliveryFailed, 1);
  const failedList = await request('GET', '/admin/ai-drafts?status=DELIVERY_FAILED', { token });
  assert.deepEqual(failedList.body.drafts.map(d => d.id), [String(draft._id)]);

  // Restore the conversation with the SAME id and owning client, then retry concurrently.
  const restoredInquiry = await PlanInquiry.create({
    _id: missingInquiryId,
    clientId: client._id,
    planId: plan._id,
    messages: [{ sender: 'CLIENT', senderId: client._id, text: 'Original question', createdAt: new Date() }],
    lastMessageAt: new Date(),
  });

  const [retry1, retry2] = await Promise.all([
    request('POST', `/admin/ai-drafts/${draft._id}/retry-delivery`, { token, body: {} }),
    request('POST', `/admin/ai-drafts/${draft._id}/retry-delivery`, { token, body: {} }),
  ]);
  const retryStatuses = [retry1.status, retry2.status];
  assert.ok(retryStatuses.every(s => s === 200 || s === 409), `unexpected retry statuses ${retryStatuses.join(',')}`);
  assert.ok(retryStatuses.includes(200), 'at least one retry must succeed');
  await sleep(50);

  const deliveredDraft = await AiDraft.findById(draft._id).lean();
  assert.equal(deliveredDraft.status, 'DELIVERED');
  assert.equal(deliveredDraft.deliveredText, approvedText);
  assert.equal(String(deliveredDraft.review.reviewerId), String(mainAdmin._id), 'original reviewer preserved');
  assert.equal(String(deliveredDraft.delivery.deliveredBy), String(mainAdmin._id));

  const inquiryAfter = await PlanInquiry.findById(restoredInquiry._id).lean();
  const adminMessages = inquiryAfter.messages.filter(m => m.sender === 'ADMIN');
  assert.equal(adminMessages.length, 1, 'retry must deliver exactly once');
  assert.equal(adminMessages[0].text, approvedText);
  assert.equal(String(adminMessages[0]._id), String(deliveryIdsFor(draft._id).messageId));
  assert.equal(await Notification.countDocuments({ recipientId: client._id }), 1);
  assert.equal(clientDeliveryPushCalls().length >= 1, true);

  const auditAfterRetry = await request('GET', `/admin/ai-drafts/${draft._id}/audit`, { token });
  const retryTypes = auditAfterRetry.body.audit.events.map(e => e.type);
  assert.deepEqual(retryTypes, ['APPROVED', 'DELIVERY_FAILED', 'DELIVERY_RETRY_STARTED', 'DELIVERED']);

  // Further retry after delivery is idempotent.
  const retryAgain = await request('POST', `/admin/ai-drafts/${draft._id}/retry-delivery`, { token, body: {} });
  assert.equal(retryAgain.status, 200);
  assert.equal(retryAgain.body.alreadyDelivered, true);
  assert.equal((await PlanInquiry.findById(restoredInquiry._id).lean()).messages.filter(m => m.sender === 'ADMIN').length, 1);
  assert.equal(await Notification.countDocuments({ recipientId: client._id }), 1);

  // Edit-approve failure preserves the edited text on retry.
  const missingTaskId = newId();
  const taskDraft = await createDraft({
    clientId: client._id,
    channel: 'TASK_CHAT',
    taskId: missingTaskId,
    conversationKey: `TASK_CHAT:${missingTaskId}`,
    planId: null,
    draftText: 'Original AI task draft',
  });
  const editedText = 'Edited reply that must survive delivery failure';
  const editFailRes = await request('POST', `/admin/ai-drafts/${taskDraft._id}/edit-approve`, {
    token,
    body: { editedText, note: 'Edited before failed delivery' },
  });
  assert.equal(editFailRes.status, 200);
  assert.equal(editFailRes.body.delivered, false);
  assert.equal(editFailRes.body.deliveryError.code, 'CONVERSATION_NOT_FOUND');
  assert.equal(editFailRes.body.draft.status, 'DELIVERY_FAILED');
  assert.equal(editFailRes.body.draft.deliveredText, editedText);
  assert.equal(editFailRes.body.draft.draftText, 'Original AI task draft');
  assert.equal(editFailRes.body.draft.review.decision, 'EDITED');
  assert.equal(editFailRes.body.draft.edits.length, 1);
  assert.equal(editFailRes.body.draft.edits[0].text, editedText);

  const restoredTask = await Task.create({
    _id: missingTaskId,
    clientId: client._id,
    title: 'Restored Retry Task',
    description: 'Task description',
    creditCost: 100,
    status: 'ACTIVE',
    priority: 'Medium',
    messages: [{ sender: 'CLIENT', senderId: client._id, text: 'Task question', createdAt: new Date() }],
  });
  const retryEdit = await request('POST', `/admin/ai-drafts/${taskDraft._id}/retry-delivery`, { token, body: {} });
  assert.equal(retryEdit.status, 200);
  assert.equal(retryEdit.body.delivered, true);
  assert.equal(retryEdit.body.draft.status, 'DELIVERED');
  assert.equal(retryEdit.body.draft.review.decision, 'EDITED');
  const taskAfter = await Task.findById(restoredTask._id).lean();
  assert.equal(taskAfter.messages.filter(m => m.sender === 'ADMIN').length, 1);
  assert.equal(taskAfter.messages.find(m => m.sender === 'ADMIN').text, editedText);
  assert.equal((await AiDraft.findById(taskDraft._id).lean()).edits[0].text, editedText);

  // Cross-client delivery guard: draft owned by client A pointing at client B's
  // conversation must never deliver into B's chat.
  const otherInquiry = await createInquiry(otherClient, plan, [{ text: 'Other client private message' }]);
  const crossDraft = await createDraft({
    clientId: client._id,
    inquiryId: otherInquiry._id,
    planId: plan._id,
    draftText: 'Attempted cross-client reply',
  });
  const crossApprove = await request('POST', `/admin/ai-drafts/${crossDraft._id}/approve`, { token, body: {} });
  assert.equal(crossApprove.status, 200);
  assert.equal(crossApprove.body.delivered, false);
  assert.equal(crossApprove.body.deliveryError.code, 'CONVERSATION_NOT_FOUND');
  assert.equal(crossApprove.body.draft.status, 'DELIVERY_FAILED');
  const otherAfter = await PlanInquiry.findById(otherInquiry._id).lean();
  assert.equal(otherAfter.messages.length, 1);
  assert.equal(otherAfter.messages[0].text, 'Other client private message');
  assert.equal(await Notification.countDocuments({ recipientId: otherClient._id }), 0);
});

// =====================================================================
// 8b. Audit fixes: delivery state conflict + stale-approval crash recovery
// =====================================================================

test('PHASE2-RECOVERY-AUDIT: unrecorded delivery is never reported delivered and a stuck approval can be safely retried', async () => {
  const mainAdmin = await createMainAdmin();
  const token = signToken(mainAdmin);
  const client = await createClient({ name: 'Recovery Client' });
  const plan = await createPlan({ title: 'Recovery Plan' });
  const inquiry = await createInquiry(client, plan, [{ text: 'Recovery question' }]);

  // A fresh APPROVED draft (delivery possibly still in flight) must not be
  // retryable outside the stale-recovery window.
  const freshDraft = await createDraft({
    clientId: client._id,
    inquiryId: inquiry._id,
    planId: plan._id,
    draftText: 'Fresh approved reply',
  });
  await setStatusDirect(freshDraft._id, 'APPROVED', {
    deliveredText: 'Fresh approved reply',
    review: { reviewerId: mainAdmin._id, decision: 'APPROVED', note: null, reviewedAt: new Date() },
  });
  const freshRetry = await request('POST', `/admin/ai-drafts/${freshDraft._id}/retry-delivery`, { token, body: {} });
  assert.equal(freshRetry.status, 409);
  assert.equal(freshRetry.body.code, 'DRAFT_NOT_DELIVERY_FAILED');
  assert.equal((await PlanInquiry.findById(inquiry._id).lean()).messages.length, 1);
  assert.equal(await Notification.countDocuments({ recipientId: client._id }), 0);

  // Simulate a process crash between the atomic approval claim and delivery:
  // the draft is left APPROVED with the approved text preserved and no failure
  // record. After the stale window, retry recovers exactly once.
  const stuckText = 'Approved reply stranded by a crash';
  const staleAt = new Date(Date.now() - 10 * 60 * 1000);
  await setStatusDirect(freshDraft._id, 'APPROVED', {
    deliveredText: stuckText,
    review: { reviewerId: mainAdmin._id, decision: 'APPROVED', note: 'Crashed claim', reviewedAt: staleAt },
    updatedAt: staleAt,
  });
  const recovered = await request('POST', `/admin/ai-drafts/${freshDraft._id}/retry-delivery`, { token, body: {} });
  assert.equal(recovered.status, 200);
  assert.equal(recovered.body.delivered, true);
  assert.equal(recovered.body.alreadyDelivered, false);
  assert.equal(recovered.body.draft.status, 'DELIVERED');
  assert.equal(recovered.body.draft.deliveredText, stuckText);
  const inquiryAfterRecovery = await PlanInquiry.findById(inquiry._id).lean();
  const adminMessages = inquiryAfterRecovery.messages.filter(m => m.sender === 'ADMIN');
  assert.equal(adminMessages.length, 1);
  assert.equal(adminMessages[0].text, stuckText);
  assert.equal(String(adminMessages[0]._id), String(deliveryIdsFor(freshDraft._id).messageId));
  assert.equal(await Notification.countDocuments({ recipientId: client._id }), 1);
  assert.equal(clientDeliveryPushCalls().length, 1);
  const stuckAfter = await AiDraft.findById(freshDraft._id).lean();
  assert.deepEqual(
    stuckAfter.auditEvents.map(e => e.type),
    ['DELIVERY_RETRY_STARTED', 'DELIVERED']
  );
  const recoveredAgain = await request('POST', `/admin/ai-drafts/${freshDraft._id}/retry-delivery`, { token, body: {} });
  assert.equal(recoveredAgain.status, 200);
  assert.equal(recoveredAgain.body.alreadyDelivered, true);
  assert.equal((await PlanInquiry.findById(inquiry._id).lean()).messages.filter(m => m.sender === 'ADMIN').length, 1);
  assert.equal(await Notification.countDocuments({ recipientId: client._id }), 1);

  // If the finalize write fails because the status changed mid-delivery, the
  // review result must be a truthful failure (not a fake success) and the
  // deterministic ids must let the subsequent retry deliver exactly once.
  const conflictPlan = await createPlan({ title: 'Conflict Recovery Plan' });
  const conflictInquiry = await createInquiry(client, conflictPlan, [{ text: 'Conflict question' }]);
  const conflictDraft = await createDraft({
    clientId: client._id,
    inquiryId: conflictInquiry._id,
    planId: conflictPlan._id,
    draftText: 'Reply with finalize conflict',
  });
  const conflictedAiDraft = {
    findById: (...args) => AiDraft.findById(...args),
    find: (...args) => AiDraft.find(...args),
    findOneAndUpdate: (query, update, options) => {
      if (update && update.$set && update.$set.status === 'DELIVERED') {
        return { lean: async () => null };
      }
      return AiDraft.findOneAndUpdate(query, update, options);
    },
  };
  const service = createAiReviewService({ AiDraft: conflictedAiDraft });
  const conflictResult = await service.approveDraft({
    draftId: String(conflictDraft._id),
    actorId: String(mainAdmin._id),
    note: 'Conflict approval',
  });
  assert.equal(conflictResult.delivered, false);
  assert.equal(conflictResult.alreadyDelivered, false);
  assert.equal(conflictResult.deliveryError.code, 'DELIVERY_STATE_CONFLICT');
  assert.equal(conflictResult.draft.status, 'DELIVERY_FAILED');
  assert.equal(conflictResult.draft.deliveredText, 'Reply with finalize conflict');
  const conflictStored = await AiDraft.findById(conflictDraft._id).lean();
  assert.equal(conflictStored.status, 'DELIVERY_FAILED');
  assert.equal(conflictStored.error.code, 'DELIVERY_STATE_CONFLICT');
  assert.deepEqual(conflictStored.auditEvents.map(e => e.type), ['APPROVED', 'DELIVERY_FAILED']);

  const conflictRetry = await request('POST', `/admin/ai-drafts/${conflictDraft._id}/retry-delivery`, { token, body: {} });
  assert.equal(conflictRetry.status, 200);
  assert.equal(conflictRetry.body.delivered, true);
  assert.equal(conflictRetry.body.draft.status, 'DELIVERED');
  const conflictInquiryAfter = await PlanInquiry.findById(conflictInquiry._id).lean();
  const conflictAdminMessages = conflictInquiryAfter.messages.filter(m => m.sender === 'ADMIN');
  assert.equal(conflictAdminMessages.length, 1, 'retry after finalize conflict must not duplicate the message');
  assert.equal(conflictAdminMessages[0].text, 'Reply with finalize conflict');
  assert.equal(
    await Notification.countDocuments({
      _id: deliveryIdsFor(conflictDraft._id).notificationId,
      recipientId: client._id,
    }),
    1,
    'retry after finalize conflict must not duplicate the notification'
  );
  assert.equal(clientDeliveryPushCalls().filter(call => call.args[0] === String(client._id)).length, 2,
    'one push per distinct draft delivery (recovered draft + conflict draft), no duplicate push');
});

// =====================================================================
// 9. Manual chat regression + no AI auto-delivery
// =====================================================================

test('PHASE2-REGRESSION: manual Plan Chat and Task Chat messaging still works and AI never auto-delivers', async () => {
  const mainAdmin = await createMainAdmin();
  const adminToken = signToken(mainAdmin);
  const client = await createClient({ name: 'Regression Client' });
  const clientToken = signToken(client);
  const plan = await createPlan({ title: 'Regression Plan' });
  const task = await createClientTask(client._id, { title: 'Regression Task' });

  // Manual Plan Chat: client sends, admin replies via existing endpoint.
  const planPost = await request('POST', '/client/plan-inquiries', {
    token: clientToken,
    body: { planId: String(plan._id), message: 'Manual plan question' },
  });
  assert.equal(planPost.status, 201);
  const inquiryId = planPost.body.inquiry.id;
  const planReply = await request('POST', `/admin/plan-inquiries/${inquiryId}/reply`, {
    token: adminToken,
    body: { message: 'Manual plan reply from admin' },
  });
  assert.equal(planReply.status, 200);
  const planInquiry = await PlanInquiry.findById(inquiryId).lean();
  assert.deepEqual(planInquiry.messages.map(m => m.text), ['Manual plan question', 'Manual plan reply from admin']);
  assert.equal(planInquiry.messages[1].sender, 'ADMIN');

  // Manual Task Chat: client sends, admin replies via existing endpoint.
  const taskPost = await request('POST', `/client/tasks/${task._id}/message`, {
    token: clientToken,
    body: { text: 'Manual task question' },
  });
  assert.equal(taskPost.status, 200);
  const taskReply = await request('POST', `/admin/tasks/${task._id}/message`, {
    token: adminToken,
    body: { text: 'Manual task reply from admin' },
  });
  assert.equal(taskReply.status, 200);
  const taskStored = await Task.findById(task._id).lean();
  assert.deepEqual(taskStored.messages.map(m => m.text), ['Manual task question', 'Manual task reply from admin']);
  assert.equal(taskStored.messages[1].sender, 'ADMIN');

  // Manual flows produce their normal notifications, not AI artifacts.
  assert.equal(await AiDraft.countDocuments({}), 0);
  assert.equal(await Notification.countDocuments({ type: 'AI_DRAFT_READY' }), 0);
  const planNotifs = await Notification.find({ recipientId: client._id, type: 'PLAN_MESSAGE' }).lean();
  assert.equal(planNotifs.length, 1);
  const taskNotifs = await Notification.find({ recipientId: client._id, type: 'TASK_MESSAGE' }).lean();
  assert.equal(taskNotifs.length, 1);

  // A pending AI draft must remain untouched by manual chat activity: it is
  // never auto-sent, and manual replies keep working exactly as before.
  const aiDraft = await createDraft({
    clientId: client._id,
    inquiryId: planInquiry._id,
    planId: plan._id,
    draftText: 'Pending AI draft that must never auto-send',
  });
  const beforeManual = await PlanInquiry.findById(planInquiry._id).lean();
  const manualAgain = await request('POST', `/admin/plan-inquiries/${planInquiry._id}/reply`, {
    token: adminToken,
    body: { message: 'Second manual reply while AI draft pending' },
  });
  assert.equal(manualAgain.status, 200);
  const afterManual = await PlanInquiry.findById(planInquiry._id).lean();
  assert.equal(afterManual.messages.length, beforeManual.messages.length + 1);
  assert.equal(afterManual.messages[afterManual.messages.length - 1].text, 'Second manual reply while AI draft pending');
  assert.ok(!afterManual.messages.some(m => m.text.includes('Pending AI draft that must never auto-send')));

  const untouchedDraft = await AiDraft.findById(aiDraft._id).lean();
  assert.equal(untouchedDraft.status, 'PENDING_REVIEW');
  assert.equal(untouchedDraft.deliveredText, '');
  assert.equal(untouchedDraft.auditEvents.length, 0);

  // AI feature flags remain off by default in this test environment.
  assert.equal(process.env.AI_ASSISTANT_ENABLED, undefined);
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  assert.equal(egress.externalFetch.length, 0);
  assert.equal(egress.externalHttps.length, 0);
  assert.equal(egress.externalHttp.length, 0);
});

