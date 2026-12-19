const { Task, TASK_STATUS } = require('../models/Task');
const Wallet = require('../models/Wallet');
const { WalletTransaction, TRANSACTION_TYPES } = require('../models/WalletTransaction');
const TaskTemplate = require('../models/TaskTemplate');
const User = require('../models/User');
const { Employee, EMPLOYEE_STATUS } = require('../models/Employee');
const { ClientEmployeeAssignment, ASSIGNMENT_STATUS } = require('../models/ClientEmployeeAssignment');
const progressService = require('./progressService');
const mongoose = require('mongoose');
const creditLots = require('./creditLotService');

async function withTaskTransaction(work) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => work(session));
  } finally {
    await session.endSession();
  }
}

function validateTaskCharge(amount, wallet) {
  for (const value of [amount, wallet.walletCredits ?? 0, wallet.subscriptionCredits ?? 0]) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error('Invalid task charge or wallet credit balance');
    }
  }
}

/**
 * TASK PRICING RULE + HYBRID DEDUCTION SPLIT, as one pure function.
 *
 * The charge is the Offer Price when one is set, otherwise the credit cost. The
 * pools are drawn subscription-first (only while the subscription is unexpired)
 * and then wallet. assignTaskInTransaction performs the deduction this returns,
 * and the Manager AI preview projects the very same numbers, so a confirmation
 * card can never promise a split the service would not actually apply.
 */
function computeCreditSplit(wallet, taskDetails = {}, now = new Date()) {
  const subNotExpired = wallet.subscriptionExpiresAt && new Date(wallet.subscriptionExpiresAt) > now;
  const availableSubCredits = subNotExpired ? (wallet.subscriptionCredits || 0) : 0;
  const availableWalletCredits = wallet.walletCredits || 0;
  const totalAvailable = availableSubCredits + availableWalletCredits;

  const charge = (taskDetails.offerPrice && taskDetails.offerPrice > 0)
    ? taskDetails.offerPrice
    : taskDetails.creditCost;

  const subDeduct = Math.min(availableSubCredits, charge);
  const remainingAfterSub = charge - subDeduct;
  const walletDeduct = Math.min(availableWalletCredits, remainingAfterSub);

  return {
    charge,
    availableSubCredits,
    availableWalletCredits,
    totalAvailable,
    subDeduct,
    walletDeduct,
  };
}

async function debitTaskWallet(wallet, subDeduct, walletDeduct, session) {
  const debitTime = new Date();
  const updatedWallet = await Wallet.findOneAndUpdate(
    { _id: wallet._id,
      walletCredits: { $gte: walletDeduct },
      subscriptionCredits: { $gte: subDeduct },
      ...(subDeduct > 0 ? { subscriptionExpiresAt: { $gt: debitTime } } : {}),
    },
    { $inc: { subscriptionCredits: -subDeduct, walletCredits: -walletDeduct } },
    { new: true, ...creditLots.managed(session) }
  ).exec();
  if (!updatedWallet) throw new Error('Insufficient balance');
  const subActive = updatedWallet.subscriptionExpiresAt && new Date(updatedWallet.subscriptionExpiresAt) > debitTime;
  return (subActive ? (updatedWallet.subscriptionCredits || 0) : 0) + (updatedWallet.walletCredits || 0);
}

/**
 * Fetch client's assigned team and convert to task.assignedUsers format.
 * Returns array of { userId, percentage } from active employee assignments.
 * Only includes employees that have a linked userId (User account).
 * 
 * COMMISSION SOURCE OF TRUTH: Employee.commissionSettings (not assignment)
 */
async function getClientTeamAssignedUsers(clientId, session) {
  try {
    const query = ClientEmployeeAssignment.find({
      clientId,
      status: ASSIGNMENT_STATUS.ACTIVE,
    }).populate('employeeId');
    if (session) query.session(session);
    const assignments = await query.exec();

    const assignedUsers = [];
    for (const assignment of assignments) {
      const emp = assignment.employeeId;
      if (!emp || !emp.userId) continue; // Skip employees without linked User accounts
      // Commission priority: assignment-level override > Employee default
      const assignmentOverride = assignment.commissionSettings;
      let commissionEnabled, commissionPercentage;
      if (assignmentOverride?.enabled) {
        commissionEnabled = true;
        commissionPercentage = Number(assignmentOverride.percentage) || 0;
      } else {
        commissionEnabled = emp.commissionSettings?.enabled || false;
        commissionPercentage = commissionEnabled ? (Number(emp.commissionSettings?.percentage) || 0) : 0;
      }
      assignedUsers.push({
        userId: emp.userId,
        percentage: commissionPercentage,
      });
    }
    return assignedUsers;
  } catch (err) {
    console.error('getClientTeamAssignedUsers error:', err.message);
    if (session) throw err;
    return [];
  }
}

