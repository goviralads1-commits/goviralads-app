'use strict';
const { crmError } = require('./policy');
const { publicCommerce, validCreditPrice } = require('../../utils/planCommerce');
const { computeCreditDelta } = require('../../utils/transactionHelpers');
const { plainText, reportStage } = require('../workflowReportService');
const id = value => value == null ? null : String(value);
const clientFields = '_id profile.name status createdAt updatedAt';
const taskFields = '_id clientId planId orderId title status progress progressMode priority startDate endDate createdAt updatedAt';
const planFields = `${taskFields} categoryId isActivePlan visibility offerPrice creditCost upiPrice purchaseMode`;
const walletFields = '_id clientId walletCredits subscriptionCredits subscriptionExpiresAt updatedAt';
const orderFields = '_id orderId clientId orderStatus paymentStatus paymentMethod totalAmount createdAt updatedAt';
// Everything an Admin needs in order to propose a task change without guessing:
// the current assignment, the editable detail fields and the progress counters.
const taskDetailFields = `${taskFields} progressTarget progressAchieved internalNotes specialInstructions assignedTo assignedUsers`;
const planDetailFields = `${planFields} description publicNotes internalNotes deliveryDuration quantity progressTarget milestones planIncluded planExcluded planRevisions allowAssignedMilestoneEdit defaultAssignedUsers`;
const clientView = row => ({ id: id(row._id), name: plainText(row.profile?.name, 120), status: row.status,
  createdAt: row.createdAt, updatedAt: row.updatedAt });
const taskView = row => ({ id: id(row._id), clientId: id(row.clientId), planId: id(row.planId), orderId: id(row.orderId),
  title: plainText(row.title, 240), status: row.status, progress: row.progress, progressMode: row.progressMode,
  workflowStage: reportStage(row.progress), priority: row.priority, startDate: row.startDate, endDate: row.endDate,
  createdAt: row.createdAt, updatedAt: row.updatedAt });
const planView = row => ({ id: id(row._id), title: plainText(row.title, 240), categoryId: id(row.categoryId),
  isActivePlan: row.isActivePlan, visibility: row.visibility, creditPrice: validCreditPrice(row),
  upiPrice: publicCommerce(row).upiPrice, purchaseMode: publicCommerce(row).purchaseMode, updatedAt: row.updatedAt });
const orderView = row => ({ id: id(row._id), orderId: row.orderId, clientId: id(row.clientId),
  orderStatus: row.orderStatus, paymentStatus: row.paymentStatus, paymentMethod: row.paymentMethod,
  totalAmount: row.totalAmount, createdAt: row.createdAt, updatedAt: row.updatedAt });

