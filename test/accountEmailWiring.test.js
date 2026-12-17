// Source-level checks for the registration lifecycle email wiring. The routes
// themselves cannot be required offline (express/mongoose are absent locally),
// so these assertions pin the exact call sites and the guards around them.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const authSource = fs.readFileSync(path.join(__dirname, '../src/routes/auth.js'), 'utf8');
const adminSource = fs.readFileSync(path.join(__dirname, '../src/routes/admin.js'), 'utf8');
const emailServiceSource = fs.readFileSync(path.join(__dirname, '../src/services/emailService.js'), 'utf8');

const approveHandler = adminSource.slice(
  adminSource.indexOf("router.post('/pending-clients/:clientId/approve'"),
  adminSource.indexOf("router.post('/pending-clients/:clientId/reject'")
);
const rejectHandler = adminSource.slice(
  adminSource.indexOf("router.post('/pending-clients/:clientId/reject'"),
  adminSource.indexOf('module.exports = router;')
);

test('registration still creates PENDING_APPROVAL accounts', () => {
  assert.match(authSource, /status: 'PENDING_APPROVAL'/);
  assert.doesNotMatch(authSource, /status: 'ACTIVE'/);
});

test('registration notifies the configured admin inbox only after the account is created', () => {
  const createAt = authSource.indexOf('await User.create(');
  const notifyAt = authSource.indexOf("notifyAccount('registration-admin'");
  assert.ok(createAt > 0 && notifyAt > createAt, 'email must be queued after User.create');
  assert.match(authSource, /sendRegistrationPendingAdmin\(/);
  assert.match(authSource, /idempotencyKey: `admin-new-registration-\$\{user\._id\}`/);
  // Fire-and-forget: the response must not wait for the provider.
  assert.match(authSource, /void emailService\.notifyAccount\(/);
  // A failing send is caught locally, never returned to the customer.
  assert.match(authSource, /registration-admin failed/);
  // Recipient comes from the central Admin notification inbox helper, whose
  // default is info@goviralads.com and which never uses the admin login
  // identifier. The main-admin account is never queried for the recipient.
  const registerHandler = authSource.slice(0, authSource.indexOf("router.post('/login'"));
  assert.match(registerHandler, /emailService\.getAdminNotificationEmail\(\)/);
  assert.doesNotMatch(registerHandler, /process\.env\.ADMIN_EMAIL/);
  assert.doesNotMatch(registerHandler, /mainAdminIdentifier/);
  assert.match(emailServiceSource, /DEFAULT_ADMIN_NOTIFICATION_EMAIL = 'info@goviralads\.com'/);
  assert.match(emailServiceSource, /ADMIN_LOGIN_EMAIL = 'admin@goviralads\.com'/);
  assert.match(emailServiceSource, /process\.env\.ADMIN_EMAIL/);
  const notifyBlock = authSource.slice(notifyAt, notifyAt + 900);
  assert.doesNotMatch(notifyBlock, /return res\.status\(5/);
});

test('approve route keeps the pending guard before it can email', () => {
  const guardAt = approveHandler.indexOf("client.status !== 'PENDING_APPROVAL'");
  const sendAt = approveHandler.indexOf('sendAccountApproved(');
  assert.ok(guardAt > 0, 'approval must still require PENDING_APPROVAL');
  assert.ok(sendAt > guardAt, 'guard must run before the confirmation email');
  assert.match(approveHandler, /client\.status = 'ACTIVE';/);
  assert.match(approveHandler, /idempotencyKey: `account-approved-\$\{client\._id\}`/);
  assert.match(approveHandler, /void emailService\.notifyAccount\('account-approved'/);
});

test('reject route emails the customer without exposing internal notes', () => {
  const guardAt = rejectHandler.indexOf("client.status !== 'PENDING_APPROVAL'");
  const sendAt = rejectHandler.indexOf('sendAccountRejected(');
  assert.ok(guardAt > 0 && sendAt > guardAt);
  assert.match(rejectHandler, /idempotencyKey: `account-rejected-\$\{client\._id\}`/);
  assert.match(rejectHandler, /void emailService\.notifyAccount\('account-rejected'/);
  // The only data passed is the name and a public support address.
  const call = rejectHandler.slice(sendAt, sendAt + 420);
  assert.doesNotMatch(call, /reason|note|remark|internal|reviewedBy/i);
  // The support contact is independent of the signup notification recipient.
  assert.match(call, /process\.env\.SUPPORT_EMAIL/);
  assert.doesNotMatch(call, /process\.env\.ADMIN_EMAIL/);
  assert.match(call, /'admin@goviralads\.com'/);
});

test('approval and rejection do not await the provider', () => {
  for (const handler of [approveHandler, rejectHandler]) {
    assert.doesNotMatch(handler, /await emailService\.sendAccount/);
  }
  assert.match(authSource, /void emailService\.notifyAccount\(/);
});
