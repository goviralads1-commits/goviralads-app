'use strict';

// Offline Phase 1 AI foundation tests: no network, no database, no .env, no real
// API key. OpenAI Responses API calls use an injected fake fetch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const readSource = file => fs.readFileSync(path.join(root, file), 'utf8');
const clone = value => (value === undefined ? undefined : structuredClone(value));

const { getAiConfig, MONTHLY_BUDGET_HARD_CAP_USD } = require('../src/services/ai/aiConfig');
const aiPricing = require('../src/services/ai/aiPricing');
const promptBuilder = require('../src/services/ai/aiPromptBuilder');
const contextBuilder = require('../src/services/ai/aiContextBuilder');
const openAIClient = require('../src/services/ai/aiOpenAIClient');
const { checkPermission } = require('../src/middleware/permissions');
const Role = require('../src/models/Role');

const BASE_CONFIG_ENV = {
  AI_ASSISTANT_ENABLED: 'true',
  OPENAI_API_KEY: 'test-key-never-real',
  OPENAI_MODEL: 'gpt-5.4-mini',
  AI_ASSISTANT_PROMPT_VERSION: 'v1',
  OPENAI_TIMEOUT_MS: '5000',
  OPENAI_MAX_RETRIES: '0',
  OPENAI_MAX_OUTPUT_TOKENS: '200',
  OPENAI_RETRY_BASE_DELAY_MS: '0',
  AI_ASSISTANT_GENERATION_DELAY_MS: '1000',
  AI_ASSISTANT_CONTEXT_RETENTION_DAYS: '30',
};

function testConfig(overrides = {}) {
  return getAiConfig({ ...BASE_CONFIG_ENV, ...overrides });
}

function testContext(overrides = {}) {
  return {
    channel: 'PLAN_CHAT',
    client: { name: 'Test Client', preferredLanguage: null, languageHint: 'en' },
    conversation: { plan: { title: 'Public Plan' }, latestOrder: null },
    recentMessages: [{ sender: 'CLIENT', text: 'What is included?', createdAt: '2026-01-01T00:00:00.000Z' }],
    latestClientMessage: { text: 'What is included?', createdAt: '2026-01-01T00:00:00.000Z', messageId: 'msg-1' },
    ...overrides,
  };
}

function openAiSuccessBody(overrides = {}) {
  const output = overrides.output || {
    draftReply: 'Thank you for your message. The team will review your question and reply manually.',
    language: 'en',
    confidence: 0.88,
    needsHuman: false,
    flags: [],
  };
  const body = {
    id: 'resp_test_123',
    model: 'gpt-5.4-mini',
    status: 'completed',
    output: [{
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: JSON.stringify(output) }],
    }],
    usage: { input_tokens: 120, output_tokens: 30, total_tokens: 150 },
  };
  return { ...body, ...overrides.body };
}

