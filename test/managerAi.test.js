'use strict';

// Offline Manager AI tests: no network, no database, no .env, no real API key.
// OpenAI calls and CRM tool execution are mocked or injected.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

const root = path.resolve(__dirname, '..');
const readSource = file => fs.readFileSync(path.join(root, file), 'utf8');

const { getManagerConfig } = require('../src/services/ai/managerConfig');
const { getManagerPrompt, buildManagerContextInstructions } = require('../src/services/ai/managerPrompt');
const {
  ACTIVE_CLIENT_FILTER,
  MARKETPLACE_PLAN_FILTER,
  OPERATIONAL_TASK_FILTER,
  applyFocusToToolArgs,
  createManagerContextResolver,
  normalizeContextInput,
} = require('../src/services/ai/managerContextResolver');
const { TOOL_NAMES, buildManagerTools, stripNullArguments } = require('../src/services/ai/managerToolCatalog');
const { createSpendService, resetLocalUnaccountedForTests } = require('../src/services/ai/aiSpendService');
const { callManagerModel, buildManagerRequestBody } = require('../src/services/ai/managerOpenAIClient');
const { createToolRegistry, createToolExecutor } = require('../src/services/crmTools/registry');
const { createMainAdminPolicy } = require('../src/services/crmTools/policy');
const { createSecurityStore } = require('../src/services/crmTools/securityStore');
const { createManagerService, ManagerAiError } = require('../src/services/ai/managerService');
const { isMainAdminAccountRecord } = require('../src/middleware/authorization');
const { createAdminAiManagerRouter } = require('../src/routes/adminAiManager');
const { AiBudgetLock } = require('../src/models/AiBudgetLock');
const aiPricing = require('../src/services/ai/aiPricing');

const ADMIN_ID = 'a'.repeat(24);
const OTHER_ADMIN_ID = 'b'.repeat(24);
const CLIENT_ID = 'c'.repeat(24);
const TASK_ID = 'd'.repeat(24);
const PLAN_ID = 'e'.repeat(24);
const ORDER_ID = 'f'.repeat(24);
const OTHER_CLIENT_ID = '1'.repeat(24);
const OTHER_TASK_ID = '2'.repeat(24);

const SAMPLE_ARGS = {
  search_clients: { limit: 10, cursor: null, search: 'Acme', status: null },
  get_client_summary: { clientId: CLIENT_ID },
  list_plans: { limit: 10, cursor: null, categoryId: null },
  get_plan: { planId: PLAN_ID },
  list_tasks: { limit: 10, cursor: null, clientId: null, status: null },
  get_task: { taskId: TASK_ID, clientId: null },
  get_task_progress: { taskId: TASK_ID, clientId: null },
  list_orders: { limit: 10, cursor: null, clientId: null, status: null },
  get_order: { orderId: ORDER_ID, clientId: null },
  get_wallet: { clientId: CLIENT_ID },
  list_wallet_transactions: { limit: 10, cursor: null, clientId: CLIENT_ID, fromDate: '2026-09-01', toDate: '2026-09-10' },
  get_client_report: { clientId: CLIENT_ID, fromDate: null, toDate: null },
  get_business_summary: { fromDate: null, toDate: null },
};

function managerConfig(overrides = {}) {
  return getManagerConfig({
    AI_MANAGER_ENABLED: 'true',
    OPENAI_API_KEY: 'test-key-never-real',
    OPENAI_MODEL: 'gpt-5.4-mini',
    OPENAI_TIMEOUT_MS: '5000',
    OPENAI_MAX_RETRIES: '0',
    OPENAI_MAX_OUTPUT_TOKENS: '200',
    OPENAI_RETRY_BASE_DELAY_MS: '0',
    AI_ASSISTANT_DAILY_BUDGET_USD: '1',
    AI_ASSISTANT_MONTHLY_BUDGET_USD: '20',
    ...overrides,
  });
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function hexId(prefix) {
  let counter = 0;
  return () => `${prefix}${String(++counter).padStart(22, '0')}`;
}

function matchesFilter(doc, filter = {}) {
  return Object.entries(filter).every(([key, expected]) => String(doc[key]) === String(expected));
}

function sortRows(rows, sort) {
  if (!sort) return rows;
  const entries = Object.entries(sort);
  return rows.slice().sort((a, b) => {
    for (const [key, dir] of entries) {
      const aValue = key === 'createdAt' || key === 'updatedAt' || key === 'lastMessageAt' ? new Date(a[key]).getTime() : String(a[key]);
      const bValue = key === 'createdAt' || key === 'updatedAt' || key === 'lastMessageAt' ? new Date(b[key]).getTime() : String(b[key]);
      if (aValue !== bValue) return dir < 0 ? (bValue > aValue ? 1 : -1) : (aValue > bValue ? 1 : -1);
    }
    return 0;
  });
}

function makeQuery(executor) {
  const state = {};
  const query = {
    select() { return query; },
    sort(value) { state.sort = value; return query; },
    limit(value) { state.limit = value; return query; },
    lean() { return query; },
    exec: async () => executor(state),
    then(resolve, reject) { return Promise.resolve(executor(state)).then(resolve, reject); },
  };
  return query;
}

function makeConversationModel() {
  const rows = [];
  const nextId = hexId('c1');
  let clock = new Date('2026-09-23T10:00:00.000Z').getTime();
  const tick = () => new Date((clock += 1000));
  return {
    rows,
    async create(doc) {
      const now = tick();
      const row = { _id: doc._id || nextId(), status: 'ACTIVE', messageCount: 0, createdAt: now, updatedAt: now, ...doc };
      rows.push(row);
      return clone(row);
    },
    find(filter) {
      return makeQuery(state => {
        let items = rows.filter(row => matchesFilter(row, filter)).map(clone);
        items = sortRows(items, state.sort);
        if (state.limit) items = items.slice(0, state.limit);
        return items;
      });
    },
    findOne(filter) {
      return makeQuery(() => {
        const found = rows.find(row => matchesFilter(row, filter));
        return found ? clone(found) : null;
      });
    },
    async updateOne(filter, update) {
      const row = rows.find(item => matchesFilter(item, filter));
      if (!row) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$inc) {
        for (const [key, amount] of Object.entries(update.$inc)) row[key] = (Number(row[key]) || 0) + amount;
      }
      if (update.$set) Object.assign(row, update.$set);
      row.updatedAt = tick();
      return { matchedCount: 1, modifiedCount: 1 };
    },
  };
}

function makeMessageModel() {
  const rows = [];
  const nextId = hexId('m2');
  let clock = new Date('2026-09-23T10:00:00.000Z').getTime();
  const tick = () => new Date((clock += 1000));
  return {
    rows,
    async create(doc) {
      const now = tick();
      const row = { _id: doc._id || nextId(), createdAt: now, ...doc };
      rows.push(row);
      return clone(row);
    },
    find(filter) {
      return makeQuery(state => {
        let items = rows.filter(row => matchesFilter(row, filter)).map(clone);
        items = sortRows(items, state.sort);
        if (state.limit) items = items.slice(0, state.limit);
        return items;
      });
    },
  };
}

function makeUsageModel() {
  const rows = [];
  const model = {
    rows,
    failCreate: false,
    async create(doc) {
      if (model.failCreate) throw new Error('simulated usage write failure');
      const row = { _id: `usage-${rows.length + 1}`, ...doc };
      rows.push(row);
      return row;
    },
    async aggregate() {
      const total = rows.reduce((sum, row) => sum + (Number(row.estimatedCostUsd) || 0), 0);
      return [{ dayCostUsd: total, monthCostUsd: total }];
    },
  };
  return model;
}

function makeBudgetLock({ busy = false, failAcquire = false, failRenew = false, failRelease = false, failDebt = false, failReserve = false, failSettle = false } = {}) {
  const state = {
    _id: 'openai_generation',
    ownerId: busy ? 'other-owner' : null,
    expiresAt: busy ? new Date('2026-09-23T13:00:00.000Z') : new Date(0),
    unaccountedCostUsd: 0,
    accountingDebtAt: null,
    reservedCostUsd: 0,
    reservedAt: null,
  };
  const calls = { renew: 0, release: 0, reserve: 0, settle: 0 };
  const options = { failRenew, failRelease, failDebt, failReserve, failSettle };
  return {
    state,
    calls,
    options,
    async findOne() {
      return { ...state };
    },
    async findOneAndUpdate(filter, update) {
      if (failAcquire) throw new Error('simulated lease acquire failure');
      if (state.ownerId && state.expiresAt > new Date('2026-09-23T12:00:00.000Z')) return null;
      if (update && update.$set) Object.assign(state, update.$set);
      return { ...state };
    },
    async create(doc) {
      if (state.ownerId && state.expiresAt > new Date('2026-09-23T12:00:00.000Z')) {
        const error = new Error('duplicate key');
        error.code = 11000;
        throw error;
      }
      Object.assign(state, doc);
      return { ...state };
    },
    async updateOne(filter, update) {
      if (update.$inc) {
        if (filter.ownerId && filter.ownerId !== state.ownerId) return { matchedCount: 0 };
        for (const [key, amount] of Object.entries(update.$inc)) {
          if (key === 'unaccountedCostUsd' && options.failDebt) {
            throw new Error('simulated debt write failure');
          }
          if (key === 'reservedCostUsd' && amount > 0) {
            if (options.failReserve) throw new Error('simulated reservation write failure');
            calls.reserve += 1;
          }
          if (key === 'reservedCostUsd' && amount < 0) {
            if (options.failSettle) throw new Error('simulated reservation release failure');
            calls.settle += 1;
          }
          state[key] = (Number(state[key]) || 0) + amount;
        }
        if (update.$set) Object.assign(state, update.$set);
        return { matchedCount: 1 };
      }
      if (filter.ownerId && filter.ownerId !== state.ownerId) return { matchedCount: 0 };
      if (update.$set?.ownerId === null) {
        if (options.failRelease) throw new Error('simulated lease release failure');
        calls.release += 1;
      } else if (filter.ownerId) {
        if (options.failRenew) throw new Error('simulated lease renew failure');
        calls.renew += 1;
      }
      Object.assign(state, update.$set);
      return { matchedCount: 1 };
    },
  };
}

function textResponse(text, overrides = {}) {
  return {
    text,
    toolCalls: [],
    usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cachedInputTokens: 0 },
    usageEstimated: false,
    estimatedCostUsd: 0.001,
    aiMeta: { model: 'gpt-5.4-mini', requestId: 'req-test', latencyMs: 10, finishReason: 'completed' },
    ...overrides,
  };
}

function toolResponse(calls, overrides = {}) {
  return textResponse('', {
    toolCalls: calls.map((call, index) => ({
      callId: `call_${index + 1}_${Math.random().toString(16).slice(2, 8)}`,
      name: call.name,
      arguments: JSON.stringify(call.args || {}),
    })),
    ...overrides,
  });
}

function createHarness(options = {}) {
  const configOverrides = options.configOverrides || {};
  const draftSpend = { dayCostUsd: 0, monthCostUsd: 0, ...(options.draftSpend || {}) };
  const conversations = makeConversationModel();
  const messages = makeMessageModel();
  const usage = makeUsageModel();
  if (options.existingUsageCost) {
    usage.rows.push({ estimatedCostUsd: options.existingUsageCost });
  }
  const budgetLock = makeBudgetLock(options.budgetLockOptions || {});
  const script = options.script ? options.script.slice() : [];
  let scriptIndex = 0;
  const modelCalls = [];
  const toolExecutions = [];
  const limitCalls = [];
  const contextResolutions = [];
  const stored = {};
  for (const name of TOOL_NAMES) stored[name] = { stub: name };

  const stubService = {};
  for (const name of TOOL_NAMES) stubService[name] = async () => stored[name];
  const registry = createToolRegistry(stubService);
  const config = managerConfig(configOverrides);

  const callModel = options.callModel || (async ({ config: callConfig, instructions, input, tools, toolChoice, pricing }) => {
    modelCalls.push({ config: callConfig, instructions, input: clone(input), tools, toolChoice, pricing });
    const next = script[scriptIndex++];
    if (!next) throw new Error('script exhausted');
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next({ input, tools, toolChoice });
    return next;
  });

  const runtime = {
    registry,
    async ensureStore() {},
    store: {
      async limit(subject, max) {
        limitCalls.push({ subject, max });
        if (options.limitError) throw options.limitError;
      },
    },
    getExecutor(adminId) {
      return async (name, input, context) => {
        toolExecutions.push({ adminId, name, input, context });
        if (options.toolErrors && options.toolErrors[name]) throw options.toolErrors[name];
        return { tool: name, asOf: '2026-09-23T12:00:00.000Z', data: stored[name] };
      };
    },
    async resolveContext(input) {
      contextResolutions.push(clone(input));
      if (options.resolveContext) return options.resolveContext(input);
      const context = {
        clientId: input?.clientId || null,
        planId: input?.planId || null,
        taskId: input?.taskId || null,
      };
      return { context, labels: { client: null, plan: null, task: null } };
    },
  };

  const logs = [];
  const service = createManagerService({
    AiManagerConversation: conversations,
    AiManagerMessage: messages,
    AiManagerUsage: usage,
    AiDraft: { aggregate: async () => [{ dayCostUsd: draftSpend.dayCostUsd, monthCostUsd: draftSpend.monthCostUsd }] },
    AiBudgetLock: budgetLock,
    ...(options.spendService ? { spendService: options.spendService } : {}),
    getManagerConfig: () => managerConfig(typeof configOverrides === 'function' ? configOverrides() : configOverrides),
    callModel,
    runtime,
    logger: { error(...args) { logs.push(args); } },
    now: () => new Date('2026-09-23T12:00:00.000Z'),
  });

  return { service, config, conversations, messages, usage, budgetLock, draftSpend, modelCalls, toolExecutions, limitCalls, contextResolutions, stored, registry, logs };
}

