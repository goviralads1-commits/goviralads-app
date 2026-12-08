'use strict';

// Offline tests for the order-rejection email body. The service is loaded with
// stubbed models/email transport, so no .env, network or database is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

let resolveSend = null;

function nextSend() {
  return new Promise(resolve => { resolveSend = resolve; });
}

const emailService = {
  isConfigured: () => true,
  isValidEmail: value => typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
  send: async payload => {
    if (resolveSend) {
      const resolve = resolveSend;
      resolveSend = null;
      resolve(payload);
    }
    return { success: true, messageId: 'test-message' };
  },
};

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === '../models/Notification') return { create: async data => ({ ...data, _id: 'test-notification' }) };
  if (request === '../models/User') {
    return {
      findById: () => ({
        select: () => ({
          exec: async () => ({ email: 'client@example.com' }),
        }),
      }),
    };
  }
  if (request === './emailService') return emailService;
  if (request === './pushNotificationService') return { sendToUser: async () => ({}) };
  return originalLoad.call(this, request, parent, isMain);
};

// The template logs every step; keep the test output readable.
console.log = () => {};

const { createNotification } = require('../src/services/notificationService');

async function rejectedOrderEmail(emailData) {
  const sent = nextSend();
  await createNotification({
    recipientId: 'a'.repeat(24),
    type: 'ORDER_REJECTED',
    title: 'Order Rejected',
    message: 'Order rejected',
    notifyByEmail: true,
    emailData,
    emailIdempotencyKey: 'order-rejected-test',
  });
  return Promise.race([
    sent,
    new Promise((_, reject) => setTimeout(() => reject(new Error('email was not sent')), 2000)),
  ]);
}

const walletRejection = (overrides = {}) => ({
  paymentMethod: 'WALLET',
  orderNumber: 'ORD-EMAIL-1',
  planNames: 'Starter Plan',
  amount: 1000,
  subscriptionCredits: 0,
  walletCredits: 0,
  requiresManualAdjustment: false,
  ...overrides,
});

test('manual-adjustment rejection states credits were not refunded and need review', async () => {
  const email = await rejectedOrderEmail(walletRejection({
    subscriptionCredits: 300,
    walletCredits: 0,
    requiresManualAdjustment: true,
  }));

  assert.equal(email.to, 'client@example.com');
  assert.match(email.html, /No credits have been refunded yet/);
  assert.match(email.html, /requires manual review and adjustment/);
  assert.doesNotMatch(email.html, /have been returned/i);
  assert.doesNotMatch(email.html, /returned to (their original sources|your wallet)/i);
  assert.doesNotMatch(email.html, /credits refunded/i);
});

test('successful automatic refund keeps the exact source-wise wording', async () => {
  const email = await rejectedOrderEmail(walletRejection({
    subscriptionCredits: 300,
    walletCredits: 700,
    requiresManualAdjustment: false,
    refundCompleted: true,
  }));

  assert.match(
    email.html,
    /300 subscription credits and 700 wallet credits have been returned to their original sources\./,
  );
  assert.doesNotMatch(email.html, /No credits have been refunded yet/);
  assert.doesNotMatch(email.html, /manual review and adjustment/);
});

test('successful wallet-only refund keeps the existing wording', async () => {
  const email = await rejectedOrderEmail(walletRejection({
    subscriptionCredits: 0,
    walletCredits: 1000,
    requiresManualAdjustment: false,
    refundCompleted: true,
  }));

  assert.match(
    email.html,
    /0 subscription credits and 1000 wallet credits have been returned to their original sources\./,
  );
  assert.doesNotMatch(email.html, /No credits have been refunded yet/);
});

test('order rejection passes the manual-adjustment flag into the email payload', () => {
  const adminSource = fs.readFileSync(path.join(__dirname, '../src/routes/admin.js'), 'utf8');
  const key = adminSource.indexOf('emailIdempotencyKey: `order-rejected-${order._id}`');
  assert.ok(key >= 0, 'order rejection email call not found');
  const payloadStart = adminSource.lastIndexOf('emailData: {', key);
  assert.ok(payloadStart >= 0, 'order rejection emailData not found');
  assert.match(adminSource.slice(payloadStart, key), /requiresManualAdjustment,/);
  assert.match(adminSource.slice(payloadStart, key), /refundCompleted: Boolean\(refundTx\)/);
  assert.match(adminSource.slice(payloadStart, key), /manualAdjustmentReason:/);
});

test('zero charge and recorded 0/0 never claim a refund occurred', async () => {
  const email = await rejectedOrderEmail(walletRejection({ amount: 0 }));
  assert.match(email.html, /No credits were deducted.*no refund was issued/);
  assert.doesNotMatch(email.html, /have been returned|credits refunded/);
});

test('recorded inconsistent splits are not described as missing', async () => {
  for (const subscriptionCredits of [0, 300]) {
    const email = await rejectedOrderEmail(walletRejection({ subscriptionCredits,
      requiresManualAdjustment: true, manualAdjustmentReason: 'SPLIT_INCONSISTENT' }));
    assert.match(email.html, /recorded credit split does not match the order total/);
    assert.match(email.html, /requires manual review and adjustment/);
    assert.doesNotMatch(email.html, /not recorded|not fully recorded|have been returned/);
  }
});

test('missing or partial split requires review without an automatic refund promise', async () => {
  const email = await rejectedOrderEmail(walletRejection({ subscriptionCredits: 300,
    requiresManualAdjustment: true, manualAdjustmentReason: 'SPLIT_NOT_RECORDED' }));
  assert.match(email.html, /not fully recorded/);
  assert.match(email.html, /requires manual review and adjustment/);
  assert.doesNotMatch(email.html, /have been returned/);
});

test('split amounts alone never prove refund completion', async () => {
  for (const refundCompleted of [undefined, false]) {
    const email = await rejectedOrderEmail(walletRejection({ subscriptionCredits: 300, walletCredits: 700, refundCompleted }));
    assert.match(email.html, /No automatic refund is confirmed/);
    assert.doesNotMatch(email.html, /have been returned|credits refunded/);
  }
});

test('UPI rejection wording is unchanged regardless of wallet-only refund flags', async () => {
  const email = await rejectedOrderEmail(walletRejection({ paymentMethod: 'UPI',
    requiresManualAdjustment: true, manualAdjustmentReason: 'SPLIT_INCONSISTENT', refundCompleted: true }));
  assert.match(email.html, /No credits were deducted for this order, so no wallet refund applies/);
  assert.match(email.html, /if you believe a payment was debited from your bank account, please contact support/);
  assert.doesNotMatch(email.html, /have been returned|credits refunded|split does not match/);
});
