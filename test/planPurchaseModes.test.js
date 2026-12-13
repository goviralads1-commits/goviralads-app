// Purchase-mode contract for the approved ABC-01 and ABC-02 decisions.
//
// These tests never touch a database. They prove that the two monthly Plans
// stay out of BOTH checkout paths even if a price is entered later, that the
// fifteen fixed-price Plans (including both Integration Plans) are normally
// purchasable, and that monthly prices are published as information only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const { PLANS } = require('../src/scripts/gvaPlanCatalog');
const seeder = require('../src/scripts/seedGvaPlans');
const {
  PURCHASE_MODES, purchaseMode, isDirectPurchase, upiPrice, publicCommerce, serviceSnapshot,
} = require('../src/utils/planCommerce');
const { FIELDS, validateContent } = require('../src/services/contentPublicationService');

const INTEGRATION_KEYS = ['payment-gateway-integration', 'other-tool-integration'];
const EXTERNAL_BILLING_KEYS = ['basic-maintenance', 'business-maintenance'];

const APPROVED_INR = {
  'raw-video-editing': 600,
  'fully-ai-video-creation': 999,
  'instagram-2500-views': 600,
  'instagram-20000-views': 2500,
  'instagram-1-lakh-views': 6000,
  'instagram-10-lakh-views': 40000,
  'basic-website-creation': 5000,
  'business-website-creation': 10000,
  'payment-gateway-integration': 1500,
  'other-tool-integration': 600,
  'gmb-4-post-creation': 600,
  'gmb-4-post-publishing': 600,
  'gmb-1-listing-citation': 600,
  'gmb-combo-4-posts': 1000,
  'gmb-combo-4-posts-4-citations': 2000,
};

const byKey = (key) => PLANS.find((plan) => plan.key === key);

test('1. two Maintenance Plans are externally billed and the other fifteen are directly purchasable', () => {
  assert.equal(PLANS.length, 17);
  assert.deepEqual(PLANS.filter((plan) => plan.purchaseMode === 'EXTERNAL_BILLING').map((plan) => plan.key), EXTERNAL_BILLING_KEYS);
  // The Integration Plans buy through the normal cart like every other Plan.
  for (const key of INTEGRATION_KEYS) {
    assert.equal(purchaseMode(byKey(key)), 'DIRECT', `${key} must be directly purchasable`);
  }
  assert.equal(PLANS.filter((plan) => purchaseMode(plan) === 'DIRECT').length, 15);
  assert.deepEqual([...PURCHASE_MODES], ['DIRECT', 'EXTERNAL_BILLING']);
});

test('2. only the monthly Plans lack an online price, and no Plan invents Credits', () => {
  for (const key of EXTERNAL_BILLING_KEYS) {
    const plan = byKey(key);
    assert.equal(plan.upiPrice, null, `${key} must not carry a UPI price`);
    const doc = seeder.buildPlanDoc(plan, 'category-1');
    assert.equal(upiPrice(doc), null, `${key} must not expose a payable UPI price`);
    assert.equal(doc.creditCost, 0, `${key} must not invent a Credits price`);
    assert.equal(doc.showCreditsToClient, false, `${key} must not advertise Credits`);
  }
  // The Integration Plans are ordinary fixed-price purchases with no Credits.
  for (const key of INTEGRATION_KEYS) {
    const plan = byKey(key);
    const doc = seeder.buildPlanDoc(plan, 'category-1');
    assert.equal(upiPrice(doc), plan.upiPrice, `${key} must expose its payable UPI price`);
    assert.equal(doc.creditCost, 0, `${key} must not invent a Credits price`);
    assert.equal(doc.showCreditsToClient, false, `${key} must not advertise Credits`);
  }
  // Legacy documents without the field keep the normal checkout.
  assert.equal(purchaseMode({}), 'DIRECT');
  assert.equal(purchaseMode({ purchaseMode: 'NOT_A_MODE' }), 'DIRECT');
  assert.equal(isDirectPurchase({}), true);
});