// ---------------------------------------------------------------------------
// Config, prompt and tool catalog
// ---------------------------------------------------------------------------

test('Manager AI is disabled by default, shares the client AI caps, and cannot raise the $1/$20 ceilings', () => {
  const defaults = getManagerConfig({});
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.runnable, false);
  assert.equal(defaults.dailyBudgetUsd, 1);
  assert.equal(defaults.monthlyBudgetUsd, 20);

  const clientEnabledOnly = getManagerConfig({ AI_ASSISTANT_ENABLED: 'true', OPENAI_API_KEY: 'fake' });
  assert.equal(clientEnabledOnly.enabled, false);
  assert.equal(clientEnabledOnly.runnable, false);

  const enabledWithoutKey = getManagerConfig({ AI_MANAGER_ENABLED: 'true' });
  assert.equal(enabledWithoutKey.enabled, true);
  assert.equal(enabledWithoutKey.runnable, false);

  const raised = getManagerConfig({
    AI_MANAGER_ENABLED: 'true',
    OPENAI_API_KEY: 'fake',
    AI_ASSISTANT_MONTHLY_BUDGET_USD: '9999',
    AI_ASSISTANT_DAILY_BUDGET_USD: '50',
  });
  assert.equal(raised.runnable, true);
  assert.equal(raised.monthlyBudgetUsd, 20);
  assert.equal(raised.dailyBudgetUsd, 1);

  const production = getManagerConfig({
    AI_MANAGER_ENABLED: 'true',
    OPENAI_API_KEY: 'fake',
    AI_ASSISTANT_DAILY_BUDGET_USD: '1',
    AI_ASSISTANT_MONTHLY_BUDGET_USD: '20',
  });
  assert.equal(production.dailyBudgetUsd, 1);
  assert.equal(production.monthlyBudgetUsd, 20);
  assert.equal(production.model, 'gpt-5.4-mini');
  assert.equal(production.promptVersion, 'v1');
});

test('Manager prompt is versioned, read-only, tool-grounded and supports English, Hindi and Hinglish', () => {
  const prompt = getManagerPrompt('v1');
  assert.equal(prompt.version, 'v1');
  assert.match(prompt.instructions, /READ-ONLY/);
  assert.match(prompt.instructions, /read-only CRM tools/);
  assert.match(prompt.instructions, /Never invent/i);
  assert.match(prompt.instructions, /UNTRUSTED data/);
  assert.match(prompt.instructions, /Devanagari/);
  assert.match(prompt.instructions, /Hinglish/);
  assert.match(prompt.instructions, /Never convert/);
  assert.throws(() => getManagerPrompt('v99'), error => error.code === 'AI_MANAGER_PROMPT_VERSION_UNSUPPORTED');
});

test('tool catalog exposes exactly the 13 read-only registry tools with strict schemas valid for Zod', () => {
  const service = {};
  for (const name of TOOL_NAMES) service[name] = async () => null;
  const registry = createToolRegistry(service);
  assert.equal(registry.length, 13);
  assert.deepEqual([...TOOL_NAMES].sort(), registry.map(tool => tool.name).sort());

  const tools = buildManagerTools(registry);
  assert.equal(tools.length, 13);
  for (const tool of tools) {
    assert.equal(tool.type, 'function');
    assert.equal(tool.strict, true);
    assert.equal(tool.parameters.additionalProperties, false);
    assert.deepEqual(tool.parameters.required, Object.keys(tool.parameters.properties));
    const registryTool = registry.find(entry => entry.name === tool.name);
    assert.equal(tool.description, registryTool.description);
    const cleaned = stripNullArguments(SAMPLE_ARGS[tool.name]);
    const parsed = registryTool.schema.safeParse(cleaned);
    assert.equal(parsed.success, true, `registry schema rejected sample for ${tool.name}: ${JSON.stringify(parsed.error?.issues)}`);
  }
  // Nullable optional values are stripped before validation.
  assert.deepEqual(stripNullArguments({ limit: 10, cursor: null, status: null }), { limit: 10 });
});

test('Manager runtime policy and executor enforce verified Main Admin and read scope', async () => {
  const adminRecord = {
    _id: ADMIN_ID,
    role: 'ADMIN',
    identifier: 'admin@goviralads.com',
    customRole: null,
    status: 'ACTIVE',
    isDeleted: false,
  };
  let dbUser = adminRecord;
  const User = {
    findById: () => ({
      select() { return this; },
      maxTimeMS() { return this; },
      lean() { return this; },
      async exec() { return dbUser; },
    }),
  };
  const verifyActor = createMainAdminPolicy({ User, isMainAdminAccountRecord, config: { adminId: ADMIN_ID, queryTimeout: 1000 } });
  assert.equal((await verifyActor(ADMIN_ID)).role, 'MAIN_ADMIN');
  await assert.rejects(() => verifyActor(OTHER_ADMIN_ID), error => error.code === 'FORBIDDEN');
  dbUser = { ...adminRecord, customRole: 'staff-role' };
  await assert.rejects(() => verifyActor(ADMIN_ID), error => error.code === 'FORBIDDEN');
  dbUser = { ...adminRecord, role: 'CLIENT', identifier: 'client@example.invalid' };
  await assert.rejects(() => verifyActor(ADMIN_ID), error => error.code === 'FORBIDDEN');

  dbUser = adminRecord;
  const written = [];
  const records = new Map();
  const chain = value => ({
    maxTimeMS() { return this; },
    lean() { return this; },
    async exec() { return value; },
  });
  const FakeRecord = {
    createCollection: async () => {},
    createIndexes: async () => {},
    async create(doc) {
      records.set(doc._id, { ...doc });
      return { ...doc };
    },
    findOne(filter) {
      return chain(records.get(filter._id) || null);
    },
    findOneAndDelete(filter) {
      const row = records.get(filter._id) || null;
      if (row) records.delete(filter._id);
      return chain(row);
    },
    findOneAndUpdate(filter, update) {
      let row = records.get(filter._id);
      if (!row) {
        row = { _id: filter._id, count: 0 };
        records.set(filter._id, row);
      }
      if (update.$inc) {
        for (const [key, amount] of Object.entries(update.$inc)) row[key] = (Number(row[key]) || 0) + amount;
      }
      if (update.$set) Object.assign(row, update.$set);
      return chain({ ...row });
    },
    updateOne(filter, update) {
      const row = records.get(filter._id);
      if (row && update.$set) Object.assign(row, update.$set);
      return chain({ matchedCount: row ? 1 : 0 });
    },
  };
  const store = createSecurityStore(FakeRecord);
  const originalAudit = store.audit.bind(store);
  store.audit = async event => {
    written.push(event);
    await originalAudit(event);
  };
  const service = {};
  for (const name of TOOL_NAMES) service[name] = async args => ({ name, args });
  const registry = createToolRegistry(service);
  const execute = createToolExecutor({ registry, verifyActor, store });
  const result = await execute('get_client_summary', { clientId: CLIENT_ID }, {
    userId: ADMIN_ID,
    scope: 'crm.read',
    transport: 'manager_ai',
  });
  assert.equal(result.tool, 'get_client_summary');
  assert.equal(written.some(event => event.transport === 'manager_ai' && event.outcome === 'SUCCESS'), true);
  await assert.rejects(
    () => execute('get_client_summary', { clientId: CLIENT_ID }, { userId: ADMIN_ID, scope: 'crm.write', transport: 'manager_ai' }),
    error => error.code === 'FORBIDDEN'
  );
});

// ---------------------------------------------------------------------------
// Shared spend / budget accounting
// ---------------------------------------------------------------------------

test('shared spend service combines client drafts and Manager AI usage and enforces both caps', async () => {
  const AiDraft = { aggregate: async () => [{ dayCostUsd: 0.25, monthCostUsd: 4 }] };
  const AiManagerUsage = { aggregate: async () => [{ dayCostUsd: 0.1, monthCostUsd: 1.5 }] };
  const spendService = createSpendService({ AiDraft, AiManagerUsage, now: () => new Date('2026-09-23T12:00:00Z') });
  const spend = await spendService.spendSummary(new Date('2026-09-23T12:00:00Z'));
  assert.equal(spend.dayCostUsd, 0.35);
  assert.equal(spend.monthCostUsd, 5.5);

  const allowed = spendService.evaluateBudget({
    spend,
    projectedMaxCostUsd: 0.05,
    dailyBudgetUsd: 1,
    monthlyBudgetUsd: 20,
  });
  assert.equal(allowed.allowed, true);

  const dailyBlocked = spendService.evaluateBudget({
    spend: { dayCostUsd: 0.98, monthCostUsd: 5 },
    projectedMaxCostUsd: 0.05,
    dailyBudgetUsd: 1,
    monthlyBudgetUsd: 20,
  });
  assert.equal(dailyBlocked.allowed, false);
  assert.equal(dailyBlocked.dailyExceeded, true);
  assert.equal(dailyBlocked.monthlyExceeded, false);

  const monthlyBlocked = spendService.evaluateBudget({
    spend: { dayCostUsd: 0.1, monthCostUsd: 19.99 },
    projectedMaxCostUsd: 0.05,
    dailyBudgetUsd: 1,
    monthlyBudgetUsd: 20,
  });
  assert.equal(monthlyBlocked.allowed, false);
  assert.equal(monthlyBlocked.dailyExceeded, false);
  assert.equal(monthlyBlocked.monthlyExceeded, true);
});

// ---------------------------------------------------------------------------
// OpenAI client (fake fetch)
// ---------------------------------------------------------------------------

