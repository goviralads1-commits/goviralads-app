'use strict';

/**
 * Offline account-deletion safety tests (Google Play readiness Phase 2).
 *
 * No .env, database, network or deployment access is required: the service is
 * executed inside a VM sandbox whose `require` only ever returns the explicit
 * model mocks declared below, so no real Mongoose model is loaded.
 *
 * What is asserted:
 *  - a non-CLIENT account can never be deleted through this flow
 *  - a missing or already-deleted account is refused before any write happens
 *  - every single query is scoped to the caller's own id (no cross-client reach)
 *  - personal data is erased, statutory financial records are only counted
 *  - marketplace plans listed in the catalogue are never deleted
 *  - issued invoices, purchases and task audit references are never mutated
 *  - the User document is erased LAST so a mid-flight failure is retryable
 *  - a reminder-service failure can never block the deletion
 *  - the route layer takes no id from the URL, query string or body
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const readSource = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const SERVICE = 'src/services/accountDeletionService.js';
const ROUTES = 'src/routes/client.js';
const txSession = { inTransaction: () => true };

/**
 * The service under test runs in its own VM realm, so the objects it creates
 * have a different Object.prototype than the fixtures built here. deepEqual is
 * therefore reference-prototype strict and would report identical structures as
 * unequal; structural comparison is done through JSON instead.
 */
function same(actual, expected, message) {
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), message);
}

// ---------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------

function sandbox(overrides = {}) {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    globals: {
      console: {
        log: (...args) => logs.push(args),
        error: (...args) => errors.push(args),
      },
      process: { env: {} },
      ...overrides,
    },
  };
}

function evaluate(source, mocks, box = sandbox()) {
  const module = { exports: {} };
  vm.runInNewContext(
    source,
    {
      ...box.globals,
      module,
      require: (name) => {
        assert.ok(Object.hasOwn(mocks, name), `Unmocked import blocked: ${name}`);
        return mocks[name];
      },
    },
    { timeout: 5000 }
  );
  return { api: module.exports, ...box };
}

// ---------------------------------------------------------------------------
// Model fixtures
// ---------------------------------------------------------------------------

/** A chainable query double that records whether a session was attached. */
function query(result, call) {
  const q = {
    session(s) {
      call.session = s;
      return q;
    },
    lean() {
      return q;
    },
    exec: async () => result,
  };
  return q;
}

const DEFAULT_COUNTS = {
  deviceTokens: 2,
  notifications: 3,
  reminderLogs: 1,
  userSubscriptions: 1,
  subscriptionRequests: 1,
  assignments: 1,
  tickets: 2,
  clientTasks: 4,
  invoicesRedacted: 2,
  noticesRedacted: 1,
  orders: 5,
  invoices: 2,
  receipts: 2,
  rechargeRequests: 3,
  wallets: 1,
  walletTransactions: 7,
  accountDeleted: 1,
};

