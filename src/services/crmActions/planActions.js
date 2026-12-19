'use strict';

// =============================================================================
// Extracted CRM plan operations.
//
// A "plan" is a Task document flagged isListedInPlans: true with clientId: null.
// There is no separate Plan collection, so these helpers reuse the same Task
// model, the same publication service and - for creation - the exact validation
// the admin "Create Plan" form has always run. That validation was moved here
// verbatim from POST /admin/tasks/assign so the route and Manager AI cannot
// drift apart.
//
// Two write lanes, matching how the Admin panel already behaves:
//
//   * OPERATIONAL lane (isActivePlan, categoryId, allowAssignedMilestoneEdit) is
//     applied to the live document immediately, because
//     contentPublicationService.js:3-7 defines those as marketplace controls
//     rather than public copy. Activating still passes validateContent()'s
//     service-completeness gate.
//
//   * PUBLIC COPY lane (title, description, prices, credits, milestones,
//     visibility - everything in FIELDS.plan) goes through stageContent(), which
//     writes contentDraft only. The live listing is unchanged until the Admin
//     publishes from the plan review panel, exactly as when a human edits it.
//     Manager AI can never publish, so it can never put unreviewed copy in front
//     of clients.
//
// Concurrency: every write re-reads the live document, refuses a drifted preview
// (PREVIEW_STALE) and finishes with a conditional update keyed on the document's
// own updatedAt, so a change that lands between the read and the write aborts the
// operation instead of being overwritten.
// =============================================================================

const { Task, TASK_STATUS } = require('../../models/Task');
const { Category } = require('../../models/Category');
const { PlanInquiry } = require('../../models/PlanInquiry');
const { FIELDS, pickContent, validateContent, stageContent } = require('../contentPublicationService');
const {
  TaskActionError,
  assertTaskPreviewCurrent,
  dateKey,
  toId,
} = require('./taskActions');

const PlanActionError = TaskActionError;

/** Live operational controls. Deliberately excluded from FIELDS.plan. */
const PLAN_OPERATIONAL_FIELDS = Object.freeze(['isActivePlan', 'categoryId', 'allowAssignedMilestoneEdit']);

/** Public marketplace copy. Every one of these must be staged, never written live. */
const PLAN_PUBLIC_FIELDS = Object.freeze([...FIELDS.plan]);

const PLAN_MAX_TEXT_FIELD = 300;
const PLAN_MAX_ITEMS = 30;

function planDriftDigest(plan) {
  const material = [
    plan.status,
    plan.isActivePlan,
    plan.visibility,
    plan.categoryId,
    plan.creditCost,
    plan.offerPrice,
    plan.upiPrice,
    plan.title,
    plan.updatedAt,
    plan.draftRevision || '',
  ].join('|');
  return require('node:crypto').createHash('sha256').update(material).digest('hex').slice(0, 16);
}

/** Flat, comparable view of the plan state an AI preview was drawn from. */
function snapshotPlanFields(plan) {
  const source = plan && typeof plan.toObject === 'function' ? plan.toObject() : (plan || {});
  const snapshot = {
    planId: toId(source._id),
    title: source.title ?? '',
    status: source.status ?? '',
    isActivePlan: source.isActivePlan === true,
    visibility: source.visibility ?? '',
    categoryId: toId(source.categoryId),
    creditCost: Number(source.creditCost) || 0,
    offerPrice: source.offerPrice == null ? null : Number(source.offerPrice),
    upiPrice: source.upiPrice == null ? null : Number(source.upiPrice),
    progressTarget: Number(source.progressTarget) || 0,
    quantity: source.quantity == null ? null : Number(source.quantity),
    deliveryDuration: source.deliveryDuration == null ? null : Number(source.deliveryDuration),
    allowAssignedMilestoneEdit: source.allowAssignedMilestoneEdit === true,
    draftRevision: source.contentDraft?.revision || '',
    updatedAt: source.updatedAt ? new Date(source.updatedAt).toISOString() : '',
    drift: '',
  };
  return { ...snapshot, drift: planDriftDigest(snapshot) };
}

async function loadEditablePlan(planId, deps = {}) {
  const TaskModel = deps.Task || Task;
  // +contentDraft: the unpublished draft is part of the state a preview must be
  // stale-checked against, and stageContent() merges into it rather than
  // replacing it, so the preview has to be able to see what is already staged.
  const plan = await TaskModel.findById(planId).select('+contentDraft').exec();
  if (!plan || plan.isDeleted === true) {
    throw new PlanActionError(404, 'PLAN_NOT_FOUND', 'Plan not found');
  }
  if (plan.isListedInPlans !== true || plan.clientId) {
    throw new PlanActionError(400, 'NOT_A_PLAN', 'This record is an operational task, not a marketplace plan.');
  }
  return plan;
}

