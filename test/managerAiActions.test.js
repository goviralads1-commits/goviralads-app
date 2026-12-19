'use strict';

// Offline tests for the Manager AI admin action layer.
// No network, no database, no .env, no real API key. Every CRM model, the
// security store and the OpenAI call are injected fakes.

const test = require('node:test');
const assert = require('node:assert/strict');

const { getManagerConfig, MANAGER_ACTIONS_FLAG_ENV } = require('../src/services/ai/managerConfig');
const { getManagerPrompt, buildManagerActionContextInstructions } = require('../src/services/ai/managerPrompt');
const { applyFocusToActionArgs } = require('../src/services/ai/managerContextResolver');
const { ACTION_TOOL_NAMES, ACTION_TOOL_NAME_SET, TOOL_NAMES, buildManagerTools } = require('../src/services/ai/managerToolCatalog');
const { createManagerService } = require('../src/services/ai/managerService');
const { createToolRegistry } = require('../src/services/crmTools/registry');
const { createActionRegistry } = require('../src/services/crmTools/actionRegistry');
const { createActionStore } = require('../src/services/crmTools/actionStore');
const { createManagerActionService } = require('../src/services/ai/managerActions');
const { createAdminAiManagerRouter } = require('../src/routes/adminAiManager');

const ADMIN_ID = 'a'.repeat(24);
const CLIENT_ID = 'c'.repeat(24);
const OTHER_CLIENT_ID = 'd'.repeat(24);
const MAIN_ADMIN_IDENTIFIER = 'admin@goviralads.com';

// ---------------------------------------------------------------------------
// Generic fakes
// ---------------------------------------------------------------------------

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function hexId(prefix) {
  let counter = 0;
  return () => `${prefix}${String(++counter).padStart(24 - prefix.length, '0')}`;
}

const COMPARABLE_KEYS = new Set(['expiresAt', 'confirmedAt', 'executedAt', 'cancelledAt', 'createdAt', 'updatedAt']);

function matches(doc, filter = {}) {
  return Object.entries(filter).every(([key, expected]) => {
    const actual = doc[key];
    if (expected && typeof expected === 'object' && !(expected instanceof Date)) {
      const ops = Object.entries(expected);
      if (ops.some(([op]) => ['$gt', '$gte', '$lt', '$lte', '$ne', '$type', '$in'].includes(op))) {
        return ops.every(([op, want]) => {
          if (op === '$gt') return new Date(actual) > new Date(want);
          if (op === '$gte') return new Date(actual) >= new Date(want);
          if (op === '$lt') return new Date(actual) < new Date(want);
          if (op === '$lte') return new Date(actual) <= new Date(want);
          if (op === '$ne') return String(actual) !== String(want);
          if (op === '$in') return Array.isArray(want) && want.map(String).includes(String(actual));
          if (op === '$type') return want === 'string' ? typeof actual === 'string' : true;
          return true;
        });
      }
    }
    if (actual === undefined || actual === null) return expected === null || expected === undefined;
    if (COMPARABLE_KEYS.has(key)) return new Date(actual).getTime() === new Date(expected).getTime();
    return String(actual) === String(expected);
  });
}

function makeQuery(resolver) {
  const state = {};
  const query = {
    select() { return query; },
    maxTimeMS() { return query; },
    lean() { return query; },
    sort(value) { state.sort = value; return query; },
    limit(value) { state.limit = value; return query; },
    exec: async () => resolver(state),
    then(resolve, reject) { return Promise.resolve(resolver(state)).then(resolve, reject); },
  };
  return query;
}

function sortRows(rows, sort) {
  if (!sort) return rows;
  const entries = Object.entries(sort);
  return rows.slice().sort((a, b) => {
    for (const [key, dir] of entries) {
      const aValue = COMPARABLE_KEYS.has(key) ? new Date(a[key]).getTime() : a[key];
      const bValue = COMPARABLE_KEYS.has(key) ? new Date(b[key]).getTime() : b[key];
      if (aValue === bValue) continue;
      return dir < 0 ? (bValue > aValue ? 1 : -1) : (aValue > bValue ? 1 : -1);
    }
    return 0;
  });
}

// Emulates the AiManagerAction collection, including the partial unique index on
// activeDedupeKey so a duplicate proposal really does lose the race.
function makeActionModel() {
  const rows = [];
  const nextId = hexId('aa');
  let clock = new Date('2026-12-19T10:00:00.000Z').getTime();
  const tick = () => new Date((clock += 1000));

  function applyUpdate(row, update) {
    if (update.$set) Object.assign(row, update.$set);
    if (update.$push) {
      for (const [key, entry] of Object.entries(update.$push)) {
        row[key] = Array.isArray(row[key]) ? [...row[key], clone(entry)] : [clone(entry)];
      }
    }
    row.updatedAt = tick();
  }

  return {
    rows,
    async create(doc) {
      if (doc.activeDedupeKey) {
        const clash = rows.find(row => row.activeDedupeKey === doc.activeDedupeKey);
        if (clash) {
          const error = new Error('duplicate key');
          error.code = 11000;
          throw error;
        }
      }
      const now = tick();
      const row = { _id: doc._id || nextId(), statusHistory: [], changes: [], impact: {}, createdAt: now, updatedAt: now, ...clone(doc) };
      rows.push(row);
      return clone(row);
    },
    find(filter) {
      return makeQuery(state => {
        let items = rows.filter(row => matches(row, filter)).map(clone);
        items = sortRows(items, state.sort);
        if (state.limit) items = items.slice(0, state.limit);
        return items;
      });
    },
    findOne(filter) {
      return makeQuery(() => {
        const found = rows.find(row => matches(row, filter));
        return found ? clone(found) : null;
      });
    },
    findOneAndUpdate(filter, update) {
      return makeQuery(() => {
        const row = rows.find(candidate => matches(candidate, filter));
        if (!row) return null;
        applyUpdate(row, update);
        return clone(row);
      });
    },
    async updateMany(filter, update) {
      let modifiedCount = 0;
      for (const row of rows) {
        if (!matches(row, filter)) continue;
        applyUpdate(row, update);
        modifiedCount += 1;
      }
      return { matchedCount: modifiedCount, modifiedCount };
    },
  };
}

function makeUserModel(overrides = {}) {
  const rows = overrides.rows || [];
  const nextId = hexId('bb');
  const created = [];
  const asLive = found => {
    if (!found) return null;
    const copy = clone(found);
    copy.toObject = () => copy;
    copy.save = async () => {
      const { toObject, save, ...data } = copy;
      void toObject; void save;
      Object.assign(found, JSON.parse(JSON.stringify(data)));
      return found;
    };
    return copy;
  };
  return {
    rows,
    created,
    findById(id) {
      return makeQuery(() => asLive(rows.find(row => String(row._id) === String(id))));
    },
    findOne(filter) {
      return makeQuery(() => asLive(rows.find(row => matches(row, filter))));
    },
    async create(doc) {
      const row = { _id: nextId(), profile: {}, preferences: {}, ...clone(doc) };
      rows.push(row);
      created.push(row);
      return row;
    },
  };
}

function makeWalletModel(rows) {
  const transactions = [];
  return {
    rows,
    transactions,
    async create(doc) {
      const row = { _id: `ee${String(rows.length + 1).padStart(22, '0')}`, ...clone(doc) };
      rows.push(row);
      return row;
    },
    findOne(filter) {
      return makeQuery(() => {
        const found = rows.find(row => matches(row, filter));
        return found ? clone(found) : null;
      });
    },
    findByIdAndUpdate(id, update) {
      return makeQuery(() => {
        const row = rows.find(candidate => String(candidate._id) === String(id));
        if (!row) return null;
        for (const [key, amount] of Object.entries(update.$inc || {})) {
          row[key] = (Number(row[key]) || 0) + amount;
        }
        return clone(row);
      });
    },
    // Mirrors the real driver: the filter is re-evaluated against the stored row,
    // so a guarded debit that no longer has enough credits matches nothing and the
    // $inc never runs. Without this the fake would apply every unconditional write.
    findOneAndUpdate(filter, update) {
      return makeQuery(() => {
        const row = rows.find(candidate => matches(candidate, filter));
        if (!row) return null;
        for (const [key, amount] of Object.entries(update.$inc || {})) {
          row[key] = (Number(row[key]) || 0) + amount;
        }
        return clone(row);
      });
    },
  };
}

function makeTransactionModel() {
  const rows = [];
  return {
    rows,
    async create(doc) {
      const row = { _id: hexId('dd')(), createdAt: new Date('2026-12-19T10:05:00.000Z'), ...clone(doc) };
      rows.push(row);
      return row;
    },
  };
}