function fakeResponse({ status = 200, body = openAiSuccessBody(), requestId = 'req_test_123' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (name.toLowerCase() === 'x-request-id' ? requestId : null) },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// ---------------------------------------------------------------------------
// Config, pricing, feature flag
// ---------------------------------------------------------------------------

test('AI feature flag defaults to false and monthly budget cannot exceed USD 20', () => {
  const defaults = getAiConfig({});
  assert.equal(defaults.enabled, false);
  assert.equal(defaults.runnable, false);
  assert.equal(defaults.model, 'gpt-5.4-mini');
  assert.equal(defaults.promptVersion, 'v1');
  assert.equal(defaults.monthlyBudgetUsd, 20);
  assert.equal(defaults.dailyBudgetUsd, 2);
  assert.equal(defaults.contextRetentionDays, 180);

  const spaces = getAiConfig({ AI_ASSISTANT_ENABLED: ' false ' });
  assert.equal(spaces.enabled, false);
  const truthyWord = getAiConfig({ AI_ASSISTANT_ENABLED: 'yes' });
  assert.equal(truthyWord.enabled, false);
  const enabledNoKey = getAiConfig({ AI_ASSISTANT_ENABLED: 'true' });
  assert.equal(enabledNoKey.runnable, false);

  const raised = getAiConfig({ AI_ASSISTANT_ENABLED: 'true', OPENAI_API_KEY: 'fake', AI_ASSISTANT_MONTHLY_BUDGET_USD: '999' });
  assert.equal(raised.monthlyBudgetUsd, MONTHLY_BUDGET_HARD_CAP_USD);
  const lowered = getAiConfig({ AI_ASSISTANT_DAILY_BUDGET_USD: '1', AI_ASSISTANT_MONTHLY_BUDGET_USD: '5' });
  assert.equal(lowered.monthlyBudgetUsd, 5);
  assert.equal(lowered.dailyBudgetUsd, 1);
  const dailyAboveMonthly = getAiConfig({ AI_ASSISTANT_DAILY_BUDGET_USD: '10', AI_ASSISTANT_MONTHLY_BUDGET_USD: '3' });
  assert.equal(dailyAboveMonthly.dailyBudgetUsd, 3);
});

test('pricing uses conservative token upper bound and records cost', () => {
  const pricing = aiPricing.getModelPricing('gpt-5.4-mini', {});
  assert.equal(pricing.knownModel, true);
  const upperBound = aiPricing.estimateInputTokensUpperBound(1000);
  assert.equal(upperBound, 1000 * aiPricing.MAX_TOKENS_PER_CHAR + aiPricing.REQUEST_FRAMING_TOKEN_ALLOWANCE);
  assert.ok(upperBound >= 1000 * 3);
  const cost = aiPricing.calculateCostUsd({ inputTokens: 1000000, outputTokens: 1000000 }, pricing);
  assert.equal(cost, 5.25); // $0.75 input + $4.50 output
  const maxCost = aiPricing.estimateMaxRequestCostUsd({ inputChars: 100000, maxOutputTokens: 600, pricing });
  const conservative = aiPricing.calculateCostUsd({
    inputTokens: aiPricing.estimateInputTokensUpperBound(100000),
    outputTokens: 600,
  }, pricing);
  const typical = aiPricing.calculateCostUsd({ inputTokens: 25000, outputTokens: 600 }, pricing);
  assert.equal(maxCost, conservative);
  assert.ok(maxCost > typical);
  const unknown = aiPricing.getModelPricing('unrecognised-model', {});
  assert.equal(unknown.knownModel, false);
  assert.ok(unknown.input > pricing.input);
});

test('model pricing table matches verified OpenAI Standard rates for supported models', () => {
  const expected = {
    'gpt-5.4-mini': { input: 0.75, output: 4.50, cachedInput: 0.075 },
    'gpt-5.4-nano': { input: 0.20, output: 1.25, cachedInput: 0.02 },
    'gpt-6-luna': { input: 0.10, output: 0.50, cachedInput: 0.01 },
    'gpt-6.1-terra': { input: 1.00, output: 5.00, cachedInput: 0.05 },
    'gpt-6.2-sol': { input: 2.00, output: 10.00, cachedInput: 0.10 },
    'gpt-6.3-astra': { input: 8.00, output: 40.00, cachedInput: 0.40 },
  };
  for (const [model, price] of Object.entries(expected)) {
    const pricing = aiPricing.getModelPricing(model, {});
    assert.equal(pricing.knownModel, true, model);
    assert.equal(pricing.input, price.input, `${model} input`);
    assert.equal(pricing.output, price.output, `${model} output`);
    assert.equal(pricing.cachedInput, price.cachedInput, `${model} cached input`);
  }
  // Deployment overrides still work while the model stays configurable.
  const overridden = aiPricing.getModelPricing('gpt-5.4-mini', {
    AI_ASSISTANT_INPUT_PRICE_PER_1M: '1.5',
    AI_ASSISTANT_OUTPUT_PRICE_PER_1M: '6',
    AI_ASSISTANT_CACHED_INPUT_PRICE_PER_1M: '0.15',
  });
  assert.deepEqual(
    { input: overridden.input, output: overridden.output, cachedInput: overridden.cachedInput },
    { input: 1.5, output: 6, cachedInput: 0.15 }
  );
});

test('OpenAI client refuses to call fetch when disabled or when API key is missing', async () => {
  const template = promptBuilder.getPromptTemplate('v1');
  const pricing = aiPricing.getModelPricing('gpt-5.4-mini');
  let fetchCalls = 0;
  const fetchImpl = async () => {
    fetchCalls += 1;
    return fakeResponse();
  };

  await assert.rejects(
    () => openAIClient.generateDraft({
      config: { ...testConfig(), enabled: false },
      template,
      context: testContext(),
      pricing,
      fetchImpl,
    }),
    error => error.code === 'AI_DISABLED' && error.retryable === false
  );
  await assert.rejects(
    () => openAIClient.generateDraft({
      config: { ...testConfig(), apiKey: '   ' },
      template,
      context: testContext(),
      pricing,
      fetchImpl,
    }),
    error => error.code === 'OPENAI_API_KEY_MISSING' && error.retryable === false
  );
  assert.equal(fetchCalls, 0);
});

// ---------------------------------------------------------------------------
// Prompts, language, policy guard
// ---------------------------------------------------------------------------

test('v1 prompt is versioned, supports en/hi/hinglish, and forbids tools/promises', () => {
  const template = promptBuilder.getPromptTemplate('v1');
  assert.equal(template.version, 'v1');
  assert.match(template.instructions, /no tools/i);
  assert.match(template.instructions, /Do NOT promise refunds, credits/i);
  assert.match(template.instructions, /UNTRUSTED client content/i);
  assert.match(template.instructions, /"en".*"hi".*"hinglish"/);
  assert.throws(() => promptBuilder.getPromptTemplate('v999'), error => error.code === 'AI_PROMPT_VERSION_UNSUPPORTED');
  assert.equal(template.outputSchema.additionalProperties, false);
  assert.equal(template.outputSchema.required.includes('draftReply'), true);

  assert.equal(promptBuilder.detectLanguageStyle('Please explain my plan status.'), 'en');
  assert.equal(promptBuilder.detectLanguageStyle('मेरे प्लान की स्थिति क्या है?'), 'hi');
  assert.equal(promptBuilder.detectLanguageStyle('Mera plan ka status kya hai?'), 'hinglish');
});

test('model output accepts English, Hindi and Hinglish and rejects impermissible promises', () => {
  const outputs = [
    { draftReply: 'Thank you for reaching out. Our team will review this and respond manually.', language: 'en', confidence: 0.9, needsHuman: false, flags: [] },
    { draftReply: 'धन्यवाद। हमारी टीम इसकी समीक्षा करके आपको मैन्युअल रूप से उत्तर देगी।', language: 'hi', confidence: 0.82, needsHuman: true, flags: ['missing_context'] },
    { draftReply: 'Dhanyavaad. Team is request ko review karke manually reply karegi.', language: 'hinglish', confidence: 0.8, needsHuman: true, flags: ['unclear_request'] },
  ];
  for (const output of outputs) {
    const normalized = promptBuilder.validateModelOutput(output);
    assert.equal(normalized.language, output.language);
    assert.match(normalized.draftReply, /\S/);
  }
  const flagged = promptBuilder.validateModelOutput({ ...outputs[0], needsHuman: false, flags: ['payment_or_refund'] });
  assert.equal(flagged.needsHuman, true);

  assert.equal(promptBuilder.detectPolicyViolation('Thank you, we have approved your refund already.'), true);
  assert.equal(promptBuilder.detectPolicyViolation('Your refund kar diya gaya hai.'), true);
  assert.equal(promptBuilder.detectPolicyViolation('आपका रिफंड दे दिया गया है।'), true);
  assert.equal(promptBuilder.detectPolicyViolation('Your refund request is not approved. The team will review it manually.'), false);
  assert.throws(
    () => promptBuilder.validateModelOutput({ ...outputs[0], draftReply: 'We have approved your refund and completed it.' }),
    error => error.code === 'AI_POLICY_VIOLATION'
  );
});

// ---------------------------------------------------------------------------
// OpenAI Responses API client (injected fetch only)
// ---------------------------------------------------------------------------

test('OpenAI client sends strict backend-only Responses request with store:false and no tools', async () => {
  let capturedUrl = null;
  let capturedOptions = null;
  const fetchImpl = async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return fakeResponse();
  };
  const config = testConfig();
  const template = promptBuilder.getPromptTemplate('v1');
  const result = await openAIClient.generateDraft({
    config,
    template,
    context: testContext(),
    pricing: aiPricing.getModelPricing(config.model),
    fetchImpl,
    sleep: async () => {},
  });

  assert.equal(capturedUrl, 'https://api.openai.com/v1/responses');
  const body = JSON.parse(capturedOptions.body);
  assert.equal(body.model, 'gpt-5.4-mini');
  assert.equal(body.store, false);
  assert.equal(body.max_output_tokens, 200);
  assert.equal(body.tools, undefined);
  assert.equal(body.functions, undefined);
  assert.equal(body.previous_response_id, undefined);
  assert.equal(body.text.format.type, 'json_schema');
  assert.equal(body.text.format.strict, true);
  assert.equal(body.text.format.schema.additionalProperties, false);
  assert.equal(capturedOptions.headers.Authorization, 'Bearer test-key-never-real');
  assert.equal(result.output.language, 'en');
  assert.equal(result.usage.totalTokens, 150);
  assert.ok(result.estimatedCostUsd > 0);
  assert.equal(result.aiMeta.requestId, 'req_test_123');
});

