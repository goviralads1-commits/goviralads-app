#!/usr/bin/env node
// Go Viral Ads — non-destructive creator for the approved plan catalogue.
//
// WHAT THIS SCRIPT DOES
//   Creates the 5 categories and 17 Plans from gvaPlanCatalog.js as UNPUBLISHED
//   drafts (isActivePlan: false), so the marketplace does not show them until an
//   Admin has entered a Credits price and published each one through the normal
//   Admin flow.
//
// WHAT THIS SCRIPT NEVER DOES
//   - No update, no delete, no publish, no archive. Existing documents are only
//     read and reused (matched by category slug/name or Plan title).
//   - No price invention: upiPrice comes from the catalogue, Credits stay at the
//     schema's "no price" value (0) with showCreditsToClient: false.
//   - No production target: --apply refuses any URI that is not localhost.
//
// USAGE
//   node src/scripts/seedGvaPlans.js
//       Dry run. Prints what would be created. Touches nothing.
//
//   node src/scripts/seedGvaPlans.js --apply --uri mongodb://127.0.0.1:27017/goviralads
//       Creates the catalogue. Missing categories are created, existing ones are
//       reused by slug/name. If ANY Plan title already exists the run refuses
//       and writes nothing, so a second run can never create a duplicate.
//
// Exit code is 0 on success, 1 on a refused run or an error.

const mongoose = require('mongoose');
const { CATEGORIES, PLANS } = require('./gvaPlanCatalog');

