// Regression checks for the Cart zero-Credits display.
//
// When a Plan has no payable Credits price the Cart must not print "0 credits"
// anywhere: per-item price, per-item subtotal, order summary, sticky CTA, modal
// line amounts, modal details and the insufficient-credits warning. Only the
// display changes: totals, payloads and endpoints stay exactly as they were.
// No database, no network.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const cart = read('frontend/client-app/src/pages/Cart.jsx');
const context = read('frontend/client-app/src/context/CartContext.jsx');

const count = (haystack, needle) => haystack.split(needle).length - 1;

test('1. one page-level gate mirrors the checkout price check', () => {
  assert.match(cart, /const cartCreditsAvailable = cartItems\.length > 0 && cartItems\.every\(item => hasPayableCredits\(item\.price\)\);/);
  assert.match(cart, /const hasPayableCredits = \(value\) => typeof value === 'number' && Number\.isFinite\(value\) && value > 0;/);
});

test('2. the per-item price shows Unavailable instead of 0 credits', () => {
  assert.match(cart, /\{hasPayableCredits\(item\.price\) \? `\$\{item\.price\} credits` : 'Unavailable'\}/);
  // The bare JSX expression must not survive (the guarded template is fine).
  assert.doesNotMatch(cart, /(?<![$`])\{item\.price\} credits/);
});

test('3. the per-item subtotal is not rendered without a Credits price', () => {
  assert.match(cart, /\{\(item\.quantity \|\| 1\) > 1 && hasPayableCredits\(item\.price\) && \(/);
});

test('4. the summary, the total and the sticky CTA say Credits unavailable', () => {
  assert.equal(count(cart, "'Credits unavailable'"), 3);
  assert.match(cart, /\{cartCreditsAvailable \? `\$\{cartTotal\.toLocaleString\(\)\} credits` : 'Credits unavailable'\}/);
  // No unguarded credits total may survive in the summary or the CTA.
  assert.equal(count(cart, '{cartTotal.toLocaleString()} credits</span>'), 0);
  assert.equal(count(cart, '{cartTotal.toLocaleString()} credits</div>'), 0);
});

test('5. the available-credits row is hidden when Credits cannot be used', () => {
  assert.match(cart, /\{cartCreditsAvailable && walletBalance !== null && \(/);
});

test('6. no insufficient-credits warning can appear while Wallet is disabled', () => {
  assert.match(cart, /\{cartCreditsAvailable && insufficientBalance && \(/);
  assert.match(cart, /\{creditsAvailable && insufficientBalance && \(/);
  assert.equal(count(cart, '{insufficientBalance && ('), 0);
});

test('7. modal line amounts and details use the same gate', () => {
  assert.match(cart, /: \(hasPayableCredits\(item\.price\) \? item\.price \* item\.quantity : null\)\)\}<\/span>/);
  assert.match(cart, /: 'Credits Payment: not configured for this plan'\}<\/p>/);
  assert.match(cart, /`Credits Payment: \$\{item\.price\.toLocaleString\(\)\} credits per package`/);
});

test('8. no payment calculation or payload changed', () => {
  // Cart context total formula is untouched.
  assert.match(context, /const cartTotal = cartItems\.reduce\(\(sum, item\) => sum \+ \(\(item\.price \|\| 0\) \* \(item\.quantity \|\| 1\)\), 0\);/);
  assert.match(context, /price: plan\.offerPrice \?\? plan\.creditCost \?\? 0, upiPrice: plan\.upiPrice \?\? null/);
  // Cart.jsx amounts and requests are untouched.
  assert.match(cart, /const creditTotal = modalItems\.reduce\(\(sum, item\) => sum \+ item\.price \* item\.quantity, 0\);/);
  assert.match(cart, /const upiTotal = upiAvailable \? Math\.round\(modalItems\.reduce\(\(sum, item\) => sum \+ item\.upiPrice \* item\.quantity, 0\) \* 100\) \/ 100 : null;/);
  assert.match(cart, /const selectedTotal = paymentMethod === 'UPI' \? upiTotal : \(creditsAvailable \? creditTotal : null\);/);
  assert.match(cart, /\{ items: buildItemsPayload\(\), expectedTotal: creditTotal \}/);
  assert.match(cart, /\{ items: buildItemsPayload\(\), expectedTotal: upiTotal \}/);
  assert.match(cart, /api\.post\('\/client\/purchase-cart'/);
  assert.match(cart, /api\.post\('\/client\/cart\/payment-intent'/);
});

test('9. the payment-method visibility fix is still in place', () => {
  assert.match(cart, /const creditsAvailable = modalItems\.length > 0 && modalItems\.every\(item => hasPayableCredits\(item\.price\)\);/);
  assert.match(cart, /const upiAvailable = modalItems\.length > 0 && modalItems\.every\(item => hasPayableUpi\(item\.upiPrice\)\);/);
  assert.match(cart, /disabled=\{purchasing \|\| planUpi\.loading \|\| !creditsAvailable\}/);
  assert.match(cart, /disabled=\{purchasing \|\| planUpi\.loading \|\| !upiAvailable\}/);
});