// Mirrors createSecurityStore.limit: a fixed 60s bucket per subject that throws
// status 429 once the count exceeds the maximum. A passive recorder would let the
// rate-limit assertion pass even if the executor never called limit at all.
function makeStore(now = () => Date.now()) {
  const audits = [];
  const limits = [];
  const buckets = new Map();
  return {
    audits,
    limits,
    limitKey: null,
    async limit(subject, maximum, windowSeconds = 60) {
      limits.push({ subject, maximum, windowSeconds });
      if (this.rejectLimit) throw Object.assign(new Error('rate limited'), { status: 429 });
      if (this.breakLimit) throw new Error('security collection unreachable');
      const bucket = Math.floor(now() / (windowSeconds * 1000));
      const id = `${subject}:${bucket}`;
      const count = (buckets.get(id) || 0) + 1;
      buckets.set(id, count);
      if (count > maximum) {
        throw Object.assign(new Error('CRM connector rate limit exceeded'), { status: 429 });
      }
    },
    async audit(event) {
      audits.push(event);
      if (this.rejectAudit) throw new Error('audit unavailable');
      return true;
    },
  };
}

function adminUser() {
  return {
    _id: ADMIN_ID,
    role: 'ADMIN',
    identifier: MAIN_ADMIN_IDENTIFIER,
    customRole: null,
    status: 'ACTIVE',
    isDeleted: false,
  };
}

function makeActionStack(options = {}) {
  const users = options.users || [adminUser(), {
    _id: CLIENT_ID,
    role: 'CLIENT',
    identifier: 'acme@example.com',
    status: 'ACTIVE',
    isDeleted: false,
    profile: { name: 'Acme Studio', phone: '999', company: 'Acme' },
    preferences: { emailNotifications: true, inAppNotifications: true, marketingEmails: false },
  }];
  const wallets = options.wallets || [{ _id: 'ff'.padEnd(22, '0') + '01', clientId: CLIENT_ID, walletCredits: 100, subscriptionCredits: 40 }];
  const walletModel = makeWalletModel(wallets);
  const transactionModel = makeTransactionModel();
  const notifications = [];
  const actionModel = makeActionModel();
  const clock = { value: new Date('2026-12-19T10:00:00.000Z') };
  const store = makeStore(() => clock.value.getTime());

  const service = createManagerActionService({
    User: makeUserModel({ rows: users }),
    Wallet: walletModel,
    WalletTransaction: transactionModel,
    AiManagerAction: actionModel,
    SecurityRecord: {},
    store,
    createNotification: async payload => {
      notifications.push(payload);
      return payload;
    },
    now: () => clock.value,
    actionTtlMs: options.actionTtlMs,
    proposalsPerMinute: options.proposalsPerMinute,
    confirmationsPerMinute: options.confirmationsPerMinute,
  });

  return {
    service,
    users,
    wallets,
    walletModel,
    transactionModel,
    actionModel,
    notifications,
    store,
    clock,
    advance: ms => { clock.value = new Date(clock.value.getTime() + ms); },
  };
}

function proposalContext(extra = {}) {
  return { userId: ADMIN_ID, scope: 'crm.action', transport: 'manager_ai', ...extra };
}

const VALID_ADJUST = { clientId: CLIENT_ID, credits: 500, description: 'Goodwill credit for the campaign delay' };

// ---------------------------------------------------------------------------
// Gating: the shipped read-only MVP stays exactly as it is
// ---------------------------------------------------------------------------

test('Manager AI actions are OFF by default and the read-only catalog is unchanged', () => {
  const defaults = getManagerConfig({});
  assert.equal(defaults.actionsEnabled, false);
  assert.equal(defaults.promptVersion, 'v1');

  const enabled = getManagerConfig({ AI_MANAGER_ENABLED: 'true', OPENAI_API_KEY: 'fake', [MANAGER_ACTIONS_FLAG_ENV]: 'true' });
  assert.equal(enabled.actionsEnabled, true);
  assert.equal(enabled.promptVersion, 'v2');
  assert.equal(enabled.maxToolRounds, 4);
  assert.equal(enabled.actionProposalsPerMinute, 10);
  assert.equal(enabled.actionConfirmationWindowMs, 600000);

  // The action flag alone never enables Manager AI.
  const actionsWithoutManager = getManagerConfig({ [MANAGER_ACTIONS_FLAG_ENV]: 'true' });
  assert.equal(actionsWithoutManager.enabled, false);
  assert.equal(actionsWithoutManager.actionsEnabled, false);
  assert.equal(actionsWithoutManager.promptVersion, 'v1');

  const registry = createToolRegistry(Object.fromEntries(TOOL_NAMES.map(name => [name, async () => ({})])));
  const readTools = buildManagerTools(registry);
  assert.equal(readTools.length, 13);
  // The shipped read catalog keeps its exact production shape: flat function
  // tools with strict object schemas, and no write-capable name among them.
  assert.deepEqual(readTools.map(tool => tool.name), [...TOOL_NAMES]);
  assert.ok(readTools.every(tool => tool.type === 'function' && tool.strict === true && tool.function === undefined));
  assert.ok(readTools.every(tool => tool.parameters.additionalProperties === false));
  assert.equal(buildManagerTools(registry, null).length, 13);
});

// The shipped deployment template must advertise the flag as OFF, so nobody enables
// admin write actions by copying an example file. Mirrors how managerAi.test.js
// guards AI_MANAGER_ENABLED=false.
test('The documented deployment default keeps admin actions off', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const envExample = fs.readFileSync(path.resolve(__dirname, '../.env.example'), 'utf8');
  assert.match(envExample, new RegExp(`${MANAGER_ACTIONS_FLAG_ENV}=false`));
  // The flag must not appear enabled anywhere in the template.
  assert.equal(envExample.includes(`${MANAGER_ACTIONS_FLAG_ENV}=true`), false);
});

test('Action tools join the catalog without weakening the read-only guarantees', () => {
  const registry = createToolRegistry(Object.fromEntries(TOOL_NAMES.map(name => [name, async () => ({})])));
  const actionRegistry = createActionRegistry({});
  const tools = buildManagerTools(registry, actionRegistry);

  assert.equal(tools.length, 13 + actionRegistry.names.length);
  assert.deepEqual(tools.slice(0, 13).map(tool => tool.name), [...TOOL_NAMES]);
  assert.deepEqual(tools.slice(13).map(tool => tool.name), [...ACTION_TOOL_NAMES]);
  assert.ok(ACTION_TOOL_NAMES.every(name => name.startsWith('propose_')));
  // A write name can never collide with, or displace, a read name.
  assert.equal(TOOL_NAMES.some(name => ACTION_TOOL_NAME_SET.has(name)), false);

  const actionTools = tools.filter(tool => tool.name.startsWith('propose_'));
  assert.equal(actionTools.length, ACTION_TOOL_NAMES.length);
  for (const tool of actionTools) {
    assert.equal(tool.type, 'function');
    assert.equal(tool.strict, true);
    assert.equal(tool.parameters.additionalProperties, false);
    assert.ok(tool.description.includes('confirm'), `${tool.name} must describe the confirmation requirement`);
    // Passwords and other operator-only secrets are never an AI argument.
    assert.equal('password' in tool.parameters.properties, false);
    assert.ok(Object.keys(tool.parameters.properties).every(key => tool.parameters.required.includes(key) || tool.parameters.properties[key].type?.includes('null')));
  }

  assert.throws(
    () => buildManagerTools(registry, { names: ['propose_made_up'], definitions: [{ name: 'propose_made_up', description: 'x', schema: {}, riskLevel: 'HIGH', requiredSecrets: [] }] }),
    /does not match the CRM action registry/
  );
});

test('Every Manager AI tool schema satisfies OpenAI strict object rules at every depth', () => {
  const registry = createToolRegistry(Object.fromEntries(TOOL_NAMES.map(name => [name, async () => ({})])));
  const actionRegistry = createActionRegistry({});
  const tools = buildManagerTools(registry, actionRegistry);
  const audited = [];

  function assertStrictObject(node, pathLabel) {
    if (!node || typeof node !== 'object') return;
    const types = Array.isArray(node.type) ? node.type : [node.type];
    if (types.includes('object')) {
      assert.equal(node.additionalProperties, false, `${pathLabel} must set additionalProperties:false`);
      assert.ok(Array.isArray(node.required), `${pathLabel} must declare a required array`);
      const keys = Object.keys(node.properties || {});
      assert.deepEqual([...node.required].sort(), keys.sort(), `${pathLabel} required must list every property`);
      audited.push(pathLabel);
      for (const [key, child] of Object.entries(node.properties || {})) {
        assertStrictObject(child, `${pathLabel}.${key}`);
      }
    }
    if (node.items) assertStrictObject(node.items, `${pathLabel}[]`);
  }

  for (const tool of tools) {
    assert.equal(tool.strict, true, `${tool.name} must be strict`);
    assertStrictObject(tool.parameters, tool.name);
  }

  const updateClient = tools.find(tool => tool.name === 'propose_update_client');
  const preferences = updateClient.parameters.properties.preferences;
  assert.equal(preferences.type, 'object');
  assert.equal(preferences.additionalProperties, false);
  assert.deepEqual([...preferences.required].sort(), ['emailNotifications', 'inAppNotifications', 'marketingEmails']);
  for (const key of ['emailNotifications', 'inAppNotifications', 'marketingEmails']) {
    assert.deepEqual(preferences.properties[key].type, ['boolean', 'null']);
  }
  assert.ok(audited.includes('propose_update_client.preferences'), 'nested preferences object must be audited');
});

