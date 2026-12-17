'use strict';

// =============================================================================
// AI Draft Review Service (Phase 2)
//
// Main Admin-only review workflow for AI-generated chat drafts:
//   - list / filter / paginate pending and historical drafts
//   - safe, scoped detail (context snapshot + live conversation history)
//   - approve / edit-and-approve / reject with atomic status transitions
//   - exactly-once client reply delivery through the existing Plan Chat /
//     Task Chat message mechanism + existing notification + push services
//   - delivery retry recovery without duplicating the client message
//   - permanent audit trail (original text, every edited version, reviewer)
//
// All review actions are validated server-side. Callers (routes) are
// responsible for strict Main Admin authorization; this service never trusts
// client/conversation identifiers from request bodies and always derives them
// from the stored draft document.
// =============================================================================

const crypto = require('crypto');
const mongoose = require('mongoose');
const { AiDraft, AI_DRAFT_STATUS } = require('../../models/AiDraft');
const { PlanInquiry } = require('../../models/PlanInquiry');
const { Task } = require('../../models/Task');
const User = require('../../models/User');
const Notification = require('../../models/Notification');
const notificationService = require('../notificationService');
const pushNotificationService = require('../pushNotificationService');
const aiContextBuilder = require('./aiContextBuilder');

const { cleanText, pickMessages, pickPlan, pickTask, pickOrder } = aiContextBuilder;
const { NOTIFICATION_TYPES, ENTITY_TYPES } = notificationService;

const PLAN_CHAT = 'PLAN_CHAT';
const TASK_CHAT = 'TASK_CHAT';
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const MAX_REPLY_CHARS = 2000; // matches PlanInquiry/Task message text maxlength
const MAX_NOTE_CHARS = 2000;
// An approval that crashed between the atomic claim (APPROVED/EDITED_APPROVED)
// and delivery is left without a failure record. Retry recovery is allowed once
// the claim has been idle for this long; deterministic delivery ids make the
// recovery exactly-once.
const STUCK_APPROVED_RETRY_AFTER_MS = 60 * 1000;

class AiReviewError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = 'AiReviewError';
    this.isAiReviewError = true;
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function reviewError(status, code, message, details = {}) {
  return new AiReviewError(status, code, message, details);
}

function deliveryFailure(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function toIdString(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object' && value._id) return String(value._id);
  return String(value);
}

function toPlain(value) {
  if (!value) return value;
  if (typeof value.toObject === 'function') return value.toObject();
  return value;
}

function toIso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function requireObjectId(value, fieldName) {
  const raw = typeof value === 'string' ? value.trim() : String(value || '');
  if (!mongoose.Types.ObjectId.isValid(raw)) {
    throw reviewError(400, 'INVALID_ID', `Invalid ${fieldName}`);
  }
  return raw;
}

function deterministicObjectId(seed) {
  const hex = crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 24);
  return new mongoose.Types.ObjectId(hex);
}

function deliveryIdsFor(draftId) {
  const base = String(draftId);
  return {
    messageId: deterministicObjectId(`${base}:channel-message`),
    notificationId: deterministicObjectId(`${base}:client-notification`),
  };
}

