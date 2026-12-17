const { POPUP_STATUS, POPUP_OUTCOME } = require('../models/AppDownloadPopupSend');

// Same safety rule as the public footer link: only an enabled, absolute
// http/https URL may ever reach a Download App button. The destination is always
// read from Settings.downloadApp and is never hardcoded here.
const DOWNLOAD_APP_URL_MAX_LENGTH = 2048;

function sanitizeDownloadApp(downloadApp) {
  const stored = downloadApp || {};
  const url = String(stored.url || '').trim();
  if (!stored.enabled || !url || url.length > DOWNLOAD_APP_URL_MAX_LENGTH) {
    return { enabled: false, url: '' };
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { enabled: false, url: '' };
    }
  } catch {
    return { enabled: false, url: '' };
  }
  return { enabled: true, url };
}

function serializeAppDownloadPopupSend(doc) {
  if (!doc) return null;
  const value = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  if (!value) return null;

  let sentBy = null;
  if (value.sentBy && typeof value.sentBy === 'object') {
    const id = value.sentBy._id || value.sentBy.id || '';
    if (id || value.sentBy.identifier) {
      sentBy = {
        id: id ? String(id) : null,
        identifier: value.sentBy.identifier || '',
        name: value.sentBy.profile?.name || '',
      };
    }
  } else if (value.sentBy) {
    sentBy = { id: String(value.sentBy), identifier: '', name: '' };
  }

  return {
    id: String(value._id || value.id || ''),
    recipientId: value.recipientId ? String(value.recipientId) : '',
    status: value.status || POPUP_STATUS.PENDING,
    sentAt: value.sentAt || null,
    shownAt: value.shownAt || null,
    outcome: value.outcome || null,
    outcomeAt: value.outcomeAt || null,
    sentBy,
  };
}

function isConfiguredDownloadApp(settings) {
  return sanitizeDownloadApp(settings && settings.downloadApp).enabled;
}

module.exports = {
  DOWNLOAD_APP_URL_MAX_LENGTH,
  POPUP_STATUS,
  POPUP_OUTCOME,
  sanitizeDownloadApp,
  isConfiguredDownloadApp,
  serializeAppDownloadPopupSend,
};
