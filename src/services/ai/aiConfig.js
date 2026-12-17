'use strict';

const DEFAULT_MODEL = 'gpt-5.4-mini';
const MONTHLY_BUDGET_HARD_CAP_USD = 20;

function parseBooleanFlag(value) {
  return String(value == null ? '' : value).trim().toLowerCase() === 'true';
}

function parseIntInRange(value, fallback, min, max) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseNumberInRange(value, fallback, min, max) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseNonNegativeMoney(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

/**
 * Reads AI Assistant configuration from environment variables on every call.
 * The assistant is opt-in: only the literal value "true" enables it, and no
 * background worker or API request can run without an API key.
 */
function getAiConfig(env = process.env || {}) {
  const enabled = parseBooleanFlag(env.AI_ASSISTANT_ENABLED);
  const apiKey = String(env.OPENAI_API_KEY || '').trim();
  const model = String(env.OPENAI_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const promptVersion = String(env.AI_ASSISTANT_PROMPT_VERSION || 'v1').trim() || 'v1';

  const timeoutMs = parseIntInRange(env.OPENAI_TIMEOUT_MS, 45000, 5000, 120000);
  const maxRetries = parseIntInRange(env.OPENAI_MAX_RETRIES, 2, 0, 4);
  const maxOutputTokens = parseIntInRange(env.OPENAI_MAX_OUTPUT_TOKENS, 600, 64, 2000);
  const retryBaseDelayMs = parseIntInRange(env.OPENAI_RETRY_BASE_DELAY_MS, 500, 0, 10000);
  const generationDelayMs = parseIntInRange(env.AI_ASSISTANT_GENERATION_DELAY_MS, 20000, 0, 120000);
  const contextRetentionDays = parseIntInRange(env.AI_ASSISTANT_CONTEXT_RETENTION_DAYS, 180, 0, 3650);
  const monthlyBudgetRequested = parseNonNegativeMoney(env.AI_ASSISTANT_MONTHLY_BUDGET_USD, MONTHLY_BUDGET_HARD_CAP_USD);
  // Approved Phase 1 hard ceiling: environment may lower the cap, never raise it.
  const monthlyBudgetUsd = Math.min(monthlyBudgetRequested, MONTHLY_BUDGET_HARD_CAP_USD);
  const dailyBudgetUsd = Math.min(
    parseNonNegativeMoney(env.AI_ASSISTANT_DAILY_BUDGET_USD, 2),
    monthlyBudgetUsd
  );

  return {
    enabled,
    apiKey,
    runnable: enabled && Boolean(apiKey),
    model,
    promptVersion,
    responsesUrl: 'https://api.openai.com/v1/responses',
    timeoutMs,
    maxRetries,
    maxOutputTokens,
    retryBaseDelayMs,
    staleLockMs: Math.max(120000, timeoutMs * (maxRetries + 1) + 60000),
    maxContextMessages: parseIntInRange(env.AI_ASSISTANT_MAX_CONTEXT_MESSAGES, 20, 2, 60),
    maxContextChars: parseIntInRange(env.AI_ASSISTANT_MAX_CONTEXT_CHARS, 12000, 1000, 60000),
    generationDelayMs,
    maxDraftsPerClientPerDay: parseIntInRange(env.AI_ASSISTANT_MAX_DRAFTS_PER_CLIENT_PER_DAY, 50, 1, 500),
    dailyBudgetUsd,
    monthlyBudgetUsd,
    contextRetentionDays,
    maxJobAttempts: parseIntInRange(env.AI_ASSISTANT_MAX_JOB_ATTEMPTS, 2, 1, 5),
    workerIntervalMs: parseIntInRange(env.AI_ASSISTANT_WORKER_INTERVAL_MS, 15000, 5000, 300000),
    maxJobsPerRun: parseIntInRange(env.AI_ASSISTANT_MAX_JOBS_PER_RUN, 5, 1, 50),
  };
}

module.exports = {
  DEFAULT_MODEL,
  MONTHLY_BUDGET_HARD_CAP_USD,
  getAiConfig,
  parseBooleanFlag,
};
