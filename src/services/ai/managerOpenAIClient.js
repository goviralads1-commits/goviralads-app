'use strict';

// Dedicated OpenAI Responses API client for Manager AI conversation + function
// tools. Kept separate from aiOpenAIClient.js so the client draft path stays
// strictly tool-free and unchanged.

const { calculateCostUsd, estimateInputTokensUpperBound } = require('./aiPricing');
const { AiOpenAIError } = require('./aiOpenAIClient');

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function toNonNegativeInt(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.floor(number);
}

function toProvidedTokenCount(value) {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return null;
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

function extractManagerOutput(data) {
  const texts = [];
  const toolCalls = [];
  let refusal = null;
  const output = Array.isArray(data?.output) ? data.output : [];
  for (const item of output) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'refusal' && typeof item.refusal === 'string') refusal = item.refusal;
    if (item.type === 'function_call') {
      toolCalls.push({
        callId: String(item.call_id || item.id || ''),
        name: typeof item.name === 'string' ? item.name : '',
        arguments: typeof item.arguments === 'string'
          ? item.arguments
          : JSON.stringify(item.arguments == null ? {} : item.arguments),
      });
      continue;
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
  if (texts.length === 0 && typeof data?.output_text === 'string') texts.push(data.output_text);
  return { text: texts.join('').trim(), toolCalls, refusal };
}

function normalizeUsage(dataUsage, { promptChars, outputText, pricing, minOutputTokens = 0 }) {
  const provided = dataUsage && typeof dataUsage === 'object' ? dataUsage : null;
  const providedInput = provided ? toProvidedTokenCount(provided.input_tokens ?? provided.inputTokens) : null;
  const providedOutput = provided ? toProvidedTokenCount(provided.output_tokens ?? provided.outputTokens) : null;
  const providedTotal = provided ? toProvidedTokenCount(provided.total_tokens ?? provided.totalTokens) : null;
  const providedCached = provided
    ? toProvidedTokenCount(provided.input_tokens_details?.cached_tokens ?? provided.cachedInputTokens)
    : null;

  const estimatedInput = estimateInputTokensUpperBound(promptChars);
  const outputTextLength = typeof outputText === 'string' ? outputText.length : 0;
  const estimatedOutput = Math.max(
    estimateInputTokensUpperBound(outputTextLength),
    Math.max(0, Number(minOutputTokens) || 0)
  );

  // Conservative accounting: a paid response must never look free. Missing,
  // invalid or zero input/output tokens are replaced by the corresponding
  // upper-bound estimate, and any substitution marks the usage as estimated.
  let usageEstimated = false;
  let inputTokens = providedInput;
  let outputTokens = providedOutput;
  if (inputTokens === null || inputTokens <= 0) {
    inputTokens = estimatedInput;
    usageEstimated = true;
  }
  if (outputTokens === null || (outputTokens <= 0 && outputTextLength > 0)) {
    outputTokens = estimatedOutput;
    usageEstimated = true;
  }

  const totalTokens = Math.max(
    inputTokens + outputTokens,
    providedTotal !== null ? providedTotal : 0
  );
  const usage = {
    inputTokens,
    outputTokens,
    totalTokens,
    cachedInputTokens: Math.min(inputTokens, Math.max(0, providedCached || 0)),
  };
  return {
    usage,
    usageEstimated,
    estimatedCostUsd: calculateCostUsd(usage, pricing),
  };
}

// Characters that influence billed input tokens: instructions, serialized
// conversation input, strict tool schemas and a fixed framing allowance.
function estimateManagerInputChars({ instructions, input, tools }) {
  const inputText = typeof input === 'string' ? input : JSON.stringify(input || []);
  const toolsText = Array.isArray(tools) && tools.length ? JSON.stringify(tools) : '';
  return String(instructions || '').length + inputText.length + toolsText.length + 128;
}

function buildManagerRequestBody({ config, instructions, input, tools, toolChoice }) {
  // Deliberately NO previous_response_id, NO conversation state storage and no
  // reasoning item replay; each request is self-contained with store:false.
  const body = {
    model: config.model,
    instructions,
    input,
    max_output_tokens: config.maxOutputTokens,
    store: false,
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = toolChoice || 'auto';
  }
  return body;
}

async function callManagerModel({
  config,
  instructions,
  input,
  tools = null,
  toolChoice = 'auto',
  pricing,
  fetchImpl = globalThis.fetch,
  sleep = defaultSleep,
  now = () => Date.now(),
}) {
  if (!config || config.enabled !== true) {
    throw new AiOpenAIError('AI_MANAGER_DISABLED', 'Manager AI is disabled by configuration', { retryable: false });
  }
  if (!String(config.apiKey || '').trim()) {
    throw new AiOpenAIError('OPENAI_API_KEY_MISSING', 'OpenAI API key is not configured', { retryable: false });
  }
  if (typeof fetchImpl !== 'function') {
    throw new AiOpenAIError('OPENAI_FETCH_UNAVAILABLE', 'Fetch implementation is unavailable', { retryable: false });
  }

  const body = JSON.stringify(buildManagerRequestBody({ config, instructions, input, tools, toolChoice }));
  const promptChars = estimateManagerInputChars({ instructions, input, tools });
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
      // The request reached the provider and may have been billed even though
      // the 200 body is unreadable: account for it at the conservative maximum.
      const conservative = normalizeUsage(null, {
        promptChars,
        outputText: '',
        pricing,
        minOutputTokens: config.maxOutputTokens,
      });
      throw new AiOpenAIError('OPENAI_INVALID_RESPONSE', 'OpenAI returned an unreadable response', {
        retryable: false,
        status: 200,
        requestId,
        usage: conservative.usage,
        estimatedCostUsd: conservative.estimatedCostUsd,
        usageEstimated: conservative.usageEstimated,
        aiMeta: {
          model: config.model,
          requestId,
          latencyMs: Math.max(0, now() - startedAt),
          finishReason: 'invalid_response',
        },
      });
    }

    const resolvedRequestId = requestId || data?.id || null;
    const finishReason = data?.status || 'completed';
    const { text, toolCalls, refusal } = extractManagerOutput(data);
    const metaBase = {
      model: data?.model || config.model,
      requestId: resolvedRequestId,
      latencyMs: Math.max(0, now() - startedAt),
      finishReason,
    };
    const outputForEstimate = text || (toolCalls.length > 0 ? JSON.stringify(toolCalls) : '');
    const failureMeta = (code, message) => {
      const cost = normalizeUsage(data?.usage, {
        promptChars,
        outputText: outputForEstimate,
        pricing,
        minOutputTokens: config.maxOutputTokens,
      });
      return new AiOpenAIError(code, message, {
        retryable: false,
        status: 200,
        requestId: resolvedRequestId,
        usage: cost.usage,
        estimatedCostUsd: cost.estimatedCostUsd,
        usageEstimated: cost.usageEstimated,
        aiMeta: metaBase,
      });
    };

    if (refusal) throw failureMeta('OPENAI_REFUSAL', 'OpenAI declined to answer this request');
    if (data?.status === 'incomplete' || data?.incomplete_details) {
      throw failureMeta('OPENAI_INCOMPLETE', 'OpenAI response was incomplete');
    }
    if (toolCalls.some(call => !call.callId || !call.name)) {
      throw failureMeta('OPENAI_INVALID_RESPONSE', 'OpenAI returned a malformed tool call');
    }
    if (!text && toolCalls.length === 0) {
      throw failureMeta('OPENAI_EMPTY_OUTPUT', 'OpenAI response contained no answer or tool call');
    }

    const normalized = normalizeUsage(data?.usage, { promptChars, outputText: outputForEstimate, pricing });
    return {
      text,
      toolCalls,
      usage: normalized.usage,
      usageEstimated: normalized.usageEstimated,
      estimatedCostUsd: normalized.estimatedCostUsd,
      aiMeta: metaBase,
    };
  }

  throw lastError || new AiOpenAIError('OPENAI_API_ERROR', 'OpenAI request failed', { retryable: false });
}

module.exports = {
  buildManagerRequestBody,
  estimateManagerInputChars,
  extractManagerOutput,
  normalizeUsage,
  callManagerModel,
};
