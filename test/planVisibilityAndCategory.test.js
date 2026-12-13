// Regression pins for the "Hide, Publish and Category" fix.
//
// Marketplace availability (isActivePlan) and the assigned category are
// operational Plan controls. They write straight to the live record so the
// Admin Hide/Publish button and the Category selector take effect on the client
// site; only public copy waits in a publication draft. Activation still has to
// clear the existing publication gate.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FIELDS, pickContent } = require('../src/services/contentPublicationService');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('1. visibility and category never wait in a publication draft', () => {
  for (const field of ['isActivePlan', 'categoryId']) {
    assert.ok(!FIELDS.plan.includes(field), `${field} must write to the live plan`);
  }
  for (const field of ['title', 'description', 'upiPrice', 'offerPrice', 'creditCost', 'visibility', 'allowedClients', 'milestones']) {
    assert.ok(FIELDS.plan.includes(field), `${field} must stay in the publication draft`);
  }
  assert.deepEqual(
    pickContent('plan', { title: 'Plan', isActivePlan: false, categoryId: 'category-1' }),
    { title: 'Plan' }
  );
});

test('2. activating a plan still passes the publication gate', () => {
  const adminSource = read('src/routes/admin.js');
  assert.match(
    adminSource,
    /updates\.isActivePlan === true && task\.isListedInPlans[\s\S]{0,220}validateContent\('plan'/,
    'Publish must keep the service-completeness gate'
  );
});

test('3. the plan list toggle reports a live change, not a draft', () => {
  const plans = read('frontend/admin-panel/src/pages/Plans.jsx');
  assert.match(plans, /api\.patch\(`\/admin\/tasks\/\$\{planId\}`, \{ isActivePlan: !currentStatus \}\)/);
  assert.doesNotMatch(plans, /Visibility change saved as draft/);
});

test('4. the plan form still sends categoryId so the move applies on save', () => {
  const detail = read('frontend/admin-panel/src/pages/PlanDetail.jsx');
  assert.match(detail, /categoryId: formData\.categoryId \|\| null,/);
});

test('5. a Main Admin is not told that only a Main Admin can publish', () => {
  const panel = read('frontend/admin-panel/src/components/PublicationPanel.jsx');
  assert.match(panel, /import \{ getPermissions \} from '\.\.\/services\/authService'/);
  assert.doesNotMatch(panel, /<p>Only a Main Admin can publish\./, 'the notice must not render unconditionally');
  assert.match(panel, /isMainAdmin \? '' : 'Only a Main Admin can publish\. '/);
});