test('Prompt v2 states the confirmation protocol and never claims a completed change', () => {
  const v1 = getManagerPrompt('v1');
  const v2 = getManagerPrompt('v2');
  assert.equal(v1.instructions.includes('You are strictly READ-ONLY'), true);
  assert.notEqual(v1.instructions, v2.instructions);
  assert.match(v2.instructions, /You have NO write access/);
  assert.match(v2.instructions, /awaiting the Admin's confirmation|Admin's confirmation/);
  assert.match(v2.instructions, /Never ask for, accept or invent an account password/);
  assert.match(v2.instructions, /Never present a partial page as a total/);
  assert.throws(() => getManagerPrompt('v3'), error => error.code === 'AI_MANAGER_PROMPT_VERSION_UNSUPPORTED');

  const block = buildManagerActionContextInstructions([
    {
      id: 'x'.repeat(24), action: 'propose_wallet_adjustment', riskLevel: 'HIGH', status: 'PENDING',
      summary: 'Add 500 Wallet credits for Acme', expiresAt: new Date('2026-12-19T10:10:00Z'),
      // Deliberately present secret-shaped fields: the briefing must never render them.
      confirmTokenHash: 'b'.repeat(64), argsHash: 'c'.repeat(64),
    },
  ]);
  assert.match(block, /RECENT ADMIN ACTIONS/);
  assert.match(block, /propose_wallet_adjustment \(x{6}\): PENDING/);
  assert.match(block, /NOTHING HAS CHANGED/);
  assert.match(block, /awaiting confirmation/);
  // Only a short id suffix is exposed; no hash, token or stored argument leaks.
  assert.equal(block.includes('b'.repeat(64)), false);
  assert.equal(block.includes('c'.repeat(64)), false);
  assert.equal(block.includes('clientId'), false);
  assert.equal(buildManagerActionContextInstructions([]), '');
  assert.equal(buildManagerActionContextInstructions(null), '');
  assert.equal(buildManagerActionContextInstructions([{ id: 'y'.repeat(24), action: 'propose_wallet_adjustment', status: 'NOT_A_STATUS' }]), '');
  const many = Array.from({ length: 9 }, (unused, index) => ({
    id: String(index).padStart(24, 'z'),
    action: 'propose_wallet_adjustment',
    status: 'PENDING',
    summary: `Adjustment ${index}`,
  }));
  // The briefing is capped at five rows (the ACTION RULES bullets are not rows).
  assert.equal((buildManagerActionContextInstructions(many).match(/: PENDING - /g) || []).length, 5);
});

// ---------------------------------------------------------------------------
// Preview correctness (PHASE 4 rules 6 and 7)
// ---------------------------------------------------------------------------

test('A wallet proposal reports the real before/after and changes nothing in the CRM', async () => {
  const stack = makeActionStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const result = await execute('propose_wallet_adjustment', VALID_ADJUST, proposalContext({ requestId: 'req-1' }));

  assert.equal(result.confirmToken && result.confirmToken.length > 20, true);
  const output = result.output;
  assert.equal(output.executed, false);
  assert.equal(output.requiresConfirmation, true);
  assert.equal(output.status, 'PENDING_CONFIRMATION');
  assert.equal(output.riskLevel, 'HIGH');
  assert.match(output.summary, /Add 500 Wallet credits for Acme Studio/);
  const balanceChange = output.changes.find(change => change.field === 'Wallet credits balance');
  assert.equal(balanceChange.from, '100');
  assert.equal(balanceChange.to, '600');
  assert.deepEqual(output.impact, { clientId: CLIENT_ID, clientName: 'Acme Studio', pool: 'walletCredits', delta: 500, before: 100, after: 600 });
  assert.match(output.nextStep, /nothing has changed yet/);

  // Nothing was written to the CRM.
  assert.equal(stack.wallets[0].walletCredits, 100);
  assert.equal(stack.transactionModel.rows.length, 0);
  assert.equal(stack.notifications.length, 0);
  // One pending action exists and never stores the plaintext token.
  assert.equal(stack.actionModel.rows.length, 1);
  const stored = stack.actionModel.rows[0];
  assert.equal(stored.status, 'PENDING');
  assert.equal(stored.confirmTokenHash.includes(result.confirmToken), false);
  assert.equal(JSON.stringify(stored).includes(result.confirmToken), false);
});

