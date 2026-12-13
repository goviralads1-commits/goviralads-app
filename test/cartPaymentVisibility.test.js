// Regression checks for Cart payment-method visibility.
//
// Only a method whose price is a real positive amount may be offered. The UI
// gate must mirror the backend guards exactly; the amounts themselves are not
// recalculated here. The client-app JSX cannot be imported offline, so the
// call sites are pinned the same way the other UI wiring tests do it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const cart = read('frontend/client-app/src/pages/Cart.jsx');
const clientSource = read('src/routes/client.js');
const { validCreditPrice, upiPrice } = require('../src/utils/planCommerce');
const { PLANS } = require('../src/scripts/gvaPlanCatalog');
const { buildPlanDoc } = require('../src/scripts/seedGvaPlans');

// Same expression the Cart uses when it refreshes plan prices for the modal.
const cartCreditPrice = (plan) => plan.offerPrice ?? plan.creditCost ?? 0;

test('1. both payment methods are gated by a real payable price', () => {
  assert.match(cart, /const hasPayableCredits = \(value\) => typeof value === 'number' && Number\.isFinite\(value\) && value > 0;/);
  assert.match(cart, /const hasPayableUpi = \(value\) => typeof value === 'number' && Number\.isFinite\(value\) && value >= 1/);
  assert.match(cart, /Math\.abs\(value \* 100 - Math\.round\(value \* 100\)\) < 0\.000001/);
  assert.match(cart, /const creditsAvailable = modalItems\.length > 0 && modalItems\.every\(item => hasPayableCredits\(item\.price\)\);/);
  assert.match(cart, /const upiAvailable = modalItems\.length > 0 && modalItems\.every\(item => hasPayableUpi\(item\.upiPrice\)\);/);
});

