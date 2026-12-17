'use strict';

// Offline checks for the central Admin notification inbox. The real email
// service runs against a fake Resend client; models are stubbed. No network
// call is made and no real address receives a message.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const emailPath = path.join(ROOT, 'src/services/emailService.js');
const notificationPath = path.join(ROOT, 'src/services/notificationService.js');
const schedulerPath = path.join(ROOT, 'src/services/reminderScheduler.js');

const ENV_KEYS = ['RESEND_API_KEY', 'EMAIL_FROM', 'EMAIL_FROM_NAME', 'ADMIN_EMAIL', 'ADMIN_URL', 'CLIENT_URL', 'NODE_ENV'];
const savedEnv = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

function resetEnv(overrides = {}) {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  process.env.RESEND_API_KEY = 're_test_key_not_real';
  process.env.EMAIL_FROM = 'noreply@goviralads.com';
  process.env.EMAIL_FROM_NAME = 'Go Viral Ads';
  process.env.CLIENT_URL = 'https://goviralads.com';
  process.env.ADMIN_URL = 'https://admin.goviralads.com';
  delete process.env.ADMIN_EMAIL;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test.after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

const originalLoad = Module._load;
const originalLog = console.log;
const originalError = console.error;

function loadWithFakeResend() {
  const sent = [];
  class FakeResend {
    constructor() {
      this.emails = {
        send: async (payload, options) => {
          sent.push({ payload, options });
          return { data: { id: `msg_${sent.length}` }, error: null };
        },
      };
    }
  }
  Module._load = function patched(request, parent, isMain) {
    if (request === 'resend') return { Resend: FakeResend };
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[emailPath];
  const emailService = require(emailPath);
  Module._load = originalLoad;
  return { emailService, sent };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return predicate();
}

function loadNotificationService(users) {
  const Notification = { create: async (data) => ({ ...data, _id: 'notif-1' }) };
  const User = {
    findById: (id) => ({
      select: () => ({ exec: async () => users[id] || null }),
    }),
  };
  const pushNotificationService = { sendToUser: async () => ({}) };
  Module._load = function patched(request, parent, isMain) {
    if (parent && path.resolve(parent.filename) === notificationPath) {
      if (request === '../models/Notification') return Notification;
      if (request === '../models/User') return User;
      if (request === './pushNotificationService') return pushNotificationService;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[notificationPath];
    const service = require(notificationPath);
    return service;
  } finally {
    Module._load = originalLoad;
  }
}

test('central Admin inbox defaults to info@goviralads.com and rejects the admin login address', () => {
  resetEnv();
  const { emailService } = loadWithFakeResend();
  assert.equal(emailService.getAdminNotificationEmail(), 'info@goviralads.com');

  for (const value of ['', '   ', 'not-an-email', 'admin@goviralads.com', 'ADMIN@GOVIRALADS.COM']) {
    resetEnv({ ADMIN_EMAIL: value });
    assert.equal(emailService.getAdminNotificationEmail(), 'info@goviralads.com', `value: ${value}`);
  }

  resetEnv({ ADMIN_EMAIL: 'owner@example.invalid' });
  assert.equal(emailService.getAdminNotificationEmail(), 'owner@example.invalid');
});

const ADMIN_TYPES = [
  { type: 'RECHARGE_REQUEST_SUBMITTED', extra: { title: 'New Recharge Request', message: 'Client submitted a recharge request.' } },
  { type: 'TASK_PURCHASED', extra: { title: 'New Task Purchased', message: 'Client purchased a task.' } },
  {
    type: 'NEW_ORDER',
    extra: {
      title: 'UPI Payment Attempt',
      message: 'Awaiting verification.',
      emailData: { clientName: 'Client', planNames: 'Starter', orderNumber: 'ORD-1', amount: 500, paymentReference: 'REF-1' },
    },
  },
  { type: 'NOTICE_RESPONSE', extra: { title: 'Client Response Received', message: 'Client responded.', metadata: { response: 'Yes', noticeTitle: 'Notice' } } },
  { type: 'SUBSCRIPTION_REQUEST_SUBMITTED', extra: { title: 'New Subscription Request', message: 'Client requested a subscription.' } },
];

test('every Admin notification type emails info@goviralads.com instead of the admin account', async () => {
  resetEnv();
  console.log = () => {};
  console.error = () => {};
  try {
    const { emailService, sent } = loadWithFakeResend();
    const adminUser = { _id: 'admin-record', email: 'admin@goviralads.com', identifier: 'admin@goviralads.com', role: 'ADMIN' };
    const service = loadNotificationService({ 'admin-record': adminUser });
    assert.equal(service.NOTIFICATION_TYPES.NEW_ORDER, 'NEW_ORDER');

    for (const scenario of ADMIN_TYPES) {
      sent.length = 0;
      await service.createNotification({
        recipientId: 'admin-record',
        type: scenario.type,
        title: scenario.extra.title,
        message: scenario.extra.message,
        relatedEntity: { entityType: 'ORDER', entityId: 'entity-1' },
        metadata: scenario.extra.metadata,
        emailData: scenario.extra.emailData,
        notifyByEmail: true,
      });
      assert.equal(await waitFor(() => sent.length === 1), true, `${scenario.type} should send one email`);
      assert.deepEqual(sent[0].payload.to, ['info@goviralads.com'], `${scenario.type} recipient`);
    }
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

test('Admin-role recipients always use the central inbox, including TASK_MESSAGE', async () => {
  resetEnv();
  console.log = () => {};
  console.error = () => {};
  try {
    const { sent } = loadWithFakeResend();
    const service = loadNotificationService({
      'admin-record': { email: 'admin@goviralads.com', identifier: 'admin@goviralads.com', role: 'ADMIN' },
    });

    await service.createNotification({
      recipientId: 'admin-record',
      type: 'TASK_MESSAGE',
      title: 'New message on task',
      message: 'Client replied',
      taskUrl: 'https://admin.goviralads.com/tasks/task-1?scrollToChat=true',
      notifyByEmail: true,
    });
    assert.equal(await waitFor(() => sent.length === 1), true);
    assert.deepEqual(sent[0].payload.to, ['info@goviralads.com']);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

test('client-facing notification emails still go to the client account', async () => {
  resetEnv();
  console.log = () => {};
  console.error = () => {};
  try {
    const { sent } = loadWithFakeResend();
    const service = loadNotificationService({
      'client-record': { email: 'client@example.com', identifier: 'client@example.com', role: 'CLIENT' },
    });

    await service.createNotification({
      recipientId: 'client-record',
      type: 'TASK_MESSAGE',
      title: 'New message on task',
      message: 'Admin replied',
      taskUrl: 'https://goviralads.com/tasks/task-1',
      notifyByEmail: true,
    });
    assert.equal(await waitFor(() => sent.length === 1), true);
    assert.deepEqual(sent[0].payload.to, ['client@example.com']);

    sent.length = 0;
    await service.createNotification({
      recipientId: 'client-record',
      type: 'RECHARGE_APPROVED',
      title: 'Recharge Approved',
      message: 'Your recharge request has been approved.',
      notifyByEmail: true,
    });
    assert.equal(await waitFor(() => sent.length === 1), true);
    assert.deepEqual(sent[0].payload.to, ['client@example.com']);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});

test('admin ticket reply email goes to the central inbox while client replies are unchanged', async () => {
  resetEnv();
  console.log = () => {};
  console.error = () => {};
  try {
    const { sent } = loadWithFakeResend();
    const fakeUser = {
      findById: async (id) => (id === 'client-1' ? { identifier: 'client@example.com' } : null),
      findOne: async () => ({ identifier: 'admin@goviralads.com', role: 'ADMIN' }),
    };
    Module._load = function patched(request, parent, isMain) {
      if (parent && path.resolve(parent.filename) === schedulerPath) {
        if (request === 'node-cron') return { schedule: () => ({}) };
        if (request === '../models/Task') return { Task: {} };
        if (request === '../models/User') return fakeUser;
        if (request === '../models/Ticket') return {};
        if (request === '../models/Notification') return {};
        if (request === './notificationService') return { ENTITY_TYPES: {} };
        if (request === './reminderDeliveryService') return { deliverReminder: async () => ({}) };
        if (request === './reminderService') return { getTaskReminderRecipients: async () => [], processTaskReminder: async () => {} };
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    let scheduler;
    try {
      delete require.cache[schedulerPath];
      scheduler = require(schedulerPath);
    } finally {
      Module._load = originalLoad;
    }

    const ticket = { ticketNumber: 'T-100', subject: 'Help', clientId: 'client-1', _id: 'ticket-1' };

    await scheduler.sendTicketReplyEmail(ticket, 'Client wrote back', 'ADMIN');
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].payload.to, ['info@goviralads.com']);
    assert.match(sent[0].payload.subject, /Client Reply on Ticket #T-100/);

    sent.length = 0;
    await scheduler.sendTicketReplyEmail(ticket, 'Admin replied', 'CLIENT');
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].payload.to, ['client@example.com']);
    assert.match(sent[0].payload.subject, /Reply to Ticket #T-100/);
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
});
