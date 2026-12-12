const mongoose = require('mongoose');
const { buildLegalDefaults } = require('../config/legalDefaults');

const legalPageSchema = new mongoose.Schema({
  contentDraft: { type: mongoose.Schema.Types.Mixed, default: null, select: false },
  contentPublishedAt: { type: Date, default: null },
  contentPublishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  slug: {
    type: String,
    required: true,
    unique: true,
    enum: ['privacy-policy', 'terms-of-service', 'refund-policy', 'account-deletion', 'contact-us', 'about']
  },
  title: {
    type: String,
    required: true
  },
  content: {
    type: String,
    required: true,
    default: ''
  },
  lastUpdated: {
    type: Date,
    default: Date.now
  },
  updatedBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User'
  },
  isPublished: {
    type: Boolean,
    default: false
  },
  metaDescription: {
    type: String,
    default: ''
  }
}, {
  timestamps: true
});

// Index for faster lookups
legalPageSchema.index({ slug: 1 });

/**
 * Default legal page content.
 *
 * Single source of truth lives in src/config/legalDefaults.js so that the seed
 * below and the force-update migration in src/scripts/refreshLegalPages.js can
 * never drift apart.
 */
legalPageSchema.statics.getDefaults = function getDefaults() {
  return buildLegalDefaults();
};

// Static method to get or create default pages
legalPageSchema.statics.ensureDefaults = async function() {
  const defaults = this.getDefaults();

  for (const page of defaults) {
    if (await this.exists({ slug: page.slug })) continue;
    try {
      // A legal page seeded from the canonical defaults is meant to be publicly
      // reachable: the public routes only serve isPublished:true documents, so
      // seeding unpublished would leave a required URL (for example
      // /public/legal/account-deletion) permanently 404 after a deploy.
      // Insert-only, so an existing page's publish state is never changed here.
      await this.create({ ...page, isPublished: true });
    } catch (err) {
      if (err.code !== 11000 || !await this.exists({ slug: page.slug })) throw err;
      console.log('[LEGAL SEED] Default page already created concurrently:', page.slug);
    }
  }
};

module.exports = mongoose.model('LegalPage', legalPageSchema);
