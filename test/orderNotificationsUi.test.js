'use strict';

// In-memory JSX rendering and deterministic hook fixtures, never screenshots.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..');
const clientRequire = createRequire(path.join(root, 'frontend/client-app/package.json'));
const { transformSync } = clientRequire('esbuild');
const React = clientRequire('react');
const { renderToStaticMarkup } = clientRequire('react-dom/server');
const base = 'frontend/client-app/src/';
const read = file => fs.readFileSync(path.join(root, base, file), 'utf8');
function load(file, overrides = {}, globals = {}, extra = '') {
  const module = { exports: {} };
  vm.runInNewContext(transformSync(read(file) + extra, { loader: 'jsx', format: 'cjs' }).code, {
    module, exports: module.exports, require: name => overrides[name] || clientRequire(name),
    navigator: { userAgent: 'Android' }, Date, ...globals,
  });
  return module.exports;
}
const utils = load('utils/pendingPlanPayments.js');
const pending = patch => ({ id: 'one', orderId: 'ORD-ONE', items: [{ planTitle: 'Campaign' }], totalAmount: 125,
  paymentMethod: 'UPI', paymentStatus: 'PENDING', orderStatus: 'PENDING_APPROVAL',
  paymentEligibility: { canPay: true, expiresAt: '2099-01-01T00:00:00Z' }, ...patch });
const render = (component, props = {}) => renderToStaticMarkup(React.createElement(component, props));
const panel = load('components/UpiRechargePanel.jsx').default;
const panelProps = patch => ({ purpose: 'PLAN_PURCHASE', initialMethod: 'UPI',
  intent: { expiresAt: '2099-01-01T00:00:00Z', amount: 125, upiUri: 'upi://pay?original', upiId: 'merchant@upi' },
  paidRequest: { id: 'one', status: 'PENDING_APPROVAL', paymentStatus: 'PENDING', amount: 125 },
  paymentEligibility: pending().paymentEligibility, onResumePayment: async () => 'upi://pay?original', ...patch });

