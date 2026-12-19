'use strict';

const { calculateCostUsd, estimateInputTokensUpperBound } = require('./aiPricing');
const { validateModelOutput } = require('./aiPromptBuilder');

class AiOpenAIError extends Error {
  constructor(code, message, options = {}) {
    super(message);
    this.name = 'AiOpenAIError';
    this.code = code;
    this.retryable = Boolean(options.retryable);
    this.status = options.status || null;
    this.requestId = options.requestId || null;
    this.usage = options.usage || null;
    this.estimatedCostUsd = options.estimatedCostUsd || 0;
    this.usageEstimated = Boolean(options.usageEstimated);
    this.aiMeta = options.aiMeta || null;
    // Additive, diagnostics-only fields. Existing callers that do not provide
    // them keep their exact previous behaviour.
    this.providerErrorType = options.providerErrorType || null;
    this.providerErrorCode = options.providerErrorCode || null;
    this.providerErrorParam = options.providerErrorParam || null;
    this.providerErrorMessage = options.providerErrorMessage || null;
    this.failureKind = options.failureKind || null;
    this.unbilled = Boolean(options.unbilled);
    this.timeoutMs = options.timeoutMs ?? null;
    this.networkError = options.networkError || null;
    this.attempts = options.attempts ?? null;
    this.incompleteReason = options.incompleteReason || null;
  }
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toNonNegativeInt(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.floor(number);
}

function readHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  return headers[name] || headers[name.toLowerCase()] || null;
}

async function safeReadResponse(response) {
  try {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      return { rawText: text.slice(0, 500) };
    }
  } catch (error) {
    return null;
  }
}

function providerErrorMessage(data, status) {
  const message = data?.error?.message || data?.message || data?.rawText || `OpenAI request failed with status ${status}`;
  return String(message).replace(/\s+/g, ' ').trim().slice(0, 300);
}

function extractOutputText(data) {
  const texts = [];
  let refusal = null;
  const output = Array.isArray(data?.output) ? data.output : [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'refusal' && typeof item.refusal === 'string') {
      refusal = item.refusal;
    }
    if (!Array.isArray(item.content)) continue;
    for (const content of item.content) {
      if (!content || typeof content !== 'object') continue;
      if (content.type === 'output_text' && typeof content.text === 'string') {
        texts.push(content.text);
      } else if (content.type === 'refusal' && typeof content.refusal === 'string') {
        refusal = content.refusal;
      }
    }
  }
  if (texts.length === 0 && typeof data?.output_text === 'string') {
    texts.push(data.output_text);
  }
  return { text: texts.join('').trim(), refusal };
}

function normalizeUsage(dataUsage, { promptChars, outputText, pricing }) {
  const provided = dataUsage && typeof dataUsage === 'object';
  if (provided) {
    const inputTokens = toNonNegativeInt(dataUsage.input_tokens ?? dataUsage.inputTokens);
    const outputTokens = toNonNegativeInt(dataUsage.output_tokens ?? dataUsage.outputTokens);
    const cachedInputTokens = toNonNegativeInt(
      dataUsage.input_tokens_details?.cached_tokens ?? dataUsage.cachedInputTokens
    );
    const totalTokens = toNonNegativeInt(dataUsage.total_tokens ?? dataUsage.totalTokens) || inputTokens + outputTokens;
    if (inputTokens > 0 || outputTokens > 0 || totalTokens > 0) {
      const usage = {
        inputTokens,
        outputTokens,
        totalTokens: Math.max(totalTokens, inputTokens + outputTokens),
        cachedInputTokens: Math.min(inputTokens, cachedInputTokens),
      };
      return {
        usage,
        usageEstimated: false,
        estimatedCostUsd: calculateCostUsd(usage, pricing),
      };
    }
  }
  // Provider omitted usage: keep budget accounting conservative rather than
  // treating a paid request as free.
  const inputTokens = estimateInputTokensUpperBound(promptChars);
  const outputTokens = estimateInputTokensUpperBound(outputText.length);
  const usage = {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    cachedInputTokens: 0,
  };
  return {
    usage,
    usageEstimated: true,
    estimatedCostUsd: calculateCostUsd(usage, pricing),
  };
}

// Total characters that influence billed input tokens: prompt instructions,
// serialized context, strict JSON schema and a fixed framing allowance.
function estimatePromptChars(template, input) {
  const instructions = String(template?.instructions || '');
  const body = String(input || '');
  let schemaChars = 0;
  try {
    schemaChars = JSON.stringify(template?.outputSchema || {}).length;
  } catch (error) {
    schemaChars = 0;
  }
  const schemaNameChars = String(template?.schemaName || '').length;
  return instructions.length + body.length + schemaChars + schemaNameChars + 256;
}

function buildRequestBody({ config, template, input }) {
  // Deliberately NO tools, function calling, previous_response_id, RAG or store.
  return {
    model: config.model,
    instructions: template.instructions,
    input,
    max_output_tokens: config.maxOutputTokens,
    store: false,
    text: {
      format: {
        type: 'json_schema',
        name: template.schemaName,
        strict: true,
        schema: template.outputSchema,
      },
    },
  };
}

/**
 * Calls the OpenAI Responses API through a backend-only raw HTTPS request.
 * Tests inject fetchImpl/sleep; production uses native fetch and no SDK.
 */
