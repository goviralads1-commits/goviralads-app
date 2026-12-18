'use strict';

// =============================================================================
// Admin Manager AI routes — mounted at /admin/ai-manager
//
// STRICT MAIN ADMIN ONLY. The parent admin router already applies
// authenticateJWT + requireAdmin; this router additionally enforces the
// DB-backed requireMainAdminAccount guard. Manager AI is a separate,
// read-only conversational assistant with its own conversation history,
// prompt and tool loop; it never touches the client AI draft review inbox.
// =============================================================================

const express = require('express');

function defaultRequireMainAdminAccount() {
  return require('../middleware/authorization').requireMainAdminAccount;
}

function defaultService() {
  return require('../services/ai/managerService');
}

function createAdminAiManagerRouter(dependencies = {}) {
  const router = express.Router();
  const guard = dependencies.requireMainAdminAccount || defaultRequireMainAdminAccount();
  const service = dependencies.service || defaultService();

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
    console.error('[AI MANAGER] unexpected error:', err?.message || err);
    return res.status(500).json({ error: 'Manager AI request failed', code: 'AI_MANAGER_INTERNAL_ERROR' });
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

  // POST /admin/ai-manager/chat — ask Manager AI (read-only CRM tools only)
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

  return router;
}

const router = createAdminAiManagerRouter();

module.exports = router;
module.exports.createAdminAiManagerRouter = createAdminAiManagerRouter;
