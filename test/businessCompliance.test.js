'use strict';
// Offline only: schema validation plus real handlers with in-memory doubles.
// No application startup, .env, database connection, payment or notification delivery.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const mongoose = require('mongoose');
const commerce = require('../src/utils/planCommerce');
const finance = require('../src/services/orderFinanceService');
const publication = require('../src/services/contentPublicationService');
const { Task } = require('../src/models/Task');
const Settings = require('../src/models/Settings');
const LegalPage = require('../src/models/LegalPage');
const CreditPlan = require('../src/models/CreditPlan');
const { Order } = require('../src/models/Order');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));
const actor = 'a'.repeat(24), planId = 'b'.repeat(24);
const silent = { log() {}, error() {}, warn() {} };
const query = value => ({ select() { return this; }, lean() { return this; }, populate() { return this; }, session() { return this; }, sort() { return this; }, limit() { return this; }, exec: async () => value, then: (yes, no) => Promise.resolve(value).then(yes, no) });
const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } });
function evaluate(file, mocks) {
  const module = { exports: {} };
  vm.runInNewContext(read(file), { module, exports: module.exports, console: silent, URL, require(name) {
    assert.ok(Object.hasOwn(mocks, name), `Unmocked import: ${name}`);
    return mocks[name];
  } }, { filename: file });
  return module.exports;
}
function extractHandler(file, method, route, mocks) {
  const source = read(file), start = source.indexOf(`router.${method}('${route}',`);
  assert.ok(start >= 0);
  const end = source.indexOf('\n});', start);
  let handler;
  vm.runInNewContext(source.slice(start, end + 4), { console: silent, router: { [method]: (_route, fn) => { handler = fn; } }, ...mocks });
  return handler;
}
function functionFromClient(name, nextMarker, mocks) {
  const source = read('src/routes/client.js');
  const start = source.indexOf(`async function ${name}(`);
  assert.ok(start >= 0);
  return vm.runInNewContext(`${source.slice(start, source.indexOf(nextMarker, start))}\n${name}`, { ...mocks });
}
function memoryModel(Model, initial) {
  let state = new Model({ ...initial, updatedAt: new Date(1000) }).toObject();
  const writes = [];
  const Stored = function(values) { return new Model(values); };
  Stored.findOne = () => query(new Model(state));
  Stored.findOneAndUpdate = (filter, update) => {
    writes.push({ filter, update });
    const matches = +filter.updatedAt === +state.updatedAt && (!filter['contentDraft.revision'] || filter['contentDraft.revision'] === state.contentDraft?.revision);
    if (!matches) return query(null);
    state = { ...state, ...update.$set, updatedAt: new Date(+state.updatedAt + 1) };
    return query(new Model(state));
  };
  return { Stored, writes, state: () => state };
}
// Focused final-pass doubles: no DB connection, configuration writes or delivery.
function billingFixture(options = {}) {
  const state = { seq: 0, invoices: [], receipts: [], sessions: [] };
  const config = { currencyCode: 'INR', currencySymbol: '₹', gstEnabled: false, taxPercentage: 18,
    companyName: 'Frozen issuer', companyState: 'Delhi', defaultClientInvoiceDownload: true,
    defaultClientReceiptDownload: true, ...options.config };
  const client = { billing: options.billing || {}, profile: { name: 'Frozen client' } };
  const scoped = value => {
    const q = query(value);
    q.session = session => { state.sessions.push(session); return q; };
    return q;
  };
  const service = evaluate('src/services/billingService.js', {
    '../models/Invoice': { INVOICE_TYPE: { RECHARGE: 'RECHARGE', SUBSCRIPTION: 'SUBSCRIPTION', ORDER: 'ORDER' },
      INVOICE_STATUS: { FINALIZED: 'FINALIZED' }, Invoice: {
        findOne: () => scoped(options.existing || null),
        create: async (data, opts) => {
          if (options.failInvoice) throw options.failInvoice;
          if (Array.isArray(data)) { state.sessions.push(opts.session); state.invoices.push(...data); return data; }
          state.invoices.push(data); return data;
        },
      } },
    '../models/Receipt': { RECEIPT_STATUS: { GENERATED: 'GENERATED' }, Receipt: { create: async data => { state.receipts.push(data); return data; } } },
    '../models/BillingConfig': { getConfig: async () => config, findOne: () => { if (options.failRead) throw options.failRead; return scoped(config); },
      findOneAndUpdate: async (_filter, _update, opts) => {
        state.seq++; if (opts.session) state.sessions.push(opts.session);
        return { invoicePrefix: 'TEST', receiptPrefix: 'TEST-R', currentInvoiceSeq: state.seq, currentReceiptSeq: state.seq };
      } },
    '../models/User': { findById: () => scoped(client) },
  });
  return { service, state, config };
}
const billingPurchase = () => ({ _id: planId, clientId: actor, status: 'APPROVED', amount: 100,
  finalPrice: 100, paymentMethod: 'UPI', paymentReference: 'UTR', transactionId: 'UTR' });
const billingLedger = type => ({ _id: actor, referenceId: planId, type, amount: type === 'SUBSCRIPTION_PURCHASE' ? -100 : 100 });
const billingOrder = () => ({ _id: planId, clientId: actor, orderId: 'ORDER-TEST', paymentMethod: 'UPI',
  orderStatus: 'APPROVED', paymentStatus: 'PAID', approvedAt: new Date(), paymentReference: 'UTR', totalAmount: 100,
  items: [{ planTitle: 'Service', quantity: 2, unitPrice: 50, totalPrice: 100 }] });

