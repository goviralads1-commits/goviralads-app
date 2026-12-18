const mongoose = require('mongoose');
const Wallet = require('../models/Wallet');
const { WalletTransaction } = require('../models/WalletTransaction');
const { Task } = require('../models/Task');
const User = require('../models/User');

// Helper: calculate dual-pool balance
function calcBalance(wallet) {
  const now = new Date();
  const subNotExpired = wallet.subscriptionExpiresAt && new Date(wallet.subscriptionExpiresAt) > now;
  return (wallet.walletCredits || 0) + (subNotExpired ? (wallet.subscriptionCredits || 0) : 0);
}

// 1. System Overview (not directly called — endpoint inlines its own logic)
async function getSystemOverview() {
  const totalClients = await User.countDocuments({ role: 'CLIENT', isDeleted: { $ne: true } });
  const activeTasks = await Task.countDocuments({ status: { $in: ['ACTIVE', 'IN_PROGRESS'] }, isListedInPlans: { $ne: true } });
  const wallets = await Wallet.find({}).exec();
  const totalCredits = wallets.reduce((sum, w) => sum + calcBalance(w), 0);
  return { totalClients, activeTasks, totalCredits };
}

// 2. Credit Flow by Period
async function getCreditFlowByPeriod(period = 'weekly', startDate, endDate) {
  const now = new Date();
  let start, end;

  if (startDate && endDate) {
    start = new Date(startDate);
    end = new Date(endDate + 'T23:59:59.999Z');
  } else {
    end = now;
    switch (period) {
      case 'daily':
        start = new Date(now.getTime() - 24 * 60 * 60 * 1000);
        break;
      case 'monthly':
        start = new Date(now.getFullYear(), now.getMonth(), 1);
        break;
      case 'yearly':
        start = new Date(now.getFullYear(), 0, 1);
        break;
      case 'weekly':
      default:
        start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        break;
    }
  }

  const transactions = await WalletTransaction.find({
    createdAt: { $gte: start, $lte: end },
  }).exec();

  let creditsAdded = 0;
  let creditsSpent = 0;

  for (const t of transactions) {
    const val = t.credits !== undefined && t.credits !== 0 ? t.credits : t.amount;
    if (val > 0) {
      creditsAdded += Math.abs(val);
    } else if (val < 0) {
      creditsSpent += Math.abs(val);
    }
  }

  return {
    period,
    creditsAdded,
    creditsSpent,
    netFlow: creditsAdded - creditsSpent,
  };
}

// 3. Top Spenders
async function getTopSpenders(limit = 10) {
  const wallets = await Wallet.find({})
    .populate('clientId', 'identifier')
    .exec();

  const results = [];
  for (const wallet of wallets) {
    if (!wallet.clientId) continue;
    const spending = await WalletTransaction.aggregate([
      { $match: { walletId: wallet._id, amount: { $lt: 0 } } },
      { $group: { _id: null, total: { $sum: { $abs: '$amount' } } } },
    ]);
    const totalSpent = spending[0]?.total || 0;
    if (totalSpent > 0) {
      results.push({
        clientId: wallet.clientId._id.toString(),
        identifier: wallet.clientId.identifier,
        totalSpent,
      });
    }
  }

  return results.sort((a, b) => b.totalSpent - a.totalSpent).slice(0, limit);
}

