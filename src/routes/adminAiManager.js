'use strict';

// =============================================================================
// Admin Manager AI routes — mounted at /admin/ai-manager
//
// STRICT MAIN ADMIN ONLY. The parent admin router already applies
// authenticateJWT + requireAdmin; this router additionally enforces the
// DB-backed requireMainAdminAccount guard. Manager AI is a separate
// conversational assistant with its own conversation history, prompt and tool
// loop; it never touches the client AI draft review inbox.
//
// The /actions/* endpoints manage the confirmation queue for admin write
// proposals. They are reachable only while AI_MANAGER_ACTIONS_ENABLED is set,
// and the CRM mutation itself happens exclusively on POST /actions/:id/confirm -
// deterministic authenticated code with no model involvement.
// =============================================================================

const express = require('express');

function defaultRequireMainAdminAccount() {
  return require('../middleware/authorization').requireMainAdminAccount;
}

function defaultService() {
  return require('../services/ai/managerService');
}

function defaultActionService() {
  return require('../services/ai/managerActions');
}

function createAdminAiManagerRouter(dependencies = {}) {
  const router = express.Router();
  const guard = dependencies.requireMainAdminAccount || defaultRequireMainAdminAccount();
  const service = dependencies.service || defaultService();
  const actions = dependencies.actions || defaultActionService();
  const actionsEnabled = dependencies.actionsEnabled
    || (() => { try { return Boolean(service.actionsEnabled && service.actionsEnabled()); } catch (error) { return false; } });

  router.use(express.json({ limit: '32kb', inflate: false }));
  router.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });
    return next();
  });
  router.use(guard);

  function handleError(res, err) {
    if (err && err.isManagerAiError) {
      if (err.details?.retryAfterSeconds) {
        res.set('Retry-After', String(err.details.retryAfterSeconds));
      }
      return res.status(err.status || 400).json({
        error: err.message,
        code: err.code,
        ...(err.details || {}),
      });
    }
    // Action service failures use the shared CRM error shape.
    if (err && err.isCrmToolError) {
      return res.status(err.status || 400).json({ error: err.message, code: err.code });
    }
    console.error('[AI MANAGER] unexpected error:', err?.message || err);
    return res.status(500).json({ error: 'Manager AI request failed', code: 'AI_MANAGER_INTERNAL_ERROR' });
  }

  function refuseIfActionsDisabled(res) {
    if (actionsEnabled()) return false;
    res.status(503).json({
      error: 'Admin actions are not enabled on this deployment',
      code: 'AI_MANAGER_ACTIONS_DISABLED',
    });
    return true;
  }

  function readBody(req, allowedKeys) {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const unknown = Object.keys(body).filter(key => !allowedKeys.has(key));
    if (unknown.length > 0) {
      return { error: `Only ${Array.from(allowedKeys).join(', ')} are accepted` };
    }
    return { body };
  }

  // GET /admin/ai-manager/status — enabled state, shared budget and remaining cap
  router.get('/status', async (req, res) => {
    try {
      const status = await service.getStatus();
      return res.status(200).json(status);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // GET /admin/ai-manager/conversations — owner-scoped recent conversations
  router.get('/conversations', async (req, res) => {
    try {
      const result = await service.listConversations({
        adminId: req.mainAdmin.id,
        limit: req.query.limit,
      });
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // GET /admin/ai-manager/conversations/:conversationId — owner-scoped history
  router.get('/conversations/:conversationId', async (req, res) => {
    try {
      const result = await service.getConversation({
        adminId: req.mainAdmin.id,
        conversationId: req.params.conversationId,
      });
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /admin/ai-manager/chat — ask Manager AI (CRM read tools + change proposals)
  router.post('/chat', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const allowedKeys = new Set(['conversationId', 'message', 'context']);
      if (Object.keys(body).some(key => !allowedKeys.has(key))) {
        return res.status(400).json({
          error: 'Only conversationId, message and context are accepted',
          code: 'INVALID_REQUEST',
        });
      }
      const chatArgs = {
        adminId: req.mainAdmin.id,
        conversationId: body.conversationId,
        message: body.message,
      };
      if (Object.prototype.hasOwnProperty.call(body, 'context')) chatArgs.context = body.context;
      const result = await service.chat(chatArgs);
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // PATCH /admin/ai-manager/conversations/:conversationId/context — switch or
  // clear the Focus context of an owner-scoped conversation without a paid call
  router.patch('/conversations/:conversationId/context', async (req, res) => {
    try {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const allowedKeys = new Set(['context']);
      if (Object.keys(body).some(key => !allowedKeys.has(key)) || !Object.prototype.hasOwnProperty.call(body, 'context')) {
        return res.status(400).json({
          error: 'Only context is accepted',
          code: 'INVALID_REQUEST',
        });
      }
      const result = await service.updateConversationContext({
        adminId: req.mainAdmin.id,
        conversationId: req.params.conversationId,
        context: body.context,
      });
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // GET /admin/ai-manager/actions — the Admin's own proposal/audit queue.
  // Never returns a confirmation token.
  router.get('/actions', async (req, res) => {
    try {
      if (refuseIfActionsDisabled(res)) return undefined;
      const result = await actions.listActions({
        adminId: req.mainAdmin.id,
        conversationId: req.query.conversationId,
        limit: req.query.limit,
      });
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // GET /admin/ai-manager/actions/:actionId — one owner-scoped action record
  router.get('/actions/:actionId', async (req, res) => {
    try {
      if (refuseIfActionsDisabled(res)) return undefined;
      const result = await actions.getAction({
        adminId: req.mainAdmin.id,
        actionId: req.params.actionId,
      });
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /admin/ai-manager/actions/:actionId/confirm
  // The ONLY endpoint in Manager AI that can change CRM data. It requires the
  // one-time token issued with the preview, so a chat message alone can never
  // confirm anything. `password` is a confirm-time secret: it is forwarded to
  // the CRM operation once and is never stored on the action record.
  router.post('/actions/:actionId/confirm', async (req, res) => {
    try {
      if (refuseIfActionsDisabled(res)) return undefined;
      const { body, error } = readBody(req, new Set(['token', 'password']));
      if (error) return res.status(400).json({ error, code: 'INVALID_REQUEST' });
      const secrets = {};
      if (typeof body.password === 'string' && body.password) secrets.password = body.password;
      const result = await actions.confirmAction({
        adminId: req.mainAdmin.id,
        actionId: req.params.actionId,
        token: typeof body.token === 'string' ? body.token : null,
        secrets,
      });
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /admin/ai-manager/actions/:actionId/cancel — drop a pending proposal
  router.post('/actions/:actionId/cancel', async (req, res) => {
    try {
      if (refuseIfActionsDisabled(res)) return undefined;
      const { body, error } = readBody(req, new Set(['reason']));
      if (error) return res.status(400).json({ error, code: 'INVALID_REQUEST' });
      const result = await actions.cancelAction({
        adminId: req.mainAdmin.id,
        actionId: req.params.actionId,
        reason: typeof body.reason === 'string' ? body.reason : '',
      });
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  // POST /admin/ai-manager/actions/:actionId/token — reissue a lost token. This
  // invalidates the previous token and still does not execute anything.
  router.post('/actions/:actionId/token', async (req, res) => {
    try {
      if (refuseIfActionsDisabled(res)) return undefined;
      const { body, error } = readBody(req, new Set());
      if (error) return res.status(400).json({ error, code: 'INVALID_REQUEST' });
      const result = await actions.reissueToken({
        adminId: req.mainAdmin.id,
        actionId: req.params.actionId,
      });
      return res.status(200).json(result);
    } catch (err) {
      return handleError(res, err);
    }
  });

  return router;
}

const router = createAdminAiManagerRouter();

module.exports = router;
module.exports.createAdminAiManagerRouter = createAdminAiManagerRouter;