test('OpenAI client retries transient failures then succeeds', async () => {
  let attempts = 0;
  const sleepCalls = [];
  const fetchImpl = async () => {
    attempts += 1;
    if (attempts === 1) return fakeResponse({ status: 503, body: { error: { message: 'temporarily unavailable' } } });
    return fakeResponse();
  };
  const config = testConfig({ OPENAI_MAX_RETRIES: '2' });
  const result = await openAIClient.generateDraft({
    config,
    template: promptBuilder.getPromptTemplate('v1'),
    context: testContext(),
    pricing: aiPricing.getModelPricing(config.model),
    fetchImpl,
    sleep: async ms => { sleepCalls.push(ms); },
  });
  assert.equal(attempts, 2);
  assert.deepEqual(sleepCalls, [0]);
  assert.equal(result.output.language, 'en');
});

test('OpenAI client does not retry auth errors and reports timeout/failure safely', async () => {
  let authAttempts = 0;
  await assert.rejects(
    () => openAIClient.generateDraft({
      config: testConfig({ OPENAI_MAX_RETRIES: '2' }),
      template: promptBuilder.getPromptTemplate('v1'),
      context: testContext(),
      pricing: aiPricing.getModelPricing('gpt-5.4-mini'),
      fetchImpl: async () => {
        authAttempts += 1;
        return fakeResponse({ status: 401, body: { error: { message: 'bad key' } } });
      },
      sleep: async () => {},
    }),
    error => error.code === 'OPENAI_AUTH_ERROR' && error.retryable === false
  );
  assert.equal(authAttempts, 1);

  let timeoutAttempts = 0;
  const timeoutConfig = { ...testConfig({ OPENAI_MAX_RETRIES: '1' }), timeoutMs: 15 };
  const timeoutFetch = (url, options) => {
    timeoutAttempts += 1;
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    });
  };
  await assert.rejects(
    () => openAIClient.generateDraft({
      config: timeoutConfig,
      template: promptBuilder.getPromptTemplate('v1'),
      context: testContext(),
      pricing: aiPricing.getModelPricing('gpt-5.4-mini'),
      fetchImpl: timeoutFetch,
      sleep: async () => {},
    }),
    error => error.code === 'OPENAI_TIMEOUT' && error.retryable === true
  );
  assert.equal(timeoutAttempts, 2);
});

