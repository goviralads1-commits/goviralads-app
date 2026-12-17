// Route-level checks for the new-client signup admin notification.
// Express, User, passwordService and jwtService are mocked, while the real
// emailService runs against a fake Resend client. No network call is made and
// no real address receives a message.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const authPath = path.resolve(__dirname, '../src/routes/auth.js');
const emailPath = path.resolve(__dirname, '../src/services/emailService.js');
const ENV_KEYS = ['RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_FROM_NAME', 'ADMIN_EMAIL', 'ADMIN_URL', 'NODE_ENV'];
const savedEnv = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

test.after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function resetEnv(overrides = {}) {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  process.env.RESEND_API_KEY = 're_test_key_not_real';
  process.env.EMAIL_FROM = 'noreply@goviralads.com';
  process.env.EMAIL_FROM_NAME = 'Go Viral Ads';
  process.env.ADMIN_URL = 'https://admin.goviralads.com';
  delete process.env.ADMIN_EMAIL;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function loadRegister({ existingUser = null, createdId = '507f1f77bcf86cd799439011', createThrows = false } = {}) {
  const sent = [];
  const userQueries = [];
  let createCalls = 0;
  let providerResponse = { data: { id: 'msg_signup_1' }, error: null };

  class FakeResend {
    constructor() {
      this.emails = {
        send: async (payload, options) => {
          sent.push({ payload, options });
          return typeof providerResponse === 'function' ? providerResponse() : providerResponse;
        },
      };
    }
  }

  const handlers = {};
  const fakeUser = {
    findOne: async (query) => {
      userQueries.push(query);
      return existingUser;
    },
    create: async (doc) => {
      createCalls += 1;
      if (createThrows) throw new Error('database unavailable');
      return { _id: createdId, ...doc };
    },
  };

  const origLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'resend') return { Resend: FakeResend };
    if (parent && path.resolve(parent.filename) === authPath) {
      if (request === 'express') {
        return { Router: () => ({ post: (routePath, handler) => { handlers[routePath] = handler; } }) };
      }
      if (request === '../models/User') return fakeUser;
      if (request === '../services/passwordService') return { hashPassword: async () => 'hash', verifyPassword: async () => true };
      if (request === '../services/jwtService') return { signAuthToken: () => 'token' };
    }
    return origLoad.apply(this, arguments);
  };

  try {
    delete require.cache[authPath];
    delete require.cache[emailPath];
    require(authPath);
  } finally {
    Module._load = origLoad;
  }

  return {
    handler: handlers['/register'],
    sent,
    userQueries,
    getCreates: () => createCalls,
    setProviderResponse: (value) => { providerResponse = value; },
  };
}

function invoke(handler, body) {
  return new Promise((resolve) => {
    let statusCode = 200;
    const res = {
      status(code) { statusCode = code; return this; },
      json(payload) { resolve({ statusCode, payload }); return this; },
    };
    handler({ body }, res);
  });
}

async function waitFor(predicate, timeoutMs = 500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return predicate();
}

const validBody = {
  name: 'Test Signup',
  company: 'Test Co',
  email: 'signup-test@example.invalid',
  phone: '+91 90000 00000',
  password: 'secret123',
};

test('1. successful signup emails the configured admin address once', async () => {
  resetEnv({ ADMIN_EMAIL: 'info@goviralads.com' });
  const h = loadRegister();
  const res = await invoke(h.handler, validBody);

  assert.equal(res.statusCode, 201);
  assert.equal(res.payload.success, true);
  assert.equal(h.getCreates(), 1);
  assert.equal(await waitFor(() => h.sent.length > 0), true);
  assert.equal(h.sent.length, 1);

  const { payload, options } = h.sent[0];
  assert.deepEqual(payload.to, ['info@goviralads.com']);
  assert.equal(payload.from, 'Go Viral Ads <noreply@goviralads.com>');
  assert.match(payload.subject, /Action required: new client registration/);
  assert.match(payload.html, /signup-test@example\.invalid/);
  assert.equal(options.idempotencyKey, 'admin-new-registration-507f1f77bcf86cd799439011');
  // Review button must land on the protected Admin Panel pending review view
  // for this exact client, never on the public website.
  assert.ok(
    payload.html.includes('href="https://admin.goviralads.com/dashboard?section=pending&clientId=507f1f77bcf86cd799439011"'),
    'Review button must deep-link to /dashboard?section=pending&clientId=<clientId>'
  );
  assert.doesNotMatch(payload.html, /href="https:\/\/admin\.goviralads\.com\/dashboard"/);

  // The main-admin account is never queried for the recipient.
  assert.ok(h.userQueries.every((q) => q.role === undefined), 'no admin-role lookup is made');

  // No duplicate send.
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.sent.length, 1);
});