/** Plan Support threads still needing an Admin response. */
const OPEN_INQUIRY_STATUSES = Object.freeze(['OPEN', 'IN_PROGRESS', 'AWAITING_CLIENT']);

/**
 * Dependency picture the Admin needs before a risky plan change: how many live
 * purchases point at this plan, and how many enquiries are still open. The delete
 * route already archives rather than removes when tasks reference a plan, so the
 * same signal is surfaced in every plan preview.
 */
async function countPlanUsage(planId, deps = {}) {
  const TaskModel = deps.Task || Task;
  const InquiryModel = deps.PlanInquiry || PlanInquiry;
  const key = toId(planId);
  const purchasedTasks = await TaskModel.countDocuments({ planId: key, isListedInPlans: false })
    .maxTimeMS(3000).exec();
  const openInquiries = await InquiryModel.countDocuments({ planId: key, status: { $in: OPEN_INQUIRY_STATUSES } })
    .maxTimeMS(3000).exec().catch(() => 0);
  return { purchasedTasks, openInquiries };
}

// -----------------------------------------------------------------------------
// Validation extracted verbatim from POST /admin/tasks/assign (PLAN branch)
// -----------------------------------------------------------------------------

function normalizePlanItems(value) {
  return (Array.isArray(value) ? value : [])
    .map(item => String(item || '').trim())
    .filter(Boolean)
    .slice(0, PLAN_MAX_ITEMS);
}

/**
 * Runs the marketplace-listing validation and returns the document the route
 * would have created. Messages are byte-identical to the previous inline blocks
 * so an Admin sees the wording the editor has always produced.
 */