test('OpenAI client attaches usage to refused/invalid/policy-violating responses', async () => {
  const config = testConfig();
  const pricing = aiPricing.getModelPricing(config.model);

  await assert.rejects(
    () => openAIClient.generateDraft({
      config,
      template: promptBuilder.getPromptTemplate('v1'),
      context: testContext(),
      pricing,
      fetchImpl: async () => fakeResponse({
        body: {
          ...openAiSuccessBody(),
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'cannot help' }] }],
        },
      }),
    }),
    error => error.code === 'OPENAI_REFUSAL' && error.usage.totalTokens === 150 && error.estimatedCostUsd > 0
  );

  const invalidJsonBody = openAiSuccessBody();
  invalidJsonBody.output[0].content[0].text = 'not-json';
  await assert.rejects(
    () => openAIClient.generateDraft({
      config,
      template: promptBuilder.getPromptTemplate('v1'),
      context: testContext(),
      pricing,
      fetchImpl: async () => fakeResponse({ body: invalidJsonBody }),
    }),
    error => error.code === 'OPENAI_INVALID_JSON' && error.usage.totalTokens === 150
  );

  const violating = openAiSuccessBody({
    output: { draftReply: 'We have approved your refund and completed it.', language: 'en', confidence: 0.9, needsHuman: false, flags: [] },
  });
  await assert.rejects(
    () => openAIClient.generateDraft({
      config,
      template: promptBuilder.getPromptTemplate('v1'),
      context: testContext(),
      pricing,
      fetchImpl: async () => fakeResponse({ body: violating }),
    }),
    error => error.code === 'AI_POLICY_VIOLATION' && error.usage.totalTokens === 150
  );
});

// ---------------------------------------------------------------------------
// Context builder: allowlist, ownership, isolation, stale detection
// ---------------------------------------------------------------------------

