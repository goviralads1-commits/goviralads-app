'use strict';

// Offline contracts for the one-time App Download popup:
//  - anonymous first visit (browser-side one-time marker, no private data)
//  - signed-in clients (server-scoped manual Admin send, atomic display claim)
//  - Admin manual send, status and re-send history
//  - existing login-page Download button stays untouched

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

const popupModel = require('../src/models/AppDownloadPopupSend');
const popupService = require('../src/services/appDownloadPopupService');

const clientRequire = createRequire(path.join(root, 'frontend/client-app/package.json'));
const { transformSync } = clientRequire('esbuild');

function loadClientModule(relativePath) {
  const source = read(`frontend/client-app/src/${relativePath}`);
  const module = { exports: {} };
  vm.runInNewContext(transformSync(source, { loader: 'js', format: 'cjs' }).code, {
    module,
    exports: module.exports,
    URL,
    Date,
    globalThis: {},
    navigator: {},
  });
  return module.exports;
}

const popupUtils = loadClientModule('utils/appDownloadPopup.js');

function memoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    dump: () => Object.fromEntries(store.entries()),
  };
}

test('model stores one PENDING send per client and keeps SHOWN rows as history', () => {
  assert.deepEqual(popupModel.POPUP_STATUS, { PENDING: 'PENDING', SHOWN: 'SHOWN' });
  assert.deepEqual(popupModel.POPUP_OUTCOME, {
    DOWNLOAD_CLICKED: 'DOWNLOAD_CLICKED',
    CLOSED: 'CLOSED',
  });

  const paths = popupModel.schema.paths;
  assert.equal(paths.recipientId.options.ref, 'User');
  assert.equal(paths.recipientId.options.required, true);
  assert.equal(paths.sentBy.options.ref, 'User');
  assert.deepEqual(paths.status.enumValues, ['PENDING', 'SHOWN']);
  assert.deepEqual(paths.outcome.enumValues, ['DOWNLOAD_CLICKED', 'CLOSED']);
  assert.equal(paths.outcome.options.default, null);
  assert.equal(paths.shownAt.options.default, null);

  const indexes = popupModel.schema.indexes();
  const pendingIndex = indexes.find(([, options]) => options && options.name === 'one_pending_app_download_popup_per_recipient');
  assert.ok(pendingIndex, 'single pending send index must exist');
  assert.equal(pendingIndex[1].unique, true);
  assert.deepEqual(pendingIndex[1].partialFilterExpression, { status: 'PENDING' });
  assert.ok(indexes.some(([fields]) => fields.recipientId === 1 && fields.sentAt === -1), 'history index must exist');
});

test('download URL sanitizer only accepts the existing enabled absolute http(s) config', () => {
  assert.deepEqual(
    popupService.sanitizeDownloadApp({ enabled: true, url: '  https://apps.example.com/goviralads  ' }),
    { enabled: true, url: 'https://apps.example.com/goviralads' }
  );
  assert.deepEqual(
    popupService.sanitizeDownloadApp({ enabled: true, url: 'http://apps.example.com/app' }),
    { enabled: true, url: 'http://apps.example.com/app' }
  );
  for (const downloadApp of [
    null,
    undefined,
    { enabled: false, url: 'https://apps.example.com/app' },
    { enabled: true, url: '' },
    { enabled: true, url: 'javascript:alert(1)' },
    { enabled: true, url: 'data:text/html,hi' },
    { enabled: true, url: '/relative/path' },
    { enabled: true, url: 'not a url' },
    { enabled: true, url: `https://apps.example.com/${'a'.repeat(2100)}` },
  ]) {
    assert.deepEqual(popupService.sanitizeDownloadApp(downloadApp), { enabled: false, url: '' });
  }
  assert.equal(popupService.isConfiguredDownloadApp({ downloadApp: { enabled: true, url: 'https://apps.example.com/app' } }), true);
  assert.equal(popupService.isConfiguredDownloadApp({ downloadApp: { enabled: false, url: 'https://apps.example.com/app' } }), false);
});

test('serializer exposes only safe popup status fields for Admin history', () => {
  const doc = {
    _id: 'send-1',
    recipientId: 'client-1',
    status: 'SHOWN',
    sentAt: new Date('2026-01-01T10:00:00Z'),
    shownAt: new Date('2026-01-01T10:05:00Z'),
    outcome: 'DOWNLOAD_CLICKED',
    outcomeAt: new Date('2026-01-01T10:06:00Z'),
    sentBy: { _id: 'admin-1', identifier: 'admin@goviralads.com', profile: { name: 'Admin' }, password: 'never-expose' },
  };
  const serialized = popupService.serializeAppDownloadPopupSend(doc);
  assert.deepEqual(Object.keys(serialized).sort(), [
    'id', 'outcome', 'outcomeAt', 'recipientId', 'sentAt', 'sentBy', 'shownAt', 'status',
  ]);
  assert.deepEqual(serialized.sentBy, { id: 'admin-1', identifier: 'admin@goviralads.com', name: 'Admin' });
  assert.equal(JSON.stringify(serialized).includes('never-expose'), false);
  assert.equal(popupService.serializeAppDownloadPopupSend(null), null);
});

