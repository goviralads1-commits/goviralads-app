'use strict';

// Offline tests only: the pure helpers are imported directly and the route/UI
// guarantees are asserted against source text. No database, network or .env.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const loadUtils = () => import(pathToFileURL(
  path.join(root, 'frontend/client-app/src/utils/pendingPlanPayments.js')
).href);

const buildOrder = (overrides = {}) => ({
  id: 'order-1',
  orderId: 'ORD-20261207-1A2B3C',
  items: [{ planTitle: 'Reel Campaign' }],
  totalAmount: 4500,
  paymentMethod: 'UPI',
  paymentStatus: 'PENDING',
  orderStatus: 'PENDING_APPROVAL',
  paymentReference: 'PLN-20261207-AAAAAA',
  ...overrides,
});

const sliceBetween = (source, startMarker, endMarker) => {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing end marker after: ${startMarker}`);
  return source.slice(start, end);
};

test('only unpaid UPI plan orders awaiting approval are listed', async () => {
  const { selectPendingUpiPlanOrders } = await loadUtils();

  const pending = buildOrder();
  const paid = buildOrder({ id: 'paid', paymentStatus: 'PAID', orderStatus: 'APPROVED' });
  // Admin rejection keeps paymentStatus PENDING for UPI orders, so orderStatus
  // is what must remove it from the unpaid list.
  const rejected = buildOrder({ id: 'rejected', orderStatus: 'REJECTED' });
  const wallet = buildOrder({ id: 'wallet', paymentMethod: 'WALLET', paymentStatus: 'PAID' });
  const live = buildOrder({ id: 'live', orderStatus: 'IN_PROGRESS' });

  assert.deepEqual(
    selectPendingUpiPlanOrders([pending, paid, rejected, wallet, live]).map((order) => order.id),
    ['order-1']
  );
  assert.deepEqual(selectPendingUpiPlanOrders(null), []);
  assert.deepEqual(selectPendingUpiPlanOrders([null, undefined]), []);
});

test('every eligible order is returned in server order (none hidden)', async () => {
  const { selectPendingUpiPlanOrders } = await loadUtils();

  const orders = [buildOrder({ id: 'a' }), buildOrder({ id: 'b' }), buildOrder({ id: 'c' })];
  assert.deepEqual(selectPendingUpiPlanOrders(orders).map((order) => order.id), ['a', 'b', 'c']);
});

test('order label survives empty, single and multi-plan carts', async () => {
  const { describeOrderPlans } = await loadUtils();

  assert.equal(describeOrderPlans(buildOrder()), 'Reel Campaign');
  assert.equal(describeOrderPlans(buildOrder({ items: [] })), 'Plan order');
  assert.equal(
    describeOrderPlans(buildOrder({ items: [{ planTitle: 'A' }, { planTitle: 'B' }, { planTitle: 'C' }] })),
    'A +2 more'
  );
});

test('only recent Admin decisions become resolved confirmations', async () => {
  const { selectRecentUpiOutcomes, RECENT_OUTCOME_WINDOW_MS } = await loadUtils();
  const now = Date.parse('2026-12-07T12:00:00.000Z');
  const hourAgo = new Date(now - 60 * 60 * 1000).toISOString();
  const tooOld = new Date(now - RECENT_OUTCOME_WINDOW_MS - 1000).toISOString();

  const approved = buildOrder({ id: 'approved', paymentStatus: 'PAID', orderStatus: 'APPROVED', approvedAt: hourAgo });
  const rejected = buildOrder({ id: 'rejected', orderStatus: 'REJECTED', rejectedAt: hourAgo, rejectionReason: 'Reference not found' });
  const stale = buildOrder({ id: 'stale', paymentStatus: 'PAID', orderStatus: 'APPROVED', approvedAt: tooOld });
  const pending = buildOrder();

  assert.deepEqual(
    selectRecentUpiOutcomes([approved, rejected, stale, pending], now).map((order) => order.id),
    ['approved', 'rejected']
  );
  assert.deepEqual(selectRecentUpiOutcomes(null, now), []);
});

test('the payment-window endpoint is read-only and reuses the stored window', () => {
  const source = read('src/routes/client.js');
  const windowSlice = sliceBetween(
    source,
    "router.get('/orders/:orderId/payment-window'",
    '// POST /client/orders/:orderId/payment-claim'
  );

  assert.ok(windowSlice.includes('serializeRechargeIntent(intent)'));
  assert.ok(windowSlice.includes('serializePlanPurchaseOrder(order)'));
  assert.ok(windowSlice.includes('purpose: PAYMENT_INTENT_PURPOSE.PLAN_PURCHASE'));
  assert.ok(windowSlice.includes('intent.reference !== order.paymentReference'));

  // Resuming must never mint an order, a request, an intent or a reference.
  assert.ok(!windowSlice.includes('Order.create'));
  assert.ok(!windowSlice.includes('RechargeIntent.create'));
  assert.ok(!windowSlice.includes('findOneAndUpdate'));
  assert.ok(!windowSlice.includes('updateOne'));
  assert.ok(!windowSlice.includes('recordPaymentAttempt'));
  assert.ok(!windowSlice.includes('payment-intents/'));
});

test('the payment claim endpoint can only store the client claim timestamp', () => {
  const source = read('src/routes/client.js');
  const claimSlice = sliceBetween(
    source,
    "router.post('/orders/:orderId/payment-claim'",
    '// POST /client/cart/payment-intent'
  );

  assert.ok(claimSlice.includes('$set: { clientPaymentClaimedAt: new Date() }'));

  // A claim is NOT verification: it may never mark the order paid or approved,
  // and it may never create another order, request or payment window.
  assert.ok(!claimSlice.includes('PAYMENT_STATUS.PAID'));
  assert.ok(!claimSlice.includes('ORDER_STATUS.APPROVED'));
  assert.ok(!claimSlice.includes('Order.create'));
  assert.ok(!claimSlice.includes('RechargeIntent'));
  assert.ok(!claimSlice.includes('recordPaymentAttempt'));
  assert.ok(!claimSlice.includes('clientPaymentClaimedAt: new Date(), paymentStatus'));

  const orderModel = read('src/models/Order.js');
  assert.ok(orderModel.includes('clientPaymentClaimedAt'));
  assert.ok(source.includes('paymentClaimed: Boolean(order.clientPaymentClaimedAt)'));
});

test('the payment panel keeps the same UPI window and never pays from a claim', () => {
  const panel = read('frontend/client-app/src/components/UpiRechargePanel.jsx');

  assert.ok(panel.includes('Open UPI app again'));
  assert.ok(panel.includes('onPaymentClaimed'));
  assert.ok(panel.includes("I've paid"));
  assert.ok(panel.includes('Not yet'));
  assert.ok(panel.includes('Payment Reported'));
  // The claim must not be able to mark anything paid in the UI layer either.
  assert.ok(!panel.includes('PAYMENT_STATUS.PAID'));
  // Claim choice is plan-purchase only and hides the QR until "Not yet".
  assert.ok(panel.includes('recordedPayable && !claimed && (!canAskClaim || payDetailsOpen) && isMobile'));
  assert.ok(panel.includes('recordedPayable && !claimed && (!canAskClaim || payDetailsOpen) && !isMobile'));
  assert.ok(panel.includes('paymentEligibility?.canPay === true'));
  assert.ok(panel.includes('const uri = await onResumePayment()'));
});

test('the reminder reuses the existing order and makes no per-card requests', () => {
  const reminder = read('frontend/client-app/src/components/PendingPaymentReminder.jsx');

  assert.ok(reminder.includes('useOrderNotifications()'));
  assert.ok(reminder.includes('openPaymentWindow(order)'));
  assert.ok(reminder.includes('Pay Now'));
  assert.ok(reminder.includes('Payment Reported – Awaiting Verification'));
  assert.ok(reminder.includes('Payment Successful – Order Approved'));
  assert.ok(reminder.includes('Order Not Approved'));
  assert.ok(!reminder.includes('UpiRechargePanel'));
  assert.ok(reminder.includes('Dismiss'));
  assert.ok(!reminder.includes('localStorage'));

  // Exactly one GET: the on-demand resume call. No list fetch, no per-card call.
  assert.equal((reminder.match(/api\.get\(/g) || []).length, 0);
  // The reminder must never start a new payment or record another attempt.
  assert.ok(!reminder.includes('/client/cart/payment-intent'));
  assert.ok(!reminder.includes('/attempt'));
  assert.ok(!reminder.includes('/client/purchase-cart'));

  const dashboard = read('frontend/client-app/src/pages/Dashboard.jsx');
  assert.ok(dashboard.includes("import PendingPaymentReminder from '../components/PendingPaymentReminder';"));
  assert.ok(dashboard.includes('<PendingPaymentReminder />'));
  assert.ok(!dashboard.includes("api.get('/client/orders')"));
});