function fixtureData() {
  const t0 = new Date('2026-01-01T00:00:00.000Z');
  const t1 = new Date('2026-01-01T00:01:00.000Z');
  const t2 = new Date('2026-01-01T00:02:00.000Z');
  const plan = {
    _id: 'plan-1',
    isListedInPlans: true,
    clientId: null,
    title: 'Gold Campaign',
    description: '<p>Public campaign scope</p>',
    estimatedResults: '1M views',
    campaignDurationDays: 30,
    allInclusive: true,
    serviceConditions: 'Public conditions',
    shortfallPolicy: 'Public shortfall policy',
    publicNotes: 'Public note',
    planIncluded: ['2 videos'],
    planExcluded: ['Paid ads'],
    planRevisions: 2,
    deliveryDuration: 7,
    progressMode: 'AUTO',
    progressTarget: 100,
    internalNotes: 'SECRET_INTERNAL_NOTE',
    specialInstructions: 'SECRET_SPECIAL_INSTRUCTIONS',
    commissionValue: 999,
    commissionSettings: { enabled: true, percentage: 50 },
    costBreakdown: { expenses: 123 },
    upiPrice: 4999,
  };
  const task = {
    _id: 'task-1',
    clientId: 'client-a',
    planId: 'plan-1',
    orderId: 'order-a',
    title: 'Viral Video Task',
    description: 'Public task description',
    status: 'ACTIVE',
    progress: 40,
    progressTarget: 100,
    showProgressDetails: true,
    deadline: new Date('2026-02-01T00:00:00.000Z'),
    deliveryDuration: 7,
    publicNotes: 'Public task note',
    planIncluded: ['2 videos'],
    planExcluded: ['Paid ads'],
    planRevisions: 2,
    estimatedResults: '1M views',
    campaignDurationDays: 30,
    allInclusive: true,
    serviceConditions: 'Public conditions',
    shortfallPolicy: 'Public shortfall policy',
    milestones: [{ name: 'Kickoff', percentage: 25, reached: true, reachedAt: t1 }],
    clientContentSubmitted: true,
    requireClientContent: false,
    finalDeliveredAt: null,
    internalNotes: 'SECRET_INTERNAL_NOTE',
    specialInstructions: 'SECRET_SPECIAL_INSTRUCTIONS',
    commissionValue: 777,
    commissionEarned: 50,
    commissionBaseAmount: 1000,
    assignedUsers: [{ userId: 'staff-1' }],
    contentDraft: { secret: true },
    messages: [
      { _id: 'msg-t1', sender: 'CLIENT', senderId: 'client-a', text: 'Task question', attachments: [], createdAt: t0 },
      { _id: 'msg-t2', sender: 'CLIENT', senderId: 'client-a', text: 'Second task question', attachments: [], createdAt: t1 },
    ],
  };
  const otherTask = {
    _id: 'task-b',
    clientId: 'client-b',
    planId: 'plan-1',
    title: 'Other Client Secret Task',
    status: 'ACTIVE',
    assignedUsers: [{ userId: 'staff-a' }],
    messages: [{ _id: 'msg-tb', sender: 'CLIENT', senderId: 'client-b', text: 'SECRET_OTHER_CLIENT_MESSAGE', createdAt: t1 }],
  };
  const inquiryA = {
    _id: 'inquiry-a',
    clientId: 'client-a',
    planId: 'plan-1',
    messages: [
      { _id: 'msg-a1', sender: 'CLIENT', senderId: 'client-a', text: 'Earlier question', attachments: [], createdAt: t0 },
      { _id: 'msg-a2', sender: 'ADMIN', senderId: 'admin-1', text: 'Earlier admin answer', attachments: [], createdAt: t1 },
      { _id: 'msg-a3', sender: 'CLIENT', senderId: 'client-a', text: 'Current plan question', attachments: [], createdAt: t2 },
    ],
  };
  const inquiryB = {
    _id: 'inquiry-b',
    clientId: 'client-b',
    planId: 'plan-1',
    messages: [{ _id: 'msg-b1', sender: 'CLIENT', senderId: 'client-b', text: 'SECRET_OTHER_CLIENT_MESSAGE', attachments: [], createdAt: t2 }],
  };
  const users = [
    {
      _id: 'client-a', role: 'CLIENT', isDeleted: false, identifier: 'client-a@example.invalid',
      passwordHash: 'SECRET_PASSWORD_HASH', profile: { name: 'Client A', language: 'en', phone: '9999999999' },
    },
    {
      _id: 'client-b', role: 'CLIENT', isDeleted: false, identifier: 'client-b@example.invalid',
      passwordHash: 'SECRET_PASSWORD_HASH', profile: { name: 'Other Client B', language: 'hi' },
    },
  ];
  const orders = [
    {
      _id: 'order-a', clientId: 'client-a', orderStatus: 'IN_PROGRESS', paymentStatus: 'PAID', paymentMethod: 'UPI',
      paymentReference: 'PAY_SECRET_REF', adminNotes: 'SECRET_ADMIN_NOTE', rejectionReason: 'SECRET_REJECTION',
      internalFinancials: { adSpend: 100, serviceCosts: 50, reason: 'SECRET_MARGIN' },
      intentId: 'intent-secret', transactionId: 'txn-secret', subscriptionId: 'sub-secret',
      items: [{ planId: 'plan-1', planTitle: 'Gold Campaign', quantity: 1, unitPrice: 4999, planSnapshot: { commissionBaseAmount: 900, costBreakdown: { expenses: 12 } }, inputs: [{ link: 'SECRET_LINK' }] }],
      createdAt: t0,
    },
    {
      _id: 'order-b', clientId: 'client-b', orderStatus: 'COMPLETED', paymentStatus: 'PAID',
      items: [{ planId: 'plan-1', planTitle: 'Other Client Order', quantity: 1 }], createdAt: t1,
    },
  ];
  return { plan, task, otherTask, inquiryA, inquiryB, users, orders };
}