function validatePlanCreation(payload = {}) {
  const {
    title, description, creditCost, priority, publicNotes, internalNotes, progressMode,
    quantity, showQuantityToClient, showCreditsToClient, targetClients, featureImage,
    offerPrice, originalPrice, upiPrice, countdownEndDate, planMedia, progressTarget,
    milestones, autoCompletionCap, categoryId, visibility, allowedClients, requireLink,
    requireCustomInput, customInputLabel, customInputPlaceholder, defaultAssignedUsers,
    defaultCostBreakdown, defaultCommissionRoles, allowAssignedMilestoneEdit,
    deliveryDuration, planIncluded, planExcluded, planRevisions,
  } = payload;

  if (title === undefined || !String(title).trim()) {
    throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Title is required for marketplace listings.');
  }
  // PRICING: two independent denominations. Base Price (INR) -> upiPrice,
  // Offer Price (Credits) -> offerPrice (also becomes creditCost on new plans).
  // Never derive one from the other.
  let planUpiPrice = null;
  if (upiPrice !== undefined && upiPrice !== null && upiPrice !== '') {
    const parsedUpiPrice = Number(upiPrice);
    if (!Number.isFinite(parsedUpiPrice) || parsedUpiPrice < 1
      || Math.abs(parsedUpiPrice * 100 - Math.round(parsedUpiPrice * 100)) > 0.000001) {
      throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Base Price must be at least ₹1 with no more than two decimal places.');
    }
    planUpiPrice = parsedUpiPrice;
  }

  let planOfferPrice;
  if (offerPrice !== undefined && offerPrice !== null && offerPrice !== '') {
    const parsedOfferPrice = Number(offerPrice);
    if (!Number.isFinite(parsedOfferPrice) || parsedOfferPrice <= 0) {
      throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Offer Price must be a positive number of credits.');
    }
    planOfferPrice = parsedOfferPrice;
  }

  const planCreditCost = planOfferPrice !== undefined ? planOfferPrice : Number(creditCost);
  if (!Number.isFinite(planCreditCost) || planCreditCost < 0) {
    throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Offer Price (credits) is required for marketplace listings.');
  }
  if (!progressTarget || progressTarget <= 0) {
    throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Progress Target Goal is required for marketplace listings.');
  }

  if (payload.clientId) {
    throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Product listings cannot have a clientId. Use TASK mode for client assignments.');
  }
  if (payload.startDate) {
    throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Product listings cannot have a startDate. They are evergreen products.');
  }
  if (payload.endDate) {
    throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Product listings cannot have an endDate. They are evergreen products.');
  }

  if (defaultAssignedUsers && Array.isArray(defaultAssignedUsers) && defaultAssignedUsers.length > 0) {
    const seenIds = new Set();
    const totalPct = defaultAssignedUsers.reduce((sum, u) => sum + (Number(u.percentage) || 0), 0);
    if (totalPct > 100) throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: defaultAssignedUsers total percentage cannot exceed 100.');
    for (const u of defaultAssignedUsers) {
      if ((Number(u.percentage) || 0) < 0) throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: defaultAssignedUsers percentage cannot be negative.');
      if (seenIds.has(u.userId)) throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Duplicate userId in defaultAssignedUsers.');
      if (u.userId) seenIds.add(u.userId);
    }
  }
  if (defaultCostBreakdown
    && ((Number(defaultCostBreakdown.expenses) || 0) < 0 || (Number(defaultCostBreakdown.tax) || 0) < 0 || (Number(defaultCostBreakdown.other) || 0) < 0)) {
    throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: defaultCostBreakdown values cannot be negative.');
  }
  if (defaultCommissionRoles && Array.isArray(defaultCommissionRoles) && defaultCommissionRoles.length > 0) {
    const totalPct = defaultCommissionRoles.reduce((sum, r) => sum + (Number(r.percentage) || 0), 0);
    if (totalPct > 100) throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Commission roles total percentage cannot exceed 100.');
    for (const r of defaultCommissionRoles) {
      if (!r.role || !r.role.trim()) throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Commission role name cannot be empty.');
      if ((Number(r.percentage) || 0) < 0) throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Commission role percentage cannot be negative.');
    }
  }

  let planDeliveryDuration = null;
  if (deliveryDuration !== undefined && deliveryDuration !== null && deliveryDuration !== '') {
    planDeliveryDuration = Number(deliveryDuration);
    if (!Number.isInteger(planDeliveryDuration) || planDeliveryDuration < 1) {
      throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Delivery Time must be a positive whole number of working days.');
    }
  }

  const planIncludedItems = normalizePlanItems(planIncluded);
  const planExcludedItems = normalizePlanItems(planExcluded);
  let planRevisionCount = null;
  if (planRevisions !== undefined && planRevisions !== null && planRevisions !== '') {
    planRevisionCount = Number(planRevisions);
    if (!Number.isInteger(planRevisionCount) || planRevisionCount < 0) {
      throw new PlanActionError(400, 'PLAN_VALIDATION_FAILED', 'PLAN VALIDATION FAILED: Revisions must be a whole number of zero or more.');
    }
  }

  return {
    clientId: null,
    title: String(title).trim(),
    description: description || '',
    creditCost: planCreditCost,
    creditsUsed: 0,
    priority: priority || 'Medium',
    startDate: null,
    endDate: null,
    publicNotes: publicNotes || '',
    internalNotes: internalNotes || '',
    progressMode: progressMode || 'AUTO',
    progress: 0,
    progressAchieved: 0,
    status: 'LISTED',
    quantity: quantity !== undefined ? Number(quantity) : undefined,
    showQuantityToClient: showQuantityToClient !== undefined ? showQuantityToClient : true,
    showCreditsToClient: showCreditsToClient !== undefined ? showCreditsToClient : true,
    isListedInPlans: true,
    // A newly created listing is never live on the client site. Publishing is a
    // separate, deliberate Admin step.
    isActivePlan: false,
    targetClients: (Array.isArray(targetClients) && targetClients.length > 0) ? targetClients : null,
    featureImage: featureImage || undefined,
    planMedia: planMedia || undefined,
    offerPrice: planOfferPrice,
    upiPrice: planUpiPrice,
    originalPrice: originalPrice !== undefined && originalPrice !== '' ? Number(originalPrice) : undefined,
    countdownEndDate: countdownEndDate ? new Date(countdownEndDate) : undefined,
    progressTarget: Number(progressTarget) || 100,
    milestones: milestones || [],
    autoCompletionCap: Number(autoCompletionCap) || 100,
    categoryId: categoryId || null,
    visibility: visibility || 'PUBLIC',
    allowedClients: visibility === 'SELECTED' ? (allowedClients || []) : [],
    requireLink: requireLink || false,
    requireCustomInput: requireCustomInput || false,
    customInputLabel: customInputLabel || '',
    customInputPlaceholder: customInputPlaceholder || '',
    ...(defaultAssignedUsers && Array.isArray(defaultAssignedUsers) && defaultAssignedUsers.length > 0
      ? { defaultAssignedUsers: defaultAssignedUsers.filter(u => u.userId && u.percentage > 0) } : {}),
    // Default only for new tasks created from this Plan. Existing Tasks keep
    // their independent override value.
    allowAssignedMilestoneEdit: allowAssignedMilestoneEdit === true,
    ...(defaultCommissionRoles && Array.isArray(defaultCommissionRoles) && defaultCommissionRoles.length > 0
      ? { defaultCommissionRoles: defaultCommissionRoles.filter(r => r.role && r.role.trim() && r.percentage > 0) } : {}),
    ...(defaultCostBreakdown ? { defaultCostBreakdown } : {}),
    deliveryDuration: planDeliveryDuration,
    deliveryDurationUnit: 'WORKING_DAYS',
    planIncluded: planIncludedItems,
    planExcluded: planExcludedItems,
    planRevisions: planRevisionCount,
  };
}

