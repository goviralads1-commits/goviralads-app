// Safe tests for the registration / approval / rejection emails.
// A fake Resend client is injected in place of the real SDK, so no network call
// is made and no real address ever receives a message.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const sent = [];
let nextResponse = { data: { id: 'msg_test_1' }, error: null };

class FakeResend {
  constructor(apiKey) {
    this.apiKey = apiKey;
    this.emails = {
      send: async (payload, options) => {
        sent.push({ payload, options });
        return typeof nextResponse === 'function' ? nextResponse(payload, options) : nextResponse;
      },
    };
  }
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === 'resend') return { Resend: FakeResend };
  return originalLoad.apply(this, arguments);
};

process.env.RESEND_API_KEY = 're_test_key_not_real';
process.env.EMAIL_FROM = 'noreply@goviralads.com';
process.env.EMAIL_FROM_NAME = 'Go Viral Ads';
process.env.CLIENT_URL = 'https://app.goviralads.com';
process.env.ADMIN_URL = 'https://admin.goviralads.com';
process.env.SUPPORT_EMAIL = 'support@goviralads.com';

const emailPath = require.resolve('../src/services/emailService');
delete require.cache[emailPath];
const emailService = require(emailPath);

const approvedData = {
  customerName: 'Asha Rao',
  customerEmail: 'asha@example.com',
  loginUrl: 'https://app.goviralads.com/login',
};

test.after(() => {
  Module._load = originalLoad;
});

test('1. registration email reaches the main admin with the submitted details', async () => {
  sent.length = 0;
  nextResponse = { data: { id: 'msg_reg_1' }, error: null };

  const result = await emailService.sendRegistrationPendingAdmin('admin@goviralads.com', {
    appName: 'Go Viral Ads',
    customerName: 'Asha Rao',
    customerEmail: 'asha@example.com',
    customerPhone: '+91 90000 00000',
    customerCompany: 'Asha Media',
    registeredAt: '10/12/2026, 4:30 pm',
    adminUrl: 'https://admin.goviralads.com/dashboard?section=pending&clientId=abc123',
  }, { idempotencyKey: 'admin-new-registration-abc123' });

  assert.equal(result.success, true);
  assert.equal(sent.length, 1);

  const { payload, options } = sent[0];
  assert.equal(payload.to[0], 'admin@goviralads.com');
  assert.match(payload.subject, /Action required: new client registration/);
  assert.match(payload.html, /Asha Rao/);
  assert.match(payload.html, /asha@example\.com/);
  assert.match(payload.html, /\+91 90000 00000/);
  assert.match(payload.html, /Asha Media/);
  assert.match(payload.html, /10\/12\/2026, 4:30 pm/);
  assert.match(payload.html, /PENDING_APPROVAL/);
  assert.match(payload.html, /cannot sign in until you approve/);
  assert.match(payload.html, /https:\/\/admin\.goviralads\.com\/dashboard/);
  assert.match(payload.html, /href="https:\/\/admin\.goviralads\.com\/dashboard\?section=pending&clientId=abc123"/);
  assert.equal(options.idempotencyKey, 'admin-new-registration-abc123');
});