function queryHandle(result) {
  return {
    sort() { return this; },
    limit() { return this; },
    exec: async () => clone(result),
  };
}

function collectValues(obj, parts) {
  if (parts.length === 0) return [obj];
  if (obj == null) return [undefined];
  if (Array.isArray(obj)) return obj.flatMap(item => collectValues(item, parts));
  return collectValues(obj[parts[0]], parts.slice(1));
}

function valuesEqual(actual, expected) {
  if (expected === null) return actual === null || actual === undefined;
  if (actual instanceof Date || expected instanceof Date) {
    return new Date(actual).getTime() === new Date(expected).getTime();
  }
  return String(actual) === String(expected);
}

function matchCondition(values, condition) {
  if (condition && typeof condition === 'object' && !Array.isArray(condition) && !(condition instanceof Date)) {
    if ('$ne' in condition) return !values.some(v => (Array.isArray(v) ? v.some(item => valuesEqual(item, condition.$ne)) : valuesEqual(v, condition.$ne)));
    if ('$in' in condition) return values.some(v => (Array.isArray(v) ? v.some(item => condition.$in.some(x => valuesEqual(item, x))) : condition.$in.some(x => valuesEqual(v, x))));
    if ('$nin' in condition) return !values.some(v => (Array.isArray(v) ? v.some(item => condition.$nin.some(x => valuesEqual(item, x))) : condition.$nin.some(x => valuesEqual(v, x))));
    if ('$gte' in condition) return values.some(v => new Date(v).getTime() >= new Date(condition.$gte).getTime());
    if ('$lte' in condition) return values.some(v => new Date(v).getTime() <= new Date(condition.$lte).getTime());
    if ('$exists' in condition) return condition.$exists ? values.some(v => v !== undefined) : values.every(v => v === undefined);
  }
  return values.some(v => (Array.isArray(v) ? v.some(item => valuesEqual(item, condition)) : valuesEqual(v, condition)));
}

function matchesFilter(doc, filter = {}) {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$or') {
      if (!condition.some(part => matchesFilter(doc, part))) return false;
      continue;
    }
    const values = collectValues(doc, key.split('.'));
    if (!matchCondition(values, condition)) return false;
  }
  return true;
}

function readModels(data) {
  const make = collection => ({
    findOne: filter => queryHandle(collection.find(doc => matchesFilter(doc, filter)) || null),
    find: filter => queryHandle(collection.filter(doc => matchesFilter(doc, filter || {}))),
  });
  return {
    PlanInquiry: make([data.inquiryA, data.inquiryB]),
    Task: make([data.plan, data.task, data.otherTask]),
    Order: make(data.orders),
    User: make(data.users),
  };
}

test('context builder allows only public fields and excludes internal/financial/credential data', async () => {
  const data = fixtureData();
  const models = readModels(data);
  const config = testConfig();

  const planDraft = {
    channel: 'PLAN_CHAT', clientId: 'client-a', inquiryId: 'inquiry-a', planId: 'plan-1',
    sourceMessageId: 'msg-a3', latestClientMessageId: 'msg-a3',
  };
  const planResult = await contextBuilder.buildContext({ draft: planDraft, config, models });
  assert.equal(planResult.ok, true);
  const planJson = JSON.stringify(planResult.context);
  assert.match(planJson, /Gold Campaign/);
  assert.match(planJson, /Current plan question/);
  assert.match(planJson, /Earlier admin answer/);
  assert.doesNotMatch(planJson, /SECRET/);
  assert.doesNotMatch(planJson, /PAY_SECRET_REF|SECRET_ADMIN_NOTE|SECRET_MARGIN|SECRET_PASSWORD_HASH/);
  assert.doesNotMatch(planJson, /internalNotes|specialInstructions|commission|paymentReference|adminNotes|internalFinancials|assignedUsers|contentDraft|costBreakdown/);
  assert.doesNotMatch(planJson, /Other Client/);
  assert.doesNotMatch(planJson, /client-a@example\.invalid|9999999999/);
  assert.equal(planResult.context.conversation.plan.upiPrice, undefined);
  assert.equal(planResult.context.conversation.latestOrder.orderStatus, 'IN_PROGRESS');
  assert.equal(planResult.context.conversation.latestOrder.items[0].planTitle, 'Gold Campaign');

  const taskDraft = {
    channel: 'TASK_CHAT', clientId: 'client-a', taskId: 'task-1', planId: 'plan-1',
    sourceMessageId: 'msg-t2', latestClientMessageId: 'msg-t2',
  };
  const taskResult = await contextBuilder.buildContext({ draft: taskDraft, config, models });
  assert.equal(taskResult.ok, true);
  const taskJson = JSON.stringify(taskResult.context);
  assert.match(taskJson, /Viral Video Task/);
  assert.match(taskJson, /Second task question/);
  assert.doesNotMatch(taskJson, /SECRET/);
  assert.doesNotMatch(taskJson, /internalNotes|specialInstructions|commission|paymentReference|adminNotes|internalFinancials|assignedUsers|contentDraft|upiPrice/);
  assert.doesNotMatch(taskJson, /Other Client/);
  assert.equal(taskResult.context.conversation.task.milestones[0].name, 'Kickoff');
});

