'use strict';

const { detectLanguageStyle } = require('./aiPromptBuilder');

// Explicit allowlists. Anything not listed here is never copied into an AI
// context snapshot or sent to OpenAI. In particular internalNotes,
// specialInstructions, commissions, cost breakdowns, payment references,
// internal financials, credentials, staff assignments and other clients' data
// are excluded by construction.
const PUBLIC_PLAN_FIELDS = Object.freeze([
  'title',
  'description',
  'estimatedResults',
  'campaignDurationDays',
  'allInclusive',
  'serviceConditions',
  'shortfallPolicy',
  'publicNotes',
  'planIncluded',
  'planExcluded',
  'planRevisions',
  'deliveryDuration',
  'progressMode',
  'progressTarget',
]);

const PUBLIC_TASK_FIELDS = Object.freeze([
  'title',
  'description',
  'status',
  'progress',
  'progressTarget',
  'showProgressDetails',
  'deadline',
  'deliveryDuration',
  'publicNotes',
  'planIncluded',
  'planExcluded',
  'planRevisions',
  'estimatedResults',
  'campaignDurationDays',
  'allInclusive',
  'serviceConditions',
  'shortfallPolicy',
  'milestones',
  'clientContentSubmitted',
  'requireClientContent',
  'finalDeliveredAt',
]);

function toId(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
}

function sameId(left, right) {
  const a = toId(left);
  const b = toId(right);
  return Boolean(a && b && a === b);
}

function cleanText(value, maxLength = 2000) {
  if (value === undefined || value === null) return '';
  return String(value)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function cleanStringArray(value, maxItems = 20, maxLength = 400) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, maxItems)
    .map(item => cleanText(item, maxLength))
    .filter(Boolean);
}

function toIso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toFiniteNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function pickPlan(plan) {
  if (!plan) return null;
  const dto = {
    title: cleanText(plan.title, 200),
    description: cleanText(plan.description, 2000),
    estimatedResults: cleanText(plan.estimatedResults, 1000),
    campaignDurationDays: toFiniteNumber(plan.campaignDurationDays),
    allInclusive: typeof plan.allInclusive === 'boolean' ? plan.allInclusive : null,
    serviceConditions: cleanText(plan.serviceConditions, 1200),
    shortfallPolicy: cleanText(plan.shortfallPolicy, 1200),
    publicNotes: cleanText(plan.publicNotes, 1000),
    planIncluded: cleanStringArray(plan.planIncluded, 20, 300),
    planExcluded: cleanStringArray(plan.planExcluded, 20, 300),
    planRevisions: toFiniteNumber(plan.planRevisions),
    deliveryDuration: toFiniteNumber(plan.deliveryDuration),
    progressMode: plan.progressMode === 'MANUAL' ? 'MANUAL' : (plan.progressMode === 'AUTO' ? 'AUTO' : null),
    progressTarget: toFiniteNumber(plan.progressTarget),
  };
  // Keep the allowlist visible at the boundary.
  return Object.fromEntries(PUBLIC_PLAN_FIELDS.map(field => [field, dto[field]]));
}

function pickTask(task) {
  if (!task) return null;
  const milestones = Array.isArray(task.milestones)
    ? task.milestones.slice(0, 30).map(item => ({
      name: cleanText(item?.name, 160),
      percentage: toFiniteNumber(item?.percentage),
      reached: Boolean(item?.reached),
      reachedAt: toIso(item?.reachedAt),
    })).filter(item => item.name)
    : [];
  const dto = {
    title: cleanText(task.title, 200),
    description: cleanText(task.description, 2000),
    status: cleanText(task.status, 40),
    progress: toFiniteNumber(task.progress),
    progressTarget: toFiniteNumber(task.progressTarget),
    showProgressDetails: Boolean(task.showProgressDetails),
    deadline: toIso(task.deadline),
    deliveryDuration: toFiniteNumber(task.deliveryDuration),
    publicNotes: cleanText(task.publicNotes, 1000),
    planIncluded: cleanStringArray(task.planIncluded, 20, 300),
    planExcluded: cleanStringArray(task.planExcluded, 20, 300),
    planRevisions: toFiniteNumber(task.planRevisions),
    estimatedResults: cleanText(task.estimatedResults, 1000),
    campaignDurationDays: toFiniteNumber(task.campaignDurationDays),
    allInclusive: typeof task.allInclusive === 'boolean' ? task.allInclusive : null,
    serviceConditions: cleanText(task.serviceConditions, 1200),
    shortfallPolicy: cleanText(task.shortfallPolicy, 1200),
    milestones,
    clientContentSubmitted: Boolean(task.clientContentSubmitted),
    requireClientContent: Boolean(task.requireClientContent),
    finalDeliveredAt: toIso(task.finalDeliveredAt),
  };
  return Object.fromEntries(PUBLIC_TASK_FIELDS.map(field => [field, dto[field]]));
}