async function generateDraft({
  config,
  template,
  context,
  pricing,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  now = () => Date.now(),
}) {
  // Defense in depth: even a direct caller cannot reach OpenAI unless the
  // assistant is explicitly enabled and a non-empty API key is configured.
  if (!config || config.enabled !== true) {
    throw new AiOpenAIError('AI_DISABLED', 'AI assistant is disabled by configuration', { retryable: false });
  }
  if (!String(config.apiKey || '').trim()) {
    throw new AiOpenAIError('OPENAI_API_KEY_MISSING', 'OpenAI API key is not configured', { retryable: false });
  }
  if (typeof fetchImpl !== 'function') {
    throw new AiOpenAIError('OPENAI_FETCH_UNAVAILABLE', 'Fetch implementation is unavailable', { retryable: false });
  }
  const input = template.buildInput(context);
  const body = JSON.stringify(buildRequestBody({ config, template, input }));
  const promptChars = estimatePromptChars(template, input);
  const maxAttempts = Math.max(1, Number(config.maxRetries || 0) + 1);
  const startedAt = now();

  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs);
    let response;
    try {
      response = await fetchImpl(config.responsesUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body,
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      const aborted = error?.name === 'AbortError' || controller.signal.aborted;
      lastError = new AiOpenAIError(
        aborted ? 'OPENAI_TIMEOUT' : 'OPENAI_NETWORK_ERROR',
        aborted ? 'OpenAI request timed out' : 'OpenAI network request failed',
        { retryable: true }
      );
      if (attempt + 1 < maxAttempts) {
        await sleep(Math.min(5000, config.retryBaseDelayMs * (2 ** attempt)));
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }

    const requestId = readHeader(response.headers, 'x-request-id');
    if (!response.ok) {
      const errorData = await safeReadResponse(response);
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      const code = response.status === 429
        ? 'OPENAI_RATE_LIMITED'
        : (response.status === 401 || response.status === 403)
          ? 'OPENAI_AUTH_ERROR'
          : 'OPENAI_API_ERROR';
      lastError = new AiOpenAIError(code, providerErrorMessage(errorData, response.status), {
        retryable,
        status: response.status,
        requestId,
      });
      if (retryable && attempt + 1 < maxAttempts) {
        await sleep(Math.min(5000, config.retryBaseDelayMs * (2 ** attempt)));
        continue;
      }
      throw lastError;
    }

    let data;
    try {
      data = await response.json();
    } catch (error) {
      throw new AiOpenAIError('OPENAI_INVALID_RESPONSE', 'OpenAI returned an unreadable response', {
        retryable: false,
        requestId,
      });
    }

    const resolvedRequestId = requestId || data?.id || null;
    const finishReason = data?.status || 'completed';
    const { text, refusal } = extractOutputText(data);
    const metaBase = {
      model: data?.model || config.model,
      requestId: resolvedRequestId,
      latencyMs: Math.max(0, now() - startedAt),
      finishReason,
    };

    if (refusal) {
      const cost = normalizeUsage(data?.usage, { promptChars, outputText: '', pricing });
      throw new AiOpenAIError('OPENAI_REFUSAL', 'OpenAI declined to produce a draft', {
        retryable: false,
        requestId: resolvedRequestId,
        usage: cost.usage,
        estimatedCostUsd: cost.estimatedCostUsd,
        usageEstimated: cost.usageEstimated,
        aiMeta: metaBase,
      });
    }
    if (data?.status === 'incomplete' || data?.incomplete_details) {
      const cost = normalizeUsage(data?.usage, { promptChars, outputText: text, pricing });
      throw new AiOpenAIError('OPENAI_INCOMPLETE', 'OpenAI response was incomplete', {
        retryable: false,
        requestId: resolvedRequestId,
        usage: cost.usage,
        estimatedCostUsd: cost.estimatedCostUsd,
        usageEstimated: cost.usageEstimated,
        aiMeta: metaBase,
      });
    }
    if (!text) {
      const cost = normalizeUsage(data?.usage, { promptChars, outputText: '', pricing });
      throw new AiOpenAIError('OPENAI_EMPTY_OUTPUT', 'OpenAI response contained no draft text', {
        retryable: false,
        requestId: resolvedRequestId,
        usage: cost.usage,
        estimatedCostUsd: cost.estimatedCostUsd,
        usageEstimated: cost.usageEstimated,
        aiMeta: metaBase,
      });
    }

    const normalized = normalizeUsage(data?.usage, { promptChars, outputText: text, pricing });

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new AiOpenAIError('OPENAI_INVALID_JSON', 'OpenAI response was not valid JSON', {
        retryable: false,
        requestId: resolvedRequestId,
        usage: normalized.usage,
        estimatedCostUsd: normalized.estimatedCostUsd,
        usageEstimated: normalized.usageEstimated,
        aiMeta: metaBase,
      });
    }

    let output;
    try {
      output = validateModelOutput(parsed);
    } catch (validationError) {
      // The API call was still billed; attach usage so the service can record
      // spend even though the draft is rejected.
      throw new AiOpenAIError(validationError.code || 'AI_OUTPUT_INVALID', validationError.message, {
        retryable: false,
        requestId: resolvedRequestId,
        usage: normalized.usage,
        estimatedCostUsd: normalized.estimatedCostUsd,
        usageEstimated: normalized.usageEstimated,
        aiMeta: metaBase,
      });
    }

    return {
      output,
      usage: normalized.usage,
      usageEstimated: normalized.usageEstimated,
      estimatedCostUsd: normalized.estimatedCostUsd,
      aiMeta: metaBase,
    };
  }

  throw lastError || new AiOpenAIError('OPENAI_API_ERROR', 'OpenAI request failed', { retryable: false });
}

module.exports = {
  AiOpenAIError,
  buildRequestBody,
  estimatePromptChars,
  extractOutputText,
  normalizeUsage,
  generateDraft,
};