/** Creates the listing document. assignedBy is the verified actor, never an argument. */
async function createPlanRecord(payload = {}, deps = {}) {
  const TaskModel = deps.Task || Task;
  const CategoryModel = deps.Category || Category;
  const document = validatePlanCreation(payload);
  document.assignedBy = deps.actorId;

  // Not in the original route: a dangling categoryId silently removes the plan
  // from every category page, so an AI-supplied category must actually exist.
  if (document.categoryId && CategoryModel) {
    const category = await CategoryModel.findById(document.categoryId).select('_id name').lean().exec().catch(() => null);
    if (!category) {
      throw new PlanActionError(400, 'CATEGORY_NOT_FOUND', 'PLAN VALIDATION FAILED: The selected category does not exist.');
    }
    document.category = category.name || '';
  }

  const [plan] = await TaskModel.create([document]);
  return { plan };
}

// -----------------------------------------------------------------------------
// Operational edit (live)
// -----------------------------------------------------------------------------

function assertPlanPatchLanes(patch = {}) {
  const unknown = Object.keys(patch).filter(field => !PLAN_OPERATIONAL_FIELDS.includes(field));
  if (!unknown.length) return;
  const publicCopy = unknown.filter(field => PLAN_PUBLIC_FIELDS.includes(field));
  if (publicCopy.length) {
    throw new PlanActionError(400, 'PLAN_CONTENT_REQUIRES_PUBLISH',
      `${publicCopy.join(', ')} is public marketplace copy. It must be saved as a draft and published from the plan review panel.`);
  }
  throw new PlanActionError(400, 'PLAN_FIELD_NOT_EDITABLE', `These plan fields are not editable through this action: ${unknown.join(', ')}.`);
}

/**
 * The service-completeness gate that decides whether a plan may go live. Shared by
 * the preview and the write so an Admin is told about unfinished copy on the
 * confirmation card instead of after pressing confirm.
 */
function assertPlanActivatable(plan, patch = {}) {
  if (patch.isActivePlan !== true || plan.isActivePlan === true) return;
  try {
    validateContent('plan', { ...pickContent('plan', { ...plan.toObject(), ...patch }), isActivePlan: true }, true);
  } catch (err) {
    throw new PlanActionError(err.status || 400, 'PLAN_ACTIVATION_BLOCKED', err.message);
  }
}

/**
 * Applies the live operational controls. Activating a plan runs the same
 * service-completeness gate as PATCH /admin/tasks/:taskId (admin.js:1642), and
 * the write itself is keyed on the document's own updatedAt so a concurrent edit
 * aborts rather than being overwritten.
 */
async function applyPlanOperationalFields({ planId, patch = {}, preconditions = null }, deps = {}) {
  const TaskModel = deps.Task || Task;
  const CategoryModel = deps.Category || Category;
  assertPlanPatchLanes(patch);

  const plan = await loadEditablePlan(planId, { ...deps, TaskModel });
  const before = snapshotPlanFields(plan);
  assertTaskPreviewCurrent(preconditions, before, { label: 'plan' });

  const set = {};
  if (patch.categoryId !== undefined) {
    const categoryId = patch.categoryId === null || patch.categoryId === '' ? null : String(patch.categoryId);
    let categoryName = '';
    if (categoryId) {
      const category = await CategoryModel.findById(categoryId).select('_id name').lean().exec().catch(() => null);
      if (!category) throw new PlanActionError(400, 'CATEGORY_NOT_FOUND', 'The selected category does not exist.');
      categoryName = category.name || '';
    }
    set.categoryId = categoryId;
    set.category = categoryName;
  }

  if (patch.allowAssignedMilestoneEdit !== undefined) {
    // Strict boolean toggle only; it gates the client milestone endpoint and
    // changes nothing else, exactly as the existing editor treats it.
    set.allowAssignedMilestoneEdit = patch.allowAssignedMilestoneEdit === true;
  }

  if (patch.isActivePlan !== undefined) {
    const activate = patch.isActivePlan === true;
    if (activate) assertPlanActivatable(plan, patch);
    set.isActivePlan = activate;
    // A plan moving out of LISTED once activated mirrors the live editor.
    if (activate && plan.status === TASK_STATUS.LISTED) set.status = TASK_STATUS.PENDING;
  }

  if (!Object.keys(set).length) {
    throw new PlanActionError(400, 'NO_CHANGES', 'The proposed values already match the stored plan.');
  }

  const updated = await TaskModel.findOneAndUpdate(
    { _id: plan._id, isListedInPlans: true, clientId: null, updatedAt: plan.updatedAt },
    { $set: set },
    { new: true, runValidators: true }
  ).exec();
  if (!updated) {
    throw new PlanActionError(409, 'PLAN_CHANGED', 'The plan changed while this was being saved. Nothing was changed. Generate a fresh preview.');
  }
  return { plan: updated, before, after: snapshotPlanFields(updated) };
}