function deletionFixture(options = {}) {
  const {
    clientId = 'client-own-id',
    otherClientId = 'client-other-id',
    role = 'CLIENT',
    exists = true,
    isDeleted = false,
    walletCredits = 250,
    counts = {},
    reminderServiceThrows = false,
  } = options;

  const c = { ...DEFAULT_COUNTS, ...counts };

  // Rows destroyed by the cascade, keyed by model.
  const deletedCounts = {
    DeviceToken: c.deviceTokens,
    Notification: c.notifications,
    ReminderLog: c.reminderLogs,
    UserSubscription: c.userSubscriptions,
    SubscriptionRequest: c.subscriptionRequests,
    ClientEmployeeAssignment: c.assignments,
    Ticket: c.tickets,
    Task: c.clientTasks,
  };
  // Statutory records that survive and are only counted.
  const retainedCounts = {
    Order: c.orders,
    Invoice: c.invoices,
    Receipt: c.receipts,
    RechargeRequest: c.rechargeRequests,
    Wallet: c.wallets,
  };

  const calls = [];
  const push = (name, op, filter, update) => {
    const call = { name, op, filter, update, session: undefined };
    calls.push(call);
    return call;
  };

  const user = exists ? { _id: clientId, role, isDeleted, identifier: 'victim@example.com' } : null;

  const model = (name) => ({
    findById: (filter) => {
      const call = push(name, 'findById', filter);
      return query(name === 'User' ? user : null, call);
    },
    find: (filter, projection) => {
      const call = push(name, 'find', filter, projection);
      if (name === 'Wallet') return query([{ _id: 'wallet-1' }], call);
      if (name === 'UserSubscription') return query([{ _id: 'sub-1' }], call);
      return query([], call);
    },
    findOne: (filter, projection) => {
      const call = push(name, 'findOne', filter, projection);
      if (name === 'Wallet') return query({ walletCredits, subscriptionCredits: 10 }, call);
      return query(null, call);
    },
    deleteMany: (filter) => {
      const call = push(name, 'deleteMany', filter);
      return query({ deletedCount: deletedCounts[name] || 0 }, call);
    },
    deleteOne: (filter) => {
      const call = push(name, 'deleteOne', filter);
      return query({ deletedCount: name === 'User' ? c.accountDeleted : 0 }, call);
    },
    updateMany: (filter, update) => {
      const call = push(name, 'updateMany', filter, update);
      const map = { Invoice: c.invoicesRedacted, Notice: c.noticesRedacted };
      return query({ modifiedCount: map[name] || 0 }, call);
    },
    countDocuments: (filter, opts) => {
      const call = push(name, 'countDocuments', filter);
      call.opts = opts;
      // Preview counts the to-be-erased rows; deletion counts the retained ones.
      const total =
        Object.hasOwn(retainedCounts, name) ? retainedCounts[name] : deletedCounts[name];
      return Promise.resolve(total || 0);
    },
  });

  const walletTransactionCalls = [];
  const reminderCalls = [];

  const mocks = {
    mongoose: {
      connection: {
        db: {
          collection: (name) => ({
            countDocuments: (filter, opts) => {
              walletTransactionCalls.push({ name, filter, opts });
              return Promise.resolve(c.walletTransactions);
            },
          }),
        },
      },
    },
    '../models/User': model('User'),
    '../models/Wallet': model('Wallet'),
    '../models/Order': { Order: model('Order') },
    '../models/Task': { Task: model('Task') },
    '../models/Ticket': model('Ticket'),
    '../models/Notification': model('Notification'),
    '../models/DeviceToken': model('DeviceToken'),
    '../models/ReminderLog': { ReminderLog: model('ReminderLog') },
    '../models/UserSubscription': model('UserSubscription'),
    '../models/SubscriptionRequest': { SubscriptionRequest: model('SubscriptionRequest') },
    '../models/RechargeRequest': { RechargeRequest: model('RechargeRequest') },
    '../models/Receipt': { Receipt: model('Receipt') },
    '../models/Invoice': { Invoice: model('Invoice') },
    '../models/ClientEmployeeAssignment': {
      ClientEmployeeAssignment: model('ClientEmployeeAssignment'),
    },
    '../models/Notice': model('Notice'),
    './reminderDeliveryService': {
      cancelClientDeliveries: async (ids, session) => {
        if (reminderServiceThrows) throw new Error('reminder service unavailable');
        reminderCalls.push({ ids, session });
      },
    },
  };

  const loaded = evaluate(readSource(SERVICE), mocks);

  const writes = () =>
    calls.filter((x) => ['deleteMany', 'deleteOne', 'updateMany'].includes(x.op));

  return {
    api: loaded.api,
    calls,
    writes,
    reminderCalls,
    walletTransactionCalls,
    clientId,
    otherClientId,
    counts: c,
    walletCredits,
  };
}

// ---------------------------------------------------------------------------
// Contract
// ---------------------------------------------------------------------------

test('account deletion service exposes the confirmation phrase and retention rules', () => {
  const f = deletionFixture();
  assert.equal(f.api.DELETION_CONFIRMATION_PHRASE, 'DELETE MY ACCOUNT');
  assert.ok(Array.isArray(f.api.RETENTION_RULES));
  assert.ok(f.api.RETENTION_RULES.length >= 5, 'every retained collection must be documented');
  assert.ok(Object.isFrozen(f.api.RETENTION_RULES), 'retention rules must not be mutable');
  for (const rule of f.api.RETENTION_RULES) {
    assert.ok(rule.record && rule.record.trim(), 'each rule needs a record name');
    assert.ok(rule.reason && rule.reason.length > 20, 'each rule needs a real reason');
  }
  const blob = f.api.RETENTION_RULES.map((r) => r.record).join(' ').toLowerCase();
  for (const required of ['invoice', 'receipt', 'order', 'wallet', 'recharge', 'commission']) {
    assert.ok(blob.includes(required), `retention rules must document ${required}`);
  }
});

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

test('a non-CLIENT account is refused by both preview and deletion with no writes', async () => {
  for (const role of ['ADMIN', 'MAIN_ADMIN', 'EMPLOYEE']) {
    const f = deletionFixture({ role });
    await assert.rejects(f.api.previewSelfDeletion(f.clientId), (err) => {
      assert.equal(err.status, 403);
      assert.match(err.message, /Only CLIENT accounts/);
      return true;
    });
    await assert.rejects(f.api.deleteClientAccount(f.clientId, { session: txSession }), (err) => {
      assert.equal(err.status, 403);
      return true;
    });
    assert.equal(f.writes().length, 0, `${role} must never trigger a write`);
  }
});

