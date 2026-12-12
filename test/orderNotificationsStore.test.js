'use strict';

// Dependency-injected client store tests; no browser, credentials, or API traffic.
const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const load = () => import(pathToFileURL(path.join(__dirname, '../frontend/client-app/src/services/orderNotifications.js')).href);
const loadUtils = () => import(pathToFileURL(path.join(__dirname, '../frontend/client-app/src/utils/pendingPlanPayments.js')).href);
const timestamp = '2026-12-07T12:00:00.000Z';
const order = patch => ({ id: 'one', paymentMethod: 'UPI', paymentStatus: 'PENDING', orderStatus: 'PENDING_APPROVAL',
  paymentClaimed: false, paymentEligibility: { canPay: true, expiresAt: '2099-01-01T00:00:00.000Z' }, ...patch });
const result = orders => ({ data: { orders } });
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const flush = () => new Promise(resolve => setImmediate(resolve));

async function fixture(overrides = {}) {
  const module = await load();
  let session = { id: 'client-a', token: 'test-a' };
  let time = 0;
  const memory = new Map();
  const broadcasts = [];
  const calls = [];
  const api = Object.fromEntries(['get', 'post', 'patch'].map(method => [method, async (...args) => {
    calls.push([method, ...args]);
    if (overrides[method]) return overrides[method](...args);
    if (method === 'get') return result([order()]);
    if (method === 'patch') return { data: { id: args[0].split('/')[3], dismissedAt: timestamp } };
    return { data: {} };
  }]));
  const storage = overrides.storage || { getItem: key => memory.get(key), setItem: (key, value) => memory.set(key, value) };
  const store = module.createOrderNotificationStore({ api, storage, getSession: () => session,
    now: () => time, onDismiss: event => broadcasts.push(event) });
  return { ...module, store, calls, memory, broadcasts, setSession(value) { session = value; }, tick(ms) { time += ms; } };
}