for (const method of ['UPI', null]) {
  test(`final billing: unconfirmed zero-tax treatment stays blocked for payment method ${method}`, async () => {
    for (const options of [{}, { config: { gstEnabled: true } },
      { config: { gstEnabled: true, taxPercentage: 0 }, billing: { gstNumber: 'TEST-ONLY', state: 'Delhi' } }]) {
      const { service, state } = billingFixture(options);
      assert.equal(await service.createInvoiceForRecharge({ ...billingPurchase(), paymentMethod: method }, billingLedger('RECHARGE_APPROVED'), actor), null);
      assert.equal(await service.createInvoiceForOrder(billingOrder(), actor), null);
      await assert.rejects(service.createInvoiceForSubscription(billingPurchase(), billingLedger('SUBSCRIPTION_PURCHASE'), actor, { inTransaction: () => true }), /tax treatment is unconfirmed/);
      assert.equal(state.seq, 0); assert.equal(state.invoices.length, 0);
    }
  });
}
test('final billing: tax above recorded payment is held without numbering or document writes', async () => {
  for (const stateName of ['Delhi', 'Kerala', '']) {
    const { service, state } = billingFixture({ config: { gstEnabled: true }, billing: { gstNumber: 'TEST-ONLY', state: stateName } });
    assert.equal(await service.createInvoiceForRecharge(billingPurchase(), billingLedger('RECHARGE_APPROVED'), actor), null);
    assert.equal(await service.createInvoiceForOrder(billingOrder(), actor), null);
    await assert.rejects(service.createInvoiceForSubscription(billingPurchase(), billingLedger('SUBSCRIPTION_PURCHASE'), actor, { inTransaction: () => true }), /differs from recorded payment/);
    assert.equal(state.seq, 0); assert.equal(state.invoices.length, 0);
  }
});
test('final billing: malformed payment, wrong ledger, currency and method conflicts are held', async () => {
  for (const value of [undefined, null, '', '100', NaN, Infinity, -1, 100.001]) {
    const { service, state } = billingFixture();
    assert.equal(await service.createInvoiceForRecharge({ ...billingPurchase(), amount: value }, billingLedger('RECHARGE_APPROVED'), actor), null);
    await assert.rejects(service.createInvoiceForSubscription({ ...billingPurchase(), finalPrice: value }, billingLedger('SUBSCRIPTION_PURCHASE'), actor, { inTransaction: () => true }));
    assert.equal(state.seq, 0);
  }
  for (const ledger of [null, { ...billingLedger('RECHARGE_APPROVED'), amount: 99 }, { ...billingLedger('RECHARGE_APPROVED'), referenceId: actor }, billingLedger('SUBSCRIPTION_PURCHASE')]) {
    const { service } = billingFixture();
    assert.equal(await service.createInvoiceForRecharge(billingPurchase(), ledger, actor), null);
  }
  for (const request of [{ ...billingPurchase(), status: 'PENDING' }, { ...billingPurchase(), paymentMethod: 'Wallet' }, { ...billingPurchase(), intentId: actor, paymentMethod: 'Cash' }]) {
    assert.equal(await billingFixture().service.createInvoiceForRecharge(request, billingLedger('RECHARGE_APPROVED'), actor), null);
  }
  assert.equal(await billingFixture({ config: { currencyCode: 'USD' } }).service.createInvoiceForRecharge(billingPurchase(), billingLedger('RECHARGE_APPROVED'), actor), null);
});
test('final billing: UPI order reconciles item prices and never converts credits into INR', async () => {
  const { service, state } = billingFixture();
  assert.equal(await service.createInvoiceForOrder(billingOrder(), actor), null);
  for (const changes of [{ paymentMethod: 'WALLET' }, { paymentStatus: 'PENDING' }, { approvedAt: null }, { totalAmount: 101 },
    { items: [{ quantity: 2, unitPrice: 50, totalPrice: 99 }] }, { items: [{ quantity: 0, unitPrice: 50, totalPrice: 100 }] }]) {
    assert.equal(await service.createInvoiceForOrder({ ...billingOrder(), ...changes }, actor), null);
  }
  assert.equal(state.invoices.length, 0); assert.equal(state.seq, 0);
});
test('final billing: subscription billing hold uses one active session and refuses historical reuse', async () => {
  const session = { inTransaction: () => true }, fixture = billingFixture();
  await assert.rejects(fixture.service.createInvoiceForSubscription(billingPurchase(), billingLedger('SUBSCRIPTION_PURCHASE'), actor, session), /tax treatment is unconfirmed/);
  assert.equal(fixture.state.seq, 0); assert.equal(fixture.state.invoices.length, 0);
  assert.equal(fixture.state.sessions.length, 3); assert.ok(fixture.state.sessions.every(s => s === session));
  await assert.rejects(fixture.service.createInvoiceForSubscription(billingPurchase(), null, actor), /approval transaction/);
  const old = { invoiceNumber: 'HISTORICAL', totalAmount: 118 }, held = billingFixture({ existing: old });
  await assert.rejects(held.service.createInvoiceForSubscription(billingPurchase(), billingLedger('SUBSCRIPTION_PURCHASE'), actor, session), /historical reconciliation/);
  assert.equal(held.state.seq, 0); assert.deepEqual(old, { invoiceNumber: 'HISTORICAL', totalAmount: 118 });
  const transient = Object.assign(new Error('retry'), { errorLabels: ['TransientTransactionError'] });
  await assert.rejects(billingFixture({ failRead: transient }).service.createInvoiceForSubscription(billingPurchase(), billingLedger('SUBSCRIPTION_PURCHASE'), actor, session), error => error === transient);
});
test('final billing: receipt preserves zero, reconciles the debit, and fabricates no invoice sources', async () => {
  const { service, state } = billingFixture();
  const task = { _id: planId, clientId: actor, creditsUsed: 0, creditCost: 100, title: 'Zero debit' };
  const ledger = { _id: actor, type: 'TASK_ASSIGNED', referenceId: planId, amount: 0 };
  const receipt = await service.createReceiptForTaskPurchase(task, ledger, actor);
  assert.equal(receipt.creditsUsed, 0); assert.equal(receipt.billingVersion, 1); assert.equal(receipt.rechargeInvoiceIds.length, 0);
  assert.equal(await service.createReceiptForTaskPurchase(task, { ...ledger, amount: -100 }, actor), null);
  assert.equal(state.receipts.length, 1);
});
test('final billing: unrelated invoices omit sparse subscription key, historical explicit null stays intact', () => {
  const { Invoice } = require('../src/models/Invoice');
  const invoice = new Invoice({ invoiceNumber: 'TEST', clientId: actor, amount: 100 });
  assert.equal(Object.hasOwn(invoice.toObject(), 'subscriptionRequestId'), false);
  assert.equal(invoice.billingVersion, undefined);
  assert.equal(Invoice.hydrate({ _id: planId, subscriptionRequestId: null }).subscriptionRequestId, null);
  assert.ok(Invoice.schema.indexes().some(([key, opts]) => key.subscriptionRequestId === 1 && opts.unique && opts.sparse));
});
test('final billing: payment label edits fail before any existing invoice update', async () => {
  await assert.rejects(billingFixture().service.updateInvoice(planId, { paymentMethod: 'Wallet' }), /original payment evidence/);
});
for (const failure of ['tax', 'zero-tax', 'invoice', 'commit', 'historical', 'none']) {
  test(`final billing: subscription handler atomic outcome ${failure} (writer double for post-validation cases)`, async () => {
    const fixture = billingFixture({ config: { gstEnabled: failure === 'tax' }, billing: { gstNumber: 'TEST-ONLY', state: 'Delhi' },
      failInvoice: failure === 'invoice' ? new Error('synthetic write failure') : null,
      existing: failure === 'historical' ? { invoiceNumber: 'OLD' } : null });
    let request = { ...billingPurchase(), status: 'PENDING', creditPool: 'WALLET', totalCredits: 125, planName: 'Snapshot' };
    let wallet = { _id: planId, walletCredits: 10, subscriptionCredits: 20 }, active = false, ended = false;
    const ledgers = [], lots = [], notifications = [];
    const session = { inTransaction: () => active, endSession: async () => { ended = true; }, withTransaction: async work => {
      const before = { request: { ...request }, wallet: { ...wallet } };
      active = true;
      try { await work(); if (failure === 'commit') throw new Error('synthetic commit failure'); }
      catch (error) {
        request = before.request; wallet = before.wallet; ledgers.length = 0; lots.length = 0;
        fixture.state.invoices.length = 0; fixture.state.seq = 0; throw error;
      } finally { active = false; }
    } };
    // Exercise rollback/commit mechanics independently of the tax hold. This
    // synthetic document writer is a test double, not a production bypass.
    const writer = ['invoice', 'commit', 'none'].includes(failure) ? {
      createInvoiceForSubscription: async (approved, ledger, _admin, s) => {
        assert.equal(s, session); assert.equal(active, true); assert.equal(approved.status, 'APPROVED');
        fixture.state.seq++;
        if (failure === 'invoice') throw new Error('synthetic write failure');
        const invoice = { invoiceNumber: 'TEST', transactionId: ledger._id };
        fixture.state.invoices.push(invoice); return invoice;
      },
    } : fixture.service;
    const handler = extractHandler('src/routes/admin.js', 'post', '/subscription-requests/:id/approve', {
      User: { findById: () => query({ role: 'ADMIN' }), findOne: () => query({ role: 'CLIENT' }) },
      SUBSCRIPTION_REQUEST_STATUS: { PENDING: 'PENDING', APPROVED: 'APPROVED' },
      SubscriptionRequest: { findById: () => query(request), findOneAndUpdate: (_filter, update, options) => {
        assert.equal(options.session, session); Object.assign(request, update.$set); return query(request);
      } },
      Wallet: { findOne: () => query(wallet), findByIdAndUpdate: async (_id, update, options) => {
        assert.equal(options.session, session); wallet.walletCredits += update.$inc.walletCredits; return wallet;
      } },
      WalletTransaction: { create: async (rows, options) => { assert.equal(options.session, session); const saved = rows.map(row => ({ ...row, _id: actor })); ledgers.push(...saved); return saved; } },
      creditLots: { managed: s => ({ session: s }), issuePurchase: async data => { assert.equal(data.session, session); lots.push(data); } },
      billingService: writer, resolveApprovedCreditPlanCommission: () => null, createNotification: async data => notifications.push(data),
      require: name => {
        if (name === 'mongoose') return { startSession: async () => session };
        if (name === '../models/ReminderLog') return { ReminderLog: {}, REMINDER_STATUS: {} };
        assert.fail(`Unexpected import ${name}`);
      },
    });
    const input = { user: { id: actor }, params: { id: planId } }, res = response(); await handler(input, res);
    assert.equal(ended, true);
    if (failure === 'none') {
      assert.equal(res.code, 200); assert.equal(wallet.walletCredits, 135); assert.equal(request.status, 'APPROVED');
      assert.equal(fixture.state.invoices.length, 1); assert.equal(fixture.state.invoices[0].transactionId, ledgers[0]._id);
      assert.equal(lots.length, 1); assert.equal(notifications.length, 1);
      const repeat = response(); await handler(input, repeat); assert.equal(repeat.code, 400); assert.equal(fixture.state.invoices.length, 1);
    } else {
      assert.equal(res.code, ['tax', 'zero-tax', 'historical'].includes(failure) ? 409 : 500);
      if (res.code === 409) assert.match(res.body.error, /Approval remains pending; no credits were granted/);
      assert.equal(request.status, 'PENDING'); assert.equal(wallet.walletCredits, 10); assert.equal(wallet.subscriptionCredits, 20);
      for (const rows of [ledgers, lots, fixture.state.invoices, notifications]) assert.equal(rows.length, 0);
      assert.equal(fixture.state.seq, 0);
    }
  });
}
function pdfFixture() {
  const text = [], calls = { config: 0, settings: 0 };
  function PDFDocument() {
    const events = {}, target = { y: 50 }; let doc;
    doc = new Proxy(target, { get(object, key) {
      if (key in object) return object[key];
      if (key === 'on') return (event, callback) => { events[event] = callback; return doc; };
      if (key === 'text') return value => { text.push(String(value)); return doc; };
      if (key === 'end') return () => events.end();
      return () => doc;
    } });
    return doc;
  }
  const module = { exports: {} }, mocks = { pdfkit: PDFDocument,
    '../models/BillingConfig': { getConfig: async () => { calls.config++; return { currencySymbol: '$', companyName: 'Live config' }; } },
    '../models/Settings': { getSettings: async () => { calls.settings++; return { agencyName: 'Live brand', gstNumber: 'LIVE-GST' }; } } };
  vm.runInNewContext(read('src/services/pdfService.js'), { module, Buffer, require: name => { assert.ok(Object.hasOwn(mocks, name)); return mocks[name]; } });
  return { ...module.exports, text, calls };
}
test('final billing: new PDFs freeze issuer/client/currency and show the actual payment label', async () => {
  // Synthetic stored-document fixture; this test does not authorize issuance.
  const invoice = { ...billingOrder(), billingVersion: 1, invoiceType: 'ORDER', invoiceNumber: 'STORED-TEST',
    amount: 100, paidAmount: 100, currencyCode: 'INR', currencySymbol: '₹',
    billingSnapshot: { companyName: 'Frozen issuer' }, clientBillingSnapshot: { name: 'Frozen client' },
    clientId: { identifier: 'live-private@example.com', billing: { gstNumber: 'CLIENT-LIVE-GST' } } };
  const pdf = pdfFixture(); await pdf.generateInvoicePDF(invoice);
  assert.equal(pdf.calls.config, 0); assert.equal(pdf.calls.settings, 0);
  assert.ok(pdf.text.includes('Frozen issuer')); assert.ok(pdf.text.includes('Payment Method: UPI'));
  assert.ok(pdf.text.includes('Recorded Payment: INR 100.00'));
  assert.doesNotMatch(pdf.text.join('\n'), /Live brand|LIVE-GST|live-private|\$100/);
  const legacy = pdfFixture(); await legacy.generateInvoicePDF({ ...invoice, billingVersion: undefined });
  assert.equal(legacy.calls.config, 1); assert.equal(legacy.calls.settings, 1); assert.ok(legacy.text.includes('Live brand'));
});
test('final billing: new receipt PDFs make no unsupported tax or recharge-source claim', async () => {
  const pdf = pdfFixture(); await pdf.generateReceiptPDF({ billingVersion: 1, creditsUsed: 0, receiptNumber: 'TEST', rechargeInvoiceIds: [] });
  assert.match(pdf.text.join('\n'), /not a new cash payment/);
  assert.doesNotMatch(pdf.text.join('\n'), /No additional tax invoice required|previously invoiced|Credits sourced/);
});