test('2. ADMIN_EMAIL setting controls the recipient', async () => {
  resetEnv({ ADMIN_EMAIL: 'owner@example.invalid' });
  const h = loadRegister();
  const res = await invoke(h.handler, { ...validBody, email: 'second@example.invalid' });

  assert.equal(res.statusCode, 201);
  assert.equal(await waitFor(() => h.sent.length > 0), true);
  assert.deepEqual(h.sent[0].payload.to, ['owner@example.invalid']);
});

test('3. missing, invalid or admin-login ADMIN_EMAIL falls back to info@goviralads.com', async () => {
  for (const value of [undefined, '   ', 'not-an-email', 'admin@goviralads.com']) {
    resetEnv({ ADMIN_EMAIL: value });
    const h = loadRegister();
    const res = await invoke(h.handler, { ...validBody, email: `fallback-${String(value)}@example.invalid` });
    assert.equal(res.statusCode, 201);
    assert.equal(await waitFor(() => h.sent.length > 0), true);
    assert.deepEqual(h.sent[0].payload.to, ['info@goviralads.com']);
  }
});

test('4. failed or rejected signups never notify the admin', async () => {
  resetEnv();
  const cases = [
    { label: 'missing email', body: { name: 'X', password: 'secret123' }, options: {}, status: 400, creates: 0 },
    { label: 'short password', body: { ...validBody, password: '123' }, options: {}, status: 400, creates: 0 },
    { label: 'duplicate account', body: { ...validBody, email: 'dup@example.invalid' }, options: { existingUser: { _id: 'existing' } }, status: 409, creates: 0 },
    { label: 'database failure', body: { ...validBody, email: 'db@example.invalid' }, options: { createThrows: true }, status: 500, creates: 1 },
  ];

  for (const scenario of cases) {
    const h = loadRegister(scenario.options);
    const res = await invoke(h.handler, scenario.body);
    assert.equal(res.statusCode, scenario.status, scenario.label);
    assert.equal(h.getCreates(), scenario.creates, scenario.label);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(h.sent.length, 0, `${scenario.label} must not send an email`);
  }
});

test('5. provider error does not break registration and is not retried', async () => {
  resetEnv();
  const h = loadRegister();
  h.setProviderResponse({ data: null, error: { message: 'provider down', name: 'server_error' } });
  const res = await invoke(h.handler, validBody);

  assert.equal(res.statusCode, 201);
  assert.equal(res.payload.success, true);
  assert.equal(h.getCreates(), 1);
  assert.equal(await waitFor(() => h.sent.length > 0), true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(h.sent.length, 1);
});

test('6. thrown transport error does not break registration', async () => {
  resetEnv();
  const h = loadRegister();
  h.setProviderResponse(() => { throw new Error('socket hang up'); });
  const res = await invoke(h.handler, validBody);

  assert.equal(res.statusCode, 201);
  assert.equal(res.payload.success, true);
  assert.equal(await waitFor(() => h.sent.length > 0), true);
  assert.deepEqual(h.sent[0].payload.to, ['info@goviralads.com']);
});

test('7. provider not configured does not break registration', async () => {
  resetEnv();
  delete process.env.RESEND_API_KEY;
  const h = loadRegister();
  const res = await invoke(h.handler, validBody);

  assert.equal(res.statusCode, 201);
  assert.equal(res.payload.success, true);
  assert.equal(h.getCreates(), 1);
  assert.ok(await waitFor(() => h.sent.length === 0), 'no provider call without a key');
});

test('8. Review button links to the specific client inside the Admin Panel pending view', async () => {
  resetEnv({ ADMIN_URL: 'https://admin.goviralads.com///' });
  const createdId = '65f0abc1234567890abcdef1';
  const h = loadRegister({ createdId });
  const res = await invoke(h.handler, validBody);

  assert.equal(res.statusCode, 201);
  assert.equal(await waitFor(() => h.sent.length > 0), true);
  const { payload } = h.sent[0];
  const expectedUrl = `https://admin.goviralads.com/dashboard?section=pending&clientId=${createdId}`;
  const reviewHref = payload.html.match(/href="(https:\/\/admin\.goviralads\.com[^"]*)"/)?.[1] || '';
  assert.equal(reviewHref, expectedUrl);
  // The review link must never be a public approve/reject endpoint.
  assert.doesNotMatch(reviewHref, /approve|reject/i);
});

test('9. Review link URL-encodes the client id', async () => {
  resetEnv();
  const createdId = 'id/with?special&chars';
  const h = loadRegister({ createdId });
  const res = await invoke(h.handler, validBody);

  assert.equal(res.statusCode, 201);
  assert.equal(await waitFor(() => h.sent.length > 0), true);
  const { payload } = h.sent[0];
  assert.ok(
    payload.html.includes('href="https://admin.goviralads.com/dashboard?section=pending&clientId=id%2Fwith%3Fspecial%26chars"')
  );
});