test('Wallet proposals refuse unsafe amounts with the real business reason', async () => {
  const stack = makeActionStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  await assert.rejects(
    () => execute('propose_wallet_adjustment', { ...VALID_ADJUST, credits: -5000 }, proposalContext()),
    error => error.code === 'INSUFFICIENT_CREDITS' && error.status === 400
  );
  await assert.rejects(
    () => execute('propose_wallet_adjustment', { ...VALID_ADJUST, credits: 50000 }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  await assert.rejects(
    () => execute('propose_wallet_adjustment', { ...VALID_ADJUST, credits: 500, targetPool: 'other' }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  await assert.rejects(
    () => execute('propose_wallet_adjustment', { ...VALID_ADJUST, clientId: 'not-an-id' }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  await assert.rejects(
    () => execute('propose_wallet_adjustment', { ...VALID_ADJUST, unknownField: true }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  assert.equal(stack.actionModel.rows.length, 0);
  assert.equal(stack.wallets[0].walletCredits, 100);
});

test('Client update proposals show current and proposed values and forbid the login email', async () => {
  const stack = makeActionStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const result = await execute('propose_update_client', { clientId: CLIENT_ID, name: 'Acme Films', preferences: { marketingEmails: true } }, proposalContext());
  const nameChange = result.output.changes.find(change => change.field === 'Name');
  assert.equal(nameChange.from, 'Acme Studio');
  assert.equal(nameChange.to, 'Acme Films');
  const preferenceChange = result.output.changes.find(change => change.field.startsWith('Preference'));
  assert.equal(preferenceChange.from, 'false');
  assert.equal(preferenceChange.to, 'true');

  await assert.rejects(
    () => execute('propose_update_client', { clientId: CLIENT_ID }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  await assert.rejects(
    () => execute('propose_update_client', { clientId: CLIENT_ID, identifier: 'hijack@example.com' }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  await assert.rejects(
    () => execute('propose_update_client', { clientId: CLIENT_ID, name: 'Acme Studio' }, proposalContext()),
    error => error.code === 'NO_CHANGES'
  );
});

test('Client update proposals accept strict-mode null preference placeholders without treating them as changes', async () => {
  const stack = makeActionStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const result = await execute('propose_update_client', {
    clientId: CLIENT_ID,
    preferences: { emailNotifications: null, inAppNotifications: null, marketingEmails: true },
  }, proposalContext());
  assert.equal(result.output.changes.length, 1);
  assert.equal(result.output.changes[0].field, 'Preference: marketingEmails');
  assert.equal(result.output.changes[0].from, 'false');
  assert.equal(result.output.changes[0].to, 'true');
  assert.equal(stack.actionModel.rows.at(-1).args.preferences.marketingEmails, true);

  const nameOnly = await execute('propose_update_client', {
    clientId: CLIENT_ID,
    name: 'Acme Films',
    preferences: { emailNotifications: null, inAppNotifications: null, marketingEmails: null },
  }, proposalContext());
  assert.equal(nameOnly.output.changes.length, 1);
  assert.equal(nameOnly.output.changes[0].field, 'Name');

  await assert.rejects(
    () => execute('propose_update_client', {
      clientId: CLIENT_ID,
      preferences: { emailNotifications: null, inAppNotifications: null, marketingEmails: null },
    }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
});

test('Create-client proposals never accept a password and detect a taken email', async () => {
  const stack = makeActionStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const result = await execute('propose_create_client', { identifier: 'new@example.com', name: 'New Client' }, proposalContext());
  assert.equal(result.output.riskLevel, 'HIGH');
  assert.match(result.output.summary, /Create CLIENT account new@example.com/);
  assert.equal(JSON.stringify(result).toLowerCase().includes('password'), false);

  await assert.rejects(
    () => execute('propose_create_client', { identifier: 'acme@example.com' }, proposalContext()),
    error => error.code === 'CONFLICT'
  );
  await assert.rejects(
    () => execute('propose_create_client', { identifier: 'new@example.com', password: 'hunter2' }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
});

// ---------------------------------------------------------------------------
// Authorization and scope enforcement (PHASE 4 rules 1-4)
// ---------------------------------------------------------------------------

test('Action executor requires the crm.action scope and a live Main Admin', async () => {
  const stack = makeActionStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  await assert.rejects(
    () => execute('propose_wallet_adjustment', VALID_ADJUST, { userId: ADMIN_ID, scope: 'crm.read' }),
    error => error.code === 'FORBIDDEN' && error.status === 403
  );
  await assert.rejects(
    () => execute('propose_wallet_adjustment', VALID_ADJUST, { userId: OTHER_CLIENT_ID, scope: 'crm.action' }),
    error => error.code === 'FORBIDDEN' && error.status === 403
  );
  await assert.rejects(
    () => execute('propose_unknown_thing', {}, proposalContext()),
    error => error.code === 'UNKNOWN_ACTION' && error.status === 404
  );
  assert.equal(stack.actionModel.rows.length, 0);
});

test('A suspended or non-main-admin account cannot propose or confirm', async () => {
  const stack = makeActionStack();
  const index = stack.users.findIndex(row => row._id === ADMIN_ID);
  stack.users[index] = { ...stack.users[index], customRole: { name: 'Support' } };

  const execute = stack.service.getProposalExecutor(ADMIN_ID);
  await assert.rejects(
    () => execute('propose_wallet_adjustment', VALID_ADJUST, proposalContext()),
    error => error.code === 'FORBIDDEN'
  );
  await assert.rejects(
    () => stack.service.confirmAction({ adminId: ADMIN_ID, actionId: CLIENT_ID, token: 'x' }),
    error => error.code === 'FORBIDDEN'
  );
  await assert.rejects(
    () => stack.service.listActions({ adminId: ADMIN_ID }),
    error => error.code === 'FORBIDDEN'
  );
});

test('Proposal rate limit and audit availability are enforced', async () => {
  const stack = makeActionStack({ proposalsPerMinute: 1 });
  const execute = stack.service.getProposalExecutor(ADMIN_ID);
  await execute('propose_wallet_adjustment', VALID_ADJUST, proposalContext());
  await assert.rejects(
    () => execute('propose_wallet_adjustment', { ...VALID_ADJUST, credits: 600, description: 'A second distinct adjustment' }, proposalContext()),
    error => error.code === 'RATE_LIMIT' || error.code === 'ACTION_PREVIEW_FAILED'
  );

  const noAudit = makeActionStack();
  noAudit.store.rejectAudit = true;
  const executor = noAudit.service.getProposalExecutor(ADMIN_ID);
  await assert.rejects(
    () => executor('propose_wallet_adjustment', VALID_ADJUST, proposalContext()),
    error => error.code === 'AUDIT_UNAVAILABLE'
  );
  assert.equal(noAudit.actionModel.rows.length, 0);
});

test('Duplicate proposals are deduplicated instead of queued twice', async () => {
  const stack = makeActionStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  const first = await execute('propose_wallet_adjustment', VALID_ADJUST, proposalContext());
  const second = await execute('propose_wallet_adjustment', VALID_ADJUST, proposalContext());

  assert.equal(second.output.reused, true);
  assert.equal(second.output.actionId, first.output.actionId);
  assert.equal(second.confirmToken, null);
  assert.equal(stack.actionModel.rows.length, 1);
});

test('Focus isolation rejects a proposal for a different client and never injects one', () => {
  const focus = { clientId: CLIENT_ID };
  assert.equal(applyFocusToActionArgs('propose_wallet_adjustment', { clientId: OTHER_CLIENT_ID }, focus).ok, false);
  assert.equal(applyFocusToActionArgs('propose_update_client', { clientId: CLIENT_ID, name: 'X' }, focus).ok, true);
  const notInjected = applyFocusToActionArgs('propose_wallet_adjustment', { credits: 5 }, focus);
  assert.equal(notInjected.ok, true);
  assert.equal('clientId' in notInjected.args, false, 'a focused client is never silently written into a write argument');
  assert.equal(applyFocusToActionArgs('propose_create_client', { identifier: 'x@y.com' }, focus).ok, true);
});

// ---------------------------------------------------------------------------
// Confirmation execution (PHASE 4 rules 8-11)
// ---------------------------------------------------------------------------

async function proposed(stack, name, args) {
  const execute = stack.service.getProposalExecutor(ADMIN_ID);
  const result = await execute(name, args, proposalContext({ requestId: 'req-propose' }));
  return { actionId: result.output.actionId, token: result.confirmToken };
}

test('Confirmation is the only mutation path and reports the CRM result verbatim', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);

  await assert.rejects(
    () => stack.service.confirmAction({ adminId: ADMIN_ID, actionId }),
    error => error.code === 'CONFIRMATION_REQUIRED' && error.status === 403
  );
  await assert.rejects(
    () => stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token: 'guessed' }),
    error => error.code === 'INVALID_CONFIRMATION_TOKEN' && error.status === 403
  );

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.executed, true);
  assert.equal(confirmed.action.status, 'SUCCEEDED');
  assert.equal(confirmed.action.result.pool, 'walletCredits');
  assert.equal(confirmed.action.result.walletCredits, 600);
  assert.equal(confirmed.action.resultSource, 'crm.applyWalletAdjustment');

  assert.equal(stack.wallets[0].walletCredits, 600);
  assert.equal(stack.transactionModel.rows.length, 1);
  assert.equal(stack.transactionModel.rows[0].credits, 500);
  assert.equal(stack.notifications.length, 1);
  assert.equal(stack.actionModel.rows[0].statusHistory.some(entry => entry.status === 'SUCCEEDED'), true);

  const auditOps = stack.store.audits.map(entry => entry.operation);
  assert.ok(auditOps.includes('propose_wallet_adjustment'));
  assert.equal(stack.store.audits.filter(entry => entry.outcome === 'SUCCESS').length >= 2, true);
});

test('A confirmed action can never run twice, even concurrently', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);

  const outcomes = await Promise.allSettled([
    stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token }),
    stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token }),
  ]);
  const fulfilled = outcomes.filter(entry => entry.status === 'fulfilled');
  assert.equal(fulfilled.length, 1);
  assert.equal(stack.wallets[0].walletCredits, 600);
  assert.equal(stack.transactionModel.rows.length, 1);

  const rejected = outcomes.find(entry => entry.status === 'rejected');
  assert.ok(['ACTION_ALREADY_RUNNING', 'ACTION_ALREADY_FINALIZED'].includes(rejected.reason.code));

  const again = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token }).catch(error => error);
  assert.equal(again.code, 'ACTION_ALREADY_FINALIZED');
});

// A token is only ever good for the single action it was issued with. Without this
// binding, an admin holding any live token could confirm arbitrary other pending
// actions, including ones whose preview they never saw.
test('A confirmation token only works on the action it was issued for', async () => {
  const stack = makeActionStack();
  const mine = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);
  const other = await proposed(stack, 'propose_wallet_adjustment', {
    ...VALID_ADJUST, credits: 20, description: 'A separate smaller adjustment for later',
  });
  assert.notEqual(mine.actionId, other.actionId);

  await assert.rejects(
    () => stack.service.confirmAction({ adminId: ADMIN_ID, actionId: other.actionId, token: mine.token }),
    error => error.code === 'INVALID_CONFIRMATION_TOKEN' && error.status === 403
  );
  // The unrelated action survives the rejected attempt and is still confirmable.
  assert.equal(stack.actionModel.rows.find(row => String(row._id) === other.actionId).status, 'PENDING');

  const applied = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: mine.actionId, token: mine.token });
  assert.equal(applied.executed, true);
  assert.equal(stack.wallets[0].walletCredits, 600);
});

// Every other connector family is bounded; the confirmation queue must be too,
// because each rejected attempt also writes a permanent audit row.
test('The confirmation queue is rate limited and fails closed', async () => {
  const stack = makeActionStack({ confirmationsPerMinute: 3 });
  const first = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);
  const second = await proposed(stack, 'propose_wallet_adjustment', {
    ...VALID_ADJUST, credits: 20, description: 'A second adjustment to spend the queue budget',
  });

  // Two distinct bad attempts plus one good confirmation = the whole allowance.
  await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: first.actionId, token: 'wrong-one' }).catch(() => {});
  await stack.service.cancelAction({ adminId: ADMIN_ID, actionId: first.actionId, reason: 'withdrawn' });
  const ok = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: second.actionId, token: second.token });
  assert.equal(ok.executed, true);
  assert.equal(stack.wallets[0].walletCredits, 120);

  const confirmSubjects = stack.store.limits.filter(entry => entry.subject.startsWith('action-confirm:'));
  assert.equal(confirmSubjects.length, 3);
  assert.equal(confirmSubjects.every(entry => entry.maximum === 3), true);
  // The proposal bucket stays separate so failed confirmations cannot starve it.
  assert.equal(stack.store.limits.some(entry => entry.subject === `actions:${ADMIN_ID}`), true);

  const tripped = await stack.service.reissueToken({ adminId: ADMIN_ID, actionId: second.actionId }).catch(error => error);
  assert.equal(tripped.code, 'RATE_LIMIT');
  assert.equal(tripped.status, 429);

  // A security store that cannot answer must refuse the mutation, never skip the check.
  const broken = makeActionStack();
  const pending = await proposed(broken, 'propose_wallet_adjustment', VALID_ADJUST);
  broken.store.breakLimit = true;
  const denied = await broken.service.confirmAction({
    adminId: ADMIN_ID, actionId: pending.actionId, token: pending.token,
  }).catch(error => error);
  assert.equal(denied.code, 'AUDIT_UNAVAILABLE');
  assert.equal(denied.status, 503);
  assert.equal(broken.wallets[0].walletCredits, 100);
  assert.equal(broken.actionModel.rows.find(row => String(row._id) === pending.actionId).status, 'PENDING');
});