test('recorded plan UI uses a revalidation button, never an unguarded UPI href', () => {
  const html = render(panel, panelProps());
  assert.match(html, /Open UPI app again/); assert.doesNotMatch(html, /href="upi:/);
});
for (const [label, patch] of Object.entries({ rejected: { paidRequest: { status: 'REJECTED', paymentStatus: 'PENDING' } },
  paid: { paidRequest: { status: 'APPROVED', paymentStatus: 'PAID' } }, refunded: { paidRequest: { status: 'REJECTED', paymentStatus: 'REFUNDED' } },
  claimed: { paymentClaimed: true }, expired: { intent: { expiresAt: new Date(0), upiUri: 'upi://pay?original' } },
  denied: { paymentEligibility: { canPay: false } }, unavailable: { paymentEligibility: null } })) {
  test(`${label} plan UI has no repayment link, QR prompt or Not yet action`, () => {
    const html = render(panel, panelProps({ onPaymentClaimed: async () => true, ...patch }));
    assert.doesNotMatch(html, /Open UPI app again|Still need to pay|Not yet|href="upi:/);
  });
}
test('expired pending order can still report an earlier transfer; reported payment is never called verified', () => {
  const props = panelProps({ onPaymentClaimed: async () => true, intent: { expiresAt: new Date(0) } });
  assert.match(render(panel, props), /I&#x27;ve paid/);
  const claimed = render(panel, { ...props, paymentClaimed: true });
  assert.match(claimed, /Payment Reported/); assert.doesNotMatch(claimed, /I&#x27;ve paid|Payment Successful/);
});
test('wallet and subscription recorded payment presentation remains unchanged', () => {
  for (const purpose of ['WALLET_RECHARGE', 'SUBSCRIPTION']) {
    const html = render(panel, panelProps({ purpose }));
    assert.match(html, /href="upi:\/\/pay\?original"/); assert.doesNotMatch(html, /Not yet|I&#x27;ve paid/);
  }
});
test('Office rendering shares dismissal and Pay Now eligibility with all order states', () => {
  let state = { ready: true, orders: [pending()], dismiss() {} };
  const reminder = load('components/PendingPaymentReminder.jsx', {
    '../utils/pendingPlanPayments': utils,
    '../context/OrderNotificationsContext': { useOrderNotifications: () => state },
    'react-router-dom': { useNavigate: () => () => {} },
  }).default;
  assert.match(render(reminder), /Pay Now/);
  for (const patch of [{ paymentClaimed: true }, { paymentEligibility: { canPay: true, expiresAt: new Date(0) } },
    { orderStatus: 'REJECTED', rejectedAt: new Date() }, { orderStatus: 'APPROVED', paymentStatus: 'PAID', approvedAt: new Date() }]) {
    state = { ...state, orders: [pending(patch)] }; assert.doesNotMatch(render(reminder), /Pay Now/);
  }
  state = { ...state, orders: [pending({ clientOrderAlertDismissedAt: new Date() })] };
  assert.equal(render(reminder), '');
});

function hooks() {
  const values = []; let cursor = 0, dirty = false, effects = [], tree;
  const equal = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: () => ({ Provider: 'provider' }),
    useState(initial) {
      const i = cursor++;
      if (!values[i]) values[i] = { value: typeof initial === 'function' ? initial() : initial };
      return [values[i].value, update => {
        const next = typeof update === 'function' ? update(values[i].value) : update;
        if (!Object.is(next, values[i].value)) { values[i].value = next; dirty = true; }
      }];
    },
    useRef(initial) { const i = cursor++; return values[i] ||= { current: initial }; },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!values[i] || !equal(values[i].deps, deps)) {
        const previous = values[i]; values[i] = { deps };
        effects.push(() => { previous?.cleanup?.(); values[i].cleanup = fn(); });
      }
    },
    useMemo(fn, deps) { const i = cursor++; if (!values[i] || !equal(values[i].deps, deps)) values[i] = { deps, value: fn() }; return values[i].value; },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
  };
  return { react, render(Component, props = {}) {
    let count = 0;
    do {
      assert.ok(count++ < 20, 'render must settle'); dirty = false; cursor = 0; tree = Component(props);
      const pendingEffects = effects; effects = []; pendingEffects.forEach(effect => effect());
    } while (dirty);
    return tree;
  }, cleanup() { values.forEach(value => value?.cleanup?.()); } };
}
const nodes = node => !node || typeof node !== 'object' ? [] : Array.isArray(node)
  ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
const text = node => node == null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node)
  : Array.isArray(node) ? node.map(text).join('') : text(node.props?.children);
const button = (tree, label) => nodes(tree).find(node => node.type === 'button' && text(node) === label);
function popupFixture() {
  const h = hooks(), events = new Map(), dismissed = [], visited = [];
  const state = { identity: 'client', ready: true, orders: [pending(), pending({ id: 'two' })],
    presented: { current: new Set() }, windowData: null, blocked: false, notice: '',
    dismiss: id => { dismissed.push(id); return Promise.resolve(true); }, clearNotice() {} };
  const location = { pathname: '/wallet' };
  const document = { visibilityState: 'visible', querySelector: () => null, activeElement: { focus() {} },
    body: { style: {} }, addEventListener() {}, removeEventListener() {} };
  const Popup = load('components/OrderNotificationPopup.jsx', {
    react: h.react, '../context/OrderNotificationsContext': { useOrderNotifications: () => state },
    './UpiRechargePanel': () => null, '../utils/pendingPlanPayments': utils,
    'react-router-dom': { useLocation: () => location, useNavigate: () => url => visited.push(url) },
  }, { document, window: { addEventListener: (key, fn) => events.set(key, fn), removeEventListener: key => events.delete(key) },
    MutationObserver: class { observe() {} disconnect() {} } }).default;
  return { ...h, state, events, dismissed, visited, location, document, draw: () => h.render(Popup) };
}
test('global popup persists across navigation and X/Dismiss/Escape target only the active order', () => {
  const f = popupFixture(); let tree = f.draw();
  assert.equal(nodes(tree).filter(n => n.props.role === 'dialog').length, 1); assert.match(text(tree), /ORD-ONE/);
  button(tree, 'Dismiss').props.onClick(); assert.deepEqual(f.dismissed, ['one']);
  f.location.pathname = '/plans'; tree = f.draw();
  button(tree, '×').props.onClick(); f.events.get('keydown')({ key: 'Escape', preventDefault() {} });
  assert.deepEqual(f.dismissed, ['one', 'one', 'one']);
  f.state.orders = f.state.orders.map(o => o.id === 'one' ? { ...o, clientOrderAlertDismissedAt: new Date() } : o);
  tree = f.draw(); button(tree, 'Dismiss').props.onClick(); assert.equal(f.dismissed.at(-1), 'two'); f.cleanup();
});
test('global popup pauses for checkout/other dialogs, hides guests and never pays rejected orders', () => {
  const f = popupFixture(); f.state.blocked = true; assert.equal(f.draw(), null);
  f.state.blocked = false; f.state.orders = [pending({ orderStatus: 'REJECTED', rejectedAt: new Date() })];
  const tree = f.draw(); assert.match(text(tree), /Order Not Approved/); assert.equal(button(tree, 'Pay Now'), undefined);
  f.state.identity = null; assert.equal(f.draw(), null); f.cleanup();
});
test('View order does not permanently dismiss or repeatedly reopen the same alert', () => {
  const f = popupFixture(); f.state.orders = [pending()];
  button(f.draw(), 'View order').props.onClick(); assert.equal(f.draw(), null);
  assert.equal(f.dismissed.length, 0); assert.deepEqual(f.visited, ['/orders?orderId=one']); f.cleanup();
});
test('session allows voluntary access to a dismissed order, but closes a newly dismissed active window', async () => {
  const h = hooks();
  let snapshot = { orders: [pending({ clientOrderAlertDismissedAt: 'saved' })] };
  const store = { getSnapshot: () => snapshot, paymentWindow: async () => ({
    order: { id: 'one', paymentEligibility: pending().paymentEligibility }, intent: { upiUri: 'upi://pay?original' },
  }) };
  const Session = load('context/OrderNotificationsContext.jsx', { react: h.react, '../services/api': {},
    '../services/orderNotifications': {}, '../utils/pendingPlanPayments': utils, 'react-router-dom': {} },
  { setTimeout: () => 1, clearTimeout() {} }, '\nexport { OrderSession };').OrderSession;
  let tree = h.render(Session, { store, snapshot });
  await tree.props.value.openPaymentWindow(pending()); tree = h.render(Session, { store, snapshot });
  assert.equal(tree.props.value.windowData.order.id, 'one');
  snapshot = { orders: [pending({ clientOrderAlertDismissedAt: 'new-dismissal' })] };
  tree = h.render(Session, { store, snapshot }); assert.equal(tree.props.value.windowData, null); h.cleanup();
});
test('one expiry-boundary timer updates controls without performing a network request', () => {
  const h = hooks(), timers = [];
  const snapshot = { orders: [pending({ paymentEligibility: { canPay: true, expiresAt: new Date(Date.now() + 5000) } })] };
  const Session = load('context/OrderNotificationsContext.jsx', { react: h.react, '../services/api': {},
    '../services/orderNotifications': {}, '../utils/pendingPlanPayments': utils, 'react-router-dom': {} },
  { setTimeout: (fn, delay) => { timers.push({ fn, delay }); return 1; }, clearTimeout() {} }, '\nexport { OrderSession };').OrderSession;
  const store = {};
  let tree = h.render(Session, { store, snapshot }); assert.equal(timers.length, 1); assert.ok(timers[0].delay <= 5001);
  const before = tree.props.value.clock; timers[0].fn(); tree = h.render(Session, { store, snapshot });
  assert.equal(tree.props.value.clock, before + 1); h.cleanup();
});
test('integration mounts exactly one global popup and preserves independent inbox/history fetching', () => {
  const app = read('App.jsx');
  assert.equal((app.match(/<OrderNotificationPopup\s*\/>/g) || []).length, 1);
  assert.equal((app.match(/<OrderNotificationsProvider>/g) || []).length, 1);
  for (const page of ['pages/Orders.jsx', 'pages/Dashboard.jsx', 'components/PendingPaymentReminder.jsx']) {
    assert.doesNotMatch(read(page), /api\.get\(['"]\/client\/orders['"]/);
  }
  const context = read('context/OrderNotificationsContext.jsx');
  assert.ok(context.indexOf('instance.syncSession();') < context.indexOf('return instance;'));
  assert.match(context, /key=\{snapshot.generation\}/);
  assert.match(read('pages/Cart.jsx'), /notifyOrdersChanged\(\)/);
  assert.doesNotMatch(read('services/orderNotifications.js'), /\/notifications|isRead|readAt|\/attempt|purchase-cart/);
});
