'use strict';

// =============================================================================
// Manager AI — admin confirmation UI tests (offline).
//
// Real JSX is transformed and rendered with the admin panel's own React, and the
// pure state helpers are executed directly. No app startup, no database, no
// network. The point of this file is the security contract: the preview reaches
// the Admin, the one-time confirmation token never does.
// =============================================================================

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const root = path.resolve(__dirname, '..');
const appDir = 'frontend/admin-panel';
const srcRoot = `${appDir}/src`;
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const appRequire = createRequire(path.join(root, `${appDir}/package.json`));
const { transformSync } = appRequire('esbuild');
const React = appRequire('react');
const { renderToStaticMarkup } = appRequire('react-dom/server');

// Values produced inside the module realm carry that realm's prototypes, so every
// structural comparison goes through a host-realm copy first.
const plain = value => JSON.parse(JSON.stringify(value));

// Sibling imports inside the UI files are relative paths and one stylesheet, none
// of which a plain Node test process can resolve. This loader mirrors them.
const loadedModules = new Map();

function resolveSibling(fromFile, specifier) {
  const base = path.posix.join(path.posix.dirname(fromFile), specifier);
  const candidates = [base, `${base}.js`, `${base}.jsx`, `${base}/index.js`, `${base}/index.jsx`];
  const hit = candidates.find(candidate => fs.existsSync(path.join(root, srcRoot, candidate)));
  if (!hit) throw new Error(`Unable to resolve "${specifier}" from ${fromFile}`);
  return hit;
}

function loadUi(relative) {
  if (loadedModules.has(relative)) return loadedModules.get(relative).exports;
  const module = { exports: {} };
  loadedModules.set(relative, module);
  const localRequire = (specifier) => {
    if (specifier === 'react') return React;
    if (specifier === 'react-dom/server') return appRequire('react-dom/server');
    if (specifier.endsWith('.css')) return {};
    if (specifier.startsWith('.')) return loadUi(resolveSibling(relative, specifier));
    return appRequire(specifier);
  };
  const code = transformSync(read(`${srcRoot}/${relative}`), {
    loader: relative.endsWith('.jsx') ? 'jsx' : 'js',
    format: 'cjs',
  }).code;
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require: localRequire,
    console,
    URL,
    AbortController,
  }, { filename: path.join(root, srcRoot, relative) });
  return module.exports;
}

const card = loadUi('components/ManagerAiActionCard.jsx');
const state = loadUi('components/managerActionState.js');
const ActionCard = card.default;
const render = props => renderToStaticMarkup(React.createElement(ActionCard, props));

const NOW = Date.parse('2026-12-19T10:00:00.000Z');
const LIVE_TOKEN = 'ct_9f3a1b7d42e6085c17ba3d0e';

function minutesFromNow(minutes) {
  return new Date(NOW + minutes * 60 * 1000).toISOString();
}

// Faithful copies of what actionRegistry.js produces for each registered action.
const walletProposal = () => ({
  actionId: '6754a00000000000000000a1',
  action: 'propose_wallet_adjustment',
  riskLevel: 'HIGH',
  summary: 'Add 250 wallet credits to Sharma Traders',
  changes: [{ field: 'Wallet credits', from: '350', to: '600' }],
  impact: {
    clientId: '6754a00000000000000000c1',
    clientName: 'Sharma Traders',
    pool: 'walletCredits',
    delta: 250,
    before: 350,
    after: 600,
  },
  expiresAt: minutesFromNow(9),
  reused: false,
});

const createProposal = () => ({
  actionId: '6754a00000000000000000a2',
  action: 'propose_create_client',
  riskLevel: 'HIGH',
  summary: 'Create CLIENT account priya@example.com',
  changes: [
    { field: 'account', from: '(does not exist)', to: 'priya@example.com' },
    { field: 'role', from: '(none)', to: 'CLIENT' },
    { field: 'status', from: '(none)', to: 'ACTIVE' },
    { field: 'wallet', from: '(none)', to: 'created with 0 credits' },
  ],
  impact: { identifier: 'priya@example.com', role: 'CLIENT', status: 'ACTIVE', creditsGranted: 0 },
  expiresAt: minutesFromNow(4),
  reused: false,
});

const updateProposal = () => ({
  actionId: '6754a00000000000000000a3',
  action: 'propose_update_client',
  riskLevel: 'LOW',
  summary: 'Update client Sharma Traders',
  changes: [
    { field: 'Phone', from: '9812340000', to: '9876543210' },
    { field: 'Status', from: 'ACTIVE', to: 'BLOCKED' },
  ],
  impact: { clientId: '6754a00000000000000000c1', clientName: 'Sharma Traders', fields: 2 },
  expiresAt: minutesFromNow(7),
  reused: false,
});

// Task and plan previews carry the record they change, not a client account.
const taskUpdateProposal = () => ({
  actionId: '6754a00000000000000000a4',
  action: 'propose_update_task_details',
  riskLevel: 'LOW',
  summary: 'Update task details: Harness Seeded Task',
  changes: [{ field: 'Priority', from: 'Medium', to: 'High' }],
  impact: { taskId: '6754a00000000000000000d1', title: 'Harness Seeded Task', status: 'PENDING', fields: 1 },
  expiresAt: minutesFromNow(8),
  reused: false,
});