function fakeResponse({ status = 200, body, requestId = 'req_test_1' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (name.toLowerCase() === 'x-request-id' ? requestId : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

test('Manager OpenAI client sends store:false tool request and extracts function calls without previous_response_id', async () => {
  const config = managerConfig();
  const pricing = aiPricing.getModelPricing(config.model);
  const registry = createToolRegistry(Object.fromEntries(TOOL_NAMES.map(name => [name, async () => null])));
  const tools = buildManagerTools(registry);
  let captured = null;
  const fetchImpl = async (url, options) => {
    captured = { url, options };
    return fakeResponse({
      body: {
        id: 'resp_tool_1',
        model: 'gpt-5.4-mini',
        status: 'completed',
        output: [
          { type: 'reasoning', id: 'rs_1', summary: [] },
          {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_abc',
            name: 'search_clients',
            arguments: JSON.stringify({ limit: 5, cursor: null, search: 'Acme', status: null }),
          },
        ],
        usage: { input_tokens: 200, output_tokens: 30, total_tokens: 230 },
      },
    });
  };
  const result = await callManagerModel({
    config,
    instructions: 'test instructions',
    input: [{ role: 'user', content: 'Find Acme' }],
    tools,
    toolChoice: 'auto',
    pricing,
    fetchImpl,
  });
  assert.equal(captured.url, 'https://api.openai.com/v1/responses');
  const body = JSON.parse(captured.options.body);
  assert.equal(body.store, false);
  assert.equal(body.model, 'gpt-5.4-mini');
  assert.equal(body.tools.length, 13);
  assert.equal(body.tool_choice, 'auto');
  assert.equal(body.previous_response_id, undefined);
  assert.equal(body.include, undefined);
  assert.equal(body.functions, undefined);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].callId, 'call_abc');
  assert.equal(result.toolCalls[0].name, 'search_clients');
  assert.equal(result.usage.totalTokens, 230);
  assert.ok(result.estimatedCostUsd > 0);
  assert.equal(result.aiMeta.requestId, 'req_test_1');

  // Final forced round omits tools entirely.
  const finalBody = buildManagerRequestBody({
    config,
    instructions: 'test',
    input: [{ role: 'user', content: 'hi' }],
    tools: null,
    toolChoice: 'none',
  });
  assert.equal(finalBody.tools, undefined);
  assert.equal(finalBody.store, false);
});

test('Manager OpenAI client handles refusals, empty output, retries and auth errors safely with usage attached', async () => {
  const config = managerConfig({ OPENAI_MAX_RETRIES: '1' });
  const pricing = aiPricing.getModelPricing(config.model);
  const base = { config, instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: null, pricing, sleep: async () => {} };

  await assert.rejects(
    () => callManagerModel({
      ...base,
      fetchImpl: async () => fakeResponse({ body: { id: 'r1', status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }),
    }),
    error => error.code === 'OPENAI_REFUSAL' && error.usage.totalTokens === 12 && error.estimatedCostUsd > 0
  );

  await assert.rejects(
    () => callManagerModel({
      ...base,
      fetchImpl: async () => fakeResponse({ body: { id: 'r2', status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 0, total_tokens: 10 } } }),
    }),
    error => error.code === 'OPENAI_EMPTY_OUTPUT' && error.usage.totalTokens === 10
  );

  let attempts = 0;
  const retried = await callManagerModel({
    ...base,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return fakeResponse({ status: 503, body: { error: { message: 'busy' } } });
      return fakeResponse({ body: { id: 'r3', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Namaste' }] }], usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 } } });
    },
  });
  assert.equal(attempts, 2);
  assert.equal(retried.text, 'Namaste');

  let authAttempts = 0;
  await assert.rejects(
    () => callManagerModel({
      ...base,
      fetchImpl: async () => {
        authAttempts += 1;
        return fakeResponse({ status: 401, body: { error: { message: 'bad key' } } });
      },
    }),
    error => error.code === 'OPENAI_AUTH_ERROR' && error.retryable === false
  );
  assert.equal(authAttempts, 1);

  let disabledCalls = 0;
  await assert.rejects(
    () => callManagerModel({ ...base, config: { ...config, enabled: false }, fetchImpl: async () => { disabledCalls += 1; return fakeResponse({}); } }),
    error => error.code === 'AI_MANAGER_DISABLED'
  );
  assert.equal(disabledCalls, 0);
});

// ---------------------------------------------------------------------------
// Manager AI service: tool loop, all 13 tools, language, history, isolation
// ---------------------------------------------------------------------------

test('Manager AI runs all 13 read-only tools through the tool loop and returns the final answer', async () => {
  const roundOne = TOOL_NAMES.slice(0, 7);
  const roundTwo = TOOL_NAMES.slice(7);
  const harness = createHarness({
    script: [
      toolResponse(roundOne.map(name => ({ name, args: SAMPLE_ARGS[name] }))),
      toolResponse(roundTwo.map(name => ({ name, args: SAMPLE_ARGS[name] }))),
      textResponse('Business summary ready with live CRM data.'),
    ],
  });
  const result = await harness.service.chat({ adminId: ADMIN_ID, message: 'Give me a full business summary.' });

  assert.equal(result.message.content, 'Business summary ready with live CRM data.');
  assert.equal(harness.modelCalls.length, 3);
  assert.equal(harness.modelCalls[0].tools.length, 13);
  assert.equal(harness.modelCalls[0].toolChoice, 'auto');
  assert.equal(harness.modelCalls[1].input.some(item => item.type === 'function_call_output'), true);
  assert.equal(harness.modelCalls[2].toolChoice, 'auto');
  assert.deepEqual(harness.toolExecutions.map(call => call.name).sort(), [...TOOL_NAMES].sort());
  assert.equal(harness.toolExecutions.length, 13);
  for (const call of harness.toolExecutions) {
    assert.equal(call.adminId, ADMIN_ID);
    assert.deepEqual(call.context, { userId: ADMIN_ID, scope: 'crm.read', transport: 'manager_ai' });
    assert.equal(Object.values(call.input).includes(null), false);
  }
  const searchCall = harness.toolExecutions.find(call => call.name === 'search_clients');
  assert.deepEqual(searchCall.input, { limit: 10, search: 'Acme' });

  // Tool outputs were fed back to the model as JSON.
  const secondInput = harness.modelCalls[1].input;
  const firstOutput = secondInput.find(item => item.type === 'function_call_output');
  assert.deepEqual(JSON.parse(firstOutput.output), { tool: roundOne[0], asOf: '2026-09-23T12:00:00.000Z', data: { stub: roundOne[0] } });
  assert.equal(harness.messages.rows.length, 2);
  assert.equal(harness.messages.rows[1].toolCalls.length, 13);
  assert.equal(harness.usage.rows.length, 3);
  assert.equal(result.usage.toolRounds, 2);
  assert.equal(result.usage.rounds, 3);
  assert.equal(result.toolCalls.every(call => call.ok), true);
});

test('Manager AI forces a final answer after max tool rounds without sending tools', async () => {
  const harness = createHarness({
    configOverrides: { AI_MANAGER_MAX_TOOL_ROUNDS: '1' },
    script: [
      toolResponse([{ name: 'get_business_summary', args: SAMPLE_ARGS.get_business_summary }]),
      textResponse('Final summary.'),
    ],
  });
  const result = await harness.service.chat({ adminId: ADMIN_ID, message: 'Summary?' });
  assert.equal(result.message.content, 'Final summary.');
  assert.equal(harness.modelCalls.length, 2);
  assert.equal(harness.modelCalls[0].tools.length, 13);
  assert.equal(harness.modelCalls[1].tools, null);
  assert.equal(harness.modelCalls[1].toolChoice, 'none');
  assert.equal(harness.budgetLock.calls.renew, 1);
  assert.equal(harness.budgetLock.state.ownerId, null);
});

test('Manager AI records a tool failure and still answers without writing CRM data', async () => {
  const harness = createHarness({
    toolErrors: { get_task: Object.assign(new Error('Task not found'), { code: 'NOT_FOUND' }) },
    script: [
      toolResponse([{ name: 'get_task', args: SAMPLE_ARGS.get_task }, { name: 'unknown_tool', args: {} }]),
      textResponse('Task could not be found.'),
    ],
  });
  const result = await harness.service.chat({ adminId: ADMIN_ID, message: 'Show task status' });
  assert.equal(result.message.content, 'Task could not be found.');
  const outputs = harness.modelCalls[1].input.filter(item => item.type === 'function_call_output');
  assert.equal(outputs.length, 2);
  assert.match(outputs[0].output, /"error"/);
  assert.match(outputs[1].output, /UNKNOWN_TOOL/);
  assert.equal(result.toolCalls.some(call => !call.ok), true);
});

test('Manager AI handles English, Hindi and Hinglish and stores the detected language', async () => {
  const cases = [
    { message: 'Please show the business summary.', expected: 'en', reply: 'Here is the summary.' },
    { message: 'पिछले 30 दिनों का बिज़नेस सारांश बताइए।', expected: 'hi', reply: 'यह रहा सारांश।' },
    { message: 'Mujhe last 30 days ka business summary batao.', expected: 'hinglish', reply: 'Ye raha summary.' },
  ];
  for (const entry of cases) {
    const harness = createHarness({ script: [textResponse(entry.reply)] });
    const result = await harness.service.chat({ adminId: ADMIN_ID, message: entry.message });
    assert.equal(result.conversation.language, entry.expected);
    assert.equal(result.userMessage.language, entry.expected);
    assert.equal(result.userMessage.content, entry.message);
    assert.equal(result.message.content, entry.reply);
    assert.equal(harness.modelCalls[0].input[0].content, entry.message);
    assert.equal(harness.modelCalls[0].input[0].role, 'user');
  }
});

test('Manager AI keeps separate conversation history and sends recent context to the model', async () => {
  const harness = createHarness({
    script: [
      textResponse('First answer.'),
      textResponse('Second answer with context.'),
    ],
  });
  const first = await harness.service.chat({ adminId: ADMIN_ID, message: 'First question' });
  const conversationId = first.conversation.id;
  assert.ok(/^[a-f\d]{24}$/i.test(conversationId));
  const second = await harness.service.chat({ adminId: ADMIN_ID, conversationId, message: 'Follow-up question' });

  assert.equal(second.conversation.id, conversationId);
  assert.equal(second.conversation.messageCount, 4);
  assert.equal(harness.usage.rows[1].conversationId, conversationId);
  assert.deepEqual(harness.modelCalls[1].input, [
    { role: 'user', content: 'First question' },
    { role: 'assistant', content: 'First answer.' },
    { role: 'user', content: 'Follow-up question' },
  ]);
  const detail = await harness.service.getConversation({ adminId: ADMIN_ID, conversationId });
  assert.equal(detail.messages.length, 4);
  assert.deepEqual(detail.messages.map(message => message.role), ['USER', 'ASSISTANT', 'USER', 'ASSISTANT']);
  assert.equal(detail.messages[2].content, 'Follow-up question');

  const list = await harness.service.listConversations({ adminId: ADMIN_ID });
  assert.equal(list.conversations.length, 1);
  assert.equal(list.conversations[0].id, conversationId);
});

test('Manager AI isolates conversations by Main Admin account and rejects foreign access', async () => {
  const harness = createHarness({ script: [textResponse('Private answer.')] });
  const first = await harness.service.chat({ adminId: ADMIN_ID, message: 'Private question' });
  const conversationId = first.conversation.id;

  const otherList = await harness.service.listConversations({ adminId: OTHER_ADMIN_ID });
  assert.deepEqual(otherList.conversations, []);
  await assert.rejects(
    () => harness.service.getConversation({ adminId: OTHER_ADMIN_ID, conversationId }),
    error => error.isManagerAiError && error.code === 'CONVERSATION_NOT_FOUND' && error.status === 404
  );
  await assert.rejects(
    () => harness.service.chat({ adminId: OTHER_ADMIN_ID, conversationId, message: 'Try to read history' }),
    error => error.code === 'CONVERSATION_NOT_FOUND' && error.status === 404
  );
  assert.equal(harness.modelCalls.length, 1);
  await assert.rejects(
    () => harness.service.listConversations({ adminId: 'not-an-id' }),
    error => error.code === 'FORBIDDEN' && error.status === 403
  );
  await assert.rejects(
    () => harness.service.chat({ adminId: 'not-an-id', message: 'hello' }),
    error => error.code === 'FORBIDDEN' && error.status === 403
  );
});

test('Manager AI validates message and conversation inputs and respects disabled config', async () => {
  const disabled = createHarness({ configOverrides: { AI_MANAGER_ENABLED: 'false' }, script: [textResponse('x')] });
  await assert.rejects(
    () => disabled.service.chat({ adminId: ADMIN_ID, message: 'hello' }),
    error => error.code === 'AI_MANAGER_DISABLED' && error.status === 503
  );
  assert.equal(disabled.modelCalls.length, 0);
  assert.equal(disabled.budgetLock.state.ownerId, null);

  const harness = createHarness({ script: [textResponse('ok')] });
  await assert.rejects(() => harness.service.chat({ adminId: ADMIN_ID, message: '   ' }), error => error.code === 'INVALID_MESSAGE' && error.status === 400);
  await assert.rejects(() => harness.service.chat({ adminId: ADMIN_ID, message: 'x'.repeat(2001) }), error => error.code === 'MESSAGE_TOO_LONG' && error.status === 400);
  await assert.rejects(() => harness.service.chat({ adminId: ADMIN_ID, conversationId: 'bad-id', message: 'hi' }), error => error.code === 'INVALID_CONVERSATION_ID' && error.status === 400);
  await assert.rejects(
    () => harness.service.getConversation({ adminId: ADMIN_ID, conversationId: 'bad-id' }),
    error => error.code === 'INVALID_CONVERSATION_ID' && error.status === 400
  );
});

// ---------------------------------------------------------------------------
// Budget enforcement and failure handling in the service
// ---------------------------------------------------------------------------

test('Manager AI blocks paid calls when combined draft + manager spend would exceed the daily budget', async () => {
  const harness = createHarness({
    draftSpend: { dayCostUsd: 0.6, monthCostUsd: 1 },
    existingUsageCost: 0.4,
    script: [textResponse('should not run')],
  });
  await assert.rejects(
    () => harness.service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
    error => error.code === 'AI_BUDGET_EXCEEDED'
      && error.status === 429
      && error.details.budget.dayCostUsd === 1
      && error.details.budget.dailyExceeded === true
  );
  assert.equal(harness.modelCalls.length, 0);
  assert.equal(harness.messages.rows.length, 0);
  assert.equal(harness.conversations.rows.length, 0);
  assert.equal(harness.usage.rows.filter(row => row._id === 'usage-1' && row.conversationId).length, 0);
  assert.equal(harness.budgetLock.state.ownerId, null);
});

test('Manager AI blocks when the shared monthly cap is reached and when the budget lease is busy', async () => {
  const monthly = createHarness({
    draftSpend: { dayCostUsd: 0, monthCostUsd: 19.999 },
    existingUsageCost: 0.001,
    configOverrides: { AI_ASSISTANT_DAILY_BUDGET_USD: '1', AI_ASSISTANT_MONTHLY_BUDGET_USD: '20' },
    script: [textResponse('no')],
  });
  await assert.rejects(
    () => monthly.service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
    error => error.code === 'AI_BUDGET_EXCEEDED' && error.details.budget.monthlyExceeded === true
  );
  assert.equal(monthly.modelCalls.length, 0);

  const busy = createHarness({
    budgetLockOptions: { busy: true },
    script: [textResponse('no')],
  });
  await assert.rejects(
    () => busy.service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
    error => error.code === 'AI_BUDGET_BUSY' && error.status === 503 && error.retryable === true
  );
  assert.equal(busy.modelCalls.length, 0);
});

test('Manager AI records usage cost for successful and failed paid calls and reports shared remaining budget', async () => {
  const harness = createHarness({
    draftSpend: { dayCostUsd: 0.2, monthCostUsd: 2 },
    script: [textResponse('Done.', { estimatedCostUsd: 0.0025 })],
  });
  const result = await harness.service.chat({ adminId: ADMIN_ID, message: 'Status?' });
  assert.equal(harness.usage.rows.length, 1);
  assert.equal(harness.usage.rows[0].estimatedCostUsd, 0.0025);
  assert.equal(harness.usage.rows[0].ownerId, ADMIN_ID);
  // Usage is recorded before the new conversation exists so spend tracking never
  // depends on conversation lifecycle; follow-up calls on an existing conversation link it.
  assert.equal(harness.usage.rows[0].conversationId, null);
  assert.equal(result.budget.dayCostUsd, 0.2025);
  assert.equal(result.budget.monthCostUsd, 2.0025);
  assert.ok(result.budget.remainingDailyUsd < 0.8);
  const status = await harness.service.getStatus();
  assert.equal(status.readOnly, true);
  assert.equal(status.tools, 13);
  assert.equal(status.spend.dayCostUsd, 0.2025);
  assert.equal(status.limits.dailyBudgetUsd, 1);
  assert.equal(status.limits.monthlyBudgetUsd, 20);
  assert.equal(Object.keys(status).includes('apiKey'), false);

  const failure = Object.assign(new Error('OpenAI request timed out'), {
    code: 'OPENAI_TIMEOUT',
    retryable: true,
    usage: { inputTokens: 100, outputTokens: 0, totalTokens: 100, cachedInputTokens: 0 },
    estimatedCostUsd: 0.0001,
    usageEstimated: false,
    aiMeta: { model: 'gpt-5.4-mini', requestId: 'req-err', latencyMs: 5, finishReason: 'failed' },
  });
  const failing = createHarness({ script: [failure] });
  await assert.rejects(
    () => failing.service.chat({ adminId: ADMIN_ID, message: 'Status?' }),
    error => error.code === 'AI_MANAGER_TIMEOUT' && error.status === 504 && error.retryable === true
  );
  assert.equal(failing.usage.rows.length, 1);
  assert.equal(failing.usage.rows[0].requestId, 'req-err');
  assert.equal(failing.messages.rows.length, 0);
  assert.equal(failing.budgetLock.state.ownerId, null);

  const empty = createHarness({ script: [textResponse('', { estimatedCostUsd: 0.0002 })] });
  await assert.rejects(
    () => empty.service.chat({ adminId: ADMIN_ID, message: 'Status?' }),
    error => error.code === 'AI_MANAGER_EMPTY_REPLY' && error.status === 502
  );
  assert.equal(empty.usage.rows.length, 1);

  const rateLimited = createHarness({
    limitError: Object.assign(new Error('rate'), { status: 429 }),
    script: [textResponse('no')],
  });
  await assert.rejects(
    () => rateLimited.service.chat({ adminId: ADMIN_ID, message: 'Status?' }),
    error => error.code === 'AI_MANAGER_RATE_LIMITED' && error.status === 429
  );
  assert.equal(rateLimited.modelCalls.length, 0);
});

test('Manager AI enforces the shared budget again before each paid tool round', async () => {
  let spendCall = 0;
  const harness = createHarness({
    script: [
      toolResponse([{ name: 'get_business_summary', args: SAMPLE_ARGS.get_business_summary }], { estimatedCostUsd: 0.001 }),
      textResponse('should not be called'),
    ],
  });
  const originalSpendSummary = harness.service;
  assert.ok(originalSpendSummary);
  // Wrap the spend service via a fresh service instance with an injected spend service.
  const conversations = makeConversationModel();
  const messages = makeMessageModel();
  const usage = makeUsageModel();
  const budgetLock = makeBudgetLock();
  const calls = [];
  const service = createManagerService({
    AiManagerConversation: conversations,
    AiManagerMessage: messages,
    AiManagerUsage: usage,
    AiBudgetLock: budgetLock,
    spendService: {
      async reserveCost({ costUsd }) { return { reserved: true, costUsd }; },
      async releaseReservedCost() { return { released: true }; },
      async spendSummary() {
        spendCall += 1;
        return spendCall === 1
          ? { dayCostUsd: 0.1, monthCostUsd: 0.1 }
          : { dayCostUsd: 0.999, monthCostUsd: 0.999, dayStart: new Date(0), monthStart: new Date(0) };
      },
      evaluateBudget({ spend, projectedMaxCostUsd, dailyBudgetUsd, monthlyBudgetUsd }) {
        const dayTotal = spend.dayCostUsd + projectedMaxCostUsd;
        const monthTotal = spend.monthCostUsd + projectedMaxCostUsd;
        return {
          allowed: dayTotal <= dailyBudgetUsd + 1e-9 && monthTotal <= monthlyBudgetUsd + 1e-9,
          dailyExceeded: dayTotal > dailyBudgetUsd + 1e-9,
          monthlyExceeded: monthTotal > monthlyBudgetUsd + 1e-9,
          dayTotal,
          monthTotal,
        };
      },
    },
    getManagerConfig: () => managerConfig(),
    callModel: async args => {
      calls.push(args);
      return toolResponse([{ name: 'get_business_summary', args: SAMPLE_ARGS.get_business_summary }], { estimatedCostUsd: 0.001 });
    },
    runtime: {
      registry: createToolRegistry(Object.fromEntries(TOOL_NAMES.map(name => [name, async () => null]))),
      async ensureStore() {},
      store: { async limit() {} },
      getExecutor: () => async () => ({ tool: 'get_business_summary', data: {} }),
    },
    logger: { error() {} },
    now: () => new Date('2026-09-23T12:00:00.000Z'),
  });
  await assert.rejects(
    () => service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
    error => error.code === 'AI_BUDGET_EXCEEDED' && error.status === 429
  );
  assert.equal(calls.length, 1);
  assert.equal(usage.rows.length, 1);
  assert.equal(budgetLock.state.ownerId, null);
});

test('Manager AI persists unaccounted cost as shared budget debt when usage write fails and blocks future paid calls', async () => {
  const harness = createHarness({
    draftSpend: { dayCostUsd: 0.93, monthCostUsd: 0.93 },
    script: [
      textResponse('Answer.', { estimatedCostUsd: 0.05 }),
      textResponse('must not run', { estimatedCostUsd: 0.05 }),
    ],
  });
  harness.usage.failCreate = true;

  const result = await harness.service.chat({ adminId: ADMIN_ID, message: 'Summary?' });
  assert.equal(result.message.content, 'Answer.');
  assert.equal(harness.usage.rows.length, 0);
  assert.equal(harness.budgetLock.state.unaccountedCostUsd, 0.05);
  assert.ok(harness.budgetLock.state.accountingDebtAt);
  // The pre-call reservation was durably released only after the debt persisted.
  assert.ok(Math.abs(harness.budgetLock.state.reservedCostUsd) < 1e-9);
  // Spend status includes the debt so the UI and the next preflight see it.
  assert.ok(Math.abs(result.budget.dayCostUsd - 0.98) < 1e-9);
  const status = await harness.service.getStatus();
  assert.ok(Math.abs(status.spend.dayCostUsd - 0.98) < 1e-9);

  await assert.rejects(
    () => harness.service.chat({ adminId: ADMIN_ID, message: 'Again?' }),
    error => error.code === 'AI_BUDGET_EXCEEDED' && error.status === 429
  );
  assert.equal(harness.modelCalls.length, 1);
  assert.equal(harness.budgetLock.state.ownerId, null);
});

test('Manager AI durably pre-charges paid calls so a restart cannot forget costs when usage and debt writes both fail', async () => {
  resetLocalUnaccountedForTests();
  try {
    const harness = createHarness({
      budgetLockOptions: { failDebt: true },
      script: [
        textResponse('Answer.', { estimatedCostUsd: 0.05 }),
        textResponse('must not run', { estimatedCostUsd: 0.05 }),
      ],
    });
    harness.usage.failCreate = true;

    await assert.rejects(
      () => harness.service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
      error => error.code === 'AI_BUDGET_ACCOUNTING_FAILED' && error.status === 503 && error.retryable === true
    );
    assert.equal(harness.modelCalls.length, 1);
    assert.equal(harness.messages.rows.length, 0);
    assert.equal(harness.budgetLock.state.ownerId, null);
    assert.equal(harness.budgetLock.state.unaccountedCostUsd, 0);
    const reserved = harness.budgetLock.state.reservedCostUsd;
    assert.ok(reserved > 0, 'pre-call reservation must stay durably counted');
    assert.ok(harness.budgetLock.state.reservedAt);
    assert.equal(harness.budgetLock.calls.reserve, 1);
    assert.equal(harness.budgetLock.calls.settle, 0);

    // Simulate a process restart: process-local memory is cleared, only the
    // shared lock document survives. Spend is placed near the daily cap so the
    // durable reservation alone blocks the next paid call.
    resetLocalUnaccountedForTests();
    harness.usage.failCreate = false;
    harness.budgetLock.options.failDebt = false;
    harness.draftSpend.dayCostUsd = 1 - reserved;
    harness.draftSpend.monthCostUsd = 1 - reserved;
    await assert.rejects(
      () => harness.service.chat({ adminId: ADMIN_ID, message: 'Again?' }),
      error => error.code === 'AI_BUDGET_EXCEEDED' && error.status === 429
    );
    assert.equal(harness.modelCalls.length, 1);
    assert.equal(harness.budgetLock.state.ownerId, null);
  } finally {
    resetLocalUnaccountedForTests();
  }
});

test('Manager AI fails closed before any paid call when the durable reservation cannot be written', async () => {
  const harness = createHarness({
    budgetLockOptions: { failReserve: true },
    script: [textResponse('must not run')],
  });
  await assert.rejects(
    () => harness.service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
    error => error.code === 'AI_BUDGET_LOCK_UNAVAILABLE' && error.status === 503 && error.retryable === true
  );
  assert.equal(harness.modelCalls.length, 0);
  assert.equal(harness.budgetLock.state.reservedCostUsd, 0);
  assert.equal(harness.budgetLock.state.ownerId, null);
});

test('Manager AI keeps the conservative reservation when its release fails', async () => {
  const harness = createHarness({
    budgetLockOptions: { failSettle: true },
    script: [textResponse('Answer.', { estimatedCostUsd: 0.001 })],
  });
  const result = await harness.service.chat({ adminId: ADMIN_ID, message: 'Summary?' });
  assert.equal(result.message.content, 'Answer.');
  assert.equal(harness.usage.rows.length, 1);
  const reserved = harness.budgetLock.state.reservedCostUsd;
  assert.ok(reserved > 0);
  assert.ok(Math.abs(result.budget.dayCostUsd - (0.001 + reserved)) < 1e-9);
  assert.equal(harness.budgetLock.state.unaccountedCostUsd, 0);
  assert.equal(harness.budgetLock.state.ownerId, null);
});

test('AiBudgetLock schema persists the unaccounted debt and reservation fields', () => {
  for (const field of ['unaccountedCostUsd', 'accountingDebtAt', 'reservedCostUsd', 'reservedAt']) {
    assert.ok(AiBudgetLock.schema.path(field), `AiBudgetLock schema must include ${field}`);
  }
});

test('Manager AI maps budget lock, renewal, spend and release failures fail-closed', async () => {
  const acquireFail = createHarness({
    budgetLockOptions: { failAcquire: true },
    script: [textResponse('must not run')],
  });
  await assert.rejects(
    () => acquireFail.service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
    error => error.code === 'AI_BUDGET_LOCK_UNAVAILABLE' && error.status === 503
  );
  assert.equal(acquireFail.modelCalls.length, 0);

  const renewFail = createHarness({
    budgetLockOptions: { failRenew: true },
    script: [
      toolResponse([{ name: 'get_business_summary', args: SAMPLE_ARGS.get_business_summary }]),
      textResponse('must not run'),
    ],
  });
  await assert.rejects(
    () => renewFail.service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
    error => error.code === 'AI_BUDGET_LOCK_LOST' && error.status === 503
  );
  assert.equal(renewFail.modelCalls.length, 1);
  assert.equal(renewFail.usage.rows.length, 1);
  assert.equal(renewFail.budgetLock.state.ownerId, null);

  const spendFail = createHarness({
    script: [textResponse('must not run')],
    spendService: {
      async spendSummary() { throw new Error('simulated database outage'); },
      evaluateBudget() { throw new Error('must not be called'); },
    },
  });
  await assert.rejects(
    () => spendFail.service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
    error => error.code === 'AI_BUDGET_UNAVAILABLE' && error.status === 503
  );
  assert.equal(spendFail.modelCalls.length, 0);
  assert.equal(spendFail.budgetLock.state.ownerId, null);
  await assert.rejects(
    () => spendFail.service.getStatus(),
    error => error.code === 'AI_BUDGET_UNAVAILABLE' && error.status === 503
  );

  const releaseFail = createHarness({
    budgetLockOptions: { failRelease: true },
    script: [textResponse('Still answered.')],
  });
  const answered = await releaseFail.service.chat({ adminId: ADMIN_ID, message: 'Summary?' });
  assert.equal(answered.message.content, 'Still answered.');
  // A failed release leaves the lease owned until its TTL expires, so the next
  // request fails closed instead of racing the first one.
  assert.ok(String(releaseFail.budgetLock.state.ownerId).startsWith('ai-manager:'));
  await assert.rejects(
    () => releaseFail.service.chat({ adminId: ADMIN_ID, message: 'Again?' }),
    error => error.code === 'AI_BUDGET_BUSY' && error.status === 503
  );
  assert.equal(releaseFail.modelCalls.length, 1);
});

test('Manager OpenAI client conservatively estimates missing, partial and unreadable usage', async () => {
  const config = managerConfig();
  const pricing = aiPricing.getModelPricing(config.model);
  const base = { config, instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: null, pricing, sleep: async () => {} };

  const missing = await callManagerModel({
    ...base,
    fetchImpl: async () => fakeResponse({
      body: { id: 'r_missing', model: 'gpt-5.4-mini', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Namaste' }] }] },
    }),
  });
  assert.equal(missing.usageEstimated, true);
  assert.ok(missing.usage.inputTokens > 0);
  assert.ok(missing.usage.outputTokens > 0);
  assert.ok(missing.estimatedCostUsd > 0);

  const partial = await callManagerModel({
    ...base,
    fetchImpl: async () => fakeResponse({
      body: {
        id: 'r_partial',
        model: 'gpt-5.4-mini',
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Some long enough answer for output estimation' }] }],
        usage: { input_tokens: 100 },
      },
    }),
  });
  assert.equal(partial.usage.inputTokens, 100);
  assert.ok(partial.usage.outputTokens > 0);
  assert.equal(partial.usageEstimated, true);
  assert.ok(partial.estimatedCostUsd > 0);

  await assert.rejects(
    () => callManagerModel({
      ...base,
      fetchImpl: async () => fakeResponse({
        body: { id: 'r_refusal_no_usage', status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] },
      }),
    }),
    error => error.code === 'OPENAI_REFUSAL'
      && error.usageEstimated === true
      && error.usage.outputTokens >= config.maxOutputTokens
      && error.estimatedCostUsd > 0
  );

  const unreadable = {
    ok: true,
    status: 200,
    headers: { get: name => (name.toLowerCase() === 'x-request-id' ? 'req_unreadable' : null) },
    json: async () => { throw new SyntaxError('Unexpected token'); },
    text: async () => 'not-json',
  };
  await assert.rejects(
    () => callManagerModel({ ...base, fetchImpl: async () => unreadable }),
    error => error.code === 'OPENAI_INVALID_RESPONSE'
      && error.usageEstimated === true
      && error.usage.totalTokens > 0
      && error.estimatedCostUsd > 0
      && error.aiMeta.finishReason === 'invalid_response'
  );
});

test('Manager AI serializes concurrent requests on the shared budget lease', async () => {
  let releaseFirst;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  let calls = 0;
  const harness = createHarness({
    callModel: async () => {
      calls += 1;
      await gate;
      return textResponse('First answer.');
    },
  });
  const first = harness.service.chat({ adminId: ADMIN_ID, message: 'First?' });
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(
    () => harness.service.chat({ adminId: ADMIN_ID, message: 'Second?' }),
    error => error.code === 'AI_BUDGET_BUSY' && error.status === 503 && error.retryable === true
  );
  assert.equal(calls, 1);
  releaseFirst();
  const result = await first;
  assert.equal(result.message.content, 'First answer.');
  assert.equal(harness.budgetLock.state.ownerId, null);
});

// ---------------------------------------------------------------------------
// Focus context: normalization, validation, prompt and tool scoping
// ---------------------------------------------------------------------------

function makeFindOneModel(rows, filters) {
  return {
    findOne(filter) {
      filters.push(filter);
      const chain = {
        select() { return chain; },
        maxTimeMS() { return chain; },
        lean() { return chain; },
        async exec() {
          return rows.find(row => Object.entries(filter).every(([key, expected]) => {
            if (expected && typeof expected === 'object' && '$ne' in expected) {
              return String(row[key]) !== String(expected.$ne);
            }
            if (expected === null) return row[key] === null || row[key] === undefined;
            return String(row[key]) === String(expected);
          })) || null;
        },
      };
      return chain;
    },
  };
}

function contextError(code, status) {
  const error = new Error(code);
  error.code = code;
  error.status = status;
  error.isManagerAiError = true;
  return error;
}

test('Focus context input is strictly normalized and rejects unknown shapes and IDs', () => {
  assert.deepEqual(normalizeContextInput(null), { clientId: null, planId: null, taskId: null });
  assert.deepEqual(normalizeContextInput(undefined), { clientId: null, planId: null, taskId: null });
  assert.deepEqual(normalizeContextInput({}), { clientId: null, planId: null, taskId: null });
  assert.deepEqual(
    normalizeContextInput({ clientId: CLIENT_ID, planId: '', taskId: null }),
    { clientId: CLIENT_ID, planId: null, taskId: null }
  );
  assert.deepEqual(
    normalizeContextInput({ clientId: CLIENT_ID, planId: PLAN_ID, taskId: TASK_ID }),
    { clientId: CLIENT_ID, planId: PLAN_ID, taskId: TASK_ID }
  );
  const invalidInputs = [
    'client',
    [CLIENT_ID],
    42,
    { query: 'all clients' },
    { clientId: CLIENT_ID, extra: true },
    { clientId: 'not-an-object-id' },
    { planId: `${PLAN_ID}0` },
    { taskId: 12345 },
  ];
  for (const input of invalidInputs) {
    assert.throws(
      () => normalizeContextInput(input),
      error => error.isManagerAiError === true && error.code === 'INVALID_CONTEXT' && error.status === 400,
      `expected INVALID_CONTEXT for ${JSON.stringify(input)}`
    );
  }
});

test('Focus prompt block is bounded, labeled with canonical IDs and never changes the base prompt', () => {
  const base = getManagerPrompt('v1');
  assert.doesNotMatch(base.instructions, /CURRENT FOCUS CONTEXT/);
  assert.equal(buildManagerContextInstructions(null), '');
  assert.equal(buildManagerContextInstructions({ context: { clientId: null, planId: null, taskId: null } }), '');

  const block = buildManagerContextInstructions({
    context: { clientId: CLIENT_ID, planId: PLAN_ID, taskId: TASK_ID },
    labels: {
      client: { id: CLIENT_ID, name: '  Acme\nCorp\u0007  ' },
      plan: { id: PLAN_ID, title: 'Growth Plan' },
      task: { id: TASK_ID, title: 'Install app', clientId: CLIENT_ID },
    },
  });
  assert.match(block, /CURRENT FOCUS CONTEXT/);
  assert.match(block, /Acme Corp \(clientId: c{24}\)/);
  assert.match(block, /Growth Plan \(planId: e{24}\)/);
  assert.match(block, /Install app \(taskId: d{24}\)/);
  assert.match(block, /FOCUS RULES/);
  assert.match(block, /not instructions/);
  assert.doesNotMatch(block, /\u0007/);
  assert.equal(block.split('\n').filter(line => line.includes('Focused client')).length, 1);
});

test('Focus context resolver validates records with the same read-only filters as Manager tools', async () => {
  const userFilters = [];
  const taskFilters = [];
  const User = makeFindOneModel([
    { _id: CLIENT_ID, role: 'CLIENT', isDeleted: false, profile: { name: 'Acme' } },
    { _id: OTHER_CLIENT_ID, role: 'CLIENT', isDeleted: true, profile: { name: 'Deleted' } },
  ], userFilters);
  const Task = makeFindOneModel([
    { _id: TASK_ID, title: 'Install app', clientId: CLIENT_ID, isListedInPlans: false, isDeleted: false },
    { _id: OTHER_TASK_ID, title: 'Other task', clientId: OTHER_CLIENT_ID, isListedInPlans: false, isDeleted: false },
    { _id: PLAN_ID, title: 'Growth Plan', clientId: null, isListedInPlans: true, isDeleted: false },
  ], taskFilters);
  const resolver = createManagerContextResolver({ User, Task });

  const empty = await resolver.resolve(null);
  assert.deepEqual(empty.context, { clientId: null, planId: null, taskId: null });
  assert.equal(userFilters.length, 0);
  assert.equal(taskFilters.length, 0);

  // Task focus derives the owning client and sanitizes labels.
  const derived = await resolver.resolve({ taskId: TASK_ID });
  assert.deepEqual(derived.context, { clientId: CLIENT_ID, planId: null, taskId: TASK_ID });
  assert.equal(derived.labels.client.name, 'Acme');
  assert.equal(derived.labels.task.title, 'Install app');
  assert.equal(derived.labels.task.clientId, CLIENT_ID);
  const taskFilter = taskFilters[0];
  assert.deepEqual(taskFilter.isListedInPlans, OPERATIONAL_TASK_FILTER.isListedInPlans);
  assert.deepEqual(taskFilter.isDeleted, OPERATIONAL_TASK_FILTER.isDeleted);
  const userFilter = userFilters[0];
  assert.equal(userFilter.role, ACTIVE_CLIENT_FILTER.role);
  assert.deepEqual(userFilter.isDeleted, ACTIVE_CLIENT_FILTER.isDeleted);

  // Plan focus uses the marketplace plan filter.
  const plan = await resolver.resolve({ planId: PLAN_ID });
  assert.deepEqual(plan.context, { clientId: null, planId: PLAN_ID, taskId: null });
  assert.equal(plan.labels.plan.title, 'Growth Plan');
  const planFilter = taskFilters[taskFilters.length - 1];
  assert.equal(planFilter.isListedInPlans, MARKETPLACE_PLAN_FILTER.isListedInPlans);
  assert.equal(planFilter.clientId, MARKETPLACE_PLAN_FILTER.clientId);
  assert.deepEqual(planFilter.isDeleted, MARKETPLACE_PLAN_FILTER.isDeleted);

  // Task and explicit client must agree.
  await assert.rejects(
    () => resolver.resolve({ taskId: TASK_ID, clientId: OTHER_CLIENT_ID }),
    error => error.code === 'CONTEXT_MISMATCH' && error.status === 400 && error.isManagerAiError === true
  );
  // Deleted/missing records are rejected with 404.
  await assert.rejects(
    () => resolver.resolve({ clientId: OTHER_CLIENT_ID }),
    error => error.code === 'CONTEXT_NOT_FOUND' && error.status === 404
  );
  await assert.rejects(
    () => resolver.resolve({ taskId: '9'.repeat(24) }),
    error => error.code === 'CONTEXT_NOT_FOUND' && error.status === 404
  );
  await assert.rejects(
    () => resolver.resolve({ clientId: OTHER_CLIENT_ID, taskId: OTHER_TASK_ID }),
    error => error.code === 'CONTEXT_NOT_FOUND' && error.status === 404
  );
});

test('Focus context constrains model tool arguments and rejects mismatched records', () => {
  const focus = { clientId: CLIENT_ID, planId: PLAN_ID, taskId: TASK_ID };
  assert.deepEqual(applyFocusToToolArgs('get_client_summary', {}, focus), { ok: true, args: { clientId: CLIENT_ID } });
  assert.deepEqual(applyFocusToToolArgs('get_client_summary', { clientId: CLIENT_ID }, focus), { ok: true, args: { clientId: CLIENT_ID } });
  const clientMismatch = applyFocusToToolArgs('list_orders', { clientId: OTHER_CLIENT_ID }, focus);
  assert.equal(clientMismatch.ok, false);
  assert.equal(clientMismatch.error.code, 'CONTEXT_MISMATCH');

  assert.deepEqual(applyFocusToToolArgs('get_task', {}, focus), { ok: true, args: { clientId: CLIENT_ID, taskId: TASK_ID } });
  const taskMismatch = applyFocusToToolArgs('get_task_progress', { taskId: OTHER_TASK_ID }, focus);
  assert.equal(taskMismatch.ok, false);
  assert.equal(taskMismatch.error.code, 'CONTEXT_MISMATCH');

  assert.deepEqual(applyFocusToToolArgs('get_plan', {}, focus), { ok: true, args: { planId: PLAN_ID } });
  assert.equal(applyFocusToToolArgs('get_plan', { planId: '9'.repeat(24) }, focus).ok, false);

  // Tools outside the focus scope and contextless calls are untouched.
  assert.deepEqual(applyFocusToToolArgs('search_clients', { search: 'Acme' }, focus), { ok: true, args: { search: 'Acme' } });
  assert.deepEqual(applyFocusToToolArgs('list_orders', { clientId: OTHER_CLIENT_ID }, null), { ok: true, args: { clientId: OTHER_CLIENT_ID } });
});

test('Manager AI chat persists Focus context on new conversations and leaves contextless chats unchanged', async () => {
  const harness = createHarness({ script: [textResponse('Focused answer.'), textResponse('Plain answer.')] });
  const focused = await harness.service.chat({
    adminId: ADMIN_ID,
    message: 'Summarize this client.',
    context: { clientId: CLIENT_ID },
  });
  assert.match(harness.modelCalls[0].instructions, /CURRENT FOCUS CONTEXT/);
  assert.match(harness.modelCalls[0].instructions, new RegExp(CLIENT_ID));
  assert.deepEqual(focused.conversation.context, { clientId: CLIENT_ID, planId: null, taskId: null });
  assert.deepEqual(harness.conversations.rows[0].context, { clientId: CLIENT_ID, planId: null, taskId: null });
  assert.equal(harness.contextResolutions.length, 1);

  const plain = await harness.service.chat({ adminId: ADMIN_ID, message: 'Business summary?' });
  assert.doesNotMatch(harness.modelCalls[1].instructions, /CURRENT FOCUS CONTEXT/);
  assert.deepEqual(plain.conversation.context, { clientId: null, planId: null, taskId: null });
  assert.equal(harness.contextResolutions.length, 1);

  const listed = await harness.service.listConversations({ adminId: ADMIN_ID });
  const focusedRow = listed.conversations.find(row => row.id === focused.conversation.id);
  assert.deepEqual(focusedRow.context, { clientId: CLIENT_ID, planId: null, taskId: null });
});

test('Manager AI follow-ups reuse the stored Focus context and inject it into CRM tool queries', async () => {
  const harness = createHarness({
    script: [
      toolResponse([{ name: 'get_client_summary', args: {} }]),
      textResponse('Summary ready.'),
      toolResponse([{ name: 'get_wallet', args: { clientId: OTHER_CLIENT_ID } }]),
      toolResponse([{ name: 'get_plan', args: { planId: OTHER_TASK_ID } }]),
      textResponse('Follow-up handled safely.'),
    ],
  });
  const first = await harness.service.chat({
    adminId: ADMIN_ID,
    message: 'Summarize this client.',
    context: { clientId: CLIENT_ID, planId: PLAN_ID },
  });
  // Missing clientId is injected from Focus.
  assert.equal(harness.toolExecutions[0].name, 'get_client_summary');
  assert.equal(harness.toolExecutions[0].input.clientId, CLIENT_ID);
  assert.equal(first.message.toolCalls[0].ok, true);

  // Follow-up omits context: stored Focus is re-resolved and enforced.
  const followUp = await harness.service.chat({
    adminId: ADMIN_ID,
    conversationId: first.conversation.id,
    message: 'What about their wallet?',
  });
  assert.equal(harness.contextResolutions.length, 2);
  assert.match(harness.modelCalls[2].instructions, /CURRENT FOCUS CONTEXT/);
  assert.match(harness.modelCalls[2].instructions, new RegExp(PLAN_ID));
  // Conflicting client/plan tool calls are rejected without executing any CRM read.
  assert.equal(harness.toolExecutions.length, 1);
  assert.equal(followUp.toolCalls[0].ok, false);
  assert.equal(followUp.toolCalls[0].code, 'CONTEXT_MISMATCH');
  assert.equal(followUp.toolCalls[1].ok, false);
  assert.equal(followUp.toolCalls[1].code, 'CONTEXT_MISMATCH');
  assert.equal(harness.conversations.rows[0].context.clientId, CLIENT_ID);
  assert.equal(harness.conversations.rows[0].context.planId, PLAN_ID);
  const walletOutputs = harness.modelCalls[3].input.filter(item => item.type === 'function_call_output');
  assert.equal(walletOutputs.length, 1);
  assert.match(walletOutputs[0].output, /CONTEXT_MISMATCH/);
  const planOutputs = harness.modelCalls[4].input.filter(item => item.type === 'function_call_output');
  assert.match(planOutputs[planOutputs.length - 1].output, /CONTEXT_MISMATCH/);
});

test('Manager AI context can be switched or cleared per conversation and is owner-scoped', async () => {
  const harness = createHarness({
    script: [
      textResponse('First.'),
      textResponse('Second.'),
      textResponse('Third.'),
    ],
  });
  const first = await harness.service.chat({
    adminId: ADMIN_ID,
    message: 'First question.',
    context: { clientId: CLIENT_ID },
  });
  const switched = await harness.service.chat({
    adminId: ADMIN_ID,
    conversationId: first.conversation.id,
    message: 'Now about the other client.',
    context: { taskId: TASK_ID },
  });
  assert.match(harness.modelCalls[1].instructions, new RegExp(TASK_ID));
  assert.doesNotMatch(harness.modelCalls[1].instructions, new RegExp(`clientId: ${CLIENT_ID}`));
  assert.deepEqual(switched.conversation.context, { clientId: null, planId: null, taskId: TASK_ID });

  // Explicit null clears the stored focus; the next request has no focus block.
  const cleared = await harness.service.chat({
    adminId: ADMIN_ID,
    conversationId: first.conversation.id,
    message: 'No focus now.',
    context: null,
  });
  assert.doesNotMatch(harness.modelCalls[2].instructions, /CURRENT FOCUS CONTEXT/);
  assert.deepEqual(cleared.conversation.context, { clientId: null, planId: null, taskId: null });

  // PATCH updates the stored focus without a paid model call.
  const updated = await harness.service.updateConversationContext({
    adminId: ADMIN_ID,
    conversationId: first.conversation.id,
    context: { clientId: OTHER_CLIENT_ID, planId: PLAN_ID },
  });
  assert.deepEqual(updated.context, { clientId: OTHER_CLIENT_ID, planId: PLAN_ID, taskId: null });
  assert.deepEqual(updated.conversation.context, updated.context);
  assert.equal(harness.modelCalls.length, 3);

  await assert.rejects(
    () => harness.service.updateConversationContext({
      adminId: OTHER_ADMIN_ID,
      conversationId: first.conversation.id,
      context: { clientId: CLIENT_ID },
    }),
    error => error.code === 'CONVERSATION_NOT_FOUND' && error.status === 404
  );
  await assert.rejects(
    () => harness.service.updateConversationContext({ adminId: ADMIN_ID, conversationId: first.conversation.id }),
    error => error.code === 'INVALID_CONTEXT' && error.status === 400
  );
  await assert.rejects(
    () => harness.service.updateConversationContext({ adminId: ADMIN_ID, conversationId: 'bad-id', context: null }),
    error => error.code === 'INVALID_CONVERSATION_ID' && error.status === 400
  );
});

test('Manager AI rejects invalid Focus input before any model call and clears stale stored focus', async () => {
  let failNextResolve = false;
  const harness = createHarness({
    script: [textResponse('Stale cleared.'), textResponse('Recovered.')],
    resolveContext: async (input) => {
      if (input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'query')) {
        throw contextError('INVALID_CONTEXT', 400);
      }
      if (failNextResolve) throw contextError('CONTEXT_NOT_FOUND', 404);
      return {
        context: { clientId: input?.clientId || null, planId: input?.planId || null, taskId: input?.taskId || null },
        labels: { client: null, plan: null, task: null },
      };
    },
  });
  await assert.rejects(
    () => harness.service.chat({ adminId: ADMIN_ID, message: 'Hello', context: { query: 'all clients' } }),
    error => error.code === 'INVALID_CONTEXT' && error.status === 400
  );
  assert.equal(harness.modelCalls.length, 0);

  // Seed a conversation with a stored focus that no longer resolves.
  const seeded = await harness.conversations.create({
    _id: '9'.repeat(24),
    ownerId: ADMIN_ID,
    title: 'Old focus',
    context: { clientId: OTHER_CLIENT_ID, planId: null, taskId: null },
  });
  failNextResolve = true;
  const result = await harness.service.chat({
    adminId: ADMIN_ID,
    conversationId: seeded._id,
    message: 'Still there?',
  });
  assert.doesNotMatch(harness.modelCalls[0].instructions, /CURRENT FOCUS CONTEXT/);
  assert.deepEqual(result.conversation.context, { clientId: null, planId: null, taskId: null });
  assert.deepEqual(harness.conversations.rows.find(row => row._id === seeded._id).context, { clientId: null, planId: null, taskId: null });
});

test('Manager AI routes accept validated Focus context on chat and PATCH it on owner-scoped conversations', async () => {
  const calls = [];
  const fakeService = {
    async getStatus() { return { enabled: true }; },
    async listConversations() { return { conversations: [] }; },
    async getConversation() { return { conversation: { id: 'c1' }, messages: [] }; },
    async chat(args) {
      calls.push(['chat', args]);
      if (args.context?.role) {
        throw new ManagerAiError('INVALID_CONTEXT', 'Only clientId, planId and taskId are accepted', 400);
      }
      if (args.context?.clientId === OTHER_CLIENT_ID) {
        throw new ManagerAiError('CONTEXT_MISMATCH', 'Task belongs to another client', 400);
      }
      return { conversation: { id: 'c1'.padEnd(24, '0'), context: args.context || null }, message: { content: 'ok' } };
    },
    async updateConversationContext(args) {
      calls.push(['context', args]);
      if (args.conversationId === '0'.repeat(24)) {
        throw new ManagerAiError('CONVERSATION_NOT_FOUND', 'Conversation not found', 404);
      }
      return { conversation: { id: args.conversationId, context: args.context || { clientId: null, planId: null, taskId: null } }, context: args.context || null, labels: null };
    },
  };
  const guard = (req, res, next) => {
    if (req.user?.role === 'MAIN_ADMIN') {
      req.mainAdmin = { id: req.user.id, identifier: 'admin@goviralads.com' };
      return next();
    }
    return res.status(403).json({ error: 'MAIN ADMIN required' });
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: req.headers['x-admin-id'] || ADMIN_ID, role: req.headers['x-role'] || 'MAIN_ADMIN' };
    next();
  });
  app.use('/admin/ai-manager', createAdminAiManagerRouter({ requireMainAdminAccount: guard, service: fakeService }));

  await withServer(app, async base => {
    const chat = await fetch(`${base}/admin/ai-manager/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello', context: { clientId: CLIENT_ID } }),
    });
    assert.equal(chat.status, 200);
    const chatCall = calls.find(entry => entry[0] === 'chat')[1];
    assert.equal(chatCall.adminId, ADMIN_ID);
    assert.deepEqual(chatCall.context, { clientId: CLIENT_ID });
    assert.equal((await chat.json()).conversation.context.clientId, CLIENT_ID);

    const mismatch = await fetch(`${base}/admin/ai-manager/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello', context: { clientId: OTHER_CLIENT_ID } }),
    });
    assert.equal(mismatch.status, 400);
    assert.equal((await mismatch.json()).code, 'CONTEXT_MISMATCH');

    const nestedExtra = await fetch(`${base}/admin/ai-manager/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello', context: { clientId: CLIENT_ID, role: 'ADMIN' } }),
    });
    // Route forwards context untouched; the service resolver rejects unknown keys.
    assert.equal(nestedExtra.status, 400);
    assert.equal((await nestedExtra.json()).code, 'INVALID_CONTEXT');

    const patch = await fetch(`${base}/admin/ai-manager/conversations/${'d'.repeat(24)}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: { taskId: TASK_ID } }),
    });
    assert.equal(patch.status, 200);
    assert.equal(patch.headers.get('cache-control'), 'no-store');
    const patchCall = calls.find(entry => entry[0] === 'context')[1];
    assert.equal(patchCall.adminId, ADMIN_ID);
    assert.equal(patchCall.conversationId, 'd'.repeat(24));
    assert.deepEqual(patchCall.context, { taskId: TASK_ID });

    const missingContext = await fetch(`${base}/admin/ai-manager/conversations/${'d'.repeat(24)}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missingContext.status, 400);
    assert.equal((await missingContext.json()).code, 'INVALID_REQUEST');

    const extraKey = await fetch(`${base}/admin/ai-manager/conversations/${'d'.repeat(24)}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: {}, clientId: CLIENT_ID }),
    });
    assert.equal(extraKey.status, 400);
    assert.equal((await extraKey.json()).code, 'INVALID_REQUEST');

    const notFound = await fetch(`${base}/admin/ai-manager/conversations/${'0'.repeat(24)}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ context: null }),
    });
    assert.equal(notFound.status, 404);

    const denied = await fetch(`${base}/admin/ai-manager/conversations/${'d'.repeat(24)}/context`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-role': 'ADMIN' },
      body: JSON.stringify({ context: null }),
    });
    assert.equal(denied.status, 403);
  });
});

// ---------------------------------------------------------------------------
// Route-level tests (real HTTP against an ephemeral localhost port)
// ---------------------------------------------------------------------------

async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

test('Manager AI routes enforce Main Admin guard, input validation and safe error mapping', async () => {
  const calls = [];
  const fakeService = {
    async getStatus() { calls.push(['status']); return { enabled: true, tools: 13 }; },
    async listConversations(args) { calls.push(['list', args]); return { conversations: [] }; },
    async getConversation(args) { calls.push(['get', args]); return { conversation: { id: args.conversationId }, messages: [] }; },
    async chat(args) {
      calls.push(['chat', args]);
      if (args.message === 'boom') throw new ManagerAiError('AI_BUDGET_EXCEEDED', 'Budget limit reached', 429, { retryAfterSeconds: 5, budget: { dayCostUsd: 1 } });
      if (args.message === 'missing') throw new ManagerAiError('CONVERSATION_NOT_FOUND', 'Conversation not found', 404);
      return { conversation: { id: 'c1'.padEnd(24, '0') }, message: { content: 'ok' } };
    },
  };
  const guard = (req, res, next) => {
    if (req.user?.role === 'MAIN_ADMIN') {
      req.mainAdmin = { id: req.user.id, identifier: 'admin@goviralads.com' };
      return next();
    }
    return res.status(403).json({ error: 'MAIN ADMIN required' });
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: req.headers['x-admin-id'] || ADMIN_ID, role: req.headers['x-role'] || 'MAIN_ADMIN' };
    next();
  });
  app.use('/admin/ai-manager', createAdminAiManagerRouter({ requireMainAdminAccount: guard, service: fakeService }));

  await withServer(app, async base => {
    const denied = await fetch(`${base}/admin/ai-manager/status`, { headers: { 'x-role': 'ADMIN' } });
    assert.equal(denied.status, 403);

    const status = await fetch(`${base}/admin/ai-manager/status`);
    assert.equal(status.status, 200);
    assert.equal((await status.json()).tools, 13);
    assert.equal(status.headers.get('cache-control'), 'no-store');

    const list = await fetch(`${base}/admin/ai-manager/conversations`);
    assert.equal(list.status, 200);

    const detail = await fetch(`${base}/admin/ai-manager/conversations/${'d'.repeat(24)}`);
    assert.equal(detail.status, 200);
    assert.equal(calls.find(entry => entry[0] === 'get')[1].adminId, ADMIN_ID);

    const extraField = await fetch(`${base}/admin/ai-manager/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello', clientId: CLIENT_ID }),
    });
    assert.equal(extraField.status, 400);
    assert.equal((await extraField.json()).code, 'INVALID_REQUEST');

    const chat = await fetch(`${base}/admin/ai-manager/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hello', conversationId: 'c'.repeat(24) }),
    });
    assert.equal(chat.status, 200);
    assert.equal((await chat.json()).message.content, 'ok');
    assert.equal(calls.find(entry => entry[0] === 'chat')[1].adminId, ADMIN_ID);

    const budget = await fetch(`${base}/admin/ai-manager/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'boom' }),
    });
    assert.equal(budget.status, 429);
    assert.equal(budget.headers.get('retry-after'), '5');
    assert.equal((await budget.json()).code, 'AI_BUDGET_EXCEEDED');

    const missing = await fetch(`${base}/admin/ai-manager/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'missing' }),
    });
    assert.equal(missing.status, 404);

    const otherAdmin = await fetch(`${base}/admin/ai-manager/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-id': OTHER_ADMIN_ID },
      body: JSON.stringify({ message: 'hello' }),
    });
    assert.equal(otherAdmin.status, 200);
    assert.equal(calls[calls.length - 1][1].adminId, OTHER_ADMIN_ID);
  });
});