test('context builder enforces client ownership and detects admin replies and newer messages', async () => {
  const data = fixtureData();
  const models = readModels(data);
  const config = testConfig();

  const crossPlan = {
    channel: 'PLAN_CHAT', clientId: 'client-a', inquiryId: 'inquiry-b', planId: 'plan-1',
    sourceMessageId: 'msg-b1', latestClientMessageId: 'msg-b1',
  };
  const crossPlanResult = await contextBuilder.buildContext({ draft: crossPlan, config, models });
  assert.equal(crossPlanResult.ok, false);
  assert.equal(crossPlanResult.reason, 'OWNERSHIP_NOT_VERIFIED');

  const crossTask = {
    channel: 'TASK_CHAT', clientId: 'client-a', taskId: 'task-b', planId: 'plan-1',
    sourceMessageId: 'msg-tb', latestClientMessageId: 'msg-tb',
  };
  const crossTaskResult = await contextBuilder.buildContext({ draft: crossTask, config, models });
  assert.equal(crossTaskResult.ok, false);
  assert.equal(crossTaskResult.reason, 'OWNERSHIP_NOT_VERIFIED');

  // Assigned staff member from client A cannot read client B's assigned task.
  data.otherTask.assignedUsers = [{ userId: 'client-a' }];
  const assignedCross = await contextBuilder.buildContext({ draft: crossTask, config, models });
  assert.equal(assignedCross.ok, false);
  assert.equal(assignedCross.reason, 'OWNERSHIP_NOT_VERIFIED');

  const withAdminReply = clone(data);
  withAdminReply.inquiryA.messages.push({ _id: 'msg-a4', sender: 'ADMIN', senderId: 'admin-1', text: 'Manual reply', attachments: [], createdAt: new Date('2026-01-01T00:03:00.000Z') });
  const adminModels = readModels(withAdminReply);
  const stale = await contextBuilder.buildContext({
    draft: {
      channel: 'PLAN_CHAT', clientId: 'client-a', inquiryId: 'inquiry-a', planId: 'plan-1',
      sourceMessageId: 'msg-a3', latestClientMessageId: 'msg-a3',
    },
    config,
    models: adminModels,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'ADMIN_ALREADY_REPLIED');

  const newer = await contextBuilder.buildContext({
    draft: {
      channel: 'PLAN_CHAT', clientId: 'client-a', inquiryId: 'inquiry-a', planId: 'plan-1',
      sourceMessageId: 'msg-a1', latestClientMessageId: 'msg-a1',
    },
    config,
    models,
  });
  assert.equal(newer.ok, false);
  assert.equal(newer.reason, 'NEWER_CLIENT_MESSAGE');
});

test('context builder bounds message count and character budget', () => {
  const messages = Array.from({ length: 30 }, (_, index) => ({
    _id: `m-${index}`,
    sender: index % 2 === 0 ? 'CLIENT' : 'ADMIN',
    text: `Message ${index} ${'x'.repeat(400)}`,
    createdAt: new Date(2026, 0, 1, 0, index),
  }));
  const picked = contextBuilder.pickMessages(messages, 5, 1000);
  assert.ok(picked.length <= 5);
  assert.ok(picked.reduce((sum, item) => sum + item.text.length, 0) <= 1200);
  assert.match(picked[picked.length - 1].text, /^Message 29/);
});

// ---------------------------------------------------------------------------
// Foundations: permissions, notifications, feature-flag server start
// ---------------------------------------------------------------------------

test('permission foundation limits AI draft review to main admin by default', () => {
  assert.equal(checkPermission({ role: 'ADMIN', customRole: null }, 'canReviewAiDrafts'), true);
  assert.equal(checkPermission({ role: 'ADMIN', customRole: { permissions: { canReviewAiDrafts: false } } }, 'canReviewAiDrafts'), false);
  assert.equal(checkPermission({ role: 'ADMIN', customRole: { permissions: { canReviewAiDrafts: true } } }, 'canReviewAiDrafts'), true);
  assert.equal(checkPermission({ role: 'CLIENT', customRole: null }, 'canReviewAiDrafts'), false);
  const permissionPath = Role.schema.path('permissions.canReviewAiDrafts');
  assert.ok(permissionPath);
  assert.equal(permissionPath.options.default, false);
});

test('notification foundation adds admin-only AI_DRAFT_READY type and AI_DRAFT entity', () => {
  // Source-level assertion keeps this test offline without loading the
  // notification service's external email/push SDK dependencies.
  const source = readSource('src/services/notificationService.js');
  assert.match(source, /AI_DRAFT_READY: 'AI_DRAFT_READY'/);
  assert.match(source, /AI_DRAFT: 'AI_DRAFT'/);
  assert.match(source, /NOTIFICATION_TYPES\.AI_DRAFT_READY,\s*\]\);/);
  assert.match(source, /case ENTITY_TYPES\.AI_DRAFT: return entityId \? `\/ai-inbox\?draftId=\$\{entityId\}` : '\/ai-inbox';/);
});