// Fixed, domain-specific queries only. No caller-supplied filters, projections,
// model names, aggregation pipelines, URLs, or CRM write methods are accepted.
function createReadService({ User, Task, Order, Wallet, WalletTransaction, reporting, config, PlanInquiry }) {
  const finish = query => query.maxTimeMS(config.queryTimeout).lean().exec();
  const activeClientFilter = { role: 'CLIENT', isDeleted: { $ne: true } };
  const tasksFilter = { isListedInPlans: { $ne: true }, isDeleted: { $ne: true } };
  const plansFilter = { isListedInPlans: true, clientId: null, isDeleted: { $ne: true } };
  const ordersFilter = { archivedAt: null };
  // Mirrors the Plan Support workflow vocabulary in models/PlanInquiry.js.
  const openInquiryFilter = { $in: ['OPEN', 'IN_PROGRESS', 'AWAITING_CLIENT'] };
  async function resolveUserNames(ids) {
    const unique = [...new Set(ids.map(value => value || '').filter(Boolean))];
    if (!unique.length) return new Map();
    const rows = await finish(User.find({ _id: { $in: unique } }).select('_id profile.name identifier'));
    return new Map(rows.map(row => [id(row._id), plainText(row.profile?.name || row.identifier, 120)]));
  }
  function assignmentView(row, names) {
    const member = userId => ({ id: userId, name: names.get(userId) || '(unknown user)' });
    return {
      assignedTo: id(row.assignedTo) ? member(id(row.assignedTo)) : null,
      assignedUsers: (row.assignedUsers || []).map(user => ({ ...member(id(user.userId)), percentage: Number(user.percentage) || 0 })),
    };
  }
  async function planUsage(planId) {
    if (!PlanInquiry) {
      const purchasedTasks = await Task.countDocuments({ planId, isListedInPlans: false })
        .maxTimeMS(config.queryTimeout).exec();
      return { purchasedTasks, openInquiries: null };
    }
    const [purchasedTasks, openInquiries] = await Promise.all([
      Task.countDocuments({ planId, isListedInPlans: false }).maxTimeMS(config.queryTimeout).exec(),
      PlanInquiry.countDocuments({ planId, status: openInquiryFilter }).maxTimeMS(config.queryTimeout).exec(),
    ]);
    return { purchasedTasks, openInquiries };
  }
  async function requireClient(clientId) {
    const row = await finish(User.findOne({ ...activeClientFilter, _id: clientId }).select(clientFields));
    if (!row) throw crmError('NOT_FOUND', 'Client not found', 404);
    return row;
  }
  async function page(Model, filter, fields, args, map) {
    const bounded = { ...filter };
    if (args.cursor) bounded._id = { $lt: args.cursor };
    const rows = await finish(Model.find(bounded).select(fields).sort({ _id: -1 }).limit(args.limit + 1));
    const hasMore = rows.length > args.limit;
    const items = rows.slice(0, args.limit).map(map);
    return { items, nextCursor: hasMore ? id(rows[args.limit - 1]._id) : null };
  }
  async function getTask(args, fields = taskFields) {
    const filter = { ...tasksFilter, _id: args.taskId };
    if (args.clientId) filter.clientId = args.clientId;
    const row = await finish(Task.findOne(filter).select(fields));
    if (!row) throw crmError('NOT_FOUND', 'Task not found', 404);
    if (row.clientId) await requireClient(id(row.clientId));
    return row;
  }
  const dateFilter = args => ({ $gte: new Date(`${args.fromDate}T00:00:00.000Z`), $lte: new Date(`${args.toDate}T23:59:59.999Z`) });
  return {
    async search_clients(args) {
      const filter = { ...activeClientFilter };
      if (args.status) filter.status = args.status;
      if (args.search) {
        const literal = args.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [{ 'profile.name': { $regex: literal, $options: 'i' } }, { identifier: { $regex: literal, $options: 'i' } }];
      }
      return page(User, filter, clientFields, args, clientView);
    },
    async get_client_summary(args) {
      return { client: clientView(await requireClient(args.clientId)) };
    },
    async list_tasks(args) {
      if (args.clientId) await requireClient(args.clientId);
      const filter = { ...tasksFilter };
      if (args.clientId) filter.clientId = args.clientId;
      if (args.status) filter.status = args.status;
      return page(Task, filter, taskFields, args, taskView);
    },
    async get_task(args) {
      const row = await getTask(args, taskDetailFields);
      const names = await resolveUserNames([id(row.assignedTo), ...(row.assignedUsers || []).map(user => id(user.userId))]);
      return { task: { ...taskView(row), description: plainText(row.description, 2000),
        publicNotes: plainText(row.publicNotes, 1000), internalNotes: plainText(row.internalNotes, 1000),
        specialInstructions: plainText(row.specialInstructions, 1000), progressTarget: row.progressTarget,
        progressAchieved: row.progressAchieved, assignment: assignmentView(row, names) } };
    },
    async get_task_progress(args) {
      const row = await getTask(args, { ...Object.fromEntries(taskFields.split(' ').map(field => [field, 1])),
        milestones: { $slice: 50 } });
      return { taskId: id(row._id), clientId: id(row.clientId), progress: row.progress, workflowStage: reportStage(row.progress),
        progressMode: row.progressMode, updatedAt: row.updatedAt,
        milestones: (row.milestones || []).map(m => ({ id: id(m._id), name: plainText(m.name, 120),
          percentage: m.percentage, reached: m.reached, reachedAt: m.reachedAt || null })),
        milestonesLimit: 50, note: 'Stored evidence only; this read does not recalculate or save progress.' };
    },
    async list_plans(args) {
      const filter = { ...plansFilter };
      if (args.categoryId) filter.categoryId = args.categoryId;
      if (args.isActivePlan !== undefined) filter.isActivePlan = args.isActivePlan;
      if (args.search) {
        const literal = args.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.title = { $regex: literal, $options: 'i' };
      }
      return page(Task, filter, planFields, args, planView);
    },
    async get_plan(args) {
      const row = await finish(Task.findOne({ ...plansFilter, _id: args.planId }).select(planDetailFields));
      if (!row) throw crmError('NOT_FOUND', 'Plan not found', 404);
      const names = await resolveUserNames((row.defaultAssignedUsers || []).map(user => id(user.userId)));
      return { plan: { ...planView(row), description: plainText(row.description, 2000),
        publicNotes: plainText(row.publicNotes, 1000), internalNotes: plainText(row.internalNotes, 1000),
        deliveryDuration: row.deliveryDuration ?? null, quantity: row.quantity ?? null,
        progressMode: row.progressMode, progressTarget: row.progressTarget ?? null,
        allowAssignedMilestoneEdit: row.allowAssignedMilestoneEdit === true,
        planIncluded: (row.planIncluded || []).slice(0, 30).map(item => plainText(item, 200)),
        planExcluded: (row.planExcluded || []).slice(0, 30).map(item => plainText(item, 200)),
        planRevisions: row.planRevisions ?? null,
        milestoneCount: (row.milestones || []).length,
        milestones: (row.milestones || []).slice(0, 20).map(m => ({ name: plainText(m.name, 120), percentage: m.percentage })),
        defaultAssignedUsers: (row.defaultAssignedUsers || []).map(user => ({ ...({ id: id(user.userId), name: names.get(id(user.userId)) || '(unknown user)' }), percentage: Number(user.percentage) || 0 })),
        usage: await planUsage(id(row._id)) },
        note: 'usage counts referencing tasks and open Plan Support threads; a plan with purchases is archived rather than deleted.' };
    },
    async list_orders(args) {
      if (args.clientId) await requireClient(args.clientId);
      const filter = { ...ordersFilter };
      if (args.clientId) filter.clientId = args.clientId;
      if (args.status) filter.orderStatus = args.status;
      return page(Order, filter, orderFields, args, orderView);
    },
    async get_order(args) {
      const filter = { ...ordersFilter, _id: args.orderId };
      if (args.clientId) filter.clientId = args.clientId;
      const row = await finish(Order.findOne(filter).select(orderFields));
      if (!row) throw crmError('NOT_FOUND', 'Order not found', 404);
      await requireClient(id(row.clientId));
      return { order: orderView(row) };
    },
    async get_wallet(args) {
      await requireClient(args.clientId);
      const row = await finish(Wallet.findOne({ clientId: args.clientId }).select(walletFields));
      if (!row) throw crmError('NOT_FOUND', 'Wallet not found', 404);
      const balance = reporting.calcBalance(row);
      const walletCredits = row.walletCredits || 0;
      return { clientId: args.clientId, walletCredits, subscriptionCredits: balance - walletCredits, totalCredits: balance,
        subscriptionExpiresAt: row.subscriptionExpiresAt || null, updatedAt: row.updatedAt, unit: 'credits' };
    },
    async list_wallet_transactions(args) {
      await requireClient(args.clientId);
      const wallet = await finish(Wallet.findOne({ clientId: args.clientId }).select('_id'));
      if (!wallet) throw crmError('NOT_FOUND', 'Wallet not found', 404);
      const filter = { walletId: wallet._id, isHidden: { $ne: true } };
      if (args.fromDate) filter.createdAt = dateFilter(args);
      return page(WalletTransaction, filter, '_id type amount credits referenceId createdAt', args,
        row => ({ id: id(row._id), type: row.type, creditDelta: computeCreditDelta(row),
          referenceId: id(row.referenceId), createdAt: row.createdAt }));
    },
    async get_client_report(args) {
      const client = clientView(await requireClient(args.clientId));
      const dates = dateFilter(args);
      const summary = await reporting.getClientTaskSummary(args.clientId, { excludePlans: true,
        startDate: dates.$gte, endDate: dates.$lte, maxTimeMS: config.queryTimeout });
      return { client, fromDate: args.fromDate, toDate: args.toDate, summary,
        definition: 'Non-deleted operational tasks created within the selected UTC dates.' };
    },
    async get_business_summary(args) {
      const dates = dateFilter(args);
      const [tasks, clientsCreated, ordersCreated] = await Promise.all([
        reporting.getTaskAnalyticsByStatus({ startDate: dates.$gte, endDate: dates.$lte, maxTimeMS: config.queryTimeout }),
        User.countDocuments({ ...activeClientFilter, createdAt: dates }).maxTimeMS(config.queryTimeout).exec(),
        Order.countDocuments({ ...ordersFilter, createdAt: dates }).maxTimeMS(config.queryTimeout).exec(),
      ]);
      return { fromDate: args.fromDate, toDate: args.toDate, clientsCreated, ordersCreated, tasks,
        definition: 'Records created within the selected UTC dates; this is not revenue or financial reconciliation.' };
    },
  };
}
module.exports = { createReadService };