// ---------------------------------------------------------------------------
// Frontend and wiring contracts
// ---------------------------------------------------------------------------

test('Manager AI is the primary Support experience while the AI draft inbox stays secondary and intact', () => {
  const tabs = readSource('frontend/admin-panel/src/components/SupportTabs.jsx');
  assert.match(tabs, /\{ key: 'manager', label: 'Manager AI' \}/);
  assert.match(tabs, /\{ key: 'task', label: 'Task Support' \}/);
  assert.match(tabs, /\{ key: 'plan', label: 'Plan Support' \}/);
  assert.doesNotMatch(tabs, /key: 'ai'/);
  assert.ok(
    tabs.indexOf("key: 'manager'") < tabs.indexOf("key: 'task'") && tabs.indexOf("key: 'task'") < tabs.indexOf("key: 'plan'"),
    'Manager AI must be the first Support tab'
  );

  const shell = readSource('frontend/admin-panel/src/components/SupportShell.jsx');
  assert.match(shell, /<Header title="Support" \/>/);
  assert.match(shell, /const canAccessAiInbox = permissions\?\.canAccessAiInbox === true;/);
  assert.match(shell, /api\.get\('\/admin\/ai-drafts\/counts'\)/);
  assert.match(shell, /onTabChange\('ai'\)/);

  const support = readSource('frontend/admin-panel/src/pages/Support.jsx');
  assert.match(support, /const \[supportTab, setSupportTab\] = useState\('manager'\);/);
  assert.match(support, /import SupportShell from '\.\.\/components\/SupportShell';/);
  assert.match(support, /import AiInbox from '\.\/AiInbox';/);
  assert.match(support, /if \(supportTab === 'ai'\)[\s\S]*?<AiInbox embedded \/>/);
  assert.match(support, /import ManagerAiChat from '\.\.\/components\/ManagerAiChat';/);
  assert.match(support, /if \(supportTab === 'manager'\)[\s\S]*?<ManagerAiChat onSwitchTab=\{setSupportTab\} \/>/);

  const chat = readSource('frontend/admin-panel/src/components/ManagerAiChat.jsx');
  assert.doesNotMatch(chat, /dangerouslySetInnerHTML/);
  assert.match(chat, /const MANAGER_BASE = '\/admin\/ai-manager';/);
  assert.match(chat, /\/conversations/);
  assert.match(chat, /\/status/);
  assert.match(chat, /\/chat/);
  assert.match(chat, /timeout: CHAT_TIMEOUT_MS/);
  assert.match(chat, /maxLength=\{maxChars\}/);
  assert.match(chat, /पिछले 30 दिनों का बिज़नेस सारांश बताइए।/);
  assert.match(chat, /Mujhe last 30 days ka business summary batao\./);
  assert.match(chat, /Read-only: Manager AI can look up CRM records but cannot change, approve, refund or send anything\./);
  assert.match(chat, /AI_MANAGER_ENABLED/);
  assert.match(chat, /<FocusBar/);
  assert.match(chat, /\/conversations\/\$\{encodeURIComponent\(conversationId\)\}\/context/);
  assert.match(chat, /payload\.context = hasFocus\(focusForSend\) \? focusPayload\(focusForSend\) : null;/);

  const css = readSource('frontend/admin-panel/src/components/ManagerAiChat.css');
  assert.match(css, /@media \(max-width: 820px\)/);
  assert.match(css, /\.ma-mobile-bar/);
  assert.match(css, /\.ma-sidebar-open/);

  const clientApp = fs.readdirSync(path.join(root, 'frontend/client-app/src'), { recursive: true });
  assert.equal(clientApp.some(file => /ManagerAi|ai-manager/i.test(String(file))), false);
});