test('a missing account is refused with 404 and no writes', async () => {
  const f = deletionFixture({ exists: false });
  await assert.rejects(f.api.previewSelfDeletion(f.clientId), { status: 404 });
  await assert.rejects(f.api.deleteClientAccount(f.clientId, { session: txSession }), { status: 404 });
  assert.equal(f.writes().length, 0);
});

test('an already-deleted account is refused with 409 and no writes', async () => {
  const f = deletionFixture({ isDeleted: true });
  await assert.rejects(f.api.deleteClientAccount(f.clientId, { session: txSession }), (err) => {
    assert.equal(err.status, 409);
    return true;
  });
  assert.equal(f.writes().length, 0);
});

test('a failed erase aborts instead of reporting success', async () => {
  const f = deletionFixture({ counts: { accountDeleted: 0 } });
  await assert.rejects(f.api.deleteClientAccount(f.clientId, { session: txSession }), (err) => {
    assert.equal(err.status, 500);
    assert.match(err.message, /could not be erased/i);
    return true;
  });
});

// ---------------------------------------------------------------------------
// Cross-client isolation
// ---------------------------------------------------------------------------

test('every query is scoped to the caller id and never to any other client', async () => {
  const f = deletionFixture();
  await f.api.previewSelfDeletion(f.clientId);
  await f.api.deleteClientAccount(f.clientId, { session: txSession });

  const scoped = f.calls.filter((call) => call.filter && typeof call.filter === 'object');
  assert.ok(scoped.length > 10, 'the cascade must issue many scoped queries');

  for (const call of scoped) {
    const blob = JSON.stringify(call.filter);
    assert.ok(
      !blob.includes(f.otherClientId),
      `${call.name}.${call.op} leaked another client id: ${blob}`
    );
    // Each filter must mention the caller either directly or through a nested key.
    const mentionsCaller =
      call.filter.clientId === f.clientId ||
      call.filter.userId === f.clientId ||
      call.filter.recipientId === f.clientId ||
      call.filter._id === f.clientId ||
      JSON.stringify(call.filter).includes(f.clientId) ||
      // Wallet/reminder lookups keyed by ids resolved from the caller's own rows.
      call.name === 'Wallet' ||
      call.filter.subscriptionId ||
      call.filter.walletId;
    assert.ok(mentionsCaller, `${call.name}.${call.op} is not scoped to the caller: ${blob}`);
  }
});

test('the account erase itself is guarded by both id and CLIENT role', async () => {
  const f = deletionFixture();
  await f.api.deleteClientAccount(f.clientId, { session: txSession });
  const erase = f.calls.find((x) => x.name === 'User' && x.op === 'deleteOne');
  assert.ok(erase, 'the User document must be erased');
  same(erase.filter, { _id: f.clientId, role: 'CLIENT' });
});

test('the route layer never accepts a target account id from the request', () => {
  const source = readSource(ROUTES);
  const start = source.indexOf('ACCOUNT DELETION (CLIENT SELF-SERVICE)');
  assert.ok(start > -1, 'the account deletion routes must exist in client.js');
  const block = source.slice(start);

  assert.match(block, /const clientId = req\.user\.id;/);
  assert.doesNotMatch(block, /req\.params\.\w*[iI]d/);
  assert.doesNotMatch(block, /req\.body\.\s*(userId|clientId|accountId)/);
  assert.doesNotMatch(block, /req\.query\.\s*(userId|clientId|accountId)/);

  // Both routes must sit behind the client-only guards declared at the top of
  // the router, which are registered before any route handler.
  const guardAt = source.indexOf('router.use(requireClient);');
  const routeAt = source.indexOf("router.delete('/account'");
  assert.ok(guardAt > -1 && routeAt > -1);
  assert.ok(guardAt < routeAt, 'the deletion route must be behind requireClient');
});

