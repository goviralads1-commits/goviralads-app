// Regression pins for the approved "Fix Plan Config Features" work.
//
// These six Plan fields were sent by the Admin UI but silently dropped by the
// create endpoint, so every Plan always saved the schema defaults. The fixes
// are already in place; these checks keep them from regressing.
//
// Static source checks only: no database, no network, no server boot.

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
  for (const field of PLAN_CONFIG_FIELDS) {
    // Destructured from the payload, not left to the schema defaults.
    assert.match(route, new RegExp(`\\n\\s+${field},`), `${field} must be destructured from the payload`);
  }
  assert.match(route, /visibility: visibility \|\| 'PUBLIC',/);
  // Selected-only visibility never leaks a stale allow list into public Plans.
  assert.match(route, /allowedClients: visibility === 'SELECTED' \? \(allowedClients \|\| \[\]\) : \[\],/);
  assert.match(route, /requireLink: requireLink \|\| false,/);
  assert.match(route, /requireCustomInput: requireCustomInput \|\| false,/);
  assert.match(route, /customInputLabel: customInputLabel \|\| '',/);
  assert.match(route, /customInputPlaceholder: customInputPlaceholder \|\| '',/);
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