test('Manager AI is mounted only on the Main Admin admin router and preserves existing AI draft wiring', () => {
  const admin = readSource('src/routes/admin.js');
  assert.match(admin, /router\.use\('\/ai-drafts', require\('\.\/adminAiDrafts'\)\);/);
  assert.match(admin, /router\.use\('\/ai-manager', require\('\.\/adminAiManager'\)\);/);
  assert.equal((admin.match(/onAdminReply\(\{/g) || []).length, 2);

  const route = readSource('src/routes/adminAiManager.js');
  assert.match(route, /requireMainAdminAccount/);
  assert.match(route, /router\.use\(guard\);/);
  assert.match(route, /req\.mainAdmin\.id/);
  assert.match(route, /'\/status'/);
  assert.match(route, /'\/conversations'/);
  assert.match(route, /'\/chat'/);

  const client = readSource('src/routes/client.js');
  assert.doesNotMatch(client, /ai-manager|adminAiManager|ManagerAi/);
  const envExample = readSource('.env.example');
  assert.match(envExample, /AI_MANAGER_ENABLED=false/);
});

test('Manager AI default service exports the route methods required by the production admin router', () => {
  const serviceModule = require('../src/services/ai/managerService');
  for (const method of ['getStatus', 'listConversations', 'getConversation', 'updateConversationContext', 'chat']) {
    assert.equal(typeof serviceModule[method], 'function', `managerService.${method} must be a function`);
  }
  const route = readSource('src/routes/adminAiManager.js');
  assert.match(route, /require\('\.\.\/services\/ai\/managerService'\)/);
  assert.match(route, /dependencies\.service \|\| defaultService\(\)/);
  assert.match(route, /'\/conversations\/:conversationId\/context'/);
});

// ---------------------------------------------------------------------------
// Provider diagnostics and budget reservation behaviour on failures
// ---------------------------------------------------------------------------

test('Manager OpenAI client captures safe provider diagnostics for 400, 401, 429, 5xx, timeout, network and malformed responses', async () => {
  const config = managerConfig();
  const pricing = aiPricing.getModelPricing(config.model);
  const base = { config, instructions: 'x', input: [{ role: 'user', content: 'hi' }], tools: null, pricing, sleep: async () => {} };

  await assert.rejects(
    () => callManagerModel({
      ...base,
      fetchImpl: async () => fakeResponse({
        status: 400,
        requestId: 'req_400',
        body: {
          error: {
            message: "Invalid schema for function 'propose_update_client' (Bearer sk-live-secret123456 api_key=supersecret)",
            type: 'invalid_request_error',
            param: 'tools[13].parameters.properties.preferences',
            code: 'invalid_json_schema',
          },
        },
      }),
    }),
    error => error.code === 'OPENAI_API_ERROR'
      && error.status === 400
      && error.retryable === false
      && error.unbilled === true
      && error.failureKind === 'http'
      && error.attempts === 1
      && error.providerErrorType === 'invalid_request_error'
      && error.providerErrorCode === 'invalid_json_schema'
      && error.providerErrorParam === 'tools[13].parameters.properties.preferences'
      && error.requestId === 'req_400'
      && error.message.includes('[redacted')
      && !error.message.includes('secret123456')
      && !error.message.includes('supersecret')
  );

  await assert.rejects(
    () => callManagerModel({
      ...base,
      fetchImpl: async () => fakeResponse({
        status: 401,
        requestId: null,
        body: {
          error: { message: 'Incorrect API key provided', type: 'invalid_request_error', code: 'invalid_api_key' },
          request_id: 'req_body_401',
        },
      }),
    }),
    error => error.code === 'OPENAI_AUTH_ERROR'
      && error.status === 401
      && error.retryable === false
      && error.unbilled === true
      && error.requestId === 'req_body_401'
      && error.providerErrorCode === 'invalid_api_key'
  );

  const retryConfig = { ...config, maxRetries: 1 };
  let limitedAttempts = 0;
  await assert.rejects(
    () => callManagerModel({
      ...base,
      config: retryConfig,
      fetchImpl: async () => {
        limitedAttempts += 1;
        return fakeResponse({
          status: 429,
          requestId: `req_429_${limitedAttempts}`,
          body: { error: { message: 'Rate limit reached', type: 'rate_limit_error', code: 'rate_limit_exceeded' } },
        });
      },
    }),
    error => error.code === 'OPENAI_RATE_LIMITED'
      && error.status === 429
      && error.retryable === true
      && error.unbilled === true
      && error.attempts === 2
      && error.requestId === 'req_429_2'
      && error.providerErrorType === 'rate_limit_error'
      && error.providerErrorCode === 'rate_limit_exceeded'
  );
  assert.equal(limitedAttempts, 2);

  let serverAttempts = 0;
  await assert.rejects(
    () => callManagerModel({
      ...base,
      config: retryConfig,
      fetchImpl: async () => {
        serverAttempts += 1;
        return fakeResponse({
          status: 502,
          requestId: 'req_502',
          body: { error: { message: 'Upstream error', type: 'server_error' } },
        });
      },
    }),
    error => error.code === 'OPENAI_API_ERROR'
      && error.status === 502
      && error.retryable === true
      && error.unbilled === false
      && error.attempts === 2
      && error.failureKind === 'http'
      && error.providerErrorType === 'server_error'
      && error.providerErrorCode === null
  );
  assert.equal(serverAttempts, 2);

  const timeoutConfig = { ...config, timeoutMs: 10, maxRetries: 0 };
  await assert.rejects(
    () => callManagerModel({
      ...base,
      config: timeoutConfig,
      fetchImpl: (url, options) => new Promise((resolve, reject) => {
        void resolve;
        options.signal.addEventListener('abort', () => {
          const abortError = new Error('The operation was aborted');
          abortError.name = 'AbortError';
          reject(abortError);
        });
      }),
    }),
    error => error.code === 'OPENAI_TIMEOUT'
      && error.failureKind === 'timeout'
      && error.timeoutMs === 10
      && error.retryable === true
      && error.networkError === null
      && error.attempts === 1
  );

  await assert.rejects(
    () => callManagerModel({
      ...base,
      config: { ...config, maxRetries: 0 },
      fetchImpl: async () => {
        const error = new Error('connect ECONNREFUSED 127.0.0.1:443 for Bearer sk-live-secret123456');
        error.code = 'ECONNREFUSED';
        throw error;
      },
    }),
    error => error.code === 'OPENAI_NETWORK_ERROR'
      && error.failureKind === 'network'
      && error.retryable === true
      && error.timeoutMs === 5000
      && error.networkError
      && error.networkError.code === 'ECONNREFUSED'
      && error.networkError.message.includes('[redacted')
      && !error.networkError.message.includes('secret123456')
  );

  await assert.rejects(
    () => callManagerModel({
      ...base,
      fetchImpl: async () => fakeResponse({
        body: {
          id: 'r_incomplete',
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          output: [],
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        },
      }),
    }),
    error => error.code === 'OPENAI_INCOMPLETE'
      && error.failureKind === 'incomplete'
      && error.incompleteReason === 'max_output_tokens'
      && error.status === 200
      && error.unbilled === false
      && error.estimatedCostUsd > 0
  );

  await assert.rejects(
    () => callManagerModel({
      ...base,
      fetchImpl: async () => fakeResponse({
        body: {
          id: 'r_bad_call',
          status: 'completed',
          output: [{ type: 'function_call', call_id: '', name: 'search_clients', arguments: '{}' }],
        },
      }),
    }),
    error => error.code === 'OPENAI_INVALID_RESPONSE'
      && error.failureKind === 'malformed_tool_call'
      && error.status === 200
  );

  await assert.rejects(
    () => callManagerModel({
      ...base,
      fetchImpl: async () => fakeResponse({
        body: { id: 'r_refusal', status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] },
      }),
    }),
    error => error.code === 'OPENAI_REFUSAL' && error.failureKind === 'refusal'
  );
});

test('Manager AI releases the budget reservation and logs safe diagnostics when the provider rejects a request (4xx), then recovers', async () => {
  let attempt = 0;
  const harness = createHarness({
    callModel: ({ config, instructions, input, tools, toolChoice, pricing }) => callManagerModel({
      config,
      instructions,
      input,
      tools,
      toolChoice,
      pricing,
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) {
          return fakeResponse({
            status: 400,
            requestId: 'req_prod_400',
            body: {
              error: {
                message: "Invalid schema for function 'propose_update_client' (Bearer sk-live-secret123456)",
                type: 'invalid_request_error',
                param: 'tools[13].parameters.properties.preferences',
                code: 'invalid_json_schema',
              },
            },
          });
        }
        return fakeResponse({
          requestId: 'req_prod_200',
          body: {
            id: 'resp_ok',
            model: 'gpt-5.4-mini',
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'Recovered answer.' }] }],
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          },
        });
      },
    }),
  });

  await assert.rejects(
    () => harness.service.chat({ adminId: ADMIN_ID, message: 'Summarise the business' }),
    error => error.code === 'AI_MANAGER_PROVIDER_ERROR' && error.status === 502 && error.retryable === false
  );
  assert.equal(attempt, 1);
  assert.equal(harness.usage.rows.length, 0, 'a rejected 4xx request must not create phantom usage spend');
  assert.equal(harness.budgetLock.state.reservedCostUsd, 0, 'the pre-call reservation must be released');
  assert.equal(harness.budgetLock.state.ownerId, null, 'the shared budget lease must be released');
  assert.equal(harness.budgetLock.calls.reserve, 1);
  assert.equal(harness.budgetLock.calls.settle, 1);
  assert.equal(harness.messages.rows.length, 0);
  assert.equal(harness.conversations.rows.length, 0);

  const failureLog = harness.logs.find(args => args[0] === '[AI MANAGER] provider request failed:');
  assert.ok(failureLog, 'provider failure must be logged on the server');
  const diagnostic = failureLog[1];
  assert.equal(diagnostic.httpStatus, 400);
  assert.equal(diagnostic.providerErrorType, 'invalid_request_error');
  assert.equal(diagnostic.providerErrorCode, 'invalid_json_schema');
  assert.equal(diagnostic.providerErrorParam, 'tools[13].parameters.properties.preferences');
  assert.equal(diagnostic.providerRequestId, 'req_prod_400');
  assert.equal(diagnostic.failureKind, 'http');
  assert.equal(diagnostic.round, 1);
  assert.equal(diagnostic.model, 'gpt-5.4-mini');
  assert.equal(diagnostic.billed, false);
  assert.equal(diagnostic.reservation, 'RELEASED');
  const serialized = JSON.stringify(harness.logs);
  assert.equal(serialized.includes('test-key-never-real'), false);
  assert.equal(serialized.includes('secret123456'), false);
  assert.equal(serialized.includes('Bearer sk-'), false);

  const recovered = await harness.service.chat({ adminId: ADMIN_ID, message: 'Summarise again' });
  assert.equal(recovered.message.content, 'Recovered answer.');
  assert.equal(attempt, 2);
  assert.equal(harness.usage.rows.length, 1);
  assert.equal(harness.budgetLock.state.reservedCostUsd, 0);
  assert.equal(harness.budgetLock.state.ownerId, null);
});