// 4. Task Analytics by Status
async function getTaskAnalyticsByStatus(options) {
  // Bounded connector callers use the same metric definitions without loading
  // every Task. Existing callers retain their original behavior.
  if (options) {
    const rows = await Task.aggregate([
      { $match: { isDeleted: { $ne: true }, isListedInPlans: { $ne: true },
        createdAt: { $gte: options.startDate, $lte: options.endDate } } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]).option({ maxTimeMS: options.maxTimeMS }).exec();
    const statusDistribution = Object.fromEntries(rows.map(row => [row._id, row.count]));
    const totalTasks = rows.reduce((sum, row) => sum + row.count, 0);
    return { statusDistribution, totalTasks,
      completionRate: totalTasks > 0 ? Math.round(((statusDistribution.COMPLETED || 0) / totalTasks) * 100) : 0 };
  }
  const tasks = await Task.find({ isDeleted: { $ne: true }, isListedInPlans: { $ne: true } }).exec();

  const statusDistribution = {};
  for (const t of tasks) {
    statusDistribution[t.status] = (statusDistribution[t.status] || 0) + 1;
  }

  const totalTasks = tasks.length;
  const completed = statusDistribution['COMPLETED'] || 0;
  const completionRate = totalTasks > 0 ? Math.round((completed / totalTasks) * 100) : 0;

  return { statusDistribution, totalTasks, completionRate };
}

// 5. Task Analytics by Template
async function getTaskAnalyticsByTemplate() {
  const tasks = await Task.find({ isDeleted: { $ne: true }, templateId: { $ne: null } })
    .populate('templateId', 'name')
    .exec();

  const templateMap = {};
  for (const t of tasks) {
    const name = t.templateId?.name || 'Unknown';
    templateMap[name] = (templateMap[name] || 0) + 1;
  }

  return Object.entries(templateMap)
    .map(([templateName, count]) => ({ templateName, count }))
    .sort((a, b) => b.count - a.count);
}

// 6. Client Wallet Summary (optimized: uses aggregation instead of fetching all transactions)
async function getClientWalletSummary(clientId) {
  const wallet = await Wallet.findOne({ clientId }).exec();
  if (!wallet) return null;

  const currentBalance = calcBalance(wallet);

  // Single aggregation pipeline replaces fetching ALL transactions + JS iteration
  const [aggResult] = await WalletTransaction.aggregate([
    { $match: { walletId: wallet._id } },
    {
      $group: {
        _id: null,
        lifetimeSpending: {
          $sum: {
            $cond: [
              { $lt: [{ $ifNull: ['$credits', '$amount'] }, 0] },
              { $abs: { $ifNull: ['$credits', '$amount'] } },
              0
            ]
          }
        },
        lifetimeAdded: {
          $sum: {
            $cond: [
              { $gt: [{ $ifNull: ['$credits', '$amount'] }, 0] },
              { $abs: { $ifNull: ['$credits', '$amount'] } },
              0
            ]
          }
        }
      }
    }
  ]);

  return {
    currentBalance,
    lifetimeSpending: aggResult?.lifetimeSpending || 0,
    lifetimeAdded: aggResult?.lifetimeAdded || 0,
  };
}

// 7. Client Task Summary (optimized: uses aggregation instead of fetching all tasks)
async function getClientTaskSummary(clientId, options = {}) {
  const match = { clientId: new mongoose.Types.ObjectId(clientId), isDeleted: { $ne: true } };
  if (options.excludePlans) match.isListedInPlans = { $ne: true };
  if (options.startDate && options.endDate) match.createdAt = { $gte: options.startDate, $lte: options.endDate };
  // Single aggregation replaces fetching ALL tasks + JS counting
  const query = Task.aggregate([
    { $match: match },
    {
      $group: {
        _id: '$status',
        count: { $sum: 1 }
      }
    }
  ]);
  if (options.maxTimeMS) query.option({ maxTimeMS: options.maxTimeMS });
  const aggResult = await query;

  const tasksByStatus = {};
  let totalTasks = 0;
  for (const row of aggResult) {
    tasksByStatus[row._id] = row.count;
    totalTasks += row.count;
  }

  const completed = tasksByStatus['COMPLETED'] || 0;
  const completionRate = totalTasks > 0 ? Math.round((completed / totalTasks) * 100) : 0;

  return { totalTasks, tasksByStatus, completionRate };
}

// 8. Client Recent Activity (optimized: parallel queries + aggregation)
async function getClientRecentActivity(clientId, days = 7) {
  const startDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  // Run wallet spending aggregation and task count in parallel
  const [walletAgg, tasksCreated] = await Promise.all([
    Wallet.aggregate([
      { $match: { clientId: new mongoose.Types.ObjectId(clientId) } },
      { $limit: 1 },
      { $lookup: {
        from: 'wallettransactions',
        let: { wid: '$_id' },
        pipeline: [
          { $match: {
            $expr: {
              $and: [
                { $eq: ['$walletId', '$$wid'] },
                { $lt: ['$amount', 0] },
                { $gte: ['$createdAt', startDate] }
              ]
            }
          }},
          { $group: { _id: null, total: { $sum: { $abs: { $ifNull: ['$credits', '$amount'] } } } } }
        ],
        as: 'spending'
      }},
      { $project: { spending: { $ifNull: [{ $arrayElemAt: ['$spending.total', 0] }, 0] } } }
    ]),
    Task.countDocuments({
      clientId,
      createdAt: { $gte: startDate },
    }).exec()
  ]);

  return {
    spending: walletAgg[0]?.spending || 0,
    tasksCreated,
  };
}

module.exports = {
  calcBalance,
  getSystemOverview,
  getCreditFlowByPeriod,
  getTopSpenders,
  getTaskAnalyticsByStatus,
  getTaskAnalyticsByTemplate,
  getClientWalletSummary,
  getClientTaskSummary,
  getClientRecentActivity,
};