// -----------------------------------------------------------------------------
// Public copy edit (staged draft only)
// -----------------------------------------------------------------------------

/**
 * Saves public marketplace copy as a draft through the existing publication
 * service. The live listing is untouched; a human still has to publish it.
 */
async function stagePlanContent({ planId, values = {}, preconditions = null, actorId }, deps = {}) {
  const TaskModel = deps.Task || Task;
  const stage = deps.stageContent || stageContent;
  const requested = Object.keys(values).filter(key => values[key] !== undefined);
  if (!requested.length) throw new PlanActionError(400, 'NO_CHANGES', 'Nothing was proposed for the plan content.');
  const unsafe = requested.filter(key => key.includes('.') || key.startsWith('$')
    || key === 'contentDraft' || key === 'contentPublished' || key === 'isListedInPlans');
  if (unsafe.length) {
    throw new PlanActionError(400, 'PLAN_FIELD_NOT_EDITABLE', `These fields cannot be staged: ${unsafe.join(', ')}.`);
  }
  const outsideAllowlist = requested.filter(key => !PLAN_PUBLIC_FIELDS.includes(key));
  if (outsideAllowlist.length) {
    throw new PlanActionError(400, 'PLAN_FIELD_NOT_EDITABLE',
      `${outsideAllowlist.join(', ')} is not part of the publishable plan content.`);
  }

  // deps must travel whole, exactly as applyPlanOperationalFields passes them:
  // loadEditablePlan reads deps.Task, so forwarding only the local TaskModel alias
  // would silently drop any injected model and fall back to the production one.
  const current = await loadEditablePlan(planId, { ...deps, TaskModel });
  const before = snapshotPlanFields(current);
  assertTaskPreviewCurrent(preconditions, before, { label: 'plan' });
  const liveValues = current.toObject();
  const stagedValues = current.contentDraft?.values || {};

  let doc;
  try {
    doc = await stage(TaskModel, { _id: current._id, isListedInPlans: true, clientId: null }, 'plan', values, actorId);
  } catch (err) {
    if (err instanceof TaskActionError) throw err;
    throw new PlanActionError(err.status || 400, err.status === 409 ? 'PLAN_CHANGED' : 'PLAN_VALIDATION_FAILED',
      String(err.message || 'The plan draft could not be saved.'));
  }
  const draftValues = doc.contentDraft?.values || {};
  // `from` shows what the Admin is looking at right now: the already-staged draft
  // value when one exists, otherwise the live published value.
  const changes = requested.map(key => ({
    field: key,
    from: describe(stagedValues[key] !== undefined ? stagedValues[key] : liveValues[key]),
    to: describe(draftValues[key]),
  }));
  return {
    plan: doc,
    before,
    after: snapshotPlanFields(doc),
    changes,
    revision: doc.contentDraft?.revision || '',
    hadExistingDraft: Object.keys(stagedValues).length > 0,
  };
}

function describe(value) {
  if (value === null || value === undefined || value === '') return '(empty)';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (Array.isArray(value)) return value.length ? value.join(' | ').slice(0, 200) : '(empty)';
  if (typeof value === 'object') return JSON.stringify(value).slice(0, 200);
  return String(value).slice(0, 200);
}

module.exports = {
  PlanActionError,
  PLAN_OPERATIONAL_FIELDS,
  PLAN_PUBLIC_FIELDS,
  PLAN_MAX_TEXT_FIELD,
  applyPlanOperationalFields,
  assertPlanActivatable,
  countPlanUsage,
  createPlanRecord,
  dateKey,
  loadEditablePlan,
  normalizePlanItems,
  planDriftDigest,
  snapshotPlanFields,
  stagePlanContent,
  validatePlanCreation,
};