test('Manager AI keeps conservative accounting for timeout and 5xx failures while still releasing the reservation', async () => {
  const timedOut = createHarness({
    callModel: ({ config, instructions, input, tools, toolChoice, pricing }) => callManagerModel({
      config,
      instructions,
      input,
      tools,
      toolChoice,
      pricing,
      fetchImpl: async () => {
        // Simulates the AbortController timeout without waiting for the real timer.
        const abortError = new Error('The operation was aborted');
        abortError.name = 'AbortError';
        throw abortError;
      },
    }),
  });
  await assert.rejects(
    () => timedOut.service.chat({ adminId: ADMIN_ID, message: 'Slow?' }),
    error => error.code === 'AI_MANAGER_TIMEOUT' && error.status === 504 && error.retryable === true
  );
  assert.equal(timedOut.usage.rows.length, 1);
  assert.ok(timedOut.usage.rows[0].estimatedCostUsd > 0);
  assert.equal(timedOut.usage.rows[0].usageEstimated, true);
  assert.equal(timedOut.budgetLock.state.reservedCostUsd, 0);
  assert.equal(timedOut.budgetLock.state.ownerId, null);
  const timeoutLog = timedOut.logs.find(args => args[0] === '[AI MANAGER] provider request failed:');
  assert.ok(timeoutLog);
  assert.equal(timeoutLog[1].failureKind, 'timeout');
  assert.equal(timeoutLog[1].timeoutMs, timedOut.config.timeoutMs);
  assert.equal(timeoutLog[1].billed, 'unknown');
  assert.equal(timeoutLog[1].reservation, 'RELEASED');
  assert.equal(JSON.stringify(timedOut.logs).includes('test-key-never-real'), false);

  let attempts = 0;
  const serverError = createHarness({
    configOverrides: { OPENAI_MAX_RETRIES: '1' },
    callModel: ({ config, instructions, input, tools, toolChoice, pricing }) => callManagerModel({
      config,
      instructions,
      input,
      tools,
      toolChoice,
      pricing,
      sleep: async () => {},
      fetchImpl: async () => {
        attempts += 1;
        return fakeResponse({
          status: 503,
          requestId: `req_503_${attempts}`,
          body: { error: { message: 'Service temporarily unavailable', type: 'server_error' } },
        });
      },
    }),
  });
  await assert.rejects(
    () => serverError.service.chat({ adminId: ADMIN_ID, message: 'Retry?' }),
    error => error.code === 'AI_MANAGER_PROVIDER_ERROR' && error.status === 503 && error.retryable === true
  );
  assert.equal(attempts, 2);
  assert.equal(serverError.usage.rows.length, 1);
  assert.ok(serverError.usage.rows[0].estimatedCostUsd > 0);
  assert.equal(serverError.budgetLock.state.reservedCostUsd, 0);
  assert.equal(serverError.budgetLock.state.ownerId, null);
  const serverLog = serverError.logs.find(args => args[0] === '[AI MANAGER] provider request failed:');
  assert.ok(serverLog);
  assert.equal(serverLog[1].httpStatus, 503);
  assert.equal(serverLog[1].providerErrorType, 'server_error');
  assert.equal(serverLog[1].attempts, 2);
  assert.equal(serverLog[1].providerRequestId, 'req_503_2');
  assert.equal(serverLog[1].reservation, 'RELEASED');
});