function normalizeOptionalText(value, fieldName, maxLength = MAX_NOTE_CHARS) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw reviewError(400, `INVALID_${fieldName.toUpperCase()}`, `${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLength) {
    throw reviewError(400, `INVALID_${fieldName.toUpperCase()}`, `${fieldName} too long (max ${maxLength} characters)`);
  }
  return trimmed;
}

function parseDateBoundary(value, boundary) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw reviewError(400, 'INVALID_DATE', `Invalid ${boundary} date`);
  }
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const date = new Date(`${trimmed}T${boundary === 'from' ? '00:00:00.000' : '23:59:59.999'}Z`);
    if (Number.isNaN(date.getTime())) {
      throw reviewError(400, 'INVALID_DATE', `Invalid ${boundary} date`);
    }
    return date;
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw reviewError(400, 'INVALID_DATE', `Invalid ${boundary} date`);
  }
  return date;
}

function parsePage(value) {
  if (value === undefined || value === null || value === '') return 1;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1) {
    throw reviewError(400, 'INVALID_PAGE', 'page must be a positive integer');
  }
  return num;
}

function parseLimit(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_LIST_LIMIT;
  const num = Number(value);
  if (!Number.isInteger(num) || num < 1) {
    throw reviewError(400, 'INVALID_LIMIT', 'limit must be a positive integer');
  }
  return Math.min(MAX_LIST_LIMIT, num);
}

function normalizeStatusFilter(value) {
  if (value === undefined || value === null || value === '') return AI_DRAFT_STATUS.PENDING_REVIEW;
  const status = String(value).trim();
  if (status.toUpperCase() === 'ALL') return null;
  if (!Object.values(AI_DRAFT_STATUS).includes(status)) {
    throw reviewError(400, 'INVALID_STATUS', 'Invalid draft status filter');
  }
  return status;
}

function normalizeChannelFilter(value) {
  if (value === undefined || value === null || value === '') return null;
  const channel = String(value).trim();
  if (channel.toUpperCase() === 'ALL') return null;
  if (channel !== PLAN_CHAT && channel !== TASK_CHAT) {
    throw reviewError(400, 'INVALID_CHANNEL', 'Invalid draft channel filter');
  }
  return channel;
}

function sanitizeContextSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return null;
  const rawConversation = snapshot.conversation && typeof snapshot.conversation === 'object'
    ? snapshot.conversation
    : {};
  const conversation = {};
  if (rawConversation.plan) conversation.plan = pickPlan(rawConversation.plan);
  if (rawConversation.task) conversation.task = pickTask(rawConversation.task);
  if (rawConversation.latestOrder) conversation.latestOrder = pickOrder(rawConversation.latestOrder);

  const rawClient = snapshot.client && typeof snapshot.client === 'object' ? snapshot.client : null;
  const client = rawClient ? {
    name: cleanText(rawClient.name, 120) || 'Client',
    preferredLanguage: ['en', 'hi', 'hinglish'].includes(rawClient.preferredLanguage) ? rawClient.preferredLanguage : null,
    languageHint: ['en', 'hi', 'hinglish'].includes(rawClient.languageHint) ? rawClient.languageHint : null,
  } : null;

  const rawLatest = snapshot.latestClientMessage && typeof snapshot.latestClientMessage === 'object'
    ? snapshot.latestClientMessage
    : null;
  const latestClientMessage = rawLatest ? {
    text: cleanText(rawLatest.text, 2000),
    createdAt: toIso(rawLatest.createdAt),
    messageId: rawLatest.messageId ? String(rawLatest.messageId) : null,
  } : null;

  return {
    channel: snapshot.channel === PLAN_CHAT || snapshot.channel === TASK_CHAT ? snapshot.channel : null,
    client,
    conversation,
    recentMessages: pickMessages(snapshot.recentMessages, 20, 8000),
    latestClientMessage,
  };
}

function createAiReviewService(overrides = {}) {
  const deps = {
    AiDraft: overrides.AiDraft || AiDraft,
    PlanInquiry: overrides.PlanInquiry || PlanInquiry,
    Task: overrides.Task || Task,
    User: overrides.User || User,
    Notification: overrides.Notification || Notification,
    createNotification: overrides.createNotification || notificationService.createNotification,
    pushNotificationService: overrides.pushNotificationService || pushNotificationService,
    now: overrides.now || (() => new Date()),
    frontendUrl: overrides.frontendUrl || null,
    logger: overrides.logger || console,
  };

  function loggerError(...args) {
    try {
      deps.logger.error(...args);
    } catch (_) {
      // Logging must never break review operations.
    }
  }

  // -------------------------------------------------------------------------
  // Hydration helpers (strictly scoped / allowlisted output)
  // -------------------------------------------------------------------------

  async function loadDraftOrThrow(draftId) {
    const id = requireObjectId(draftId, 'draftId');
    const draft = await deps.AiDraft.findById(id).lean();
    if (!draft) throw reviewError(404, 'DRAFT_NOT_FOUND', 'AI draft not found');
    return draft;
  }

  async function loadClients(ids) {
    const unique = [...new Set((ids || []).filter(Boolean).map(String))]
      .filter(id => mongoose.Types.ObjectId.isValid(id));
    if (unique.length === 0) return new Map();
    const users = await deps.User.find({ _id: { $in: unique } })
      .select('identifier profile.name')
      .lean();
    return new Map(users.map(user => [String(user._id), {
      id: String(user._id),
      name: cleanText(user.profile?.name, 120) || cleanText(user.identifier, 120) || 'Client',
      identifier: user.identifier || null,
    }]));
  }

  async function loadActors(ids) {
    const unique = [...new Set((ids || []).filter(Boolean).map(String))]
      .filter(id => mongoose.Types.ObjectId.isValid(id));
    if (unique.length === 0) return new Map();
    const users = await deps.User.find({ _id: { $in: unique } })
      .select('identifier profile.name')
      .lean();
    return new Map(users.map(user => [String(user._id), {
      id: String(user._id),
      name: cleanText(user.profile?.name, 120) || null,
      identifier: user.identifier || null,
    }]));
  }

  function actorSummary(actorMap, id) {
    if (!id) return null;
    const key = String(id);
    return actorMap.get(key) || { id: key, name: null, identifier: null };
  }

  function collectActorIds(drafts) {
    const ids = [];
    for (const item of drafts || []) {
      const draft = toPlain(item);
      if (draft.review?.reviewerId) ids.push(String(draft.review.reviewerId));
      if (draft.delivery?.deliveredBy) ids.push(String(draft.delivery.deliveredBy));
      for (const edit of draft.edits || []) {
        if (edit?.editedBy) ids.push(String(edit.editedBy));
      }
      for (const event of draft.auditEvents || []) {
        if (event?.actorId) ids.push(String(event.actorId));
      }
    }
    return ids;
  }

  async function loadConversationRefs(drafts) {
    const inquiryIds = [];
    const taskIds = [];
    const planIds = [];
    for (const draft of drafts) {
      if (draft.channel === PLAN_CHAT) {
        if (draft.inquiryId) inquiryIds.push(draft.inquiryId);
        if (draft.planId) planIds.push(draft.planId);
      } else if (draft.channel === TASK_CHAT) {
        if (draft.taskId) taskIds.push(draft.taskId);
        if (draft.planId) planIds.push(draft.planId);
      }
    }
    const [inquiries, tasks, plans] = await Promise.all([
      inquiryIds.length
        ? deps.PlanInquiry.find({ _id: { $in: inquiryIds } })
          .select('_id clientId planId status lastMessageAt')
          .lean()
        : [],
      taskIds.length
        ? deps.Task.find({ _id: { $in: taskIds } })
          .select('_id clientId title planId status')
          .lean()
        : [],
      planIds.length
        ? deps.Task.find({ _id: { $in: planIds }, isListedInPlans: true, clientId: null })
          .select('_id title')
          .lean()
        : [],
    ]);
    return {
      inquiryMap: new Map(inquiries.map(item => [String(item._id), item])),
      taskMap: new Map(tasks.map(item => [String(item._id), item])),
      planMap: new Map(plans.map(item => [String(item._id), item])),
    };
  }

  function conversationRefFor(draft, maps) {
    if (draft.channel === PLAN_CHAT) {
      const inquiry = draft.inquiryId ? maps.inquiryMap.get(String(draft.inquiryId)) : null;
      const accessible = Boolean(inquiry && String(inquiry.clientId) === String(draft.clientId));
      const planId = (accessible ? (inquiry.planId || draft.planId) : draft.planId) || null;
      const plan = planId ? maps.planMap.get(String(planId)) : null;
      return {
        type: PLAN_CHAT,
        conversationId: draft.inquiryId ? String(draft.inquiryId) : null,
        title: plan?.title || null,
        planId: planId ? String(planId) : null,
        planTitle: plan?.title || null,
        taskTitle: null,
        accessible,
      };
    }
    if (draft.channel === TASK_CHAT) {
      const task = draft.taskId ? maps.taskMap.get(String(draft.taskId)) : null;
      const accessible = Boolean(task && String(task.clientId) === String(draft.clientId));
      const planId = (task?.planId || draft.planId) || null;
      const plan = planId ? maps.planMap.get(String(planId)) : null;
      return {
        type: TASK_CHAT,
        conversationId: draft.taskId ? String(draft.taskId) : null,
        title: accessible ? (task.title || null) : null,
        planId: planId ? String(planId) : null,
        planTitle: plan?.title || null,
        taskTitle: accessible ? (task.title || null) : null,
        accessible,
      };
    }
    return {
      type: draft.channel || null,
      conversationId: null,
      title: null,
      planId: null,
      planTitle: null,
      taskTitle: null,
      accessible: false,
    };
  }

  async function loadConversationHistory(draft) {
    if (draft.channel === PLAN_CHAT) {
      if (!draft.inquiryId || !draft.clientId) {
        return { accessible: false, conversation: null, messages: [] };
      }
      const inquiry = await deps.PlanInquiry.findOne({
        _id: draft.inquiryId,
        clientId: draft.clientId,
      }).select('_id clientId planId status lastMessageAt messages').lean();
      if (!inquiry) return { accessible: false, conversation: null, messages: [] };
      return {
        accessible: true,
        conversation: inquiry,
        messages: pickMessages(inquiry.messages || [], 30, 12000),
      };
    }
    if (draft.channel === TASK_CHAT) {
      if (!draft.taskId || !draft.clientId) {
        return { accessible: false, conversation: null, messages: [] };
      }
      const task = await deps.Task.findOne({
        _id: draft.taskId,
        clientId: draft.clientId,
      }).select('_id clientId title planId status messages').lean();
      if (!task) return { accessible: false, conversation: null, messages: [] };
      return {
        accessible: true,
        conversation: task,
        messages: pickMessages(task.messages || [], 30, 12000),
      };
    }
    return { accessible: false, conversation: null, messages: [] };
  }

  function serializeDraft(rawInput, { clientMap, conversationRef, actorMap }) {
    const draft = toPlain(rawInput);
    const client = clientMap.get(String(draft.clientId))
      || { id: String(draft.clientId), name: 'Unknown client', identifier: null };
    const review = draft.review || {};
    const delivery = draft.delivery || {};
    return {
      id: String(draft._id),
      channel: draft.channel,
      channelLabel: draft.channel === PLAN_CHAT ? 'Plan Chat' : (draft.channel === TASK_CHAT ? 'Task Chat' : String(draft.channel || '')),
      status: draft.status,
      client,
      conversationRef,
      sourceMessageText: draft.sourceMessageText || '',
      latestClientMessageText: draft.latestClientMessageText || '',
      draftText: draft.draftText || '',
      deliveredText: draft.deliveredText || '',
      language: draft.language || null,
      confidence: typeof draft.confidence === 'number' ? draft.confidence : null,
      needsHuman: Boolean(draft.needsHuman),
      flags: Array.isArray(draft.flags) ? draft.flags : [],
      review: {
        decision: review.decision || 'PENDING',
        note: review.note || null,
        reviewedAt: toIso(review.reviewedAt),
        reviewerId: review.reviewerId ? String(review.reviewerId) : null,
        reviewer: actorSummary(actorMap, review.reviewerId),
      },
      edits: (Array.isArray(draft.edits) ? draft.edits : []).map(edit => ({
        text: edit.text,
        editedAt: toIso(edit.editedAt),
        editedBy: edit.editedBy ? String(edit.editedBy) : null,
        editedByActor: actorSummary(actorMap, edit.editedBy),
      })),
      delivery: {
        deliveredAt: toIso(delivery.deliveredAt),
        deliveredBy: delivery.deliveredBy ? String(delivery.deliveredBy) : null,
        deliveredByActor: actorSummary(actorMap, delivery.deliveredBy),
        notificationId: delivery.notificationId ? String(delivery.notificationId) : null,
        channelMessageId: delivery.channelMessageId ? String(delivery.channelMessageId) : null,
      },
      error: draft.error && draft.error.code
        ? {
          code: draft.error.code,
          message: draft.error.message || null,
          retryable: draft.error.retryable === true,
        }
        : null,
      createdAt: toIso(draft.createdAt),
      updatedAt: toIso(draft.updatedAt),
      lastClientMessageAt: toIso(draft.lastClientMessageAt),
      clientMessageCount: Number(draft.clientMessageCount) || 0,
    };
  }

  async function buildDraftDetail(rawInput) {
    const draft = toPlain(rawInput);
    const history = await loadConversationHistory(draft);
    const now = deps.now();
    const expired = Boolean(
      draft.contextExpiresAt
      && new Date(draft.contextExpiresAt).getTime() <= now.getTime()
    );
    const planId = (history.conversation && history.conversation.planId) || draft.planId || null;
    const plan = planId
      ? await deps.Task.findOne({ _id: planId, isListedInPlans: true, clientId: null })
        .select('title').lean()
      : null;

    let conversationRef;
    if (draft.channel === PLAN_CHAT) {
      conversationRef = {
        type: PLAN_CHAT,
        conversationId: draft.inquiryId ? String(draft.inquiryId) : null,
        title: plan?.title || null,
        planId: planId ? String(planId) : null,
        planTitle: plan?.title || null,
        taskTitle: null,
        accessible: history.accessible,
      };
    } else {
      conversationRef = {
        type: TASK_CHAT,
        conversationId: draft.taskId ? String(draft.taskId) : null,
        title: history.accessible ? (history.conversation?.title || null) : null,
        planId: planId ? String(planId) : null,
        planTitle: plan?.title || null,
        taskTitle: history.accessible ? (history.conversation?.title || null) : null,
        accessible: history.accessible,
      };
    }

    const [clientMap, actorMap] = await Promise.all([
      loadClients([String(draft.clientId)]),
      loadActors(collectActorIds([draft])),
    ]);

    const serialized = serializeDraft(draft, { clientMap, conversationRef, actorMap });
    const context = history.accessible && !expired
      ? sanitizeContextSnapshot(draft.contextSnapshot)
      : null;

    return {
      ...serialized,
      context,
      conversationHistory: history.messages,
      conversationAccessible: history.accessible,
    };
  }

  // -------------------------------------------------------------------------
  // Read APIs
  // -------------------------------------------------------------------------

  async function getCounts() {
    const [pendingReview, deliveryFailed] = await Promise.all([
      deps.AiDraft.countDocuments({ status: AI_DRAFT_STATUS.PENDING_REVIEW }),
      deps.AiDraft.countDocuments({ status: AI_DRAFT_STATUS.DELIVERY_FAILED }),
    ]);
    return { pendingReview, deliveryFailed };
  }

  async function listDrafts(params = {}) {
    const status = normalizeStatusFilter(params.status);
    const channel = normalizeChannelFilter(params.channel);
    const page = parsePage(params.page);
    const limit = parseLimit(params.limit);
    const from = parseDateBoundary(params.from, 'from');
    const to = parseDateBoundary(params.to, 'to');

    const filter = {};
    if (status) filter.status = status;
    if (channel) filter.channel = channel;
    if (from || to) {
      if (from && to && from.getTime() > to.getTime()) {
        throw reviewError(400, 'INVALID_DATE_RANGE', 'from date must be before to date');
      }
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = from;
      if (to) filter.createdAt.$lte = to;
    }

    let searchTerm = '';
    if (params.search !== undefined && params.search !== null) {
      if (typeof params.search !== 'string') {
        throw reviewError(400, 'INVALID_SEARCH', 'search must be a string');
      }
      searchTerm = params.search.trim();
      if (searchTerm.length > 200) {
        throw reviewError(400, 'INVALID_SEARCH', 'Search query too long (max 200 characters)');
      }
    }
    if (searchTerm) {
      const regex = new RegExp(escapeRegex(searchTerm), 'i');
      const matchedClients = await deps.User.find({
        role: { $in: ['CLIENT', 'client'] },
        $or: [{ identifier: regex }, { 'profile.name': regex }],
      }).select('_id').limit(200).lean();
      const or = [
        { sourceMessageText: regex },
        { latestClientMessageText: regex },
        { draftText: regex },
        { conversationKey: regex },
      ];
      if (matchedClients.length > 0) {
        or.push({ clientId: { $in: matchedClients.map(item => item._id) } });
      }
      filter.$or = or;
    }

    const projection = '-contextSnapshot -auditEvents -aiMeta -triggerMessageIds -coalescedMessageIds';
    const [total, pendingReview, rows] = await Promise.all([
      deps.AiDraft.countDocuments(filter),
      deps.AiDraft.countDocuments({ status: AI_DRAFT_STATUS.PENDING_REVIEW }),
      deps.AiDraft.find(filter)
        .select(projection)
        .sort({ createdAt: -1, _id: -1 })
        .skip((page - 1) * limit)
        .limit(limit)
        .lean(),
    ]);

    const drafts = (rows || []).map(toPlain);
    const [clientMap, maps, actorMap] = await Promise.all([
      loadClients(drafts.map(draft => String(draft.clientId))),
      loadConversationRefs(drafts),
      loadActors(collectActorIds(drafts)),
    ]);

    return {
      drafts: drafts.map(draft => serializeDraft(draft, {
        clientMap,
        conversationRef: conversationRefFor(draft, maps),
        actorMap,
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
        pendingReview,
        filters: {
          status: status || 'ALL',
          channel: channel || 'ALL',
          from: from ? toIso(from) : null,
          to: to ? toIso(to) : null,
          search: searchTerm || null,
        },
      },
    };
  }

  async function getDraftDetail(draftId) {
    const draft = await loadDraftOrThrow(draftId);
    return buildDraftDetail(draft);
  }

  async function getDraftAudit(draftId) {
    const draft = await loadDraftOrThrow(draftId);
    const actorMap = await loadActors(collectActorIds([draft]));
    const clientMap = await loadClients([String(draft.clientId)]);
    const base = serializeDraft(draft, {
      clientMap,
      conversationRef: {
        type: draft.channel,
        conversationId: draft.channel === PLAN_CHAT
          ? (draft.inquiryId ? String(draft.inquiryId) : null)
          : (draft.taskId ? String(draft.taskId) : null),
        title: null,
        planId: draft.planId ? String(draft.planId) : null,
        planTitle: null,
        taskTitle: null,
        accessible: null,
      },
      actorMap,
    });
    return {
      draftId: base.id,
      channel: base.channel,
      status: base.status,
      client: base.client,
      review: base.review,
      edits: base.edits,
      delivery: base.delivery,
      events: (draft.auditEvents || []).map(event => ({
        type: event.type,
        at: toIso(event.at),
        actorId: event.actorId ? String(event.actorId) : null,
        actor: actorSummary(actorMap, event.actorId),
        meta: event.meta || {},
      })),
    };
  }

  // -------------------------------------------------------------------------
  // Delivery (exactly-once, deterministic ids, existing chat mechanisms)
  // -------------------------------------------------------------------------

  async function appendMessageOnce({ Model, filterBase, messageId, message, extraSet = null }) {
    const existing = await Model.findOne(filterBase).select('_id clientId messages').lean();
    if (!existing) return { conversation: null, appended: false };
    const alreadyPresent = (existing.messages || []).some(item => String(item._id) === String(messageId));

    if (!alreadyPresent) {
      const filter = { ...filterBase, 'messages._id': { $ne: messageId } };
      const update = { $push: { messages: message } };
      if (extraSet && Object.keys(extraSet).length > 0) update.$set = extraSet;
      const updated = await Model.findOneAndUpdate(filter, update, { new: true }).lean();
      if (updated) return { conversation: updated, appended: true };
    }

    const current = await Model.findOne(filterBase).select('_id clientId messages').lean();
    if (current && (current.messages || []).some(item => String(item._id) === String(messageId))) {
      return { conversation: current, appended: false };
    }
    return { conversation: null, appended: false };
  }

  async function ensureNotification(data) {
    try {
      const created = await deps.createNotification(data);
      return { notification: created, created: true };
    } catch (error) {
      if (error && error.code === 11000) {
        const existing = await deps.Notification.findById(data._id).lean();
        return { notification: existing, created: false };
      }
      throw error;
    }
  }

  async function deliverApprovedDraft(draftInput, actorId) {
    const draft = toPlain(draftInput);
    const now = deps.now();
    const text = String(draft.deliveredText || '').trim();
    const { messageId, notificationId } = deliveryIdsFor(draft._id);
    const channel = draft.channel;
    const conversationId = channel === PLAN_CHAT ? draft.inquiryId : draft.taskId;

    try {
      if (!text) throw deliveryFailure('DRAFT_TEXT_EMPTY', 'Approved draft text is empty');
      if (text.length > MAX_REPLY_CHARS) {
        throw deliveryFailure('DRAFT_TEXT_TOO_LONG', 'Approved draft text is too long to send');
      }
      if (!conversationId || !draft.clientId) {
        throw deliveryFailure('CONVERSATION_NOT_FOUND', 'Draft has no owning conversation');
      }
      if (channel !== PLAN_CHAT && channel !== TASK_CHAT) {
        throw deliveryFailure('INVALID_CHANNEL', 'Unsupported draft channel');
      }

      let notificationData = null;
      let pushCall = null;

      if (channel === PLAN_CHAT) {
        const conversation = await deps.PlanInquiry.findOne({
          _id: draft.inquiryId,
          clientId: draft.clientId,
        }).select('_id clientId planId messages').lean();
        if (!conversation) {
          throw deliveryFailure('CONVERSATION_NOT_FOUND', 'Plan chat conversation not found for this client');
        }
        const appendResult = await appendMessageOnce({
          Model: deps.PlanInquiry,
          filterBase: { _id: draft.inquiryId, clientId: draft.clientId },
          messageId,
          message: {
            _id: messageId,
            sender: 'ADMIN',
            senderId: actorId,
            text,
            attachments: [],
            createdAt: now,
          },
          extraSet: { lastMessageAt: now },
        });
        if (!appendResult.conversation) {
          throw deliveryFailure('MESSAGE_PERSIST_FAILED', 'Failed to persist the Plan Chat reply');
        }

        const planId = conversation.planId || draft.planId || null;
        if (planId) {
          const plan = await deps.Task.findOne({
            _id: planId,
            isListedInPlans: true,
            clientId: null,
          }).select('title').lean();
          const planTitle = plan?.title || 'your plan inquiry';
          const preview = text;
          notificationData = {
            _id: notificationId,
            recipientId: draft.clientId,
            type: NOTIFICATION_TYPES.PLAN_MESSAGE,
            title: 'Admin replied to your Plan inquiry',
            message: `${planTitle} — ${preview.substring(0, 200)}${preview.length > 200 ? '...' : ''}`,
            relatedEntity: { entityType: ENTITY_TYPES.PLAN_INQUIRY, entityId: planId },
            notifyByEmail: false,
          };
          pushCall = {
            type: 'PLAN',
            recipientId: String(draft.clientId),
            planTitle,
            planId: String(planId),
            preview,
          };
        }
      } else {
        const task = await deps.Task.findOne({
          _id: draft.taskId,
          clientId: draft.clientId,
        }).select('_id clientId title planId messages').lean();
        if (!task) {
          throw deliveryFailure('CONVERSATION_NOT_FOUND', 'Task chat conversation not found for this client');
        }
        const appendResult = await appendMessageOnce({
          Model: deps.Task,
          filterBase: { _id: draft.taskId, clientId: draft.clientId },
          messageId,
          message: {
            _id: messageId,
            sender: 'ADMIN',
            senderId: actorId,
            text,
            attachments: [],
            createdAt: now,
          },
        });
        if (!appendResult.conversation) {
          throw deliveryFailure('MESSAGE_PERSIST_FAILED', 'Failed to persist the Task Chat reply');
        }
        const conversation = appendResult.conversation;
        const recentMessages = (conversation.messages || []).slice(-3).map(item => {
          const itemText = String(item.text || '');
          return {
            sender: item.sender,
            text: `${itemText.substring(0, 100)}${itemText.length > 100 ? '...' : ''}`,
            createdAt: item.createdAt,
          };
        });
        const clientUrl = deps.frontendUrl
          || process.env.FRONTEND_URL
          || process.env.CLIENT_URL
          || 'https://goviralads.com';
        const taskUrl = `${clientUrl}/tasks/${conversation._id}?scrollToChat=true`;
        notificationData = {
          _id: notificationId,
          recipientId: draft.clientId,
          type: NOTIFICATION_TYPES.TASK_MESSAGE,
          title: `New message on: ${conversation.title}`,
          message: `${text.substring(0, 200)}${text.length > 200 ? '...' : ''}`,
          relatedEntity: { entityType: ENTITY_TYPES.TASK, entityId: conversation._id },
          taskUrl,
          recentMessages,
          notifyByEmail: true,
        };
        const actor = await deps.User.findById(actorId).select('identifier profile.name').lean();
        const senderName = actor?.profile?.name || actor?.identifier || 'Admin';
        pushCall = {
          type: 'TASK',
          recipientId: String(draft.clientId),
          senderName,
          taskTitle: conversation.title,
          taskId: String(conversation._id),
          preview: text,
        };
      }

      let notificationIdRef = null;
      if (notificationData) {
        const ensured = await ensureNotification(notificationData);
        notificationIdRef = ensured.notification?._id || notificationId;
        if (ensured.created && pushCall) {
          try {
            if (pushCall.type === 'PLAN') {
              await deps.pushNotificationService.sendPlanMessageToClient(
                pushCall.recipientId,
                pushCall.planTitle,
                pushCall.planId,
                pushCall.preview
              );
            } else {
              await deps.pushNotificationService.sendMessageNotification(
                pushCall.recipientId,
                pushCall.senderName,
                pushCall.taskTitle,
                pushCall.taskId,
                pushCall.preview
              );
            }
          } catch (pushError) {
            loggerError('[AI REVIEW] client push failed (non-fatal):', pushError?.message || pushError);
          }
        }
      }

      const finalized = await deps.AiDraft.findOneAndUpdate(
        {
          _id: draft._id,
          status: { $in: [AI_DRAFT_STATUS.APPROVED, AI_DRAFT_STATUS.EDITED_APPROVED] },
        },
        {
          $set: {
            status: AI_DRAFT_STATUS.DELIVERED,
            deliveredText: text,
            error: { code: null, message: null, retryable: null },
            delivery: {
              deliveredBy: actorId,
              deliveredAt: now,
              notificationId: notificationIdRef,
              channelMessageId: messageId,
            },
          },
          $push: {
            auditEvents: {
              type: 'DELIVERED',
              at: now,
              actorId,
              meta: {
                channel,
                conversationId: String(conversationId),
                channelMessageId: String(messageId),
                notificationId: notificationIdRef ? String(notificationIdRef) : null,
              },
            },
          },
        },
        { new: true }
      ).lean();

      if (!finalized) {
        const current = await deps.AiDraft.findById(draft._id).lean();
        if (current && current.status === AI_DRAFT_STATUS.DELIVERED) {
          return {
            draft: await buildDraftDetail(current),
            delivered: true,
            alreadyDelivered: true,
            deliveryError: null,
          };
        }
        // The draft status changed mid-delivery and the delivery could not be
        // recorded. Never report success for an unrecorded delivery: surface a
        // retryable failure instead (the deterministic message/notification ids
        // keep a later retry free of duplicates).
        throw deliveryFailure(
          'DELIVERY_STATE_CONFLICT',
          `Draft status changed to ${current?.status || 'unknown'} before delivery could be recorded`
        );
      }
      return {
        draft: await buildDraftDetail(finalized),
        delivered: true,
        alreadyDelivered: false,
        deliveryError: null,
      };
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code
        ? error.code
        : 'DELIVERY_FAILED';
      const message = String(error?.message || 'Client reply delivery failed').slice(0, 500);
      loggerError('[AI REVIEW] delivery failed:', code, message);

      let failed = null;
      try {
        failed = await deps.AiDraft.findOneAndUpdate(
          {
            _id: draft._id,
            status: { $in: [AI_DRAFT_STATUS.APPROVED, AI_DRAFT_STATUS.EDITED_APPROVED] },
          },
          {
            $set: {
              status: AI_DRAFT_STATUS.DELIVERY_FAILED,
              error: { code, message, retryable: true },
            },
            $push: {
              auditEvents: {
                type: 'DELIVERY_FAILED',
                at: deps.now(),
                actorId,
                meta: {
                  channel,
                  conversationId: conversationId ? String(conversationId) : null,
                  code,
                  message,
                },
              },
            },
          },
          { new: true }
        ).lean();
      } catch (failureError) {
        loggerError('[AI REVIEW] failed to record delivery failure:', failureError?.message || failureError);
      }

      const current = failed || await deps.AiDraft.findById(draft._id).lean();
      return {
        draft: await buildDraftDetail(current || draft),
        delivered: false,
        alreadyDelivered: false,
        deliveryError: { code, message },
      };
    }
  }

  // -------------------------------------------------------------------------
  // Review action APIs
  // -------------------------------------------------------------------------

  async function approveDraft({ draftId, actorId, note, mode = 'approve', editedText } = {}) {
    const id = requireObjectId(draftId, 'draftId');
    if (!actorId) throw reviewError(400, 'ACTOR_REQUIRED', 'Reviewer is required');
    const cleanNote = normalizeOptionalText(note, 'note', MAX_NOTE_CHARS);
    const isEdit = mode === 'edit';

    const draft = await deps.AiDraft.findById(id).lean();
    if (!draft) throw reviewError(404, 'DRAFT_NOT_FOUND', 'AI draft not found');
    if (draft.status !== AI_DRAFT_STATUS.PENDING_REVIEW) {
      throw reviewError(409, 'DRAFT_NOT_PENDING_REVIEW', `Draft is ${draft.status} and cannot be reviewed`, {
        currentStatus: draft.status,
      });
    }

    const originalText = String(draft.draftText || '').trim();
    let finalText;
    if (isEdit) {
      if (typeof editedText !== 'string' || !editedText.trim()) {
        throw reviewError(400, 'EDITED_TEXT_REQUIRED', 'Edited reply text is required');
      }
      finalText = editedText.trim();
      if (finalText.length > MAX_REPLY_CHARS) {
        throw reviewError(400, 'EDITED_TEXT_TOO_LONG', 'Edited reply text too long (max 2000 characters)');
      }
    } else {
      if (!originalText) throw reviewError(400, 'DRAFT_TEXT_EMPTY', 'Draft has no reply text to approve');
      if (originalText.length > MAX_REPLY_CHARS) {
        throw reviewError(400, 'DRAFT_TEXT_TOO_LONG', 'Draft reply is too long to send (max 2000 characters)');
      }
      finalText = originalText;
    }

    const now = deps.now();
    const targetStatus = isEdit ? AI_DRAFT_STATUS.EDITED_APPROVED : AI_DRAFT_STATUS.APPROVED;
    const decision = isEdit ? 'EDITED' : 'APPROVED';
    const update = {
      $set: {
        status: targetStatus,
        review: {
          reviewerId: actorId,
          decision,
          note: cleanNote,
          reviewedAt: now,
        },
        deliveredText: finalText,
        error: { code: null, message: null, retryable: null },
      },
      $push: {
        auditEvents: {
          type: targetStatus,
          at: now,
          actorId,
          meta: {
            channel: draft.channel,
            decision,
            note: cleanNote,
            originalTextLength: originalText.length,
            finalTextLength: finalText.length,
          },
        },
      },
    };
    if (isEdit) {
      update.$push.edits = {
        text: finalText,
        editedBy: actorId,
        editedAt: now,
      };
    }

    let approved;
    try {
      approved = await deps.AiDraft.findOneAndUpdate(
        { _id: id, status: AI_DRAFT_STATUS.PENDING_REVIEW },
        update,
        { new: true }
      ).lean();
    } catch (error) {
      if (error && error.name === 'ValidationError') {
        throw reviewError(400, 'DRAFT_UPDATE_INVALID', 'Draft review data is invalid');
      }
      throw error;
    }
    if (!approved) {
      const current = await deps.AiDraft.findById(id).lean();
      if (!current) throw reviewError(404, 'DRAFT_NOT_FOUND', 'AI draft not found');
      throw reviewError(409, 'DRAFT_NOT_PENDING_REVIEW', `Draft is ${current.status} and cannot be reviewed`, {
        currentStatus: current.status,
      });
    }

    return deliverApprovedDraft(approved, actorId);
  }

  async function rejectDraft({ draftId, actorId, reason } = {}) {
    const id = requireObjectId(draftId, 'draftId');
    if (!actorId) throw reviewError(400, 'ACTOR_REQUIRED', 'Reviewer is required');
    const cleanReason = normalizeOptionalText(reason, 'reason', MAX_NOTE_CHARS);

    const draft = await deps.AiDraft.findById(id).lean();
    if (!draft) throw reviewError(404, 'DRAFT_NOT_FOUND', 'AI draft not found');
    if (draft.status !== AI_DRAFT_STATUS.PENDING_REVIEW) {
      throw reviewError(409, 'DRAFT_NOT_PENDING_REVIEW', `Draft is ${draft.status} and cannot be reviewed`, {
        currentStatus: draft.status,
      });
    }

    const now = deps.now();
    const updated = await deps.AiDraft.findOneAndUpdate(
      { _id: id, status: AI_DRAFT_STATUS.PENDING_REVIEW },
      {
        $set: {
          status: AI_DRAFT_STATUS.REJECTED,
          review: {
            reviewerId: actorId,
            decision: 'REJECTED',
            note: cleanReason,
            reviewedAt: now,
          },
          error: { code: null, message: null, retryable: null },
        },
        $push: {
          auditEvents: {
            type: 'REJECTED',
            at: now,
            actorId,
            meta: { channel: draft.channel, reason: cleanReason },
          },
        },
      },
      { new: true }
    ).lean();

    if (!updated) {
      const current = await deps.AiDraft.findById(id).lean();
      if (!current) throw reviewError(404, 'DRAFT_NOT_FOUND', 'AI draft not found');
      throw reviewError(409, 'DRAFT_NOT_PENDING_REVIEW', `Draft is ${current.status} and cannot be reviewed`, {
        currentStatus: current.status,
      });
    }
    return { draft: await buildDraftDetail(updated) };
  }

  async function retryDelivery({ draftId, actorId } = {}) {
    const id = requireObjectId(draftId, 'draftId');
    if (!actorId) throw reviewError(400, 'ACTOR_REQUIRED', 'Reviewer is required');

    const draft = await deps.AiDraft.findById(id).lean();
    if (!draft) throw reviewError(404, 'DRAFT_NOT_FOUND', 'AI draft not found');
    if (draft.status === AI_DRAFT_STATUS.DELIVERED) {
      return {
        draft: await buildDraftDetail(draft),
        delivered: true,
        alreadyDelivered: true,
        deliveryError: null,
      };
    }
    const now = deps.now();
    const staleBefore = new Date(now.getTime() - STUCK_APPROVED_RETRY_AFTER_MS);
    const isStuckApproved = (
      draft.status === AI_DRAFT_STATUS.APPROVED
      || draft.status === AI_DRAFT_STATUS.EDITED_APPROVED
    ) && draft.updatedAt && new Date(draft.updatedAt).getTime() <= staleBefore.getTime();
    if (draft.status !== AI_DRAFT_STATUS.DELIVERY_FAILED && !isStuckApproved) {
      throw reviewError(409, 'DRAFT_NOT_DELIVERY_FAILED', `Draft is ${draft.status} and cannot be retried`, {
        currentStatus: draft.status,
      });
    }

    const isEdited = draft.status === AI_DRAFT_STATUS.EDITED_APPROVED
      || draft.review?.decision === 'EDITED';
    const targetStatus = isEdited
      ? AI_DRAFT_STATUS.EDITED_APPROVED
      : AI_DRAFT_STATUS.APPROVED;
    const fallbackText = isEdited
      ? ''
      : String(draft.draftText || '').trim();
    const deliveredText = String(draft.deliveredText || '').trim() || fallbackText;
    if (!deliveredText) {
      throw reviewError(400, 'DRAFT_TEXT_EMPTY', 'Draft has no approved reply text to deliver');
    }

    const claimed = await deps.AiDraft.findOneAndUpdate(
      {
        _id: id,
        $or: [
          { status: AI_DRAFT_STATUS.DELIVERY_FAILED },
          {
            status: { $in: [AI_DRAFT_STATUS.APPROVED, AI_DRAFT_STATUS.EDITED_APPROVED] },
            updatedAt: { $lte: staleBefore },
          },
        ],
      },
      {
        $set: {
          status: targetStatus,
          deliveredText,
          error: { code: null, message: null, retryable: null },
        },
        $push: {
          auditEvents: {
            type: 'DELIVERY_RETRY_STARTED',
            at: now,
            actorId,
            meta: { channel: draft.channel },
          },
        },
      },
      { new: true }
    ).lean();

    if (!claimed) {
      const current = await deps.AiDraft.findById(id).lean();
      if (current && current.status === AI_DRAFT_STATUS.DELIVERED) {
        return {
          draft: await buildDraftDetail(current),
          delivered: true,
          alreadyDelivered: true,
          deliveryError: null,
        };
      }
      throw reviewError(409, 'DRAFT_DELIVERY_RETRY_CONFLICT', 'Draft delivery is already being processed', {
        currentStatus: current?.status || null,
      });
    }

    return deliverApprovedDraft(claimed, actorId);
  }

  return {
    listDrafts,
    getCounts,
    getDraftDetail,
    getDraftAudit,
    approveDraft,
    rejectDraft,
    retryDelivery,
  };
}

const defaultService = createAiReviewService();

module.exports = {
  AiReviewError,
  createAiReviewService,
  deterministicObjectId,
  deliveryIdsFor,
  listDrafts: (...args) => defaultService.listDrafts(...args),
  getCounts: (...args) => defaultService.getCounts(...args),
  getDraftDetail: (...args) => defaultService.getDraftDetail(...args),
  getDraftAudit: (...args) => defaultService.getDraftAudit(...args),
  approveDraft: (...args) => defaultService.approveDraft(...args),
  rejectDraft: (...args) => defaultService.rejectDraft(...args),
  retryDelivery: (...args) => defaultService.retryDelivery(...args),
};