function pickOrder(order) {
  if (!order) return null;
  return {
    orderStatus: cleanText(order.orderStatus, 40) || null,
    paymentStatus: cleanText(order.paymentStatus, 40) || null,
    items: Array.isArray(order.items)
      ? order.items.slice(0, 10).map(item => ({
        planTitle: cleanText(item?.planTitle, 160),
        quantity: toFiniteNumber(item?.quantity),
      })).filter(item => item.planTitle)
      : [],
    createdAt: toIso(order.createdAt),
  };
}

function pickClient(user, latestText) {
  const name = cleanText(user?.profile?.name, 120) || 'Client';
  const preferred = ['en', 'hi', 'hinglish'].includes(user?.profile?.language)
    ? user.profile.language
    : null;
  return {
    name,
    preferredLanguage: preferred,
    languageHint: detectLanguageStyle(latestText),
  };
}

function pickMessages(messages, maxMessages, maxChars) {
  const list = Array.isArray(messages) ? messages : [];
  const candidates = list.slice(-maxMessages).map(message => ({
    sender: message?.sender === 'ADMIN' ? 'ADMIN' : 'CLIENT',
    text: cleanText(message?.text, 2000) || '[Attachment]',
    createdAt: toIso(message?.createdAt),
  }));
  if (candidates.length === 0) return [];

  // Keep newest messages first until the configured character budget is used,
  // then restore chronological order. The newest client message is always kept.
  const kept = [];
  let used = 0;
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = candidates[index];
    const cost = candidate.text.length + 40;
    if (kept.length > 0 && used + cost > maxChars) continue;
    const remaining = Math.max(0, maxChars - used - 40);
    const text = candidate.text.slice(0, Math.max(1, remaining));
    kept.push({ ...candidate, text });
    used += cost;
    if (used >= maxChars) break;
  }
  return kept.reverse();
}

async function execQuery(query, sort = null) {
  if (!query) return null;
  let current = query;
  if (sort && typeof current.sort === 'function') {
    current = current.sort(sort);
  }
  if (typeof current.exec === 'function') {
    return current.exec();
  }
  return current;
}

function getDefaultModels() {
  const { PlanInquiry } = require('../../models/PlanInquiry');
  const { Task } = require('../../models/Task');
  const { Order } = require('../../models/Order');
  const User = require('../../models/User');
  return { PlanInquiry, Task, Order, User };
}

function resolveModels(models) {
  return models || getDefaultModels();
}

async function loadConversation({ draft, models }) {
  if (draft.channel === 'PLAN_CHAT') {
    if (!draft.inquiryId || !draft.clientId) return null;
    return execQuery(models.PlanInquiry.findOne({
      _id: draft.inquiryId,
      clientId: draft.clientId,
    }));
  }
  if (draft.channel === 'TASK_CHAT') {
    if (!draft.taskId || !draft.clientId) return null;
    return execQuery(models.Task.findOne({
      _id: draft.taskId,
      clientId: draft.clientId,
    }));
  }
  return null;
}

/**
 * Lightweight ownership/staleness check used both before and after generation.
 * Returns state rather than writing anything.
 */
async function checkConversationState({ draft, expectedLatestClientMessageId = null, models = null }) {
  const resolved = resolveModels(models);
  const conversation = await loadConversation({ draft, models: resolved });
  if (!conversation) {
    return { ok: false, state: 'OWNERSHIP_NOT_VERIFIED', latestMessageId: null };
  }
  const messages = Array.isArray(conversation.messages) ? conversation.messages : [];
  if (messages.length === 0) {
    return { ok: false, state: 'EMPTY_CONVERSATION', latestMessageId: null };
  }
  const latest = messages[messages.length - 1];
  const latestMessageId = toId(latest?._id);
  if (latest?.sender === 'ADMIN') {
    return { ok: false, state: 'ADMIN_ALREADY_REPLIED', latestMessageId };
  }
  if (latest?.sender !== 'CLIENT') {
    return { ok: false, state: 'CONVERSATION_INVALID', latestMessageId };
  }
  if (expectedLatestClientMessageId && !sameId(latestMessageId, expectedLatestClientMessageId)) {
    return { ok: false, state: 'NEWER_CLIENT_MESSAGE', latestMessageId };
  }
  if (draft.sourceMessageId) {
    const hasSource = messages.some(message => sameId(message?._id, draft.sourceMessageId));
    if (!hasSource) {
      return { ok: false, state: 'SOURCE_MESSAGE_NOT_FOUND', latestMessageId };
    }
  }
  return { ok: true, state: 'AWAITING_REPLY', latestMessageId, messages };
}

