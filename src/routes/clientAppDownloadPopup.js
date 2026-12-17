// ================== CLIENT APP DOWNLOAD POPUP DELIVERY ==================
// Delivers Admin-sent manual popups to the signed-in client's own account.
//
// SAFETY DESIGN:
//  - authenticateJWT + requireClient on the whole router
//  - every query is scoped to req.user.id; a client can never see or claim
//    another client's popup, and no client-supplied id is trusted for identity
//  - GET pending is read-only (never marks anything shown)
//  - claim is a single atomic PENDING -> SHOWN update, so refresh, retries and
//    concurrent tabs produce exactly one successful display
//  - outcome is optional and only records how an already-shown popup ended
//  - the Download URL is read live from the existing Settings.downloadApp config

const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();

const { authenticateJWT } = require('../middleware/auth');
const { requireClient } = require('../middleware/authorization');

const Settings = require('../models/Settings');
const AppDownloadPopupSend = require('../models/AppDownloadPopupSend');
const {
  POPUP_STATUS,
  POPUP_OUTCOME,
  sanitizeDownloadApp,
} = require('../services/appDownloadPopupService');

router.use(authenticateJWT);
router.use(requireClient);

async function readDownloadApp() {
  const settings = await Settings.getSettings();
  return sanitizeDownloadApp(settings && settings.downloadApp);
}

// GET /client/app-download-popup/pending
// Lightweight check for a single queued manual popup. Does not mark it shown.
router.get('/pending', async (req, res) => {
  try {
    const downloadApp = await readDownloadApp();
    if (!downloadApp.enabled) {
      return res.json({ hasPending: false });
    }

    const send = await AppDownloadPopupSend.findOne({
      recipientId: req.user.id,
      status: POPUP_STATUS.PENDING,
    })
      .sort({ sentAt: 1 })
      .select('_id sentAt')
      .lean()
      .exec();

    if (!send) return res.json({ hasPending: false });

    return res.json({
      hasPending: true,
      popup: {
        id: String(send._id),
        sentAt: send.sentAt,
        downloadUrl: downloadApp.url,
      },
    });
  } catch (err) {
    console.error('[APP POPUP] Pending check error:', err.message);
    return res.status(500).json({ error: 'Failed to check pending app download popup' });
  }
});

// POST /client/app-download-popup/:sendId/claim
// Atomically marks the client's pending popup as SHOWN and returns the live
// Download URL. Only the first caller wins; all later calls get 409.
router.post('/:sendId/claim', async (req, res) => {
  try {
    const { sendId } = req.params;
    if (!mongoose.isValidObjectId(sendId)) {
      return res.status(400).json({ error: 'Invalid popup id' });
    }

    const downloadApp = await readDownloadApp();
    if (!downloadApp.enabled) {
      return res.status(409).json({
        error: 'The app download link is not currently available',
        code: 'POPUP_UNAVAILABLE',
      });
    }

    const shownAt = new Date();
    const updated = await AppDownloadPopupSend.findOneAndUpdate(
      {
        _id: sendId,
        recipientId: req.user.id,
        status: POPUP_STATUS.PENDING,
      },
      {
        $set: {
          status: POPUP_STATUS.SHOWN,
          shownAt,
        },
      },
      { new: true }
    )
      .lean()
      .exec();

    if (!updated) {
      const exists = await AppDownloadPopupSend.exists({
        _id: sendId,
        recipientId: req.user.id,
      });
      if (exists) {
        return res.status(409).json({
          error: 'This app download popup has already been shown',
          code: 'ALREADY_SHOWN',
        });
      }
      return res.status(404).json({ error: 'Popup not found' });
    }

    return res.json({
      success: true,
      popup: {
        id: String(updated._id),
        sentAt: updated.sentAt,
        shownAt: updated.shownAt,
        downloadUrl: downloadApp.url,
      },
    });
  } catch (err) {
    console.error('[APP POPUP] Claim error:', err.message);
    return res.status(500).json({ error: 'Failed to open app download popup' });
  }
});

// POST /client/app-download-popup/:sendId/outcome
// Records how a shown popup ended (Download clicked or closed). Ignoring the
// popup simply leaves outcome null; the popup is still SHOWN and never repeats.
router.post('/:sendId/outcome', async (req, res) => {
  try {
    const { sendId } = req.params;
    if (!mongoose.isValidObjectId(sendId)) {
      return res.status(400).json({ error: 'Invalid popup id' });
    }

    const { outcome } = req.body || {};
    if (!Object.values(POPUP_OUTCOME).includes(outcome)) {
      return res.status(400).json({ error: 'Invalid popup outcome' });
    }

    const outcomeAt = new Date();
    const updated = await AppDownloadPopupSend.findOneAndUpdate(
      {
        _id: sendId,
        recipientId: req.user.id,
        status: POPUP_STATUS.SHOWN,
        outcome: null,
      },
      {
        $set: {
          outcome,
          outcomeAt,
        },
      },
      { new: true }
    )
      .lean()
      .exec();

    if (!updated) {
      // First recorded outcome is final; retries or competing events are idempotent.
      const existing = await AppDownloadPopupSend.findOne({
        _id: sendId,
        recipientId: req.user.id,
        status: POPUP_STATUS.SHOWN,
      })
        .select('outcome outcomeAt')
        .lean()
        .exec();
      if (existing) {
        return res.json({
          success: true,
          outcome: existing.outcome,
          outcomeAt: existing.outcomeAt,
        });
      }
      return res.status(404).json({ error: 'Popup not found or not shown yet' });
    }

    return res.json({
      success: true,
      outcome: updated.outcome,
      outcomeAt: updated.outcomeAt,
    });
  } catch (err) {
    console.error('[APP POPUP] Outcome error:', err.message);
    return res.status(500).json({ error: 'Failed to record popup outcome' });
  }
});

module.exports = router;