const basePlan = { _id: planId, title: 'Profile Visit Campaign', description: 'Promotion', isListedInPlans: true, clientId: null, isActivePlan: true, creditCost: 5000, upiPrice: 4200.25, allInclusive: true, serviceConditions: 'Supplied creative and platform eligibility required.', shortfallPolicy: 'Admin-reviewed extension or eligible adjustment.', estimatedResults: '400–600 profile visits', campaignDurationDays: 5, planIncluded: ['Setup', 'Audience targeting'], planExcluded: ['Content creation'] };

test('UPI is independently configured and never falls back to credits', () => {
  assert.equal(commerce.creditPrice(basePlan), 5000);
  assert.equal(commerce.upiPrice(basePlan), 4200.25);
  assert.equal(commerce.creditPrice({ creditCost: 5000, offerPrice: 0 }), 0);
  for (const upiPrice of [undefined, null, 0, -1, 0.5, 100.001, Infinity, '5000']) assert.equal(commerce.upiPrice({ creditCost: 5000, upiPrice }), null);
});
test('UPI cart builds paise-accurate totals and the shared service snapshot', async () => {
  const build = functionFromClient('buildPlanPurchaseDraft', '\n// Subscription requests', { mongoose, Task: { find: () => query([basePlan]) }, ...commerce });
  const draft = await build([{ planId, quantity: 3 }], actor);
  assert.equal(draft.totalPrice, 12600.75);
  assert.equal(draft.orderItems[0].originalPrice, null);
  assert.deepEqual(commerce.serviceSnapshot(draft.orderItems[0].planSnapshot), commerce.serviceSnapshot(basePlan));
  basePlan.upiPrice = null;
  try { assert.match((await build([{ planId }], actor)).error, /awaiting Admin/); }
  finally { basePlan.upiPrice = 4200.25; }
});
test('changed UPI and credit quotes are rejected before payment or balance writes', async () => {
  const upi = extractHandler('src/routes/client.js', 'post', '/cart/payment-intent', {
    getUpiPaymentSettings: async () => ({}), buildPlanPurchaseDraft: async () => ({ totalPrice: 4200.25 }),
  });
  const req = { user: { id: actor }, body: { items: [{ planId, quantity: 1 }], expectedTotal: 1 } };
  let res = response(); await upi(req, res); assert.equal(res.code, 409);
  let ended = false;
  const wallet = extractHandler('src/routes/client.js', 'post', '/purchase-cart', {
    mongoose: { startSession: async () => ({ endSession() { ended = true; }, inTransaction: () => false }) },
    Task: { find: () => query([basePlan]) }, ...commerce,
  });
  res = response(); await wallet(req, res); assert.equal(res.code, 409); assert.equal(ended, true);
});
test('client order allowlist strips internal costs, commission, drafts and future fields', () => {
  const items = commerce.clientOrderItems([{ unitPrice: 5000, totalPrice: 5000, internalFinancials: { adSpend: 99 }, inputs: [{ link: 'https://example.test', secret: 'private' }], planSnapshot: { ...basePlan, costBreakdown: { expenses: 100 }, defaultCostBreakdown: { tax: 4 }, defaultAssignedUsers: ['staff'], commissionBaseAmount: 999, internalNotes: 'private', contentDraft: { title: 'secret' }, unknownFutureField: 'private' } }]);
  assert.equal(items[0].planSnapshot.estimatedResults, basePlan.estimatedResults);
  assert.doesNotMatch(JSON.stringify(items), /private|costBreakdown|commission|defaultAssigned|contentDraft|unknownFuture/i);
  assert.equal(Order.schema.path('internalFinancials').options.select, false);
});