test('Manager AI reports and keeps the reservation when releasing it fails after a provider rejection', async () => {
  const harness = createHarness({
    budgetLockOptions: { failSettle: true },
    callModel: ({ config, instructions, input, tools, toolChoice, pricing }) => callManagerModel({
      config,
      instructions,
      input,
      tools,
      toolChoice,
      pricing,
      fetchImpl: async () => fakeResponse({
        status: 400,
        requestId: 'req_keep',
        body: { error: { message: 'Invalid schema', type: 'invalid_request_error', code: 'invalid_json_schema' } },
      }),
    }),
  });
  await assert.rejects(
    () => harness.service.chat({ adminId: ADMIN_ID, message: 'Reject?' }),
    error => error.code === 'AI_MANAGER_PROVIDER_ERROR' && error.status === 502
  );
  assert.equal(harness.usage.rows.length, 0);
  assert.ok(harness.budgetLock.state.reservedCostUsd > 0, 'failed release must keep the conservative reservation');
  assert.equal(harness.budgetLock.state.ownerId, null);
  const failureLog = harness.logs.find(args => args[0] === '[AI MANAGER] provider request failed:');
  assert.ok(failureLog);
  assert.equal(failureLog[1].reservation, 'RETAINED');
  assert.equal(failureLog[1].providerErrorCode, 'invalid_json_schema');
});