test('Rejections from the CRM are recorded, not swallowed', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', { ...VALID_ADJUST, credits: -80 });

  // Drain the balance through the CRM itself so the stored preview goes stale.
  stack.wallets[0].walletCredits = 10;

  const result = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(result.executed, false);
  assert.equal(result.action.status, 'FAILED');
  assert.equal(result.error.code, 'INSUFFICIENT_CREDITS');
  assert.equal(stack.wallets[0].walletCredits, 10);
  assert.equal(stack.transactionModel.rows.length, 0);
  assert.equal(stack.actionModel.rows[0].errorMessage.includes('Insufficient'), true);
});

test('Confirmation re-validates stored arguments and never trusts the proposal', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);
  const row = stack.actionModel.rows.find(candidate => String(candidate._id) === actionId);
  row.args = { clientId: CLIENT_ID, credits: 0, description: 'tampered' };

  const result = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(result.executed, false);
  assert.equal(result.action.status, 'FAILED');
  assert.equal(result.action.errorCode, 'INVALID_ARGUMENTS');
  assert.equal(stack.wallets[0].walletCredits, 100);
});

test('Cross-owner confirmation and reads are impossible', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);
  const other = stack.service.getProposalExecutor('b'.repeat(24));
  void other;

  await assert.rejects(
    () => stack.service.confirmAction({ adminId: 'b'.repeat(24), actionId, token }),
    error => error.code === 'FORBIDDEN'
  );

  // Same token, different owner document space: an alien id is simply not found.
  await assert.rejects(
    () => stack.service.getAction({ adminId: ADMIN_ID, actionId: OTHER_CLIENT_ID }),
    error => error.code === 'ACTION_NOT_FOUND'
  );
  assert.equal(stack.wallets[0].walletCredits, 100);
});

test('The confirmation window closes and a lost token can be reissued once', async () => {
  const stack = makeActionStack({ actionTtlMs: 60000 });
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);

  const reissued = await stack.service.reissueToken({ adminId: ADMIN_ID, actionId });
  assert.ok(reissued.confirmToken && reissued.confirmToken !== token);

  await assert.rejects(
    () => stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token }),
    error => error.code === 'INVALID_CONFIRMATION_TOKEN'
  );

  stack.advance(120000);
  const expired = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token: reissued.confirmToken }).catch(error => error);
  assert.equal(expired.code, 'ACTION_EXPIRED');
  assert.equal(stack.actionModel.rows.find(row => String(row._id) === actionId).status, 'EXPIRED');
  assert.equal(stack.wallets[0].walletCredits, 100);
});

test('A pending action can be cancelled and then never executed', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);

  const cancelled = await stack.service.cancelAction({ adminId: ADMIN_ID, actionId, reason: 'changed my mind' });
  assert.equal(cancelled.action.status, 'CANCELLED');
  await assert.rejects(
    () => stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token }),
    error => error.code === 'ACTION_ALREADY_FINALIZED'
  );
  await assert.rejects(
    () => stack.service.cancelAction({ adminId: ADMIN_ID, actionId }),
    error => error.code === 'ACTION_NOT_CANCELLABLE'
  );
  assert.equal(stack.wallets[0].walletCredits, 100);
});

test('Create-client confirmation takes the password only at confirm time', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_create_client', { identifier: 'Fresh@example.com', name: 'Fresh', company: 'Fresh Co' });

  const missing = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(missing.executed, false);
  assert.equal(missing.error.code, 'PASSWORD_REQUIRED');

  const retry = await proposed(stack, 'propose_create_client', { identifier: 'fresh2@example.com', name: 'Fresh Two' });
  const created = await stack.service.confirmAction({
    adminId: ADMIN_ID,
    actionId: retry.actionId,
    token: retry.token,
    secrets: { password: 'sup3rsecret' },
  });
  assert.equal(created.executed, true);
  assert.equal(created.action.result.identifier, 'fresh2@example.com');
  assert.equal(created.action.result.role, 'CLIENT');
  assert.equal(created.action.result.walletCreated, true);

  const serialized = JSON.stringify(stack.actionModel.rows);
  assert.equal(serialized.includes('sup3rsecret'), false);
  assert.equal(serialized.includes('hunter2'), false);
});

test('Client update confirmation writes through the extracted CRM operation', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_update_client', { clientId: CLIENT_ID, name: 'Acme Films', status: 'SUSPENDED' });

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.executed, true);
  assert.equal(confirmed.action.resultSource, 'crm.updateClientAccount');
  assert.equal(stack.users.find(row => String(row._id) === CLIENT_ID).profile.name, 'Acme Films');
  assert.equal(stack.users.find(row => String(row._id) === CLIENT_ID).status, 'SUSPENDED');
  assert.equal(confirmed.action.result.applied.some(change => change.field === 'Name' && change.to === 'Acme Films'), true);
});

test('An interrupted execution is reported as unknown, never as success', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);
  const row = stack.actionModel.rows.find(candidate => String(candidate._id) === actionId);
  row.status = 'EXECUTING';
  row.activeDedupeKey = null;
  row.confirmedAt = new Date('2026-12-19T09:00:00.000Z');

  const view = await stack.service.getAction({ adminId: ADMIN_ID, actionId });
  assert.equal(view.action.status, 'FAILED');
  assert.equal(view.action.errorCode, 'EXECUTION_OUTCOME_UNKNOWN');
  assert.match(view.action.errorMessage, /could not be verified/);
});

test('Action listing is owner-scoped and never leaks a token', async () => {
  const stack = makeActionStack();
  const first = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);
  await proposed(stack, 'propose_wallet_adjustment', { ...VALID_ADJUST, credits: 20, description: 'A different adjustment entirely' });

  const list = await stack.service.listActions({ adminId: ADMIN_ID });
  assert.equal(list.actions.length, 2);
  assert.ok(list.actions.every(action => action.status === 'PENDING'));
  assert.equal(JSON.stringify(list).includes(first.confirmToken), false);
});

// ---------------------------------------------------------------------------
// Routes (PHASE 4 rule 2: backend enforcement)
// ---------------------------------------------------------------------------

function makeGuardedRouter(router) {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/admin/ai-manager', (req, res, next) => {
    if (req.headers['x-role'] !== 'MAIN_ADMIN') return res.status(403).json({ error: 'MAIN ADMIN required' });
    req.mainAdmin = { id: ADMIN_ID, identifier: MAIN_ADMIN_IDENTIFIER };
    return next();
  }, router);
  return app;
}

async function request(app, method, path, { body, role = 'MAIN_ADMIN', headers = {} } = {}) {
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const port = server.address().port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-role': role, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch (error) { json = { raw: text }; }
    return { status: response.status, headers: response.headers, body: json };
  } finally {
    server.close();
  }
}

test('Action routes are unreachable while the feature flag is off', async () => {
  const router = createAdminAiManagerRouter({
    requireMainAdminAccount: (req, res, next) => { req.mainAdmin = { id: ADMIN_ID }; return next(); },
    service: { getStatus: async () => ({}), listConversations: async () => ({ conversations: [] }), chat: async () => ({}), actionsEnabled: () => false },
    actions: { listActions: async () => ({ actions: [] }), getAction: async () => ({ action: null }), confirmAction: async () => ({ executed: true }), cancelAction: async () => ({}), reissueToken: async () => ({}) },
  });
  const app = makeGuardedRouter(router);

  const list = await request(app, 'GET', '/admin/ai-manager/actions');
  assert.equal(list.status, 503);
  assert.equal(list.body.code, 'AI_MANAGER_ACTIONS_DISABLED');

  const confirm = await request(app, 'POST', `/admin/ai-manager/actions/${CLIENT_ID}/confirm`, { body: { token: 'x' } });
  assert.equal(confirm.status, 503);
  assert.equal(confirm.body.code, 'AI_MANAGER_ACTIONS_DISABLED');
});

