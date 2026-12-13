const { randomUUID } = require('node:crypto');

// Marketplace availability (isActivePlan) and the assigned category are
// operational controls, not public copy. They are applied to the live record
// immediately, so Hide/Publish and the Category selector take effect on the
// client site as soon as an Admin saves them. Everything else remains a draft
// until it is reviewed and published.
const FIELDS = Object.freeze({
  plan: ['title', 'description', 'creditCost', 'offerPrice', 'originalPrice', 'upiPrice', 'estimatedResults', 'campaignDurationDays', 'allInclusive', 'serviceConditions', 'shortfallPolicy', 'deliveryDuration', 'deliveryDurationUnit', 'planIncluded', 'planExcluded', 'planRevisions', 'visibility', 'allowedClients', 'targetClients', 'publicNotes', 'featureImage', 'planMedia', 'countdownEndDate', 'quantity', 'showQuantityToClient', 'showCreditsToClient', 'progressTarget', 'milestones', 'requireLink', 'requireCustomInput', 'customInputLabel', 'customInputPlaceholder', 'isFeatured', 'isPopular', 'isNew'],
  identity: ['agencyName', 'agencyAddress', 'supportEmail', 'phoneNumber', 'websiteUrl', 'whatsappNumber', 'logoUrl', 'socialLinks', 'planInquiryWhatsApp', 'planInquiryWhatsAppEnabled', 'downloadApp'],
  legal: ['title', 'content', 'metaDescription', 'isPublished'],
  creditPlan: ['name', 'price', 'credits', 'bonusCredits', 'type', 'description', 'displayOrder', 'isActive', 'validityDays', 'visibility', 'visibleToUsers'],
});
function pickContent(kind, value) {
  return Object.fromEntries(FIELDS[kind].filter(key => value[key] !== undefined).map(key => [key, value[key]]));
}
function publicationError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
function validateContent(kind, values, publishing = false) {
  for (const field of ['upiPrice', 'creditCost', 'offerPrice', 'originalPrice', 'campaignDurationDays', 'deliveryDuration']) {
    if (values[field] != null && (!Number.isFinite(Number(values[field])) || Number(values[field]) < 0)) {
      throw publicationError(`${field} must be a non-negative number or empty.`);
    }
  }
  if (values.upiPrice != null && (Number(values.upiPrice) < 1 || Math.abs(Number(values.upiPrice) * 100 - Math.round(Number(values.upiPrice) * 100)) > 0.000001)) throw publicationError('UPI price must be at least ₹1 with at most two decimal places, or left unconfigured.');
  if (values.campaignDurationDays != null && (!Number.isInteger(Number(values.campaignDurationDays)) || Number(values.campaignDurationDays) < 1)) throw publicationError('Campaign duration must be a positive whole number of days.');
  if (values.allInclusive != null && typeof values.allInclusive !== 'boolean') throw publicationError('All-inclusive must be a boolean or unconfirmed.');
  if (kind === 'plan') {
    if (values.deliveryDuration != null && (!Number.isInteger(Number(values.deliveryDuration)) || Number(values.deliveryDuration) < 1)) throw publicationError('Delivery Time must be a positive whole number of working days.');
    if (values.planRevisions != null && (!Number.isInteger(Number(values.planRevisions)) || Number(values.planRevisions) < 0)) throw publicationError('Revisions must be a whole number of zero or more.');
    for (const field of ['planIncluded', 'planExcluded']) {
      if (values[field] !== undefined && !Array.isArray(values[field])) throw publicationError(`${field} must be a list of items.`);
    }
  }
  if (kind === 'creditPlan') {
    if (!values.name?.trim() || !Number.isFinite(values.price) || values.price < 100 || Math.abs(values.price * 100 - Math.round(values.price * 100)) > 0.000001) throw publicationError('Credit packages require a name and a price of at least ₹100 with at most two decimal places.');
    for (const field of ['credits', 'bonusCredits', 'validityDays']) {
      if (!Number.isSafeInteger(values[field]) || values[field] < (field === 'validityDays' ? 1 : 0)) throw publicationError(`${field} must be a valid whole number.`);
    }
    if (values.credits + values.bonusCredits <= 0) throw publicationError('A credit package must issue credits.');
  }
  if (kind === 'identity') {
    for (const value of [values.websiteUrl, values.logoUrl, ...Object.values(values.socialLinks || {}), values.downloadApp?.url]) {
      if (!value) continue;
      let url;
      try { url = new URL(value); } catch { throw publicationError('Public links must be absolute HTTP or HTTPS URLs.'); }
      if (!['https:', 'http:'].includes(url.protocol) || String(value).length > 2048) throw publicationError('Invalid public link.');
    }
    if (values.supportEmail && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(values.supportEmail)) throw publicationError('Enter a valid contact email.');
    if (values.downloadApp?.enabled && !values.downloadApp.url) throw publicationError('An enabled app link requires a URL.');
  }
  if (publishing && kind === 'legal' && values.isPublished && (!values.title?.trim() || !values.content?.trim())) throw publicationError('Public pages require a title and content.');
  if (publishing && /TaskFlow\s*[-_]?\s*Pro|\[CONFIRM|\[Your /i.test(JSON.stringify(values))) throw publicationError('Resolve legacy branding and owner-confirmation placeholders before publication.');
  if (publishing && kind === 'plan' && values.isActivePlan !== false) {
    if (!values.title?.trim() || !values.description?.trim()) throw publicationError('Review the plan title and description before publication.');
    if (values.allInclusive == null || !values.serviceConditions?.trim()) throw publicationError('Confirm package inclusions and service conditions before publication.');
    if (values.estimatedResults?.trim() && !values.shortfallPolicy?.trim()) throw publicationError('Add the Admin-reviewed shortfall policy for estimated campaigns.');
  }
}
async function stageContent(Model, filter, kind, values, actor) {
  const doc = await Model.findOne(filter).select('+contentDraft');
  if (!doc) throw publicationError('Content not found', 404);
  if (values._contentVersion !== undefined && values._contentVersion !== doc.updatedAt?.toISOString()) throw publicationError('Content changed. Reload the editor before saving.', 409);
  const incoming = pickContent(kind, values);
  if (kind === 'plan') {
    for (const field of ['deliveryDuration', 'planRevisions']) {
      if (incoming[field] === '') incoming[field] = null;
    }
    if (incoming.deliveryDuration != null) incoming.deliveryDurationUnit = 'WORKING_DAYS';
    for (const field of ['planIncluded', 'planExcluded']) {
      if (Array.isArray(incoming[field])) incoming[field] = incoming[field].map(item => String(item || '').trim()).filter(Boolean).slice(0, 30);
    }
  }
  const merged = { ...pickContent(kind, doc.toObject()), ...(doc.contentDraft?.values || {}), ...incoming };
  if (kind === 'identity') {
    for (const key of ['socialLinks', 'downloadApp']) {
      if (values[key] && typeof values[key] === 'object' && !Array.isArray(values[key])) {
        merged[key] = { ...(doc.toObject()[key] || {}), ...(doc.contentDraft?.values?.[key] || {}), ...values[key] };
      }
    }
  }
  validateContent(kind, merged);
  const candidate = new Model({ ...doc.toObject(), ...merged });
  const validation = candidate.validateSync(FIELDS[kind]);
  if (validation) throw publicationError(validation.message);
  const normalized = pickContent(kind, candidate.toObject());
  const draft = { revision: randomUUID(), values: normalized, savedBy: actor, savedAt: new Date() };
  const result = await Model.findOneAndUpdate(
    { ...filter, updatedAt: doc.updatedAt }, { $set: { contentDraft: draft } }, { new: true }
  ).select('+contentDraft');
  if (!result) throw publicationError('Content changed. Reload and review before saving.', 409);
  return result;
}
async function publishContent(Model, filter, kind, revision, actor) {
  const doc = await Model.findOne(filter).select('+contentDraft');
  if (!doc?.contentDraft || doc.contentDraft.revision !== revision) throw publicationError('Draft changed or is missing. Review the latest saved draft.', 409);
  const values = pickContent(kind, doc.contentDraft.values);
  // isActivePlan is no longer part of the draft payload. The gate still uses
  // the live flag so a deliberately hidden plan can publish unfinished content
  // exactly as before.
  validateContent(kind, kind === 'plan' ? { ...values, isActivePlan: doc.isActivePlan } : values, true);
  const now = new Date();
  const result = await Model.findOneAndUpdate(
    { ...filter, 'contentDraft.revision': revision, updatedAt: doc.updatedAt },
    { $set: { ...values, contentDraft: null, contentPublishedAt: now, contentPublishedBy: actor, ...(kind === 'legal' ? { lastUpdated: now, updatedBy: actor } : {}) } },
    { new: true, runValidators: true }
  );
  if (!result) throw publicationError('Content changed while publishing. Review again.', 409);
  return result;
}
module.exports = { FIELDS, pickContent, validateContent, stageContent, publishContent };