const planDraftProposal = () => ({
  actionId: '6754a00000000000000000a5',
  action: 'propose_edit_plan_details',
  riskLevel: 'LOW',
  summary: 'Draft plan edits for "Harness Seeded Plan"',
  changes: [
    { field: 'title', from: 'Harness Seeded Plan', to: 'Harness Seeded Plan Draft' },
    { field: 'offerPrice', from: '40', to: '55' },
  ],
  impact: {
    planId: '6754a00000000000000000e2',
    title: 'Harness Seeded Plan',
    draftRevision: 'rev-1',
    stagedFields: ['title', 'offerPrice'],
    published: 'false',
  },
  expiresAt: minutesFromNow(8),
  reused: false,
});

// formatAction() shape, as returned by GET /actions and GET /actions/:actionId.
function backendRecord(proposal, overrides = {}) {
  return {
    id: proposal.actionId,
    action: proposal.action,
    riskLevel: proposal.riskLevel,
    status: 'PENDING',
    summary: proposal.summary,
    changes: proposal.changes,
    impact: proposal.impact,
    conversationId: '6754a00000000000000000e1',
    createdAt: minutesFromNow(-1),
    expiresAt: proposal.expiresAt,
    confirmedAt: null,
    executedAt: null,
    cancelledAt: null,
    result: null,
    resultSource: '',
    errorCode: null,
    errorMessage: null,
    ...overrides,
  };
}

// The model file is the single source of truth for action states, so the card is
// checked against it instead of against a copy of the list inside this test.
function extractedConst(name) {
  const source = read('src/models/AiManagerAction.js');
  const match = source.match(new RegExp(`const ${name} = Object\\.freeze\\(\\[([\\s\\S]*?)\\]\\)`));
  if (!match) throw new Error(`${name} is no longer a frozen literal array`);
  return [...match[1].matchAll(/'([A-Z_]+)'/g)].map(entry => entry[1]);
}

const MODEL_STATUSES = extractedConst('ACTION_STATUSES');
const MODEL_TERMINAL = extractedConst('ACTION_TERMINAL_STATUSES');

// ---------------------------------------------------------------------------
// 1. Preview content: action type, client, current vs proposed, financial impact
// ---------------------------------------------------------------------------

test('a pending wallet card shows the action type, the client, both values and the credit impact', () => {
  const html = render({ proposal: walletProposal(), record: null, tokenAvailable: true, now: NOW });
  assert.match(html, /Wallet credit adjustment/);
  assert.match(html, /Affected client: <strong>Sharma Traders<\/strong>/);
  assert.match(html, /Field<\/span>[\s\S]*?Current<\/span>[\s\S]*?Proposed<\/span>/);
  assert.match(html, /Wallet credits<\/span><span[^>]*>350<\/span><span[^>]*>600<\/span>/);
  assert.match(html, /\+250 Wallet credits/);
  assert.match(html, /Balance 350 → 600/);
  assert.match(html, /HIGH RISK/);
  assert.match(html, /Awaiting your confirmation/);
});

test('the financial impact is signed: a debit reads as a removal, not a credit', () => {
  const debit = {
    ...walletProposal(),
    summary: 'Remove 120 wallet credits from Sharma Traders',
    impact: {
      clientId: '6754a00000000000000000c1',
      clientName: 'Sharma Traders',
      pool: 'subscriptionCredits',
      delta: -120,
      before: 500,
      after: 380,
    },
  };
  const html = render({ proposal: debit, record: null, tokenAvailable: true, now: NOW });
  assert.match(html, /-120 Subscription credits \(expiring\)/);
  assert.match(html, /ma-delta-down/);
  assert.doesNotMatch(html, /\+120/);
});

test('a non-financial change renders no credit line, and a zero delta stays silent', () => {
  const update = render({ proposal: updateProposal(), record: null, tokenAvailable: true, now: NOW });
  assert.doesNotMatch(update, /ma-action-impact/);
  assert.match(update, /LOW RISK/);
  assert.match(update, /Affected client: <strong>Sharma Traders<\/strong>/);
  assert.match(update, /BLOCKED/);
  const zero = {
    ...walletProposal(),
    impact: { ...walletProposal().impact, delta: 0 },
  };
  assert.doesNotMatch(render({ proposal: zero, record: null, tokenAvailable: true, now: NOW }), /ma-action-impact/);
});

test('a create card names the account it will open and asks for the password once', () => {
  const html = render({ proposal: createProposal(), record: null, tokenAvailable: true, now: NOW });
  assert.match(html, /Create client account/);
  assert.match(html, /Affected client: <strong>priya@example\.com<\/strong>/);
  assert.match(html, /\(does not exist\)[\s\S]*?priya@example\.com/);
  assert.match(html, /type="password"/);
  assert.match(html, /used once, never stored/);
  // The initial password must not be smuggled in through a multiline composer.
  assert.doesNotMatch(html, /<textarea/);
});

