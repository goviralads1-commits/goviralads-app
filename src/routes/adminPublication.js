const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const { Task } = require('../models/Task');
const Settings = require('../models/Settings');
const LegalPage = require('../models/LegalPage');
const CreditPlan = require('../models/CreditPlan');
const { FIELDS, pickContent, stageContent, publishContent } = require('../services/contentPublicationService');
const router = express.Router();

async function mainAdmin(req, res, next) {
  const user = await User.findById(req.user.id).select('role customRole');
  if (!user || user.role !== 'ADMIN' || user.customRole) return res.status(403).json({ error: 'Main Admin access required.' });
  return next();
}
function target(kind, id) {
  if (kind === 'identity') return [Settings, { key: 'global' }];
  if (kind === 'legal') return [LegalPage, { slug: id }];
  if (kind === 'creditPlan' && mongoose.isValidObjectId(id)) return [CreditPlan, { _id: id }];
  if (kind === 'plan' && mongoose.isValidObjectId(id)) return [Task, { _id: id, isListedInPlans: true, clientId: null }];
  throw Object.assign(new Error('Invalid content target'), { status: 400 });
}
function fail(res, err) { return res.status(err.status || 400).json({ error: err.message }); }

router.get('/publication/:kind/:id', mainAdmin, async (req, res) => {
  try {
    const { kind, id } = req.params;
    const [Model, filter] = target(kind, id);
    const doc = await Model.findOne(filter).select('+contentDraft');
    if (!doc) return res.status(404).json({ error: 'Content not found' });
    const suggested = kind === 'legal' ? LegalPage.getDefaults().find(page => page.slug === id) : null;
    // Availability is applied directly to the live record, so it is reported
    // alongside the publishable content for the review panel's status line.
    const published = pickContent(kind, doc.toObject());
    if (kind === 'plan') published.isActivePlan = doc.isActivePlan === true;
    return res.json({ published, draft: doc.contentDraft || null, version: doc.updatedAt?.toISOString(), suggested });
  } catch (err) { return fail(res, err); }
});
router.patch('/publication/:kind/:id', mainAdmin, async (req, res) => {
  try {
    const { kind, id } = req.params;
    const [Model, filter] = target(kind, id);
    const doc = await stageContent(Model, filter, kind, req.body, req.user.id);
    return res.json({ draft: doc.contentDraft, message: 'Draft saved. Public content is unchanged.' });
  } catch (err) { return fail(res, err); }
});
router.post('/publication/:kind/:id/publish', mainAdmin, async (req, res) => {
  try {
    const { kind, id } = req.params;
    const [Model, filter] = target(kind, id);
    await publishContent(Model, filter, kind, req.body?.revision, req.user.id);
    return res.json({ success: true });
  } catch (err) { return fail(res, err); }
});
// Abandons a saved draft without touching the live record, so a stale edit
// (for example an unfinished visibility change) can be cleared safely.
router.delete('/publication/:kind/:id/draft', mainAdmin, async (req, res) => {
  try {
    const { kind, id } = req.params;
    const [Model, filter] = target(kind, id);
    const query = { ...filter };
    if (req.query.revision) query['contentDraft.revision'] = req.query.revision;
    const doc = await Model.findOneAndUpdate(query, { $set: { contentDraft: null } }, { new: true }).select('+contentDraft');
    if (!doc) return res.status(404).json({ error: 'Content not found' });
    return res.json({ success: true, draft: doc.contentDraft || null });
  } catch (err) { return fail(res, err); }
});

// Existing plan editors keep their APIs; public edits become drafts. Operational
// task updates continue through their original validation/refund guards.
router.patch('/tasks/:taskId', async (req, res, next) => {
  try {
    const body = req.body || {};
    if (Object.keys(body).some(key => key.includes('.') || key.startsWith('$') || key.startsWith('contentDraft') || key.startsWith('contentPublished') || key === 'isListedInPlans')) {
      return res.status(400).json({ error: 'Protected publication field. Use the review/publish workflow.' });
    }
    const publicKeys = FIELDS.plan.filter(key => body[key] !== undefined);
    if (!publicKeys.length) return next();
    const plan = await Task.findById(req.params.taskId).select('isListedInPlans clientId');
    if (!plan?.isListedInPlans || plan.clientId) return next();
    return mainAdmin(req, res, async () => {
      try {
        await stageContent(Task, { _id: plan._id, isListedInPlans: true }, 'plan', body, req.user.id);
        for (const key of publicKeys) delete body[key];
        delete body._contentVersion;
        if (Object.keys(body).length) return next();
        return res.json({ success: true, message: 'Draft saved. Review and publish separately.' });
      } catch (err) { return fail(res, err); }
    });
  } catch (err) { return fail(res, err); }
});
module.exports = { router, mainAdmin };