async function purchaseTaskFromTemplate(clientId, templateId, taskOptions = {}) {
  return withTaskTransaction(session => purchaseTaskInTransaction(clientId, templateId, taskOptions, session));
}

async function purchaseTaskInTransaction(clientId, templateId, taskOptions, session) {
  // Validate client exists
  const client = await User.findById(clientId).session(session).exec();
  if (!client || client.role !== 'CLIENT' || client.isDeleted) {
    throw new Error('Client not found');
  }

  // Validate template exists and is active
  const template = await TaskTemplate.findById(templateId).session(session).exec();
  if (!template) {
    throw new Error('Task template not found');
  }
  if (!template.isActive) {
    throw new Error('Task template is not available');
  }

  // Validate wallet exists
  const wallet = await Wallet.findOne({ clientId }).session(session).exec();
  if (!wallet) {
    throw new Error('Client wallet not found');
  }

  // HYBRID CREDIT DEDUCTION: subscriptionCredits first, then walletCredits
  const now = new Date();
  const subNotExpired = wallet.subscriptionExpiresAt && new Date(wallet.subscriptionExpiresAt) > now;
  const availableSubCredits = subNotExpired ? (wallet.subscriptionCredits || 0) : 0;
  const availableWalletCredits = wallet.walletCredits || 0;
  const totalAvailable = availableSubCredits + availableWalletCredits;

  validateTaskCharge(template.creditCost, wallet);
  if (totalAvailable < template.creditCost) {
    throw new Error('Insufficient balance');
  }

  const subDeduct = Math.min(availableSubCredits, template.creditCost);
  const remainingAfterSub = template.creditCost - subDeduct;
  const walletDeduct = Math.min(availableWalletCredits, remainingAfterSub);

  const newBalance = await debitTaskWallet(wallet, subDeduct, walletDeduct, session);
  {

    // Copy Plan's Default Team as snapshot (no fallback to client team)
    const taskAssignedUsers = (template.defaultAssignedUsers || [])
      .filter(u => u.userId && u.percentage > 0)
      .map(u => ({
        userId: u.userId,
        percentage: u.percentage,
      }));

    // Create Task entry
    const [task] = await Task.create([{
      clientId,
      title: template.name,
      description: template.description,
      creditCost: template.creditCost,
      creditsUsed: template.creditCost,
      // SOURCE SNAPSHOT: what each pool actually paid, so a later refund can
      // restore the original source instead of guessing.
      subscriptionCreditsUsed: subDeduct,
      walletCreditsUsed: walletDeduct,
      // AUDIT METADATA: records that the purchase consumed credits. It never
      // suppresses plan commission — payment commission (on the recharge) and
      // plan commission (on the credits consumed here) are independent.
      commissionSource: (subDeduct + walletDeduct) > 0 ? 'CREDITS' : 'PLAN',
      status: TASK_STATUS.PENDING,
      templateId: template._id,
      priority: taskOptions.priority || 'MEDIUM',
      startDate: taskOptions.startDate || new Date(),
      endDate: taskOptions.endDate || null,
      publicNotes: taskOptions.publicNotes || '',
      internalNotes: taskOptions.internalNotes || '',
      progressMode: taskOptions.progressMode || 'AUTO',
      progress: taskOptions.progress || 0,
      // Copy from Plan's Default Team (snapshot)
      ...(taskAssignedUsers.length > 0 ? { assignedUsers: taskAssignedUsers } : {}),
    }], { session });
    if (task.progressMode === 'AUTO') await updateTaskProgressAutomatically(task._id, session);

    // Create WalletTransaction entry
    const [transaction] = await WalletTransaction.create([{
      walletId: wallet._id,
      type: TRANSACTION_TYPES.TASK_PURCHASE,
      amount: -template.creditCost,
      description: `Purchased task: ${template.name}`,
      referenceId: task._id,
    }], { session });
    await creditLots.consume({ walletId: wallet._id, ledger: transaction,
      walletCredits: walletDeduct, subscriptionCredits: subDeduct, session });
    return { task, newBalance, transaction };
  }
}