test('guest and non-client sessions do not fetch orders', async () => {
  const f = await fixture(); f.setSession(null);
  assert.deepEqual(await f.store.refresh(), []); assert.equal(f.calls.length, 0);
  const storage = value => ({ getItem: key => key === 'token' ? 'test' : JSON.stringify(value) });
  assert.equal(f.readClientOrderSession(storage({ id: 'admin', role: 'ADMIN' })), null);
  assert.deepEqual(f.readClientOrderSession(storage({ _id: 'a', role: 'CLIENT' })), { id: 'a', token: 'test' });
  assert.equal(f.readClientOrderSession({ getItem() { throw new Error('blocked'); } }), null);
});
test('concurrent subscribers, navigation and focus reuse one list request with bounded freshness', async () => {
  const d = deferred(); const f = await fixture({ get: () => d.promise });
  f.store.syncSession(); const generation = f.store.getSnapshot().generation;
  assert.equal(f.store.syncSession(), false); assert.equal(f.store.getSnapshot().generation, generation);
  const unsubscribe = f.store.subscribe(() => {});
  const a = f.store.refresh(); const b = f.store.refresh(); assert.equal(a, b);
  d.resolve(result([order()])); await a;
  await f.store.refresh(); assert.equal(f.calls.length, 1);
  f.tick(30001); await f.store.refresh(); assert.equal(f.calls.length, 2); unsubscribe();
});
test('a burst of invalidations during load queues only one follow-up', async () => {
  const d = deferred(); let requests = 0;
  const f = await fixture({ get: () => ++requests === 1 ? d.promise : result([order()]) });
  const initial = f.store.refresh();
  for (let i = 0; i < 10; i++) f.store.refresh({ force: true });
  assert.equal(requests, 1); d.resolve(result([order()])); await initial; await flush();
  assert.equal(requests, 2); assert.equal(f.store.getSnapshot().loading, false);
});
test('dismiss waits for persistence, deduplicates taps and affects only the specified order', async () => {
  const d = deferred(); const f = await fixture({ get: () => result([order(), order({ id: 'two' })]), patch: () => d.promise });
  await f.store.refresh(); const a = f.store.dismiss('one'); const b = f.store.dismiss('one');
  assert.equal(a, b); assert.equal(f.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, undefined);
  d.resolve({ data: { id: 'one', dismissedAt: timestamp } }); await a;
  await f.store.dismiss('one');
  assert.equal(f.calls.filter(c => c[0] === 'patch').length, 1);
  assert.equal(f.store.getSnapshot().orders.length, 2);
  assert.equal(f.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, timestamp);
  assert.equal(f.store.getSnapshot().orders[1].clientOrderAlertDismissedAt, undefined);
  assert.deepEqual(f.broadcasts, [{ clientId: 'client-a', id: 'one', dismissedAt: timestamp }]);
});
test('failed dismissal never hides an order and can be retried', async () => {
  let fail = true;
  const f = await fixture({ patch: () => { if (fail) throw new Error('offline'); return { data: { id: 'one', dismissedAt: timestamp } }; } });
  await f.store.refresh(); await assert.rejects(f.store.dismiss('one'), /offline/);
  assert.equal(f.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, undefined);
  fail = false; await f.store.dismiss('one'); assert.equal(f.broadcasts.length, 1);
});
test('a delayed list cannot resurrect a newly dismissed order', async () => {
  const d = deferred(); let slow = false;
  const f = await fixture({ get: () => slow ? d.promise : result([order()]) });
  await f.store.refresh(); slow = true; const refresh = f.store.refresh({ force: true });
  await f.store.dismiss('one'); d.resolve(result([order()])); await refresh;
  assert.equal(f.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, timestamp);
});
test('legacy migration intersects owned UPI outcomes, uses one batch and preserves other-account IDs', async () => {
  const docs = [order({ orderStatus: 'REJECTED' }), order({ id: 'approved', orderStatus: 'APPROVED', paymentStatus: 'PAID' }),
    order({ id: 'pending' }), order({ id: 'wallet', paymentMethod: 'WALLET', orderStatus: 'REJECTED' })];
  const f = await fixture({ get: () => result(docs), post: (url, body) => {
    assert.equal(url, '/client/orders/notification-dismissals/import'); assert.deepEqual(body.orderIds, ['one', 'approved']);
    return { data: { dismissals: body.orderIds.map(id => ({ id, dismissedAt: timestamp })) } };
  } });
  f.memory.set(f.LEGACY_ORDER_ACK_KEY, JSON.stringify({ one: true, approved: true, foreign: true, pending: true, wallet: true }));
  await f.store.refresh(); await f.store.refresh({ force: true });
  assert.equal(f.calls.filter(c => c[0] === 'post').length, 1);
  assert.deepEqual(JSON.parse(f.memory.get(f.LEGACY_ORDER_ACK_KEY)), { foreign: true, pending: true, wallet: true });
  assert.equal(f.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, timestamp);
});
test('migration failure does not flash previously dismissed alerts or erase browser acknowledgments', async () => {
  let fail = true;
  const f = await fixture({ get: () => result([order({ orderStatus: 'REJECTED' })]), post: () => {
    if (fail) throw new Error('offline'); return { data: { dismissals: [{ id: 'one', dismissedAt: timestamp }] } };
  } });
  f.memory.set(f.LEGACY_ORDER_ACK_KEY, '{"one":true}');
  await assert.rejects(f.store.refresh(), /offline/);
  assert.equal(f.store.getSnapshot().ready, false); assert.equal(f.memory.get(f.LEGACY_ORDER_ACK_KEY), '{"one":true}');
  fail = false; await f.store.refresh({ force: true }); assert.equal(f.store.getSnapshot().ready, true);
});
test('existing DB dismissals clean up legacy keys without reimport and storage failures are harmless', async () => {
  const f = await fixture({ get: () => result([order({ orderStatus: 'REJECTED', clientOrderAlertDismissedAt: timestamp })]) });
  f.memory.set(f.LEGACY_ORDER_ACK_KEY, '{"one":true}'); await f.store.refresh();
  assert.equal(f.calls.length, 1); assert.equal(f.memory.get(f.LEGACY_ORDER_ACK_KEY), '{}');
  const blocked = await fixture({ storage: { getItem() { throw new Error('blocked'); } } });
  await blocked.store.refresh(); await blocked.store.dismiss('one');
  assert.equal(blocked.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, timestamp);
});
test('account switch aborts the old list and discards late private responses', async () => {
  const d = deferred(); let calls = 0;
  const f = await fixture({ get: () => ++calls === 1 ? d.promise : result([order({ id: 'new-account-order' })]) });
  const old = f.store.refresh(); const oldSignal = f.calls[0][2].signal;
  f.setSession({ id: 'client-b', token: 'test-b' }); f.store.syncSession();
  assert.equal(oldSignal.aborted, true); assert.deepEqual(f.store.getSnapshot().orders, []);
  await f.store.refresh(); d.resolve(result([order()])); await assert.rejects(old, { name: 'AbortError' });
  assert.equal(f.store.getSnapshot().identity, 'client-b'); assert.equal(f.store.getSnapshot().orders[0].id, 'new-account-order');
});
test('late dismissal or migration response cannot mutate the next account or its local legacy keys', async () => {
  const d = deferred(); const f = await fixture({ patch: () => d.promise });
  await f.store.refresh(); const old = f.store.dismiss('one');
  f.setSession({ id: 'client-b', token: 'test-b' }); f.store.syncSession(); await f.store.refresh();
  d.resolve({ data: { id: 'one', dismissedAt: timestamp } }); await assert.rejects(old, { name: 'AbortError' });
  assert.equal(f.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, undefined); assert.equal(f.broadcasts.length, 0);
  const migration = deferred(); const m = await fixture({ get: () => result([order({ orderStatus: 'REJECTED' })]), post: () => migration.promise });
  m.memory.set(m.LEGACY_ORDER_ACK_KEY, '{"one":true}'); const pending = m.store.refresh(); await flush();
  m.setSession(null); m.store.syncSession(); migration.resolve({ data: { dismissals: [{ id: 'one', dismissedAt: timestamp }] } });
  await assert.rejects(pending, { name: 'AbortError' }); assert.equal(m.memory.get(m.LEGACY_ORDER_ACK_KEY), '{"one":true}');
});
test('same-account token replacement resets state; cross-tab dismissals are account-scoped', async () => {
  const f = await fixture(); await f.store.refresh();
  f.store.receiveDismissal({ clientId: 'other', id: 'one', dismissedAt: timestamp });
  assert.equal(f.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, undefined);
  f.store.receiveDismissal({ clientId: 'client-a', id: 'one', dismissedAt: timestamp });
  assert.equal(f.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, timestamp);
  const generation = f.store.getSnapshot().generation;
  f.setSession({ id: 'client-a', token: 'replacement' }); f.store.syncSession();
  assert.equal(f.store.getSnapshot().generation, generation + 1); assert.deepEqual(f.store.getSnapshot().orders, []);
});
test('manual payment details remain accessible after dismissal and never create an attempt', async () => {
  const f = await fixture({ get: url => url === '/client/orders' ? result([order()]) : { data: {
    order: { id: 'one', status: 'PENDING_APPROVAL', paymentStatus: 'PENDING', paymentEligibility: order().paymentEligibility },
    intent: { id: 'original', upiUri: 'upi://pay?original' },
  } } });
  await f.store.refresh(); await f.store.dismiss('one'); const data = await f.store.paymentWindow('one');
  assert.equal(data.intent.id, 'original'); assert.equal(f.calls.filter(c => c[0] === 'post').length, 0);
  assert.equal(f.store.getSnapshot().orders[0].clientOrderAlertDismissedAt, timestamp);
});
test('claim patches cannot be undone by an older list or payment window response', async () => {
  const list = deferred(), window = deferred(); let slow = false;
  const f = await fixture({ get: url => url === '/client/orders' ? slow ? list.promise : result([order()]) : window.promise,
    post: () => ({ data: { order: { id: 'one', status: 'PENDING_APPROVAL', paymentStatus: 'PENDING', paymentClaimed: true } } }) });
  await f.store.refresh(); slow = true; const refresh = f.store.refresh({ force: true }); const resume = f.store.paymentWindow('one');
  await f.store.claimPayment('one'); list.resolve(result([order()])); await refresh;
  window.resolve({ data: { order: { id: 'one', status: 'PENDING_APPROVAL', paymentStatus: 'PENDING', paymentClaimed: false }, intent: {} } });
  await assert.rejects(resume, /state changed/);
  assert.equal(f.store.getSnapshot().orders[0].paymentClaimed, true);
  assert.equal(f.store.getSnapshot().orders[0].paymentEligibility.canPay, false);
});
test('payment revalidation errors disable stale payment controls', async () => {
  const f = await fixture({ get: url => { if (url !== '/client/orders') throw new Error('unavailable'); return result([order()]); } });
  await f.store.refresh(); await assert.rejects(f.store.paymentWindow('one'), /unavailable/);
  assert.equal(f.store.getSnapshot().orders[0].paymentEligibility.canPay, false);
});
test('new Admin outcomes cannot be overwritten by a concurrent pending claim patch', async () => {
  const d = deferred(); let slow = false;
  const f = await fixture({ get: () => slow ? d.promise : result([order()]), post: () => ({ data: {
    order: { id: 'one', status: 'PENDING_APPROVAL', paymentStatus: 'PENDING', paymentClaimed: true },
  } }) });
  await f.store.refresh(); slow = true; const refresh = f.store.refresh({ force: true });
  await f.store.claimPayment('one');
  d.resolve(result([order({ orderStatus: 'APPROVED', paymentStatus: 'PAID', paymentEligibility: { canPay: false } })]));
  await refresh;
  assert.equal(f.store.getSnapshot().orders[0].orderStatus, 'APPROVED');
  assert.equal(f.store.getSnapshot().orders[0].paymentStatus, 'PAID');
});
test('an already database-dismissed order needs no additional dismissal API request', async () => {
  const f = await fixture({ get: () => result([order({ clientOrderAlertDismissedAt: timestamp })]) });
  await f.store.refresh(); await f.store.dismiss('one'); assert.equal(f.calls.length, 1);
});
test('refresh failure preserves history but disables stale payment eligibility', async () => {
  let fail = false;
  const f = await fixture({ get: () => { if (fail) throw new Error('offline'); return result([order()]); } });
  await f.store.refresh(); fail = true; await assert.rejects(f.store.refresh({ force: true }), /offline/);
  assert.equal(f.store.getSnapshot().orders.length, 1);
  assert.equal(f.store.getSnapshot().orders[0].paymentEligibility.canPay, false);
});
test('an aborted old-account payment window never patches the current account', async () => {
  const d = deferred();
  const f = await fixture({ get: url => url === '/client/orders' ? result([order()]) : d.promise });
  await f.store.refresh(); const pending = f.store.paymentWindow('one');
  f.setSession({ id: 'client-b', token: 'test-b' }); f.store.syncSession(); await f.store.refresh();
  d.reject(new Error('canceled')); await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(f.store.getSnapshot().orders[0].paymentEligibility.canPay, true);
});

test('selectors suppress only the dismissed alert while payment eligibility is independently guarded', async () => {
  const { canPayOrder, selectPendingUpiPlanOrders, selectRecentUpiOutcomes } = await loadUtils();
  const dismissed = order({ clientOrderAlertDismissedAt: timestamp });
  assert.equal(selectPendingUpiPlanOrders([dismissed]).length, 0); assert.equal(canPayOrder(dismissed), true);
  assert.equal(selectRecentUpiOutcomes([order({ orderStatus: 'REJECTED', rejectedAt: new Date(), clientOrderAlertDismissedAt: timestamp })]).length, 0);
  for (const patch of [{ orderStatus: 'REJECTED' }, { paymentStatus: 'PAID' }, { paymentStatus: 'REFUNDED' }, { paymentClaimed: true },
    { paymentEligibility: undefined }, { paymentEligibility: { canPay: false } }, { paymentEligibility: { canPay: true, expiresAt: timestamp } }]) {
    assert.equal(canPayOrder(order(patch), Date.parse(timestamp)), false);
  }
});
