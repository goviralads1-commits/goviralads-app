'use strict';

const { getAiConfig, parseBooleanFlag } = require('./aiConfig');

// Manager AI is gated by its own opt-in flag (default false) so deploying this
// code can never activate it in production without explicit approval. Model,
// API key, timeouts and the daily/monthly hard caps are shared with the client
// AI foundation so both paths draw from the same protected budget.
const MANAGER_PROMPT_VERSION = 'v1';
// Manager AI may use a stricter cap than the shared client AI config but can
// never exceed the approved application ceilings ($1/day, $20/month).
const MANAGER_DAILY_BUDGET_HARD_CAP_USD = 1;
const MANAGER_MONTHLY_BUDGET_HARD_CAP_USD = 20;

function parseIntInRange(value, fallback, min, max) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function getManagerConfig(env = process.env || {}) {
  const base = getAiConfig(env);
  const enabled = parseBooleanFlag(env.AI_MANAGER_ENABLED);

  return {
    enabled,
    apiKey: base.apiKey,
    runnable: enabled && Boolean(base.apiKey),
    model: base.model,
    promptVersion: MANAGER_PROMPT_VERSION,
    responsesUrl: base.responsesUrl,
    timeoutMs: base.timeoutMs,
    maxRetries: base.maxRetries,
    maxOutputTokens: base.maxOutputTokens,
    retryBaseDelayMs: base.retryBaseDelayMs,
    staleLockMs: base.staleLockMs,
    // Never looser than the approved shared ceilings, even if env caps are missing/raised.
    dailyBudgetUsd: Math.min(base.dailyBudgetUsd, MANAGER_DAILY_BUDGET_HARD_CAP_USD),
    monthlyBudgetUsd: Math.min(base.monthlyBudgetUsd, MANAGER_MONTHLY_BUDGET_HARD_CAP_USD),
    maxToolRounds: parseIntInRange(env.AI_MANAGER_MAX_TOOL_ROUNDS, 3, 0, 5),
    maxHistoryMessages: parseIntInRange(env.AI_MANAGER_MAX_HISTORY_MESSAGES, base.maxContextMessages, 2, 40),
    maxMessageChars: parseIntInRange(env.AI_MANAGER_MAX_MESSAGE_CHARS, 2000, 100, 8000),
    maxConversations: parseIntInRange(env.AI_MANAGER_MAX_CONVERSATIONS, 30, 1, 100),
    requestsPerMinute: parseIntInRange(env.AI_MANAGER_REQUESTS_PER_MINUTE, 20, 1, 60),
    queryTimeout: 3000,
  };
}

module.exports = {
  MANAGER_PROMPT_VERSION,
  MANAGER_DAILY_BUDGET_HARD_CAP_USD,
  MANAGER_MONTHLY_BUDGET_HARD_CAP_USD,
  getManagerConfig,
};