test('3. the Integration Plans are fixed-price DIRECT services with no enquiry gate', () => {
  const expected = { 'payment-gateway-integration': 1500, 'other-tool-integration': 600 };
  for (const [key, amount] of Object.entries(expected)) {
    const plan = byKey(key);
    const copy = `${plan.description} ${plan.serviceConditions} ${plan.publicNotes}`;
    assert.equal(plan.upiPrice, amount, key);
    assert.equal(purchaseMode(plan), 'DIRECT', key);
    assert.doesNotMatch(copy, /quote|indicative|onwards|starting point|agree the final price|no online checkout/i, `${key} must not describe an enquiry or a provisional price`);
    // The fixed price reaches the client payload and the order snapshot.
    const doc = seeder.buildPlanDoc(plan, 'category-1');
    assert.equal(publicCommerce(doc).upiPrice, amount, key);
    assert.equal(publicCommerce(doc).purchaseMode, 'DIRECT', key);
    assert.equal(serviceSnapshot(doc).upiPrice, amount, key);
    assert.equal(serviceSnapshot(doc).purchaseMode, 'DIRECT', key);
  }
});

test('4. the Maintenance Plans publish a monthly price and no one-time checkout', () => {
  const expected = { 'basic-maintenance': '₹600', 'business-maintenance': '₹1,000' };
  for (const [key, amount] of Object.entries(expected)) {
    const plan = byKey(key);
    assert.match(plan.description, new RegExp(`${amount} per month`), key);
    assert.match(plan.serviceConditions, new RegExp(`monthly fee is ${amount}, billed monthly in advance outside the app`), key);
    assert.match(plan.serviceConditions, /no online checkout, subscription or automatic renewal/i, key);
    assert.match(plan.publicNotes, /invoiced outside the app/i, key);
    // Monthly is never converted into a one-time price or a prepaid package.
    assert.equal(plan.upiPrice, null, key);
    assert.equal(plan.deliveryDuration, null, key);
    assert.equal(plan.campaignDurationDays, null, key);
    assert.doesNotMatch(`${plan.description} ${plan.serviceConditions} ${plan.publicNotes}`, /one-time|prepaid/i, key);
    const doc = seeder.buildPlanDoc(plan, 'category-1');
    assert.equal(publicCommerce(doc).upiPrice, null, key);
    assert.match(serviceSnapshot(doc).serviceConditions, /billed monthly in advance outside the app/i, key);
  }
});

test('5. purchaseMode survives the seeder, the client payload and the order snapshot', () => {
  for (const plan of PLANS) {
    const expected = plan.purchaseMode || 'DIRECT';
    const doc = seeder.buildPlanDoc(plan, 'category-1');
    assert.equal(doc.purchaseMode, expected, `${plan.key} must project its mode`);
    assert.equal(publicCommerce(doc).purchaseMode, expected, `${plan.key} must expose its mode to clients`);
    assert.equal(serviceSnapshot(doc).purchaseMode, expected, `${plan.key} must keep its mode in the order snapshot`);
  }
});

test('6. all fifteen fixed-price Plans keep their exact approved INR price and stay directly purchasable', () => {
  const fixed = PLANS.filter((plan) => typeof plan.upiPrice === 'number');
  assert.equal(fixed.length, 15);
  for (const plan of fixed) {
    assert.equal(plan.upiPrice, APPROVED_INR[plan.key], `${plan.key} price changed`);
    assert.equal(purchaseMode(plan), 'DIRECT', `${plan.key} must remain directly purchasable`);
  }
});

test('7. the Instagram shortfall policy stays on exactly the four approved Plans', () => {
  const withPolicy = PLANS.filter((plan) => plan.shortfallPolicy);
  assert.equal(withPolicy.length, 4);
  assert.deepEqual(withPolicy.map((plan) => plan.categorySlug), Array(4).fill('instagram-promotion'));
  for (const plan of withPolicy) {
    assert.match(plan.shortfallPolicy, /shortfall will be assessed proportionately/i);
  }
});

