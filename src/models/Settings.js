const mongoose = require('mongoose');

// Single source of truth for the default "Plan Inquiry" WhatsApp Business number.
// Referenced by the schema default below and by the API fallbacks, so the number
// is never hardcoded throughout the application.
const DEFAULT_PLAN_INQUIRY_WHATSAPP = '9773643293';

// Singleton settings document for agency/invoice branding
const settingsSchema = new mongoose.Schema(
  {
    // Singleton identifier (always 'global')
    key: {
      type: String,
      default: 'global',
      unique: true,
      immutable: true,
    },
    contentDraft: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
    contentPublishedAt: { type: Date, default: null },
    contentPublishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    // Agency branding
    agencyName: {
      type: String,
      trim: true,
      default: 'Go Viral Ads',
    },
    agencyAddress: {
      type: String,
      trim: true,
      default: '',
    },
    supportEmail: {
      type: String,
      trim: true,
      default: '',
    },
    gstNumber: {
      type: String,
      trim: true,
      default: '',
    },
    logoUrl: {
      type: String,
      trim: true,
      default: '',
    },
    // Additional optional fields for future
    phoneNumber: {
      type: String,
      trim: true,
      default: '',
    },
    websiteUrl: {
      type: String,
      trim: true,
      default: '',
    },
    whatsappNumber: {
      type: String,
      trim: true,
      default: '',
    },
    // Dedicated WhatsApp Business number powering the "Plan Inquiry" click-to-chat
    // buttons on the public marketplace (Plans list + Plan detail). Kept separate
    // from `whatsappNumber` (the general agency contact shown on the login screen)
    // so the two can be configured independently without changing existing
    // behaviour. Admin-editable only; defaults to the business number.
    planInquiryWhatsApp: {
      type: String,
      trim: true,
      default: DEFAULT_PLAN_INQUIRY_WHATSAPP,
    },
    // Master switch for the public "Inquire on WhatsApp" buttons on Plans list +
    // Plan detail. Hidden (OFF) by default so Plan Support Chat is the primary
    // inquiry channel; an admin can turn WhatsApp inquiry back on without touching
    // the stored number above. Does not affect any other WhatsApp usage.
    planInquiryWhatsAppEnabled: {
      type: Boolean,
      default: false,
    },
    // Wallet recharge UPI collection account. Admin-editable only — the UPI ID is
    // never hardcoded. Disabled by default so the existing manual UTR recharge
    // flow keeps working unchanged until an admin configures and enables it.
    upiEnabled: {
      type: Boolean,
      default: false,
    },
    upiId: {
      type: String,
      trim: true,
      default: '',
    },
    upiPayeeName: {
      type: String,
      trim: true,
      default: 'Go Viral Ads',
    },
    socialLinks: {
      facebook: { type: String, trim: true, default: '' },
      instagram: { type: String, trim: true, default: '' },
      twitter: { type: String, trim: true, default: '' },
      linkedin: { type: String, trim: true, default: '' },
      youtube: { type: String, trim: true, default: '' },
    },

    // "Download App" link shown in the public website footer beside the social icons.
    // Disabled by default so nothing renders until an admin turns it on and saves a
    // URL. The URL is intentionally free-form (http/https only) — it is never
    // hardcoded to a store listing, so the same field serves a future Play Store URL,
    // an APK mirror, or any other destination the business chooses.
    downloadApp: {
      enabled: { type: Boolean, default: false },
      url: { type: String, trim: true, default: '' },
    },

    // Subscription Renewal Reminder configuration
    subscriptionReminders: {
      enabled: { type: Boolean, default: true },
      beforeExpiry: {
        enabled: { type: Boolean, default: true },
        days: { type: [Number], default: [7, 3, 1] },
      },
      afterExpiry: {
        enabled: { type: Boolean, default: true },
        days: { type: [Number], default: [1, 3, 7] },
      },
      inAppEnabled: { type: Boolean, default: true },
      emailEnabled: { type: Boolean, default: true },

      // Customizable message templates (all optional — fallback to hardcoded defaults)
      // Supported placeholders: [CLIENT_NAME] [PLAN_NAME] [EXPIRY_DATE] [CREDITS] [DAYS] [RENEW_URL]
      messages: {
        beforeExpiry: {
          inAppTitle:   { type: String, trim: true, default: undefined },
          inAppMessage: { type: String, trim: true, default: undefined },
          emailSubject: { type: String, trim: true, default: undefined },
          emailBody:    { type: String, trim: true, default: undefined },
        },
        afterExpiry: {
          inAppTitle:   { type: String, trim: true, default: undefined },
          inAppMessage: { type: String, trim: true, default: undefined },
          emailSubject: { type: String, trim: true, default: undefined },
          emailBody:    { type: String, trim: true, default: undefined },
        },
      },
    },
  },
  {
    timestamps: true,
  }
);

// Static method to get or create singleton settings
settingsSchema.statics.getSettings = async function () {
  let settings = await this.findOne({ key: 'global' });
  if (!settings) {
    try {
      settings = await this.create({ key: 'global' });
    } catch (err) {
      if (err.code !== 11000) throw err;
      settings = await this.findOne({ key: 'global' });
      if (!settings) throw err;
      console.log('[SETTINGS] Global settings already created concurrently');
    }
  }
  return settings;
};

// Static method to update settings (upsert)
settingsSchema.statics.updateSettings = async function (updates) {
  const settings = await this.findOneAndUpdate(
    { key: 'global' },
    { $set: updates },
    { new: true, upsert: true, runValidators: true }
  );
  return settings;
};

const Settings = mongoose.model('Settings', settingsSchema);

// Expose the default so API handlers can fall back to it for settings documents
// created before this field existed (Mongoose defaults only apply on create).
Settings.DEFAULT_PLAN_INQUIRY_WHATSAPP = DEFAULT_PLAN_INQUIRY_WHATSAPP;

module.exports = Settings;
