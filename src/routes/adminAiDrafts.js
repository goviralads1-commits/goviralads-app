'use strict';

// =============================================================================
// Admin AI Draft Review routes — mounted at /admin/ai-drafts
//
// STRICT MAIN ADMIN ONLY. The parent admin router already applies
// authenticateJWT + requireAdmin; this router additionally enforces the
// DB-backed `requireMainAdminAccount` guard so sub-admins, custom roles
// (even with canReviewAiDrafts:true), assigned users and clients are denied
// with 403 regardless of permission flags.
//
// The frontend can only submit review decisions. Client reply delivery is
// performed server-side from the stored draft only after an explicit
// approve / edit-and-approve action; there is no route that accepts a client
// id, conversation id or arbitrary reply text for direct delivery.
// =============================================================================

const express = require('express');
const { requireMainAdminAccount } = require('../middleware/authorization');
const aiReviewService = require('../services/ai/aiReviewService');

const router = express.Router();

router.use(requireMainAdminAccount);

function handleError(res, err) {
  if (err && err.isAiReviewError) {
    return res.status(err.status || 400).json({
      error: err.message,
      code: err.code,
      ...(err.details || {}),
    });
  }
  console.error('[AI REVIEW] unexpected error:', err?.message || err);
  return res.status(500).json({ error: 'AI review operation failed' });
}

// GET /admin/ai-drafts/counts — pending / delivery-failed counts for navigation
router.get('/counts', async (req, res) => {
  try {
    const counts = await aiReviewService.getCounts();
    return res.status(200).json({ counts });
  } catch (err) {
    return handleError(res, err);
  }
});

// GET /admin/ai-drafts — list with filters + pagination
router.get('/', async (req, res) => {
  try {
    const result = await aiReviewService.listDrafts({
      status: req.query.status,
      channel: req.query.channel,
      from: req.query.from,
      to: req.query.to,
      search: req.query.search,
      page: req.query.page,
      limit: req.query.limit,
    });
    return res.status(200).json(result);
  } catch (err) {
    return handleError(res, err);
  }
});

// GET /admin/ai-drafts/:draftId — draft detail + scoped context/history
router.get('/:draftId', async (req, res) => {
  try {
    const draft = await aiReviewService.getDraftDetail(req.params.draftId);
    return res.status(200).json({ draft });
  } catch (err) {
    return handleError(res, err);
  }
});

// GET /admin/ai-drafts/:draftId/audit — permanent audit history
router.get('/:draftId/audit', async (req, res) => {
  try {
    const audit = await aiReviewService.getDraftAudit(req.params.draftId);
    return res.status(200).json({ audit });
  } catch (err) {
    return handleError(res, err);
  }
});

// POST /admin/ai-drafts/:draftId/approve — approve original AI text and deliver
router.post('/:draftId/approve', async (req, res) => {
  try {
    const result = await aiReviewService.approveDraft({
      draftId: req.params.draftId,
      actorId: req.mainAdmin.id,
      note: req.body?.note,
      mode: 'approve',
    });
    return res.status(200).json({
      success: true,
      delivered: result.delivered,
      alreadyDelivered: result.alreadyDelivered === true,
      deliveryError: result.deliveryError || null,
      draft: result.draft,
    });
  } catch (err) {
    return handleError(res, err);
  }
});

// POST /admin/ai-drafts/:draftId/edit-approve — save edited version, approve, deliver
router.post('/:draftId/edit-approve', async (req, res) => {
  try {
    const result = await aiReviewService.approveDraft({
      draftId: req.params.draftId,
      actorId: req.mainAdmin.id,
      note: req.body?.note,
      mode: 'edit',
      editedText: req.body?.editedText,
    });
    return res.status(200).json({
      success: true,
      delivered: result.delivered,
      alreadyDelivered: result.alreadyDelivered === true,
      deliveryError: result.deliveryError || null,
      draft: result.draft,
    });
  } catch (err) {
    return handleError(res, err);
  }
});

// POST /admin/ai-drafts/:draftId/reject — reject without sending
router.post('/:draftId/reject', async (req, res) => {
  try {
    const result = await aiReviewService.rejectDraft({
      draftId: req.params.draftId,
      actorId: req.mainAdmin.id,
      reason: req.body?.reason !== undefined ? req.body.reason : req.body?.note,
    });
    return res.status(200).json({
      success: true,
      draft: result.draft,
    });
  } catch (err) {
    return handleError(res, err);
  }
});

// POST /admin/ai-drafts/:draftId/retry-delivery — safe recovery of a failed delivery
router.post('/:draftId/retry-delivery', async (req, res) => {
  try {
    const result = await aiReviewService.retryDelivery({
      draftId: req.params.draftId,
      actorId: req.mainAdmin.id,
    });
    return res.status(200).json({
      success: true,
      delivered: result.delivered,
      alreadyDelivered: result.alreadyDelivered === true,
      deliveryError: result.deliveryError || null,
      draft: result.draft,
    });
  } catch (err) {
    return handleError(res, err);
  }
});

module.exports = router;