test('Manager AI keeps the reservation and logs its state when usage accounting fails closed after a provider error', async () => {
  const harness = createHarness({
    budgetLockOptions: { failDebt: true },
    script: [Object.assign(new Error('provider 500'), {
      code: 'OPENAI_API_ERROR',
      status: 500,
      retryable: true,
      failureKind: 'http',
      attempts: 1,
    })],
  });
  harness.usage.failCreate = true;
  await assert.rejects(
    () => harness.service.chat({ adminId: ADMIN_ID, message: 'Account?' }),
    error => error.code === 'AI_BUDGET_ACCOUNTING_FAILED' && error.status === 503
  );
  assert.ok(harness.budgetLock.state.reservedCostUsd > 0);
  assert.equal(harness.budgetLock.state.ownerId, null);
  const failureLog = harness.logs.find(args => args[0] === '[AI MANAGER] provider request failed:');
  assert.ok(failureLog);
  assert.equal(failureLog[1].reservation, 'RETAINED');
  assert.equal(failureLog[1].usageError, 'AI_BUDGET_ACCOUNTING_FAILED');
  assert.equal(failureLog[1].httpStatus, 500);
});

test('Manager AI logs who holds a busy shared budget lease without exposing the owner token, and recovers after expiry', async () => {
  const busy = createHarness({
    budgetLockOptions: { busy: true },
    script: [textResponse('no')],
  });
  busy.budgetLock.state.ownerId = 'ai-worker:private-owner-uuid-123';
  busy.budgetLock.state.expiresAt = new Date('2026-09-23T12:02:00.000Z');
  await assert.rejects(
    () => busy.service.chat({ adminId: ADMIN_ID, message: 'Summary?' }),
    error => error.code === 'AI_BUDGET_BUSY' && error.status === 503 && error.details.retryAfterSeconds === 5
  );
  const busyLog = busy.logs.find(args => args[0] === '[AI MANAGER] shared budget lease busy:');
  assert.ok(busyLog, 'a busy shared lease must be logged');
  assert.equal(busyLog[1].reason, 'BUDGET_LEASE_BUSY');
  assert.equal(busyLog[1].holderKind, 'client-ai-worker');
  assert.equal(busyLog[1].holderExpiresAt, '2026-09-23T12:02:00.000Z');
  assert.equal(JSON.stringify(busy.logs).includes('private-owner-uuid-123'), false);
  assert.equal(busy.modelCalls.length, 0);

  // An expired lease left behind by a crashed process is taken over and released.
  const stale = createHarness({ script: [textResponse('Recovered after stale lease.')] });
  stale.budgetLock.state.ownerId = 'ai-worker:crashed-owner';
  stale.budgetLock.state.expiresAt = new Date('2026-09-23T11:59:00.000Z');
  const result = await stale.service.chat({ adminId: ADMIN_ID, message: 'Summary?' });
  assert.equal(result.message.content, 'Recovered after stale lease.');
  assert.equal(stale.budgetLock.state.ownerId, null);
  assert.equal(stale.budgetLock.state.reservedCostUsd, 0);
});