test('task and plan cards without a client account never claim a new client', () => {
  const taskHtml = render({ proposal: taskUpdateProposal(), record: null, tokenAvailable: true, now: NOW });
  assert.match(taskHtml, /Update task details/);
  assert.doesNotMatch(taskHtml, /ma-action-client/);
  assert.doesNotMatch(taskHtml, /New client account/);
  assert.equal(card.affectedClient(taskUpdateProposal(), null), '');

  const planHtml = render({ proposal: planDraftProposal(), record: null, tokenAvailable: true, now: NOW });
  assert.match(planHtml, /Draft plan content changes/);
  assert.doesNotMatch(planHtml, /ma-action-client/);
  assert.doesNotMatch(planHtml, /New client account/);
  assert.equal(card.affectedClient(planDraftProposal(), null), '');

  // A create-task preview names the real client from its impact.
  const createTask = {
    ...taskUpdateProposal(),
    action: 'propose_create_task',
    impact: { clientId: '6754a00000000000000000c1', clientName: 'Sharma Traders', charge: 25 },
  };
  assert.match(render({ proposal: createTask, record: null, tokenAvailable: true, now: NOW }), /Affected client: <strong>Sharma Traders<\/strong>/);
});

test('a draft-only plan edit shows the backend note and the CRM source after Confirm', () => {
  const proposal = planDraftProposal();
  const record = backendRecord(proposal, {
    status: 'SUCCEEDED',
    expiresAt: null,
    executedAt: minutesFromNow(0),
    resultSource: 'crm.stagePlanContent',
    result: {
      planId: '6754a00000000000000000e2',
      title: 'Harness Seeded Plan',
      draftRevision: 'rev-1',
      stagedFields: ['title', 'offerPrice'],
      published: false,
      note: 'Saved as an unpublished draft. Publish it from the plan review panel to show it to clients.',
    },
  });
  const html = render({ proposal, record, tokenAvailable: false, now: NOW });
  assert.match(html, /Confirmed and applied/);
  assert.match(html, /Note: <strong>Saved as an unpublished draft\. Publish it from the plan review panel to show it to clients\.<\/strong>/);
  assert.match(html, /via crm\.stagePlanContent/);
  assert.doesNotMatch(html, /ma-action-client/);
  const lines = plain(card.resultLines(record));
  assert.equal(lines[0].label, 'Note');
});

// ---------------------------------------------------------------------------
// 2. Requirement 4 — the confirmation token is unreachable from the card
// ---------------------------------------------------------------------------

test('the card never renders, receives or forwards a confirmation token', () => {
  // Even a caller that wrongly hands the live proposal (token attached) to the
  // card cannot get the secret onto the screen.
  const leaky = { ...walletProposal(), confirmToken: LIVE_TOKEN };
  const html = render({
    proposal: leaky,
    record: backendRecord(leaky, { confirmToken: LIVE_TOKEN }),
    tokenAvailable: true,
    now: NOW,
    onConfirm: () => {},
    onCancel: () => {},
  });
  assert.ok(html.includes('Add 250 wallet credits'), 'the preview itself must still render');
  assert.doesNotMatch(html, new RegExp(LIVE_TOKEN));
  assert.doesNotMatch(html, /confirmToken/i);

  // The token is not part of the card's prop surface at all.
  assert.doesNotMatch(read(`${srcRoot}/components/ManagerAiActionCard.jsx`), /confirmToken|token\b\s*[:=]/);
});

test('onConfirm is called with the action id and the password, never a token', () => {
  const seen = [];
  const html = render({
    proposal: createProposal(),
    record: null,
    tokenAvailable: true,
    now: NOW,
    onConfirm: (actionId, password) => seen.push([actionId, password]),
  });
  assert.match(html, /Confirm change/);
  // renderToStaticMarkup cannot dispatch events, so the handler contract is read
  // from the source: the id plus the locally typed password, nothing else.
  const source = read(`${srcRoot}/components/ManagerAiActionCard.jsx`);
  assert.match(source, /onConfirm\([\s\S]*?, needsPassword \? value : ''\)/);
  assert.doesNotMatch(source, /setPassword\([^)]*\)[\s\S]{0,200}localStorage/);
  assert.equal(seen.length, 0);
});

test('the whole UI layer refuses browser storage and log exposure of secrets', () => {
  for (const file of [
    `${srcRoot}/components/ManagerAiActionCard.jsx`,
    `${srcRoot}/components/managerActionState.js`,
    `${srcRoot}/components/ManagerAiChat.jsx`,
  ]) {
    const source = read(file);
    assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|document\.cookie/, `${file} must not persist anything`);
    assert.doesNotMatch(source, /console\.(log|info|warn|error|debug)\(/, `${file} must not log proposal data`);
    assert.doesNotMatch(source, /dangerouslySetInnerHTML/, `${file} must not inject markup`);
  }
});

test('splitProposals keeps the token out of every record that may reach state', () => {
  const live = [
    { ...walletProposal(), confirmToken: LIVE_TOKEN },
    { ...createProposal(), confirmToken: 'ct_second_token_here' },
    { actionId: '', confirmToken: LIVE_TOKEN },
    null,
  ];
  const split = state.splitProposals(live);
  assert.deepEqual(Object.keys(split.tokens).sort(), ['6754a00000000000000000a1', '6754a00000000000000000a2'].sort());
  assert.equal(split.tokens['6754a00000000000000000a1'], LIVE_TOKEN);
  const serialised = JSON.stringify(split.records);
  assert.doesNotMatch(serialised, new RegExp(LIVE_TOKEN));
  assert.doesNotMatch(serialised, /confirmToken/);
  assert.equal(split.records['6754a00000000000000000a1'].status, 'PENDING');
  assert.deepEqual(Object.keys(split.records).length, 2);
  assert.deepEqual(plain(state.splitProposals(undefined)), { records: {}, tokens: {} });
});

