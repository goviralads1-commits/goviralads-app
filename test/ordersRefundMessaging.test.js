'use strict';

// Focused offline checks for the two order-page refund messages: no .env,
// database, wallet, order, payment, email or network access. The message
// helpers are extracted from the page sources and run against explicit
// fixtures, matching the existing route-safety test pattern.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const CLIENT_PAGE = 'frontend/client-app/src/pages/Orders.jsx';
const ADMIN_PAGE = 'frontend/admin-panel/src/pages/Orders.jsx';

const formatCredits = (amount) => `${(Number(amount) || 0).toLocaleString('en-IN')} credits`;

function extractHelpers(file, startMarker, endMarker, exportsExpression) {
  const source = read(file);
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.ok(start >= 0, `${file}: helper not found`);
  assert.ok(end > start, `${file}: helper end marker not found`);
  return {
    source,
    helpers: vm.runInNewContext(`${source.slice(start, end)}\n(${exportsExpression});`),
  };
}

const client = extractHelpers(
  CLIENT_PAGE,
  'const getRejectedOrderRefundNotice =',
  'const Orders = () => {',
  '{ getRejectedOrderRefundNotice }',
);

const admin = extractHelpers(
  ADMIN_PAGE,
  'const getOrderRefundInfo =',
  'const Orders = () => {',
  '{ getOrderRefundInfo, getOrderRejectNotice }',
);

const clientNotice = (order) => client.helpers.getRejectedOrderRefundNotice(order, formatCredits);
const adminNotice = (order) => admin.helpers.getOrderRejectNotice(order, formatCredits);

// ---------------------------------------------------------------- Client page

test('client: a completed refund is reported with the refunded amount', () => {
  const notice = clientNotice({
    paymentMethod: 'WALLET', paymentStatus: 'REFUNDED', totalAmount: 1000,
    subscriptionCreditsUsed: 300, walletCreditsUsed: 700,
  });
  assert.equal(notice, '💰 1,000 credits has been refunded to the original credit sources.');
});

test('client: a rejected order that is not refunded never claims a refund', () => {
  const notice = clientNotice({
    paymentMethod: 'WALLET', paymentStatus: 'PAID', totalAmount: 1000,
    subscriptionCreditsUsed: 300, walletCreditsUsed: 700,
  });
  assert.doesNotMatch(notice, /has been refunded|refunded to your wallet/i);
  assert.match(notice, /No refund has been completed for this order yet/);
  assert.match(notice, /requires manual review and adjustment/);
});

test('client: legacy rejected orders are not reported as refunded', () => {
  // Legacy record: no split fields at all, so the server issues no refund.
  const notice = clientNotice({ paymentMethod: 'WALLET', paymentStatus: 'PAID', totalAmount: 1000 });
  assert.doesNotMatch(notice, /has been refunded|refunded to your wallet/i);
  assert.match(notice, /No refund has been completed/);
  assert.match(notice, /manual review and adjustment/);
});

test('client: partial-split rejected orders are not reported as refunded', () => {
  // Partial snapshot: only one pool stored, which the server treats as unrecorded.
  const notice = clientNotice({
    paymentMethod: 'WALLET', paymentStatus: 'PAID', totalAmount: 1000,
    subscriptionCreditsUsed: 300,
  });
  assert.doesNotMatch(notice, /has been refunded|refunded to your wallet/i);
  assert.match(notice, /No refund has been completed/);
});

test('client: UPI messaging is preserved and unpaid UPI never claims a charge', () => {
  for (const paymentStatus of ['PENDING', 'FAILED']) {
    const notice = clientNotice({ paymentMethod: 'UPI', paymentStatus, totalAmount: 1000 });
    assert.equal(notice, 'No payment was verified for this order, so nothing was charged.');
  }

  // A rejected, paid UPI order has no automatic credit refund either.
  const paidUpi = clientNotice({ paymentMethod: 'UPI', paymentStatus: 'PAID', totalAmount: 1000 });
  assert.doesNotMatch(paidUpi, /refunded to your wallet/);
  assert.match(paidUpi, /No refund has been completed/);
});

test('client: UPI refunded status still reports the completed refund', () => {
  const notice = clientNotice({ paymentMethod: 'UPI', paymentStatus: 'REFUNDED', totalAmount: 500 });
  assert.equal(notice, '💰 500 credits has been refunded to your wallet');
});

test('client: no order yields no notice', () => {
  assert.equal(clientNotice(null), null);
  assert.equal(clientNotice(undefined), null);
});

test('client: the rejection block renders the guarded notice, not an inline claim', () => {
  const source = client.source;
  assert.match(source, /const rejectedRefundNotice = getRejectedOrderRefundNotice\(selectedOrder, formatCurrency\);/);
  assert.match(source, /\{rejectedRefundNotice\}/);
  assert.doesNotMatch(source, /\{formatCurrency\(selectedOrder\.totalAmount\)\} has been refunded to your wallet/);
});

