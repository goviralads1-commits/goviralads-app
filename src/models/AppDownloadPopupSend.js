const mongoose = require('mongoose');

// One document per manual Admin send. A PENDING record is the single queued
// trigger for one specific client; claiming it (PENDING -> SHOWN) is atomic, so
// refreshes, multiple tabs and repeated checks can never display it twice.
const POPUP_STATUS = Object.freeze({
  PENDING: 'PENDING',
  SHOWN: 'SHOWN',
});

const POPUP_OUTCOME = Object.freeze({
  DOWNLOAD_CLICKED: 'DOWNLOAD_CLICKED',
  CLOSED: 'CLOSED',
});

const appDownloadPopupSendSchema = new mongoose.Schema(
  {
    recipientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    sentBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    status: {
      type: String,
      enum: Object.values(POPUP_STATUS),
      default: POPUP_STATUS.PENDING,
      required: true,
    },
    sentAt: {
      type: Date,
      default: Date.now,
      required: true,
    },
    shownAt: {
      type: Date,
      default: null,
    },
    outcome: {
      type: String,
      enum: Object.values(POPUP_OUTCOME),
      default: null,
    },
    outcomeAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

appDownloadPopupSendSchema.index({ recipientId: 1, sentAt: -1 });

// At most ONE undisplayed manual send may exist per client. Once shown, a later
// manual re-send creates a new history row instead of recycling the old one.
appDownloadPopupSendSchema.index(
  { recipientId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: POPUP_STATUS.PENDING },
    name: 'one_pending_app_download_popup_per_recipient',
  }
);

const AppDownloadPopupSend = mongoose.model('AppDownloadPopupSend', appDownloadPopupSendSchema);

AppDownloadPopupSend.POPUP_STATUS = POPUP_STATUS;
AppDownloadPopupSend.POPUP_OUTCOME = POPUP_OUTCOME;

module.exports = AppDownloadPopupSend;
module.exports.POPUP_STATUS = POPUP_STATUS;
module.exports.POPUP_OUTCOME = POPUP_OUTCOME;