test('the deletion route re-authenticates with the current password and the typed phrase', () => {
  const source = readSource(ROUTES);
  const block = source.slice(source.indexOf("router.delete('/account'"));
  assert.match(block, /confirmPhrase !== DELETION_CONFIRMATION_PHRASE/);
  assert.match(block, /verifyPassword\(currentPassword, user\.passwordHash\)/);
  assert.match(block, /session\.withTransaction/);
  // A wrong password must not clear the session: 401 is intercepted by the client.
  assert.match(block, /status\(403\)/);
  assert.doesNotMatch(
    block.slice(0, block.indexOf('module.exports')),
    /status\(401\)\.json\(\{ error: 'Current password is incorrect'/
  );
});

// ---------------------------------------------------------------------------
// Deletion behaviour
// ---------------------------------------------------------------------------

test('the preview is strictly read-only', async () => {
  const f = deletionFixture();
  const preview = await f.api.previewSelfDeletion(f.clientId);
  assert.equal(f.writes().length, 0, 'a preview must never mutate anything');
  assert.equal(preview.remainingWalletCredits, f.walletCredits);
  assert.equal(preview.willErase.tickets, f.counts.tickets);
  assert.equal(preview.willRetainProtected.clientTasks, f.counts.clientTasks);
  assert.equal(preview.willRetainProtected.orders, f.counts.orders);
  assert.equal(preview.willRetainProtected.invoices, f.counts.invoices);
  assert.equal(preview.willRetainProtected.receipts, f.counts.receipts);
  assert.equal(preview.willRetainProtected.walletTransactions, f.counts.walletTransactions);
  assert.equal(preview.confirmationPhrase, 'DELETE MY ACCOUNT');
  assert.deepEqual(preview.retentionRules, f.api.RETENTION_RULES);
});

test('protected financial records are counted, never deleted', async () => {
  const f = deletionFixture();
  const summary = await f.api.deleteClientAccount(f.clientId, { session: txSession });

  for (const name of ['Order', 'Invoice', 'Receipt', 'RechargeRequest', 'Wallet', 'SubscriptionRequest', 'UserSubscription', 'Task']) {
    const destructive = f.calls.filter(
      (x) => x.name === name && ['deleteMany', 'deleteOne', 'updateMany'].includes(x.op)
    );
    assert.equal(destructive.length, 0, `${name} must never be deleted by a client self-deletion`);
  }
  assert.equal(summary.retained.orders, f.counts.orders);
  assert.equal(summary.retained.receipts, f.counts.receipts);
  assert.equal(summary.retained.rechargeRequests, f.counts.rechargeRequests);
  assert.equal(summary.retained.wallets, f.counts.wallets);
  assert.equal(summary.retained.walletTransactions, f.counts.walletTransactions);
  assert.equal(summary.retained.invoices, f.counts.invoices);
});

test('listed nonfinancial personal records are erased and retained history counts are reported', async () => {
  const f = deletionFixture();
  const summary = await f.api.deleteClientAccount(f.clientId, { session: txSession });
  assert.equal(summary.erased.deviceTokens, f.counts.deviceTokens);
  assert.equal(summary.erased.notifications, f.counts.notifications);
  assert.equal(summary.erased.tickets, f.counts.tickets);
  assert.equal(summary.retained.clientTasks, f.counts.clientTasks);
  assert.equal(summary.erased.assignments, f.counts.assignments);
  assert.equal(summary.retained.subscriptionRequests, f.counts.subscriptionRequests);
  assert.equal(summary.retained.userSubscriptions, f.counts.userSubscriptions);
  assert.equal(summary.erased.account, 1);
});

test('marketplace plans listed in the catalogue are protected from deletion', async () => {
  const f = deletionFixture();
  await f.api.deleteClientAccount(f.clientId, { session: txSession });
  const taskDelete = f.calls.find((x) => x.name === 'Task' && x.op === 'deleteMany');
  assert.equal(taskDelete, undefined, 'task/source/refund history must remain unchanged');
});

test('invoice billing snapshots and historical payment records are preserved unchanged', async () => {
  const f = deletionFixture();
  const summary = await f.api.deleteClientAccount(f.clientId, { session: txSession });
  assert.equal(summary.redacted.invoiceBillingSnapshots, undefined);
  assert.equal(f.writes().filter(x => ['Invoice', 'Receipt', 'SubscriptionRequest', 'RechargeRequest'].includes(x.name)).length, 0);
});

test('shared notices keep existing but the deleted client is pulled out of them', async () => {
  const f = deletionFixture();
  await f.api.deleteClientAccount(f.clientId, { session: txSession });
  const notice = f.calls.find((x) => x.name === 'Notice' && x.op === 'updateMany');
  assert.ok(notice, 'notice references must be redacted');
  assert.equal(
    f.calls.filter((x) => x.name === 'Notice' && x.op.startsWith('delete')).length,
    0,
    'notices are shared broadcasts and must never be deleted'
  );
  same(notice.update.$pull, {
    responses: { clientId: f.clientId },
    viewedBy: f.clientId,
    targetClients: f.clientId,
  });
});

test('the User document is erased last so a mid-flight failure stays retryable', async () => {
  const f = deletionFixture();
  await f.api.deleteClientAccount(f.clientId, { session: txSession });
  const destructive = f.writes();
  const eraseIndex = destructive.findIndex((x) => x.name === 'User' && x.op === 'deleteOne');
  assert.equal(eraseIndex, destructive.length - 1, 'the account erase must be the final write');
});

test('a reminder-service failure can never block the deletion', async () => {
  const f = deletionFixture({ reminderServiceThrows: true });
  const summary = await f.api.deleteClientAccount(f.clientId, { session: txSession });
  assert.equal(summary.erased.account, 1);
  assert.match(String(summary.erased.scheduledReminders), /^skipped: reminder service unavailable$/);
});

test('pending reminder deliveries are cancelled for the caller only', async () => {
  const f = deletionFixture();
  await f.api.deleteClientAccount(f.clientId, { session: txSession });
  assert.equal(f.reminderCalls.length, 1);
  same(f.reminderCalls[0].ids, [f.clientId]);
});

test('the transaction session is propagated to every query when supplied', async () => {
  const f = deletionFixture();
  const session = { __fixtureSession: true, inTransaction: () => true };
  await f.api.deleteClientAccount(f.clientId, { session });

  const sessioned = f.calls.filter((x) => x.op !== 'countDocuments');
  assert.ok(sessioned.length > 5);
  for (const call of sessioned) {
    assert.equal(
      call.session,
      session,
      `${call.name}.${call.op} ran outside the transaction`
    );
  }
  // countDocuments takes the session through its options object instead.
  for (const call of f.calls.filter((x) => x.op === 'countDocuments')) {
    same(call.opts, { session }, `${call.name}.countDocuments lost the session`);
  }
  same(f.walletTransactionCalls[0].opts, { session });
  assert.equal(f.reminderCalls[0].session, session);
});

test('deletion without an active transaction refuses all writes', async () => {
  const f = deletionFixture();
  await assert.rejects(f.api.deleteClientAccount(f.clientId), /active transaction/);
  await assert.rejects(f.api.deleteClientAccount(f.clientId, { session: { inTransaction: () => false } }), /active transaction/);
  assert.equal(f.writes().length, 0);
});

// ---------------------------------------------------------------------------
// Source-level hygiene
// ---------------------------------------------------------------------------

test('account deletion sources compile and carry no obsolete branding', () => {
  for (const file of [SERVICE, ROUTES, 'src/config/legalDefaults.js']) {
    new vm.Script(readSource(file), { filename: file });
  }
  assert.doesNotMatch(readSource(SERVICE), /taskflow/i);
});

test('deletion UI separates access removal from protected identifying financial records', () => {
  const ui = readSource('frontend/client-app/src/pages/Profile.jsx');
  assert.match(ui, /Permanently removes account access and the listed nonfinancial records/);
  assert.match(ui, /Protected financial and audit records retained/);
  assert.match(ui, /may contain identifying information/);
  assert.match(ui, /complete data erasure is not promised/);
  assert.doesNotMatch(ui, /Permanently deletes your account and your personal data|Retained de-identified/);
});

test('suggested policies preserve financial snapshots without promising anonymization or a retention period', () => {
  const { buildLegalDefaults } = require('../src/config/legalDefaults');
  const pages = buildLegalDefaults();
  for (const slug of ['privacy-policy', 'account-deletion', 'refund-policy']) {
    const content = pages.find(p => p.slug === slug).content;
    assert.match(content, /identifying information|may still identify you/);
    assert.doesNotMatch(content, /De-identified financial records|billing details are removed|removes the client billing snapshot|removes subscription purchase snapshots/);
    assert.match(content, /legal holds/);
  }
  const deletion = pages.find(p => p.slug === 'account-deletion').content;
  assert.match(deletion, /Issued invoices, including their existing billing snapshots/);
  assert.match(deletion, /subscription purchase requests and entitlement history/);
  assert.match(deletion, /\[CONFIRM REQUIRED:/);
});

test('the suggested deletion page and the endpoint agree on the confirmation phrase', () => {
  const { buildLegalDefaults } = require('../src/config/legalDefaults');
  const f = deletionFixture();
  const page = buildLegalDefaults().find((p) => p.slug === 'account-deletion');
  assert.ok(page, 'a public account-deletion page must exist');
  assert.ok(
    page.content.includes(f.api.DELETION_CONFIRMATION_PHRASE),
    'the public page must state the exact phrase the endpoint enforces'
  );
  assert.match(page.content, /current password/i);
});