test('client: recorded zero/zero with zero charge never claims credits were returned', () => {
  for (const paymentStatus of ['PAID', 'REFUNDED']) {
    const notice = clientNotice({ paymentMethod: 'WALLET', paymentStatus, totalAmount: 0,
      subscriptionCreditsUsed: 0, walletCreditsUsed: 0, splitRecorded: true });
    assert.equal(notice, 'No credits were charged for this order, so no credit refund is due.');
    assert.doesNotMatch(notice, /has been refunded|returned/);
  }
});

test('client: inconsistent splits are explicitly identified, including zero charge with a positive split', () => {
  for (const totalAmount of [0, 1000]) {
    const notice = clientNotice({ paymentMethod: 'WALLET', paymentStatus: 'PAID', totalAmount,
      subscriptionCreditsUsed: 300, walletCreditsUsed: 500, splitRecorded: true });
    assert.match(notice, /split is inconsistent/);
    assert.match(notice, /manual review and adjustment/);
    assert.doesNotMatch(notice, /not recorded|No credits were charged|has been refunded/);
  }
});

test('client: server tracking reasons survive list/detail replacement', () => {
  const base = { paymentMethod: 'WALLET', paymentStatus: 'PAID', totalAmount: 1000, manualAdjustmentPending: true };
  assert.match(clientNotice({ ...base, manualAdjustmentReason: 'SPLIT_INCONSISTENT' }), /split is inconsistent/);
  assert.match(clientNotice({ ...base, manualAdjustmentReason: 'SPLIT_NOT_RECORDED' }), /not fully recorded/);
});

test('client: missing and partial source snapshots are labeled without guessing a refund', () => {
  const notice = clientNotice({ paymentMethod: 'WALLET', paymentStatus: 'PAID', totalAmount: 1000,
    splitRecorded: false, subscriptionCreditsUsed: 1000, walletCreditsUsed: null });
  assert.match(notice, /not fully recorded/);
  assert.match(notice, /manual review and adjustment/);
  assert.doesNotMatch(notice, /has been refunded/);
});

test('client: completed manual review is not evidence of an automatic refund', () => {
  const notice = clientNotice({ paymentMethod: 'WALLET', paymentStatus: 'PAID', totalAmount: 1000,
    manualAdjustmentResolved: true });
  assert.match(notice, /marked the manual credit review.*completed/);
  assert.match(notice, /does not confirm an automatic refund/);
  assert.doesNotMatch(notice, /has been refunded|requires manual review/);
});

// ----------------------------------------------------------------- Admin page

test('admin: a complete reconciling subscription + wallet split offers the automatic refund', () => {
  const order = {
    paymentMethod: 'WALLET', totalAmount: 1000,
    subscriptionCreditsUsed: 300, walletCreditsUsed: 700, splitRecorded: true,
  };
  const info = admin.helpers.getOrderRefundInfo(order);
  assert.equal(info.refundTotal, 1000);
  assert.equal(info.hasSourceSplit, true);
  assert.match(adminNotice(order), /This will automatically refund 1,000 credits/);
});

test('admin: a wallet-only split offers the automatic refund', () => {
  const order = {
    paymentMethod: 'WALLET', totalAmount: 1000,
    subscriptionCreditsUsed: 0, walletCreditsUsed: 1000, splitRecorded: true,
  };
  assert.equal(admin.helpers.getOrderRefundInfo(order).hasSourceSplit, true);
  assert.match(adminNotice(order), /automatically refund 1,000 credits/);
});

test('admin: a subscription-only split offers the automatic refund', () => {
  const order = {
    paymentMethod: 'WALLET', totalAmount: 1000,
    subscriptionCreditsUsed: 1000, walletCreditsUsed: 0, splitRecorded: true,
  };
  assert.equal(admin.helpers.getOrderRefundInfo(order).hasSourceSplit, true);
  assert.match(adminNotice(order), /automatically refund 1,000 credits/);
});

test('admin: an explicitly recorded 0/0 split is not a refund promise', () => {
  const order = {
    paymentMethod: 'WALLET', totalAmount: 0,
    subscriptionCreditsUsed: 0, walletCreditsUsed: 0, splitRecorded: true,
  };
  assert.equal(admin.helpers.getOrderRefundInfo(order).splitRecorded, true);
  assert.equal(adminNotice(order), 'No credits were charged for this order, so no refund will be issued.');
});

test('admin: a recorded 0/0 split against a positive total is manual review', () => {
  // The recorded pools reconcile with each other but not with the charge.
  const order = {
    paymentMethod: 'WALLET', totalAmount: 1000,
    subscriptionCreditsUsed: 0, walletCreditsUsed: 0, splitRecorded: true,
  };
  const notice = adminNotice(order);
  assert.equal(admin.helpers.getOrderRefundInfo(order).hasSourceSplit, false);
  assert.doesNotMatch(notice, /automatically refund/);
  assert.match(notice, /Automatic refund will not be issued/);
});

