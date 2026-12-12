/**
 * Pure-function guards for the direct-purchase funnel: the credit/UPI price
 * split and the UPI payment-window eligibility. No database, no network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { creditPrice, upiPrice, publicCommerce } = require('../src/utils/planCommerce');
const { getOrderPaymentEligibility } = require('../src/utils/orderPaymentEligibility');

const VALID_URI = 'upi://pay?pa=goviralads@upi&am=2499.00&cu=INR&tr=PLN-1234';

function windowPair(overrides = {}) {
  const intent = {
    _id: 'intent-1',
    clientId: 'client-1',
    purpose: 'PLAN_PURCHASE',
    status: 'CONSUMED',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    amount: 2499,
    reference: 'PLN-1234',
    upiIdSnapshot: 'goviralads@upi',
    upiUri: VALID_URI,
    ...overrides.intent,
  };
  const order = {
    paymentMethod: 'UPI',
    orderStatus: 'PENDING_APPROVAL',
    paymentStatus: 'PENDING',
    clientPaymentClaimedAt: null,
    intentId: 'intent-1',
    clientId: 'client-1',
    totalAmount: 2499,
    paymentReference: 'PLN-1234',
    ...overrides.order,
  };
  return { intent, order };
}

test('credits and rupees stay separate denominations', () => {
  // The advertised credit price is the offer price when present.
  assert.equal(creditPrice({ creditCost: 3000, offerPrice: 2500 }), 2500);
  assert.equal(creditPrice({ creditCost: 3000 }), 3000);
  // A credit balance never becomes an INR price by numeric coincidence.
  const plan = { creditCost: 5000, offerPrice: 5000 };
  assert.equal(upiPrice(plan), null);
  assert.equal(publicCommerce(plan).upiPrice, null);
});

test('only a finite two-decimal price of at least 1 can enable direct UPI', () => {
  for (const bad of [undefined, null, 0, -10, 0.5, 1.001, Infinity, NaN, '2499']) {
    assert.equal(upiPrice({ upiPrice: bad }), null, `expected ${String(bad)} to be rejected`);
  }
  assert.equal(upiPrice({ upiPrice: 2499 }), 2499);
  assert.equal(upiPrice({ upiPrice: 4200.25 }), 4200.25);
});

test('public commerce payload never exposes the credit price as a rupee price', () => {
  const plan = { creditCost: 40000, offerPrice: 35000, allInclusive: true, estimatedResults: 'target reach' };
  const commerce = publicCommerce(plan);
  assert.equal(commerce.upiPrice, null);
  assert.equal(commerce.allInclusive, true);
  assert.equal(commerce.estimatedResults, 'target reach');
});

test('a matching, unexpired, unclaimed window is payable', () => {
  const { intent, order } = windowPair();
  assert.deepEqual(getOrderPaymentEligibility(order, intent), {
    canPay: true,
    reason: null,
    expiresAt: intent.expiresAt,
  });
});

test('a tampered amount, reference or payee is refused', () => {
  const { intent, order } = windowPair({ order: { totalAmount: 1 } });
  assert.equal(getOrderPaymentEligibility(order, intent).reason, 'WINDOW_MISMATCH');

  const wrongReference = windowPair({ order: { paymentReference: 'PLN-9999' } });
  assert.equal(getOrderPaymentEligibility(wrongReference.order, wrongReference.intent).reason, 'WINDOW_MISMATCH');

  const wrongPayee = windowPair({
    intent: { upiUri: VALID_URI.replace('goviralads@upi', 'attacker@upi') },
  });
  assert.equal(getOrderPaymentEligibility(wrongPayee.order, wrongPayee.intent).reason, 'WINDOW_MISMATCH');
});

test('expired, already-claimed and non-UPI orders cannot be paid again', () => {
  const expired = windowPair({ intent: { expiresAt: new Date(Date.now() - 1000).toISOString() } });
  assert.equal(getOrderPaymentEligibility(expired.order, expired.intent).reason, 'WINDOW_EXPIRED');

  const claimed = windowPair({ order: { clientPaymentClaimedAt: new Date().toISOString() } });
  assert.equal(getOrderPaymentEligibility(claimed.order, claimed.intent).reason, 'AWAITING_VERIFICATION');

  const walletOrder = windowPair({ order: { paymentMethod: 'WALLET' } });
  assert.equal(getOrderPaymentEligibility(walletOrder.order, walletOrder.intent).reason, 'NOT_UPI');

  const unpaid = windowPair({ order: { orderStatus: 'APPROVED', paymentStatus: 'PAID' } });
  assert.equal(getOrderPaymentEligibility(unpaid.order, unpaid.intent).reason, 'ORDER_NOT_PAYABLE');
});

test('a reused or foreign intent cannot unlock the window', () => {
  const reused = windowPair({ intent: { status: 'OPEN' } });
  assert.equal(getOrderPaymentEligibility(reused.order, reused.intent).reason, 'WINDOW_INVALID');

  const foreign = windowPair({ intent: { clientId: 'client-2' } });
  assert.equal(getOrderPaymentEligibility(foreign.order, foreign.intent).reason, 'WINDOW_UNAVAILABLE');

  const reusedForOrder = windowPair({ intent: { _id: 'intent-2' } });
  assert.equal(getOrderPaymentEligibility(reusedForOrder.order, reusedForOrder.intent).reason, 'WINDOW_UNAVAILABLE');
});