async function assignTaskToClient(adminId, clientId, taskDetails) {
  return withTaskTransaction(session => assignTaskInTransaction(adminId, clientId, taskDetails, session));
}

async function assignTaskInTransaction(adminId, clientId, taskDetails, session) {
  console.log('=== TASK SERVICE: ASSIGN START ===' );
  
  // Validate client exists
  const client = await User.findById(clientId).session(session).exec();
  if (!client || client.role !== 'CLIENT' || client.isDeleted) {
    throw new Error('Client not found');
  }
  console.log('Step 1: Client found');

  // Validate wallet exists
  const wallet = await Wallet.findOne({ clientId }).session(session).exec();
  if (!wallet) {
    throw new Error('Client wallet not found');
  }
  // HYBRID CREDIT DEDUCTION: subscriptionCredits first, then walletCredits
  const now = new Date();
  const split = computeCreditSplit(wallet, taskDetails, now);
  const { availableSubCredits, availableWalletCredits, totalAvailable, charge: finalChargeAmount } = split;

  console.log('Step 2: Wallet found, walletCredits:', availableWalletCredits, 'subscriptionCredits:', availableSubCredits);

  console.log('=== TASK PRICING CALCULATION ===');
  console.log('Original Amount (creditCost):', taskDetails.creditCost);
  console.log('Offer Price:', taskDetails.offerPrice || 'not set');
  console.log('Final Wallet Deduction:', finalChargeAmount);

  validateTaskCharge(finalChargeAmount, wallet);
  if (totalAvailable < finalChargeAmount) {
    throw new Error('Insufficient balance');
  }
  console.log('Step 3: Balance check passed');

  const { subDeduct, walletDeduct } = split;

  const newBalance = await debitTaskWallet(wallet, subDeduct, walletDeduct, session);
  {
    console.log('Step 4: Wallet deducted, new balance:', newBalance);

    // Step 4.5: Auto-populate assignedUsers from client's team if not explicitly provided
    let resolvedAssignedUsers = taskDetails.assignedUsers;
    if (!resolvedAssignedUsers || !Array.isArray(resolvedAssignedUsers) || resolvedAssignedUsers.length === 0) {
      const teamUsers = await getClientTeamAssignedUsers(clientId, session);
      if (teamUsers.length > 0) {
        resolvedAssignedUsers = teamUsers;
        console.log('Step 4.5: Auto-populated assignedUsers from client team:', teamUsers.length, 'members');
      }
    }

    // Step 5: Create Task entry
    const [task] = await Task.create([{
      clientId,
      title: taskDetails.title,
      description: taskDetails.description,
      creditCost: taskDetails.creditCost,
      creditsUsed: finalChargeAmount,
      // SOURCE SNAPSHOT: what each pool actually paid, so a later refund can
      // restore the original source instead of guessing.
      subscriptionCreditsUsed: subDeduct,
      walletCreditsUsed: walletDeduct,
      // AUDIT METADATA: records that the assignment consumed credits. It never
      // suppresses plan commission — payment commission and plan commission are
      // independent sources.
      commissionSource: (subDeduct + walletDeduct) > 0 ? 'CREDITS' : 'PLAN',
      status: TASK_STATUS.PENDING,
      assignedBy: adminId,
      priority: taskDetails.priority || 'MEDIUM',
      startDate: taskDetails.startDate || new Date(),
      endDate: taskDetails.endDate || null,
      publicNotes: taskDetails.publicNotes || '',
      internalNotes: taskDetails.internalNotes || '',
      progressMode: taskDetails.progressMode || 'AUTO',
      progress: taskDetails.progress || 0,
      // SMART PROGRESS SYSTEM
      progressTarget: taskDetails.progressTarget || 100,
      progressAchieved: taskDetails.progressAchieved || 0,
      showProgressDetails: taskDetails.showProgressDetails || false,
      milestones: taskDetails.milestones || progressService.createDefaultMilestones(),
      // PHASE F: PLAN SYSTEM EXTENSIONS
      quantity: taskDetails.quantity,
      showQuantityToClient: taskDetails.showQuantityToClient,
      showCreditsToClient: taskDetails.showCreditsToClient,
      isListedInPlans: taskDetails.isListedInPlans || false,
      targetClients: taskDetails.targetClients || null,
      featureImage: taskDetails.featureImage,
      offerPrice: taskDetails.offerPrice,
      originalPrice: taskDetails.originalPrice,
      countdownEndDate: taskDetails.countdownEndDate,
      // TASK ASSIGNMENT SYSTEM
      assignedTo: taskDetails.assignedTo || null,
      commissionType: taskDetails.commissionType || 'percentage',
      commissionValue: taskDetails.commissionValue || 0,
      // MULTI-ASSIGNMENT & COMMISSION ROLE TEMPLATES
      ...(resolvedAssignedUsers && resolvedAssignedUsers.length > 0 ? { assignedUsers: resolvedAssignedUsers } : {}),
      ...(taskDetails.defaultCommissionRoles ? { defaultCommissionRoles: taskDetails.defaultCommissionRoles } : {}),
    }], { session });
    console.log('Step 5: Task created:', task._id.toString());

    // Step 5.5: Calculate initial progress and update milestones
    await progressService.updateTaskProgress(task, { session });
    if (task.progressMode === 'AUTO') await updateTaskProgressAutomatically(task._id, session);

    // Step 6: Create WalletTransaction entry with task reference
    const [transaction] = await WalletTransaction.create([{
      walletId: wallet._id,
      type: TRANSACTION_TYPES.TASK_ASSIGNED,
      amount: -finalChargeAmount,
      description: `Assigned task: ${taskDetails.title}`,
      referenceId: task._id,
    }], { session });
    await creditLots.consume({ walletId: wallet._id, ledger: transaction,
      walletCredits: walletDeduct, subscriptionCredits: subDeduct, session });
    console.log('Step 6: Transaction created:', transaction._id.toString());

    // --- Billing Hook removed (module not available) ---
    console.log('Step 7: Billing hook skipped');
    
    console.log('=== TASK SERVICE: ASSIGN COMPLETE ===' );
    return { task, newBalance, transaction };
  }
}

