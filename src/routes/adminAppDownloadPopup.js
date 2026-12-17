// ================== ADMIN MANUAL APP DOWNLOAD POPUP ==================
// Manual, one-time promotional popup control for a selected client.
//
// SAFETY DESIGN (all enforced server-side, never relying on frontend hiding):
//  - authenticateJWT + requireAdmin on the whole router
//  - managers (customRole admins) only see/send to clients assigned to them
//  - only ACTIVE, non-deleted CLIENT accounts are eligible
//  - sending requires the existing Settings.downloadApp link to be enabled + valid
//  - only ONE undisplayed (PENDING) send can exist per client; the partial unique
//    index on the model is the final race guard
//  - history is retained forever; a later manual send creates a new record
//  - no automatic sending, scheduling, email or push campaign is performed here

const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();

const { authenticateJWT } = require('../middleware/auth');
const { requireAdmin } = require('../middleware/authorization');

const User = require('../models/User');
const Settings = require('../models/Settings');
const AppDownloadPopupSend = require('../models/AppDownloadPopupSend');
const {
  POPUP_STATUS,
  sanitizeDownloadApp,
  serializeAppDownloadPopupSend,
} = require('../services/appDownloadPopupService');
const { resolveAssignedClientIds } = require('../services/staffClientScope');

router.use(authenticateJWT);
router.use(requireAdmin);

const HISTORY_LIMIT = 50;

async function authorizeClientAccess(req, res) {
  const caller = await User.findById(req.user.id).populate('customRole');
  if (!caller) {
    res.status(403).json({ error: 'Forbidden' });
    return null;
  }

  const isMainAdmin = caller.role === 'ADMIN' && !caller.customRole;
  const { clientId } = req.params;
  if (!mongoose.isValidObjectId(clientId)) {
    res.status(400).json({ error: 'Invalid client id' });
    return null;
  }

  const client = await User.findOne({ _id: clientId, role: 'CLIENT', isDeleted: { $ne: true } })
    .select('_id identifier status profile.name')
    .exec();
  if (!client) {
    res.status(404).json({ error: 'Client not found' });
    return null;
  }

  if (!isMainAdmin) {
    const assignedClientIds = await resolveAssignedClientIds(caller._id);
    if (!assignedClientIds.includes(String(client._id))) {
      res.status(403).json({ error: 'This client is not assigned to you' });
      return null;
    }
  }

  return { caller, client, isMainAdmin };
}

function getEligibility(client, downloadApp) {
  if (client.status !== 'ACTIVE') {
    return { eligible: false, reason: 'Only active client accounts can receive the app download popup' };
  }
  if (!downloadApp.enabled) {
    return { eligible: false, reason: 'Enable and save a valid App Download URL in Admin Settings first' };
  }
  return { eligible: true, reason: null };
}

// GET /admin/clients/:clientId/app-download-popup
// Status, eligibility, pending send and full manual-send history for one client.
router.get('/clients/:clientId/app-download-popup', async (req, res) => {
  try {
    const access = await authorizeClientAccess(req, res);
    if (!access) return;
    const { client } = access;

    const settings = await Settings.getSettings();
    const downloadApp = sanitizeDownloadApp(settings && settings.downloadApp);
    const { eligible, reason } = getEligibility(client, downloadApp);

    const historyDocs = await AppDownloadPopupSend.find({ recipientId: client._id })
      .sort({ sentAt: -1, createdAt: -1 })
      .limit(HISTORY_LIMIT)
      .populate('sentBy', 'identifier profile.name')
      .lean()
      .exec();

    const history = historyDocs.map(serializeAppDownloadPopupSend);
    const pending = history.find((item) => item.status === POPUP_STATUS.PENDING) || null;
    const lastShown = history.find((item) => item.shownAt) || null;

    return res.json({
      success: true,
      downloadApp,
      client: {
        id: String(client._id),
        identifier: client.identifier,
        name: client.profile?.name || '',
        status: client.status,
      },
      eligible,
      eligibilityReason: reason,
      pending,
      lastSentAt: history[0]?.sentAt || null,
      lastShownAt: lastShown?.shownAt || null,
      history,
    });
  } catch (err) {
    console.error('[APP POPUP] Load status error:', err.message);
    return res.status(500).json({ error: 'Failed to load app download popup status' });
  }
});

// POST /admin/clients/:clientId/app-download-popup
// Queues one manual, one-time popup for the client to claim on their next check.
router.post('/clients/:clientId/app-download-popup', async (req, res) => {
  try {
    const access = await authorizeClientAccess(req, res);
    if (!access) return;
    const { caller, client } = access;

    const settings = await Settings.getSettings();
    const downloadApp = sanitizeDownloadApp(settings && settings.downloadApp);
    const { eligible, reason } = getEligibility(client, downloadApp);
    if (!eligible) {
      return res.status(400).json({ error: reason });
    }

    const existingPending = await AppDownloadPopupSend.findOne({
      recipientId: client._id,
      status: POPUP_STATUS.PENDING,
    }).exec();
    if (existingPending) {
      return res.status(409).json({
        error: 'An app download popup is already pending for this client. It can be sent again after it is shown.',
      });
    }

    let send;
    try {
      send = await AppDownloadPopupSend.create({
        recipientId: client._id,
        sentBy: caller._id,
        status: POPUP_STATUS.PENDING,
        sentAt: new Date(),
      });
    } catch (createErr) {
      if (createErr && createErr.code === 11000) {
        return res.status(409).json({
          error: 'An app download popup is already pending for this client. It can be sent again after it is shown.',
        });
      }
      throw createErr;
    }

    await send.populate('sentBy', 'identifier profile.name').catch(() => {});
    const record = serializeAppDownloadPopupSend(send);

    console.log(`[APP POPUP] Manual popup queued for client ${client._id} by ${caller._id}`);
    return res.status(201).json({
      success: true,
      message: 'App download popup queued. It will be shown once the client opens or refreshes the app.',
      record,
    });
  } catch (err) {
    console.error('[APP POPUP] Send error:', err.message);
    return res.status(500).json({ error: 'Failed to send app download popup' });
  }
});

module.exports = router;