for (const [kind, Model, initial, change, key] of [
  ['plan', Task, basePlan, { title: 'Reviewed title', upiPrice: 4300.50 }, 'title'],
  ['identity', Settings, { agencyName: 'Go Viral Ads', supportEmail: 'old@example.test' }, { supportEmail: 'reviewed@example.test' }, 'supportEmail'],
  ['legal', LegalPage, { slug: 'privacy-policy', title: 'Privacy', content: '<p>Original</p>', isPublished: true }, { content: '<p>Reviewed privacy</p>' }, 'content'],
  ['creditPlan', CreditPlan, { name: 'Pack', price: 10000, credits: 10000, bonusCredits: 2000, type: 'PACK' }, { price: 9000 }, 'price'],
]) {
  test(`${kind}: save only stages, stale saves/publishes fail, reviewed revision publishes`, async () => {
    const store = memoryModel(Model, initial), before = store.state()[key], version = store.state().updatedAt.toISOString();
    const saved = await publication.stageContent(store.Stored, {}, kind, { ...change, _contentVersion: version }, actor);
    assert.equal(store.state()[key], before);
    assert.deepEqual(Object.keys(store.writes[0].update.$set), ['contentDraft']);
    await assert.rejects(publication.stageContent(store.Stored, {}, kind, { ...change, _contentVersion: version }, actor), { status: 409 });
    await assert.rejects(publication.publishContent(store.Stored, {}, kind, 'stale', actor), { status: 409 });
    await publication.publishContent(store.Stored, {}, kind, saved.contentDraft.revision, actor);
    assert.equal(store.state()[key], change[key]);
    assert.equal(store.state().contentDraft, null);
    assert.equal(String(store.state().contentPublishedBy), actor);
  });
}
test('plan drafts retain delivery, revisions and scope validation from the existing editor', async () => {
  const store = memoryModel(Task, basePlan);
  for (const values of [{ deliveryDuration: 1.5 }, { deliveryDuration: 0 }, { planRevisions: 0.5 }, { planIncluded: 'not a list' }, { planExcluded: null }]) {
    await assert.rejects(publication.stageContent(store.Stored, {}, 'plan', values, actor), { status: 400 });
  }
  assert.equal(store.writes.length, 0);
  await publication.stageContent(store.Stored, {}, 'plan', { deliveryDuration: '', planRevisions: '', planIncluded: [' Setup ', '', ...Array(40).fill('Targeting')] }, actor);
  const draft = store.state().contentDraft.values;
  assert.equal(draft.deliveryDuration, null); assert.equal(draft.planRevisions, null);
  assert.equal(draft.planIncluded[0], 'Setup'); assert.equal(draft.planIncluded.length, 30);
});
test('invalid new credit-package drafts are rejected before creating a catalog record', async () => {
  let writes = 0;
  const handler = extractHandler('src/routes/admin.js', 'post', '/credit-plans', {
    User: { findById: () => query({ role: 'ADMIN' }) },
    CreditPlan: { create: async () => { writes++; assert.fail('Invalid package persisted'); } },
    validateContent: publication.validateContent,
  });
  for (const invalid of [{ price: 100.001 }, { credits: 1.5 }, { bonusCredits: -1 }, { validityDays: 2.5 }]) {
    const res = response();
    await handler({ user: { id: actor }, body: { name: 'Draft', price: 100, credits: 100, ...invalid } }, res);
    assert.equal(res.code, 400);
  }
  assert.equal(writes, 0);
});
test('nested identity draft changes preserve sibling links and publication rejects unsafe URLs', async () => {
  const store = memoryModel(Settings, { agencyName: 'Go Viral Ads', downloadApp: { enabled: true, url: 'https://example.test/app' }, socialLinks: { facebook: 'https://example.test/fb' } });
  await publication.stageContent(store.Stored, {}, 'identity', { downloadApp: { enabled: false }, socialLinks: { instagram: 'https://example.test/ig' } }, actor);
  assert.equal(store.state().contentDraft.values.downloadApp.url, 'https://example.test/app');
  assert.equal(store.state().contentDraft.values.socialLinks.facebook, 'https://example.test/fb');
  assert.throws(() => publication.validateContent('identity', { websiteUrl: 'javascript:alert(1)' }), /links|link/);
});
test('publication blocks legacy names, unresolved policy claims and incomplete active campaign conditions', () => {
  for (const content of ['TaskFlow Pro', '[CONFIRM REQUIRED: owner]', '[Your address]']) assert.throws(() => publication.validateContent('legal', { content }, true), /Resolve/);
  assert.throws(() => publication.validateContent('plan', { ...basePlan, allInclusive: null }, true), /Confirm package/);
  assert.throws(() => publication.validateContent('plan', { ...basePlan, shortfallPolicy: '' }, true), /shortfall/);
  for (const value of [0.1, 100.001, -1]) assert.throws(() => publication.validateContent('plan', { upiPrice: value }), /price|Price/);
  assert.equal(new LegalPage({ slug: 'about', title: 'About', content: 'Draft' }).isPublished, false);
});
function publicationRouter(user) {
  const routes = [];
  const router = Object.fromEntries(['get', 'patch', 'post', 'delete'].map(method => [method, (route, ...handlers) => routes.push({ method, route, handlers })]));
  const exports = evaluate('src/routes/adminPublication.js', {
    express: { Router: () => router }, mongoose, '../models/User': { findById: () => query(user) },
    '../models/Task': { Task: { findById: () => query({ _id: planId, isListedInPlans: true, clientId: null }) } }, '../models/Settings': {}, '../models/LegalPage': {}, '../models/CreditPlan': {},
    '../services/contentPublicationService': publication,
  });
  return { routes, ...exports };
}
test('every publication route requires persisted Main Admin; task bypass fields are blocked', async () => {
  for (const user of [null, { role: 'CLIENT' }, { role: 'ADMIN', customRole: {} }]) {
    const { mainAdmin, routes } = publicationRouter(user);
    const res = response(); await mainAdmin({ user: { id: actor } }, res, () => assert.fail('unauthorized continuation'));
    assert.equal(res.code, 403);
    for (const route of routes.filter(r => r.route.startsWith('/publication'))) assert.equal(route.handlers[0], mainAdmin);
  }
  const { routes, mainAdmin } = publicationRouter({ role: 'ADMIN' });
  let allowed = false; await mainAdmin({ user: { id: actor } }, response(), () => { allowed = true; }); assert.ok(allowed);
  const handler = routes.find(r => r.route === '/tasks/:taskId').handlers[0];
  for (const key of ['contentDraft', 'contentPublishedAt', 'isListedInPlans', '$set', 'planMedia.0']) {
    const res = response(); await handler({ body: { [key]: true } }, res, () => assert.fail('bypass')); assert.equal(res.code, 400);
  }
});
test('acquisition evidence uses paid amount / total issued credits including bonuses', () => {
  assert.equal(finance.acquisitionCost({ status: 'APPROVED', finalPrice: 10000, totalCredits: 12000 }), 5 / 6);
  for (const purchase of [{ status: 'PENDING', finalPrice: 10000, totalCredits: 12000 }, { status: 'APPROVED', totalCredits: 12000 }, { status: 'APPROVED', finalPrice: 10000 }, { status: 'APPROVED', finalPrice: 10000, totalCredits: 0 }]) assert.equal(finance.acquisitionCost(purchase), null);
});
test('credit spend is not new revenue, unknown historical costs stay unknown', () => {
  const report = finance.orderFinance({ paymentMethod: 'WALLET', totalAmount: 5000, walletCreditsUsed: 3000, subscriptionCreditsUsed: 2000, internalFinancials: { adSpend: 300, serviceCosts: 100 } });
  assert.equal(report.moneyReceived, 0);
  assert.equal(report.paymentMethod, 'Wallet Credits + Subscription Credits');
  for (const key of ['effectiveCreditCost', 'recognizedRevenue', 'grossProfit', 'margin', 'cashContribution']) assert.equal(report[key], null);
  assert.equal(report.creditCostStatus, 'Historical Cost Unknown');
  const legacy = finance.orderFinance({ paymentMethod: 'WALLET', totalAmount: 5000, walletBalanceBefore: 9000, walletBalanceAfter: 4000 });
  assert.equal(legacy.walletCreditsUsed, null);
  assert.equal(legacy.subscriptionCreditsUsed, null);
});
test('UPI verified cash contribution is distinct from recognized profit and unverified claims', () => {
  const order = { paymentMethod: 'UPI', paymentStatus: 'PAID', approvedAt: new Date(), totalAmount: 5000, internalFinancials: { adSpend: 1200, serviceCosts: 300 } };
  const report = finance.orderFinance(order);
  assert.equal(report.moneyReceived, 5000); assert.equal(report.cashContribution, 3500); assert.equal(report.cashContributionMargin, 70);
  assert.equal(report.grossProfit, null); assert.equal(report.creditsConsumed, 0);
  assert.equal(finance.orderFinance({ ...order, approvedAt: null }).moneyReceived, null);
});
test('finance endpoint writes only private actual expenses with actor, reason and concurrency guard', async () => {
  const routes = [], writes = [], guard = () => {};
  const router = Object.fromEntries(['get', 'patch'].map(method => [method, (route, ...handlers) => routes.push({ method, route, handlers })]));
  evaluate('src/routes/adminOrderFinance.js', {
    express: { Router: () => router }, mongoose, '../models/Order': { Order: { findOneAndUpdate: (filter, update) => { writes.push({ filter, update }); return query({ paymentMethod: 'UPI', internalFinancials: update.$set.internalFinancials }); } } },
    '../models/SubscriptionRequest': {}, '../models/CreditLot': {}, '../models/CreditAllocation': {}, './adminPublication': { mainAdmin: guard }, '../services/orderFinanceService': finance,
  });
  assert.ok(routes.every(route => route.handlers[0] === guard));
  const handler = routes.find(route => route.method === 'patch').handlers[1];
  const req = { user: { id: actor }, params: { orderId: planId }, body: { adSpend: 1200, serviceCosts: 300, reason: 'Actual invoice evidence', recordedAt: null, walletCredits: 999999 } };
  const res = response(); await handler(req, res); assert.equal(res.code, 200);
  assert.deepEqual(Object.keys(writes[0].update.$set), ['internalFinancials']);
  assert.equal(writes[0].filter['internalFinancials.recordedAt'], null);
  assert.equal(writes[0].update.$set.internalFinancials.recordedBy, actor);
  const invalid = response(); await handler({ ...req, body: { ...req.body, adSpend: -1 } }, invalid); assert.equal(invalid.code, 400); assert.equal(writes.length, 1);
});
for (const pool of ['WALLET', 'SUBSCRIPTION', undefined]) {
  test(`approval grants snapshot bonuses to ${pool || 'legacy subscription'} without mixing pools`, async () => {
    const wallet = { _id: planId, walletCredits: 50, subscriptionCredits: 75, subscriptionExpiresAt: new Date(1234), currentPlanId: 'old' };
    const request = { _id: planId, clientId: actor, planId, creditPool: pool, status: 'PENDING', planName: 'Purchased package', planPrice: 10000, finalPrice: 9000, planCredits: 10000, planBonusCredits: 2000, totalCredits: 12500, planValidityDays: 17 };
    const entries = [], notifications = [];
    let reminderUpdates = 0;
    const session = { withTransaction: async work => work(), endSession() {} };
    const handler = extractHandler('src/routes/admin.js', 'post', '/subscription-requests/:id/approve', {
      User: { findById: () => query({ role: 'ADMIN' }), findOne: () => query({ role: 'CLIENT' }) },
      creditLots: { managed: session => ({ session }), issuePurchase: async ({ session: s, ledger }) => { assert.equal(s, session); assert.equal(ledger.credits, 12500); } },
      billingService: { createInvoiceForSubscription: async (approved, ledger, _admin, s) => {
        assert.equal(approved.status, 'APPROVED'); assert.equal(ledger, entries[0]); assert.equal(s, session);
        return { _id: planId, invoiceNumber: 'OFFLINE' };
      } },
      SUBSCRIPTION_REQUEST_STATUS: { APPROVED: 'APPROVED', PENDING: 'PENDING' },
      SubscriptionRequest: { findById: () => query(request), findOneAndUpdate: (_filter, update) => { Object.assign(request, update.$set); return query(request); } },
      Wallet: { findOne: () => query(wallet), findByIdAndUpdate: async (_id, update, options) => { assert.equal(options.session, session); for (const [key, value] of Object.entries(update.$inc || {})) wallet[key] += value; Object.assign(wallet, update.$set || {}); return wallet; } },
      WalletTransaction: { create: async rows => { const saved = rows.map(row => ({ ...row, _id: planId })); entries.push(...saved); return saved; } },
      resolveApprovedCreditPlanCommission: () => null, createNotification: async args => notifications.push(args),
      require: name => {
        if (name === 'mongoose') return { startSession: async () => session };
        if (name === '../models/ReminderLog') return { ReminderLog: { updateMany: async () => { reminderUpdates++; return { modifiedCount: 0 }; } }, REMINDER_STATUS: { SENT: 'SENT', CANCELLED: 'CANCELLED' } };
        assert.fail(`Unexpected import ${name}`);
      },
    });
    const res = response(); await handler({ user: { id: actor }, params: { id: planId } }, res);
    assert.equal(res.code, 200, JSON.stringify(res.body));
    assert.equal(wallet.walletCredits, pool === 'WALLET' ? 12550 : 50);
    assert.equal(wallet.subscriptionCredits, pool === 'WALLET' ? 75 : 12575);
    if (pool === 'WALLET') { assert.equal(+wallet.subscriptionExpiresAt, 1234); assert.equal(wallet.currentPlanId, 'old'); assert.equal(reminderUpdates, 0); }
    else { assert.ok(+wallet.subscriptionExpiresAt > Date.now()); assert.equal(reminderUpdates, 1); }
    assert.equal(entries.length, 1); assert.equal(entries[0].amount, -9000); assert.equal(entries[0].credits, 12500); assert.equal(notifications.length, 1);
  });
}
test('expiry removes only subscription credits; non-expiring wallet credits survive', async () => {
  const wallet = { _id: planId, clientId: actor, walletCredits: 12550, subscriptionCredits: 75, subscriptionExpiresAt: new Date(1234) };
  const entries = [];
  const service = evaluate('src/services/subscriptionExpiryService.js', {
    mongoose: { startSession: async () => ({ withTransaction: async work => work(), endSession: async () => {} }) },
    './creditLotService': { managed: session => ({ session }), consume: async args => { assert.equal(args.kind, 'EXPIRY'); assert.equal(args.subscriptionCredits, 75); } },
    '../models/UserSubscription': { find: () => query([]), updateMany: async () => ({ modifiedCount: 0 }) },
    '../models/Wallet': { find: () => query([wallet]), findOneAndUpdate: (_filter, update) => { assert.deepEqual(plain(update), { $set: { subscriptionCredits: 0 } }); const before = { ...wallet }; Object.assign(wallet, update.$set); return query(before); } },
    '../models/WalletTransaction': { WalletTransaction: { create: async rows => { entries.push(...rows); return rows; } }, TRANSACTION_TYPES: { SUBSCRIPTION_EXPIRED: 'SUBSCRIPTION_EXPIRED' } },
    '../models/Notification': { create: async () => {} }, './pushNotificationService': { sendToUser: async () => {} },
  });
  await service.expireSubscriptions(new Date());
  assert.equal(wallet.walletCredits, 12550); assert.equal(wallet.subscriptionCredits, 0); assert.equal(entries[0].amount, 0); assert.equal(entries[0].credits, -75);
});
test('new purchase snapshots capture PACK versus PLAN and include plan/coupon bonuses', async () => {
  const source = read('src/routes/client.js');
  const start = source.indexOf('async function buildSubscriptionOrder('), end = source.indexOf('\n}', start) + 2;
  const build = vm.runInNewContext(`${source.slice(start, end)}\nbuildSubscriptionOrder`, { Coupon: { findOne: () => query({ code: 'BONUS', type: 'bonus', value: 500, isActive: true }) } });
  for (const [type, pool] of [['PACK', 'WALLET'], ['PLAN', 'SUBSCRIPTION']]) {
    const order = await build({ type, price: 10000, credits: 10000, bonusCredits: 2000, validityDays: 17 }, 'BONUS');
    assert.equal(order.creditPool, pool); assert.equal(order.totalCredits, 12500); assert.equal(order.finalPrice, 10000); assert.equal(order.planValidityDays, 17);
  }
});
test('guest homepage route avoids dashboard and wallet fetches; authenticated dashboard remains protected', () => {
  const app = read('frontend/client-app/src/App.jsx'), home = read('frontend/client-app/src/pages/Home.jsx');
  assert.match(app, /path="\/" element=\{<HomeEntry \/>\}/);
  assert.match(app, /isLoggedIn && userRole === 'CLIENT' \? <Navigate to="\/dashboard" replace \/> : <Home \/>/);
  assert.match(app, /<ProtectedRoute allowedRoles=\{\['CLIENT'\]\}><Dashboard \/>/);
  assert.doesNotMatch(home, /\/client\/wallet|Couldn't load your credits|<Dashboard/);
  for (const slug of ['privacy-policy', 'terms-of-service', 'contact-us']) assert.ok(app.includes(`/legal/${slug}`));
});
test('checkout preserves selected quantities, uses reviewed totals and displays the selected denomination', () => {
  const cart = read('frontend/client-app/src/pages/Cart.jsx');
  assert.match(cart, /quantity: item.quantity/);
  assert.match(cart, /expectedTotal: creditTotal/); assert.match(cart, /expectedTotal: upiTotal/);
  assert.match(cart, /formatSelected\(selectedTotal\)/);
  assert.match(cart, /if \(!plan\) throw new Error/);
  assert.equal(mongoose.connection.readyState, 0);
});