test('server worker start is feature-flagged and disabled by default', () => {
  const source = readSource('src/server.js');
  assert.match(source, /if \(!config\.enabled \|\| !config\.apiKey\)/);
  assert.match(source, /startAiDraftWorkerJob\(\);/);
  const envExample = readSource('.env.example');
  assert.match(envExample, /AI_ASSISTANT_ENABLED=false/);
  assert.match(envExample, /OPENAI_API_KEY=\r?\n/);
  assert.match(envExample, /AI_ASSISTANT_MONTHLY_BUDGET_USD=20/);
});

// ---------------------------------------------------------------------------
// Existing manual chat regression contracts
// ---------------------------------------------------------------------------

test('existing Plan Chat and Task Chat behavior remains present and hooks are non-blocking', () => {
  const clientSource = readSource('src/routes/client.js');
  const adminSource = readSource('src/routes/admin.js');

  assert.match(clientSource, /router\.post\('\/tasks\/:taskId\/message'/);
  assert.match(clientSource, /return res\.status\(200\)\.json\(\{\s*success: true,\s*message: newMessage,\s*\}\);/);
  assert.match(clientSource, /router\.post\('\/plan-inquiries'/);
  assert.match(clientSource, /return res\.status\(isNew \? 201 : 200\)\.json\(\{ inquiry: formatPlanInquiry\(populated\) \}\);/);
  assert.match(clientSource, /const clientMessage = \(\) => \(\{\s*sender: 'CLIENT',\s*senderId: clientId,\s*text,/);
  assert.equal((clientSource.match(/notifyClientMessage\(\{/g) || []).length, 2);
  assert.match(clientSource, /\[AI ASSISTANT\] task chat enqueue hook error \(non-blocking\)/);
  assert.match(clientSource, /\[AI ASSISTANT\] plan chat enqueue hook error \(non-blocking\)/);

  assert.match(adminSource, /sender: 'ADMIN'/);
  assert.match(adminSource, /type: NOTIFICATION_TYPES\.PLAN_MESSAGE/);
  assert.match(adminSource, /pushNotificationService\.sendMessageNotification\(/);
  assert.equal((adminSource.match(/onAdminReply\(\{/g) || []).length, 2);
  assert.match(adminSource, /\[AI ASSISTANT\] task stale hook error \(non-blocking\)/);
  assert.match(adminSource, /\[AI ASSISTANT\] plan stale hook error \(non-blocking\)/);

  // Existing chat model schemas were not modified for Phase 1.
  const planInquirySource = readSource('src/models/PlanInquiry.js');
  const taskSource = readSource('src/models/Task.js');
  assert.doesNotMatch(planInquirySource, /AiDraft|AI_ASSISTANT|aiDraft/);
  assert.doesNotMatch(taskSource, /AiDraft|AI_ASSISTANT|aiDraft/);
});

test('all new and modified Phase 1 JavaScript files parse without execution', () => {
  const files = [
    'src/models/AiDraft.js',
    'src/models/AiBudgetLock.js',
    'src/services/ai/aiConfig.js',
    'src/services/ai/aiPricing.js',
    'src/services/ai/aiPromptBuilder.js',
    'src/services/ai/aiContextBuilder.js',
    'src/services/ai/aiOpenAIClient.js',
    'src/services/ai/aiDraftService.js',
    'src/services/notificationService.js',
    'src/middleware/permissions.js',
    'src/models/Role.js',
    'src/routes/client.js',
    'src/routes/admin.js',
    'src/server.js',
  ];
  for (const file of files) {
    assert.doesNotThrow(() => new vm.Script(readSource(file), { filename: file }), `syntax: ${file}`);
  }
});