test('admin: a legacy order without split fields never promises a refund', () => {
  const order = { paymentMethod: 'WALLET', totalAmount: 1000 };
  const info = admin.helpers.getOrderRefundInfo(order);
  assert.equal(info.splitRecorded, false);
  assert.equal(info.hasSourceSplit, false);
  const notice = adminNotice(order);
  assert.doesNotMatch(notice, /automatically refund/);
  assert.match(notice, /Automatic refund will not be issued/);
  assert.match(notice, /manual review and adjustment will be required/);
});

test('admin: a partial split never promises a refund', () => {
  // Only one pool was stored, so the server treats the split as unrecorded.
  const order = {
    paymentMethod: 'WALLET', totalAmount: 1000,
    subscriptionCreditsUsed: 300, walletCreditsUsed: 0, splitRecorded: false,
  };
  const notice = adminNotice(order);
  assert.doesNotMatch(notice, /automatically refund/);
  assert.match(notice, /Automatic refund will not be issued/);
});

test('admin: an inconsistent split never promises a refund', () => {
  const order = {
    paymentMethod: 'WALLET', totalAmount: 1000,
    subscriptionCreditsUsed: 300, walletCreditsUsed: 500, splitRecorded: true,
  };
  const info = admin.helpers.getOrderRefundInfo(order);
  assert.equal(info.refundTotal, 800);
  assert.equal(info.hasSourceSplit, false);
  const notice = adminNotice(order);
  assert.doesNotMatch(notice, /automatically refund/);
  assert.match(notice, /does not match the order total/);
  assert.match(notice, /manual review/);
  assert.doesNotMatch(notice, /not recorded|not fully recorded/);
});

test('admin: zero-charge orders with a nonzero recorded split still need manual review', () => {
  const notice = adminNotice({ paymentMethod: 'WALLET', totalAmount: 0,
    subscriptionCreditsUsed: 300, walletCreditsUsed: 0, splitRecorded: true });
  assert.match(notice, /does not match the order total/);
  assert.match(notice, /manual review/);
  assert.doesNotMatch(notice, /No credits were charged|automatically refund/);
});

test('admin: queue and tracking controls remain separate from order/payment status', () => {
  assert.match(admin.source, /params\.manualAdjustment = 'pending'/);
  assert.match(admin.source, /else if \(statusFilter !== 'ALL'\) params\.status = statusFilter/);
  assert.match(admin.source, /order\.manualAdjustmentPending/);
  assert.match(admin.source, /manualAdjustmentReason === 'SPLIT_INCONSISTENT'/);
  assert.match(admin.source, /Reopen manual review/);
  assert.match(admin.source, /never moves credits or changes order\/payment status/);
  assert.match(admin.source, /This is not confirmation of an automatic refund/);
});

test('admin: tracking completion requires confirmation and calls only the bookkeeping endpoint', async () => {
  const start = admin.source.indexOf('  const handleResolveManualAdjustment =');
  const end = admin.source.indexOf('  const formatDate =', start);
  for (const [resolved, confirmResult, writes] of [[true, true, 1], [true, false, 0], [false, true, 1]]) {
    const calls = [], prompts = [];
    const handler = vm.runInNewContext(`${admin.source.slice(start, end)}\nhandleResolveManualAdjustment;`, {
      selectedOrder: { id: 'test-order' }, manualAdjustmentLoading: false,
      window: { confirm: text => { prompts.push(text); return confirmResult; } },
      api: { patch: async (url, body) => { calls.push([url, body.resolved]); return { data: { message: 'Tracking updated' } }; } },
      setManualAdjustmentLoading() {}, setToast() {}, setShowDetailModal() {}, setSelectedOrder() {}, fetchOrders() {},
    });
    await handler(resolved);
    assert.equal(calls.length, writes);
    if (writes) assert.deepEqual(calls[0], ['/admin/orders/test-order/manual-adjustment', resolved]);
    assert.equal(prompts.length, resolved ? 1 : 0);
  }
});

test('admin: UPI behaviour is unchanged, including legacy records', () => {
  const expected = 'This UPI order was never charged to the client wallet, so no wallet refund will be issued. Rejecting only closes the order.';
  assert.equal(adminNotice({ paymentMethod: 'UPI', totalAmount: 1000, splitRecorded: true, subscriptionCreditsUsed: 1000, walletCreditsUsed: 0 }), expected);
  assert.equal(adminNotice({ paymentMethod: 'UPI', totalAmount: 1000 }), expected);
});

test('admin: the reject modal renders the guarded notice and the toast does not promise a refund', () => {
  const source = admin.source;
  assert.match(source, /const rejectNotice = getOrderRejectNotice\(selectedOrder, formatCurrency\);/);
  assert.match(source, /\{rejectNotice\}/);
  assert.doesNotMatch(source, /This will refund \$\{formatCurrency\(selectedOrder\?\.totalAmount\)\} to the client's wallet\./);
  assert.match(source, /res\.data\.message \|\| 'Order rejected\.'/);
  assert.doesNotMatch(source, /Order rejected and refunded/);
});