// ---------------------------------------------------------------------------
// 3. Requirement 5 — pending, confirmed, cancelled, failed and expired
// ---------------------------------------------------------------------------

test('every backend action state has a card label and the five settled ones hide controls', () => {
  const labels = {
    PENDING: 'Awaiting your confirmation',
    EXECUTING: 'Applying…',
    SUCCEEDED: 'Confirmed and applied',
    FAILED: 'Failed — nothing was changed',
    CANCELLED: 'Cancelled',
    EXPIRED: 'Expired — window closed',
  };
  assert.deepEqual(Object.keys(card.ACTION_STATE_VIEW).sort(), [...MODEL_STATUSES].sort(), 'card states must mirror the model');
  for (const status of MODEL_STATUSES) {
    const proposal = walletProposal();
    const html = render({
      proposal,
      record: backendRecord(proposal, { status, expiresAt: status === 'PENDING' ? proposal.expiresAt : null }),
      tokenAvailable: true,
      now: NOW,
      onConfirm: () => {},
      onCancel: () => {},
    });
    assert.match(html, new RegExp(labels[status].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${status} must be labelled`);
    if (status === 'PENDING') {
      assert.match(html, /Confirm change</, 'an undecided proposal must be confirmable');
    } else {
      // Anything already decided or running must never offer a second execution.
      assert.doesNotMatch(html, /Confirm change</, `${status} must not offer Confirm`);
      assert.doesNotMatch(html, /ma-action-reissue/, `${status} must not reissue a token`);
    }
  }
  assert.deepEqual([...card.TERMINAL_STATES].sort(), [...MODEL_TERMINAL].sort());
});

test('the pending card is the one state that offers a live Confirm and Cancel', () => {
  const proposal = walletProposal();
  const html = render({ proposal, record: backendRecord(proposal), tokenAvailable: true, now: NOW, onConfirm: () => {}, onCancel: () => {} });
  assert.match(html, /Confirm change<\/button>/);
  assert.match(html, />Cancel<\/button>/);
  assert.equal((html.match(/<button/g) || []).length, 2);
});

test('failure shows the backend reason, success shows the real resulting values', () => {
  const proposal = walletProposal();
  const failed = render({
    proposal,
    record: backendRecord(proposal, { status: 'FAILED', errorCode: 'CONFLICT', errorMessage: 'An active account already uses this email' }),
    tokenAvailable: false,
    now: NOW,
  });
  assert.match(failed, /An active account already uses this email/);
  assert.doesNotMatch(failed, /Confirm change</);

  const succeeded = render({
    proposal,
    record: backendRecord(proposal, {
      status: 'SUCCEEDED',
      expiresAt: null,
      executedAt: minutesFromNow(0),
      resultSource: 'crm.adjustClientWallet',
      result: { walletCredits: 600, subscriptionCredits: 40 },
    }),
    tokenAvailable: false,
    now: NOW,
  });
  assert.match(succeeded, /Wallet credits: <strong>600<\/strong>/);
  assert.match(succeeded, /Subscription credits: <strong>40<\/strong>/);
  assert.match(succeeded, /crm\.adjustClientWallet/);
  // After the fact the card reports the server result, not the preview promise.
  assert.doesNotMatch(succeeded, /Confirmation window closes/);
});

test('an expired confirmation window is closed even while the row still reads PENDING', () => {
  const proposal = { ...walletProposal(), expiresAt: minutesFromNow(-1) };
  const html = render({ proposal, record: backendRecord(proposal), tokenAvailable: true, now: NOW });
  assert.match(html, /The confirmation window closed/);
  assert.doesNotMatch(html, /Confirm change</);
  assert.equal(card.windowElapsed(proposal.expiresAt, NOW), true);
  assert.equal(card.windowElapsed(minutesFromNow(5), NOW), false);
  assert.equal(card.windowElapsed(null, NOW), false);
  assert.equal(card.remainingLabel(minutesFromNow(5), NOW), '5m 00s');
  assert.equal(card.remainingLabel(minutesFromNow(0.5), NOW), '30s');
});

test('a restored card with no token in this browser offers reissue and cancel, never Confirm', () => {
  const proposal = walletProposal();
  const html = render({
    proposal,
    record: backendRecord(proposal),
    tokenAvailable: false,
    hydrated: true,
    now: NOW,
    onReissue: () => {},
    onCancel: () => {},
  });
  assert.match(html, /Get a new confirmation token/);
  assert.match(html, /page reload or another device/);
  assert.doesNotMatch(html, /Confirm change</);
  assert.match(html, />Cancel</);
});

test('an unhydrated card shows it is checking and offers nothing clickable', () => {
  const html = render({ proposal: walletProposal(), record: null, tokenAvailable: true, hydrated: false, now: NOW, onConfirm: () => {} });
  assert.match(html, /Checking the status of this change/);
  assert.doesNotMatch(html, /<button/);
});

test('controlFor selects exactly one interaction mode per combination', () => {
  const cases = [
    [{ status: 'PENDING', tokenAvailable: true, hydrated: true, busy: false, elapsed: false }, 'confirmable'],
    [{ status: 'PENDING', tokenAvailable: true, hydrated: true, busy: true, elapsed: false }, 'busy'],
    [{ status: 'PENDING', tokenAvailable: true, hydrated: true, busy: false, elapsed: true }, 'elapsed'],
    [{ status: 'PENDING', tokenAvailable: false, hydrated: true, busy: false, elapsed: false }, 'needs-token'],
    [{ status: 'PENDING', tokenAvailable: true, hydrated: false, busy: false, elapsed: false }, 'checking'],
    [{ status: 'EXECUTING', tokenAvailable: true, hydrated: true, busy: false, elapsed: false }, 'running'],
    [{ status: 'SUCCEEDED', tokenAvailable: true, hydrated: true, busy: false, elapsed: false }, 'done'],
    [{ status: 'EXPIRED', tokenAvailable: true, hydrated: true, busy: true, elapsed: true }, 'done'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(card.controlFor(input), expected, JSON.stringify(input));
  }
});

// ---------------------------------------------------------------------------
// 4. Requirement 6 — double clicks and duplicate execution
// ---------------------------------------------------------------------------

test('a busy card renders only disabled buttons, so a second click cannot submit', () => {
  const html = render({ proposal: walletProposal(), record: null, tokenAvailable: true, busy: true, now: NOW, onConfirm: () => {} });
  assert.match(html, /<button[^>]*disabled[^>]*>Applying…<\/button>/);
  assert.match(html, /<button[^>]*disabled[^>]*>Cancel<\/button>/);
  assert.doesNotMatch(html, /Confirm change</);
  const buttons = html.match(/<button[^>]*>/g) || [];
  assert.equal(buttons.length, 2);
  for (const button of buttons) assert.match(button, /disabled/);
});

test('the chat takes a synchronous in-flight claim before any await', () => {
  const chat = read(`${srcRoot}/components/ManagerAiChat.jsx`);
  assert.match(chat, /if \(!actionId \|\| inFlightRef\.current\.has\(actionId\)\) return;/);
  assert.match(chat, /inFlightRef\.current\.add\(actionId\);/);
  const lock = chat.slice(chat.indexOf('const withActionLock'), chat.indexOf('const confirmProposal'));
  assert.ok(lock.indexOf('inFlightRef.current.add') < lock.indexOf('await worker()'), 'the claim must precede the first await');
  assert.match(chat, /inFlightRef\.current\.delete\(actionId\);/);
  assert.match(chat, /busy=\{busyActions\.includes\(proposal\.actionId\)\}/);
});

test('a spent token is destroyed locally and a settled record prunes it', () => {
  const tokens = new Map([['a1', LIVE_TOKEN], ['a2', 'ct_other'], ['a3', 'ct_third']]);
  const rows = [
    { id: 'a1', status: 'SUCCEEDED' },
    { id: 'a2', status: 'PENDING' },
    { id: 'a3', status: 'EXECUTING' },
  ];
  for (const id of state.settledActionIds(rows)) tokens.delete(id);
  assert.deepEqual([...tokens.keys()], ['a2', 'a3']);
  assert.deepEqual(plain(state.settledActionIds(rows)), ['a1']);
});

test('only pre-claim rejections let the card keep its token', () => {
  assert.equal(state.isRetainableFailure('RATE_LIMIT'), true);
  assert.equal(state.isRetainableFailure('AUDIT_UNAVAILABLE'), true);
  for (const code of ['ACTION_EXPIRED', 'ACTION_NOT_CONFIRMABLE', 'CONFIRMATION_REQUIRED', 'CONFLICT', 'PASSWORD_REQUIRED', undefined, '']) {
    assert.equal(state.isRetainableFailure(code), false, `${code} must burn the token`);
  }
});

// ---------------------------------------------------------------------------
// 5. Requirements 1, 3 and 7 — the contract and the routes
// ---------------------------------------------------------------------------

test('cards are driven by message.meta.proposals and use the existing backend routes', () => {
  const chat = read(`${srcRoot}/components/ManagerAiChat.jsx`);
  assert.match(chat, /message\.meta\?\.proposals/);
  assert.match(chat, /message\.meta\.proposals\.map/);
  assert.match(chat, /`\$\{MANAGER_BASE\}\/actions\/\$\{encodeURIComponent\(actionId\)\}\/confirm`/);
  assert.match(chat, /`\$\{MANAGER_BASE\}\/actions\/\$\{encodeURIComponent\(actionId\)\}\/cancel`/);
  assert.match(chat, /`\$\{MANAGER_BASE\}\/actions\/\$\{encodeURIComponent\(actionId\)\}\/token`/);
  assert.match(chat, /`\$\{MANAGER_BASE\}\/actions`, \{\s*params: \{ conversationId: activeConversationId, limit: 50 \}/);
  const confirmBlock = chat.slice(chat.indexOf('const confirmProposal'), chat.indexOf('const cancelProposal'));
  const cancelBlock = chat.slice(chat.indexOf('const cancelProposal'), chat.indexOf('const reissueProposalToken'));
  assert.match(confirmBlock, /await refreshAction\(actionId\);/);
  assert.match(cancelBlock, /await refreshAction\(actionId\);/);
  assert.match(chat, /api\.get\(`\$\{MANAGER_BASE\}\/actions\/\$\{encodeURIComponent\(actionId\)\}`\)/);
});

test('the live token array is consumed once and never attached to a message', () => {
  const chat = read(`${srcRoot}/components/ManagerAiChat.jsx`);
  const sendBlock = chat.slice(chat.indexOf('const sendMessage'), chat.indexOf('const handleKeyDown'));
  // The send path stores the transcript and hands the live proposals to the
  // splitter; the word "confirmToken" never appears anywhere near setMessages.
  assert.match(sendBlock, /collectProposalTokens\(data\.proposals\);/);
  assert.doesNotMatch(sendBlock, /confirmToken/);
  assert.ok(sendBlock.indexOf('collectProposalTokens') < sendBlock.lastIndexOf('setMessages'), 'tokens are split off before the transcript is stored');
  assert.match(chat, /confirmTokensRef = useRef\(new Map\(\)\)/);
  assert.match(chat, /tokenAvailable=\{tokenIds\.has\(proposal\.actionId\)\}/);
});

test('seeded and merged records never downgrade a decision the server already made', () => {
  const settled = { '6754a00000000000000000a1': backendRecord(walletProposal(), { status: 'SUCCEEDED', expiresAt: null }) };
  const seeded = state.seedPendingRecords(settled, state.splitProposals([walletProposal()]).records);
  assert.equal(seeded['6754a00000000000000000a1'].status, 'SUCCEEDED');
  const fresh = state.seedPendingRecords({}, state.splitProposals([walletProposal()]).records);
  assert.equal(fresh['6754a00000000000000000a1'].status, 'PENDING');
  const merged = state.mergeActionRecords(fresh, [backendRecord(walletProposal(), { status: 'CANCELLED', expiresAt: null })]);
  assert.equal(merged['6754a00000000000000000a1'].status, 'CANCELLED');
  assert.deepEqual(plain(state.mergeActionRecords(null, [null, { status: 'PENDING' }])), {});
});

test('the countdown only ticks while a proposal is genuinely undecided', () => {
  const proposal = walletProposal();
  const messages = [
    { role: 'USER', content: 'add credits' },
    { role: 'ASSISTANT', content: 'ok', meta: { proposals: [proposal] } },
    { role: 'ASSISTANT', content: 'stale', meta: { proposals: [{ actionId: 'gone' }] } },
  ];
  assert.deepEqual(plain(state.pendingProposalIds(messages, {})).sort(), ['6754a00000000000000000a1', 'gone']);
  assert.deepEqual(plain(state.pendingProposalIds(messages, { gone: { status: 'EXPIRED' } })), ['6754a00000000000000000a1']);
  assert.deepEqual(plain(state.pendingProposalIds(messages, { gone: { status: 'EXPIRED' }, [proposal.actionId]: { status: 'SUCCEEDED' } })), []);
  assert.deepEqual(plain(state.pendingProposalIds([{ role: 'ASSISTANT', meta: { proposals: null } }], {})), []);
});

// ---------------------------------------------------------------------------
// 6. Requirements 8 and 9 — nothing existing is lost, both layouts hold
// ---------------------------------------------------------------------------

test('the confirmation UI stays hidden until the backend reports actions are enabled', () => {
  const chat = read(`${srcRoot}/components/ManagerAiChat.jsx`);
  assert.match(chat, /const actionsEnabled = status\?\.actionsEnabled === true;/);
  assert.match(chat, /actionsEnabled \? \(\s*<div className="ma-actions">/);
  assert.match(chat, /admin actions are switched off in this environment/);
  // The original read-only promise is still the wording for a disabled deployment.
  assert.match(chat, /Read-only: Manager AI can look up CRM records but cannot change, approve, refund or send anything\./);
  assert.match(chat, /actionsEnabled === false/);
});

test('no unrequested action category was introduced in the UI', () => {
  const registrySource = read('src/services/crmTools/actionRegistry.js');
  const registered = [...registrySource.matchAll(/^\s+name: '(propose_[a-z_]+)'/gm)].map(match => match[1]);
  // The closed set this milestone authorizes: the three original account/wallet
  // actions plus the task and plan workflow. A twelfth category still fails here,
  // and the same list is asserted against the model-facing catalog below.
  assert.deepEqual(registered, [
    'propose_create_client',
    'propose_update_client',
    'propose_wallet_adjustment',
    'propose_create_task',
    'propose_update_task_details',
    'propose_assign_task',
    'propose_update_task_status',
    'propose_update_task_progress',
    'propose_create_plan',
    'propose_update_plan',
    'propose_edit_plan_details',
  ]);
  assert.deepEqual(Object.keys(card.ACTION_TITLES).sort(), [...registered].sort());
  const catalogSource = read('src/services/ai/managerToolCatalog.js');
  const catalogNames = [...catalogSource.matchAll(/^  (propose_[a-z_]+): \(\) => \(/gm)].map(match => match[1]);
  assert.deepEqual(catalogNames, registered);

  // The card titles are the only action vocabulary in the UI: a new category would
  // need a new route, and the route list below is closed.
  const chat = read(`${srcRoot}/components/ManagerAiChat.jsx`);
  const routes = [...new Set([...chat.matchAll(/`\$\{MANAGER_BASE\}([^`]*)`/g)].map(match => match[1]
    .replace(/\$\{encodeURIComponent\([^)]*\)\}/g, ':id')))];
  assert.deepEqual([...routes].sort(), [
    '/actions',
    '/actions/:id',
    '/actions/:id/cancel',
    '/actions/:id/confirm',
    '/actions/:id/token',
    '/chat',
    '/conversations',
    '/conversations/:id',
    '/conversations/:id/context',
    '/status',
  ].sort());
});