// Utility function to calculate progress based on start/end dates
const calculateProgressFromTimeline = (startDate, endDate) => {
  if (!startDate || !endDate) {
    return 0;
  }
  
  const start = new Date(startDate);
  const end = new Date(endDate);
  const now = new Date();
  
  // If end date is in the past, max out at 80% until manual override
  if (now >= end) {
    return 80;
  }
  
  // Calculate percentage of time elapsed between start and end
  const totalTime = end - start;
  const elapsedTime = now - start;
  
  if (elapsedTime <= 0) {
    return 0;
  }
  
  // Calculate progress percentage
  let progress = Math.round((elapsedTime / totalTime) * 100);
  
  // Cap at 80% until manual review
  return Math.min(progress, 80);
};

// Function to update task progress automatically
const updateTaskProgressAutomatically = async (taskId, session) => {
  try {
    const query = Task.findById(taskId);
    if (session) query.session(session);
    const task = await query;
    if (!task || task.progressMode !== 'AUTO') {
      return task;
    }
    
    // Only update progress if it's auto-mode and less than 80%
    if (task.progress < 80) {
      const calculatedProgress = calculateProgressFromTimeline(task.startDate, task.endDate);
      
      // Only update if the calculated progress is greater than current progress
      if (calculatedProgress > task.progress) {
        const updatedTask = await Task.findByIdAndUpdate(
          taskId,
          { progress: calculatedProgress },
          { new: true, ...(session ? { session } : {}) }
        );
        return updatedTask;
      }
    }
    
    return task;
  } catch (error) {
    console.error('Error updating task progress automatically:', error);
    throw error;
  }
};

module.exports = {
  purchaseTaskFromTemplate,
  assignTaskToClient,
  updateTaskProgressAutomatically,
  calculateProgressFromTimeline,
  getClientTeamAssignedUsers,
  computeCreditSplit,
};