test('2. an unavailable Wallet option is disabled, marked off and not selectable', () => {
  assert.match(cart, /aria-checked=\{paymentMethod === 'WALLET' && creditsAvailable\}/);
  assert.match(cart, /aria-disabled=\{!creditsAvailable\}/);
  assert.match(cart, /onClick=\{\(\) => \{ if \(!creditsAvailable\) return; setPaymentMethod\('WALLET'\); setSubmitError\(''\); \}\}/);
  assert.match(cart, /disabled=\{purchasing \|\| planUpi\.loading \|\| !creditsAvailable\}/);
  assert.match(cart, /cart-pay--on' : ''\}\$\{!creditsAvailable \? ' cart-pay--off' : ''\}/);
  assert.match(cart, /Credits price is not configured for this plan/);
});

test('3. an unavailable UPI option is disabled, marked off and not selectable', () => {
  assert.match(cart, /aria-checked=\{paymentMethod === 'UPI' && upiAvailable\}/);
  assert.match(cart, /aria-disabled=\{!upiAvailable\}/);
  assert.match(cart, /onClick=\{\(\) => \{ if \(!upiAvailable\) return; setPaymentMethod\('UPI'\); setSubmitError\(''\); \}\}/);
  assert.match(cart, /disabled=\{purchasing \|\| planUpi\.loading \|\| !upiAvailable\}/);
  assert.match(cart, /\$\{!upiAvailable \? ' cart-pay--off' : ''\}/);
  assert.match(cart, /Direct UPI pricing awaiting Admin configuration/);
});

test('4. checkout opens on a method that can actually be paid', () => {
  assert.match(cart, /const creditsPayable = mergedItems\.every\(item => hasPayableCredits\(item\.price\)\);/);
  assert.match(cart, /const upiPayable = mergedItems\.every\(item => hasPayableUpi\(item\.upiPrice\)\);/);
  assert.match(cart, /setPaymentMethod\(creditsPayable \? 'WALLET' : \(upiPayable \? 'UPI' : 'WALLET'\)\);/);
});

test('5. the order cannot be submitted on an unavailable method', () => {
  assert.match(cart, /const isFormValid = modalItems\.length > 0 && \(paymentMethod === 'UPI'\r?\n\s*\? upiAvailable : creditsAvailable && !balanceLoading/);
  assert.match(cart, /if \(!isFormValid\) \{/);
  assert.match(cart, /setSubmitError\(formHint \|\| 'Complete the required details to continue\.'\);/);
  assert.match(cart, /disabled=\{purchasing \|\| planUpi\.loading \|\| !isFormValid \|\| \(paymentMethod === 'WALLET' && insufficientBalance\)\}/);
});

test('6. the client is told why a method is missing', () => {
  assert.match(cart, /if \(!creditsAvailable && !upiAvailable\) return 'No payment method is configured for this plan yet\. Please contact support before ordering\.';/);
  assert.match(cart, /if \(paymentMethod === 'WALLET' && !creditsAvailable\) return 'Credits payment is not configured for this plan\. Pay via UPI instead\.';/);
  assert.match(cart, /const selectedTotal = paymentMethod === 'UPI' \? upiTotal : \(creditsAvailable \? creditTotal : null\);/);
});

test('7. no price, total or expectedTotal calculation changed', () => {
  assert.match(cart, /price: plan\.offerPrice \?\? plan\.creditCost \?\? 0, upiPrice: plan\.upiPrice \?\? null/);
  assert.match(cart, /const creditTotal = modalItems\.reduce\(\(sum, item\) => sum \+ item\.price \* item\.quantity, 0\);/);
  assert.match(cart, /const upiTotal = upiAvailable \? Math\.round\(modalItems\.reduce\(\(sum, item\) => sum \+ item\.upiPrice \* item\.quantity, 0\) \* 100\) \/ 100 : null;/);
  assert.match(cart, /\{ items: buildItemsPayload\(\), expectedTotal: creditTotal \}/);
  assert.match(cart, /\{ items: buildItemsPayload\(\), expectedTotal: upiTotal \}/);
  assert.match(cart, /const response = await api\.post\('\/client\/purchase-cart'/);
  assert.match(cart, /const response = await api\.post\('\/client\/cart\/payment-intent'/);
});

test('8. the backend still rejects the same unavailable prices', () => {
  // Credits: a zero/missing price is refused before any deduction.
  assert.match(clientSource, /const unitPrice = validCreditPrice\(plan\);/);
  assert.match(clientSource, /code: 'PLAN_CREDITS_PRICE_MISSING'/);
  // UPI: the draft builder refuses a Plan without a valid INR price.
  assert.match(clientSource, /if \(upiPrice\(plan\) === null\) return \{ error:/);
  // The UI predicate and the backend helpers agree on every shape below.
  const shapes = [
    { creditCost: 0 },
    { creditCost: 0, offerPrice: 0 },
    { creditCost: 0, offerPrice: -5 },
    { creditCost: 0, offerPrice: NaN },
    { creditCost: 0, offerPrice: Infinity },
    { creditCost: 0, offerPrice: 150 },
    { creditCost: 250, offerPrice: 200 },
  ];
  for (const shape of shapes) {
    const uiPrice = cartCreditPrice(shape);
    const offered = typeof uiPrice === 'number' && Number.isFinite(uiPrice) && uiPrice > 0;
    assert.equal(offered, validCreditPrice(shape) !== null, JSON.stringify(shape));
  }
  const upiShapes = [null, 0, -1, 0.5, 1, 1.001, 600, 600.25, NaN, Infinity];
  const uiOffersUpi = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 1
    && Math.abs(value * 100 - Math.round(value * 100)) < 0.000001;
  for (const value of upiShapes) {
    assert.equal(uiOffersUpi(value), upiPrice({ upiPrice: value }) !== null, `upiPrice ${String(value)}`);
  }
});

test('9. the new catalogue offers UPI only where priced and never Credits', () => {
  const priced = PLANS.filter((plan) => typeof plan.upiPrice === 'number');
  assert.equal(priced.length, 15);
  for (const plan of PLANS) {
    const doc = buildPlanDoc(plan, 'category-id');
    const creditsOffered = cartCreditPrice(doc) > 0;
    assert.equal(creditsOffered, false, `${plan.title} must not offer Credits yet`);
    assert.equal(validCreditPrice(doc), null);
    const upiOffered = typeof doc.upiPrice === 'number' && Number.isFinite(doc.upiPrice) && doc.upiPrice > 0;
    assert.equal(upiOffered, typeof plan.upiPrice === 'number', `${plan.title} UPI availability`);
  }
});