test('Action routes validate the body shape and map CRM errors to HTTP status', async () => {
  const calls = [];
  const failure = Object.assign(new Error('Insufficient credits for this adjustment'), {
    code: 'INSUFFICIENT_CREDITS', status: 400, isCrmToolError: true,
  });
  const router = createAdminAiManagerRouter({
    requireMainAdminAccount: (req, res, next) => { req.mainAdmin = { id: ADMIN_ID }; return next(); },
    actionsEnabled: () => true,
    service: { getStatus: async () => ({}), actionsEnabled: () => true },
    actions: {
      listActions: async input => { calls.push(['list', input]); return { actions: [] }; },
      getAction: async input => { calls.push(['get', input]); return { action: { id: CLIENT_ID } }; },
      confirmAction: async input => { calls.push(['confirm', input]); throw failure; },
      cancelAction: async input => { calls.push(['cancel', input]); return { action: { status: 'CANCELLED' } }; },
      reissueToken: async input => { calls.push(['token', input]); return { confirmToken: 'fresh' }; },
    },
  });
  const app = makeGuardedRouter(router);

  assert.equal((await request(app, 'GET', '/admin/ai-manager/actions?limit=3')).status, 200);
  assert.equal(calls[0][1].adminId, ADMIN_ID);
  assert.equal(calls[0][1].limit, '3');

  const unknownKey = await request(app, 'POST', `/admin/ai-manager/actions/${CLIENT_ID}/confirm`, { body: { token: 'x', adminOverride: true } });
  assert.equal(unknownKey.status, 400);
  assert.equal(unknownKey.body.code, 'INVALID_REQUEST');

  const mapped = await request(app, 'POST', `/admin/ai-manager/actions/${CLIENT_ID}/confirm`, { body: { token: 'x', password: 'sup3rsecret' } });
  assert.equal(mapped.status, 400);
  assert.equal(mapped.body.code, 'INSUFFICIENT_CREDITS');
  assert.equal(calls.at(-1)[1].secrets.password, 'sup3rsecret');
  assert.equal(JSON.stringify(mapped.body).includes('sup3rsecret'), false);

  const tokenRoute = await request(app, 'POST', `/admin/ai-manager/actions/${CLIENT_ID}/token`, { body: {} });
  assert.equal(tokenRoute.status, 200);
  assert.equal(tokenRoute.body.confirmToken, 'fresh');

  const denied = await request(app, 'GET', '/admin/ai-manager/actions', { role: 'ADMIN' });
  assert.equal(denied.status, 403);
});

// ---------------------------------------------------------------------------
// Chat integration: the model can propose, never execute
// ---------------------------------------------------------------------------

function makeChatStack({ actionsEnabledFlag = true, actionService } = {}) {
  const conversations = { rows: [], async create(doc) { const row = { _id: CLIENT_ID, ...doc }; this.rows.push(row); return row; }, findOne() { return makeQuery(() => null); }, find() { return makeQuery(() => []); }, async updateOne() { return { matchedCount: 1 }; } };
  const messages = { rows: [], async create(doc) { const row = { _id: hexId('ee')(), createdAt: new Date('2026-12-19T10:00:00.000Z'), ...clone(doc) }; this.rows.push(row); return row; }, find() { return makeQuery(() => []); } };
  const usage = { rows: [], async create(doc) { this.rows.push(doc); return doc; } };
  const leaseState = { ownerId: null, expiresAt: new Date(0), unaccountedCostUsd: 0, reservedCostUsd: 0, reservedAt: null };
  const budgetLock = {
    async findOneAndUpdate(filter, update) {
      if (leaseState.ownerId && new Date(leaseState.expiresAt) > new Date('2026-12-19T10:00:00.000Z')) return null;
      Object.assign(leaseState, update.$set || {});
      return { ...leaseState };
    },
    async create(doc) { Object.assign(leaseState, doc); return { ...leaseState }; },
    async updateOne(filter, update) {
      if (filter.ownerId && filter.ownerId !== leaseState.ownerId) return { matchedCount: 0 };
      if (update.$set) Object.assign(leaseState, update.$set);
      if (update.$inc) {
        for (const [key, amount] of Object.entries(update.$inc)) leaseState[key] = (Number(leaseState[key]) || 0) + amount;
      }
      return { matchedCount: 1 };
    },
    state: leaseState,
  };
  const modelCalls = [];
  const reservations = [];
  const releases = [];
  const registry = createToolRegistry(Object.fromEntries(TOOL_NAMES.map(name => [name, async () => ({ tool: name, data: {} })])));

  const service = createManagerService({
    AiManagerConversation: conversations,
    AiManagerMessage: messages,
    AiManagerUsage: usage,
    AiBudgetLock: budgetLock,
    spendService: {
      async reserveCost({ costUsd }) { reservations.push(costUsd); return { reserved: true, costUsd }; },
      async releaseReservedCost({ costUsd } = {}) { releases.push(costUsd); return { released: true }; },
      async spendSummary() { return { dayCostUsd: 0, monthCostUsd: 0, dayStart: new Date(0), monthStart: new Date(0) }; },
      evaluateBudget: () => ({ allowed: true, dailyExceeded: false, monthlyExceeded: false }),
    },
    getManagerConfig: () => getManagerConfig({
      AI_MANAGER_ENABLED: 'true',
      OPENAI_API_KEY: 'test-key-never-real',
      [MANAGER_ACTIONS_FLAG_ENV]: actionsEnabledFlag ? 'true' : 'false',
    }),
    runtime: {
      registry,
      async ensureStore() {},
      store: { async limit() {} },
      getExecutor: () => async name => ({ tool: name, data: {} }),
    },
    actions: actionService,
    logger: { error() {} },
    now: () => new Date('2026-12-19T10:00:00.000Z'),
    callModel: async args => {
      modelCalls.push(args);
      if (modelCalls.length === 1) {
        return {
          text: '',
          toolCalls: [{ callId: 'call_1', name: 'propose_wallet_adjustment', arguments: JSON.stringify(VALID_ADJUST) }],
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          estimatedCostUsd: 0.001,
          aiMeta: { model: 'gpt-5.4-mini', requestId: 'req-1', latencyMs: 5 },
        };
      }
      return {
        text: 'I have prepared the change; nothing has happened yet.',
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        estimatedCostUsd: 0.001,
        aiMeta: { model: 'gpt-5.4-mini', requestId: 'req-2', latencyMs: 5 },
      };
    },
  });

  return { service, conversations, messages, usage, modelCalls, registry, reservations, releases };
}

test('Chat dispatches a proposal, hides the token from the model and surfaces the card', async () => {
  const stack = makeActionStack();
  const realRegistry = stack.service.registry;
  const actionService = {
    registry: realRegistry,
    listPendingForContext: async () => [],
    getProposalExecutor: () => async (name, args, context) => {
      assert.equal(context.scope, 'crm.action');
      assert.equal(context.userId, ADMIN_ID);
      assert.ok(context.conversationId === null || typeof context.conversationId === 'string');
      return stack.service.getProposalExecutor(ADMIN_ID)(name, args, {
        userId: ADMIN_ID, scope: 'crm.action', transport: 'manager_ai',
        conversationId: context.conversationId, requestId: context.requestId,
      });
    },
  };

  const chat = makeChatStack({ actionService });
  const result = await chat.service.chat({ adminId: ADMIN_ID, message: 'Give Acme 500 credits' });

  assert.equal(result.proposals.length, 1);
  assert.equal(result.proposals[0].action, 'propose_wallet_adjustment');
  assert.equal(result.proposals[0].confirmToken && result.proposals[0].confirmToken.length > 20, true);
  assert.equal(result.toolCalls[0].ok, true);
  assert.equal(stack.actionModel.rows.length, 1);
  assert.equal(stack.wallets[0].walletCredits, 100, 'the chat turn itself must not mutate the CRM');

  // The token never enters the model conversation.
  const secondCall = chat.modelCalls[1];
  const outputEntries = secondCall.input.filter(entry => entry.type === 'function_call_output');
  assert.equal(outputEntries.length, 1);
  assert.equal(outputEntries[0].output.includes(secondCall ? result.proposals[0].confirmToken : ''), false);
  assert.match(outputEntries[0].output, /PENDING_CONFIRMATION/);

  // Nor into the persisted transcript.
  const assistant = chat.messages.rows.find(row => row.role === 'ASSISTANT');
  assert.equal(assistant.meta.proposals.length, 1);
  assert.equal(assistant.meta.proposals[0].confirmToken, undefined);
  assert.equal(JSON.stringify(assistant).includes(result.proposals[0].confirmToken), false);
});

test('A first-turn proposal is linked to the new conversation once it exists', async () => {
  const stack = makeActionStack();
  const chat = makeChatStack({ actionService: stack.service });
  const result = await chat.service.chat({ adminId: ADMIN_ID, message: 'Give Acme 500 credits' });

  assert.equal(result.proposals.length, 1);
  // The conversation is created only after the model has answered, so the
  // proposal starts unlinked and is attached once the conversation id exists.
  assert.equal(stack.actionModel.rows.length, 1);
  assert.equal(String(stack.actionModel.rows[0].conversationId), CLIENT_ID);
  const listed = await stack.service.listActions({ adminId: ADMIN_ID, conversationId: CLIENT_ID, limit: 50 });
  assert.equal(listed.actions.length, 1);
  assert.equal(listed.actions[0].id, result.proposals[0].actionId);
});