test('anonymous first visit writes only a timestamp marker once and never repeats', async () => {
  const storage = memoryStorage();
  const now = () => '2026-01-01T10:00:00.000Z';

  assert.equal(popupUtils.hasSeenAnonymousPopup(storage), false);
  assert.equal(await popupUtils.claimAnonymousPopupDisplay({ storage, locks: null, now }), true);
  assert.equal(popupUtils.hasSeenAnonymousPopup(storage), true);
  assert.deepEqual(storage.dump(), { [popupUtils.ANON_POPUP_STORAGE_KEY]: now() });

  // Refresh / next page load / ignored popup: marker already present.
  assert.equal(await popupUtils.claimAnonymousPopupDisplay({ storage, locks: null, now }), false);
  assert.equal(popupUtils.hasSeenAnonymousPopup(storage), true);
});

test('anonymous claim is single-winner across tabs and fails closed without storage', async () => {
  const shared = memoryStorage();
  let lockCalls = 0;
  const locks = {
    request: async (_name, options, callback) => {
      lockCalls += 1;
      assert.deepEqual(options, { ifAvailable: true });
      return callback(lockCalls === 1 ? { name: 'held-by-first-tab' } : null);
    },
  };

  assert.equal(await popupUtils.claimAnonymousPopupDisplay({ storage: shared, locks }), true);
  assert.equal(await popupUtils.claimAnonymousPopupDisplay({ storage: shared, locks }), false);
  assert.equal(popupUtils.hasSeenAnonymousPopup(shared), true);

  const blockedStorage = memoryStorage();
  const busyLocks = { request: async (_name, _options, callback) => callback(null) };
  assert.equal(await popupUtils.claimAnonymousPopupDisplay({ storage: blockedStorage, locks: busyLocks }), false);
  assert.equal(popupUtils.hasSeenAnonymousPopup(blockedStorage), false);

  const throwingStorage = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  assert.equal(popupUtils.hasSeenAnonymousPopup(throwingStorage), true, 'unreadable storage must fail closed');
  assert.equal(popupUtils.markAnonymousPopupSeen(throwingStorage), false);
  assert.equal(popupUtils.hasSeenAnonymousPopup(null), true, 'missing storage must fail closed');
});