test('8. both cart endpoints refuse an EXTERNAL_BILLING Plan before any charge', () => {
  const source = read('src/routes/client.js');
  const commerce = read('src/utils/planCommerce.js');
  assert.match(commerce, /function nonDirectPurchaseError\(plan\)/);
  assert.match(commerce, /code: 'PLAN_EXTERNAL_BILLING'/);
  // The rejected quote-only mode must not survive anywhere in the checkout code.
  assert.doesNotMatch(commerce, /QUOTE_ONLY|PLAN_QUOTE_ONLY|quote-only/i);
  // The route imports the shared guard instead of re-implementing it.
  assert.match(source, /nonDirectPurchaseError.*planCommerce/);

  // UPI payment window: the mode is checked before a QR can be issued.
  const draftStart = source.indexOf('async function buildPlanPurchaseDraft');
  const draft = source.slice(draftStart, draftStart + 6000);
  assert.ok(draftStart > 0);
  assert.match(draft, /nonDirectPurchaseError\(plan\)/);
  assert.ok(
    draft.indexOf('nonDirectPurchaseError(plan)') < draft.indexOf('if (upiPrice(plan) === null)'),
    'the mode check must run before the price check',
  );

  // Credits checkout: the mode is checked before the credit price is used.
  const cartStart = source.indexOf("router.post('/purchase-cart'");
  const cart = source.slice(cartStart, cartStart + 14000);
  assert.ok(cartStart > 0);
  assert.match(cart, /nonDirectPurchaseError\(plan\)/);
  assert.match(cart, /PLAN_CREDITS_PRICE_MISSING/);
  assert.ok(
    cart.indexOf('nonDirectPurchaseError(plan)') < cart.indexOf('const unitPrice = validCreditPrice(plan)'),
    'the mode check must run before the credit amount is charged',
  );
});

test('9. fixed-price Plans keep Add and Book Now; only monthly Plans use Plan Support', () => {
  const detail = read('frontend/client-app/src/pages/PlanDetail.jsx');
  assert.match(detail, /const canCheckoutOnline = purchaseMode === 'DIRECT'/);
  assert.match(detail, /\{!canCheckoutOnline \? \(/);
  assert.match(detail, /Contact Us/);
  assert.doesNotMatch(detail, /Request a Quote|Quote Required|quote-only/i);

  const list = read('frontend/client-app/src/pages/Plans.jsx');
  assert.match(list, /const canCheckoutOnline = purchaseMode === 'DIRECT'/);
  assert.match(list, /\) : !canCheckoutOnline \? \(/);
  assert.match(list, /canCheckoutOnline && isInCart/);
  assert.match(list, /Monthly — billed outside the app/);
  assert.doesNotMatch(list, /Quote only|Get Quote/i);

  const cart = read('frontend/client-app/src/pages/Cart.jsx');
  assert.match(cart, /plan\.purchaseMode !== 'DIRECT'/);
});

test('10. every Plan still passes the publication content gate even without a price', () => {
  // The gate has no price requirement, so the two monthly Plans can be published
  // later by Admin without bypassing it or inventing a price.
  for (const plan of PLANS) {
    const doc = seeder.buildPlanDoc(plan, 'category-1');
    doc.isActivePlan = true;
    assert.doesNotThrow(() => validateContent('plan', doc, true), `${plan.key} must pass the gate`);
  }
});

test('11. publishing content cannot overwrite a Plan purchase mode', () => {
  // purchaseMode is a commercial rule owned by the catalogue/Admin schema, not
  // a content field. The publish flow only $sets the picked content fields, so
  // leaving it out of the allowlist keeps the mode intact across publication.
  assert.equal(FIELDS.plan.includes('purchaseMode'), false);
});