test('2. registration email escapes customer-supplied HTML', async () => {
  sent.length = 0;
  nextResponse = { data: { id: 'msg_reg_2' }, error: null };

  await emailService.sendRegistrationPendingAdmin('admin@goviralads.com', {
    customerName: '<script>alert(1)</script>',
    customerEmail: 'inject@example.com',
  });

  const { payload } = sent[0];
  assert.doesNotMatch(payload.html, /<script>alert/);
  assert.match(payload.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  // Subject must stay on one line (no header injection).
  assert.doesNotMatch(payload.subject, /\n/);
});

test('3. approval email tells the customer the account is active and where to sign in', async () => {
  sent.length = 0;
  nextResponse = { data: { id: 'msg_appr_1' }, error: null };

  const result = await emailService.sendAccountApproved('asha@example.com', approvedData, {
    idempotencyKey: 'account-approved-507f1f77bcf86cd799439011',
  });

  assert.equal(result.success, true);
  const { payload, options } = sent[0];
  assert.equal(payload.to[0], 'asha@example.com');
  assert.match(payload.subject, /account is active/i);
  assert.match(payload.html, /now active and you can sign in/);
  assert.match(payload.html, /https:\/\/app\.goviralads\.com\/login/);
  assert.equal(options.idempotencyKey, 'account-approved-507f1f77bcf86cd799439011');
});

test('4. rejection email is generic: no reason field and no admin address', async () => {
  sent.length = 0;
  nextResponse = { data: { id: 'msg_rej_1' }, error: null };

  await emailService.sendAccountRejected('asha@example.com', {
    customerName: 'Asha Rao',
    supportEmail: 'support@goviralads.com',
  }, { idempotencyKey: 'account-rejected-507f1f77bcf86cd799439011' });

  const { payload } = sent[0];
  assert.match(payload.html, /unable to approve it at this time/);
  assert.match(payload.html, /support@goviralads\.com/);
  assert.doesNotMatch(payload.html, /Reason/i);
  assert.doesNotMatch(payload.html, /admin@goviralads\.com/i);
  assert.doesNotMatch(payload.html, /<strong>Note/i);
});

test('5. provider error is swallowed and reported, never thrown', async () => {
  sent.length = 0;
  nextResponse = { data: null, error: { message: 'provider unavailable', name: 'server_error' } };

  const result = await emailService.notifyAccount('account-approved', 'asha@example.com', () =>
    emailService.sendAccountApproved('asha@example.com', approvedData));

  assert.equal(result.success, false);
  assert.equal(result.error, 'provider unavailable');
});

test('6. a thrown transport error is swallowed by notifyAccount', async () => {
  const result = await emailService.notifyAccount('account-rejected', 'asha@example.com', async () => {
    throw new Error('socket hang up');
  });

  assert.equal(result.success, false);
  assert.equal(result.error, 'socket hang up');
});

test('7. notifyAccount skips an invalid recipient without calling the provider', async () => {
  sent.length = 0;

  const result = await emailService.notifyAccount('account-approved', 'not-an-email', async () => {
    throw new Error('must not be called');
  });

  assert.equal(result.success, false);
  assert.equal(result.reason, 'invalid_recipient_email');
  assert.equal(sent.length, 0);
});

test('8. missing provider configuration is reported, not thrown', async () => {
  const saved = process.env.RESEND_API_KEY;
  delete process.env.RESEND_API_KEY;
  try {
    const result = await emailService.notifyAccount('account-approved', 'asha@example.com', () =>
      emailService.sendAccountApproved('asha@example.com', approvedData));
    assert.equal(result.success, false);
    assert.equal(result.reason, 'resend_not_configured');
  } finally {
    process.env.RESEND_API_KEY = saved;
  }
});

test('9. repeated sends reuse the same idempotency key (provider-level dedupe)', async () => {
  sent.length = 0;
  nextResponse = { data: { id: 'msg_dup' }, error: null };
  const key = 'account-approved-507f1f77bcf86cd799439011';

  await emailService.sendAccountApproved('asha@example.com', approvedData, { idempotencyKey: key });
  await emailService.sendAccountApproved('asha@example.com', approvedData, { idempotencyKey: key });

  assert.equal(sent.length, 2);
  assert.equal(sent[0].options.idempotencyKey, key);
  assert.equal(sent[1].options.idempotencyKey, key);
});

test('10. sendWelcome no longer promises immediate access', async () => {
  sent.length = 0;
  nextResponse = { data: { id: 'msg_welcome' }, error: null };

  await emailService.sendWelcome('asha@example.com', {
    name: 'Asha',
    loginUrl: 'https://app.goviralads.com/login',
  });

  const { payload } = sent[0];
  assert.match(payload.html, /awaiting administrator approval/);
  assert.doesNotMatch(payload.html, /You can now access all features/);
});