test('client popup routes bind pending, claim and outcome to the logged-in account', () => {
  const source = read('src/routes/clientAppDownloadPopup.js');
  assert.match(source, /router\.use\(authenticateJWT\);/);
  assert.match(source, /router\.use\(requireClient\);/);
  assert.doesNotMatch(source, /req\.body\.recipientId|req\.query\.recipientId/);

  // Pending check is read-only and scoped to the own account.
  const pending = source.slice(source.indexOf("router.get('/pending'"), source.indexOf("router.post('/:sendId/claim'"));
  assert.match(pending, /recipientId: req\.user\.id/);
  assert.match(pending, /status: POPUP_STATUS\.PENDING/);
  assert.doesNotMatch(pending, /findOneAndUpdate|status: POPUP_STATUS\.SHOWN/);

  // Claim atomically flips PENDING -> SHOWN for the own account only, before display.
  const claim = source.slice(source.indexOf("router.post('/:sendId/claim'"), source.indexOf("router.post('/:sendId/outcome'"));
  assert.match(claim, /AppDownloadPopupSend\.findOneAndUpdate\(/);
  assert.match(claim, /recipientId: req\.user\.id/);
  assert.match(claim, /status: POPUP_STATUS\.PENDING/);
  assert.match(claim, /\$set:\s*\{[\s\S]*status: POPUP_STATUS\.SHOWN/);
  assert.match(claim, /shownAt/);
  assert.match(claim, /code: 'ALREADY_SHOWN'/);
  assert.match(claim, /downloadUrl: downloadApp\.url/);

  // Outcome only records how an already-shown popup ended; it never reopens it,
  // and the first recorded outcome is final (retries/competing events are idempotent).
  const outcome = source.slice(source.indexOf("router.post('/:sendId/outcome'"));
  assert.match(outcome, /Object\.values\(POPUP_OUTCOME\)\.includes\(outcome\)/);
  assert.match(outcome, /recipientId: req\.user\.id/);
  assert.match(outcome, /status: POPUP_STATUS\.SHOWN/);
  assert.match(outcome, /outcome: null/);
  assert.match(outcome, /const existing = await AppDownloadPopupSend\.findOne\(/);
  assert.match(outcome, /return res\.json\(\{[\s\S]*success: true,[\s\S]*outcome: existing\.outcome,[\s\S]*outcomeAt: existing\.outcomeAt/);
  assert.match(outcome, /\$set:\s*\{[\s\S]*outcome,[\s\S]*outcomeAt/);
  assert.doesNotMatch(outcome, /PENDING/);

  // The shared existing download destination is read from Settings, never hardcoded.
  assert.match(source, /Settings\.getSettings\(\)/);
  assert.match(source, /sanitizeDownloadApp\(settings && settings\.downloadApp\)/);
  assert.doesNotMatch(source, /play\.google\.com|apps\.apple\.com/);
});

test('Admin manual send enforces auth, client scope, eligibility and a single pending row', () => {
  const source = read('src/routes/adminAppDownloadPopup.js');
  assert.match(source, /router\.use\(authenticateJWT\);/);
  assert.match(source, /router\.use\(requireAdmin\);/);
  assert.match(source, /caller\.role === 'ADMIN' && !caller\.customRole/);
  assert.match(source, /resolveAssignedClientIds\(caller\._id\)/);
  assert.match(source, /role: 'CLIENT', isDeleted: \{ \$ne: true \}/);
  assert.match(source, /client\.status !== 'ACTIVE'/);
  assert.match(source, /!downloadApp\.enabled/);

  const post = source.slice(source.indexOf("router.post('/clients/:clientId/app-download-popup'"));
  assert.match(post, /const \{ eligible, reason \} = getEligibility\(client, downloadApp\)/);
  assert.match(post, /AppDownloadPopupSend\.findOne\(/);
  assert.match(post, /status: POPUP_STATUS\.PENDING/);
  assert.match(post, /res\.status\(409\)/);
  assert.match(post, /AppDownloadPopupSend\.create\(\{[\s\S]*recipientId: client\._id,[\s\S]*sentBy: caller\._id,[\s\S]*status: POPUP_STATUS\.PENDING/);
  assert.match(post, /createErr\.code === 11000/);

  // Manual only: no scheduler, cron, or automatic campaign.
  assert.doesNotMatch(source, /setInterval|node-cron|cron\.schedule|setTimeout\(/);
  assert.match(source, /return res\.status\(201\)/);
});

test('Admin status and re-send history expose send/show/outcome state per client', () => {
  const source = read('src/routes/adminAppDownloadPopup.js');
  const get = source.slice(source.indexOf("router.get('/clients/:clientId/app-download-popup'"), source.indexOf("router.post('/clients/:clientId/app-download-popup'"));
  assert.match(get, /recipientId: client\._id/);
  assert.match(get, /sort\(\{ sentAt: -1, createdAt: -1 \}\)/);
  assert.match(get, /limit\(HISTORY_LIMIT\)/);
  assert.match(get, /populate\('sentBy', 'identifier profile\.name'\)/);
  assert.match(get, /const pending = history\.find\(\(item\) => item\.status === POPUP_STATUS\.PENDING\)/);
  assert.match(get, /lastSentAt: history\[0\]\?\.sentAt \|\| null/);
  assert.match(get, /lastShownAt: lastShown\?\.shownAt \|\| null/);

  // A later manual send creates a brand-new row; existing SHOWN history is never reused.
  const model = read('src/models/AppDownloadPopupSend.js');
  assert.match(model, /One document per manual Admin send/);
  assert.match(model, /partialFilterExpression: \{ status: POPUP_STATUS\.PENDING \}/);
});

test('server mounts dedicated popup routes without editing existing admin/client routers', () => {
  const server = read('src/server.js');
  assert.match(server, /const adminAppDownloadPopupRoutes = require\('\.\/routes\/adminAppDownloadPopup'\);/);
  assert.match(server, /const clientAppDownloadPopupRoutes = require\('\.\/routes\/clientAppDownloadPopup'\);/);
  assert.ok(
    server.indexOf("app.use('/client/app-download-popup', clientAppDownloadPopupRoutes);") < server.indexOf("app.use('/client', clientRoutes);"),
    'client popup router must be mounted before the general client router'
  );
  // Scoped mount: popup auth middleware never runs on unrelated /client routes.
  assert.doesNotMatch(server, /app\.use\('\/client', clientAppDownloadPopupRoutes\)/);
  assert.ok(server.indexOf("app.use('/admin', adminAppDownloadPopupRoutes);") > server.indexOf("app.use('/admin', adminNotificationStatusRoutes);"));
});

test('client first-visit popup is mounted globally and claims before showing', () => {
  const app = read('frontend/client-app/src/App.jsx');
  assert.match(app, /import AppDownloadPopup from '\.\/components\/AppDownloadPopup';/);
  assert.match(app, /userId: null/);
  assert.match(app, /const storedUser = localStorage\.getItem\('user'\);/);
  assert.match(app, /userId = parsedUser\?\.id \? String\(parsedUser\.id\) : null;/);
  assert.match(app, /const \{ isReady, isLoggedIn, userRole, userId \} = useAuth\(\);/);
  assert.match(app, /<AppDownloadPopup authReady=\{isReady\} isLoggedIn=\{isLoggedIn\} userRole=\{userRole\} userId=\{userId\} \/>/);

  const component = read('frontend/client-app/src/components/AppDownloadPopup.jsx');
  assert.match(component, /const EXCLUDED_PATHS = \['\/login', '\/register', '\/unauthorized'\];/);
  assert.match(component, /hasSeenAnonymousPopup\(\)/);
  assert.match(component, /api\.get\('\/public\/agency-info'\)/);
  assert.match(component, /normalizeDownloadAppLink\(res\.data\?\.downloadApp\)/);
  assert.ok(
    component.indexOf('await claimAnonymousPopupDisplay()') < component.indexOf("setPopup({ mode: 'anonymous', downloadUrl })"),
    'one-time marker must be claimed before the card renders'
  );
  // Another tab claiming the marker dismisses a momentary duplicate.
  assert.match(component, /window\.addEventListener\('storage', onStorage\)/);
  assert.match(component, /event\.key === ANON_POPUP_STORAGE_KEY && event\.newValue/);
  // Logged-in clients never see the anonymous browser popup; they only use server sends.
  assert.match(component, /if \(!authReady \|\| isLoggedIn \|\| excluded \|\| anonStartedRef\.current\) return;/);
  // Client eligibility is bound to the actual signed-in account id.
  assert.match(component, /export default function AppDownloadPopup\(\{ authReady = false, isLoggedIn = false, userRole = null, userId = null \}\)/);
  assert.match(component, /const sessionKey = authReady && isLoggedIn && userRole === 'CLIENT' && userId \? String\(userId\) : null;/);
  assert.match(component, /const eligibleClient = Boolean\(sessionKey\);/);
});

test('account switching, logout and excluded routes invalidate popup state and in-flight claims', () => {
  const component = read('frontend/client-app/src/components/AppDownloadPopup.jsx');

  // Any auth change clears anonymous and manual popups, drops candidates, and
  // invalidates claim requests that were already in flight.
  assert.match(component, /const onAuthChanged = \(\) => \{[\s\S]*sessionEpochRef\.current \+= 1;[\s\S]*claimRequestIdRef\.current \+= 1;[\s\S]*claimInFlightRef\.current = false;[\s\S]*setCandidate\(null\);[\s\S]*setPopup\(null\);/);

  // A different account/session clears all prior state and restarts anonymous checks.
  assert.match(component, /if \(lastSessionRef\.current === sessionKey\) return;[\s\S]*lastSessionRef\.current = sessionKey;[\s\S]*sessionEpochRef\.current \+= 1;[\s\S]*setPopup\(null\);[\s\S]*setCandidate\(null\);/);

  // Hidden popup state never survives navigating to an excluded route.
  assert.match(component, /if \(!excluded\) return;[\s\S]*sessionEpochRef\.current \+= 1;[\s\S]*claimInFlightRef\.current = false;[\s\S]*setPopup\(null\);[\s\S]*setCandidate\(null\);/);

  // Polling and claim responses from a previous session/route are discarded.
  assert.match(component, /sessionEpochRef\.current !== epoch[\s\S]*sessionKeyRef\.current !== expectedSession/);
  assert.match(component, /claimRequestIdRef\.current === requestId[\s\S]*sessionEpochRef\.current === epoch[\s\S]*sessionKeyRef\.current === expectedSession/);
  assert.match(component, /setPopup\(\{[\s\S]*mode: 'manual',[\s\S]*sessionKey: expectedSession,[\s\S]*\}\);/);

  // Rendering is gated by the same identity that claimed the popup.
  assert.match(component, /popup\.mode === 'anonymous'[\s\S]*Boolean\(authReady && !isLoggedIn\)[\s\S]*Boolean\(eligibleClient && popup\.sessionKey === sessionKey\)/);
  assert.match(component, /const visiblePopup = popup && popupMatchesSession && visibleTab && !excluded \? popup : null;/);

  // Polling cleanup removes the interval and every listener on unmount/change.
  assert.match(component, /return \(\) => \{[\s\S]*cancelled = true;[\s\S]*clearInterval\(interval\);[\s\S]*removeEventListener\('focus', checkPending\)[\s\S]*removeEventListener\('online', checkPending\)[\s\S]*removeEventListener\('gva-auth-changed', checkPending\)[\s\S]*removeEventListener\('visibilitychange', onVisibility\)/);
});

test('popup dismissal and download click both hide it, and manual sends report the outcome', () => {
  const component = read('frontend/client-app/src/components/AppDownloadPopup.jsx');
  assert.match(component, /aria-label="Close app download popup"/);
  assert.match(component, /href=\{visiblePopup\.downloadUrl\}/);
  assert.match(component, /target="_blank"/);
  assert.match(component, /rel="noopener noreferrer"/);
  assert.match(component, /Download App/);
  assert.match(component, /Not now/);
  assert.match(component, /onClick=\{closePopup\}/);
  assert.match(component, /onClick=\{handleDownload\}/);
  assert.match(component, /const closePopup = useCallback\(\(\) => \{[\s\S]*recordOutcome\(current, 'CLOSED'\);[\s\S]*setPopup\(null\);/);
  assert.match(component, /const handleDownload = useCallback\(\(\) => \{[\s\S]*recordOutcome\(current, 'DOWNLOAD_CLICKED'\);[\s\S]*setPopup\(null\);/);
  // Manual display uses the atomic server claim and never displays on failure.
  assert.match(component, /api\.post\(`\/client\/app-download-popup\/\$\{candidate\.id\}\/claim`\)/);
  assert.match(component, /api\.post\(`\/client\/app-download-popup\/\$\{currentPopup\.sendId\}\/outcome`, \{ outcome \}\)/);
  assert.match(component, /api\.get\('\/client\/app-download-popup\/pending'\)/);
  assert.match(component, /data-app-download-popup-dialog/);
  // Overlay sits above cookie consent; mobile/desktop framing and touch target.
  assert.match(component, /zIndex: 10000/);
  assert.match(component, /width: '100%', maxWidth: '430px', maxHeight: '92vh', overflowY: 'auto'/);
  assert.match(component, /padding: '16px'/);
  assert.match(component, /width: '44px', height: '44px'/);
});

test('login-page Download button keeps its existing config-driven markup and behavior', () => {
  const login = read('frontend/client-app/src/components/LoginForm.jsx');
  assert.match(login, /const getDownloadAppLink = \(downloadApp\) => \{/);
  assert.match(login, /\/public\/agency-info/);
  assert.match(login, /\{\/\* Download App — destination URL is admin-configured, never hardcoded \*\/\}/);
  assert.match(login, /\{getDownloadAppLink\(downloadApp\) && \([\s\S]*?<a href=\{getDownloadAppLink\(downloadApp\)\} target="_blank" rel="noopener noreferrer" style=\{\{ textDecoration: 'none' \}\} title="Download App">/);
  // The new popup must never render on the login route or replace that anchor.
  const component = read('frontend/client-app/src/components/AppDownloadPopup.jsx');
  assert.match(component, /EXCLUDED_PATHS = \['\/login'/);
  assert.doesNotMatch(component, /getDownloadAppLink/);
});

test('Admin client detail offers manual send, live status, and re-send history UI', () => {
  const detail = read('frontend/admin-panel/src/pages/ClientDetail.jsx');
  assert.match(detail, /'appPopup'/);
  assert.match(detail, /tab === 'appPopup' \? 'App Popup'/);
  assert.match(detail, /api\.get\(`\/admin\/clients\/\$\{clientId\}\/app-download-popup`\)/);
  assert.match(detail, /api\.post\(`\/admin\/clients\/\$\{clientId\}\/app-download-popup`\)/);
  assert.match(detail, /Send App Download Popup/);
  assert.match(detail, /Send Again \(Manual\)/);
  assert.match(detail, /Pending Delivery/);
  assert.match(detail, /Send History/);
  assert.match(detail, /item\.status === 'SHOWN' \? 'SHOWN' : 'PENDING'/);
  assert.match(detail, /Download clicked/);
  assert.match(detail, /Closed by client/);
  assert.match(detail, /appPopupStatus\.eligible/);
  assert.match(detail, /appPopupStatus\.lastShownAt/);
});