async function buildPlanChatContext({ draft, config, models = null }) {
  const resolved = resolveModels(models);
  const state = await checkConversationState({
    draft,
    expectedLatestClientMessageId: draft.latestClientMessageId,
    models: resolved,
  });
  if (!state.ok) return { ok: false, reason: state.state };

  const latest = state.messages[state.messages.length - 1];
  const latestText = cleanText(latest?.text, 2000);

  const client = await execQuery(resolved.User.findOne({
    _id: draft.clientId,
    role: 'CLIENT',
    isDeleted: { $ne: true },
  }));
  if (!client) return { ok: false, reason: 'OWNERSHIP_NOT_VERIFIED' };

  const plan = await execQuery(resolved.Task.findOne({
    _id: draft.planId,
    isListedInPlans: true,
    clientId: null,
  }));
  if (!plan) return { ok: false, reason: 'PLAN_NOT_FOUND' };

  const order = await execQuery(resolved.Order.findOne({
    clientId: draft.clientId,
    'items.planId': plan._id || draft.planId,
  }), { createdAt: -1 });

  const recentMessages = pickMessages(
    state.messages,
    config.maxContextMessages,
    config.maxContextChars
  );
  const context = {
    channel: 'PLAN_CHAT',
    client: pickClient(client, latestText),
    conversation: {
      plan: pickPlan(plan),
      latestOrder: pickOrder(order),
    },
    recentMessages,
    latestClientMessage: {
      text: latestText,
      createdAt: toIso(latest?.createdAt),
      messageId: toId(latest?._id),
    },
  };
  return { ok: true, context };
}

async function buildTaskChatContext({ draft, config, models = null }) {
  const resolved = resolveModels(models);
  const state = await checkConversationState({
    draft,
    expectedLatestClientMessageId: draft.latestClientMessageId,
    models: resolved,
  });
  if (!state.ok) return { ok: false, reason: state.state };

  const latest = state.messages[state.messages.length - 1];
  const latestText = cleanText(latest?.text, 2000);

  // The conversation was loaded with {_id: taskId, clientId: draft.clientId},
  // so an assigned team member can only reach this owning client's task data.
  const task = await execQuery(resolved.Task.findOne({
    _id: draft.taskId,
    clientId: draft.clientId,
  }));
  if (!task) return { ok: false, reason: 'OWNERSHIP_NOT_VERIFIED' };

  const client = await execQuery(resolved.User.findOne({
    _id: draft.clientId,
    role: 'CLIENT',
    isDeleted: { $ne: true },
  }));
  if (!client) return { ok: false, reason: 'OWNERSHIP_NOT_VERIFIED' };

  let plan = null;
  if (task.planId) {
    plan = await execQuery(resolved.Task.findOne({
      _id: task.planId,
      isListedInPlans: true,
      clientId: null,
    }));
  }

  let order = null;
  if (task.orderId) {
    order = await execQuery(resolved.Order.findOne({
      _id: task.orderId,
      clientId: draft.clientId,
    }));
  }

  const recentMessages = pickMessages(
    state.messages,
    config.maxContextMessages,
    config.maxContextChars
  );
  const context = {
    channel: 'TASK_CHAT',
    client: pickClient(client, latestText),
    conversation: {
      task: pickTask(task),
      plan: pickPlan(plan),
      latestOrder: pickOrder(order),
    },
    recentMessages,
    latestClientMessage: {
      text: latestText,
      createdAt: toIso(latest?.createdAt),
      messageId: toId(latest?._id),
    },
  };
  return { ok: true, context };
}

async function buildContext({ draft, config, models = null }) {
  if (draft.channel === 'PLAN_CHAT') return buildPlanChatContext({ draft, config, models });
  if (draft.channel === 'TASK_CHAT') return buildTaskChatContext({ draft, config, models });
  return { ok: false, reason: 'UNSUPPORTED_CHANNEL' };
}

module.exports = {
  PUBLIC_PLAN_FIELDS,
  PUBLIC_TASK_FIELDS,
  cleanText,
  cleanStringArray,
  pickPlan,
  pickTask,
  pickOrder,
  pickClient,
  pickMessages,
  checkConversationState,
  buildPlanChatContext,
  buildTaskChatContext,
  buildContext,
};