test('attachConversation only links unlinked actions owned by this admin', async () => {
  const updates = [];
  const Action = {
    async updateMany(filter, update) {
      updates.push({ filter, update });
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
  const service = createManagerActionService({
    AiManagerAction: Action,
    store: makeStore(() => Date.now()),
    registry: { get() { return null; } },
  });

  const invalid = await service.attachConversation({ adminId: ADMIN_ID, conversationId: 'bad-id', actionIds: [CLIENT_ID] });
  assert.equal(invalid.attached, 0);
  assert.equal(updates.length, 0, 'an invalid conversation id must never touch action rows');

  const attached = await service.attachConversation({
    adminId: ADMIN_ID,
    conversationId: CLIENT_ID,
    actionIds: [OTHER_CLIENT_ID, 'not-an-id'],
  });
  assert.equal(attached.attached, 1);
  assert.equal(updates.length, 1);
  assert.deepEqual(clone(updates[0].filter), {
    _id: { $in: [OTHER_CLIENT_ID] },
    ownerId: ADMIN_ID,
    conversationId: null,
  });
  assert.deepEqual(clone(updates[0].update), { $set: { conversationId: CLIENT_ID } });
});

test('Chat refuses a proposal tool when the deployment keeps Manager AI read-only', async () => {
  const chat = makeChatStack({ actionsEnabledFlag: false });
  const result = await chat.service.chat({ adminId: ADMIN_ID, message: 'Give Acme 500 credits' });

  assert.deepEqual(result.proposals, []);
  assert.equal(result.toolCalls[0].ok, false);
  assert.equal(result.toolCalls[0].code, 'UNKNOWN_TOOL');
  assert.equal(chat.modelCalls[1].input.find(entry => entry.type === 'function_call_output').output.includes('read-only'), true);
});

test('getStatus reports write capability only when proposals are exposed', async () => {
  const readOnly = makeChatStack({ actionsEnabledFlag: false });
  const statusOff = await readOnly.service.getStatus();
  assert.equal(statusOff.readOnly, true);
  assert.equal(statusOff.actionsEnabled, false);
  assert.equal(statusOff.tools, 13);

  const stack = makeActionStack();
  const writable = makeChatStack({ actionService: { registry: stack.service.registry, listPendingForContext: async () => [], getProposalExecutor: () => async () => ({ output: null, confirmToken: null }) } });
  const statusOn = await writable.service.getStatus();
  assert.equal(statusOn.readOnly, false);
  assert.equal(statusOn.actionsEnabled, true);
  assert.equal(statusOn.promptVersion, 'v2');
  assert.equal(statusOn.actionTools, ACTION_TOOL_NAMES.length);
  assert.equal(statusOn.limits.actionProposalsPerMinute, 10);
});

// ---------------------------------------------------------------------------
// Remaining milestone safeguards
// ---------------------------------------------------------------------------

test('A zero-credit adjustment is refused by the schema before any CRM contact', async () => {
  const stack = makeActionStack();
  const execute = stack.service.getProposalExecutor(ADMIN_ID);

  await assert.rejects(
    () => execute('propose_wallet_adjustment', { ...VALID_ADJUST, credits: 0 }, proposalContext()),
    error => error.code === 'INVALID_ARGUMENTS'
  );
  // A no-op can never occupy a confirmation slot or reach the ledger.
  assert.equal(stack.actionModel.rows.length, 0);
  assert.equal(stack.wallets[0].walletCredits, 100);
  assert.equal(stack.transactionModel.rows.length, 0);

  // Beyond the additive AI ceiling is rejected too, in both directions.
  for (const credits of [10001, -10001]) {
    await assert.rejects(
      () => execute('propose_wallet_adjustment', { ...VALID_ADJUST, credits, description: `Attempt to move ${credits} credits` }, proposalContext()),
      error => error.code === 'INVALID_ARGUMENTS'
    );
  }
  assert.equal(stack.actionModel.rows.length, 0);
});

test('Two concurrent wallet confirmations on one client both apply and the balance stays exact', async () => {
  const stack = makeActionStack();
  const add = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);
  const remove = await proposed(stack, 'propose_wallet_adjustment', {
    clientId: CLIENT_ID, credits: -30, description: 'Remove an over-issued credit batch',
  });

  const [first, second] = await Promise.all([
    stack.service.confirmAction({ adminId: ADMIN_ID, actionId: add.actionId, token: add.token }),
    stack.service.confirmAction({ adminId: ADMIN_ID, actionId: remove.actionId, token: remove.token }),
  ]);

  assert.equal(first.executed, true);
  assert.equal(second.executed, true);
  // $inc semantics: interleaving must never lose or double-apply an adjustment.
  assert.equal(stack.wallets[0].walletCredits, 100 + 500 - 30);
  assert.equal(stack.transactionModel.rows.length, 2);
  assert.deepEqual(stack.transactionModel.rows.map(row => row.credits).sort((a, b) => a - b), [-30, 500]);
  // Ledger rows stay INR-neutral: credits and money are separate denominations.
  assert.equal(stack.transactionModel.rows.every(row => row.amount === 0), true);
  assert.equal(stack.actionModel.rows.filter(row => row.status === 'SUCCEEDED').length, 2);
});

test('The admin panel reuses the extracted CRM operations instead of duplicating them', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '../src/routes/admin.js'), 'utf8');

  function handler(marker) {
    const start = source.indexOf(marker);
    assert.ok(start !== -1, `route ${marker} still exists`);
    const end = source.indexOf('\n});', start);
    assert.ok(end !== -1);
    return source.slice(start, end);
  }

  const adjust = handler("router.post('/wallets/:clientId/adjust'");
  assert.match(adjust, /applyWalletAdjustment\(/);
  assert.match(adjust, /Only main admin can adjust wallets/);
  assert.doesNotMatch(adjust, /\$inc:/, 'the wallet increment must live only in the extracted service');
  assert.doesNotMatch(adjust, /TransactionModel\.create|WalletTransaction\.create/);

  const createUser = handler("router.post('/users'");
  assert.match(createUser, /createClientAccount\(/);
  assert.doesNotMatch(createUser, /hashPassword\(/, 'password hashing must live only in the extracted service');

  const patchUser = handler("router.patch('/users/:userId'");
  assert.match(patchUser, /updateClientAccount\(/);

  // The extracted modules are the single implementation the AI path also uses.
  const walletActions = require('../src/services/crmActions/walletActions');
  const clientActions = require('../src/services/crmActions/clientActions');
  assert.equal(typeof walletActions.applyWalletAdjustment, 'function');
  assert.equal(typeof walletActions.resolveWalletAdjustment, 'function');
  assert.equal(typeof clientActions.createClientAccount, 'function');
  assert.equal(typeof clientActions.updateClientAccount, 'function');
});

// The action store writes through $set/$push operators. Mongoose strict mode
// silently drops keys that are not declared on the schema, which would make the
// audit trail and the one-time token inert against real MongoDB while every
// fake-model test stayed green. So the schema itself is asserted here.
test('The audit model declares every field the action store persists', () => {
  const { AiManagerAction } = require('../src/models/AiManagerAction');
  const persisted = [
    'ownerId', 'conversationId', 'requestId', 'transport', 'action', 'riskLevel',
    'args', 'argsHash', 'dedupeKey', 'activeDedupeKey', 'summary', 'changes', 'impact',
    'status', 'statusHistory', 'confirmTokenHash', 'expiresAt', 'confirmedBy', 'confirmedAt',
    'executedAt', 'cancelledBy', 'cancelledAt', 'result', 'resultSource', 'errorCode', 'errorMessage',
  ];
  for (const field of persisted) {
    assert.ok(AiManagerAction.schema.path(field), `AiManagerAction is missing the declared path: ${field}`);
  }
  // The token hash is never returned by a default read.
  assert.equal(AiManagerAction.schema.path('confirmTokenHash').options.select, false);
  // Terminal records must outlive the confirmation window: only expiresAt carries a TTL.
  const ttlIndexes = AiManagerAction.schema.indexes().filter(entry => {
    const [, options] = entry;
    return options && options.expireAfterSeconds !== undefined;
  });
  assert.equal(ttlIndexes.length, 1);
  assert.deepEqual(Object.keys(ttlIndexes[0][0]), ['expiresAt']);
  // Duplicate proposals are blocked by one partial unique dedupe index.
  const dedupe = AiManagerAction.schema.indexes().find(entry => {
    const [fields, options] = entry;
    return fields.activeDedupeKey === 1 && options && options.unique === true;
  });
  assert.ok(dedupe, 'activeDedupeKey needs a unique partial index');
  assert.deepEqual(Object.keys(dedupe[0]), ['ownerId', 'activeDedupeKey']);
});

test('Enabling proposals never adds or bypasses a paid budget reservation', async () => {
  const stack = makeActionStack();
  const actionService = {
    registry: stack.service.registry,
    listPendingForContext: async () => [],
    getProposalExecutor: () => async (name, args, context) => stack.service.getProposalExecutor(ADMIN_ID)(
      name, args, { userId: ADMIN_ID, scope: 'crm.action', transport: 'manager_ai', conversationId: null, requestId: context.requestId }
    ),
  };

  const withActions = makeChatStack({ actionService });
  const result = await withActions.service.chat({ adminId: ADMIN_ID, message: 'Give Acme 500 credits' });

  // One model round produced a tool call and one produced the answer. Exactly one
  // conservative reservation is taken per paid round; the CRM proposal itself is
  // free and therefore must never reserve or release budget.
  assert.equal(withActions.modelCalls.length, 2);
  assert.equal(result.proposals.length, 1);
  assert.equal(withActions.reservations.length, 2);
  assert.equal(withActions.releases.length, 2);
  assert.equal(withActions.usage.rows.length, 2);
  assert.ok(withActions.reservations.every(cost => Number(cost) > 0));
  // The lease is released back to the shared pool the client AI also uses.
  assert.equal(withActions.modelCalls.every(call => call.config.apiKey === 'test-key-never-real'), true);

  // A read-only deployment takes the identical budget path.
  const readOnly = makeChatStack({ actionsEnabledFlag: false });
  await readOnly.service.chat({ adminId: ADMIN_ID, message: 'Give Acme 500 credits' });
  assert.equal(readOnly.reservations.length, readOnly.modelCalls.length);
  assert.equal(readOnly.releases.length, readOnly.modelCalls.length);
});

// ---------------------------------------------------------------------------
// Wallet safety (D1 overdraft, D2 atomicity, D3 stale preview)
//
// These three defects were reproduced against a real MongoDB replica set; the
// database suite is outside the repository, so the guarantees are pinned here too
// and a refactor cannot quietly restore a read-then-write debit.
// ---------------------------------------------------------------------------

const { applyWalletAdjustment } = require('../src/services/crmActions/walletActions');

function clientRow() {
  return {
    _id: CLIENT_ID,
    role: 'CLIENT',
    identifier: 'acme@example.com',
    status: 'ACTIVE',
    isDeleted: false,
    profile: { name: 'Acme Studio' },
  };
}

function walletStack(balance = 100) {
  const wallets = [{ _id: 'ff'.padEnd(22, '0') + '08', clientId: CLIENT_ID, walletCredits: balance, subscriptionCredits: 0 }];
  return {
    wallets,
    User: makeUserModel({ rows: [clientRow()] }),
    Wallet: makeWalletModel(wallets),
    ledger: makeTransactionModel(),
  };
}

test('D1 a debit reaches the database as one conditional write, not a read plus an unguarded $inc', async () => {
  const stack = makeActionStack();
  const writes = [];
  const realWrite = stack.walletModel.findOneAndUpdate.bind(stack.walletModel);
  stack.walletModel.findOneAndUpdate = (filter, update, options) => {
    writes.push({ filter, update, options });
    return realWrite(filter, update, options);
  };

  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', {
    clientId: CLIENT_ID, credits: -60, description: 'Remove credits that were granted in error',
  });
  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });

  assert.equal(confirmed.executed, true);
  assert.equal(writes.length, 1, 'the pool moves through exactly one write');
  assert.deepEqual(writes[0].filter.walletCredits, { $gte: 60 }, 'the debit carries the balance it needs as a write condition');
  assert.deepEqual(writes[0].update.$inc, { walletCredits: -60 });
  assert.equal(stack.wallets[0].walletCredits, 40);
  assert.equal(stack.transactionModel.rows.length, 1);
});