const LOCAL_URI = /^mongodb:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?(\/[^\s?#]*)?(\?[^\s#]*)?$/i;

// Only a loopback MongoDB URI is accepted. This is the guard that keeps an
// accidental production run from creating anything.
function assertLocalUri(uri) {
  if (typeof uri !== 'string' || !uri.trim()) {
    throw new Error('A MongoDB URI is required with --apply (for example --uri mongodb://127.0.0.1:27017/goviralads).');
  }
  const trimmed = uri.trim();
  if (!LOCAL_URI.test(trimmed)) {
    throw new Error(`Refusing to write to a non-local MongoDB URI: ${trimmed}. This seeder only runs against localhost.`);
  }
  return trimmed;
}

function parseArgs(argv) {
  const args = { apply: false, uri: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') args.apply = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--uri') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--uri requires a value.');
      args.uri = value;
      i += 1;
    } else if (arg.startsWith('--uri=')) {
      args.uri = arg.slice('--uri='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

const norm = (value) => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();

function buildCategoryDoc(category) {
  return {
    name: category.name,
    slug: category.slug,
    icon: category.icon,
    color: category.color,
    description: category.description,
    order: category.order,
    isActive: true,
  };
}

function buildMilestones(milestones) {
  return (milestones || []).map((milestone) => ({
    name: milestone.name,
    percentage: milestone.percentage,
    reached: false,
    reachedAt: null,
  }));
}

// A Plan is a Task document with isListedInPlans: true. This mirrors the field
// set the Admin create route writes, with the draft-specific values on top.
function buildPlanDoc(plan, categoryId) {
  return {
    clientId: null,
    title: plan.title,
    description: plan.description,
    creditCost: 0, // No Credits price has been approved. 0 = not purchasable.
    creditsUsed: 0,
    priority: 'Medium',
    startDate: null,
    endDate: null,
    publicNotes: plan.publicNotes || '',
    internalNotes: '',
    progressMode: 'AUTO',
    progress: 0,
    progressAchieved: 0,
    status: 'LISTED',
    quantity: 1,
    showQuantityToClient: false,
    showCreditsToClient: false, // Credits price is unset, so never advertise it.
    isListedInPlans: true,
    isActivePlan: false, // Draft. Publishing stays a separate Admin action.
    upiPrice: plan.upiPrice,
    // DIRECT keeps the normal cart checkout. EXTERNAL_BILLING Plans are refused
    // by the checkout guards even if a price is entered later.
    purchaseMode: plan.purchaseMode || 'DIRECT',
    progressTarget: 100,
    milestones: buildMilestones(plan.milestones),
    autoCompletionCap: 100,
    categoryId,
    visibility: 'PUBLIC',
    allowedClients: [],
    requireLink: false,
    requireCustomInput: false,
    deliveryDuration: plan.deliveryDuration,
    deliveryDurationUnit: 'WORKING_DAYS',
    planIncluded: plan.planIncluded || [],
    planExcluded: plan.planExcluded || [],
    planRevisions: plan.planRevisions,
    estimatedResults: plan.estimatedResults || '',
    campaignDurationDays: plan.campaignDurationDays,
    allInclusive: plan.allInclusive === undefined ? null : plan.allInclusive,
    serviceConditions: plan.serviceConditions || '',
    // Copied from the catalogue. Only the owner-approved Instagram wording
    // exists today; every other Plan stays empty, so the existing publication
    // gate still blocks any estimated campaign without an approved policy.
    shortfallPolicy: plan.shortfallPolicy || '',
  };
}

// Confirms that no existing document would be duplicated. A same-titled
// non-Plan Task is reported too, because reusing that title would be ambiguous.
function findConflicts(plans, existingDocs) {
  const byTitle = new Map();
  for (const doc of existingDocs || []) {
    const key = norm(doc && doc.title);
    if (!key) continue;
    if (!byTitle.has(key)) byTitle.set(key, []);
    byTitle.get(key).push(doc);
  }
  const conflicts = [];
  for (const plan of plans) {
    const matches = byTitle.get(norm(plan.title)) || [];
    if (matches.length === 0) continue;
    const planMatch = matches.find((doc) => doc.isListedInPlans === true);
    conflicts.push({
      title: plan.title,
      reason: planMatch
        ? 'a Plan with this exact title already exists'
        : 'a non-Plan Task already uses this exact title',
      existingIds: matches.map((doc) => String(doc._id)),
    });
  }
  return conflicts;
}

function resolveCategories(existingCategories) {
  const bySlug = new Map();
  const byName = new Map();
  for (const doc of existingCategories || []) {
    if (doc && doc.slug) bySlug.set(norm(doc.slug), doc);
    if (doc && doc.name) byName.set(norm(doc.name), doc);
  }
  return { bySlug, byName };
}

function summarise() {
  return {
    categories: CATEGORIES.length,
    plans: PLANS.length,
    priced: PLANS.filter((plan) => typeof plan.upiPrice === 'number').length,
    unpriced: PLANS.filter((plan) => typeof plan.upiPrice !== 'number').map((plan) => plan.title),
    externalBilling: PLANS.filter((plan) => plan.purchaseMode === 'EXTERNAL_BILLING').map((plan) => plan.title),
  };
}

function printPlan(plan, categoryName) {
  const mode = plan.purchaseMode || 'DIRECT';
  const price = typeof plan.upiPrice === 'number' ? `INR ${plan.upiPrice}` : 'no UPI price (unavailable)';
  const checkout = mode === 'DIRECT'
    ? `UPI: ${price} | Credits: not set (unavailable)`
    : 'EXTERNAL BILLING: no online checkout (monthly fee invoiced outside the app)';
  const lines = [
    `  - ${plan.title}`,
    `      category: ${categoryName}`,
    `      ${checkout} | delivery: ${plan.deliveryDuration ?? 'not set'} working days`,
    `      milestones (${plan.milestones.length}): ${plan.milestones.map((m) => `${m.name} ${m.percentage}%`).join(' -> ')}`,
  ];
  return lines.join('\n');
}

function printDryRun(log) {
  const totals = summarise();
  log('Go Viral Ads plan catalogue — DRY RUN (nothing is written)');
  log(`Categories: ${totals.categories} | Plans: ${totals.plans}`);
  log('');
  for (const category of CATEGORIES) {
    log(`${category.order}. ${category.name} [${category.slug}]`);
    for (const plan of PLANS.filter((p) => p.categorySlug === category.slug)) {
      log(printPlan(plan, category.name));
    }
    log('');
  }
  log(`Plans with an approved UPI price: ${totals.priced}`);
  log(`Monthly Plans billed outside the app (no online checkout): ${totals.externalBilling.join(', ')}`);
  log(`Plans with no online price: ${totals.unpriced.join(', ')}`);
  log('');
  log('Every Plan would be created as an unpublished draft with Credits unavailable.');
  log('Re-run with --apply --uri mongodb://127.0.0.1:<port>/<db> to create them locally.');
}

async function applyCatalog({ Category, Task, log }) {
  const existingCategories = await Category.find({}).select('name slug').lean();
  const { bySlug, byName } = resolveCategories(existingCategories);

  // Every existing Plan is read so a differently-cased duplicate is caught too.
  const titles = PLANS.map((plan) => plan.title);
  const existingPlans = await Task.find({ $or: [{ title: { $in: titles } }, { isListedInPlans: true }] })
    .select('title isListedInPlans isActivePlan')
    .lean();

  const conflicts = findConflicts(PLANS, existingPlans);
  if (conflicts.length > 0) {
    const detail = conflicts
      .map((conflict) => `  - "${conflict.title}": ${conflict.reason} (${conflict.existingIds.join(', ')})`)
      .join('\n');
    throw new Error(`Refusing to create anything because these titles already exist:\n${detail}\nResolve these manually; nothing was written.`);
  }

  const categoryIdBySlug = new Map();
  const categoryResults = [];
  for (const category of CATEGORIES) {
    const existing = bySlug.get(norm(category.slug)) || byName.get(norm(category.name));
    if (existing) {
      categoryIdBySlug.set(category.slug, existing._id);
      categoryResults.push({ name: category.name, status: 'reused' });
      log(`= Category reused: ${category.name} (${existing.slug})`);
      continue;
    }
    const created = await Category.create(buildCategoryDoc(category));
    categoryIdBySlug.set(category.slug, created._id);
    categoryResults.push({ name: category.name, status: 'created' });
    log(`+ Category created: ${category.name}`);
  }

  const planResults = [];
  for (const plan of PLANS) {
    const categoryId = categoryIdBySlug.get(plan.categorySlug);
    if (!categoryId) throw new Error(`No category resolved for ${plan.categorySlug}.`);
    const created = await Task.create(buildPlanDoc(plan, categoryId));
    planResults.push({ title: plan.title, status: 'created' });
    log(`+ Plan created (draft): ${plan.title} -> ${created._id}`);
  }

  return { categoryResults, planResults };
}

async function main(argv) {
  const log = (message) => console.log(message);
  const args = parseArgs(argv);

  if (args.help) {
    log('Usage: node src/scripts/seedGvaPlans.js [--apply --uri mongodb://127.0.0.1:27017/goviralads]');
    return 0;
  }

  if (!args.apply) {
    printDryRun(log);
    return 0;
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('Refusing to run with NODE_ENV=production.');
  }
  const uri = assertLocalUri(args.uri);

  const Category = require('../models/Category').Category;
  const { Task } = require('../models/Task');

  // Validate every generated document against the real schema before writing
  // anything, so a schema error can never leave a half-created catalogue.
  for (const plan of PLANS) {
    const probe = new Task(buildPlanDoc(plan, new mongoose.Types.ObjectId()));
    const schemaError = typeof probe.validateSync === 'function' ? probe.validateSync() : null;
    if (schemaError) throw new Error(`Plan "${plan.title}" failed schema validation: ${schemaError.message}`);
  }

  await mongoose.connect(uri);
  try {
    const result = await applyCatalog({ Category, Task, log });
    const createdCategories = result.categoryResults.filter((c) => c.status === 'created').length;
    const createdPlans = result.planResults.filter((p) => p.status === 'created').length;
    log('');
    log(`Done. Categories created: ${createdCategories}/${CATEGORIES.length}. Plans created: ${createdPlans}/${PLANS.length}.`);
    log('Nothing was published. Credits prices stay unset. Publish through the existing content gate when ready; monthly Plans never use online checkout.');
    return 0;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => {
      console.error(`ERROR: ${error.message}`);
      process.exitCode = 1;
    });
}

module.exports = {
  assertLocalUri,
  parseArgs,
  buildCategoryDoc,
  buildMilestones,
  buildPlanDoc,
  findConflicts,
  summarise,
  applyCatalog,
};
