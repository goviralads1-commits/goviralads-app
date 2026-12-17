'use strict';

// Estimated USD prices per 1M tokens, verified against OpenAI's published
// Standard pricing (https://developers.openai.com/api/docs/pricing and
// https://developers.openai.com/api/docs/models/gpt-5.4-mini). Values are for
// standard, non-batch, short-context requests and can be overridden per
// deployment through backend environment variables.
const MODEL_PRICES_PER_1M = Object.freeze({
  'gpt-5.4-mini': { input: 0.75, output: 4.50, cachedInput: 0.075 },
  'gpt-5.4-nano': { input: 0.20, output: 1.25, cachedInput: 0.02 },
  'gpt-6-luna': { input: 0.10, output: 0.50, cachedInput: 0.01 },
  'gpt-6.1-terra': { input: 1.00, output: 5.00, cachedInput: 0.05 },
  'gpt-6.2-sol': { input: 2.00, output: 10.00, cachedInput: 0.10 },
  'gpt-6.3-astra': { input: 8.00, output: 40.00, cachedInput: 0.40 },
});

// Conservative fallback for an unrecognised model name so a typo cannot cause
// accidental under-budgeting.
const FALLBACK_PRICE_PER_1M = Object.freeze({ input: 2.00, output: 10.00, cachedInput: 0.20 });

function parseOverride(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function getModelPricing(model, env = process.env || {}) {
  const key = String(model || '').trim();
  const base = MODEL_PRICES_PER_1M[key] || FALLBACK_PRICE_PER_1M;
  const inputOverride = parseOverride(env.AI_ASSISTANT_INPUT_PRICE_PER_1M);
  const outputOverride = parseOverride(env.AI_ASSISTANT_OUTPUT_PRICE_PER_1M);
  const cachedOverride = parseOverride(env.AI_ASSISTANT_CACHED_INPUT_PRICE_PER_1M);
  const input = inputOverride === null ? base.input : inputOverride;
  const output = outputOverride === null ? base.output : outputOverride;
  const cachedInput = cachedOverride === null ? base.cachedInput : cachedOverride;
  return {
    model: key,
    knownModel: Object.prototype.hasOwnProperty.call(MODEL_PRICES_PER_1M, key),
    input,
    output,
    cachedInput,
  };
}

// Conservative token upper bound. JavaScript string length counts UTF-16 code
// units; worst-case byte-fallback tokenization maps at most 3 UTF-8 bytes per
// code unit, so 3 tokens per character plus a small fixed framing allowance is
// an upper bound for English, Hindi (Devanagari) and Hinglish input alike.
const MAX_TOKENS_PER_CHAR = 3;
const REQUEST_FRAMING_TOKEN_ALLOWANCE = 64;

function estimateInputTokensUpperBound(inputChars) {
  const chars = Number.isFinite(Number(inputChars)) ? Math.max(0, Number(inputChars)) : 0;
  return Math.ceil(chars * MAX_TOKENS_PER_CHAR) + REQUEST_FRAMING_TOKEN_ALLOWANCE;
}

function calculateCostUsd(usage = {}, pricing) {
  const inputTokens = Math.max(0, Number(usage.inputTokens) || 0);
  const outputTokens = Math.max(0, Number(usage.outputTokens) || 0);
  const cachedRaw = Math.max(0, Number(usage.cachedInputTokens) || 0);
  const cachedInputTokens = Math.min(inputTokens, cachedRaw);
  const uncachedInputTokens = inputTokens - cachedInputTokens;
  const cost =
    (uncachedInputTokens * pricing.input) / 1000000 +
    (cachedInputTokens * pricing.cachedInput) / 1000000 +
    (outputTokens * pricing.output) / 1000000;
  // Round up at micro-dollar precision so tiny costs are never silently zeroed.
  return Math.ceil(cost * 1000000) / 1000000;
}

function estimateMaxRequestCostUsd({ inputChars, maxOutputTokens, pricing }) {
  const inputTokens = estimateInputTokensUpperBound(inputChars);
  const outputTokens = Math.max(0, Number(maxOutputTokens) || 0);
  return calculateCostUsd({ inputTokens, outputTokens, cachedInputTokens: 0 }, pricing);
}

function sumUsageCost(usageRows = [], pricing) {
  return usageRows.reduce((total, usage) => total + calculateCostUsd(usage, pricing), 0);
}

module.exports = {
  MODEL_PRICES_PER_1M,
  FALLBACK_PRICE_PER_1M,
  MAX_TOKENS_PER_CHAR,
  REQUEST_FRAMING_TOKEN_ALLOWANCE,
  getModelPricing,
  estimateInputTokensUpperBound,
  calculateCostUsd,
  estimateMaxRequestCostUsd,
  sumUsageCost,
};
