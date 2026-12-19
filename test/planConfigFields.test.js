// Regression pins for the approved "Fix Plan Config Features" work.
//
// These six Plan fields were sent by the Admin UI but silently dropped by the
// create endpoint, so every Plan always saved the schema defaults. The fixes
// are already in place; these checks keep them from regressing.
//
// Static source checks plus one behavioral check on the shared plan validator.
// No database connection, no network and no server boot are used; loading
// crmActions/planActions.js only registers Mongoose schemas.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const adminSource = read('src/routes/admin.js');
const clientSource = read('src/routes/client.js');
const orderModelSource = read('src/models/Order.js');

// Returns one route body: from its declaration up to the next router.* call.
function routeBody(source, declaration) {
  const start = source.indexOf(declaration);
  assert.ok(start > -1, `missing route: ${declaration}`);
  const end = source.indexOf('\nrouter.', start + declaration.length);
  assert.ok(end > start, `missing route boundary after: ${declaration}`);
  return source.slice(start, end);
}

const PLAN_CONFIG_FIELDS = [
  'visibility',
  'allowedClients',
  'requireLink',
  'requireCustomInput',
  'customInputLabel',
  'customInputPlaceholder',
];

test('1. Plan creation accepts and stores all six Plan config fields', () => {
  const route = routeBody(adminSource, "router.post('/tasks/assign'");
  // The PLAN document is no longer assembled inline in the route. It comes from
  // the shared validator that the Manager AI plan action calls too, and the route
  // creates the record from exactly that document - so a field the Admin form
  // sent cannot be dropped on one path and kept on the other.
  assert.match(adminSource, /require\('\.\.\/services\/crmActions\/planActions'\)/);
  assert.match(route, /planDocument = validatePlanCreation\(payload\);/);
  assert.match(route, /await Task\.create\(\{ \.\.\.planDocument,/);

  // Behavioral proof of the original bug class: the six fields must survive the
  // validator rather than fall back to the schema defaults. Driving the checks
  // from PLAN_CONFIG_FIELDS means a seventh field cannot be added without a check.
  const { validatePlanCreation } = require('../src/services/crmActions/planActions');
  const SENT_VALUES = {
    visibility: 'SELECTED',
    allowedClients: ['client-one', 'client-two'],
    requireLink: true,
    requireCustomInput: true,
    customInputLabel: 'Your Instagram handle',
    customInputPlaceholder: '@handle',
  };
  assert.deepEqual(
    Object.keys(SENT_VALUES).sort(),
    [...PLAN_CONFIG_FIELDS].sort(),
    'the fixture must cover exactly the six Plan config fields',
  );

  const built = validatePlanCreation({ title: 'Growth', progressTarget: 10, offerPrice: 500, ...SENT_VALUES });
  for (const field of PLAN_CONFIG_FIELDS) {
    assert.deepEqual(built[field], SENT_VALUES[field], `${field} must be stored, not dropped`);
  }

  // Omitted inputs keep the historical defaults, and a non-SELECTED listing must
  // never carry a stale allow list.
  const DEFAULT_VALUES = {
    visibility: 'PUBLIC',
    allowedClients: [],
    requireLink: false,
    requireCustomInput: false,
    customInputLabel: '',
    customInputPlaceholder: '',
  };
  const bare = validatePlanCreation({
    title: 'Growth',
    progressTarget: 10,
    offerPrice: 500,
    allowedClients: ['client-one'],
  });
  for (const field of PLAN_CONFIG_FIELDS) {
    assert.deepEqual(bare[field], DEFAULT_VALUES[field], `${field} must keep its historical default`);
  }
});

test('2. the Admin task detail returns submitted client inputs', () => {
  const route = routeBody(adminSource, "router.get('/tasks/:taskId'");
  assert.match(route, /clientInputs: task\.clientInputs \|\| \[\],/);
  assert.match(route, /customInputLabel: task\.customInputLabel \|\| '',/);
});

test('3. the Client task detail returns submitted client inputs', () => {
  const route = routeBody(clientSource, "router.get('/tasks/:taskId'");
  assert.match(route, /clientInputs: task\.clientInputs \|\| \[\],/);
  assert.match(route, /customInputLabel: task\.customInputLabel \|\| '',/);
});

test('4. the order snapshot and approval keep the custom input label', () => {
  // Without this schema field Mongoose strict mode strips the label written by
  // the checkout snapshot, so approved Tasks received an empty one.
  assert.match(
    orderModelSource,
    /planSnapshot:\s*\{[\s\S]*?customInputLabel: \{ type: String, default: '' \}/,
    'planSnapshot must persist customInputLabel',
  );

  const route = routeBody(adminSource, "router.post('/orders/:orderId/approve'");
  assert.match(route, /customInputLabel: item\.planSnapshot\?\.customInputLabel \|\| '',/);
  assert.match(route, /clientInputs: item\.inputs && item\.inputs\[i\] \? \[item\.inputs\[i\]\] : \[\],/);
});