test('Manager AI Full View reuses the shared chat hook and never remounts the shell', () => {
  const chat = read(`${srcRoot}/components/ManagerAiChat.jsx`);
  const hook = read(`${srcRoot}/components/chat/useChatFullView.js`);
  const toggle = read(`${srcRoot}/components/chat/FullViewToggle.jsx`);

  // One implementation for every Support surface: the Manager chat imports the
  // shared hook and control instead of re-deriving viewport behaviour.
  assert.match(chat, /import useChatFullView from '\.\/chat\/useChatFullView';/);
  assert.match(chat, /import FullViewToggle from '\.\/chat\/FullViewToggle';/);
  assert.match(chat, /useChatFullView\(shellRef\)/);
  // The class is APPENDED to the existing shell class list on the same element, and
  // the element keeps a stable position in the tree, so React reuses the instance:
  // history, Focus selection, action cards and the unsent draft survive the switch.
  assert.match(chat, /className=\{`ma-shell\$\{fullViewClass\}`\}/);
  assert.match(chat, /<div ref=\{shellRef\} className=\{`ma-shell/);
  assert.match(chat, /<FullViewToggle fullView=\{fullView\} onToggle=\{toggleFullView\} \/>/);
  // No key or conditional render around the shell, and no second viewport mechanism.
  assert.doesNotMatch(chat, /ma-shell\{fullViewClass\}[^"]*key=/);
  assert.doesNotMatch(chat, /fullView \? \(|fullView &&|\{fullView \? <div className="ma-shell/);
  assert.doesNotMatch(chat, /window\.innerWidth|matchMedia|navigator\.userAgent/);

  // Escape restores the normal view, and the mobile keyboard pin lives in the hook.
  assert.match(hook, /event\.key === 'Escape'/);
  assert.match(hook, /visualViewport/);
  assert.match(hook, /className: fullView \? ' gva-full-view' : ''/);
  // The page behind must not scroll (nor narrow the overlay with its scrollbar)
  // while Full View is open, and the previous value is handed back on exit.
  assert.match(hook, /style\.setProperty\('overflow', 'hidden', 'important'\)/);
  assert.match(hook, /style\.removeProperty\('overflow'\)/);
  assert.match(toggle, /aria-pressed=\{fullView\}/);

  // The stylesheet owns the layout change and releases the normal-height band.
  // Source-of-truth CSS is checked as text, and this checkout uses CRLF endings,
  // so normalise before any multi-line compare.
  const css = read(`${srcRoot}/components/ManagerAiChat.css`).replace(/\r\n/g, '\n');
  assert.match(css, /\.ma-shell\.gva-full-view\s*\{[\s\S]*?position: fixed;[\s\S]*?z-index: 60;/);
  assert.match(css, /\.ma-shell\.gva-full-view \.ma-body\s*\{[\s\S]*?min-height: 0;/);
  const released = css.slice(css.indexOf('.ma-shell.gva-full-view .ma-sidebar'));
  assert.ok(released.startsWith(
    '.ma-shell.gva-full-view .ma-sidebar,\n.ma-shell.gva-full-view .ma-chat,\n.ma-shell.gva-full-view .ma-messages {\n  min-height: 0;\n  max-height: none;\n}'
  ), 'full view must release the conversation height caps');
});

test('desktop and mobile share one markup and the stylesheet restacks it at 820px', () => {
  const html = render({ proposal: walletProposal(), record: null, tokenAvailable: true, now: NOW });
  // No viewport-sniffing in the component: the same tree serves both layouts.
  assert.doesNotMatch(read(`${srcRoot}/components/ManagerAiActionCard.jsx`), /window\.innerWidth|matchMedia|navigator\.userAgent/);
  assert.match(html, /class="ma-action-row"/);
  const css = read(`${srcRoot}/components/ManagerAiChat.css`);
  const media = css.slice(css.indexOf('@media (max-width: 820px)'));
  assert.match(media, /\.ma-action-row\s*\{[\s\S]*?grid-template-columns: 1fr;/);
  assert.match(media, /\.ma-action-headrow\s*\{\s*display: none;/);
  assert.match(media, /\.ma-action-confirm,[\s\S]*?\.ma-action-cancel,[\s\S]*?\.ma-action-reissue\s*\{[\s\S]*?min-height: 44px;/);
  assert.match(css, /\.ma-action\s*\{[\s\S]*?border-radius: 12px;/);
  assert.match(css, /\.ma-action-changes\s*\{[\s\S]*?min-width: 0;/);
  assert.match(css, /grid-template-columns: minmax\(70px, 0\.8fr\) minmax\(0, 1\.2fr\) minmax\(0, 1\.2fr\)/);
  // Still exactly one breakpoint block, and the pre-existing guards are intact.
  assert.equal((css.match(/@media/g) || []).length, 1);
  assert.match(css, /\.ma-info-pop/);
  assert.match(css, /\.ma-info-btn/);
  assert.match(css, /\.ma-input\s*\{[\s\S]*?resize: none;/);
});

test('long values cannot blow out the bubble on either layout', () => {
  const proposal = {
    ...updateProposal(),
    changes: [
      { field: 'A very long field label that keeps going and going', from: 'x'.repeat(120), to: 'y'.repeat(120) },
    ],
  };
  const html = render({ proposal, record: null, tokenAvailable: true, now: NOW });
  assert.match(html, /ma-action-from/);
  const css = read(`${srcRoot}/components/ManagerAiChat.css`);
  for (const selector of ['ma-action-field', 'ma-action-from', 'ma-action-to', 'ma-action-summary', 'ma-action-client', 'ma-action-note']) {
    assert.match(css, new RegExp(`\\.${selector}\\s*\\{[\\s\\S]*?word-break: break-word;`), `${selector} must wrap`);
  }
});

test('change rows are capped and blank values still read as an explicit dash', () => {
  const proposal = {
    ...updateProposal(),
    changes: Array.from({ length: 14 }, (unused, index) => ({ field: `field${index}`, from: '', to: `value${index}` })),
  };
  const html = render({ proposal, record: null, tokenAvailable: true, now: NOW });
  const rows = (html.match(/class="ma-action-row"/g) || []).length;
  assert.equal(rows, 8);
  assert.match(html, /—/);
  assert.deepEqual(plain(card.changesFor(proposal, null)).length, 8);
});

test('reused proposals are disclosed instead of silently replaced', () => {
  const html = render({ proposal: { ...walletProposal(), reused: true }, record: null, tokenAvailable: true, now: NOW });
  assert.match(html, /An identical change was already waiting/);
  assert.doesNotMatch(render({ proposal: walletProposal(), record: null, tokenAvailable: true, now: NOW }), /already waiting/);
});

test('per-card feedback is shown and never contains markup or a token', () => {
  const html = render({
    proposal: walletProposal(),
    record: null,
    tokenAvailable: true,
    now: NOW,
    feedback: { tone: 'danger', text: 'An active account already uses this email' },
  });
  assert.match(html, /ma-feedback-danger/);
  assert.match(html, /An active account already uses this email/);
  assert.doesNotMatch(html, new RegExp(LIVE_TOKEN));
  // An unknown tone must not be able to inject a class name.
  const rogue = render({
    proposal: walletProposal(),
    record: null,
    tokenAvailable: true,
    now: NOW,
    feedback: { tone: '"><script>x</script>', text: 'kept' },
  });
  assert.doesNotMatch(rogue, /<script/);
  assert.match(rogue, /ma-feedback-warn/);
});

test('unknown and missing states degrade quietly instead of claiming success', () => {
  const proposal = walletProposal();
  const unknown = render({ proposal, record: backendRecord(proposal, { status: 'SOMEDAY' }), tokenAvailable: false, now: NOW });
  assert.match(unknown, /Awaiting your confirmation/);
  assert.doesNotMatch(unknown, /Confirmed and applied/);
  assert.doesNotMatch(unknown, /nothing was changed|Applied by you/i);
  const empty = render({ proposal: null, record: null, now: NOW });
  assert.match(empty, /ma-action/);
  assert.doesNotMatch(empty, /Confirm change</);
});

// D2 leaves a FAILED action in two different flavours. Most mean the CRM never
// applied anything; a couple mean the wallet may genuinely have moved and the
// backend could not prove it back. The card must not claim "nothing was changed"
// for the second group.
test('a failed card only says nothing was changed when the backend proved it', () => {
  const proposal = walletProposal();
  assert.deepEqual([...card.UNVERIFIED_OUTCOME_CODES].sort(), ['EXECUTION_OUTCOME_UNKNOWN', 'WALLET_STATE_UNCORRECTED']);

  const ordinary = render({
    proposal,
    record: backendRecord(proposal, { status: 'FAILED', errorCode: 'PREVIEW_STALE', errorMessage: 'The balance changed after this preview was generated.' }),
    tokenAvailable: false,
    now: NOW,
  });
  assert.match(ordinary, /Failed — nothing was changed/);

  for (const errorCode of card.UNVERIFIED_OUTCOME_CODES) {
    const html = render({
      proposal,
      record: backendRecord(proposal, { status: 'FAILED', errorCode, errorMessage: 'Verify this wallet balance before retrying.' }),
      tokenAvailable: false,
      now: NOW,
    });
    assert.match(html, /wallet state needs checking/, `${errorCode} must not be labelled as a clean failure`);
    assert.doesNotMatch(html, /nothing was changed/, `${errorCode} must never claim the wallet is untouched`);
    assert.match(html, /Verify this wallet balance before retrying/, 'the real reason still has to be shown');
  }
});