test('D1 a credit needs no guard and still moves once', async () => {
  const stack = makeActionStack();
  const writes = [];
  const realWrite = stack.walletModel.findOneAndUpdate.bind(stack.walletModel);
  stack.walletModel.findOneAndUpdate = (filter, update, options) => {
    writes.push({ filter, update, options });
    return realWrite(filter, update, options);
  };

  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);
  await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });

  assert.deepEqual(writes[0].filter, { _id: stack.wallets[0]._id }, 'adding credits is never blocked by a balance filter');
  assert.equal(stack.wallets[0].walletCredits, 600);
});

test('D1 a stale balance read cannot push the pool below zero - the write is authoritative', async () => {
  const ctx = walletStack(5);
  const storedFindOne = ctx.Wallet.findOne.bind(ctx.Wallet);
  let reads = 0;
  ctx.Wallet.findOne = filter => {
    const query = storedFindOne(filter);
    return {
      ...query,
      exec: async () => {
        const row = await query.exec();
        reads += 1;
        // First read sees a healthy balance; the stored row is already nearly
        // empty, which is precisely what a concurrent writer produces.
        return reads === 1 && row ? { ...row, walletCredits: 500 } : row;
      },
    };
  };

  await assert.rejects(
    () => applyWalletAdjustment(
      { clientId: CLIENT_ID, credits: -40, description: 'Debit attempted against a stale snapshot', isHidden: true },
      { User: ctx.User, Wallet: ctx.Wallet, WalletTransaction: ctx.ledger, createNotification: async () => ({}) }
    ),
    error => error.code === 'INSUFFICIENT_CREDITS' && error.status === 400
  );
  assert.equal(ctx.wallets[0].walletCredits, 5, 'the stale snapshot never reached the database');
  assert.equal(ctx.ledger.rows.length, 0);
});

test('D3 a confirmation whose balance moved after the preview is refused and changes nothing', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', {
    clientId: CLIENT_ID, credits: -60, description: 'Remove credits that were granted in error',
  });

  // The preview state the Admin actually approved is stored with the action.
  assert.deepEqual(stack.actionModel.rows[0].preconditions, {
    walletId: stack.wallets[0]._id, pool: 'walletCredits', expectedBalance: 100,
  });

  // Somebody else spends credits before the Admin clicks.
  stack.wallets[0].walletCredits = 90;

  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.executed, false);
  assert.equal(confirmed.action.status, 'FAILED');
  assert.equal(confirmed.error.code, 'PREVIEW_STALE');
  assert.equal(confirmed.error.message.includes('Nothing was changed'), true);
  assert.equal(stack.wallets[0].walletCredits, 90, 'the confirmed card promised 40; it must not silently apply 30');
  assert.equal(stack.transactionModel.rows.length, 0);

  // A fresh preview of the same intent now goes through.
  const fresh = await proposed(stack, 'propose_wallet_adjustment', {
    clientId: CLIENT_ID, credits: -60, description: 'Remove credits after the balance moved',
  });
  const second = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId: fresh.actionId, token: fresh.token });
  assert.equal(second.executed, true);
  assert.equal(stack.wallets[0].walletCredits, 30);
});

test('D3 an action stored without preview state still confirms normally', async () => {
  const stack = makeActionStack();
  const { actionId, token } = await proposed(stack, 'propose_wallet_adjustment', VALID_ADJUST);
  stack.actionModel.rows[0].preconditions = null;
  const confirmed = await stack.service.confirmAction({ adminId: ADMIN_ID, actionId, token });
  assert.equal(confirmed.executed, true);
  assert.equal(stack.wallets[0].walletCredits, 600);
});

test('D2 a ledger failure with no transactions available leaves no orphaned credits', async () => {
  const ctx = walletStack(100);
  let calls = 0;
  const failingLedger = {
    create: async doc => {
      calls += 1;
      if (calls === 1) throw new Error('ledger storage unreachable');
      return ctx.ledger.create(doc);
    },
  };

  await assert.rejects(
    () => applyWalletAdjustment(
      { clientId: CLIENT_ID, credits: 50, description: 'Adjustment whose ledger row will fail', isHidden: true },
      { User: ctx.User, Wallet: ctx.Wallet, WalletTransaction: failingLedger, createNotification: async () => ({}) }
    ),
    error => error.code === 'ADJUSTMENT_REVERSED'
  );
  assert.equal(ctx.wallets[0].walletCredits, 100, 'the move was undone');
  assert.equal(ctx.ledger.rows.length, 1, 'the reversal is itself recorded');
  assert.equal(ctx.ledger.rows[0].credits, -50);
  assert.equal(ctx.ledger.rows[0].isHidden, true, 'a bookkeeping reversal stays out of the client view');
});

test('D2 a compensation that cannot run is reported as an unverified wallet, never as unchanged', async () => {
  const ctx = walletStack(100);
  const realWrite = ctx.Wallet.findOneAndUpdate.bind(ctx.Wallet);
  let writes = 0;
  ctx.Wallet.findOneAndUpdate = (filter, update, options) => {
    writes += 1;
    if (writes === 2) {
      // The reversal write fails, so the credits really are still moved.
      return makeQuery(() => { throw new Error('wallet collection unavailable'); });
    }
    return realWrite(filter, update, options);
  };
  const failingLedger = { create: async () => { throw new Error('ledger storage unreachable'); } };

  await assert.rejects(
    () => applyWalletAdjustment(
      { clientId: CLIENT_ID, credits: 50, description: 'Adjustment that cannot be compensated', isHidden: true },
      { User: ctx.User, Wallet: ctx.Wallet, WalletTransaction: failingLedger, createNotification: async () => ({}) }
    ),
    error => error.code === 'WALLET_STATE_UNCORRECTED' && error.status === 500
      && error.message.includes('could not be reversed')
  );
  assert.equal(ctx.wallets[0].walletCredits, 150);
});

test('D2 the notification only ever follows a committed adjustment', async () => {
  const ctx = walletStack(100);
  const notifications = [];
  const failingLedger = { create: async () => { throw new Error('ledger storage unreachable'); } };

  await applyWalletAdjustment(
    { clientId: CLIENT_ID, credits: 50, description: 'Adjustment whose ledger row fails', isHidden: false },
    { User: ctx.User, Wallet: ctx.Wallet, WalletTransaction: failingLedger, createNotification: async p => notifications.push(p) }
  ).catch(() => {});

  assert.equal(ctx.wallets[0].walletCredits, 100);
  assert.equal(notifications.length, 0, 'a client is never told about credits that did not land');
});

