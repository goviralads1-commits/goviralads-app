const express = require('express');
const mongoose = require('mongoose');
const Wallet = require('../models/Wallet');
const creditLots = require('../services/creditLotService');
const { WalletTransaction, TRANSACTION_TYPES } = require('../models/WalletTransaction');
const { RechargeRequest, RECHARGE_STATUS } = require('../models/RechargeRequest');
const { Task, TASK_STATUS } = require('../models/Task');
const { Category } = require('../models/Category');
const TaskTemplate = require('../models/TaskTemplate');
const Role = require('../models/Role');
const { assignTaskToClient, getClientTeamAssignedUsers } = require('../services/taskService');
const progressService = require('../services/progressService');
const { getSystemOverview, getCreditFlowByPeriod, getTopSpenders, getTaskAnalyticsByTemplate, getTaskAnalyticsByStatus, getClientWalletSummary, getClientTaskSummary, getClientRecentActivity } = require('../services/reportingService');
const { getNotificationsForUser, markNotificationAsRead, markAllNotificationsAsRead, createNotification, getUnreadCount, NOTIFICATION_TYPES, ENTITY_TYPES } = require('../services/notificationService');
const emailService = require('../services/emailService');
const User = require('../models/User');
const Notice = require('../models/Notice');
const LegalPage = require('../models/LegalPage');
const OfficeConfig = require('../models/OfficeConfig');
const Settings = require('../models/Settings');
const { ROLES } = require('../config');
const { Order, ORDER_STATUS, PAYMENT_STATUS } = require('../models/Order');
const { Invoice, INVOICE_STATUS } = require('../models/Invoice');
const { Receipt, RECEIPT_STATUS } = require('../models/Receipt');
const BillingConfig = require('../models/BillingConfig');
const CreditPlan = require('../models/CreditPlan');
const Coupon = require('../models/Coupon');
const { SubscriptionRequest, SUBSCRIPTION_REQUEST_STATUS } = require('../models/SubscriptionRequest');
const billingService = require('../services/billingService');
// CommissionLog is still used directly by the analytics/earnings/delete
// routes below (aggregates, listings, backfill, client deletion).
const CommissionLog = require('../models/CommissionLog');
const EarningsLedger = require('../models/EarningsLedger');
const EarningsConfig = require('../models/EarningsConfig');
const EarningsRedeemRequest = require('../models/EarningsRedeemRequest');
const pdfService = require('../services/pdfService');
const { ProgressIconLibrary } = require('../models/ProgressIconLibrary');
const { authenticateJWT } = require('../middleware/auth');
const { requireAdmin, isMainAdminAccountRecord } = require('../middleware/authorization');
const { requirePermission, checkPermission, ALL_PERMISSIONS } = require('../middleware/permissions');
const { stripHtmlTags } = require('../utils/validators');
const DeviceToken = require('../models/DeviceToken');
const pushNotificationService = require('../services/pushNotificationService');
// Daily Task capacity / booking control (see utils/planBooking.js).
const planBookingService = require('../services/planBookingService');
const { resolveAssignedClientIds } = require('../services/staffClientScope');
const { computeCreditDelta } = require('../utils/transactionHelpers');
const Notification = require('../models/Notification');
const { ClientEmployeeAssignment } = require('../models/ClientEmployeeAssignment');
const UserSubscription = require('../models/UserSubscription');
const { ReminderLog } = require('../models/ReminderLog');
const mediaStorage = require('../services/mediaStorageService');
const { orderContentFiles } = require('../utils/orderContent');
// COMMISSION WRITER: shared transactional CommissionLog + EarningsLedger
// creator (moved verbatim from this file into the service; also used by the
// client-side auto-completion settlement).
const { createCommissionWithLedger, isPlanCommissionEligible } = require('../services/commissionService');
// PAYMENT COMMISSION: client-level commission on verified money received
// (approved credits recharge / approved direct UPI plan payment). Reuses the
// existing client assignment resolver, ledger writer and earnings display.
const {
  distributePaymentCommission,
  resolveApprovedRechargeCommission,
  resolveApprovedCreditPlanCommission,
  resolveApprovedUpiOrderCommission,
} = require('../services/paymentCommissionService');

const router = express.Router();

// COMMISSION WRITER: createCommissionWithLedger was moved verbatim to
// src/services/commissionService.js (single shared implementation for the
// admin completion paths and the client auto-completion settlement) and is
// imported above. reverseCommissionForTask stays local to the admin router.

// Helper: Reverse commission for a task (used on task reopen)
async function reverseCommissionForTask(taskId, reason) {
  try {
    const ledgerEntries = await EarningsLedger.find({
      sourceTaskId: taskId,
      type: 'COMMISSION_EARNED',
    }).exec();

    for (const entry of ledgerEntries) {
      await EarningsLedger.create({
        userId: entry.userId,
        type: 'COMMISSION_REVERSED',
        amount: -Math.abs(entry.amount),
        sourceTaskId: taskId,
        sourceCommissionLogId: entry.sourceCommissionLogId,
        note: reason || 'Commission reversed on task reopen',
      });
    }

    await Task.findByIdAndUpdate(taskId, {
      $set: { commissionEarned: null, companyEarning: null },
    });

    console.log(`[COMMISSION-REVERSE] Reversed ${ledgerEntries.length} ledger entries for task ${taskId}`);
    return ledgerEntries.length;
  } catch (err) {
    console.error(`[COMMISSION-REVERSE] Failed for task ${taskId}:`, err.message);
    return 0;
  }
}

router.use(authenticateJWT);
router.use(requireAdmin);
const { FIELDS: PUBLIC_CONTENT_FIELDS, pickContent, validateContent, stageContent } = require('../services/contentPublicationService');
const { publicCommerce } = require('../utils/planCommerce');
router.use(require('./adminPublication').router);
router.use(require('./adminOrderFinance'));
// AI draft review inbox — strict Main Admin account guard is applied inside.
router.use('/ai-drafts', require('./adminAiDrafts'));
// Manager AI (read-only CRM chat) — strict Main Admin account guard is applied inside.
router.use('/ai-manager', require('./adminAiManager'));

router.get('/wallets', async (req, res) => {
  try {
    // ROLE CHECK: Only main admin can see all wallets
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    let filter = {};
    if (!isMainAdmin) {
      // Manager: only clients assigned to them (Tasks plus preserved assignments)
      const assignedClientIds = await resolveAssignedClientIds(adminUser._id);
      filter.clientId = { $in: assignedClientIds };
    }
    
    const wallets = await Wallet.find(filter)
      .populate('clientId', 'identifier isDeleted status')
      .exec();

    const now = new Date();

    // Filter out deleted users and wallets with missing clientId
    const activeWallets = wallets.filter(w => w.clientId && !w.clientId.isDeleted);

    return res.status(200).json({
      wallets: activeWallets.map((w) => {
        // Use same calculated balance as detail endpoint
        const subNotExpired = w.subscriptionExpiresAt && new Date(w.subscriptionExpiresAt) > now;
        const activeSubCredits = subNotExpired ? (w.subscriptionCredits || 0) : 0;
        const walletCreditsValue = w.walletCredits || 0;
        const totalCredits = activeSubCredits + walletCreditsValue;

        return {
          clientId: w.clientId._id.toString(),
          clientIdentifier: w.clientId.identifier,
          balance: totalCredits,
          createdAt: w.createdAt,
          updatedAt: w.updatedAt,
        };
      }),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve wallets' });
  }
});

router.get('/wallets/:clientId', async (req, res) => {
  try {
    const { clientId } = req.params;

    // ROLE CHECK: Only main admin or assigned manager can view client wallet
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    if (!isMainAdmin) {
      // Manager: only clients assigned to them (Tasks plus preserved assignments)
      const assignedClientIds = await resolveAssignedClientIds(adminUser._id);
      if (!assignedClientIds.includes(String(clientId))) {
        return res.status(403).json({ error: 'Access denied: You are not assigned to this client' });
      }
    }

    const client = await User.findById(clientId).exec();

    if (!client || client.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const wallet = await Wallet.findOne({ clientId }).exec();

    if (!wallet) {
      return res.status(404).json({ error: 'Wallet not found for this client' });
    }

    // Check if subscription is expired
    const now = new Date();
    const subNotExpired = wallet.subscriptionExpiresAt && new Date(wallet.subscriptionExpiresAt) > now;
    const activeSubCredits = subNotExpired ? (wallet.subscriptionCredits || 0) : 0;
    const walletCreditsValue = wallet.walletCredits || 0;
    const totalCredits = activeSubCredits + walletCreditsValue;

    const transactions = await WalletTransaction.find({ walletId: wallet._id })
      .sort({ createdAt: -1 })
      .exec();

    return res.status(200).json({
      clientId: client._id.toString(),
      clientIdentifier: client.identifier,
      balance: totalCredits,
      subscriptionCredits: activeSubCredits,
      walletCredits: walletCreditsValue,
      totalCredits: totalCredits,
      subscriptionExpiresAt: subNotExpired ? wallet.subscriptionExpiresAt : null,
      transactions: transactions.map((t) => ({
        id: t._id.toString(),
        type: t.type,
        amount: t.amount,
        credits: t.credits || 0,
        creditDelta: computeCreditDelta(t),
        description: t.description,
        referenceId: t.referenceId ? t.referenceId.toString() : null,
        createdAt: t.createdAt,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve wallet details' });
  }
});

router.post('/wallets/:clientId/adjust', async (req, res) => {
  try {
    const { clientId } = req.params;
    const { credits, description, isHidden, targetPool } = req.body || {};
    
    // Backward compatibility: support 'amount' as alias for 'credits'
    const creditAmount = credits !== undefined ? credits : req.body.amount;

    // ROLE CHECK: Only main admin can adjust wallets
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    if (!isMainAdmin) {
      return res.status(403).json({ error: 'Access denied: Only main admin can adjust wallets' });
    }

    if (creditAmount === undefined || creditAmount === null) {
      return res.status(400).json({ error: 'credits is required' });
    }

    if (typeof creditAmount !== 'number' || creditAmount === 0) {
      return res.status(400).json({ error: 'credits must be a non-zero number' });
    }

    if (!description || typeof description !== 'string' || description.trim().length === 0) {
      return res.status(400).json({ error: 'description is required and must be a non-empty string' });
    }

    const client = await User.findById(clientId).exec();

    if (!client || client.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const wallet = await Wallet.findOne({ clientId }).exec();

    if (!wallet) {
      return res.status(404).json({ error: 'Wallet not found for this client' });
    }

    // Determine which pool to adjust
    const pool = targetPool === 'subscription' ? 'subscriptionCredits' : 'walletCredits';
    const currentValue = wallet[pool] || 0;
    
    // Safety: don't allow negative credits
    if (currentValue + creditAmount < 0) {
      return res.status(400).json({ error: 'Insufficient credits for this adjustment' });
    }

    // Atomic update
    const updatedWallet = await Wallet.findByIdAndUpdate(
      wallet._id,
      { $inc: { [pool]: creditAmount } },
      { new: true }
    );

    const transaction = await WalletTransaction.create({
      walletId: wallet._id,
      type: TRANSACTION_TYPES.ADMIN_ADJUSTMENT,
      amount: 0,
      credits: creditAmount,
      description: description.trim(),
      isHidden: isHidden === true,
      referenceId: null,
    });

    // Only notify if NOT hidden
    if (!isHidden) {
      try {
        await createNotification({
          recipientId: clientId,
          type: NOTIFICATION_TYPES.WALLET_ADJUSTED,
          title: 'Credits Adjusted',
          message: `Your credits were adjusted by ${creditAmount > 0 ? '+' : ''}${creditAmount}. Reason: ${description.trim()}`,
          relatedEntity: {
            entityType: ENTITY_TYPES.WALLET,
            entityId: wallet._id,
          },
          notifyByPush: true,
        });
      } catch (err) {
        console.error('Failed to notify client of wallet adjustment:', err.message);
      }
    }

    return res.status(200).json({
      clientId: client._id.toString(),
      clientIdentifier: client.identifier,
      walletCredits: updatedWallet.walletCredits,
      subscriptionCredits: updatedWallet.subscriptionCredits,
      adjustment: {
        id: transaction._id.toString(),
        credits: transaction.credits,
        pool: pool,
        isHidden: transaction.isHidden,
        description: transaction.description,
        createdAt: transaction.createdAt,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to adjust wallet credits' });
  }
});

// POST /admin/wallet/hide-transaction - Hide a specific transaction
router.post('/wallet/hide-transaction', async (req, res) => {
  try {
    const { transactionId } = req.body;

    if (!transactionId) {
      return res.status(400).json({ error: 'transactionId is required' });
    }

    const transaction = await WalletTransaction.findById(transactionId).exec();
    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found' });
    }

    await WalletTransaction.findByIdAndUpdate(transactionId, { $set: { isHidden: true } });

    return res.status(200).json({ success: true, transactionId, isHidden: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to hide transaction' });
  }
});

// POST /admin/wallet/unhide-transaction - Unhide a specific transaction
router.post('/wallet/unhide-transaction', async (req, res) => {
  try {
    const { transactionId } = req.body;

    if (!transactionId) {
      return res.status(400).json({ error: 'transactionId is required' });
    }

    const transaction = await WalletTransaction.findById(transactionId).exec();
    if (!transaction) {
      return res.status(404).json({ error: 'Transaction not found' });
    }

    await WalletTransaction.findByIdAndUpdate(transactionId, { $set: { isHidden: false } });

    return res.status(200).json({ success: true, transactionId, isHidden: false });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to unhide transaction' });
  }
});

router.get('/recharge-requests', async (req, res) => {
  try {
    const { status } = req.query;

    let filter = {};
    if (status) {
      if (!Object.values(RECHARGE_STATUS).includes(status)) {
        return res.status(400).json({ error: 'Invalid status filter' });
      }
      filter.status = status;
    }

    // ROLE CHECK: Only main admin can see all requests
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    if (!isMainAdmin) {
      // Manager: only clients assigned to them (Tasks plus preserved assignments)
      const assignedClientIds = await resolveAssignedClientIds(adminUser._id);
      filter.clientId = { $in: assignedClientIds };
    }

    const requests = await RechargeRequest.find(filter)
      .populate('clientId', 'identifier profile.name')
      .populate('reviewedBy', 'identifier')
      .sort({ createdAt: -1 })
      .exec();

    return res.status(200).json({
      requests: requests.map((r) => ({
        id: r._id.toString(),
        clientId: (r.clientId?._id || r.populated?.('clientId'))?.toString() || null,
        clientIdentifier: r.clientId?.identifier || 'Deleted or unavailable account',
        clientName: r.clientId?.profile?.name || r.clientId?.identifier || '',
        amount: r.amount,
        paymentReference: r.paymentReference,
        reference: r.reference || null,
        // Legacy UPI requests predate this field but still carry an intentId.
        paymentMethod: r.paymentMethod || (r.intentId ? 'UPI' : null),
        status: r.status,
        reviewedBy: r.reviewedBy ? r.reviewedBy._id.toString() : null,
        reviewedByIdentifier: r.reviewedBy ? r.reviewedBy.identifier : null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve recharge requests' });
  }
});

router.post('/recharge-requests/:id/approve', async (req, res) => {
  try {
    const { id } = req.params;
    const adminId = req.user.id;
    
    // ROLE CHECK: Only main admin can approve recharge requests
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    if (!isMainAdmin) {
      return res.status(403).json({ error: 'Access denied: Only main admin can approve recharge requests' });
    }
    
    console.log('=== APPROVE START ===' );
    console.log('Request ID:', id);
    console.log('Admin ID:', adminId);

    const session = await mongoose.startSession();
    let updatedRequest, wallet, transaction;
    try {
      await session.withTransaction(async () => {
        updatedRequest = await RechargeRequest.findOneAndUpdate(
          { _id: id, status: RECHARGE_STATUS.PENDING },
          { $set: { status: RECHARGE_STATUS.APPROVED, reviewedBy: adminId, reviewedAt: new Date() } },
          { new: true, session }
        ).exec();
        if (!updatedRequest) throw Object.assign(new Error('Request already processed'), { status: 400 });
        const clientExists = await User.findOne({ _id: updatedRequest.clientId, role: 'CLIENT', isDeleted: { $ne: true } }).session(session).exec();
        if (!clientExists) throw new Error('Client account is unavailable');
        wallet = await Wallet.findOne({ clientId: updatedRequest.clientId }).session(session).exec();
        if (!wallet) throw Object.assign(new Error('Wallet not found for this client'), { status: 404 });
        if (!Number.isFinite(updatedRequest.amount) || updatedRequest.amount <= 0) throw new Error('Invalid recharge amount');
        wallet = await Wallet.findByIdAndUpdate(wallet._id,
          { $inc: { walletCredits: updatedRequest.amount } }, { new: true, ...creditLots.managed(session) });
        [transaction] = await WalletTransaction.create([{
          walletId: wallet._id,
          type: TRANSACTION_TYPES.RECHARGE_APPROVED,
          credits: updatedRequest.amount,
          amount: updatedRequest.amount,
          description: updatedRequest.paymentReference ? `Recharge approved (Ref: ${updatedRequest.paymentReference})` : 'Recharge approved',
          referenceId: updatedRequest._id,
        }], { session });
        await creditLots.issuePurchase({ walletId: wallet._id, request: updatedRequest, ledger: transaction, sourceModel: 'RechargeRequest', session });
      });
    } catch (err) {
      return res.status(err.status || 500).json({ error: err.status ? err.message : 'Recharge approval failed; financial transaction rolled back' });
    } finally {
      await session.endSession();
    }
    console.log('Step 5: Transaction created:', transaction._id.toString());

    // --- PAYMENT COMMISSION (client-level) ---
    // Trigger: THIS approved recharge request, i.e. the moment the bank receipt
    // was verified. The base is the INR amount paid, never the credits granted.
    // Non-blocking: a commission failure must never undo a verified payment,
    // and the writer is idempotent so a retry cannot duplicate it.
    try {
      const commissionSource = resolveApprovedRechargeCommission(updatedRequest);
      if (commissionSource) {
        const result = await distributePaymentCommission({ ...commissionSource, createdByAdminId: adminId });
        console.log('[PAYMENT-COMMISSION] Recharge:', result.reason || `${result.entries.length} entries on \u20b9${result.base}`);
      }
    } catch (commissionErr) {
      console.error('[PAYMENT-COMMISSION] Recharge approval failed (non-blocking):', commissionErr.message);
    }

    console.log('=== APPROVE COMPLETE ===');

    // --- Billing Hook - Create Invoice for Recharge ---
    let invoice = null;
    try {
      invoice = await billingService.createInvoiceForRecharge(updatedRequest, transaction, adminId);
      if (invoice) {
        console.log('[BILLING] Invoice created:', invoice.invoiceNumber);
      }
    } catch (billingErr) {
      console.error('[BILLING] Failed to create invoice (non-blocking):', billingErr.message);
    }
    console.log('=== APPROVE COMPLETE ===');

    // --- Notification Hook (Phase 5) ---
    try {
      await createNotification({
        recipientId: updatedRequest.clientId,
        type: NOTIFICATION_TYPES.RECHARGE_APPROVED,
        title: 'Recharge Approved',
        message: `Your recharge request for ₹${updatedRequest.amount} has been approved.`,
        relatedEntity: {
          entityType: ENTITY_TYPES.RECHARGE_REQUEST,
          entityId: updatedRequest._id,
        },
        notifyByEmail: true, // Email trigger for important event
        notifyByPush: true,
      });
    } catch (err) {
      console.error('Failed to notify client of recharge approval:', err.message);
    }

    // --- Email Hook (HIGH PRIORITY FIX) ---
    // Client email addresses are personal data: never write them to server logs.
    try {
      const clientUser = await User.findById(updatedRequest.clientId).exec();
      const recipientEmail = clientUser?.identifier;
      
      if (!recipientEmail) {
        console.error('[EMAIL TRIGGER] Cannot send wallet update email: no identifier on client');
      } else if (!emailService.isValidEmail(recipientEmail)) {
        console.error('[EMAIL TRIGGER] Cannot send wallet update email: identifier is not a valid email');
      } else {
        const emailResult = await emailService.sendWalletUpdate(recipientEmail, {
          amount: updatedRequest.amount,
          description: `Recharge approved${updatedRequest.paymentReference ? ` (Ref: ${updatedRequest.paymentReference})` : ''}`,
          newBalance: (wallet.walletCredits || 0) + (wallet.subscriptionExpiresAt && new Date(wallet.subscriptionExpiresAt) > new Date() ? (wallet.subscriptionCredits || 0) : 0)
        });
        
        if (emailResult.success) {
          console.log('[EMAIL TRIGGER] Wallet update email sent, message id:', emailResult.messageId);
        } else {
          console.error('[EMAIL TRIGGER] Wallet update email failed:', emailResult.reason || emailResult.error);
        }
      }
    } catch (emailErr) {
      console.error('[EMAIL TRIGGER] Exception during wallet update email send:', emailErr.message);
    }
    // ------------------------------------

    return res.status(200).json({
      id: updatedRequest._id.toString(),
      clientId: updatedRequest.clientId.toString(),
      amount: updatedRequest.amount,
      paymentReference: updatedRequest.paymentReference || '',
      status: updatedRequest.status,
      reviewedBy: adminId,
      walletBalance: (wallet.walletCredits || 0) + (wallet.subscriptionExpiresAt && new Date(wallet.subscriptionExpiresAt) > new Date() ? (wallet.subscriptionCredits || 0) : 0),
      transactionId: transaction._id.toString(),
      invoiceId: invoice?._id?.toString() || null,
      invoiceNumber: invoice?.invoiceNumber || null,
      billingWarning: invoice ? null : 'Recharge approved, but no invoice was issued. Tax treatment and payment reconciliation require review; this is not a tax-free/exempt designation. Do not repeat the approval or request additional payment.',
    });
  } catch (err) {
    console.error('=== APPROVE ERROR ===' );
    console.error('Error:', err.message);
    console.error('Stack:', err.stack);
    return res.status(500).json({ error: 'Failed to approve recharge request' });
  }
});

router.post('/recharge-requests/:id/reject', async (req, res) => {
  try {
    const { id } = req.params;
    const adminId = req.user.id;
    
    // ROLE CHECK: Only main admin can reject recharge requests
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    if (!isMainAdmin) {
      return res.status(403).json({ error: 'Access denied: Only main admin can reject recharge requests' });
    }
    
    console.log('=== REJECT START ===' );
    console.log('Request ID:', id);

    const request = await RechargeRequest.findById(id).exec();
    console.log('Step 1: Found request:', request ? request._id.toString() : 'NOT FOUND');

    if (!request) {
      return res.status(404).json({ error: 'Recharge request not found' });
    }

    if (request.status !== RECHARGE_STATUS.PENDING) {
      return res.status(400).json({ error: 'Only PENDING requests can be rejected' });
    }
    console.log('Step 2: Request status is PENDING');

    // Use findByIdAndUpdate to avoid full document validation
    const updatedRequest = await RechargeRequest.findByIdAndUpdate(
      id,
      { status: RECHARGE_STATUS.REJECTED, reviewedBy: adminId },
      { new: true }
    );
    console.log('Step 3: Request status updated to REJECTED');
    console.log('=== REJECT COMPLETE ===');

    // --- Notification Hook (Phase 5) ---
    try {
      await createNotification({
        recipientId: updatedRequest.clientId,
        type: NOTIFICATION_TYPES.RECHARGE_REJECTED,
        title: 'Recharge Rejected',
        message: `Your recharge request for ₹${updatedRequest.amount} has been rejected.`,
        relatedEntity: {
          entityType: ENTITY_TYPES.RECHARGE_REQUEST,
          entityId: updatedRequest._id,
        },
        notifyByEmail: true, // Email trigger for important event
        notifyByPush: true,
      });
    } catch (err) {
      console.error('Failed to notify client of recharge rejection:', err.message);
    }
    // ------------------------------------

    return res.status(200).json({
      id: updatedRequest._id.toString(),
      clientId: updatedRequest.clientId.toString(),
      amount: updatedRequest.amount,
      paymentReference: updatedRequest.paymentReference || '',
      status: updatedRequest.status,
      reviewedBy: adminId,
    });
  } catch (err) {
    console.error('=== REJECT ERROR ===' );
    console.error('Error:', err.message);
    console.error('Stack:', err.stack);
    return res.status(500).json({ error: 'Failed to reject recharge request' });
  }
});

// DELETE /admin/recharge-requests/:id - Delete pending recharge request (no financial side effects)
router.delete('/recharge-requests/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // ROLE CHECK: Only main admin can delete recharge requests
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;

    if (!isMainAdmin) {
      return res.status(403).json({ error: 'Access denied: Only main admin can delete recharge requests' });
    }

    const request = await RechargeRequest.findById(id).exec();
    if (!request) {
      return res.status(404).json({ error: 'Recharge request not found' });
    }
    if (request.status !== RECHARGE_STATUS.PENDING) {
      return res.status(400).json({ error: 'Only PENDING requests can be deleted' });
    }

    const removed = await RechargeRequest.findOneAndDelete({ _id: id, status: RECHARGE_STATUS.PENDING }).exec();
    if (!removed) return res.status(409).json({ error: 'Request changed; approved history is protected' });

    return res.status(200).json({ message: 'Request deleted', id });
  } catch (err) {
    console.error('[RECHARGE] Delete error:', err.message);
    return res.status(500).json({ error: 'Failed to delete recharge request' });
  }
});

// ================== SUBSCRIPTION REQUESTS ==================

// GET /admin/subscription-requests - List all subscription requests
router.get('/subscription-requests', async (req, res) => {
  try {
    const { status } = req.query;

    let filter = {};
    if (status) {
      if (!Object.values(SUBSCRIPTION_REQUEST_STATUS).includes(status)) {
        return res.status(400).json({ error: 'Invalid status filter' });
      }
      filter.status = status;
    }

    // ROLE CHECK: Only main admin can see all requests
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    if (!isMainAdmin) {
      // Manager: only clients assigned to them (Tasks plus preserved assignments)
      const assignedClientIds = await resolveAssignedClientIds(adminUser._id);
      filter.clientId = { $in: assignedClientIds };
    }

    const requests = await SubscriptionRequest.find(filter)
      .populate('clientId', 'identifier')
      .populate('reviewedBy', 'identifier')
      .sort({ createdAt: -1 })
      .exec();

    return res.status(200).json({
      requests: requests.map((r) => ({
        id: r._id.toString(),
        clientId: (r.clientId?._id || r.populated?.('clientId'))?.toString() || null,
        clientIdentifier: r.clientId?.identifier || 'Deleted or unavailable account',
        planId: r.planId?.toString() || null,
        planName: r.planName,
        planPrice: r.planPrice,
        finalPrice: r.finalPrice,
        totalCredits: r.totalCredits,
        couponCode: r.couponCode,
        couponDiscount: r.couponDiscount,
        transactionId: r.transactionId || null,
        paymentMethod: r.paymentMethod || null,
        status: r.status,
        reviewedBy: r.reviewedBy ? r.reviewedBy._id.toString() : null,
        reviewedByIdentifier: r.reviewedBy ? r.reviewedBy.identifier : null,
        rejectionReason: r.rejectionReason,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    });
  } catch (err) {
    console.error('[SUB_REQ] Fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to retrieve subscription requests' });
  }
});

// POST /admin/subscription-requests/:id/approve - Approve subscription request
router.post('/subscription-requests/:id/approve', async (req, res) => {
  try {
    const { id } = req.params;
    const adminId = req.user.id;
    
    // ROLE CHECK: Main admin OR manager with canApproveRecharge permission
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    const canApprove = isMainAdmin || adminUser?.customRole?.permissions?.canApproveRecharge === true;
    
    if (!canApprove) {
      return res.status(403).json({ error: 'Access denied: You do not have permission to approve subscription requests' });
    }
    
    console.log('=== SUBSCRIPTION APPROVE START ===');
    console.log('Request ID:', id);

    const preCheck = await SubscriptionRequest.findById(id).exec();
    if (!preCheck) return res.status(404).json({ error: 'Subscription request not found' });
    if (preCheck.status !== SUBSCRIPTION_REQUEST_STATUS.PENDING) {
      return res.status(400).json({ error: 'Request already processed or unavailable' });
    }
    let invoice = null;

    // The required invoice, its number, payment ledger and credit grant commit together.
    // A billing hold rolls back the approval; existing invoices are never rewritten.
    const mongoose = require('mongoose');
    const session = await mongoose.startSession();

    let updatedRequest, updatedWallet, transaction;
    try {
      await session.withTransaction(async () => {
        // Atomic status lock (inside transaction — rolls back on failure)
        updatedRequest = await SubscriptionRequest.findOneAndUpdate(
          { _id: id, status: SUBSCRIPTION_REQUEST_STATUS.PENDING },
          {
            $set: {
              status: SUBSCRIPTION_REQUEST_STATUS.APPROVED,
              reviewedBy: adminId,
              reviewedAt: new Date()
            }
          },
          { new: true, session }
        ).exec();

        if (!updatedRequest) {
          throw new Error('REQUEST_ALREADY_PROCESSED');
        }

        // Validate clientId
        if (!updatedRequest.clientId) {
          throw new Error('Invalid clientId in request');
        }

        const clientExists = await User.findOne({ _id: updatedRequest.clientId, role: 'CLIENT', isDeleted: { $ne: true } }).session(session).exec();
        if (!clientExists) throw new Error('Client account is unavailable');

        // Grant EXACTLY what was agreed when the client paid. The request carries
        // an immutable snapshot (price, credits, plan bonus, coupon bonus,
        // validity), so the live CreditPlan is intentionally NOT consulted here:
        // plan edits made after purchase must never change this activation.
        const snapshotPlanCredits = Number(updatedRequest.planCredits) || 0;
        const snapshotPlanBonusCredits = Number(updatedRequest.planBonusCredits) || 0;
        const snapshotTotalCredits = Number(updatedRequest.totalCredits);
        // totalCredits already includes any bonus-coupon credits shown at checkout.
        const creditsToAdd = Number.isFinite(snapshotTotalCredits) && snapshotTotalCredits > 0
          ? snapshotTotalCredits
          : snapshotPlanCredits + snapshotPlanBonusCredits;
        const validityDays = Number(updatedRequest.planValidityDays) || 30;
        // paidAmount = money actually paid after any discount coupon.
        // planPrice = list price of the plan bought (upgrade comparison baseline).
        const paidAmount = Number(updatedRequest.finalPrice) || 0;
        const planPrice = Number(updatedRequest.planPrice) || 0;

        if (creditsToAdd <= 0) {
          throw new Error('Invalid subscription snapshot: credits must be greater than 0');
        }

        // Get or create wallet (safe initialization)
        const now = new Date();
        let wallet = await Wallet.findOne({ clientId: updatedRequest.clientId }).session(session).exec();
        if (!wallet) {
          const created = await Wallet.create([{
            clientId: updatedRequest.clientId,
            balance: 0,
            walletCredits: 0,
            subscriptionCredits: 0
          }], { session });
          wallet = created[0];
        }

        // ADD credits and RESET expiry
        const newExpiry = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000);
        updatedWallet = await Wallet.findByIdAndUpdate(
          wallet._id,
          updatedRequest.creditPool === 'WALLET'
            ? { $inc: { walletCredits: creditsToAdd } }
            : {
              $inc: { subscriptionCredits: creditsToAdd },
              $set: {
                subscriptionExpiresAt: newExpiry,
                currentPlanId: updatedRequest.planId,
                currentPlanPrice: planPrice
              }
            },
          { new: true, ...creditLots.managed(session) }
        );

        // Safety check: ensure credits not negative
        if (updatedRequest.creditPool !== 'WALLET' && updatedWallet.subscriptionCredits < 0) {
          await Wallet.findByIdAndUpdate(wallet._id, { $set: { subscriptionCredits: 0 } }, { session });
        }

        // Record wallet transaction
        transaction = await WalletTransaction.create([{
          walletId: wallet._id,
          type: 'SUBSCRIPTION_PURCHASE',
          amount: -paidAmount,
          credits: creditsToAdd,
          description: `${updatedRequest.creditPool === 'WALLET' ? 'Non-expiring Wallet Pack' : 'Subscription Plan'}: ${updatedRequest.planName}`,
          referenceId: updatedRequest._id,
        }], { session });
        transaction = transaction[0];
        const issuedLot = await creditLots.issuePurchase({ walletId: wallet._id, request: updatedRequest, ledger: transaction, sourceModel: 'SubscriptionRequest', session });
        // A request that declares its credit pool must produce acquisition evidence.
        // issuePurchase returns null when it cannot reconcile the purchase snapshot.
        // Legacy requests without a pool snapshot keep their original grant-only behavior.
        if (updatedRequest.creditPool && issuedLot === null) {
          throw new Error('Credit acquisition lot was not created for a pool-tagged purchase');
        }
        invoice = await billingService.createInvoiceForSubscription(updatedRequest, transaction, adminId, session);
        if (!invoice) throw new Error('Required subscription invoice was not created');
      });
    } catch (txErr) {
      await session.endSession();
      if (txErr.message === 'REQUEST_ALREADY_PROCESSED') {
        console.log('[SUB_APPROVE] Request was processed concurrently');
        return res.status(400).json({ error: 'Request already processed' });
      }
      console.error('[SUB_APPROVE] Transaction aborted, all changes rolled back:', txErr.message);
      if (txErr.code === 'BILLING_RECONCILIATION_REQUIRED') {
        return res.status(409).json({ code: txErr.code, error: `${txErr.message} Approval remains pending; no credits were granted.`, creditsGranted: false, requestId: id });
      }
      return res.status(500).json({ error: 'Failed to approve subscription request', details: txErr.message });
    }
    await session.endSession();

    // --- PAYMENT COMMISSION (client-level) ---
    // Trigger: THIS approved credit plan purchase, i.e. the moment the payment
    // was verified. finalPrice is the money actually paid; totalCredits may
    // include bonus credits and is NEVER the commission base.
    try {
      const commissionSource = resolveApprovedCreditPlanCommission(updatedRequest);
      if (commissionSource) {
        const result = await distributePaymentCommission({ ...commissionSource, createdByAdminId: adminId });
        console.log('[PAYMENT-COMMISSION] Credit plan:', result.reason || `${result.entries.length} entries on \u20b9${result.base}`);
      }
    } catch (commissionErr) {
      console.error('[PAYMENT-COMMISSION] Credit plan approval failed (non-blocking):', commissionErr.message);
    }

    console.log(`[SUB_REQ] Approved: ${updatedRequest.planName}, Credits: ${transaction.credits}, Invoice: ${invoice.invoiceNumber}`);
    console.log('=== SUBSCRIPTION APPROVE COMPLETE ===');

    // 6b. Cancel pending renewal reminders for this client's old subscriptions
    // Primary protection is the Wallet.subscriptionExpiresAt reset (already done above),
    // which prevents the reminder job from matching old dates. This is supplementary cleanup.
    try {
      const { ReminderLog, REMINDER_STATUS } = require('../models/ReminderLog');
      const cancelled = updatedRequest.creditPool === 'WALLET' ? { modifiedCount: 0 } : await ReminderLog.updateMany(
        { recipientId: updatedRequest.clientId, status: REMINDER_STATUS.SENT },
        { $set: { status: REMINDER_STATUS.CANCELLED } }
      );
      if (cancelled.modifiedCount > 0) {
        console.log(`[REMINDER] Cancelled ${cancelled.modifiedCount} pending reminder(s) for client ${updatedRequest.clientId} (renewed)`);
      }
    } catch (remErr) {
      // Non-blocking — reminder cancellation is supplementary
      console.error('[REMINDER] Failed to cancel old reminders:', remErr.message);
    }

    // 7. Notify client
    try {
      await createNotification({
        recipientId: updatedRequest.clientId,
        type: 'SUBSCRIPTION_REQUEST_APPROVED',
        title: updatedRequest.creditPool === 'WALLET' ? 'Wallet Pack Approved' : 'Subscription Approved',
        message: `Your request for ${updatedRequest.planName} has been approved. ${transaction.credits} ${updatedRequest.creditPool === 'WALLET' ? 'non-expiring wallet' : 'subscription'} credits added!`,
        relatedEntity: { entityType: 'SUBSCRIPTION_REQUEST', entityId: updatedRequest._id },
        notifyByEmail: true,
        notifyByPush: true,
        pushUrl: '/wallet?scrollToSubscription=true',
      });
    } catch (notifErr) {
      console.error('[SUB_REQ] Notification error:', notifErr.message);
    }

    return res.status(200).json({
      id: updatedRequest._id.toString(),
      clientId: updatedRequest.clientId.toString(),
      planName: updatedRequest.planName,
      totalCredits: transaction.credits,
      status: updatedRequest.status,
      walletBalance: (Number(updatedWallet.walletCredits) || 0) + (Number(updatedWallet.subscriptionCredits) || 0),
      subscriptionCredits: updatedWallet.subscriptionCredits,
      walletCredits: updatedWallet.walletCredits,
      creditPool: updatedRequest.creditPool || 'SUBSCRIPTION',
      expiresAt: updatedRequest.creditPool === 'WALLET' ? null : updatedWallet.subscriptionExpiresAt,
      transactionId: transaction._id.toString(),
      invoiceId: invoice?._id?.toString() || null,
      invoiceNumber: invoice?.invoiceNumber || null,
    });
  } catch (err) {
    console.error('[SUB_APPROVE_ERROR] Full error:', err);
    console.error('[SUB_APPROVE_ERROR] Message:', err.message);
    console.error('[SUB_APPROVE_ERROR] Stack:', err.stack);
    return res.status(500).json({ error: 'Failed to approve subscription request', details: err.message });
  }
});

// POST /admin/subscription-requests/:id/reject - Reject subscription request
router.post('/subscription-requests/:id/reject', async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body || {};
    const adminId = req.user.id;
    
    // ROLE CHECK: Only main admin can reject subscription requests
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    if (!isMainAdmin) {
      return res.status(403).json({ error: 'Access denied: Only main admin can reject subscription requests' });
    }
    
    console.log('=== SUBSCRIPTION REJECT START ===');

    const request = await SubscriptionRequest.findById(id).exec();
    if (!request) {
      return res.status(404).json({ error: 'Subscription request not found' });
    }
    if (request.status !== SUBSCRIPTION_REQUEST_STATUS.PENDING) {
      return res.status(400).json({ error: 'Only PENDING requests can be rejected' });
    }

    const updatedRequest = await SubscriptionRequest.findByIdAndUpdate(
      id,
      { status: SUBSCRIPTION_REQUEST_STATUS.REJECTED, reviewedBy: adminId, reviewedAt: new Date(), rejectionReason: reason || null },
      { new: true }
    );

    console.log('=== SUBSCRIPTION REJECT COMPLETE ===');

    // Notify client
    try {
      await createNotification({
        recipientId: request.clientId,
        type: 'SUBSCRIPTION_REQUEST_REJECTED',
        title: 'Subscription Rejected',
        message: `Your subscription request for ${request.planName} has been rejected.${reason ? ` Reason: ${reason}` : ''}`,
        relatedEntity: { entityType: 'SUBSCRIPTION_REQUEST', entityId: request._id },
        notifyByEmail: true,
        notifyByPush: true,
        pushUrl: '/wallet?scrollToSubscription=true',
      });
    } catch (notifErr) {
      console.error('[SUB_REQ] Notification error:', notifErr.message);
    }

    return res.status(200).json({
      id: updatedRequest._id.toString(),
      clientId: updatedRequest.clientId.toString(),
      planName: updatedRequest.planName,
      status: updatedRequest.status,
      rejectionReason: updatedRequest.rejectionReason,
    });
  } catch (err) {
    console.error('[SUB_REQ] Reject error:', err.message);
    return res.status(500).json({ error: 'Failed to reject subscription request' });
  }
});

// DELETE /admin/subscription-requests/:id - Delete pending subscription request (no financial side effects)
router.delete('/subscription-requests/:id', async (req, res) => {
  try {
    const { id } = req.params;

    // ROLE CHECK: Only main admin can delete subscription requests
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;

    if (!isMainAdmin) {
      return res.status(403).json({ error: 'Access denied: Only main admin can delete subscription requests' });
    }

    const request = await SubscriptionRequest.findById(id).exec();
    if (!request) {
      return res.status(404).json({ error: 'Subscription request not found' });
    }
    if (request.status !== SUBSCRIPTION_REQUEST_STATUS.PENDING) {
      return res.status(400).json({ error: 'Only PENDING requests can be deleted' });
    }

    const removed = await SubscriptionRequest.findOneAndDelete({ _id: id, status: SUBSCRIPTION_REQUEST_STATUS.PENDING }).exec();
    if (!removed) return res.status(409).json({ error: 'Request changed; approved history is protected' });

    return res.status(200).json({ message: 'Request deleted', id });
  } catch (err) {
    console.error('[SUB_REQ] Delete error:', err.message);
    return res.status(500).json({ error: 'Failed to delete subscription request' });
  }
});

// ================== RESET TEST CLIENT DATA ==================
// POST /admin/clients/:clientId/reset-data - Permanently delete all business data for a test client
router.post('/clients/:clientId/reset-data', require('../middleware/financialRetention').protectFinancialHistory, async (req, res) => {
  try {
    const { clientId } = req.params;
    const { confirmPhrase } = req.body;

    // SAFETY 1: Only main admin
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    if (!isMainAdmin) {
      return res.status(403).json({ error: 'Access denied: Only main admin can reset client data' });
    }

    // SAFETY 2: Target must exist and be a CLIENT
    const targetUser = await User.findById(clientId).exec();
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (targetUser.role !== 'CLIENT') {
      return res.status(403).json({ error: 'Only CLIENT accounts can be reset' });
    }

    // SAFETY 3: Cannot reset own account
    if (req.user.id === clientId) {
      return res.status(403).json({ error: 'Cannot reset your own account' });
    }

    // SAFETY 4: Confirmation phrase must match exactly
    const expectedPhrase = `RESET ${targetUser.identifier}`;
    if (confirmPhrase !== expectedPhrase) {
      return res.status(400).json({ error: `Confirmation phrase must be exactly: ${expectedPhrase}` });
    }

    // Start MongoDB session for atomic operations
    const session = await mongoose.startSession();
    const summary = {};

    try {
      await session.withTransaction(async () => {
        // 1. Find wallet and get ID for transaction lookup
        const wallet = await Wallet.findOne({ clientId }).session(session).exec();
        const walletId = wallet ? wallet._id : null;

        // 2. Get client task IDs (for commission cascade) BEFORE deleting
        const clientTasks = await Task.find(
          { clientId, isListedInPlans: { $ne: true } },
          '_id'
        ).session(session).lean().exec();
        const taskIds = clientTasks.map(t => t._id);

        // 3. Get UserSubscription IDs (for reminder cascade)
        const userSubs = await UserSubscription.find(
          { userId: clientId },
          '_id'
        ).session(session).lean().exec();
        const subIds = userSubs.map(s => s._id);

        // 4. Delete WalletTransactions via native driver (bypass immutability hooks)
        if (walletId) {
          const txResult = await mongoose.connection.db
            .collection('wallettransactions')
            .deleteMany({ walletId }, { session });
          summary.transactionsDeleted = txResult.deletedCount || 0;
        }

        // 5. Delete Wallet
        const walletResult = await Wallet.deleteMany({ clientId }).session(session).exec();
        summary.walletsDeleted = walletResult.deletedCount || 0;

        // 6. Delete CommissionLogs tied to client's tasks
        if (taskIds.length > 0) {
          const commResult = await CommissionLog.deleteMany(
            { taskId: { $in: taskIds } }
          ).session(session).exec();
          summary.commissionLogsDeleted = commResult.deletedCount || 0;
        }

        // 7. Delete EarningsLedger entries tied to client's tasks
        if (taskIds.length > 0) {
          const ledgerResult = await EarningsLedger.deleteMany(
            { sourceTaskId: { $in: taskIds } }
          ).session(session).exec();
          summary.ledgerEntriesDeleted = ledgerResult.deletedCount || 0;
        }

        // 8. Delete Tasks (client-specific only, not plans)
        const taskResult = await Task.deleteMany(
          { clientId, isListedInPlans: { $ne: true } }
        ).session(session).exec();
        summary.tasksDeleted = taskResult.deletedCount || 0;

        // 9. Delete Orders
        const orderResult = await Order.deleteMany({ clientId }).session(session).exec();
        summary.ordersDeleted = orderResult.deletedCount || 0;

        // 10. Delete Invoices
        const invoiceResult = await Invoice.deleteMany({ clientId }).session(session).exec();
        summary.invoicesDeleted = invoiceResult.deletedCount || 0;

        // 11. Delete Receipts
        const receiptResult = await Receipt.deleteMany({ clientId }).session(session).exec();
        summary.receiptsDeleted = receiptResult.deletedCount || 0;

        // 12. Delete RechargeRequests
        const rechargeResult = await RechargeRequest.deleteMany({ clientId }).session(session).exec();
        summary.rechargeRequestsDeleted = rechargeResult.deletedCount || 0;

        // 13. Delete SubscriptionRequests
        const subReqResult = await SubscriptionRequest.deleteMany({ clientId }).session(session).exec();
        summary.subscriptionRequestsDeleted = subReqResult.deletedCount || 0;

        // 14. Delete Tickets
        const Ticket = mongoose.model('Ticket');
        const ticketResult = await Ticket.deleteMany({ clientId }).session(session).exec();
        summary.ticketsDeleted = ticketResult.deletedCount || 0;

        await require('../services/reminderDeliveryService').cancelClientDeliveries([clientId], session);

        // 15. Delete ReminderLogs (cascade from UserSubscriptions)
        if (subIds.length > 0) {
          const reminderResult = await ReminderLog.deleteMany(
            { subscriptionId: { $in: subIds } }
          ).session(session).exec();
          summary.reminderLogsDeleted = reminderResult.deletedCount || 0;
        }

        // 16. Delete UserSubscriptions
        const userSubResult = await UserSubscription.deleteMany({ userId: clientId }).session(session).exec();
        summary.userSubscriptionsDeleted = userSubResult.deletedCount || 0;

        // 17. Delete EarningsRedeemRequests
        const redeemResult = await EarningsRedeemRequest.deleteMany({ userId: clientId }).session(session).exec();
        summary.redeemRequestsDeleted = redeemResult.deletedCount || 0;

        // 18. Delete ClientEmployeeAssignments
        const assignResult = await ClientEmployeeAssignment.deleteMany({ clientId }).session(session).exec();
        summary.assignmentsDeleted = assignResult.deletedCount || 0;

        // 19. Delete Notifications
        const notifResult = await Notification.deleteMany({ recipientId: clientId }).session(session).exec();
        summary.notificationsDeleted = notifResult.deletedCount || 0;

        // 20. Delete DeviceTokens
        const deviceResult = await DeviceToken.deleteMany({ userId: clientId }).session(session).exec();
        summary.deviceTokensDeleted = deviceResult.deletedCount || 0;

        // 21. Pull client responses from Notices (embedded array)
        const noticeResult = await Notice.updateMany(
          { 'responses.clientId': clientId },
          { $pull: { responses: { clientId } } }
        ).session(session).exec();
        summary.noticeResponsesRemoved = noticeResult.modifiedCount || 0;

        // 22. Recreate empty wallet
        await Wallet.create([{
          clientId,
          walletCredits: 0,
          subscriptionCredits: 0,
          subscriptionExpiresAt: null,
          currentPlanId: null,
          currentPlanPrice: 0,
        }], { session });
        summary.walletRecreated = true;
      });

      return res.status(200).json({
        message: `Test client data reset successfully for ${targetUser.identifier}`,
        clientId,
        identifier: targetUser.identifier,
        summary,
      });
    } catch (txErr) {
      console.error('[RESET] Transaction error:', txErr.message);
      return res.status(500).json({ error: 'Reset failed - transaction rolled back. No data was lost.', details: txErr.message });
    } finally {
      await session.endSession();
    }
  } catch (err) {
    console.error('[RESET] Error:', err.message);
    return res.status(500).json({ error: 'Failed to reset client data' });
  }
});

router.get('/tasks', async (req, res) => {
  try {
    const { clientId, status, fromDate, toDate, deleted } = req.query;

    // HARD FILTER: Tasks ONLY - NEVER include Plans
    let filter = {
      isListedInPlans: { $ne: true }  // Exclude Plans from Task list
    };

    // TRASH SYSTEM: toggle between normal and trash view
    if (deleted === 'true') {
      filter.isDeleted = true;
    } else {
      filter.isDeleted = { $ne: true };
    }
    
    if (clientId) {
      filter.clientId = clientId;
    }
    
    if (status) {
      filter.status = status;
    }

    // Date range filter
    if (fromDate || toDate) {
      filter.createdAt = {};
      if (fromDate) filter.createdAt.$gte = new Date(fromDate);
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    // TASK VISIBILITY: sub-admins without canViewAllTasks only see tasks assigned TO them
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    const canViewAll = isMainAdmin || adminUser?.customRole?.permissions?.canViewAllTasks === true;
    if (!canViewAll) {
      // Manager → sees tasks assigned via assignedTo OR assignedUsers
      filter.$or = [
        { assignedTo: adminUser._id },
        { 'assignedUsers.userId': adminUser._id }
      ];
    }

    const tasks = await Task.find(filter)
      .populate('clientId', 'identifier profile.name')
      .populate('assignedBy', 'identifier')
      .populate('assignedTo', 'identifier')
      .sort({ createdAt: -1 })
      .exec();

    console.log('Tasks returned:', tasks.length);

    return res.status(200).json({
      tasks: tasks.map((t) => ({
        id: t._id.toString(),
        clientId: t.clientId ? t.clientId._id.toString() : null,
        clientIdentifier: t.clientId ? t.clientId.identifier : 'Marketplace/N/A',
        clientName: t.clientId?.profile?.name || null,
        title: t.title,
        description: t.description,
        creditCost: t.creditCost,
        creditsUsed: t.creditsUsed || 0,
        // Source snapshot + refund marker: the admin UI uses these to show a
        // truthful refund promise (and to explain a manual adjustment).
        subscriptionCreditsUsed: t.subscriptionCreditsUsed || 0,
        walletCreditsUsed: t.walletCreditsUsed || 0,
        // Whether BOTH source fields were stored with the record. A legacy task
        // reads 0/0 only because Mongoose applied the schema defaults, so the
        // defaults themselves are the truthful test. A partial record (only one
        // pool stored) leaves the other pool unproven and is treated as
        // unrecorded. Numeric values are not changed - only labelled.
        splitRecorded: typeof t.$isDefault === 'function'
          ? !t.$isDefault('subscriptionCreditsUsed') && !t.$isDefault('walletCreditsUsed')
          : (t.subscriptionCreditsUsed !== undefined && t.subscriptionCreditsUsed !== null
            && t.walletCreditsUsed !== undefined && t.walletCreditsUsed !== null),
        creditsRefunded: t.creditsRefunded || 0,
        creditsRefundedAt: t.creditsRefundedAt || null,
        priority: t.priority,
        startDate: t.startDate,
        endDate: t.endDate,
        publicNotes: t.publicNotes,
        internalNotes: t.internalNotes,
        progressMode: t.progressMode,
        progress: t.progress,
        status: t.status,
        deadline: t.deadline || t.endDate,
        assignedBy: t.assignedBy ? t.assignedBy._id.toString() : null,
        assignedByIdentifier: t.assignedBy ? t.assignedBy.identifier : null,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
        // PLAN SYSTEM EXTENSIONS
        icon: t.icon,
        planId: t.planId ? t.planId.toString() : null,
        quantity: t.quantity,
        showQuantityToClient: t.showQuantityToClient,
        showCreditsToClient: t.showCreditsToClient,
        isListedInPlans: t.isListedInPlans,
        // Persisted link to the order that created this task. The admin UI and
        // the task refund guards rely on it, so it must be in the list payload.
        orderId: t.orderId ? t.orderId.toString() : null,
        targetClients: t.targetClients,
        featureImage: t.featureImage,
        offerPrice: t.offerPrice,
        originalPrice: t.originalPrice,
        countdownEndDate: t.countdownEndDate,
        milestones: t.milestones,
        autoCompletionCap: t.autoCompletionCap,
        progressTarget: t.progressTarget,
        // TASK ASSIGNMENT SYSTEM
        assignedTo: t.assignedTo ? t.assignedTo._id.toString() : null,
        assignedToIdentifier: t.assignedTo ? t.assignedTo.identifier : null,
        commissionType: t.commissionType,
        commissionValue: t.commissionValue,
        commissionEarned: t.commissionEarned,
        // SUPPORT NAVIGATION: Include counts for filtering
        messagesCount: t.messages?.length || 0,
        approvalRequestsCount: t.approvalRequests?.length || 0,
        // Include last activity timestamps for sorting
        lastMessageAt: t.messages?.length > 0 ? t.messages[t.messages.length - 1].createdAt : null,
        lastApprovalAt: t.approvalRequests?.length > 0 ? t.approvalRequests[t.approvalRequests.length - 1].createdAt : null,
      })),
    });
  } catch (err) {
    console.error('[FORENSIC] Tasks Retrieve Error:', err);
    return res.status(500).json({ error: `LIST FETCH ERROR: ${err.message}` });
  }
});

// GET /admin/tasks/:taskId - Fetch single task detail
router.get('/tasks/:taskId', async (req, res) => {
  try {
    const { taskId } = req.params;
    const task = await Task.findById(taskId)
      .populate('clientId', 'identifier profile.name')
      .populate('assignedBy', 'identifier')
      .populate('assignedTo', 'identifier')
      .populate('assignedUsers.userId', 'profile.designation')
      .exec();

    if (!task) {
      return res.status(404).json({ error: 'TASK NOT FOUND: The requested ID does not exist in the database.' });
    }

    // ACCESS CONTROL: Non-main-admin can only view tasks they created or assigned to them
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    const canViewAll = isMainAdmin || adminUser?.customRole?.permissions?.canViewAllTasks === true;
    
    if (!canViewAll) {
      const isAssignedTo = task.assignedTo && task.assignedTo._id.toString() === adminUser._id.toString();
      const isInAssignedUsers = (task.assignedUsers || []).some(u => u.userId && u.userId.toString() === adminUser._id.toString());
      if (!isAssignedTo && !isInAssignedUsers) {
        return res.status(403).json({ error: 'Access denied: You can only view tasks assigned to you' });
      }
    }

    return res.status(200).json({
      task: {
        id: task._id.toString(),
        clientId: task.clientId ? task.clientId._id.toString() : null,
        clientIdentifier: task.clientId ? task.clientId.identifier : 'Marketplace',
        title: task.title,
        ...publicCommerce(task),
        description: task.description,
        creditCost: task.creditCost,
        creditsUsed: task.creditsUsed || 0,
        priority: task.priority,
        startDate: task.startDate,
        endDate: task.endDate,
        publicNotes: task.publicNotes,
        internalNotes: task.internalNotes,
        progressMode: task.progressMode,
        progress: task.progress,
        status: task.status,
        deadline: task.deadline || task.endDate,
        assignedBy: task.assignedBy ? task.assignedBy._id.toString() : null,
        assignedByIdentifier: task.assignedBy ? task.assignedBy.identifier : null,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        // PLAN SYSTEM EXTENSIONS
        icon: task.icon,
        categoryId: task.categoryId ? task.categoryId.toString() : '',
        milestones: task.milestones || [],
        autoCompletionCap: task.autoCompletionCap,
        quantity: task.quantity,
        showQuantityToClient: task.showQuantityToClient,
        showCreditsToClient: task.showCreditsToClient,
        isListedInPlans: task.isListedInPlans,
        isActivePlan: task.isActivePlan,
        targetClients: task.targetClients,
        featureImage: task.featureImage,
        planMedia: task.planMedia || [],
        offerPrice: task.offerPrice,
        originalPrice: task.originalPrice,
        countdownEndDate: task.countdownEndDate,
        progressTarget: task.progressTarget,
        progressAchieved: task.progressAchieved,
        isFeatured: task.isFeatured,
        isPopular: task.isPopular,
        isNew: task.isNew,
        visibility: task.visibility,
        allowedClients: task.allowedClients,
        // CLIENT CONTENT (Phase 2)
        clientContentText: task.clientContentText || '',
        clientContentLinks: task.clientContentLinks || [],
        clientDriveLink: task.clientDriveLink || '',
        clientContentSubmittedAt: task.clientContentSubmittedAt || null,
        clientContentSubmitted: task.clientContentSubmitted || false,
        // CLIENT UPLOAD FOLDER (Phase 4B)
        clientUploadFolderLink: task.clientUploadFolderLink || '',
        // FINAL DELIVERY (Phase 3)
        finalDeliveryLink: task.finalDeliveryLink || '',
        finalDeliveryText: task.finalDeliveryText || '',
        finalDeliveredAt: task.finalDeliveredAt || null,
        // TASK DISCUSSION (Phase 6) - Return only LATEST 30 messages for performance
        // Use GET /admin/tasks/:taskId/messages?page=X for older messages
        messages: (task.messages || []).slice(-30).map(m => {
          // Resolve sender identity label for admin panel
          // Task owner client: show the actual client display name (profile.name only — never email/identifier)
          let senderLabel = task.clientId?.profile?.name || 'Client';
          
          if (m.sender === 'ADMIN') {
            senderLabel = 'Admin';
          } else if (m.senderId) {
            // Check if sender is an assigned operational user
            const assignedUser = (task.assignedUsers || []).find(u => {
              if (!u.userId) return false;
              const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
              return userIdStr === m.senderId.toString();
            });
            if (assignedUser) {
              // This is an assigned operational user
              senderLabel = assignedUser.userId?.profile?.designation || 'Team';
            }
            // Otherwise it's the task owner client - keep 'Client'
          }
          
          return {
            _id: m._id.toString(), // REQUIRED by the media-delete flow (messageId)
            sender: m.sender,
            senderId: m.senderId?.toString(),
            senderLabel, // Include sender identity for admin panel
            text: m.text,
            attachments: m.attachments || [],
            createdAt: m.createdAt,
          };
        }),
        // Total count for pagination UI
        totalMessages: (task.messages || []).length,
        hasMoreMessages: (task.messages || []).length > 30,
        // APPROVAL REQUESTS (Phase 7)
        approvalRequests: (task.approvalRequests || []).map(a => {
          const hasHistory = (a.selectionsHistory || []).length > 0;
          // FIX 2: Computed lock state for display
          const isEffectivelyLocked = hasHistory && !a.allowChanges;
          return {
            id: a.id,
            title: a.title,
            type: a.type,
            options: a.options || [],
            selectionsHistory: (a.selectionsHistory || []).map(h => ({
              selectedOptions: h.selectedOptions || [],
              selectedBy: h.selectedBy,
              timestamp: h.timestamp,
            })),
            isVisibleToClient: a.isVisibleToClient !== false,
            showBelowChat: a.showBelowChat !== false,
            isLocked: isEffectivelyLocked,
            // Phase 2 fields
            allowChanges: a.allowChanges || false,
            showHistoryToClient: a.showHistoryToClient || false,
            createdAt: a.createdAt,
          };
        }),
        // PROGRESS ICON
        progressIcon: task.progressIcon || { type: 'default', value: '' },
        // TASK ASSIGNMENT SYSTEM
        assignedTo: task.assignedTo ? task.assignedTo._id.toString() : null,
        assignedToIdentifier: task.assignedTo ? task.assignedTo.identifier : null,
        commissionType: task.commissionType,
        commissionValue: task.commissionValue,
        commissionEarned: task.commissionEarned,
        // CLIENT INPUTS FROM ORDER
        orderId: task.orderId?.toString() || null,
        clientInputs: task.clientInputs || [],
        customInputLabel: task.customInputLabel || '',
        // PLAN CLIENT INPUT CONFIG
        requireLink: task.requireLink || false,
        requireCustomInput: task.requireCustomInput || false,
        customInputPlaceholder: task.customInputPlaceholder || '',
        // MULTI-ASSIGNMENT & COST BREAKDOWN (Phase 2)
        assignedUsers: task.assignedUsers || [],
        costBreakdown: task.costBreakdown || { expenses: 0, tax: 0, other: 0 },
        // PLAN DEFAULTS
        defaultAssignedUsers: task.defaultAssignedUsers || [],
        defaultCommissionRoles: task.defaultCommissionRoles || [],
        defaultCostBreakdown: task.defaultCostBreakdown || { expenses: 0, tax: 0, other: 0 },
        // ASSIGNED-USER MILESTONE CONTROL: per-task admin toggle + last change record
        allowAssignedMilestoneEdit: task.allowAssignedMilestoneEdit === true,
        lastMilestoneChange: task.lastMilestoneChange ? {
          by: task.lastMilestoneChange.by ? task.lastMilestoneChange.by.toString() : null,
          at: task.lastMilestoneChange.at || null,
          from: task.lastMilestoneChange.from || null,
          to: task.lastMilestoneChange.to || null,
        } : null,
        // WORKING-DAY DEADLINE SYSTEM: plan delivery duration (null for legacy plans)
        deliveryDuration: task.deliveryDuration ?? null,
        // PLAN CONTENT: admin-configured scope and revision commitment
        planIncluded: task.planIncluded || [],
        planExcluded: task.planExcluded || [],
        planRevisions: task.planRevisions ?? null,
      }
    });
  } catch (err) {
    return res.status(500).json({ error: `FETCH ERROR: ${err.message}` });
  }
});

// GET /admin/tasks/:taskId/messages - Paginated messages (for load more)
router.get('/tasks/:taskId/messages', async (req, res) => {
  try {
    const { taskId } = req.params;
    const page = parseInt(req.query.page) || 0; // 0 = latest, 1 = older, etc.
    const limit = parseInt(req.query.limit) || 30;
    
    const task = await Task.findById(taskId).select('messages clientId assignedTo assignedUsers').populate('assignedUsers.userId', 'profile.designation').populate('clientId', 'profile.name').exec();
    
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }
    
    const allMessages = task.messages || [];
    const totalMessages = allMessages.length;

    // Helper: map a raw message to response format
    const mapMessage = (m) => {
      // Task owner client: show the actual client display name (profile.name only — never email/identifier)
      let senderLabel = task.clientId?.profile?.name || 'Client';
      if (m.sender === 'ADMIN') {
        senderLabel = 'Admin';
      } else if (m.senderId) {
        const assignedUser = (task.assignedUsers || []).find(u => {
          if (!u.userId) return false;
          const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
          return userIdStr === m.senderId.toString();
        });
        if (assignedUser) {
          senderLabel = assignedUser.userId?.profile?.designation || 'Team';
        }
      }
      return {
        _id: m._id.toString(), // REQUIRED by the media-delete flow (messageId)
        sender: m.sender,
        senderId: m.senderId?.toString(),
        senderLabel,
        text: m.text,
        attachments: m.attachments || [],
        createdAt: m.createdAt,
      };
    };

    // Incremental fetch: if 'since' param provided, return only messages newer than that timestamp
    const since = req.query.since;
    if (since) {
      const sinceDate = new Date(since);
      if (!isNaN(sinceDate.getTime())) {
        const newMessages = allMessages
          .filter(m => new Date(m.createdAt) > sinceDate)
          .map(mapMessage);
        return res.status(200).json({
          messages: newMessages,
          totalMessages,
          hasMore: false,
          since: sinceDate.toISOString(),
        });
      }
    }

    // Full pagination (initial load / load older messages)
    // Calculate slice indices (messages are oldest first in DB, we want newest first for pagination)
    // Page 0: last 30 messages
    // Page 1: messages 30-60 from end
    // etc.
    const endIndex = totalMessages - (page * limit);
    const startIndex = Math.max(0, endIndex - limit);

    if (endIndex <= 0) {
      return res.status(200).json({
        messages: [],
        page,
        limit,
        totalMessages,
        hasMore: false
      });
    }

    const paginatedMessages = allMessages.slice(startIndex, endIndex).map(mapMessage);
    
    console.log(`[Chat Pagination] Task ${taskId}: page=${page}, returned ${paginatedMessages.length}/${totalMessages} messages`);
    
    return res.status(200).json({
      messages: paginatedMessages,
      page,
      limit,
      totalMessages,
      hasMore: startIndex > 0
    });
  } catch (err) {
    console.error('[Chat Pagination] Error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch messages' });
  }
});

// PATCH /admin/tasks/:taskId - Update general task fields
router.patch('/tasks/:taskId', async (req, res) => {
  try {
    const { taskId } = req.params;
    const updates = req.body || {};
    
    // Safety: Remove sensitive or immutable fields
    delete updates._id;
    delete updates.clientId; // Client is fixed once assigned
    delete updates.assignedBy;
    // INTERNAL: the commission source is fixed at creation (PLAN / PAYMENT /
    // CREDITS). A generic edit must never re-enable plan commission on a
    // credits-funded or already-commissioned purchase.
    delete updates.commissionSource;

    // FINANCIAL GUARD: the per-pool deduction snapshot and the refund marker
    // are written only by the purchase, assignment and refund flows. A generic
    // edit must never change them, otherwise a task could later be trashed or
    // rejected for credits that were never deducted. Reject the request instead
    // of silently dropping the fields so the attempt is visible. This runs on
    // the route itself, so it applies to every caller, including sub-admins.
    const financialFields = [
      'creditsUsed',
      'subscriptionCreditsUsed',
      'walletCreditsUsed',
      'creditsRefunded',
      'creditsRefundedAt',
    ];
    const attemptedFinancialFields = financialFields.filter(field => updates[field] !== undefined);
    if (attemptedFinancialFields.length > 0) {
      return res.status(400).json({
        error: `Cannot modify ${attemptedFinancialFields.join(', ')} through task editing. These fields are written only by the purchase and refund flows.`,
      });
    }
    
    const task = await Task.findById(taskId).exec();
    
    if (!task) {
      return res.status(404).json({ error: 'TASK NOT FOUND: Cannot update a non-existent task.' });
    }

    // MARKETPLACE GATE: Hide/Publish now writes the live flag immediately, so
    // activating a Plan must still pass the same service-completeness rules the
    // publication step enforces. Deactivating never needs the gate.
    if (updates.isActivePlan === true && task.isListedInPlans && !task.clientId && task.isActivePlan !== true) {
      try {
        validateContent('plan', { ...pickContent('plan', { ...task.toObject(), ...updates }), isActivePlan: true }, true);
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    }

    // Safety: block financial/assignment field edits on completed tasks
    if (task.status === 'COMPLETED') {
      const blockedFields = ['assignedUsers', 'assignedTo', 'commissionValue', 'commissionType', 'commissionBaseAmount', 'defaultCommissionRoles', 'costBreakdown'];
      const attempted = blockedFields.filter(f => updates[f] !== undefined);
      if (attempted.length > 0) {
        return res.status(400).json({ error: `Cannot modify ${attempted.join(', ')} on completed tasks.` });
      }
    }

    // Track old values for completion notification
    const oldProgress = task.progress || 0;
    const oldStatus = task.status;
    const oldDeliveryLink = task.finalDeliveryLink || '';

    // Phase 1: assignedUsers validation on PATCH
    if (updates.assignedUsers && Array.isArray(updates.assignedUsers) && updates.assignedUsers.length > 0) {
      const totalPct = updates.assignedUsers.reduce((sum, u) => sum + (Number(u.percentage) || 0), 0);
      if (totalPct > 100) return res.status(400).json({ error: 'VALIDATION FAILED: assignedUsers total percentage cannot exceed 100.' });
      for (const u of updates.assignedUsers) {
        if ((Number(u.percentage) || 0) < 0) return res.status(400).json({ error: 'VALIDATION FAILED: assignedUsers percentage cannot be negative.' });
      }
    }

    // Step 3: defaultAssignedUsers validation on PATCH (plan edit)
    if (updates.defaultAssignedUsers && Array.isArray(updates.defaultAssignedUsers) && updates.defaultAssignedUsers.length > 0) {
      const seenIds = new Set();
      const totalPct = updates.defaultAssignedUsers.reduce((sum, u) => sum + (Number(u.percentage) || 0), 0);
      if (totalPct > 100) return res.status(400).json({ error: 'VALIDATION FAILED: defaultAssignedUsers total percentage cannot exceed 100.' });
      for (const u of updates.defaultAssignedUsers) {
        if ((Number(u.percentage) || 0) < 0) return res.status(400).json({ error: 'VALIDATION FAILED: defaultAssignedUsers percentage cannot be negative.' });
        if (seenIds.has(u.userId)) return res.status(400).json({ error: 'VALIDATION FAILED: Duplicate userId in defaultAssignedUsers.' });
        if (u.userId) seenIds.add(u.userId);
      }
    }
    if (updates.defaultCostBreakdown) {
      const dcb = updates.defaultCostBreakdown;
      if ((Number(dcb.expenses) || 0) < 0 || (Number(dcb.tax) || 0) < 0 || (Number(dcb.other) || 0) < 0) {
        return res.status(400).json({ error: 'VALIDATION FAILED: defaultCostBreakdown values cannot be negative.' });
      }
    }

    // Step 3b: defaultCommissionRoles validation on PATCH (plan edit)
    if (updates.defaultCommissionRoles && Array.isArray(updates.defaultCommissionRoles) && updates.defaultCommissionRoles.length > 0) {
      const totalPct = updates.defaultCommissionRoles.reduce((sum, r) => sum + (Number(r.percentage) || 0), 0);
      if (totalPct > 100) return res.status(400).json({ error: 'VALIDATION FAILED: Commission roles total percentage cannot exceed 100.' });
      for (const r of updates.defaultCommissionRoles) {
        if (!r.role || !r.role.trim()) return res.status(400).json({ error: 'VALIDATION FAILED: Commission role name cannot be empty.' });
        if ((Number(r.percentage) || 0) < 0) return res.status(400).json({ error: 'VALIDATION FAILED: Commission role percentage cannot be negative.' });
      }
    }

    // WORKING-DAY DEADLINE SYSTEM: validate plan Delivery Time (positive whole
    // working days, or cleared). Normalized here so the generic field apply
    // below stores a clean value. Manual deadline edits pass through untouched.
    if (updates.deliveryDuration !== undefined) {
      if (updates.deliveryDuration === null || updates.deliveryDuration === '') {
        updates.deliveryDuration = null;
      } else {
        const dd = Number(updates.deliveryDuration);
        if (!Number.isInteger(dd) || dd < 1) {
          return res.status(400).json({ error: 'VALIDATION FAILED: Delivery Time must be a positive whole number of working days.' });
        }
        updates.deliveryDuration = dd;
        updates.deliveryDurationUnit = 'WORKING_DAYS';
      }
    }

    // PLAN CONTENT: normalize the optional Included/Excluded lists and the
    // revision count. Clearing a field is always allowed (legacy-safe).
    if (updates.planIncluded !== undefined) {
      if (!Array.isArray(updates.planIncluded)) {
        return res.status(400).json({ error: 'VALIDATION FAILED: Included must be a list of items.' });
      }
      updates.planIncluded = updates.planIncluded.map(item => String(item || '').trim()).filter(Boolean).slice(0, 30);
    }
    if (updates.planExcluded !== undefined) {
      if (!Array.isArray(updates.planExcluded)) {
        return res.status(400).json({ error: 'VALIDATION FAILED: Excluded must be a list of items.' });
      }
      updates.planExcluded = updates.planExcluded.map(item => String(item || '').trim()).filter(Boolean).slice(0, 30);
    }
    if (updates.planRevisions !== undefined) {
      if (updates.planRevisions === null || updates.planRevisions === '') {
        updates.planRevisions = null;
      } else {
        const rev = Number(updates.planRevisions);
        if (!Number.isInteger(rev) || rev < 0) {
          return res.status(400).json({ error: 'VALIDATION FAILED: Revisions must be a whole number of zero or more.' });
        }
        updates.planRevisions = rev;
      }
    }

    // ASSIGNED-USER MILESTONE CONTROL: strict boolean toggle only. Gates the
    // client milestone endpoint (PATCH /client/tasks/:taskId/milestone);
    // changes no other task behavior. Buyers/task owners are excluded by the
    // client endpoint itself regardless of this flag.
    if (updates.allowAssignedMilestoneEdit !== undefined) {
      updates.allowAssignedMilestoneEdit = updates.allowAssignedMilestoneEdit === true;
    }

    // Track if progress-related fields are being updated
    const progressFieldsUpdated = (
      updates.progress !== undefined ||
      updates.progressAchieved !== undefined ||
      updates.progressTarget !== undefined ||
      updates.progressMode !== undefined ||
      updates.startDate !== undefined ||
      updates.endDate !== undefined
    );

    // Apply all updates
    Object.keys(updates).forEach(key => {
      task[key] = updates[key];
    });

    // FIX #3: If progress-related fields changed, evaluate milestones and auto-sync status
    if (progressFieldsUpdated) {
      const now = new Date();
      let currentProgress = task.progress;

      // Only recalculate progress for MANUAL mode when progressAchieved/progressTarget changed
      // NOT when admin directly sets progress field
      const shouldRecalculateProgress = (
        task.progressMode === 'MANUAL' && 
        task.progressTarget > 0 &&
        (updates.progressAchieved !== undefined || updates.progressTarget !== undefined) &&
        updates.progress === undefined  // Admin didn't directly set progress
      );

      if (shouldRecalculateProgress) {
        currentProgress = Math.round(((task.progressAchieved || 0) / task.progressTarget) * 1000) / 10;
        task.progress = currentProgress;
      }

      // Evaluate milestones
      if (task.milestones && task.milestones.length > 0) {
        task.milestones = task.milestones.map(m => {
          const shouldBeReached = currentProgress >= m.percentage;
          if (shouldBeReached && !m.reached) {
            return { ...m.toObject ? m.toObject() : m, reached: true, reachedAt: now };
          } else if (!shouldBeReached && m.reached) {
            return { ...m.toObject ? m.toObject() : m, reached: false, reachedAt: null };
          }
          return m.toObject ? m.toObject() : m;
        });
      }

      // Auto-sync status based on progress (don't override CANCELLED or PENDING_APPROVAL)
      if (task.status !== 'CANCELLED' && task.status !== 'PENDING_APPROVAL' && task.status !== 'LISTED') {
        if (currentProgress >= 100 && task.status !== 'COMPLETED') {
          task.status = 'COMPLETED';
          // COMMISSION CALCULATION: When auto-completed via progress.
          // Only PLAN-sourced tasks may settle plan commission: direct UPI plan
          // tasks were commissioned at the verified payment, and credits-funded
          // tasks were commissioned when the client recharged those credits.
          if (isPlanCommissionEligible(task) && (task.commissionEarned === null || task.commissionEarned === undefined)) {
            const validAssignedUsers = (task.assignedUsers || []).filter(u => u.userId && u.percentage > 0);

            if (validAssignedUsers.length > 0) {
              // CASE 1: Multi-assignment commission split
              // Use commissionBaseAmount (₹) if set, otherwise fall back to credit-based value
              let netValue;
              if (task.commissionBaseAmount && task.commissionBaseAmount > 0) {
                netValue = task.commissionBaseAmount;
              } else {
                const taskValue = task.creditsUsed || task.creditCost || 0;
                const costs = task.costBreakdown || { expenses: 0, tax: 0, other: 0 };
                const totalCosts = (Number(costs.expenses) || 0) + (Number(costs.tax) || 0) + (Number(costs.other) || 0);
                netValue = Math.max(0, taskValue - totalCosts);
              }
              let totalDistributed = 0;
            
              for (const member of validAssignedUsers) {
                const memberAmount = Math.round((member.percentage / 100) * netValue);
                totalDistributed += memberAmount;
                try {
                  await createCommissionWithLedger({
                    userId: member.userId,
                    taskId: task._id,
                    taskTitle: task.title,
                    amount: memberAmount,
                    commissionType: 'percentage',
                    commissionValue: member.percentage,
                  });
                  console.log(`[COMMISSION-SPLIT] Auto: User ${member.userId} earned ₹${memberAmount} (${member.percentage}%)`);
                } catch (logErr) {
                  console.error(`[COMMISSION-SPLIT] Failed to create log:`, logErr.message);
                }
              }
            
              task.commissionEarned = totalDistributed;
              task.companyEarning = Math.max(0, netValue - totalDistributed);
              console.log(`[COMMISSION-SPLIT] Auto: Company earning ₹${task.companyEarning}, Total distributed ₹${totalDistributed}`);
            
            } else if (task.commissionValue > 0 && task.assignedTo) {
              // CASE 2: Fallback — existing single-assign logic
              // Use commissionBaseAmount (₹) if set, otherwise fall back to credit-based value
              const taskValue = (task.commissionBaseAmount && task.commissionBaseAmount > 0) ? task.commissionBaseAmount : (task.creditsUsed || task.creditCost || 0);
              if (task.commissionType === 'percentage') {
                task.commissionEarned = Math.round((taskValue * task.commissionValue) / 100);
              } else {
                task.commissionEarned = task.commissionValue;
              }
              console.log(`[COMMISSION] Auto-completion earned: ₹${task.commissionEarned}`);
              try {
                await createCommissionWithLedger({
                  userId: task.assignedTo,
                  taskId: task._id,
                  taskTitle: task.title,
                  amount: task.commissionEarned,
                  commissionType: task.commissionType,
                  commissionValue: task.commissionValue,
                });
                console.log(`[COMMISSION] Log created for auto-completion`);
              } catch (logErr) {
                console.error(`[COMMISSION] Failed to create log:`, logErr.message);
              }
            }
          }
        } else if (currentProgress > 0 && task.status === 'PENDING') {
          task.status = 'ACTIVE';
        } else if (currentProgress < 100 && task.status === 'COMPLETED' && updates.status === undefined) {
          // DOWNWARD SYNC: resulting progress is below 100% — a COMPLETED
          // ("Delivered") task must not keep showing as delivered, even when
          // COMPLETED was selected manually. Skipped only when this request
          // explicitly sets a status (deliberate manual override).
          // Revert to the existing active/scheduled status (no new statuses).
          task.status = currentProgress > 0 ? 'ACTIVE' : 'PENDING';
        }
      }
    }

    await task.save();

    // --- Final Delivery Notification ---
    if (updates.finalDeliveryLink && task.clientId) {
      const newDeliveryLink = updates.finalDeliveryLink?.trim() || '';
      const wasEmpty = !oldDeliveryLink || oldDeliveryLink.trim() === '';
      const nowHasLink = newDeliveryLink !== '';
      
      if (wasEmpty && nowHasLink) {
        console.log(`[DELIVERY] Task ${taskId} delivery link added - notifying client`);
        try {
          const clientUrl = process.env.FRONTEND_URL || process.env.CLIENT_URL || 'https://goviralads.com';
          const taskUrl = `${clientUrl}/tasks/${task._id}?scrollToChat=true`;
          
          await createNotification({
            recipientId: task.clientId,
            type: NOTIFICATION_TYPES.FINAL_DELIVERY_READY,
            title: 'Delivery Ready!',
            message: `Your task "${task.title}" has a delivery ready for download.`,
            relatedEntity: {
              entityType: ENTITY_TYPES.TASK,
              entityId: task._id,
            },
            taskUrl: taskUrl,
            notifyByEmail: true,
            notifyByPush: true,
          });
        } catch (notifErr) {
          console.error('[DELIVERY] Failed to notify client:', notifErr.message);
        }
      }
    }

    // --- Task Completion Notification ---
    const newProgress = task.progress || 0;
    const newStatus = task.status;
    const crossedCompletion = (oldProgress < 100 && newProgress >= 100) || (oldStatus !== 'COMPLETED' && newStatus === 'COMPLETED');
    
    if (crossedCompletion && task.clientId) {
      console.log(`[TASK_COMPLETE] Task ${taskId} completed - notifying client and admin`);
      
      // Notify Client
      try {
        await createNotification({
          recipientId: task.clientId,
          type: NOTIFICATION_TYPES.TASK_STATUS_CHANGED,
          title: 'Task Completed',
          message: `Your task "${task.title}" has been completed!`,
          relatedEntity: {
            entityType: ENTITY_TYPES.TASK,
            entityId: task._id,
          },
          notifyByEmail: true,
          notifyByPush: true,
        });
      } catch (notifErr) {
        console.error('[TASK_COMPLETE] Failed to notify client:', notifErr.message);
      }
      
      // Notify Admin
      try {
        const { mainAdminIdentifier } = require('../config');
        const adminUser = await User.findOne({ identifier: mainAdminIdentifier }).exec();
        if (adminUser) {
          await createNotification({
            recipientId: adminUser._id,
            type: 'TASK_COMPLETED',
            title: 'Task Completed',
            message: `Task "${task.title}" has been completed.`,
            relatedEntity: {
              entityType: ENTITY_TYPES.TASK,
              entityId: task._id,
            },
          });
        }
      } catch (notifErr) {
        console.error('[TASK_COMPLETE] Failed to notify admin:', notifErr.message);
      }
    }

    // --- Milestone Reached Notification (Client only) ---
    if (task.clientId && task.milestones && task.milestones.length > 0) {
      const newProgress = task.progress || 0;
      for (const milestone of task.milestones) {
        const crossed = oldProgress < milestone.percentage && newProgress >= milestone.percentage;
        if (crossed && milestone.name) {
          console.log(`[MILESTONE] Task ${taskId} reached milestone "${milestone.name}" at ${milestone.percentage}%`);
          try {
            await createNotification({
              recipientId: task.clientId,
              type: 'MILESTONE_REACHED',
              title: 'Milestone Reached',
              message: `Your task "${task.title}" reached milestone: ${milestone.name} (${milestone.percentage}%)`,
              relatedEntity: {
                entityType: ENTITY_TYPES.TASK,
                entityId: task._id,
              },
              notifyByEmail: false,
              notifyByPush: true,
            });
          } catch (notifErr) {
            console.error('[MILESTONE] Failed to notify client:', notifErr.message);
          }
        }
      }
    }

    return res.status(200).json({ success: true, task });
  } catch (err) {
    return res.status(500).json({ error: `UPDATE ERROR: ${err.message}` });
  }
});

// ======================================================================
// TASK DISCUSSION SYSTEM (Phase 6)
// Admin can send messages within task context
// ======================================================================
router.post('/tasks/:taskId/message', async (req, res) => {
  try {
    const { taskId } = req.params;
    const adminId = req.user.id;
    const { text, attachments } = req.body || {};

    // Allow empty text if there are attachments
    if ((!text || !text.trim()) && (!attachments || attachments.length === 0)) {
      return res.status(400).json({ error: 'Message text or attachment is required' });
    }

    if (text && text.length > 2000) {
      return res.status(400).json({ error: 'Message too long (max 2000 characters)' });
    }

    // Validate attachments (max 5)
    // - legacy strings: image URLs — behavior unchanged
    // - objects: R2 chat media metadata — fully server-validated
    if (attachments && attachments.length > 0) {
      if (attachments.length > 5) {
        return res.status(400).json({ error: 'Maximum 5 attachments allowed' });
      }
      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i];
        if (typeof att === 'string') {
          if (!att.startsWith('http')) {
            return res.status(400).json({ error: 'Attachments must be valid URLs' });
          }
        } else if (att && typeof att === 'object' && !Array.isArray(att)) {
          // CHAT MEDIA (Phase 1): validate shape/kind/MIME/size/key format,
          // confirm the key belongs to this task, HEAD the R2 object and
          // verify ContentLength === declared size. Store ONLY the
          // server-built metadata — never the client object as-is.
          try {
            attachments[i] = await mediaStorage.validateStoredAttachment(taskId, att);
          } catch (mediaErr) {
            const status = mediaErr.status || 400;
            return res.status(status).json({ error: mediaErr.message || 'Invalid media attachment' });
          }
        } else {
          return res.status(400).json({ error: 'Attachments must be valid URLs' });
        }
      }
    }

    const task = await Task.findById(taskId).exec();

    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Add message
    const newMessage = {
      sender: 'ADMIN',
      senderId: adminId,
      text: (text || '').trim() || (attachments?.length ? '[Image]' : ''),
      attachments: attachments || [],
      createdAt: new Date(),
    };

    task.messages = task.messages || [];
    task.messages.push(newMessage);
    await task.save();
    console.log('[DISCUSSION] Message saved to task:', taskId);

    // AI Assistant foundation: mark any queued/review-ready drafts stale after
    // a manual Admin reply. Non-blocking and isolated from manual chat.
    try {
      const { onAdminReply } = require('../services/ai/aiDraftService');
      Promise.resolve(onAdminReply({
        channel: 'TASK_CHAT',
        taskId: task._id,
        adminId,
      })).catch(aiErr => console.error('[AI ASSISTANT] task stale hook error (non-blocking):', aiErr?.message || aiErr));
    } catch (aiErr) {
      console.error('[AI ASSISTANT] task stale hook error (non-blocking):', aiErr?.message || aiErr);
    }

    // Notify client with email
    if (task.clientId) {
      console.log('[DISCUSSION] Notifying client:', task.clientId);
      try {
        const clientUrl = process.env.FRONTEND_URL || process.env.CLIENT_URL || 'https://goviralads.com';
        const taskUrl = `${clientUrl}/tasks/${task._id}?scrollToChat=true`;
        
        // Get last 3 messages for email preview
        const recentMessages = (task.messages || []).slice(-3).map(m => ({
          sender: m.sender,
          text: m.text.substring(0, 100) + (m.text.length > 100 ? '...' : ''),
          createdAt: m.createdAt
        }));
        
        await createNotification({
          recipientId: task.clientId,
          type: NOTIFICATION_TYPES.TASK_MESSAGE,
          title: `New message on: ${task.title}`,
          message: (text || '').trim().substring(0, 200) + ((text || '').length > 200 ? '...' : ''),
          relatedEntity: { entityType: ENTITY_TYPES.TASK, entityId: task._id },
          taskUrl: taskUrl,
          recentMessages: recentMessages,
          notifyByEmail: true,
        });
        console.log('[DISCUSSION] Notification created + email triggered for client:', task.clientId);
        
        // Send push notification to client
        const adminUser = await User.findById(adminId).select('name email').exec();
        const senderName = adminUser?.name || adminUser?.email || 'Admin';
        const messagePreview = (text || '').trim() || '[Image attachment]';
        
        console.log('[PUSH] Admin → Client: Sending push notification');
        console.log('[PUSH] Target clientId:', task.clientId.toString());
        console.log('[PUSH] Sender:', senderName);
        
        pushNotificationService.sendMessageNotification(
          task.clientId.toString(),
          senderName,
          task.title,
          task._id.toString(),
          messagePreview
        ).then(result => {
          console.log('[PUSH] Admin → Client result:', result);
        }).catch(err => console.error('[PUSH] Client notification failed:', err.message));
      } catch (notifErr) {
        console.error('[DISCUSSION] Notification/email error:', notifErr.message);
      }
    } else {
      console.warn('[DISCUSSION] No clientId on task, skipping notification');
    }

    console.log(`[DISCUSSION] Admin ${adminId} sent message on task ${taskId}`);

    return res.status(200).json({
      success: true,
      message: newMessage,
    });
  } catch (err) {
    console.error('[DISCUSSION ERROR]', err);
    return res.status(500).json({ error: 'Failed to send message' });
  }
});

// =======================================================================
// CHAT MEDIA (Phase 1) — R2 direct-upload foundation (admin)
// Media bytes NEVER pass through this server: browsers PUT directly to
// R2 using the short-lived presigned URLs issued below.
// =======================================================================

// POST /admin/tasks/:taskId/media/upload-url — issue a presigned PUT URL
router.post('/tasks/:taskId/media/upload-url', async (req, res) => {
  try {
    if (!mediaStorage.isEnabled()) {
      return res.status(403).json({ error: 'Chat media is disabled' });
    }
    const { taskId } = req.params;
    const { kind, filename, size, mime } = req.body || {};

    const task = await Task.findById(taskId).select('_id').exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Admin authorization comes from router-level authenticateJWT + requireAdmin
    const result = await mediaStorage.issueUpload({ taskId, kind, filename, size, mime });
    return res.status(200).json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[CHAT MEDIA] upload-url error:', err.message);
    return res.status(500).json({ error: 'Failed to issue upload URL' });
  }
});

// GET /admin/tasks/:taskId/media-url?key=... — short-lived presigned GET.
// Only keys already stored in this task's message attachments are allowed.
router.get('/tasks/:taskId/media-url', async (req, res) => {
  try {
    if (!mediaStorage.isEnabled()) {
      return res.status(403).json({ error: 'Chat media is disabled' });
    }
    const { taskId } = req.params;
    const key = req.query.key;

    const task = await Task.findById(taskId).select('messages').exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Admin authorization comes from router-level authenticateJWT + requireAdmin
    const result = await mediaStorage.issueViewUrl(task, key);
    return res.status(200).json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[CHAT MEDIA] media-url error:', err.message);
    return res.status(500).json({ error: 'Failed to issue media URL' });
  }
});

// DELETE /admin/tasks/:taskId/media — delete ONE chat media attachment.
// Body: { messageId, key }. Server-side ownership: the key must exist in
// the given message of this task (the R2 service re-validates task<-key).
// The R2 object is deleted FIRST; the Mongo attachment is marked deleted
// ONLY after the storage deletion succeeds — a failed R2 delete never
// destroys the reference. Idempotent: already-deleted attachments return
// 200 without touching R2 again. Legacy string image attachments are
// never affected.
router.delete('/tasks/:taskId/media', async (req, res) => {
  try {
    if (!mediaStorage.isEnabled()) {
      return res.status(403).json({ error: 'Chat media is disabled' });
    }
    const { taskId } = req.params;
    const { messageId, key } = req.body || {};
    if (!messageId || typeof key !== 'string') {
      return res.status(400).json({ error: 'messageId and key are required' });
    }

    const task = await Task.findById(taskId).select('messages').exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Admin authorization comes from router-level authenticateJWT + requireAdmin
    const message = (task.messages || []).find(m => m._id && m._id.toString() === String(messageId));
    if (!message) {
      return res.status(404).json({ error: 'Message not found' });
    }
    const attIdx = (message.attachments || []).findIndex(
      att => att && typeof att === 'object' && att.kind && att.key === key
    );
    if (attIdx === -1) {
      return res.status(404).json({ error: 'Media not found in this message' });
    }
    if (message.attachments[attIdx].deleted) {
      return res.status(200).json({ ok: true, alreadyDeleted: true }); // idempotent
    }

    // R2 delete FIRST — if it fails, the Mongo reference stays intact.
    await mediaStorage.deleteMediaObject(task, key);

    const updateRes = await Task.updateOne(
      { _id: task._id, 'messages._id': message._id },
      { $set: { [`messages.$.attachments.${attIdx}.deleted`]: true } }
    );
    if (!updateRes || updateRes.modifiedCount === 0) {
      // R2 object is already gone; the Mongo reference survives so the
      // UI degrades to the expired/unavailable state instead of breaking.
      return res.status(409).json({ error: 'Media state changed — please refresh' });
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[CHAT MEDIA] media delete error:', err.message);
    return res.status(500).json({ error: 'Failed to delete media' });
  }
});

// =======================================================================
// APPROVAL REQUEST SYSTEM (Phase 7)
// Structured approval requests within task chat
// =======================================================================

// POST /admin/tasks/:taskId/approvals - Create new approval request
router.post('/tasks/:taskId/approvals', async (req, res) => {
  try {
    const { taskId } = req.params;
    const adminId = req.user.id;
    const { title, type, options, isVisibleToClient, showBelowChat } = req.body || {};

    // Validation
    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Title is required' });
    }
    if (!type || !['single', 'multi'].includes(type)) {
      return res.status(400).json({ error: 'Type must be "single" or "multi"' });
    }
    if (!options || !Array.isArray(options) || options.length < 2) {
      return res.status(400).json({ error: 'At least 2 options are required' });
    }

    const task = await Task.findById(taskId).exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Generate unique ID
    const approvalId = `apr_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;

    const newApproval = {
      id: approvalId,
      title: title.trim(),
      type,
      options: options.map(o => o.trim()).filter(o => o),
      selectionsHistory: [],
      isVisibleToClient: isVisibleToClient !== false,
      showBelowChat: showBelowChat !== false,
      isLocked: false,
      createdAt: new Date(),
    };

    task.approvalRequests = task.approvalRequests || [];
    task.approvalRequests.push(newApproval);
    await task.save();

    console.log(`[APPROVAL] Admin ${adminId} created approval ${approvalId} on task ${taskId}`);

    return res.status(201).json({
      success: true,
      approval: newApproval,
    });
  } catch (err) {
    console.error('[APPROVAL CREATE ERROR]', err);
    return res.status(500).json({ error: 'Failed to create approval request' });
  }
});

// PATCH /admin/tasks/:taskId/approvals/:approvalId - Update approval settings
router.patch('/tasks/:taskId/approvals/:approvalId', async (req, res) => {
  try {
    const { taskId, approvalId } = req.params;
    const adminId = req.user.id;
    const { isVisibleToClient, showBelowChat, isLocked, allowChanges, showHistoryToClient } = req.body || {};

    const task = await Task.findById(taskId).exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    const approval = task.approvalRequests?.find(a => a.id === approvalId);
    if (!approval) {
      return res.status(404).json({ error: 'Approval request not found' });
    }

    // Update fields if provided
    if (typeof isVisibleToClient === 'boolean') {
      approval.isVisibleToClient = isVisibleToClient;
    }
    if (typeof showBelowChat === 'boolean') {
      approval.showBelowChat = showBelowChat;
    }
    if (typeof isLocked === 'boolean') {
      approval.isLocked = isLocked;
    }
    // Phase 2: New control fields
    if (typeof allowChanges === 'boolean') {
      approval.allowChanges = allowChanges;
    }
    if (typeof showHistoryToClient === 'boolean') {
      approval.showHistoryToClient = showHistoryToClient;
    }

    await task.save();

    console.log(`[APPROVAL] Admin ${adminId} updated approval ${approvalId} on task ${taskId}`);

    return res.status(200).json({
      success: true,
      approval,
    });
  } catch (err) {
    console.error('[APPROVAL UPDATE ERROR]', err);
    return res.status(500).json({ error: 'Failed to update approval request' });
  }
});

// DELETE /admin/tasks/:taskId/approvals/:approvalId - Delete approval request
router.delete('/tasks/:taskId/approvals/:approvalId', async (req, res) => {
  try {
    const { taskId, approvalId } = req.params;
    const adminId = req.user.id;

    const task = await Task.findById(taskId).exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    const approvalIndex = task.approvalRequests?.findIndex(a => a.id === approvalId);
    if (approvalIndex === -1) {
      return res.status(404).json({ error: 'Approval request not found' });
    }

    task.approvalRequests.splice(approvalIndex, 1);
    await task.save();

    console.log(`[APPROVAL] Admin ${adminId} deleted approval ${approvalId} on task ${taskId}`);

    return res.status(200).json({
      success: true,
      message: 'Approval request deleted',
    });
  } catch (err) {
    console.error('[APPROVAL DELETE ERROR]', err);
    return res.status(500).json({ error: 'Failed to delete approval request' });
  }
});

// PATCH /admin/tasks/:taskId/status - Update task status explicitly
router.patch('/tasks/:taskId/status', async (req, res) => {
  try {
    const { taskId } = req.params;
    const { status, progress } = req.body || {};

    if (!status) {
      return res.status(400).json({ error: 'STATUS REQUIRED: A valid status string must be provided.' });
    }

    const task = await Task.findById(taskId).exec();
    if (!task) {
      return res.status(404).json({ error: 'TASK NOT FOUND' });
    }

    // Track old values for completion notification
    const oldProgress = task.progress || 0;
    const oldStatus = task.status;

    task.status = status;
    if (progress !== undefined) {
      task.progress = progress;
    }

    // FIX: Evaluate milestones when status/progress changes
    const currentProgress = task.progress;
    if (task.milestones && task.milestones.length > 0) {
      const now = new Date();
      task.milestones = task.milestones.map(m => {
        const shouldBeReached = currentProgress >= m.percentage;
        if (shouldBeReached && !m.reached) {
          return { ...m.toObject ? m.toObject() : m, reached: true, reachedAt: now };
        } else if (!shouldBeReached && m.reached) {
          return { ...m.toObject ? m.toObject() : m, reached: false, reachedAt: null };
        }
        return m.toObject ? m.toObject() : m;
      });
    }

    await task.save();

    // --- Task Completion Notification (Status Route) ---
    const newProgress = task.progress || 0;
    const newStatus = task.status;
    const crossedCompletion = (oldProgress < 100 && newProgress >= 100) || (oldStatus !== 'COMPLETED' && newStatus === 'COMPLETED');
    
    // COMMISSION CALCULATION: When task is completed, calculate commission.
    // Only PLAN-sourced tasks may settle plan commission: direct UPI plan tasks
    // were commissioned at the verified payment, and credits-funded tasks were
    // commissioned when the client recharged those credits.
    if (crossedCompletion && isPlanCommissionEligible(task) && (task.commissionEarned === null || task.commissionEarned === undefined)) {
      const validAssignedUsers = (task.assignedUsers || []).filter(u => u.userId && u.percentage > 0);

      if (validAssignedUsers.length > 0) {
        // CASE 1: Multi-assignment commission split
        console.log(`[COMMISSION-SPLIT] Calculating split for task ${taskId}`);
        // Use commissionBaseAmount (₹) if set, otherwise fall back to credit-based value
        let netValue;
        if (task.commissionBaseAmount && task.commissionBaseAmount > 0) {
          netValue = task.commissionBaseAmount;
        } else {
          const taskValue = task.creditsUsed || task.creditCost || 0;
          const costs = task.costBreakdown || { expenses: 0, tax: 0, other: 0 };
          const totalCosts = (Number(costs.expenses) || 0) + (Number(costs.tax) || 0) + (Number(costs.other) || 0);
          netValue = Math.max(0, taskValue - totalCosts);
        }
        let totalDistributed = 0;

        for (const member of validAssignedUsers) {
          const memberAmount = Math.round((member.percentage / 100) * netValue);
          totalDistributed += memberAmount;
          try {
            await createCommissionWithLedger({
              userId: member.userId,
              taskId: task._id,
              taskTitle: task.title,
              amount: memberAmount,
              commissionType: 'percentage',
              commissionValue: member.percentage,
            });
            console.log(`[COMMISSION-SPLIT] Status: User ${member.userId} earned \u20b9${memberAmount} (${member.percentage}%)`);
          } catch (logErr) {
            console.error(`[COMMISSION-SPLIT] Failed to create log:`, logErr.message);
          }
        }

        task.commissionEarned = totalDistributed;
        task.companyEarning = Math.max(0, netValue - totalDistributed);
        await task.save();
        console.log(`[COMMISSION-SPLIT] Status: Company earning \u20b9${task.companyEarning}, Total distributed \u20b9${totalDistributed}`);

      } else if (task.commissionValue > 0 && task.assignedTo) {
        // CASE 2: Fallback — existing single-assign logic
        console.log(`[COMMISSION] Calculating commission for task ${taskId}`);
        // Use commissionBaseAmount (₹) if set, otherwise fall back to credit-based value
        const taskValue = (task.commissionBaseAmount && task.commissionBaseAmount > 0) ? task.commissionBaseAmount : (task.creditsUsed || task.creditCost || 0);
        if (task.commissionType === 'percentage') {
          task.commissionEarned = Math.round((taskValue * task.commissionValue) / 100);
        } else {
          task.commissionEarned = task.commissionValue;
        }
        console.log(`[COMMISSION] Earned: \u20b9${task.commissionEarned} (${task.commissionType}: ${task.commissionValue})`);
        await task.save();
        try {
          await createCommissionWithLedger({
            userId: task.assignedTo,
            taskId: task._id,
            taskTitle: task.title,
            amount: task.commissionEarned,
            commissionType: task.commissionType,
            commissionValue: task.commissionValue,
          });
          console.log(`[COMMISSION] Log created for task completion`);
        } catch (logErr) {
          console.error(`[COMMISSION] Failed to create log:`, logErr.message);
        }
      }
    }
    
    if (crossedCompletion && task.clientId) {
      console.log(`[TASK_COMPLETE] Task ${taskId} completed via status change - notifying client and admin`);
      
      // Notify Client
      try {
        await createNotification({
          recipientId: task.clientId,
          type: NOTIFICATION_TYPES.TASK_STATUS_CHANGED,
          title: 'Task Completed',
          message: `Your task "${task.title}" has been completed!`,
          relatedEntity: {
            entityType: ENTITY_TYPES.TASK,
            entityId: task._id,
          },
          notifyByEmail: true,
          notifyByPush: true,
        });
      } catch (notifErr) {
        console.error('[TASK_COMPLETE] Failed to notify client:', notifErr.message);
      }
      
      // Notify Admin
      try {
        const { mainAdminIdentifier } = require('../config');
        const adminUser = await User.findOne({ identifier: mainAdminIdentifier }).exec();
        if (adminUser) {
          await createNotification({
            recipientId: adminUser._id,
            type: 'TASK_COMPLETED',
            title: 'Task Completed',
            message: `Task "${task.title}" has been completed.`,
            relatedEntity: {
              entityType: ENTITY_TYPES.TASK,
              entityId: task._id,
            },
          });
        }
      } catch (notifErr) {
        console.error('[TASK_COMPLETE] Failed to notify admin:', notifErr.message);
      }
    }

    // --- Milestone Reached Notification (Status Route - Client only) ---
    if (task.clientId && task.milestones && task.milestones.length > 0) {
      const newProgress = task.progress || 0;
      for (const milestone of task.milestones) {
        const crossed = oldProgress < milestone.percentage && newProgress >= milestone.percentage;
        if (crossed && milestone.name) {
          console.log(`[MILESTONE] Task ${taskId} reached milestone "${milestone.name}" at ${milestone.percentage}%`);
          try {
            await createNotification({
              recipientId: task.clientId,
              type: 'MILESTONE_REACHED',
              title: 'Milestone Reached',
              message: `Your task "${task.title}" reached milestone: ${milestone.name} (${milestone.percentage}%)`,
              relatedEntity: {
                entityType: ENTITY_TYPES.TASK,
                entityId: task._id,
              },
              notifyByEmail: false,
              notifyByPush: true,
            });
          } catch (notifErr) {
            console.error('[MILESTONE] Failed to notify client:', notifErr.message);
          }
        }
      }
    }

    return res.status(200).json({ success: true, status: task.status, progress: task.progress, milestones: task.milestones });
  } catch (err) {
    return res.status(500).json({ error: `STATUS UPDATE ERROR: ${err.message}` });
  }
});

router.post('/tasks/assign', async (req, res) => {
  try {
    const adminId = req.user.id;
    const payload = req.body || {};
    
    console.log('[FORENSIC] ========== TASK/PLAN CREATION START ==========');
    console.log('[FORENSIC] MODE:', payload.isListedInPlans ? 'PLAN' : 'TASK');
    console.log('[FORENSIC] PAYLOAD:', JSON.stringify(payload, null, 2));

    const { 
      clientId, 
      title, 
      description, 
      creditCost, 
      priority, 
      startDate, 
      endDate, 
      publicNotes, 
      internalNotes, 
      progressMode, 
      quantity, 
      showQuantityToClient, 
      showCreditsToClient, 
      isListedInPlans, 
      isActivePlan,
      targetClients, 
      featureImage, 
      offerPrice, 
      originalPrice, 
      upiPrice,
      countdownEndDate,
      planMedia,
      progressTarget,
      milestones,
      autoCompletionCap,
      categoryId,
      // TASK ASSIGNMENT SYSTEM
      assignedTo,
      commissionType,
      commissionValue,
      // PLAN CONFIG FEATURES
      visibility,
      allowedClients,
      requireLink,
      requireCustomInput,
      customInputLabel,
      customInputPlaceholder,
      // MULTI-ASSIGNMENT & COST BREAKDOWN (Phase 1)
      assignedUsers,
      costBreakdown,
      // PLAN DEFAULT COMMISSION & COST (Step 3)
      defaultAssignedUsers,
      defaultCostBreakdown,
      defaultCommissionRoles,
      // Plan default copied only to newly created task instances.
      allowAssignedMilestoneEdit,
      // WORKING-DAY DEADLINE SYSTEM: plan Delivery Time (working days)
      deliveryDuration,
      // PLAN CONTENT: client-facing scope and revision commitment
      planIncluded,
      planExcluded,
      planRevisions
    } = payload;

    // --- HARD BRANCH: PLAN (PRODUCT LISTING) ---
    if (isListedInPlans === true) {
      console.log('--- VALIDATING PLAN ---');
      
      // 1. Plan Required Fields
      if (!title || title.trim().length === 0) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Title is required for marketplace listings.' });
      // PRICING: two independent denominations.
      //   Base Price (INR)      -> upiPrice    (optional; no conversion)
      //   Offer Price (Credits) -> offerPrice  (also becomes creditCost on new plans)
      // Never derive one from the other.
      let planUpiPrice = null;
      if (upiPrice !== undefined && upiPrice !== null && upiPrice !== '') {
        const parsedUpiPrice = Number(upiPrice);
        if (!Number.isFinite(parsedUpiPrice) || parsedUpiPrice < 1
          || Math.abs(parsedUpiPrice * 100 - Math.round(parsedUpiPrice * 100)) > 0.000001) {
          return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Base Price must be at least ₹1 with no more than two decimal places.' });
        }
        planUpiPrice = parsedUpiPrice;
      }

      let planOfferPrice;
      if (offerPrice !== undefined && offerPrice !== null && offerPrice !== '') {
        const parsedOfferPrice = Number(offerPrice);
        if (!Number.isFinite(parsedOfferPrice) || parsedOfferPrice <= 0) {
          return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Offer Price must be a positive number of credits.' });
        }
        planOfferPrice = parsedOfferPrice;
      }

      // New plans take creditCost from the validated Offer Price. Existing plans
      // are untouched by this branch because it only runs on create.
      const planCreditCost = planOfferPrice !== undefined ? planOfferPrice : Number(creditCost);
      if (!Number.isFinite(planCreditCost) || planCreditCost < 0) {
        return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Offer Price (credits) is required for marketplace listings.' });
      }
      if (!progressTarget || progressTarget <= 0) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Progress Target Goal is required for marketplace listings.' });

      // 2. Plan Forbidden Fields
      if (clientId) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Product listings cannot have a clientId. Use TASK mode for client assignments.' });
      if (startDate) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Product listings cannot have a startDate. They are evergreen products.' });
      if (endDate) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Product listings cannot have an endDate. They are evergreen products.' });

      // 2b. Validate defaultAssignedUsers (Plan default commission)
      if (defaultAssignedUsers && Array.isArray(defaultAssignedUsers) && defaultAssignedUsers.length > 0) {
        const seenIds = new Set();
        const totalPct = defaultAssignedUsers.reduce((sum, u) => sum + (Number(u.percentage) || 0), 0);
        if (totalPct > 100) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: defaultAssignedUsers total percentage cannot exceed 100.' });
        for (const u of defaultAssignedUsers) {
          if ((Number(u.percentage) || 0) < 0) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: defaultAssignedUsers percentage cannot be negative.' });
          if (seenIds.has(u.userId)) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Duplicate userId in defaultAssignedUsers.' });
          if (u.userId) seenIds.add(u.userId);
        }
      }
      // 2c. Validate defaultCostBreakdown
      if (defaultCostBreakdown) {
        if ((Number(defaultCostBreakdown.expenses) || 0) < 0 || (Number(defaultCostBreakdown.tax) || 0) < 0 || (Number(defaultCostBreakdown.other) || 0) < 0) {
          return res.status(400).json({ error: 'PLAN VALIDATION FAILED: defaultCostBreakdown values cannot be negative.' });
        }
      }

      // 2d. Validate defaultCommissionRoles
      if (defaultCommissionRoles && Array.isArray(defaultCommissionRoles) && defaultCommissionRoles.length > 0) {
        const totalPct = defaultCommissionRoles.reduce((sum, r) => sum + (Number(r.percentage) || 0), 0);
        if (totalPct > 100) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Commission roles total percentage cannot exceed 100.' });
        for (const r of defaultCommissionRoles) {
          if (!r.role || !r.role.trim()) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Commission role name cannot be empty.' });
          if ((Number(r.percentage) || 0) < 0) return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Commission role percentage cannot be negative.' });
        }
      }

      // 2e. Validate deliveryDuration (working-day deadline system) — optional,
      // positive whole working days. Legacy plans may omit it entirely.
      let planDeliveryDuration = null;
      if (deliveryDuration !== undefined && deliveryDuration !== null && deliveryDuration !== '') {
        planDeliveryDuration = Number(deliveryDuration);
        if (!Number.isInteger(planDeliveryDuration) || planDeliveryDuration < 1) {
          return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Delivery Time must be a positive whole number of working days.' });
        }
      }

      // 2f. Validate the optional plan content lists and revision count. These
      // are informational only, never purchase commitments; empty stays empty
      // so existing plans keep working without invented values.
      const normalizePlanItems = (value) => (Array.isArray(value) ? value : [])
        .map(item => String(item || '').trim())
        .filter(Boolean)
        .slice(0, 30);
      const planIncludedItems = normalizePlanItems(planIncluded);
      const planExcludedItems = normalizePlanItems(planExcluded);
      let planRevisionCount = null;
      if (planRevisions !== undefined && planRevisions !== null && planRevisions !== '') {
        planRevisionCount = Number(planRevisions);
        if (!Number.isInteger(planRevisionCount) || planRevisionCount < 0) {
          return res.status(400).json({ error: 'PLAN VALIDATION FAILED: Revisions must be a whole number of zero or more.' });
        }
      }

      // 3. Create Plan
      const plan = await Task.create({
        clientId: null,
        title: title.trim(),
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
        assignedBy: adminId,
        quantity: quantity !== undefined ? Number(quantity) : undefined,
        showQuantityToClient: showQuantityToClient !== undefined ? showQuantityToClient : true,
        showCreditsToClient: showCreditsToClient !== undefined ? showCreditsToClient : true,
        isListedInPlans: true,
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
        // PLAN CONFIG FEATURES
        visibility: visibility || 'PUBLIC',
        allowedClients: visibility === 'SELECTED' ? (allowedClients || []) : [],
        requireLink: requireLink || false,
        requireCustomInput: requireCustomInput || false,
        customInputLabel: customInputLabel || '',
        customInputPlaceholder: customInputPlaceholder || '',
        // PLAN DEFAULT COMMISSION & COST (Step 3)
        ...(defaultAssignedUsers && Array.isArray(defaultAssignedUsers) && defaultAssignedUsers.length > 0 ? { defaultAssignedUsers: defaultAssignedUsers.filter(u => u.userId && u.percentage > 0) } : {}),
        // Default only for new tasks created from this Plan. Existing Tasks
        // retain their independent override value.
        allowAssignedMilestoneEdit: allowAssignedMilestoneEdit === true,
        ...(defaultCommissionRoles && Array.isArray(defaultCommissionRoles) && defaultCommissionRoles.length > 0 ? { defaultCommissionRoles: defaultCommissionRoles.filter(r => r.role && r.role.trim() && r.percentage > 0) } : {}),
        ...(defaultCostBreakdown ? { defaultCostBreakdown } : {}),
        // WORKING-DAY DEADLINE SYSTEM: plan delivery duration (null = legacy, no auto deadline)
        deliveryDuration: planDeliveryDuration,
        deliveryDurationUnit: 'WORKING_DAYS',
        // PLAN CONTENT: admin-entered scope and revision commitment (empty by default)
        planIncluded: planIncludedItems,
        planExcluded: planExcludedItems,
        planRevisions: planRevisionCount
      });

      console.log('[FORENSIC] ========== PLAN CREATED ==========');
      console.log('[FORENSIC] PLAN ID:', plan._id.toString());
      console.log('[FORENSIC] PLAN TITLE:', plan.title);
      return res.status(201).json({
        success: true,
        mode: "PLAN",
        plan: plan.toObject()
      });
    }

    // --- HARD BRANCH: TASK (EXECUTION INSTANCE) ---
    console.log('--- VALIDATING TASK ---');
    
    // 1. Task Required Fields
    if (!clientId) return res.status(400).json({ error: 'TASK VALIDATION FAILED: Client ID is required for execution instances.' });
    if (!title || title.trim().length === 0) return res.status(400).json({ error: 'TASK VALIDATION FAILED: Title is required.' });
    if (!startDate) return res.status(400).json({ error: 'TASK VALIDATION FAILED: Start Date is required for execution.' });
    if (creditCost === undefined || creditCost === null) return res.status(400).json({ error: 'TASK VALIDATION FAILED: Credit Cost is required.' });

    // 2. Task Forbidden Fields
    if (isActivePlan === true) return res.status(400).json({ error: 'TASK VALIDATION FAILED: Execution instances cannot be marked as Active Plans.' });
    // planMedia is allowed on tasks if cloned from a plan

    // 2b. assignedUsers validation (Phase 1 - light)
    if (assignedUsers && Array.isArray(assignedUsers) && assignedUsers.length > 0) {
      const totalPct = assignedUsers.reduce((sum, u) => sum + (Number(u.percentage) || 0), 0);
      if (totalPct > 100) return res.status(400).json({ error: 'VALIDATION FAILED: assignedUsers total percentage cannot exceed 100.' });
      for (const u of assignedUsers) {
        if ((Number(u.percentage) || 0) < 0) return res.status(400).json({ error: 'VALIDATION FAILED: assignedUsers percentage cannot be negative.' });
      }
    }

    // 2. Client & Wallet Validation
    const client = await User.findById(clientId).exec();
    if (!client || client.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'TASK VALIDATION FAILED: The specified Client does not exist or is not a Client user.' });
    }

    const taskDetails = {
      title: title.trim(),
      description: description || '',
      creditCost: Number(creditCost) || 0,
      priority: priority || 'Medium',
      startDate: new Date(startDate),
      endDate: endDate ? new Date(endDate) : null,
      publicNotes: publicNotes || '',
      internalNotes: internalNotes || '',
      progressMode: progressMode || 'AUTO',
      progressTarget: Number(progressTarget) || 100,
      milestones: milestones || [],
      autoCompletionCap: Number(autoCompletionCap) || 100,
      quantity: quantity !== undefined ? Number(quantity) : undefined,
      showQuantityToClient: showQuantityToClient !== undefined ? showQuantityToClient : true,
      showCreditsToClient: showCreditsToClient !== undefined ? showCreditsToClient : true,
      isListedInPlans: false,
      featureImage: featureImage || undefined,
      offerPrice: offerPrice !== undefined && offerPrice !== '' ? Number(offerPrice) : undefined,
      originalPrice: originalPrice !== undefined && originalPrice !== '' ? Number(originalPrice) : undefined,
      countdownEndDate: countdownEndDate ? new Date(countdownEndDate) : undefined,
      // TASK ASSIGNMENT SYSTEM
      assignedTo: assignedTo || null,
      commissionType: commissionType || 'percentage',
      commissionValue: Number(commissionValue) || 0,
      // MULTI-ASSIGNMENT & COST BREAKDOWN (Phase 1)
      ...(assignedUsers && Array.isArray(assignedUsers) && assignedUsers.length > 0 ? { assignedUsers } : {}),
      ...(costBreakdown ? { costBreakdown } : {}),
      // COMMISSION ROLE TEMPLATES (direct task creation)
      ...(defaultCommissionRoles && Array.isArray(defaultCommissionRoles) && defaultCommissionRoles.length > 0 ? { defaultCommissionRoles } : {}),
    };

    // 3. Deduct, assign and initialize progress in one service transaction.
    const result = await assignTaskToClient(adminId, clientId, taskDetails);

    // 4. Notification
    console.log('[NOTIFICATION DEBUG] Creating notification for clientId:', clientId);
    try {
      const notifResult = await createNotification({
        recipientId: clientId,
        type: NOTIFICATION_TYPES.TASK_STATUS_CHANGED,
        title: 'New Task Assigned',
        message: `A new task has been assigned to you: ${title}`,
        relatedEntity: {
          entityType: ENTITY_TYPES.TASK,
          entityId: result.task._id,
        },
        notifyByEmail: true, // Email trigger for important event
        notifyByPush: true,
      });
    } catch (err) {
      console.error('[FORENSIC] Notification Error (Non-Fatal):', err.message);
    }

    // 5. Email Notification (HIGH PRIORITY FIX)
    // Client email addresses are personal data: never write them to server logs.
    try {
      const clientUser = await User.findById(clientId).exec();
      const recipientEmail = clientUser?.identifier;
      
      if (!recipientEmail) {
        console.error('[EMAIL TRIGGER] Cannot send new task email: no identifier on client');
      } else if (!emailService.isValidEmail(recipientEmail)) {
        console.error('[EMAIL TRIGGER] Cannot send new task email: identifier is not a valid email');
      } else {
        const emailResult = await emailService.sendNewTask(recipientEmail, {
          taskTitle: title,
          description: description || '',
          status: 'Assigned',
          deadline: endDate ? new Date(endDate).toLocaleDateString() : null,
          taskUrl: `${process.env.FRONTEND_URL || process.env.CLIENT_URL || 'https://goviralads.com'}/tasks/${result.task._id}`
        });
        
        if (emailResult.success) {
          console.log('[EMAIL TRIGGER] New task email sent, message id:', emailResult.messageId);
        } else {
          console.error('[EMAIL TRIGGER] New task email failed:', emailResult.reason || emailResult.error);
        }
      }
    } catch (emailErr) {
      console.error('[EMAIL TRIGGER] Exception during new task email send:', emailErr.message);
    }

    console.log('[FORENSIC] ========== TASK CREATED ==========');
    console.log('[FORENSIC] TASK ID:', result.task._id.toString());
    console.log('[FORENSIC] TASK TITLE:', result.task.title);
    return res.status(201).json({
      success: true,
      mode: "TASK",
      task: {
        id: result.task._id.toString(),
        clientId: result.task.clientId.toString(),
        title: result.task.title,
        status: result.task.status
      },
      walletBalance: result.newBalance,
      transactionId: result.transaction?._id?.toString() || null,
    });

  } catch (err) {
    console.error('[FORENSIC] ========== CREATION FAILED ==========');
    console.error('[FORENSIC] ERROR MESSAGE:', err.message);
    console.error('[FORENSIC] ERROR STACK:', err.stack);
    return res.status(500).json({ 
      error: `SERVER CRASH: ${err.message}`,
      stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
    });
  }
});

// TRASH SYSTEM: Move task to trash (soft delete)
router.patch('/tasks/:taskId/trash', async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  let committed = false;
  try {
    const { taskId } = req.params;
    const task = await Task.findById(taskId).session(session);
    if (!task) {
      await session.abortTransaction();
      return res.status(404).json({ error: 'Task not found' });
    }

    // Safety: an order-linked task is refunded only by the order rejection
    // flow, which knows the exact source-wise amount deducted at checkout.
    // isPurchased is not a Task schema path, so it can never be the guard.
    if (task.orderId) {
      await session.abortTransaction();
      return res.status(400).json({ error: 'This task belongs to an order. Reject the order instead of trashing the task.' });
    }
    if (task.isListedInPlans === true) {
      await session.abortTransaction();
      return res.status(400).json({ error: 'Cannot trash plan templates. Use plan delete instead.' });
    }
    if (task.isDeleted === true) {
      await session.abortTransaction();
      return res.status(400).json({ error: 'This task is already in the trash.' });
    }

    // B5: Refund only what was actually charged. creditCost is a price label,
    // never a deduction, so it must not be used as a refund fallback.
    const refundAmount = Number(task.creditsUsed) || 0;
    const subscriptionRefund = Number(task.subscriptionCreditsUsed) || 0;
    const walletRefund = Number(task.walletCreditsUsed) || 0;
    // A usable split requires BOTH pools to be stored with the task. A partial
    // record leaves the other pool unproven, so it must never trigger an
    // automatic refund even when the stored value equals the charge.
    const splitRecorded = typeof task.$isDefault === 'function'
      ? !task.$isDefault('subscriptionCreditsUsed') && !task.$isDefault('walletCreditsUsed')
      : (task.subscriptionCreditsUsed !== undefined && task.subscriptionCreditsUsed !== null
        && task.walletCreditsUsed !== undefined && task.walletCreditsUsed !== null);
    const hasSourceSplit = splitRecorded && (subscriptionRefund + walletRefund) === refundAmount;
    // The refund marker survives restore, so a restored task can be trashed
    // again but never refunds the same deduction twice.
    const alreadyRefunded = Boolean(task.creditsRefundedAt) || (Number(task.creditsRefunded) || 0) > 0;
    // A legacy task has a positive charge but no recorded pool split. Never
    // guess a source: trash it and let an admin adjust the correct pool.
    const requiresManualAdjustment = refundAmount > 0 && !hasSourceSplit && !alreadyRefunded;
    let refundNow = refundAmount > 0 && hasSourceSplit && !alreadyRefunded;
    let refundProvenInLedger = false;
    let refundLedgerAmbiguous = false;

    if (refundNow) {
      const wallet = await Wallet.findOne({ clientId: task.clientId }).session(session);
      if (!wallet) {
        await session.abortTransaction();
        return res.status(404).json({ error: 'Client wallet not found' });
      }

      // DUPLICATE REFUND GUARD: the task marker above is authoritative, but an
      // older refund may exist without it. A REFUND row proves completion only
      // when it names this task and this wallet and records both the exact
      // amount and the exact credit restoration. Rows written before the
      // credits field existed are incomplete and are never treated as proof.
      const priorRefund = await WalletTransaction.findOne({
        type: TRANSACTION_TYPES.REFUND,
        referenceId: task._id,
      }).session(session);

      if (priorRefund) {
        const priorAmount = Number(priorRefund.amount);
        const priorCredits = Number(priorRefund.credits);
        const provesCompletedRefund = priorRefund.type === TRANSACTION_TYPES.REFUND
          && Boolean(priorRefund.referenceId) && String(priorRefund.referenceId) === String(task._id)
          && Boolean(priorRefund.walletId) && String(priorRefund.walletId) === String(wallet._id)
          && Number.isFinite(priorAmount) && priorAmount === refundAmount
          && Number.isFinite(priorCredits) && priorCredits === refundAmount;

        if (provesCompletedRefund) {
          refundNow = false;
          refundProvenInLedger = true;
        } else {
          // Completion cannot be proven either way. Never restore the credits
          // twice; leave the reconciliation to an explicit manual adjustment.
          refundNow = false;
          refundLedgerAmbiguous = true;
        }
      }

      if (refundNow) {
        // Restore each source exactly as it was deducted - never move one credit
        // type into another.
        await Wallet.findByIdAndUpdate(wallet._id, {
          $inc: { subscriptionCredits: subscriptionRefund, walletCredits: walletRefund },
        }, { session });

        await WalletTransaction.create([{
          walletId: wallet._id,
          type: TRANSACTION_TYPES.REFUND,
          amount: refundAmount,
          credits: refundAmount,
          description: `Refund for trashed task: ${task.title} (${subscriptionRefund} subscription + ${walletRefund} wallet)`,
          referenceId: task._id,
        }], { session });

        task.creditsRefunded = refundAmount;
        task.creditsRefundedAt = new Date();
      }
    }

    const manualAdjustmentRequired = requiresManualAdjustment || refundLedgerAmbiguous;

    task.isDeleted = true;
    task.deletedAt = new Date();
    await task.save({ session });
    await session.commitTransaction();
    committed = true;

    // Reverse commission if earned. This touches other collections and stays
    // outside the wallet commit, exactly as before.
    if (task.commissionEarned && task.commissionEarned > 0) {
      await reverseCommissionForTask(task._id, 'Task trashed');
    }

    const message = refundNow
      ? `Task moved to trash and ${refundAmount} credits refunded (${subscriptionRefund} subscription + ${walletRefund} wallet)`
      : refundProvenInLedger
        ? 'Task moved to trash. A completed refund for this task already exists in the wallet ledger, so no further refund was issued.'
        : refundLedgerAmbiguous
          ? 'Task moved to trash. A previous refund entry exists for this task but does not record enough detail to prove it completed. No automatic refund was issued; verify the wallet ledger and adjust the client wallet manually if needed.'
          : requiresManualAdjustment
            ? 'Task moved to trash. No automatic refund was issued because this task has no recorded credit-source split. Adjust the client wallet manually with the correct pool (Subscription or Wallet).'
            : alreadyRefunded
              ? 'Task moved to trash. Credits for this task were already refunded, so no further refund was issued.'
              : 'Task moved to trash';

    res.json({
      success: true,
      message,
      refundAmount: refundNow ? refundAmount : 0,
      subscriptionRefund: refundNow ? subscriptionRefund : 0,
      walletRefund: refundNow ? walletRefund : 0,
      requiresManualAdjustment: manualAdjustmentRequired,
    });
  } catch (err) {
    if (!committed) await session.abortTransaction();
    console.error('Trash task error:', err);
    res.status(500).json({ error: 'Failed to trash task' });
  } finally {
    session.endSession();
  }
});

// TRASH SYSTEM: Restore task from trash
router.patch('/tasks/:taskId/restore', async (req, res) => {
  try {
    const { taskId } = req.params;
    const task = await Task.findById(taskId).exec();
    if (!task) return res.status(404).json({ error: 'Task not found' });

    task.isDeleted = false;
    task.deletedAt = null;
    await task.save();

    res.json({ success: true, message: 'Task restored' });
  } catch (err) {
    console.error('Restore task error:', err);
    res.status(500).json({ error: 'Failed to restore task' });
  }
});

// Route to reopen a completed task
router.patch('/tasks/:taskId/reopen', async (req, res) => {
  try {
    const { taskId } = req.params;

    const task = await Task.findById(taskId).exec();

    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Only allow reopening if task is completed or cancelled
    if (task.status !== 'COMPLETED' && task.status !== 'CANCELLED') {
      return res.status(400).json({ error: 'Only completed or cancelled tasks can be reopened' });
    }

    // Reverse commission if it was earned
    if (task.commissionEarned && task.commissionEarned > 0) {
      await reverseCommissionForTask(task._id, 'Task reopened');
    }

    // Reopen the task by setting status back to IN_PROGRESS or PENDING
    task.status = 'IN_PROGRESS';
    
    // If progress was 100%, reset it to 99% to indicate it's not completed anymore
    if (task.progress >= 100) {
      task.progress = 99;
    }
    
    // If progress mode was manual, keep it manual, otherwise reset to auto
    if (task.progressMode === 'MANUAL') {
      // Keep manual mode but allow admin to change progress
    }
    
    await task.save();

    return res.status(200).json({
      id: task._id.toString(),
      clientId: task.clientId.toString(),
      title: task.title,
      status: task.status,
      progress: task.progress,
      progressMode: task.progressMode,
      updatedAt: task.updatedAt,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to reopen task' });
  }
});

// PATCH /admin/tasks/:taskId/progress - Update task progress (SMART PROGRESS SYSTEM)
router.patch('/tasks/:taskId/progress', async (req, res) => {
  try {
    const { taskId } = req.params;
    const { 
      progressMode, 
      progressTarget, 
      progressAchieved, 
      showProgressDetails, 
      milestones 
    } = req.body || {};

    const task = await Task.findById(taskId).exec();

    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Update progress mode
    if (progressMode && ['AUTO', 'MANUAL', 'SIMPLE'].includes(progressMode)) {
      task.progressMode = progressMode;
    }

    // Update manual progress values
    if (progressMode === 'MANUAL') {
      if (progressTarget !== undefined) {
        task.progressTarget = Math.max(0, progressTarget);
      }
      if (progressAchieved !== undefined) {
        task.progressAchieved = Math.max(0, progressAchieved);
      }
    }

    // Update visibility setting
    if (showProgressDetails !== undefined) {
      task.showProgressDetails = Boolean(showProgressDetails);
    }

    // Update custom milestones
    if (milestones && Array.isArray(milestones)) {
      task.milestones = milestones.map(m => ({
        name: m.name || 'Milestone',
        percentage: Math.max(0, m.percentage || 0),
        color: m.color || '#6366f1',
        reached: false,
        reachedAt: null,
      }));
    }

    // Recalculate progress and update milestones
    await progressService.updateTaskProgress(task);

    // Get formatted progress view
    const progressView = progressService.getClientProgressView(task);

    return res.status(200).json({
      id: task._id.toString(),
      clientId: task.clientId.toString(),
      title: task.title,
      progressMode: task.progressMode,
      progress: task.progress,
      progressTarget: task.progressTarget,
      progressAchieved: task.progressAchieved,
      showProgressDetails: task.showProgressDetails,
      milestones: task.milestones,
      progressView,
      updatedAt: task.updatedAt,
    });
  } catch (err) {
    console.error('Failed to update task progress:', err.message);
    return res.status(500).json({ error: 'Failed to update task progress' });
  }
});

// PATCH /admin/tasks/:taskId/approve - Approve and start a booked task
router.patch('/tasks/:taskId/approve', async (req, res) => {
  try {
    const { taskId } = req.params;
    const {
      title,
      description,
      startDate,
      endDate,
      priority,
      internalNotes,
      publicNotes,
      specialInstructions
    } = req.body || {};

    const task = await Task.findById(taskId).exec();

    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    if (task.status !== TASK_STATUS.PENDING_APPROVAL) {
      return res.status(400).json({ error: 'Only tasks pending approval can be approved' });
    }

    // Update with admin setup fields
    if (title) task.title = title.trim();
    if (description !== undefined) task.description = description.trim();
    if (startDate) task.startDate = new Date(startDate);
    if (endDate) task.endDate = new Date(endDate);
    if (priority) task.priority = priority;
    if (internalNotes !== undefined) task.internalNotes = internalNotes.trim();
    if (publicNotes !== undefined) task.publicNotes = publicNotes.trim();
    if (specialInstructions !== undefined) task.specialInstructions = specialInstructions.trim();

    // WORKING-DAY DEADLINE SYSTEM (auto, backend-authoritative): when the admin
    // approves without supplying an end date and the task carries a snapshotted
    // delivery duration, compute the deadline from startDate + working calendar
    // (configured working week + OfficeConfig holidays skipped, 18:00 IST,
    // Day-1 convention documented in utils/workingDays.js). Only task.deadline
    // is written — endDate is never touched here so AUTO progress behavior is
    // unchanged.
    // An admin-supplied endDate is a MANUAL override and is never recomputed.
    // Runs once at approval only — never recalculated afterwards.
    if (!endDate && task.deliveryDuration && task.startDate) {
      try {
        const { calcWorkingDayDeadline } = require('../utils/workingDays');
        const officeCfg = await OfficeConfig.getConfig();
        const computedDeadline = calcWorkingDayDeadline(task.startDate, task.deliveryDuration, officeCfg.holidays || [], officeCfg.workingWeek);
        if (computedDeadline) {
          task.deadline = computedDeadline;
          console.log(`[WORKING-DAY DEADLINE] Task ${task._id}: auto deadline ${computedDeadline.toISOString()} (${task.deliveryDuration} working days from ${task.startDate})`);
        }
      } catch (dlErr) {
        // Fail safe: approval must never fail because of deadline calc
        console.error('[WORKING-DAY DEADLINE] approve calc failed:', dlErr.message);
      }
    }

    // Transition to ACTIVE
    task.status = TASK_STATUS.ACTIVE;

    // Reset progress to start fresh based on NEW dates
    task.progress = 0;
    task.progressAchieved = 0;

    // Start progress if AUTO
    if (task.progressMode === 'AUTO') {
      // Immediate calculation based on new start date
      const progressService = require('../services/progressService');
      task.progress = progressService.calculateAutoProgress(task.startDate, task.endDate, task.autoCompletionCap);
    }

    await task.save();

    // Recalculate milestones after saving new status and dates
    const progressService = require('../services/progressService');
    await progressService.updateTaskProgress(task);

    // Notify Client
    try {
      await createNotification({
        recipientId: task.clientId,
        type: NOTIFICATION_TYPES.TASK_STATUS_CHANGED,
        title: 'Task Approved',
        message: 'Your task has been approved and is now active.',
        relatedEntity: {
          entityType: ENTITY_TYPES.TASK,
          entityId: task._id,
        },
        notifyByEmail: true, // Email trigger for important event
        notifyByPush: true,
      });
    } catch (err) {
      console.error('Failed to notify client of task approval:', err.message);
    }

    return res.status(200).json({
      success: true,
      message: 'Task approved and started successfully',
      task: {
        id: task._id.toString(),
        title: task.title,
        status: task.status,
        startDate: task.startDate,
        endDate: task.endDate,
      },
    });
  } catch (err) {
    console.error('Failed to approve task:', err.message);
    return res.status(500).json({ error: 'Failed to approve task' });
  }
});

// POST /admin/tasks/:taskId/reject - Reject a booked task and refund wallet
router.post('/tasks/:taskId/reject', async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  let committed = false;
  try {
    const { taskId } = req.params;
    const { reason } = req.body || {};

    const task = await Task.findById(taskId).session(session);

    if (!task) {
      await session.abortTransaction();
      return res.status(404).json({ error: 'Task not found' });
    }

    // An order-linked task is refunded only by the order rejection flow. Check
    // this before the status guard so the admin gets the actionable error.
    if (task.orderId) {
      await session.abortTransaction();
      return res.status(400).json({ error: 'This task belongs to an order. Reject the order instead of the task.' });
    }

    if (task.status !== TASK_STATUS.PENDING_APPROVAL) {
      await session.abortTransaction();
      return res.status(400).json({ error: 'Only tasks pending approval can be rejected' });
    }

    // Refund only what was actually charged. creditCost is a price label,
    // never a deduction, so it must not be used as a refund fallback.
    const refundAmount = Number(task.creditsUsed) || 0;
    const subscriptionRefund = Number(task.subscriptionCreditsUsed) || 0;
    const walletRefund = Number(task.walletCreditsUsed) || 0;
    // A usable split requires BOTH pools to be stored with the task. A partial
    // record leaves the other pool unproven, so it must never trigger an
    // automatic refund even when the stored value equals the charge.
    const splitRecorded = typeof task.$isDefault === 'function'
      ? !task.$isDefault('subscriptionCreditsUsed') && !task.$isDefault('walletCreditsUsed')
      : (task.subscriptionCreditsUsed !== undefined && task.subscriptionCreditsUsed !== null
        && task.walletCreditsUsed !== undefined && task.walletCreditsUsed !== null);
    const hasSourceSplit = splitRecorded && (subscriptionRefund + walletRefund) === refundAmount;
    const alreadyRefunded = Boolean(task.creditsRefundedAt) || (Number(task.creditsRefunded) || 0) > 0;
    // A legacy task has a positive charge but no recorded pool split. Never
    // guess a source: reject it and let an admin adjust the correct pool.
    const requiresManualAdjustment = refundAmount > 0 && !hasSourceSplit && !alreadyRefunded;
    let refundNow = refundAmount > 0 && hasSourceSplit && !alreadyRefunded;
    let refundLedgerAmbiguous = false;

    // Idempotency guard independent of the status guard: a task can never be
    // refunded a second time, even if its status is later reset.
    if (alreadyRefunded) {
      await session.abortTransaction();
      return res.status(400).json({ error: 'This task was already refunded and cannot be refunded again.' });
    }

    if (refundNow) {
      const wallet = await Wallet.findOne({ clientId: task.clientId }).session(session);
      if (!wallet) {
        await session.abortTransaction();
        return res.status(404).json({ error: 'Client wallet not found' });
      }

      // DUPLICATE REFUND GUARD: only a complete ledger row for this task and
      // this wallet proves the refund already happened. Rows written before
      // the credits field existed are incomplete and are never treated as
      // proof; they require a manual adjustment instead of a second refund.
      const priorRefund = await WalletTransaction.findOne({
        type: TRANSACTION_TYPES.REFUND,
        referenceId: task._id,
      }).session(session);

      if (priorRefund) {
        const priorAmount = Number(priorRefund.amount);
        const priorCredits = Number(priorRefund.credits);
        const provesCompletedRefund = priorRefund.type === TRANSACTION_TYPES.REFUND
          && Boolean(priorRefund.referenceId) && String(priorRefund.referenceId) === String(task._id)
          && Boolean(priorRefund.walletId) && String(priorRefund.walletId) === String(wallet._id)
          && Number.isFinite(priorAmount) && priorAmount === refundAmount
          && Number.isFinite(priorCredits) && priorCredits === refundAmount;

        if (provesCompletedRefund) {
          await session.abortTransaction();
          return res.status(400).json({ error: 'A completed refund for this task already exists in the wallet ledger, so it cannot be refunded again.' });
        }
        refundNow = false;
        refundLedgerAmbiguous = true;
      }

      if (refundNow) {
        // Restore each source exactly as it was deducted - never move one credit
        // type into another.
        await Wallet.findByIdAndUpdate(wallet._id, {
          $inc: { subscriptionCredits: subscriptionRefund, walletCredits: walletRefund },
        }, { session });

        await WalletTransaction.create([{
          walletId: wallet._id,
          type: TRANSACTION_TYPES.REFUND,
          amount: refundAmount,
          credits: refundAmount,
          description: `Refund for rejected task: ${task.title} (${subscriptionRefund} subscription + ${walletRefund} wallet)`,
          referenceId: task._id,
        }], { session });

        task.creditsRefunded = refundAmount;
        task.creditsRefundedAt = new Date();
      }
    }

    const manualAdjustmentRequired = requiresManualAdjustment || refundLedgerAmbiguous;

    // Update task status
    task.status = TASK_STATUS.CANCELLED;
    task.rejectionReason = reason || 'Task rejected by admin';
    await task.save({ session });
    await session.commitTransaction();
    committed = true;

    // Notify Client
    try {
      const refundSentence = subscriptionRefund > 0 && walletRefund > 0
        ? `${subscriptionRefund} subscription credits and ${walletRefund} wallet credits have been returned to their original sources.`
        : `${refundAmount} credits have been refunded${subscriptionRefund > 0 ? ' to your subscription credits' : ' to your wallet'}.`;
      const noRefundSentence = manualAdjustmentRequired
        ? 'No credits were automatically refunded for this task.'
        : 'No credits were charged for this task, so no refund was issued.';
      await createNotification({
        recipientId: task.clientId,
        type: NOTIFICATION_TYPES.TASK_STATUS_CHANGED,
        title: 'Task Rejected',
        message: `Your task "${task.title}" has been rejected. ${refundNow ? refundSentence : noRefundSentence}${reason ? ` Reason: ${reason}` : ''}`,
        relatedEntity: {
          entityType: ENTITY_TYPES.TASK,
          entityId: task._id,
        },
        notifyByEmail: true,
        notifyByPush: true,
      });
    } catch (err) {
      console.error('Failed to notify client of task rejection:', err.message);
    }

    return res.status(200).json({
      success: true,
      message: refundNow
        ? `Task rejected and ${refundAmount} credits refunded (${subscriptionRefund} subscription + ${walletRefund} wallet)`
        : refundLedgerAmbiguous
          ? 'Task rejected. A previous refund entry exists for this task but does not record enough detail to prove it completed. No automatic refund was issued; verify the wallet ledger and adjust the client wallet manually if needed.'
          : requiresManualAdjustment
            ? 'Task rejected. No automatic refund was issued because this task has no recorded credit-source split. Adjust the client wallet manually with the correct pool (Subscription or Wallet).'
            : 'Task rejected with no refund',
      refundAmount: refundNow ? refundAmount : 0,
      subscriptionRefund: refundNow ? subscriptionRefund : 0,
      walletRefund: refundNow ? walletRefund : 0,
      requiresManualAdjustment: manualAdjustmentRequired,
      task: {
        id: task._id.toString(),
        title: task.title,
        status: task.status,
      },
    });
  } catch (err) {
    if (!committed) await session.abortTransaction();
    console.error('Failed to reject task:', err.message);
    return res.status(500).json({ error: 'Failed to reject task' });
  } finally {
    session.endSession();
  }
});

// DELETE /admin/plans/:planId - Safe delete a plan
router.delete('/plans/:planId', async (req, res) => {
  try {
    const { planId } = req.params;

    const plan = await Task.findById(planId).exec();

    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    // Must be a Plan (isListedInPlans: true)
    if (!plan.isListedInPlans) {
      return res.status(400).json({ error: 'This is not a plan. Only plans can be deleted from here.' });
    }

    // Count tasks that reference this plan (purchased tasks)
    const referencingTasksCount = await Task.countDocuments({
      planId: planId,
      isListedInPlans: false
    }).exec();

    if (referencingTasksCount > 0) {
      // Soft delete: Archive the plan
      plan.visibility = 'HIDDEN';
      plan.isActivePlan = false;
      await plan.save();

      return res.status(200).json({
        success: true,
        action: 'archived',
        message: `Plan archived due to ${referencingTasksCount} existing task(s). Clients can no longer see or purchase this plan.`,
        plan: {
          id: plan._id.toString(),
          title: plan.title,
          visibility: plan.visibility,
          isActivePlan: plan.isActivePlan
        }
      });
    }

    // Hard delete: No tasks reference this plan
    await Task.findByIdAndDelete(planId).exec();

    return res.status(200).json({
      success: true,
      action: 'deleted',
      message: 'Plan permanently deleted.',
      plan: {
        id: planId,
        title: plan.title
      }
    });
  } catch (err) {
    console.error('Failed to delete plan:', err.message);
    return res.status(500).json({ error: 'Failed to delete plan' });
  }
});

// GET /admin/plans - Return all Product Listings (isListedInPlans: true)
router.get('/plans', async (req, res) => {
  console.log('[FORENSIC] ===== GET /admin/plans CALLED =====');
  try {
    const { categoryId } = req.query;
    
    let filter = { isListedInPlans: true };
    if (categoryId) {
      filter.categoryId = categoryId;
    }
    console.log('[FORENSIC] Filter:', JSON.stringify(filter));
    
    const plans = await Task.find(filter)
      .populate('assignedBy', 'identifier')
      .populate('categoryId', 'name icon color')
      .populate('allowedClients', 'identifier profile.name')
      .sort({ createdAt: -1 })
      .exec();

    console.log('[FORENSIC] Plans found:', plans.length);
    plans.forEach(p => console.log('[FORENSIC] - Plan:', p.title, '| Status:', p.status, '| Active:', p.isActivePlan));

    return res.status(200).json({
      plans: plans.map((p) => ({
        id: p._id.toString(),
        title: p.title,
        description: p.description,
        creditCost: p.creditCost,
        isActivePlan: p.isActivePlan,
        originalPrice: p.originalPrice,
        offerPrice: p.offerPrice,
        upiPrice: p.upiPrice,
        visibility: p.visibility || 'PUBLIC',
        allowedClients: (p.allowedClients || []).map(c => ({
          id: c._id.toString(),
          identifier: c.identifier,
          name: c.profile?.name || ''
        })),
        targetClients: p.targetClients,
        categoryId: p.categoryId ? p.categoryId._id.toString() : null,
        categoryName: p.categoryId ? p.categoryId.name : null,
        categoryIcon: p.categoryId ? p.categoryId.icon : null,
        categoryColor: p.categoryId ? p.categoryId.color : null,
        planMedia: p.planMedia,
        featureImage: p.featureImage,
        quantity: p.quantity,
        showQuantityToClient: p.showQuantityToClient,
        showCreditsToClient: p.showCreditsToClient,
        publicNotes: p.publicNotes,
        progressTarget: p.progressTarget,
        status: p.status,
        assignedBy: p.assignedBy ? p.assignedBy._id.toString() : null,
        assignedByIdentifier: p.assignedBy ? p.assignedBy.identifier : null,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      })),
    });
  } catch (err) {
    console.error('Failed to retrieve plans:', err);
    return res.status(500).json({ error: 'Failed to retrieve plans' });
  }
});

// GET /admin/plans/:planId/preview - Get plan preview (client view)
router.get('/plans/:planId/preview', async (req, res) => {
  try {
    const { planId } = req.params;
    
    const plan = await Task.findById(planId)
      .populate('categoryId', 'name icon color')
      .populate('allowedClients', 'identifier profile.name')
      .exec();

    if (!plan || !plan.isListedInPlans) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    return res.status(200).json({
      plan: {
        id: plan._id.toString(),
        title: plan.title,
        description: plan.description,
        creditCost: plan.creditCost,
        featureImage: plan.featureImage,
        offerPrice: plan.offerPrice,
        originalPrice: plan.originalPrice,
        countdownEndDate: plan.countdownEndDate,
        planMedia: plan.planMedia || [],
        quantity: plan.quantity,
        showQuantityToClient: plan.showQuantityToClient,
        showCreditsToClient: plan.showCreditsToClient,
        publicNotes: plan.publicNotes,
        isActivePlan: plan.isActivePlan,
        categoryName: plan.categoryId?.name || 'Uncategorized',
        categoryIcon: plan.categoryId?.icon || '',
        categoryColor: plan.categoryId?.color || '#6366f1',
        visibility: plan.visibility || 'PUBLIC',
        allowedClients: (plan.allowedClients || []).map(c => ({
          id: c._id.toString(),
          identifier: c.identifier,
          name: c.profile?.name || ''
        })),
        createdAt: plan.createdAt,
      },
    });
  } catch (err) {
    console.error('Failed to retrieve plan preview:', err);
    return res.status(500).json({ error: 'Failed to retrieve plan preview' });
  }
});

// =============================================
// CATEGORY ROUTES (Product Categories)
// =============================================

// GET /admin/categories - List all categories
router.get('/categories', async (req, res) => {
  try {
    console.log('[CATEGORY LIST] Fetching all categories for admin');
    const categories = await Category.find()
      .sort({ order: 1, name: 1 })
      .exec();
    
    console.log('[CATEGORY LIST] Found', categories.length, 'categories');

    return res.status(200).json({
      categories: categories.map(c => ({
        id: c._id.toString(),
        name: c.name,
        slug: c.slug,
        icon: c.icon,
        image: c.image,
        color: c.color,
        description: c.description,
        order: c.order,
        isActive: c.isActive,
        planCount: c.planCount,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      })),
    });
  } catch (err) {
    console.error('Failed to retrieve categories:', err);
    return res.status(500).json({ error: 'Failed to retrieve categories' });
  }
});

// POST /admin/categories - Create new category
router.post('/categories', async (req, res) => {
  try {
    console.log('[CATEGORY CREATE] Received request body:', req.body);
    const { name, icon, image, color, description, order, isActive } = req.body || {};

    if (!name || name.trim().length === 0) {
      console.log('[CATEGORY CREATE] Error: Name is required');
      return res.status(400).json({ error: 'Category name is required' });
    }

    // Generate slug from name
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    console.log('[CATEGORY CREATE] Generated slug:', slug);
    
    // Check for duplicate slug
    const existing = await Category.findOne({ slug }).exec();
    if (existing) {
      console.log('[CATEGORY CREATE] Error: Duplicate slug found');
      return res.status(400).json({ error: 'Category with this name already exists' });
    }

    const categoryData = {
      name: name.trim(),
      slug,
      icon: icon || '📦',
      image: image || null,
      color: color || '#6366f1',
      description: description?.trim() || '',
      order: order !== undefined ? Number(order) : 0,
      isActive: isActive !== false, // Default to true if not specified
    };
    console.log('[CATEGORY CREATE] Creating category with data:', categoryData);
    
    const category = await Category.create(categoryData);
    console.log('[CATEGORY CREATE] Success! Category created with ID:', category._id.toString());

    return res.status(201).json({
      success: true,
      category: {
        id: category._id.toString(),
        name: category.name,
        slug: category.slug,
        icon: category.icon,
        image: category.image,
        color: category.color,
        description: category.description,
        order: category.order,
        isActive: category.isActive,
        createdAt: category.createdAt,
      },
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ error: 'Category with this name already exists' });
    }
    console.error('Failed to create category:', err);
    return res.status(500).json({ error: 'Failed to create category' });
  }
});

// PATCH /admin/categories/:id - Update category
router.patch('/categories/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, icon, image, color, description, order, isActive } = req.body || {};

    const category = await Category.findById(id).exec();
    if (!category) {
      return res.status(404).json({ error: 'Category not found' });
    }

    if (name !== undefined) {
      if (name.trim().length === 0) {
        return res.status(400).json({ error: 'Category name cannot be empty' });
      }
      category.name = name.trim();
      category.slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    }
    if (icon !== undefined) category.icon = icon;
    if (image !== undefined) category.image = image;
    if (color !== undefined) category.color = color;
    if (description !== undefined) category.description = description.trim();
    if (order !== undefined) category.order = Number(order);
    if (isActive !== undefined) category.isActive = Boolean(isActive);

    await category.save();

    return res.status(200).json({
      success: true,
      category: {
        id: category._id.toString(),
        name: category.name,
        slug: category.slug,
        icon: category.icon,
        image: category.image,
        color: category.color,
        description: category.description,
        order: category.order,
        isActive: category.isActive,
        updatedAt: category.updatedAt,
      },
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ error: 'Category with this name already exists' });
    }
    console.error('Failed to update category:', err);
    return res.status(500).json({ error: 'Failed to update category' });
  }
});

// DELETE /admin/categories/:id - Soft delete category
router.delete('/categories/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const category = await Category.findById(id).exec();
    if (!category) {
      return res.status(404).json({ error: 'Category not found' });
    }

    // Soft delete - just disable
    category.isActive = false;
    await category.save();

    return res.status(200).json({
      success: true,
      message: 'Category disabled',
      id: category._id.toString(),
    });
  } catch (err) {
    console.error('Failed to delete category:', err);
    return res.status(500).json({ error: 'Failed to delete category' });
  }
});

// Legacy route for backward compatibility
router.get('/task-templates', async (req, res) => {
  try {
    const templates = await TaskTemplate.find()
      .populate('createdBy', 'identifier')
      .sort({ createdAt: -1 })
      .exec();

    return res.status(200).json({
      templates: templates.map((t) => ({
        id: t._id.toString(),
        name: t.name,
        description: t.description,
        creditCost: t.creditCost,
        isActive: t.isActive,
        createdBy: t.createdBy._id.toString(),
        createdByIdentifier: t.createdBy.identifier,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve task templates' });
  }
});

router.post('/task-templates', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { name, description, creditCost } = req.body || {};

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ error: 'Valid name is required' });
    }

    if (!description || typeof description !== 'string' || description.trim().length === 0) {
      return res.status(400).json({ error: 'Valid description is required' });
    }

    if (creditCost === undefined || creditCost === null) {
      return res.status(400).json({ error: 'creditCost is required' });
    }

    if (typeof creditCost !== 'number' || creditCost < 0) {
      return res.status(400).json({ error: 'creditCost must be a non-negative number' });
    }

    const existingTemplate = await TaskTemplate.findOne({ name: name.trim() }).exec();

    if (existingTemplate) {
      return res.status(400).json({ error: 'Template with this name already exists' });
    }

    const template = await TaskTemplate.create({
      name: name.trim(),
      description: description.trim(),
      creditCost,
      isActive: true,
      createdBy: adminId,
    });

    return res.status(201).json({
      id: template._id.toString(),
      name: template.name,
      description: template.description,
      creditCost: template.creditCost,
      isActive: template.isActive,
      createdBy: template.createdBy.toString(),
      createdAt: template.createdAt,
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ error: 'Template with this name already exists' });
    }
    return res.status(500).json({ error: 'Failed to create task template' });
  }
});

router.patch('/task-templates/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, description, creditCost, isActive } = req.body || {};

    const template = await TaskTemplate.findById(id).exec();

    if (!template) {
      return res.status(404).json({ error: 'Task template not found' });
    }

    if (name !== undefined) {
      if (typeof name !== 'string' || name.trim().length === 0) {
        return res.status(400).json({ error: 'Valid name is required' });
      }

      if (name.trim() !== template.name) {
        const existingTemplate = await TaskTemplate.findOne({ name: name.trim() }).exec();
        if (existingTemplate) {
          return res.status(400).json({ error: 'Template with this name already exists' });
        }
      }

      template.name = name.trim();
    }

    if (description !== undefined) {
      if (typeof description !== 'string' || description.trim().length === 0) {
        return res.status(400).json({ error: 'Valid description is required' });
      }
      template.description = description.trim();
    }

    if (creditCost !== undefined) {
      if (typeof creditCost !== 'number' || creditCost < 0) {
        return res.status(400).json({ error: 'creditCost must be a non-negative number' });
      }
      template.creditCost = creditCost;
    }

    if (isActive !== undefined) {
      if (typeof isActive !== 'boolean') {
        return res.status(400).json({ error: 'isActive must be a boolean' });
      }
      template.isActive = isActive;
    }

    await template.save();

    return res.status(200).json({
      id: template._id.toString(),
      name: template.name,
      description: template.description,
      creditCost: template.creditCost,
      isActive: template.isActive,
      updatedAt: template.updatedAt,
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(400).json({ error: 'Template with this name already exists' });
    }
    return res.status(500).json({ error: 'Failed to update task template' });
  }
});

router.delete('/task-templates/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const template = await TaskTemplate.findById(id).exec();

    if (!template) {
      return res.status(404).json({ error: 'Task template not found' });
    }

    template.isActive = false;
    await template.save();

    return res.status(200).json({
      id: template._id.toString(),
      name: template.name,
      isActive: template.isActive,
      message: 'Template disabled successfully',
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to disable task template' });
  }
});

router.get('/reports/overview', async (req, res) => {
  try {
    const nowForCredits = new Date();

    // Run all count queries + wallet aggregation in parallel
    const [
      totalClients, activeTasks, pendingRecharges,
      walletCreditsAgg,
      pendingApprovals, totalNotices, unreadResponses
    ] = await Promise.all([
      User.countDocuments({ role: ROLES.CLIENT, isDeleted: { $ne: true } }).exec(),
      Task.countDocuments({ status: { $in: ['ACTIVE', 'IN_PROGRESS'] }, isListedInPlans: { $ne: true } }).exec(),
      RechargeRequest.countDocuments({ status: 'PENDING' }).exec(),
      // Aggregation replaces Wallet.find({}) + JS reduce — no full collection transfer
      Wallet.aggregate([
        {
          $project: {
            walletCredits: { $ifNull: ['$walletCredits', 0] },
            subCredits: {
              $cond: [
                { $and: [
                  { $ne: ['$subscriptionExpiresAt', null] },
                  { $gt: ['$subscriptionExpiresAt', nowForCredits] }
                ]},
                { $ifNull: ['$subscriptionCredits', 0] },
                0
              ]
            }
          }
        },
        { $group: { _id: null, total: { $sum: { $add: ['$walletCredits', '$subCredits'] } } } }
      ]),
      Task.countDocuments({ status: 'PENDING_APPROVAL', isListedInPlans: { $ne: true } }).exec(),
      Notice.countDocuments({ isActive: true }).exec(),
      Notice.aggregate([
        { $match: { isActive: true, responseRequired: true } },
        { $project: { responsesCount: { $size: { $ifNull: ['$responses', []] } } } },
        { $group: { _id: null, total: { $sum: '$responsesCount' } } }
      ])
    ]);

    const totalCredits = walletCreditsAgg[0]?.total || 0;

    return res.status(200).json({
      totalClients,
      activeTasks,
      pendingRecharges,
      totalCredits,
      pendingApprovals,
      totalNotices,
      unreadResponses: unreadResponses[0]?.total || 0,
    });
  } catch (err) {
    console.error('Overview error:', err);
    return res.status(500).json({ error: 'Failed to retrieve system overview' });
  }
});

router.get('/reports/credit-flow', async (req, res) => {
  try {
    const { period, startDate, endDate } = req.query;

    const creditFlow = await getCreditFlowByPeriod(period || 'weekly', startDate, endDate);
    const topSpenders = await getTopSpenders(10);

    return res.status(200).json({
      period: creditFlow.period,
      creditsAdded: creditFlow.creditsAdded,
      creditsSpent: creditFlow.creditsSpent,
      netFlow: creditFlow.netFlow,
      topSpenders,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve credit flow' });
  }
});

router.get('/reports/tasks', async (req, res) => {
  try {
    const tasksByStatus = await getTaskAnalyticsByStatus();
    const tasksByTemplate = await getTaskAnalyticsByTemplate();

    return res.status(200).json({
      statusDistribution: tasksByStatus.statusDistribution,
      totalTasks: tasksByStatus.totalTasks,
      completionRate: tasksByStatus.completionRate,
      tasksByTemplate: tasksByTemplate.slice(0, 10),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve task reports' });
  }
});

router.get('/reports/clients', async (req, res) => {
  try {
    // Wallets and their ledger survive account deletion, so the client user may no
    // longer exist. Resolve identifiers separately instead of populating, which
    // would null the reference and break this report for every retained wallet.
    const wallets = await Wallet.find()
      .sort({ balance: -1 })
      .exec();
    const walletClientIds = wallets.map((wallet) => wallet.clientId).filter(Boolean);
    const clientUsers = walletClientIds.length
      ? await User.find({ _id: { $in: walletClientIds } }, 'identifier').lean().exec()
      : [];
    const identifierByClientId = new Map(clientUsers.map((user) => [String(user._id), user.identifier]));

    const clientSummaries = await Promise.all(
      wallets.map(async (wallet) => {
        const clientId = wallet.clientId;
        const taskCount = clientId ? await Task.countDocuments({ clientId }).exec() : 0;

        const recentTask = clientId
          ? await Task.findOne({ clientId }).sort({ createdAt: -1 }).exec()
          : null;

        return {
          clientId: clientId ? clientId.toString() : null,
          clientIdentifier: (clientId && identifierByClientId.get(String(clientId))) || 'Deleted or unavailable account',
          balance: (wallet.walletCredits || 0) + (wallet.subscriptionCredits || 0),
          taskCount,
          lastActivity: recentTask ? recentTask.createdAt : wallet.updatedAt,
        };
      })
    );

    return res.status(200).json({
      clients: clientSummaries,
      totalClients: clientSummaries.length,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve client overview' });
  }
});

router.get('/reports/clients/:clientId', async (req, res) => {
  try {
    const { clientId } = req.params;

    const client = await User.findById(clientId).exec();

    if (!client || client.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const walletSummary = await getClientWalletSummary(clientId);

    if (!walletSummary) {
      return res.status(404).json({ error: 'Wallet not found' });
    }

    const taskSummary = await getClientTaskSummary(clientId);
    const recentActivity = await getClientRecentActivity(clientId, 30);

    const wallet = await Wallet.findOne({ clientId }).exec();
    const transactions = await WalletTransaction.find({ walletId: wallet._id })
      .sort({ createdAt: -1 })
      .limit(10)
      .exec();

    const tasks = await Task.find({ clientId })
      .populate('templateId', 'name')
      .sort({ createdAt: -1 })
      .limit(10)
      .exec();

    return res.status(200).json({
      clientInfo: {
        clientId: client._id.toString(),
        identifier: client.identifier,
        role: client.role,
      },
      walletSummary: {
        currentBalance: walletSummary.currentBalance,
        lifetimeSpending: walletSummary.lifetimeSpending,
        lifetimeAdded: walletSummary.lifetimeAdded,
      },
      taskSummary: {
        totalTasks: taskSummary.totalTasks,
        tasksByStatus: taskSummary.tasksByStatus,
        completionRate: taskSummary.completionRate,
      },
      recentActivity: {
        last30Days: {
          spending: recentActivity.spending,
          tasksCreated: recentActivity.tasksCreated,
        },
      },
      recentTransactions: transactions.map((t) => ({
        id: t._id.toString(),
        type: t.type,
        amount: t.amount,
        description: t.description,
        createdAt: t.createdAt,
      })),
      recentTasks: tasks.map((t) => ({
        id: t._id.toString(),
        title: t.title,
        creditCost: t.creditCost,
        status: t.status,
        templateName: t.templateId ? t.templateId.name : 'Custom/Assigned',
        createdAt: t.createdAt,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve client details' });
  }
});

// --- Order Management Routes ---

// Metadata and signed URLs are loaded only from explicit content actions.
router.get('/orders/:orderId/content', async (req, res) => {
  try {
    const caller = await User.findById(req.user.id).populate('customRole');
    if (!caller || caller.customRole) return res.status(403).json({ error: 'Forbidden' });
    if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(400).json({ error: 'Invalid order id' });
    const order = await Order.findById(req.params.orderId)
      .select('clientId items.planTitle items.inputs.attachment').lean();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const files = orderContentFiles(order);
    res.set('Cache-Control', 'no-store');
    if (req.query.key !== undefined) {
      const attachment = files.find(file => file.key === req.query.key);
      if (!attachment) return res.status(404).json({ error: 'File not found in this order' });
      return res.json(await mediaStorage.issueOrderViewUrl(String(order.clientId), attachment, req.query.download === '1'));
    }
    return res.json({ files });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Unable to load order content' });
  }
});

// Uses the same router-level admin access as existing task chat media.
router.get('/tasks/:taskId/order-content', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.taskId)) return res.status(400).json({ error: 'Invalid task id' });
    const task = await Task.findById(req.params.taskId)
      .select('clientId orderId title clientInputs.attachment').lean();
    if (!task?.orderId) return res.status(404).json({ error: 'Order task not found' });
    const files = (task.clientInputs || []).flatMap((input, unitIndex) =>
      input.attachment ? [{ ...input.attachment, title: task.title, unitIndex }] : []);
    res.set('Cache-Control', 'no-store');
    if (req.query.key !== undefined) {
      const attachment = files.find(file => file.key === req.query.key);
      if (!attachment) return res.status(404).json({ error: 'File not found in this task' });
      return res.json(await mediaStorage.issueOrderViewUrl(String(task.clientId), attachment, req.query.download === '1'));
    }
    return res.json({ files });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Unable to load task content' });
  }
});

// GET /admin/orders - Fetch all orders with optional status filter
router.get('/orders', async (req, res) => {
  try {
    // SECURITY: Only main admin can view orders
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { status, fromDate, toDate, manualAdjustment } = req.query;
    const query = {};
    
    if (status && ORDER_STATUS[status]) {
      query.orderStatus = status;
    }

    // Manual-adjustment queue: rejected orders whose credit split could not be
    // refunded automatically and that an admin has not marked as resolved yet.
    // Read-only filtering - no order, payment or balance field is changed here.
    if (manualAdjustment === 'pending') {
      query.orderStatus = ORDER_STATUS.REJECTED;
      query.manualAdjustmentRequiredAt = { $ne: null };
      query.manualAdjustmentResolvedAt = null;
    }

    // Date range filter
    if (fromDate || toDate) {
      query.createdAt = {};
      if (fromDate) query.createdAt.$gte = new Date(fromDate);
      if (toDate) {
        const end = new Date(toDate);
        end.setHours(23, 59, 59, 999);
        query.createdAt.$lte = end;
      }
    }
    
    const orders = await Order.find(query)
      .select('-items.inputs.attachment')
      .populate('clientId', 'identifier email')
      .sort({ createdAt: -1 })
      .lean();
    
    console.log('[ADMIN/ORDERS] ORDER ITEMS DEBUG:', JSON.stringify(orders.map(o => ({ orderId: o.orderId, items: (o.items || []).map(i => ({ planTitle: i.planTitle, inputs: i.inputs })) })), null, 2));

    return res.status(200).json({
      orders: orders.map(order => ({
        id: order._id.toString(),
        orderId: order.orderId,
        clientId: order.clientId?._id?.toString(),
        clientEmail: order.clientId?.identifier || order.clientId?.email,
        items: (order.items || []).map(item => ({
          ...item,
          inputs: item.inputs || [],
        })),
        subtotal: order.subtotal,
        discount: order.discount,
        totalAmount: order.totalAmount,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        // UPI plan orders carry the server-issued reference the admin matches
        // against the actual bank receipt.
        paymentReference: order.paymentReference || null,
        orderStatus: order.orderStatus,
        adminNotes: order.adminNotes,
        rejectionReason: order.rejectionReason,
        taskIds: order.taskIds,
        createdAt: order.createdAt,
        approvedAt: order.approvedAt,
        rejectedAt: order.rejectedAt,
        completedAt: order.completedAt,
        // Split provenance and manual-adjustment tracking. Booleans are derived
        // from stored fields only; no financial value is recalculated here.
        subscriptionCreditsUsed: order.subscriptionCreditsUsed || 0,
        walletCreditsUsed: order.walletCreditsUsed || 0,
        splitRecorded: order.subscriptionCreditsUsed !== undefined && order.subscriptionCreditsUsed !== null
          && order.walletCreditsUsed !== undefined && order.walletCreditsUsed !== null,
        manualAdjustmentPending: Boolean(order.manualAdjustmentRequiredAt) && !order.manualAdjustmentResolvedAt,
        manualAdjustmentRequiredAt: order.manualAdjustmentRequiredAt || null,
        manualAdjustmentResolvedAt: order.manualAdjustmentResolvedAt || null,
        manualAdjustmentReason: order.manualAdjustmentReason || null,
      })),
    });
  } catch (err) {
    console.error('[ADMIN/ORDERS] Fetch error:', err);
    return res.status(500).json({ error: 'Failed to fetch orders' });
  }
});

// GET /admin/plan-orders - Plan purchase payment requests for Wallet Management.
// These are Order records (Wallet or UPI), kept separate from the credit-plan
// SubscriptionRequest records and from wallet RechargeRequests. Approving stays
// on the existing order endpoints, so the order workflow is not duplicated.
router.get('/plan-orders', async (req, res) => {
  try {
    // Archive/restore is available to every admin with wallet access; approving
    // and rejecting plan payments remain main-admin only. A custom role without
    // canViewWallet therefore cannot see the queue it would archive.
    const _caller = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = !!_caller && !_caller.customRole;
    const canArchiveOrders = isMainAdmin || (!!_caller && checkPermission(_caller, 'canViewWallet'));
    if (!canArchiveOrders) {
      return res.status(200).json({ orders: [], canReviewOrders: false, canArchiveOrders: false });
    }

    // Only the columns this list renders: snapshots, milestones and attachment
    // metadata never leave the database for a queue view. archivedAt is
    // returned rather than filtered so a notification deep link to an archived
    // order still resolves; the admin UI decides which queue to show.
    const orders = await Order.find({})
      .select('orderId clientId items.planTitle items.quantity totalAmount paymentMethod paymentStatus paymentReference orderStatus subscriptionCreditsUsed walletCreditsUsed taskIds createdAt approvedAt rejectedAt archivedAt archivedBy archiveReason')
      .populate('clientId', 'identifier profile.name')
      .populate('archivedBy', 'identifier profile.name')
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      canReviewOrders: isMainAdmin,
      canArchiveOrders,
      orders: orders.map(order => ({
        id: order._id.toString(),
        orderId: order.orderId,
        clientId: order.clientId?._id?.toString() || null,
        clientName: order.clientId?.profile?.name || order.clientId?.identifier || 'Client',
        clientIdentifier: order.clientId?.identifier || '',
        plans: (order.items || []).map(item => ({ title: item.planTitle, quantity: item.quantity })),
        unitCount: (order.items || []).reduce((sum, item) => sum + (Number(item.quantity) || 1), 0),
        totalAmount: order.totalAmount,
        // Wallet or UPI, plus the separate payment/order statuses.
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        paymentReference: order.paymentReference || null,
        orderStatus: order.orderStatus,
        subscriptionCreditsUsed: order.subscriptionCreditsUsed || 0,
        walletCreditsUsed: order.walletCreditsUsed || 0,
        // Lean reads omit legacy paths entirely, so presence is the truthful
        // test here: an explicit 0 is a recorded split, a missing path is not.
        // BOTH pools must be present; a partial snapshot cannot prove a source.
        splitRecorded: order.subscriptionCreditsUsed !== undefined && order.subscriptionCreditsUsed !== null
          && order.walletCreditsUsed !== undefined && order.walletCreditsUsed !== null,
        taskIds: (order.taskIds || []).map(id => id.toString()),
        createdAt: order.createdAt,
        approvedAt: order.approvedAt || null,
        rejectedAt: order.rejectedAt || null,
        // Archive is presentation-only metadata: no payment or order status
        // field is derived from it.
        archivedAt: order.archivedAt || null,
        archivedByName: order.archivedBy?.profile?.name || order.archivedBy?.identifier || null,
        archiveReason: order.archiveReason || '',
      })),
    });
  } catch (err) {
    console.error('[ADMIN/PLAN-ORDERS] Fetch error:', err);
    return res.status(500).json({ error: 'Failed to fetch plan orders' });
  }
});

// GET /admin/orders/:orderId - Fetch single order details
router.get('/orders/:orderId', async (req, res) => {
  try {
    // SECURITY: Only main admin can view order details
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { orderId } = req.params;
    
    const order = await Order.findById(orderId)
      .populate('clientId', 'identifier email')
      .populate('taskIds')
      .lean();
    
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    // Lean reads omit legacy paths entirely: an explicit 0 is a recorded split,
    // a missing path is a legacy record. Both pools must be present, so a
    // partial snapshot is treated as unrecorded. No numeric value is altered.
    const splitRecorded = order.subscriptionCreditsUsed !== undefined && order.subscriptionCreditsUsed !== null
      && order.walletCreditsUsed !== undefined && order.walletCreditsUsed !== null;

    return res.status(200).json({ order: { ...order, splitRecorded } });
  } catch (err) {
    console.error('[ADMIN/ORDERS] Fetch single error:', err);
    return res.status(500).json({ error: 'Failed to fetch order' });
  }
});

// POST /admin/orders/:orderId/archive - Hide a plan request from the active
// Plan Requests queue. Available to any admin with wallet access; the update
// writes archive metadata and nothing else, so orderStatus, paymentStatus,
// taskIds, refunds and credit movements are untouched and the order stays
// visible in Orders.
router.post('/orders/:orderId/archive', async (req, res) => {
  try {
    // SECURITY: same wallet permission that grants the Plan Requests queue.
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || !checkPermission(_caller, 'canViewWallet')) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }
    const reason = String(req.body?.reason || '').trim().slice(0, 300);

    const archived = await Order.findByIdAndUpdate(
      orderId,
      { $set: { archivedAt: new Date(), archivedBy: req.user.id, archiveReason: reason } },
      {
        new: true,
        projection: 'orderId orderStatus paymentStatus archivedAt archiveReason',
      }
    ).lean();

    if (!archived) {
      return res.status(404).json({ error: 'Order not found' });
    }

    return res.status(200).json({
      success: true,
      message: 'Plan request archived. Payment and order status are unchanged.',
      order: {
        id: archived._id.toString(),
        orderId: archived.orderId,
        orderStatus: archived.orderStatus,
        paymentStatus: archived.paymentStatus,
        archivedAt: archived.archivedAt,
        archivedByName: _caller.profile?.name || _caller.identifier || null,
        archiveReason: archived.archiveReason || '',
      },
    });
  } catch (err) {
    console.error('[ADMIN/ORDERS] Archive error:', err);
    return res.status(500).json({ error: 'Failed to archive order' });
  }
});

// POST /admin/orders/:orderId/restore - Return an archived plan request to the
// active queue. Available to any admin with wallet access; also writes archive
// metadata only.
router.post('/orders/:orderId/restore', async (req, res) => {
  try {
    // SECURITY: same wallet permission that grants the Plan Requests queue.
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || !checkPermission(_caller, 'canViewWallet')) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    const restored = await Order.findByIdAndUpdate(
      orderId,
      { $set: { archivedAt: null, archivedBy: null, archiveReason: '' } },
      {
        new: true,
        projection: 'orderId orderStatus paymentStatus archivedAt archiveReason',
      }
    ).lean();

    if (!restored) {
      return res.status(404).json({ error: 'Order not found' });
    }

    return res.status(200).json({
      success: true,
      message: 'Plan request restored to the active queue.',
      order: {
        id: restored._id.toString(),
        orderId: restored.orderId,
        orderStatus: restored.orderStatus,
        paymentStatus: restored.paymentStatus,
        archivedAt: restored.archivedAt,
      },
    });
  } catch (err) {
    console.error('[ADMIN/ORDERS] Restore error:', err);
    return res.status(500).json({ error: 'Failed to restore order' });
  }
});

// POST /admin/orders/:orderId/approve - Approve order and create tasks
router.post('/orders/:orderId/approve', async (req, res) => {
  // SECURITY: Only main admin can approve orders
  const _caller = await User.findById(req.user.id).populate('customRole');
  if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

  // BOOKING CAPACITY PREPARATION: create today's per-plan counters before the
  // transaction starts (creating a document inside it would make a concurrent
  // first approval abort). Failures are logged; the transactional check then
  // refuses to approve instead of approving on a missing counter.
  try {
    await planBookingService.prepareDayCountersForOrder(req.params.orderId);
  } catch (prepErr) {
    console.error('[ADMIN/ORDERS] Booking capacity preparation failed:', prepErr.message);
  }

  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    const { orderId } = req.params;
    const { assignedTo, assignedUsers: reqAssignedUsers, commissionReviewed } = req.body || {};
    const adminId = req.user.id;
    
    const order = await Order.findById(orderId).select('+items.inputs.attachment').session(session);
    if (!order) {
      await session.abortTransaction();
      return res.status(404).json({ error: 'Order not found' });
    }
    
    if (order.orderStatus !== ORDER_STATUS.PENDING_APPROVAL) {
      await session.abortTransaction();
      return res.status(400).json({ error: `Cannot approve order with status: ${order.orderStatus}` });
    }

    // DAILY CAPACITY (Tasks): verify and consume this approval's Tasks inside
    // this same transaction. reserveApprovalCapacity reads and writes with
    // `session`, so the counter increment, the Tasks created below and this
    // Order's status change either all commit or all roll back. If any plan in
    // the order cannot take its whole share, nothing is consumed and nothing
    // is created — there is never a partial approval.
    const capacity = await planBookingService.reserveApprovalCapacity(order, session);
    if (!capacity.ok) {
      await session.abortTransaction();
      return res.status(409).json({
        error: capacity.reason,
        code: 'BOOKING_CAPACITY_REACHED',
        capacity: capacity.blocked || null,
      });
    }
    
    // Create tasks for each item in the order
    const createdTaskIds = [];
    // PLAN INQUIRY LINK (Step 6): remember the first Task created per planId so a
    // pre-sales PlanInquiry conversation can be cross-referenced to its Order/Task
    // after commit. Recording an id here is side-effect free.
    const planToTaskId = {};

    // WORKING-DAY DEADLINE SYSTEM: load the working calendar once for all
    // tasks created by this approval (order tasks start immediately = now).
    let workingDayHolidays = [];
    let workingDayWeek;
    try {
      const officeCfg = await OfficeConfig.getConfig();
      workingDayHolidays = officeCfg.holidays || [];
      workingDayWeek = officeCfg.workingWeek;
    } catch (holErr) {
      console.error('[WORKING-DAY DEADLINE] holiday load failed:', holErr.message);
    }
    
    // Auto-populate assignedUsers from client's team (if not provided in request and not reviewed by admin)
    let orderTeamAssignedUsers = [];
    if (!commissionReviewed && (!reqAssignedUsers || !Array.isArray(reqAssignedUsers) || reqAssignedUsers.length === 0)) {
      orderTeamAssignedUsers = await getClientTeamAssignedUsers(order.clientId);
    }

    // COMMISSION SOURCE for every task created by this approval (AUDIT ONLY):
    //   UPI                -> PAYMENT (money received, no credits consumed)
    //   wallet/sub credits -> CREDITS (credits consumed)
    //   zero credits spent -> PLAN (legacy behaviour)
    // The label records how the task was funded. It never depends on whether a
    // user-level payment recipient is configured, so payment commission can
    // never suppress the plan credit-consumption commission.
    const orderCreditsSpent = (Number(order.walletCreditsUsed) || 0) + (Number(order.subscriptionCreditsUsed) || 0);
    const orderCommissionSource = order.paymentMethod === 'UPI'
      ? 'PAYMENT'
      : (orderCreditsSpent > 0 ? 'CREDITS' : 'PLAN');
    
    for (const item of order.items) {
      // Create task(s) for this item based on quantity
      for (let i = 0; i < item.quantity; i++) {
        const taskData = {
          clientId: order.clientId,
          templateId: item.planId,
          title: item.planTitle + (item.quantity > 1 ? ` (${i + 1}/${item.quantity})` : ''),
          description: stripHtmlTags(item.planSnapshot?.description || ''),
          creditCost: item.unitPrice,
          status: TASK_STATUS.IN_PROGRESS,
          progressMode: item.planSnapshot?.progressMode || 'AUTO',
          progressTarget: item.planSnapshot?.progressTarget || 100,
          milestones: item.planSnapshot?.milestones || [],
          autoCompletionCap: item.planSnapshot?.autoCompletionCap || 100,
          // Snapshot value from checkout: changing the Plan later never
          // overwrites this Task's independent admin override.
          allowAssignedMilestoneEdit: item.planSnapshot?.allowAssignedMilestoneEdit === true,
          // task.orderId is the persisted, schema-backed link. There is no
          // isPurchased flag: Mongoose silently dropped it, so guards that read
          // it never ran.
          orderId: order._id,
          commissionSource: orderCommissionSource,
          categoryId: item.categoryId,
          customInputLabel: item.planSnapshot?.customInputLabel || '',
          clientInputs: item.inputs && item.inputs[i] ? [item.inputs[i]] : [],
          assignedTo: assignedTo || null,
          // Commission recipients: Admin-reviewed takes absolute priority
          ...(commissionReviewed
            ? { assignedUsers: Array.isArray(reqAssignedUsers) ? reqAssignedUsers : [] }
            : {
                // Backward compat: Plan defaults → Employee team fallback
                ...(item.planSnapshot?.defaultAssignedUsers?.length ? { assignedUsers: item.planSnapshot.defaultAssignedUsers } : {}),
                ...(reqAssignedUsers && Array.isArray(reqAssignedUsers) && reqAssignedUsers.length > 0 ? { assignedUsers: reqAssignedUsers } : {}),
                ...(!reqAssignedUsers?.length && !item.planSnapshot?.defaultAssignedUsers?.length && orderTeamAssignedUsers.length > 0 ? { assignedUsers: orderTeamAssignedUsers } : {}),
              }),
          // Cost breakdown and commission roles (always pass through from plan snapshot)
          ...(item.planSnapshot?.costBreakdown ? { costBreakdown: item.planSnapshot.costBreakdown } : {}),
          ...(item.planSnapshot?.defaultCostBreakdown ? { costBreakdown: item.planSnapshot.defaultCostBreakdown } : {}),
          ...(item.planSnapshot?.defaultCommissionRoles?.length ? { defaultCommissionRoles: item.planSnapshot.defaultCommissionRoles } : {}),
          // INTERNAL: Snapshot commission base amount (₹) from plan
          ...(item.planSnapshot?.commissionBaseAmount ? { commissionBaseAmount: item.planSnapshot.commissionBaseAmount } : {}),
          // WORKING-DAY DEADLINE SYSTEM: snapshot plan delivery duration and
          // compute the deadline now (order tasks start at approval time).
          // Only task.deadline is set — endDate stays untouched.
          ...(item.planSnapshot?.deliveryDuration
            ? {
                deliveryDuration: item.planSnapshot.deliveryDuration,
                deliveryDurationUnit: 'WORKING_DAYS',
                ...((() => {
                  const { calcWorkingDayDeadline } = require('../utils/workingDays');
                  const d = calcWorkingDayDeadline(new Date(), item.planSnapshot.deliveryDuration, workingDayHolidays, workingDayWeek);
                  return d ? { deadline: d } : {};
                })()),
              }
            : {}),
        };
        
        const task = await Task.create([taskData], { session });
        createdTaskIds.push(task[0]._id);
        const _pid = item.planId ? item.planId.toString() : null;
        if (_pid && !planToTaskId[_pid]) planToTaskId[_pid] = task[0]._id;
      }
    }
    
    // Update order status
    order.orderStatus = ORDER_STATUS.APPROVED;
    // A UPI order is only payable after the admin has verified the actual bank
    // receipt, so approving it is the verification step. Wallet orders were
    // already PAID at checkout and are left untouched.
    if (order.paymentMethod === 'UPI') {
      order.paymentStatus = PAYMENT_STATUS.PAID;
    }
    order.approvedBy = adminId;
    order.approvedAt = new Date();
    order.taskIds = createdTaskIds;
    await order.save({ session });
    
    await session.commitTransaction();

    // --- PAYMENT COMMISSION (client-level) ---
    // Trigger: THIS approved order, and only when the client actually paid by
    // UPI (approving a UPI order is the bank-receipt verification). Wallet and
    // subscription-credit orders deduct already-commissioned credits, so they
    // earn nothing here; those credits are instead commissioned when the plan's
    // task is completed (plan credit-consumption commission).
    try {
      const commissionSource = resolveApprovedUpiOrderCommission(order);
      if (commissionSource) {
        const result = await distributePaymentCommission({ ...commissionSource, createdByAdminId: adminId });
        console.log('[PAYMENT-COMMISSION] UPI order:', result.reason || `${result.entries.length} entries on \u20b9${result.base}`);
      }
    } catch (commissionErr) {
      console.error('[PAYMENT-COMMISSION] UPI order approval failed (non-blocking):', commissionErr.message);
    }

    // PLAN INQUIRY LINK (Step 6): if this client had a pre-sales Plan Support
    // conversation about any purchased plan, cross-reference it to the resulting
    // Order/Task. The conversation itself is preserved untouched (no message
    // copying, no duplicate inquiry). The `convertedOrderId: null` guard makes
    // this idempotent so re-approval or retries never overwrite an existing link.
    // Fully non-blocking: any failure here must never affect the approval result.
    try {
      const { PlanInquiry } = require('../models/PlanInquiry');
      const linkOps = [];
      for (const item of order.items) {
        if (!item.planId) continue;
        linkOps.push(PlanInquiry.updateOne(
          { clientId: order.clientId, planId: item.planId, convertedOrderId: null },
          { $set: {
              convertedOrderId: order._id,
              convertedTaskId: planToTaskId[item.planId.toString()] || null,
          } }
        ));
      }
      if (linkOps.length) await Promise.all(linkOps);
    } catch (linkErr) {
      console.error('[PLAN_INQUIRY] order conversion link failed (non-blocking):', linkErr.message);
    }
    
    // Create invoice for order (outside transaction)
    let orderInvoice = null;
    try {
      orderInvoice = await billingService.createInvoiceForOrder(order, adminId);
      if (orderInvoice) {
        console.log('[BILLING] Order invoice created:', orderInvoice.invoiceNumber);
      }
    } catch (billingErr) {
      console.error('[BILLING] Failed to create order invoice (non-blocking):', billingErr.message);
    }
    
    // Notify client (outside transaction). The CTA is the exact generated task
    // with its chat opened, so the client can submit the required content there.
    const firstTaskId = createdTaskIds[0] || null;
    const taskChatUrl = firstTaskId ? `/tasks/${firstTaskId}?scrollToChat=true` : null;
    try {
      await createNotification({
        recipientId: order.clientId,
        type: NOTIFICATION_TYPES.ORDER_APPROVED || 'ORDER_APPROVED',
        title: 'Your Plan is Approved – Content Required',
        message: createdTaskIds.length > 1
          ? `Your plan purchase has been approved and ${createdTaskIds.length} tasks are ready. Open your task to share the required links, instructions or files through the task chat.`
          : 'Your plan purchase has been approved and your task is ready. Open your task to share the required links, instructions or files through the task chat.',
        relatedEntity: firstTaskId
          ? { entityType: ENTITY_TYPES.TASK || 'TASK', entityId: firstTaskId }
          : { entityType: ENTITY_TYPES.ORDER || 'ORDER', entityId: order._id },
        notifyByEmail: true, // Email CTA opens the same task chat
        notifyByPush: true, // One push only: the explicit pushUrl below
        pushUrl: taskChatUrl,
        // Read by the ORDER_APPROVED email template for its CTA.
        taskUrl: taskChatUrl,
        // The decision email must state exactly what happened: a verified UPI
        // payment or a wallet credit deduction. The idempotency key keeps a
        // retried approve from producing a second email.
        emailData: {
          paymentMethod: order.paymentMethod,
          orderNumber: order.orderId,
          planNames: (order.items || []).map(item => item.planTitle).join(', '),
          amount: order.totalAmount,
          subscriptionCredits: Number(order.subscriptionCreditsUsed) || 0,
          walletCredits: Number(order.walletCreditsUsed) || 0,
          taskUrl: taskChatUrl,
        },
        emailIdempotencyKey: `order-approved-${order._id}`,
      });
      console.log('[ORDER PUSH] Approval notification sent to client:', order.clientId, '| task:', firstTaskId);
    } catch (notifErr) {
      console.error('[ADMIN/ORDERS] Notification error:', notifErr);
    }
    
    return res.status(200).json({
      success: true,
      message: `Order approved! ${createdTaskIds.length} task(s) created.`,
      order: {
        orderId: order.orderId,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        taskCount: createdTaskIds.length,
        invoiceNumber: orderInvoice?.invoiceNumber || null,
        billingWarning: orderInvoice ? null : 'Order approved, but no invoice was issued. Tax treatment and payment reconciliation require review; this is not a tax-free/exempt designation. Credit values must not be treated as INR. Do not repeat the approval.',
      },
    });
  } catch (err) {
    await session.abortTransaction();
    console.error('[ADMIN/ORDERS] Approve error:', err);

    // A concurrent approval modified the same plan counter: MongoDB aborted one
    // of the two transactions. Nothing was approved or created, and the daily
    // capacity was not exceeded.
    if (err && (err.code === 112 || (Array.isArray(err.errorLabels) && err.errorLabels.includes('TransientTransactionError')))) {
      return res.status(409).json({
        error: 'Another approval changed this plan\'s daily capacity at the same moment. Nothing was approved. Please retry the approval.',
        code: 'BOOKING_CAPACITY_CONFLICT',
      });
    }
    return res.status(500).json({ error: 'Failed to approve order' });
  } finally {
    session.endSession();
  }
});

// POST /admin/orders/:orderId/reject - Reject order and refund
router.post('/orders/:orderId/reject', async (req, res) => {
  // SECURITY: Only main admin can reject orders
  const _caller = await User.findById(req.user.id).populate('customRole');
  if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

  const session = await mongoose.startSession();
  session.startTransaction();
  
  try {
    const { orderId } = req.params;
    const { reason } = req.body || {};
    const adminId = req.user.id;
    
    const order = await Order.findById(orderId).session(session);
    if (!order) {
      await session.abortTransaction();
      return res.status(404).json({ error: 'Order not found' });
    }
    
    if (order.orderStatus !== ORDER_STATUS.PENDING_APPROVAL) {
      await session.abortTransaction();
      return res.status(400).json({ error: `Cannot reject order with status: ${order.orderStatus}` });
    }
    
    // Find client's wallet and refund. A UPI order never deducted credits, so
    // there is nothing to refund and the wallet must never be credited here -
    // not even when the client has recorded a payment claim.
    const isUpiOrder = order.paymentMethod === 'UPI';
    if (!isUpiOrder && (order.paymentStatus === PAYMENT_STATUS.REFUNDED || order.refundTransactionId || order.refundedAt)) {
      await session.abortTransaction();
      return res.status(409).json({ error: 'This order already carries refund evidence. No additional refund was issued; review the order before retrying.' });
    }

    // Claim the pending order with a real conditional write in this transaction,
    // before any financial write. Concurrent snapshots cannot both acquire this
    // document: MongoDB raises WriteConflict for the loser. An abort rolls back
    // this status change together with every ledger and wallet write.
    const rejectionClaim = await Order.updateOne(
      { _id: order._id, orderStatus: ORDER_STATUS.PENDING_APPROVAL },
      { $set: { orderStatus: ORDER_STATUS.REJECTED } },
      { session },
    );
    if (rejectionClaim.modifiedCount !== 1) {
      await session.abortTransaction();
      return res.status(409).json({ error: 'The order is no longer pending approval. Reload the order; no refund was issued by this request.' });
    }

    let refundTx = null;
    // Source-wise refund amounts, kept outside the block so the rejection
    // message and email can state exactly where the credits were returned.
    let subscriptionRefund = 0;
    let walletRefund = 0;
    let refundTotal = 0;
    let requiresManualAdjustment = false;
    let manualAdjustmentReason = null;

    if (!isUpiOrder) {
      const wallet = await Wallet.findOne({ clientId: order.clientId }).session(session);
      if (!wallet) {
        await session.abortTransaction();
        return res.status(404).json({ error: 'Client wallet not found' });
      }

      // Extra retry guard: an order that already carries an ORDER_REFUND row is
      // never refunded again, even if its status was reset out of band. The
      // conditional order write above is the concurrent guard; this lookup
      // additionally blocks historical ledger evidence without guessing completion.
      const priorOrderRefund = await WalletTransaction.findOne({
        type: TRANSACTION_TYPES.ORDER_REFUND || 'ORDER_REFUND',
        referenceId: order._id,
      }).session(session);
      if (priorOrderRefund) {
        await session.abortTransaction();
        return res.status(409).json({
          error: 'This order already has a refund transaction. No additional refund was issued.',
        });
      }

      // Restore each source exactly as it was deducted; never the order price.
      subscriptionRefund = Number(order.subscriptionCreditsUsed) || 0;
      walletRefund = Number(order.walletCreditsUsed) || 0;
      refundTotal = subscriptionRefund + walletRefund;

      // LEGACY / PARTIAL ORDER SAFETY: orders created before the split snapshot
      // carry no source fields, and the ledger cannot reveal the source either
      // (the hybrid system was already live when they were paid). A partial
      // record (only one pool stored) leaves the other pool unproven. Never
      // guess a pool and never refund the order total into wallet credits:
      // require BOTH sources plus an exact reconciliation with the charged
      // order total, otherwise reject without an automatic refund and require
      // a manual adjustment. Complete, reconciling splits keep the existing
      // source-wise refund unchanged.
      const splitPresent = order.subscriptionCreditsUsed !== undefined && order.subscriptionCreditsUsed !== null
        && order.walletCreditsUsed !== undefined && order.walletCreditsUsed !== null;
      const splitRecorded = splitPresent && (typeof order.$isDefault !== 'function'
        || (!order.$isDefault('subscriptionCreditsUsed') && !order.$isDefault('walletCreditsUsed')));
      const orderCharge = Number(order.totalAmount) || 0;
      const splitReconciles = splitRecorded && refundTotal === orderCharge;
      // A zero-value order owes nothing, so an unrecorded split is not a
      // manual-adjustment case for it.
      requiresManualAdjustment = !splitReconciles && (orderCharge > 0 || refundTotal > 0);
      if (requiresManualAdjustment) {
        manualAdjustmentReason = splitRecorded ? 'SPLIT_INCONSISTENT' : 'SPLIT_NOT_RECORDED';
      }

      // No deduction means no refund: never mint credits on rejection.
      if (refundTotal > 0 && !requiresManualAdjustment) {
        refundTx = await WalletTransaction.create([{
          walletId: wallet._id,
          type: TRANSACTION_TYPES.ORDER_REFUND || 'ORDER_REFUND',
          amount: refundTotal,
          credits: refundTotal,
          description: `Refund for rejected order ${order.orderId} (${subscriptionRefund} subscription + ${walletRefund} wallet)${reason ? ': ' + reason : ''}`,
          referenceId: order._id,
        }], { session });

        // Update wallet balance by source — never move one credit type into another.
        await Wallet.findByIdAndUpdate(wallet._id, {
          $inc: { subscriptionCredits: subscriptionRefund, walletCredits: walletRefund },
        }, creditLots.managed(session));
        await creditLots.reverse({ walletId: wallet._id, ledger: refundTx[0], originalLedgerId: order.transactionId,
          walletCredits: walletRefund, subscriptionCredits: subscriptionRefund, session });
      }
    }

    // Update order status. Payment status is only marked refunded when a refund
    // transaction was actually written.
    order.orderStatus = ORDER_STATUS.REJECTED;
    if (refundTx) {
      order.paymentStatus = PAYMENT_STATUS.REFUNDED;
      order.refundedAt = new Date();
      order.refundTransactionId = refundTx[0]._id;
    }
    order.rejectedBy = adminId;
    order.rejectedAt = new Date();
    order.rejectionReason = reason || 'Order rejected by admin';
    if (requiresManualAdjustment) {
      // Tracking only: no balance, ledger, order status or payment change.
      order.manualAdjustmentRequiredAt = new Date();
      order.manualAdjustmentReason = manualAdjustmentReason;
      order.manualAdjustmentResolvedAt = null;
      order.manualAdjustmentResolvedBy = null;
    }
    await order.save({ session });
    
    await session.commitTransaction();
    
    // Notify client (outside transaction)
    try {
      const manualAdjustmentDetail = manualAdjustmentReason === 'SPLIT_INCONSISTENT'
        ? 'the recorded credit split does not match the order total'
        : 'the original credit split was not fully recorded';
      const rejectionMessage = isUpiOrder
        ? `Your order ${order.orderId} was rejected. No credits were deducted for this UPI payment.${reason ? ' Reason: ' + reason : ''}`
        : requiresManualAdjustment
          ? `Your order ${order.orderId} was rejected. No automatic refund was issued because ${manualAdjustmentDetail}. Manual review and adjustment are required.${reason ? ' Reason: ' + reason : ''}`
          : refundTx
            ? `Your order ${order.orderId} was rejected. ${subscriptionRefund} subscription credits and ${walletRefund} wallet credits have been returned to their original sources.${reason ? ' Reason: ' + reason : ''}`
            : `Your order ${order.orderId} was rejected. No credits were deducted for this order, so no refund was issued.${reason ? ' Reason: ' + reason : ''}`;
      await createNotification({
        recipientId: order.clientId,
        type: NOTIFICATION_TYPES.ORDER_REJECTED || 'ORDER_REJECTED',
        title: 'Order Rejected',
        message: rejectionMessage,
        relatedEntity: {
          entityType: ENTITY_TYPES.ORDER || 'ORDER',
          entityId: order._id,
        },
        notifyByEmail: true, // Email trigger for important event
        // A UPI rejection must never claim a refund, and a wallet rejection
        // must state the exact source-wise return. The idempotency key keeps a
        // retried reject from producing a second email.
        emailData: {
          paymentMethod: order.paymentMethod,
          orderNumber: order.orderId,
          planNames: (order.items || []).map(item => item.planTitle).join(', '),
          amount: order.totalAmount,
          subscriptionCredits: subscriptionRefund,
          walletCredits: walletRefund,
          // Tells the email template that no refund was written for this
          // rejection, so it must not claim any credits were returned.
          requiresManualAdjustment,
          refundCompleted: Boolean(refundTx),
          manualAdjustmentReason: requiresManualAdjustment ? manualAdjustmentReason : null,
        },
        emailIdempotencyKey: `order-rejected-${order._id}`,
      });

      // PUSH NOTIFICATION to client
      console.log('[PUSH TRIGGER] ORDER_REJECTED - order._id:', order._id, 'clientId:', order.clientId);
      await pushNotificationService.sendToUser(order.clientId, {
        title: 'Order Rejected',
        body: isUpiOrder
          ? `Your order ${order.orderId} was rejected.${reason ? ' Reason: ' + reason : ''}`
          : requiresManualAdjustment
            ? `Your order ${order.orderId} was rejected. No automatic refund was issued because ${manualAdjustmentDetail}. Manual review and adjustment are required.${reason ? ' Reason: ' + reason : ''}`
            : refundTx
              ? `Your order ${order.orderId} was rejected. ${refundTotal} credits refunded.${reason ? ' Reason: ' + reason : ''}`
              : `Your order ${order.orderId} was rejected. No credits were deducted, so no refund was issued.${reason ? ' Reason: ' + reason : ''}`
      }, {
        type: 'order_event',
        orderId: String(order._id),
        url: `/orders?orderId=${order._id}`
      });
      console.log('[ORDER PUSH] Rejection push sent to client:', order.clientId);
    } catch (notifErr) {
      console.error('[ADMIN/ORDERS] Notification error:', notifErr);
    }
    
    return res.status(200).json({
      success: true,
      message: isUpiOrder
        ? 'Order rejected. No wallet refund was required for this UPI payment.'
        : requiresManualAdjustment
          ? manualAdjustmentReason === 'SPLIT_INCONSISTENT'
            ? 'Order rejected. No automatic refund was issued because the recorded credit split does not match the order total. Manual review is required. Adjust the client wallet manually only after verifying the correct amount and pool (Subscription or Wallet).'
            : 'Order rejected. No automatic refund was issued because the original credit split was not fully recorded. Manual review is required. Adjust the client wallet manually only after verifying the correct amount and pool (Subscription or Wallet).'
          : refundTx
            ? `Order rejected and ${refundTotal} credits refunded.`
            : 'Order rejected. No credits were deducted, so no refund was issued.',
      order: {
        orderId: order.orderId,
        orderStatus: order.orderStatus,
        paymentStatus: order.paymentStatus,
        // A manual adjustment means this request refunded nothing: report 0
        // instead of the split total that was never written to the wallet.
        refundAmount: refundTx ? refundTotal : 0,
        requiresManualAdjustment,
        manualAdjustmentReason: requiresManualAdjustment ? manualAdjustmentReason : null,
      },
    });
  } catch (err) {
    await session.abortTransaction();
    console.error('[ADMIN/ORDERS] Reject error:', err);
    // Conflicts do not prove that another request completed a refund.
    if (err && (err.code === 112 || err.codeName === 'WriteConflict')) {
      return res.status(409).json({ error: 'This order conflicted with another request. No refund was issued by this request; reload the order.' });
    }
    if (err && err.code === 11000) {
      return res.status(409).json({ error: 'A conflicting record prevented rejection. No refund was issued by this request; reload the order.' });
    }
    return res.status(500).json({ error: 'Failed to reject order' });
  } finally {
    session.endSession();
  }
});

// PATCH /admin/orders/:orderId/manual-adjustment - resolve or reopen the manual
// credit adjustment of a rejected order. Bookkeeping only: this endpoint never
// moves credits, writes a ledger row, or changes order/payment status.
router.patch('/orders/:orderId/manual-adjustment', async (req, res) => {
  // SECURITY: same main-admin gate as rejecting the order.
  const _caller = await User.findById(req.user.id).populate('customRole');
  if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });
  if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(400).json({ error: 'Invalid order id' });

  try {
    if (typeof req.body?.resolved !== 'boolean') {
      return res.status(400).json({ error: 'resolved must be a boolean' });
    }
    const resolved = req.body.resolved;
    const order = await Order.findById(req.params.orderId)
      .select('orderStatus manualAdjustmentRequiredAt manualAdjustmentResolvedAt')
      .lean();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    if (order.orderStatus !== ORDER_STATUS.REJECTED || !order.manualAdjustmentRequiredAt) {
      return res.status(400).json({ error: 'This order has no manual adjustment to track' });
    }

    const update = resolved
      ? { manualAdjustmentResolvedAt: new Date(), manualAdjustmentResolvedBy: req.user.id }
      : { manualAdjustmentResolvedAt: null, manualAdjustmentResolvedBy: null };
    const result = await Order.updateOne(
      {
        _id: order._id,
        orderStatus: ORDER_STATUS.REJECTED,
        manualAdjustmentRequiredAt: { $ne: null },
        manualAdjustmentResolvedAt: order.manualAdjustmentResolvedAt || null,
      },
      { $set: update },
    );
    if (result.matchedCount === 0) {
      return res.status(409).json({ error: 'The manual adjustment state changed. Reload the order.' });
    }

    return res.status(200).json({
      success: true,
      message: resolved
        ? 'Manual adjustment marked as completed. No credits were moved by this action.'
        : 'Manual adjustment reopened.',
      order: {
        id: order._id.toString(),
        manualAdjustmentPending: !resolved,
        manualAdjustmentResolvedAt: resolved ? update.manualAdjustmentResolvedAt : null,
      },
    });
  } catch (err) {
    console.error('[ADMIN/ORDERS] Manual adjustment update error:', err);
    return res.status(500).json({ error: 'Failed to update manual adjustment' });
  }
});

// --- Notification Routes (Phase 5) ---

router.get('/notifications', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { unreadOnly } = req.query;

    // Enforce inAppNotifications preference: if disabled, hide in-app notifications from bell
    const userPrefs = await User.findById(adminId).select('preferences.inAppNotifications').lean();
    if (userPrefs && userPrefs.preferences?.inAppNotifications === false) {
      return res.status(200).json({ notifications: [], unreadCount: 0 });
    }

    const notifications = await getNotificationsForUser(adminId, {
      unreadOnly: unreadOnly === 'true',
    });

    const unreadCount = await getUnreadCount(adminId);

    return res.status(200).json({
      notifications: notifications.map((n) => ({
        id: n._id.toString(),
        type: n.type,
        title: n.title,
        message: n.message,
        isRead: n.isRead,
        createdAt: n.createdAt,
        readAt: n.readAt,
        relatedEntity: {
          entityId: n.relatedEntity?.entityId,
          entityType: n.relatedEntity?.entityType
        }
      })),
      unreadCount,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve notifications' });
  }
});

router.patch('/notifications/:id/read', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { id: notificationId } = req.params;

    const notification = await markNotificationAsRead(notificationId, adminId);

    return res.status(200).json({
      notification: {
        id: notification._id.toString(),
        type: notification.type,
        title: notification.title,
        message: notification.message,
        isRead: notification.isRead,
        readAt: notification.readAt,
        createdAt: notification.createdAt,
      },
    });
  } catch (err) {
    if (err.message === 'Notification not found') {
      return res.status(404).json({ error: 'Notification not found' });
    }
    if (err.message === 'Unauthorized to modify this notification') {
      return res.status(403).json({ error: 'Access denied' });
    }
    return res.status(500).json({ error: 'Failed to mark notification as read' });
  }
});

router.patch('/notifications/read-all', async (req, res) => {
  try {
    const adminId = req.user.id;

    const count = await markAllNotificationsAsRead(adminId);

    return res.status(200).json({
      message: `${count} notifications marked as read`,
      count,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to mark all notifications as read' });
  }
});

// =============================================
// NOTICE/ANNOUNCEMENT ROUTES (Office System)
// =============================================

// GET /admin/notices - List all notices
router.get('/notices', async (req, res) => {
  try {
    const { type, isActive } = req.query;
    let filter = {};
    if (type) filter.type = type;
    if (isActive !== undefined) filter.isActive = isActive === 'true';

    const notices = await Notice.find(filter)
      .populate('targetClients', 'identifier')
      .sort({ isPinned: -1, createdAt: -1 })
      .exec();

    return res.status(200).json({
      notices: notices.map(n => ({
        id: n._id.toString(),
        title: n.title,
        content: n.content,
        type: n.type,
        priority: n.priority,
        targetType: n.targetType,
        targetClients: n.targetClients?.map(c => ({ id: c._id.toString(), identifier: c.identifier })) || [],
        responseRequired: n.responseRequired,
        responseType: n.responseType,
        responsesCount: n.responses?.length || 0,
        isActive: n.isActive,
        isPinned: n.isPinned,
        imageUrl: n.imageUrl,
        linkUrl: n.linkUrl,
        linkText: n.linkText,
        expiresAt: n.expiresAt,
        viewCount: n.viewCount,
        createdAt: n.createdAt,
        updatedAt: n.updatedAt,
      })),
    });
  } catch (err) {
    console.error('Failed to retrieve notices:', err);
    return res.status(500).json({ error: 'Failed to retrieve notices' });
  }
});

// GET /admin/notices/:noticeId - Get notice details with responses
router.get('/notices/:noticeId', async (req, res) => {
  try {
    const { noticeId } = req.params;
    const notice = await Notice.findById(noticeId)
      .populate('targetClients', 'identifier')
      .populate('responses.clientId', 'identifier')
      .exec();

    if (!notice) {
      return res.status(404).json({ error: 'Notice not found' });
    }

    return res.status(200).json({
      notice: {
        id: notice._id.toString(),
        title: notice.title,
        content: notice.content,
        type: notice.type,
        priority: notice.priority,
        targetType: notice.targetType,
        targetClients: notice.targetClients?.map(c => ({ id: c._id.toString(), identifier: c.identifier })) || [],
        responseRequired: notice.responseRequired,
        responseType: notice.responseType,
        responses: notice.responses?.map(r => ({
          clientId: r.clientId?._id?.toString(),
          clientIdentifier: r.clientId?.identifier,
          responseType: r.responseType,
          value: r.value,
          fileUrl: r.fileUrl,
          respondedAt: r.respondedAt,
        })) || [],
        isActive: notice.isActive,
        isPinned: notice.isPinned,
        imageUrl: notice.imageUrl,
        linkUrl: notice.linkUrl,
        linkText: notice.linkText,
        expiresAt: notice.expiresAt,
        viewCount: notice.viewCount,
        viewedBy: notice.viewedBy?.length || 0,
        createdAt: notice.createdAt,
        updatedAt: notice.updatedAt,
      },
    });
  } catch (err) {
    console.error('Failed to retrieve notice:', err);
    return res.status(500).json({ error: 'Failed to retrieve notice' });
  }
});

// POST /admin/notices - Create new notice
router.post('/notices', async (req, res) => {
  try {
    const {
      title,
      content,
      type,
      priority,
      targetType,
      targetClients,
      responseRequired,
      responseType,
      isActive,
      isPinned,
      imageUrl,
      linkUrl,
      linkText,
      expiresAt,
    } = req.body || {};

    if (!title || title.trim().length === 0) {
      return res.status(400).json({ error: 'Notice title is required' });
    }
    if (!content || content.trim().length === 0) {
      return res.status(400).json({ error: 'Notice content is required' });
    }

    // Convert targetClients strings to ObjectIds with validation
    let processedTargetClients = [];
    if (targetType === 'SELECTED' && Array.isArray(targetClients) && targetClients.length > 0) {
      for (const id of targetClients) {
        if (mongoose.Types.ObjectId.isValid(id)) {
          processedTargetClients.push(new mongoose.Types.ObjectId(id));
        } else {
          console.warn(`[NOTICE] Invalid client ID skipped: ${id}`);
        }
      }
      
      if (processedTargetClients.length === 0) {
        return res.status(400).json({ error: 'No valid client IDs provided for SELECTED target type' });
      }
    }

    const notice = await Notice.create({
      title: title.trim(),
      content: content.trim(),
      type: type || 'NOTICE',
      priority: priority || 'NORMAL',
      targetType: targetType || 'ALL',
      targetClients: processedTargetClients,
      responseRequired: responseRequired || false,
      responseType: responseType || 'NONE',
      isActive: isActive !== false,
      isPinned: isPinned || false,
      imageUrl: imageUrl || null,
      linkUrl: linkUrl || null,
      linkText: linkText || null,
      expiresAt: expiresAt ? new Date(expiresAt) : null,
    });

    // --- Notification Hook: Notify clients about new notice ---
    try {
      let clientsToNotify = [];
      
      if ((targetType || 'ALL') === 'ALL') {
        // Get all active clients
        const allClients = await User.find({ role: 'CLIENT', status: 'ACTIVE' }).select('_id').exec();
        clientsToNotify = allClients.map(c => c._id);
      } else if (targetType === 'SELECTED' && processedTargetClients.length > 0) {
        clientsToNotify = processedTargetClients;
      }
      
      console.log(`[NEW_NOTICE] Creating notifications for ${clientsToNotify.length} client(s)`);
      
      for (const clientId of clientsToNotify) {
        // Determine notification type and title based on notice type
        let notificationType = NOTIFICATION_TYPES.NEW_NOTICE;
        let notificationTitle = 'New Announcement';
        
        switch (notice.type) {
          case 'UPDATE':
            notificationType = NOTIFICATION_TYPES.NEW_UPDATE;
            notificationTitle = 'New Update';
            break;
          case 'REQUIREMENT':
            notificationType = NOTIFICATION_TYPES.NEW_REQUIREMENT;
            notificationTitle = 'New Requirement';
            break;
          case 'PROMOTION':
            notificationType = NOTIFICATION_TYPES.NEW_PROMOTION;
            notificationTitle = 'New Promotion';
            break;
          default:
            notificationType = NOTIFICATION_TYPES.NEW_NOTICE;
            notificationTitle = 'New Announcement';
        }
        
        await createNotification({
          recipientId: clientId,
          type: notificationType,
          title: notificationTitle,
          message: `${title.trim().substring(0, 100)}${title.length > 100 ? '...' : ''}`,
          relatedEntity: {
            entityType: ENTITY_TYPES.NOTICE,
            entityId: notice._id,
          },
          notifyByEmail: true, // Email trigger for important event
          notifyByPush: true,
        });
      }
      
      console.log(`[NEW_NOTICE] Notifications created successfully`);
    } catch (notifErr) {
      console.error('[NEW_NOTICE] Notification error (non-fatal):', notifErr.message);
    }

    return res.status(201).json({
      success: true,
      notice: {
        id: notice._id.toString(),
        title: notice.title,
        type: notice.type,
        isActive: notice.isActive,
        createdAt: notice.createdAt,
      },
    });
  } catch (err) {
    console.error('[NOTICE CREATION ERROR]', err.message);
    console.error('[NOTICE CREATION STACK]', err.stack);
    return res.status(500).json({ error: `Failed to create notice: ${err.message}` });
  }
});

// PATCH /admin/notices/:noticeId - Update notice
router.patch('/notices/:noticeId', async (req, res) => {
  try {
    const { noticeId } = req.params;
    const updates = req.body || {};

    delete updates._id;
    delete updates.responses;
    delete updates.viewCount;
    delete updates.viewedBy;

    const notice = await Notice.findByIdAndUpdate(noticeId, updates, { new: true }).exec();

    if (!notice) {
      return res.status(404).json({ error: 'Notice not found' });
    }

    return res.status(200).json({
      success: true,
      notice: {
        id: notice._id.toString(),
        title: notice.title,
        isActive: notice.isActive,
        updatedAt: notice.updatedAt,
      },
    });
  } catch (err) {
    console.error('Failed to update notice:', err);
    return res.status(500).json({ error: 'Failed to update notice' });
  }
});

// DELETE /admin/notices/:noticeId - Delete notice
router.delete('/notices/:noticeId', async (req, res) => {
  try {
    const { noticeId } = req.params;
    const notice = await Notice.findByIdAndDelete(noticeId).exec();

    if (!notice) {
      return res.status(404).json({ error: 'Notice not found' });
    }

    return res.status(200).json({ success: true, message: 'Notice deleted' });
  } catch (err) {
    console.error('Failed to delete notice:', err);
    return res.status(500).json({ error: 'Failed to delete notice' });
  }
});

// GET /admin/clients - Get list of clients for targeting
router.get('/clients', async (req, res) => {
  try {
    // ROLE CHECK: Only main admin can see all clients
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    let clientFilter = { role: ROLES.CLIENT, status: 'ACTIVE' };
    
    if (!isMainAdmin) {
      // Manager: only clients assigned to them (Tasks plus preserved assignments)
      const assignedClientIds = await resolveAssignedClientIds(adminUser._id);
      clientFilter._id = { $in: assignedClientIds };
    }
    
    const clients = await User.find(clientFilter)
      .select('identifier createdAt')
      .sort({ identifier: 1 })
      .exec();

    return res.status(200).json({
      clients: clients.map(c => ({
        id: c._id.toString(),
        identifier: c.identifier,
        createdAt: c.createdAt,
      })),
    });
  } catch (err) {
    console.error('Failed to retrieve clients:', err);
    return res.status(500).json({ error: 'Failed to retrieve clients' });
  }
});

// =============================================
// USER MANAGEMENT ROUTES (Profile Tab)
// =============================================

const { hashPassword } = require('../services/passwordService');

// GET /admin/users - List all users with pagination
router.get('/users', async (req, res) => {
  try {
    const { page = 1, limit = 20, search, status, sort = 'createdAt', order = 'desc' } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // ROLE CHECK: Only main admin can see all users
    const adminUser = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = adminUser && adminUser.role === 'ADMIN' && !adminUser.customRole;
    
    let filter = { isDeleted: { $ne: true } };
    
    if (!isMainAdmin) {
      // Manager: Can only see themselves (no user management)
      filter._id = adminUser._id;
    }
    if (status) filter.status = status;
    if (search) {
      filter.$or = [
        { identifier: { $regex: search, $options: 'i' } },
        { 'profile.name': { $regex: search, $options: 'i' } },
        { 'profile.company': { $regex: search, $options: 'i' } },
      ];
    }

    const sortObj = {};
    sortObj[sort] = order === 'asc' ? 1 : -1;

    const users = await User.find(filter)
      .select('-passwordHash')
      .sort(sortObj)
      .skip(skip)
      .limit(parseInt(limit))
      .exec();

    const total = await User.countDocuments(filter).exec();

    // USER-LEVEL PAYMENT COMMISSION — recipient names for the Users section.
    // One extra lookup for the whole page (never per row).
    const recipientIdsForPage = [...new Set(
      users.flatMap((u) => (u.commissionRecipients || []).map((r) => String(r.userId))).filter(Boolean)
    )];
    const recipientUsersForPage = recipientIdsForPage.length > 0
      ? await User.find({ _id: { $in: recipientIdsForPage } }).select('identifier profile.name').lean()
      : [];
    const recipientNameById = new Map(
      recipientUsersForPage.map((u) => [String(u._id), u.profile?.name || u.identifier || ''])
    );

    // Get wallet and task data for each user
    const usersWithStats = await Promise.all(users.map(async (user) => {
      const wallet = await Wallet.findOne({ clientId: user._id }).exec();
      const activeTasks = await Task.countDocuments({ clientId: user._id, status: { $in: ['ACTIVE', 'IN_PROGRESS'] }, isListedInPlans: { $ne: true } }).exec();
      const totalTasks = await Task.countDocuments({ clientId: user._id, isListedInPlans: { $ne: true } }).exec();

      return {
        id: user._id.toString(),
        identifier: user.identifier,
        role: user.role,
        status: user.status,
        name: user.profile?.name || '',
        phone: user.profile?.phone || '',
        photoUrl: user.profile?.photoUrl || null,
        company: user.profile?.company || '',
        walletBalance: (wallet?.walletCredits || 0) + (wallet?.subscriptionCredits || 0),
        activeTasks,
        totalTasks,
        // Assigned payment-commission recipients (id + percentage only; the
        // name is resolved above). Empty for users with no assignment.
        commissionRecipients: (user.commissionRecipients || [])
          .filter((r) => r.userId)
          .map((r) => ({
            userId: String(r.userId),
            name: recipientNameById.get(String(r.userId)) || '',
            percentage: Number(r.percentage) || 0,
          })),
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        lastActivityAt: user.lastActivityAt,
      };
    }));

    return res.status(200).json({
      users: usersWithStats,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error('Failed to retrieve users:', err);
    return res.status(500).json({ error: 'Failed to retrieve users' });
  }
});

// POST /admin/users - Create new user
router.post('/users', async (req, res) => {
  try {
    // SECURITY: Only main admin can create users
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { identifier, password, role, status, name, phone, company } = req.body;

    // Validation
    if (!identifier || !identifier.trim()) {
      return res.status(400).json({ error: 'Email/Identifier is required' });
    }
    if (!password || password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }
    if (!role || ![ROLES.CLIENT, ROLES.ADMIN].includes(role)) {
      return res.status(400).json({ error: 'Valid role is required (CLIENT or ADMIN)' });
    }
    
    // Validate status if provided
    const userStatus = status && ['ACTIVE', 'SUSPENDED', 'DISABLED'].includes(status) ? status : 'ACTIVE';

    // Check if user already exists (exclude soft-deleted users)
    const existingUser = await User.findOne({ 
      identifier: identifier.trim().toLowerCase(),
      isDeleted: { $ne: true }  // Ignore deleted users
    }).exec();
    if (existingUser) {
      return res.status(400).json({ error: 'User with this email/identifier already exists' });
    }

    // Also check if there's a soft-deleted user with same identifier and fix them
    // This handles users deleted before the email-release fix was deployed
    const deletedUserWithSameEmail = await User.findOne({
      identifier: identifier.trim().toLowerCase(),
      isDeleted: true
    }).exec();
    if (deletedUserWithSameEmail) {
      // Release the email from the deleted user
      deletedUserWithSameEmail.originalIdentifier = deletedUserWithSameEmail.identifier;
      deletedUserWithSameEmail.identifier = `deleted_${Date.now()}_${deletedUserWithSameEmail.identifier}`;
      await deletedUserWithSameEmail.save();
      console.log(`[USER CREATE] Released email from deleted user: ${deletedUserWithSameEmail.originalIdentifier}`);
    }

    // Hash password
    const passwordHash = await hashPassword(password);

    // Create user
    const user = await User.create({
      identifier: identifier.trim().toLowerCase(),
      passwordHash,
      role,
      status: userStatus,
      profile: {
        name: name?.trim() || '',
        phone: phone?.trim() || '',
        company: company?.trim() || '',
      },
    });

    // Create wallet for client
    if (role === ROLES.CLIENT) {
      await Wallet.create({
        clientId: user._id,
        balance: 0,
      });
    }

    return res.status(201).json({
      success: true,
      user: {
        id: user._id.toString(),
        identifier: user.identifier,
        role: user.role,
        status: user.status,
        name: user.profile?.name || '',
      },
    });
  } catch (err) {
    console.error('Failed to create user:', err);
    return res.status(500).json({ error: 'Failed to create user' });
  }
});

// GET /admin/users/:userId - Get user detail
router.get('/users/:userId', async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId).select('-passwordHash').exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // User-level payment commission recipients (Admin → Users → Edit User).
    await user.populate('commissionRecipients.userId', 'identifier profile.name');

    // Get wallet
    const wallet = await Wallet.findOne({ clientId: userId }).exec();

    // Get task stats
    const activeTasks = await Task.countDocuments({ clientId: userId, status: { $in: ['ACTIVE', 'IN_PROGRESS'] }, isListedInPlans: { $ne: true } }).exec();
    const completedTasks = await Task.countDocuments({ clientId: userId, status: 'COMPLETED', isListedInPlans: { $ne: true } }).exec();
    const pendingTasks = await Task.countDocuments({ clientId: userId, status: 'PENDING_APPROVAL', isListedInPlans: { $ne: true } }).exec();
    const totalTasks = await Task.countDocuments({ clientId: userId, isListedInPlans: { $ne: true } }).exec();

    // Get purchased plans count
    const purchasedPlans = await Task.countDocuments({ clientId: userId, planId: { $ne: null }, isListedInPlans: { $ne: true } }).exec();

    // Get responses count
    const responses = await Notice.aggregate([
      { $unwind: '$responses' },
      { $match: { 'responses.clientId': user._id } },
      { $count: 'total' }
    ]);

    return res.status(200).json({
      user: {
        id: user._id.toString(),
        identifier: user.identifier,
        role: user.role,
        status: user.status,
        profile: {
          name: user.profile?.name || '',
          phone: user.profile?.phone || '',
          photoUrl: user.profile?.photoUrl || null,
          company: user.profile?.company || '',
          designation: user.profile?.designation || '',
          timezone: user.profile?.timezone || 'UTC',
          language: user.profile?.language || 'en',
        },
        preferences: user.preferences || {},
        defaultUploadFolder: user.defaultUploadFolder || '',
        // USER-LEVEL PAYMENT COMMISSION — only active CLIENT recipients can be
        // stored, and the names are returned so the Users UI can show the
        // assigned recipients and percentages immediately after saving.
        commissionRecipients: (user.commissionRecipients || [])
          .filter((r) => r.userId)
          .map((r) => ({
            userId: r.userId?._id ? r.userId._id.toString() : String(r.userId),
            name: r.userId?.profile?.name || '',
            identifier: r.userId?.identifier || '',
            percentage: Number(r.percentage) || 0,
          })),
        commissionRecipientsUpdatedAt: user.commissionRecipientsUpdatedAt || null,
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        lastActivityAt: user.lastActivityAt,
      },
      stats: {
        walletBalance: (wallet?.walletCredits || 0) + (wallet?.subscriptionCredits || 0),
        activeTasks,
        completedTasks,
        pendingTasks,
        totalTasks,
        purchasedPlans,
        responseCount: responses[0]?.total || 0,
      },
    });
  } catch (err) {
    console.error('Failed to get user detail:', err);
    return res.status(500).json({ error: 'Failed to get user detail' });
  }
});

// PATCH /admin/users/:userId - Update user
router.patch('/users/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const { identifier, status, name, phone, photoUrl, company, designation, timezone, language, preferences, defaultUploadFolder } = req.body || {};

    const user = await User.findById(userId).exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Update fields
    if (identifier !== undefined) user.identifier = identifier.trim();
    if (status !== undefined && ['ACTIVE', 'SUSPENDED', 'DISABLED'].includes(status)) {
      user.status = status;
    }
    if (name !== undefined) user.profile.name = name.trim();
    if (phone !== undefined) user.profile.phone = phone.trim();
    if (photoUrl !== undefined) user.profile.photoUrl = photoUrl || null;
    if (company !== undefined) user.profile.company = company.trim();
    if (designation !== undefined) user.profile.designation = designation.trim();
    if (timezone !== undefined) user.profile.timezone = timezone;
    if (language !== undefined) user.profile.language = language;

    if (preferences) {
      if (preferences.emailNotifications !== undefined) user.preferences.emailNotifications = preferences.emailNotifications;
      if (preferences.inAppNotifications !== undefined) user.preferences.inAppNotifications = preferences.inAppNotifications;
      if (preferences.marketingEmails !== undefined) user.preferences.marketingEmails = preferences.marketingEmails;
    }

    // Default upload folder (Phase 4B+)
    if (defaultUploadFolder !== undefined) {
      user.defaultUploadFolder = defaultUploadFolder.trim();
    }

    await user.save();

    return res.status(200).json({
      success: true,
      user: {
        id: user._id.toString(),
        identifier: user.identifier,
        role: user.role,
        status: user.status,
        profile: user.profile,
        preferences: user.preferences,
        defaultUploadFolder: user.defaultUploadFolder || '',
      },
    });
  } catch (err) {
    console.error('Failed to update user:', err);
    return res.status(500).json({ error: 'Failed to update user' });
  }
});

// PUT /admin/users/:userId/commission-recipients — User-level payment commission
// assignment. This is the ONLY assignment entry point (Admin → Users → Edit
// User); the Employees/Designation mechanisms are intentionally NOT used.
// Recipients are existing ACTIVE CLIENT users keyed by User._id. The paying
// client can never be their own recipient, so payment commission can never
// reach the payer's own Earnings.
router.put('/users/:userId/commission-recipients', async (req, res) => {
  try {
    // SECURITY: only the main admin manages commission assignment
    const caller = await User.findById(req.user.id).populate('customRole');
    if (!caller || caller.customRole) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    const { userId } = req.params;
    const { recipients } = req.body || {};

    if (!Array.isArray(recipients)) {
      return res.status(400).json({ error: 'recipients must be an array' });
    }
    if (recipients.length > 20) {
      return res.status(400).json({ error: 'At most 20 commission recipients are allowed' });
    }

    const client = await User.findById(userId).exec();
    if (!client) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (client.role !== ROLES.CLIENT) {
      return res.status(400).json({ error: 'Commission recipients can only be assigned to CLIENT users' });
    }

    const seen = new Set();
    const normalized = [];
    let totalPercentage = 0;

    for (const entry of recipients) {
      const recipientId = String(entry?.userId || '').trim();
      const percentage = Number(entry?.percentage);

      if (!mongoose.Types.ObjectId.isValid(recipientId)) {
        return res.status(400).json({ error: 'Invalid commission recipient' });
      }
      if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) {
        return res.status(400).json({ error: 'Each commission percentage must be greater than 0 and at most 100' });
      }
      if (recipientId === String(client._id)) {
        return res.status(400).json({ error: 'A client cannot be their own commission recipient' });
      }
      if (seen.has(recipientId)) {
        return res.status(400).json({ error: 'Duplicate commission recipient' });
      }

      seen.add(recipientId);
      totalPercentage += percentage;
      normalized.push({ userId: recipientId, percentage });
    }

    if (totalPercentage > 100) {
      return res.status(400).json({ error: 'Total commission percentage cannot exceed 100' });
    }

    if (normalized.length > 0) {
      const eligibleUsers = await User.find({
        _id: { $in: normalized.map((r) => r.userId) },
        role: ROLES.CLIENT,
        status: 'ACTIVE',
        isDeleted: { $ne: true },
      }).select('_id').lean();

      if (eligibleUsers.length !== normalized.length) {
        return res.status(400).json({ error: 'One or more commission recipients are not eligible active users' });
      }
    }

    client.commissionRecipients = normalized;
    client.commissionRecipientsUpdatedAt = new Date();
    client.commissionRecipientsUpdatedBy = req.user.id;
    await client.save();

    await client.populate('commissionRecipients.userId', 'identifier profile.name');

    return res.status(200).json({
      success: true,
      commissionRecipients: (client.commissionRecipients || [])
        .filter((r) => r.userId)
        .map((r) => ({
          userId: r.userId?._id ? r.userId._id.toString() : String(r.userId),
          name: r.userId?.profile?.name || '',
          identifier: r.userId?.identifier || '',
          percentage: Number(r.percentage) || 0,
        })),
    });
  } catch (err) {
    console.error('Failed to update commission recipients:', err);
    return res.status(500).json({ error: 'Failed to update commission recipients' });
  }
});

// POST /admin/users/:userId/suspend - Suspend user
router.post('/users/:userId/suspend', async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId).exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.role === ROLES.ADMIN) {
      return res.status(403).json({ error: 'Cannot suspend admin users' });
    }

    user.status = 'SUSPENDED';
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'User suspended successfully',
      user: {
        id: user._id.toString(),
        identifier: user.identifier,
        status: user.status,
      },
    });
  } catch (err) {
    console.error('Failed to suspend user:', err);
    return res.status(500).json({ error: 'Failed to suspend user' });
  }
});

// POST /admin/users/:userId/activate - Activate user
router.post('/users/:userId/activate', async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId).exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    user.status = 'ACTIVE';
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'User activated successfully',
      user: {
        id: user._id.toString(),
        identifier: user.identifier,
        status: user.status,
      },
    });
  } catch (err) {
    console.error('Failed to activate user:', err);
    return res.status(500).json({ error: 'Failed to activate user' });
  }
});

// POST /admin/users/:userId/reset-password - Reset user password
router.post('/users/:userId/reset-password', async (req, res) => {
  try {
    const { userId } = req.params;
    const { newPassword } = req.body;

    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const user = await User.findById(userId).exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Only block main admin (role=ADMIN without customRole)
    // Allow reset for managers (role=ADMIN with customRole)
    if (user.role === ROLES.ADMIN && !user.customRole) {
      return res.status(403).json({ error: 'Cannot reset main admin password' });
    }

    // Hash the new password using password service
    const { hashPassword } = require('../services/passwordService');
    const passwordHash = await hashPassword(newPassword);
    user.passwordHash = passwordHash;
    
    // Update last password change timestamp
    user.lastPasswordChangeAt = new Date();
    
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Password reset successfully',
    });
  } catch (err) {
    console.error('Failed to reset user password:', err);
    return res.status(500).json({ error: 'Failed to reset password' });
  }
});

// DELETE /admin/users/:userId - Soft delete user with email re-use capability
router.delete('/users/:userId', async (req, res) => {
  try {
    // SECURITY: Only main admin can delete users
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { userId } = req.params;

    const user = await User.findById(userId).exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Only block main admin deletion (role=ADMIN without customRole)
    // Allow delete for managers (role=ADMIN with customRole)
    if (user.role === ROLES.ADMIN && !user.customRole) {
      return res.status(403).json({ error: 'Cannot delete main admin user' });
    }

    // Soft delete with email re-use capability
    // Store original identifier for potential recovery, and change identifier to prevent conflicts
    user.originalIdentifier = user.identifier;  // Keep for reference
    user.identifier = `deleted_${Date.now()}_${user.identifier}`; // Change to allow re-registration
    user.isDeleted = true;
    user.deletedAt = new Date();
    user.status = 'DISABLED';
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'User deleted successfully',
    });
  } catch (err) {
    console.error('Failed to delete user:', err);
    return res.status(500).json({ error: 'Failed to delete user' });
  }
});

// GET /admin/users/:userId/tasks - Get user's tasks
router.get('/users/:userId/tasks', async (req, res) => {
  try {
    const { userId } = req.params;
    const { page = 1, limit = 20, status } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    let filter = { clientId: userId, isListedInPlans: { $ne: true } };
    if (status) filter.status = status;

    const tasks = await Task.find(filter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .exec();

    const total = await Task.countDocuments(filter).exec();

    return res.status(200).json({
      tasks: tasks.map(t => ({
        id: t._id.toString(),
        title: t.title,
        status: t.status,
        progress: t.progress,
        creditCost: t.creditCost,
        createdAt: t.createdAt,
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error('Failed to get user tasks:', err);
    return res.status(500).json({ error: 'Failed to get user tasks' });
  }
});

// GET /admin/users/:userId/wallet - Get user's wallet history
router.get('/users/:userId/wallet', async (req, res) => {
  try {
    const { userId } = req.params;
    const { page = 1, limit = 20 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const wallet = await Wallet.findOne({ clientId: userId }).exec();
    if (!wallet) {
      return res.status(200).json({
        balance: 0,
        transactions: [],
        pagination: { page: 1, limit: 20, total: 0, totalPages: 0 },
      });
    }

    // Build query filter
    const queryFilter = { walletId: wallet._id };

    // Optional date filtering
    if (req.query.dateFrom || req.query.dateTo) {
      queryFilter.createdAt = {};
      if (req.query.dateFrom) {
        queryFilter.createdAt.$gte = new Date(req.query.dateFrom);
      }
      if (req.query.dateTo) {
        const endDate = new Date(req.query.dateTo);
        endDate.setHours(23, 59, 59, 999);
        queryFilter.createdAt.$lte = endDate;
      }
    }

    const transactions = await WalletTransaction.find(queryFilter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .exec();

    const total = await WalletTransaction.countDocuments(queryFilter).exec();

    return res.status(200).json({
      balance: (wallet.walletCredits || 0) + (wallet.subscriptionCredits || 0),
      transactions: transactions.map(t => ({
        id: t._id.toString(),
        type: t.type,
        amount: t.amount,
        credits: t.credits || 0,
        creditDelta: computeCreditDelta(t),
        description: t.description,
        createdAt: t.createdAt,
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error('Failed to get user wallet:', err);
    return res.status(500).json({ error: 'Failed to get user wallet' });
  }
});

// POST /admin/users/:userId/wallet - Add/deduct wallet
router.post('/users/:userId/wallet', async (req, res) => {
  try {
    const { userId } = req.params;
    const { amount, description, type } = req.body || {};

    if (!amount || typeof amount !== 'number') {
      return res.status(400).json({ error: 'Amount is required and must be a number' });
    }

    if (!type || !['ADD', 'DEDUCT'].includes(type)) {
      return res.status(400).json({ error: 'Type must be ADD or DEDUCT' });
    }

    const user = await User.findById(userId).exec();
    if (!user || user.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    let wallet = await Wallet.findOne({ clientId: userId }).exec();
    if (!wallet) {
      wallet = await Wallet.create({ clientId: userId, balance: 0 });
    }

    const absAmount = Math.abs(amount);
    const actualAmount = type === 'DEDUCT' ? -absAmount : absAmount;

    if (type === 'DEDUCT') {
      const totalAvailable = wallet.walletCredits + (wallet.subscriptionCredits || 0);
      if (totalAvailable < absAmount) {
        return res.status(400).json({ error: 'Insufficient balance' });
      }
      // Hybrid deduction: walletCredits first, then subscriptionCredits
      let remaining = absAmount;
      const fromWallet = Math.min(wallet.walletCredits, remaining);
      wallet.walletCredits -= fromWallet;
      remaining -= fromWallet;
      if (remaining > 0) {
        wallet.subscriptionCredits = Math.max(0, (wallet.subscriptionCredits || 0) - remaining);
      }
    } else {
      wallet.walletCredits += absAmount;
    }
    // Sync legacy balance for backward compatibility
    wallet.balance = wallet.walletCredits + (wallet.subscriptionCredits || 0);
    await wallet.save();

    // Create transaction record
    await WalletTransaction.create({
      walletId: wallet._id,
      type: type === 'ADD' ? TRANSACTION_TYPES.MANUAL_CREDIT : TRANSACTION_TYPES.MANUAL_DEBIT,
      amount: actualAmount,
      description: description || `Admin ${type.toLowerCase()} credits`,
    });

    return res.status(200).json({
      success: true,
      message: `Credits ${type.toLowerCase()}ed successfully`,
      newBalance: wallet.balance,
    });
  } catch (err) {
    console.error('Failed to modify wallet:', err);
    return res.status(500).json({ error: 'Failed to modify wallet' });
  }
});

// GET /admin/users/:userId/responses - Get user's notice responses
router.get('/users/:userId/responses', async (req, res) => {
  try {
    const { userId } = req.params;
    const mongoose = require('mongoose');

    const responses = await Notice.aggregate([
      { $unwind: '$responses' },
      { $match: { 'responses.clientId': new mongoose.Types.ObjectId(userId) } },
      { $sort: { 'responses.respondedAt': -1 } },
      { $limit: 50 },
      { $project: { title: 1, type: 1, responses: 1, createdAt: 1 } }
    ]);

    return res.status(200).json({
      responses: responses.map(r => ({
        noticeId: r._id.toString(),
        noticeTitle: r.title,
        noticeType: r.type,
        responseType: r.responses.responseType,
        value: r.responses.value,
        respondedAt: r.responses.respondedAt,
      })),
    });
  } catch (err) {
    console.error('Failed to get user responses:', err);
    return res.status(500).json({ error: 'Failed to get user responses' });
  }
});

// GET /admin/users/:userId/purchases - Get user's purchased plans
router.get('/users/:userId/purchases', async (req, res) => {
  try {
    const { userId } = req.params;
    const { page = 1, limit = 20 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const purchases = await Task.find({ clientId: userId, planId: { $ne: null }, isListedInPlans: { $ne: true } })
      .populate('planId', 'title featureImage offerPrice originalPrice')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .exec();

    const total = await Task.countDocuments({ clientId: userId, planId: { $ne: null }, isListedInPlans: { $ne: true } }).exec();

    return res.status(200).json({
      purchases: purchases.map(p => ({
        taskId: p._id.toString(),
        planId: p.planId?._id?.toString(),
        planTitle: p.planId?.title || p.title,
        planImage: p.planId?.featureImage,
        status: p.status,
        purchasePrice: p.creditCost,
        purchasedAt: p.createdAt,
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error('Failed to get user purchases:', err);
    return res.status(500).json({ error: 'Failed to get user purchases' });
  }
});

// POST /admin/users/:userId/notice - Send notice to specific user
router.post('/users/:userId/notice', async (req, res) => {
  try {
    const { userId } = req.params;
    const { title, content, type, priority, responseRequired, responseType } = req.body || {};

    if (!title || !content) {
      return res.status(400).json({ error: 'Title and content are required' });
    }

    const user = await User.findById(userId).exec();
    if (!user || user.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const notice = await Notice.create({
      title: title.trim(),
      content: content.trim(),
      type: type || 'NOTICE',
      priority: priority || 'NORMAL',
      targetType: 'SELECTED',
      targetClients: [userId],
      responseRequired: responseRequired || false,
      responseType: responseType || 'NONE',
      isActive: true,
    });

    // --- Notification Hook: Notify client about new notice ---
    try {
      await createNotification({
        recipientId: userId,
        type: NOTIFICATION_TYPES.NEW_NOTICE,
        title: 'New Announcement',
        message: `${title.trim().substring(0, 100)}${title.length > 100 ? '...' : ''}`,
        relatedEntity: {
          entityType: ENTITY_TYPES.NOTICE,
          entityId: notice._id,
        },
        notifyByEmail: true, // Email trigger for important event
      });
      console.log(`[NEW_NOTICE] Notification sent to client ${userId}`);
    } catch (notifErr) {
      console.error('[NEW_NOTICE] Notification error (non-fatal):', notifErr.message);
    }

    return res.status(201).json({
      success: true,
      notice: {
        id: notice._id.toString(),
        title: notice.title,
        type: notice.type,
        createdAt: notice.createdAt,
      },
    });
  } catch (err) {
    console.error('Failed to send notice:', err);
    return res.status(500).json({ error: 'Failed to send notice' });
  }
});

// POST /admin/users/:userId/assign-plan - Assign plan to user
router.post('/users/:userId/assign-plan', async (req, res) => {
  try {
    const { userId } = req.params;
    const { planId, creditCost } = req.body || {};

    if (!planId) {
      return res.status(400).json({ error: 'Plan ID is required' });
    }

    const user = await User.findById(userId).exec();
    if (!user || user.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const plan = await Task.findById(planId).exec();
    if (!plan || !plan.isListedInPlans) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    // Create task from plan without deducting wallet (admin assigned)
    const task = await Task.create({
      title: plan.title,
      description: stripHtmlTags(plan.description),
      clientId: userId,
      creditCost: creditCost || plan.creditCost,
      status: TASK_STATUS.ACTIVE,
      priority: plan.priority,
      progressMode: plan.progressMode,
      progress: 0,
      planId: plan._id,
      isListedInPlans: false,
      featureImage: plan.featureImage,
      planMedia: plan.planMedia,
    });

    return res.status(201).json({
      success: true,
      message: 'Plan assigned successfully',
      task: {
        id: task._id.toString(),
        title: task.title,
        status: task.status,
      },
    });
  } catch (err) {
    console.error('Failed to assign plan:', err);
    return res.status(500).json({ error: 'Failed to assign plan' });
  }
});

// POST /admin/users/:userId/create-task - Create task for user
router.post('/users/:userId/create-task', async (req, res) => {
  try {
    const { userId } = req.params;
    const { title, description, creditCost, priority, startDate, endDate, progressMode } = req.body || {};

    if (!title) {
      return res.status(400).json({ error: 'Title is required' });
    }

    const user = await User.findById(userId).exec();
    if (!user || user.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const task = await Task.create({
      title: title.trim(),
      description: description || '',
      clientId: userId,
      creditCost: creditCost || 0,
      status: TASK_STATUS.ACTIVE,
      priority: priority || 'NORMAL',
      progressMode: progressMode || 'PERCENTAGE',
      progress: 0,
      startDate: startDate || new Date(),
      endDate: endDate || null,
      isListedInPlans: false,
    });

    return res.status(201).json({
      success: true,
      message: 'Task created successfully',
      task: {
        id: task._id.toString(),
        title: task.title,
        status: task.status,
      },
    });
  } catch (err) {
    console.error('Failed to create task:', err);
    return res.status(500).json({ error: 'Failed to create task' });
  }
});

// GET /admin/users - Get all users with pagination and filters
router.get('/users', async (req, res) => {
  try {
    const { page = 1, limit = 20, search, status, sort = 'createdAt', order = 'desc' } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const filter = { role: ROLES.CLIENT, isDeleted: { $ne: true } };
    if (status) filter.status = status;
    if (search) {
      filter.$or = [
        { identifier: { $regex: search, $options: 'i' } },
        { 'profile.name': { $regex: search, $options: 'i' } },
      ];
    }

    const sortObj = {};
    sortObj[sort] = order === 'asc' ? 1 : -1;

    const users = await User.find(filter)
      .select('identifier profile status createdAt lastActivityAt')
      .sort(sortObj)
      .skip(skip)
      .limit(parseInt(limit))
      .exec();

    const total = await User.countDocuments(filter).exec();

    // Get wallet balances and task counts
    const userIds = users.map(u => u._id);
    const wallets = await Wallet.find({ clientId: { $in: userIds } }).exec();
    const walletMap = {};
    wallets.forEach(w => { walletMap[w.clientId.toString()] = (w.walletCredits || 0) + (w.subscriptionCredits || 0); });

    const taskCounts = await Task.aggregate([
      { $match: { clientId: { $in: userIds }, isListedInPlans: { $ne: true } } },
      { $group: {
        _id: '$clientId',
        total: { $sum: 1 },
        active: { $sum: { $cond: [{ $eq: ['$status', TASK_STATUS.ACTIVE] }, 1, 0] } },
      }},
    ]);
    const taskMap = {};
    taskCounts.forEach(t => { taskMap[t._id.toString()] = { total: t.total, active: t.active }; });

    return res.status(200).json({
      users: users.map(u => ({
        id: u._id.toString(),
        identifier: u.identifier,
        name: u.profile?.name || '',
        avatarUrl: u.profile?.avatarUrl || null,
        status: u.status,
        walletBalance: walletMap[u._id.toString()] || 0,
        activeTasks: taskMap[u._id.toString()]?.active || 0,
        totalTasks: taskMap[u._id.toString()]?.total || 0,
        createdAt: u.createdAt,
        lastActivityAt: u.lastActivityAt,
      })),
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error('Failed to get users:', err);
    return res.status(500).json({ error: 'Failed to get users' });
  }
});

// POST /admin/users/:userId/suspend - Suspend user
router.post('/users/:userId/suspend', async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId).exec();
    if (!user || user.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    user.status = 'SUSPENDED';
    user.lastActivityAt = new Date();
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'User suspended successfully',
      user: {
        id: user._id.toString(),
        status: user.status,
      },
    });
  } catch (err) {
    console.error('Failed to suspend user:', err);
    return res.status(500).json({ error: 'Failed to suspend user' });
  }
});

// POST /admin/users/:userId/activate - Activate user
router.post('/users/:userId/activate', async (req, res) => {
  try {
    const { userId } = req.params;

    const user = await User.findById(userId).exec();
    if (!user || user.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    user.status = 'ACTIVE';
    user.lastActivityAt = new Date();
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'User activated successfully',
      user: {
        id: user._id.toString(),
        status: user.status,
      },
    });
  } catch (err) {
    console.error('Failed to activate user:', err);
    return res.status(500).json({ error: 'Failed to activate user' });
  }
});

// NOTE: DELETE /admin/users/:userId is defined earlier (line ~2712) with email re-use capability
// Duplicate route removed to prevent confusion

// POST /admin/users/:userId/wallet - Modify wallet balance
router.post('/users/:userId/wallet', async (req, res) => {
  try {
    const { userId } = req.params;
    const { type, amount, description } = req.body || {};

    if (!type || !['ADD', 'DEDUCT'].includes(type)) {
      return res.status(400).json({ error: 'Valid type (ADD or DEDUCT) is required' });
    }

    if (!amount || isNaN(parseFloat(amount)) || parseFloat(amount) <= 0) {
      return res.status(400).json({ error: 'Valid positive amount is required' });
    }

    const user = await User.findById(userId).exec();
    if (!user || user.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }

    let wallet = await Wallet.findOne({ clientId: userId }).exec();
    if (!wallet) {
      wallet = await Wallet.create({ clientId: userId, balance: 0 });
    }

    const absAmount = parseFloat(amount);
    const adjustmentAmount = type === 'ADD' ? absAmount : -absAmount;

    if (type === 'DEDUCT') {
      const totalAvailable = wallet.walletCredits + (wallet.subscriptionCredits || 0);
      if (totalAvailable < absAmount) {
        return res.status(400).json({ error: 'Insufficient balance' });
      }
      // Hybrid deduction: walletCredits first, then subscriptionCredits
      let remaining = absAmount;
      const fromWallet = Math.min(wallet.walletCredits, remaining);
      wallet.walletCredits -= fromWallet;
      remaining -= fromWallet;
      if (remaining > 0) {
        wallet.subscriptionCredits = Math.max(0, (wallet.subscriptionCredits || 0) - remaining);
      }
    } else {
      wallet.walletCredits += absAmount;
    }
    // Sync legacy balance for backward compatibility
    wallet.balance = wallet.walletCredits + (wallet.subscriptionCredits || 0);
    await wallet.save();

    await WalletTransaction.create({
      walletId: wallet._id,
      type: TRANSACTION_TYPES.ADMIN_ADJUSTMENT,
      amount: adjustmentAmount,
      description: description || `Admin ${type.toLowerCase()} credits`,
      referenceId: null,
    });

    return res.status(200).json({
      success: true,
      message: 'Wallet updated successfully',
      balance: (wallet.walletCredits || 0) + (wallet.subscriptionCredits || 0),
    });
  } catch (err) {
    console.error('Failed to update wallet:', err);
    return res.status(500).json({ error: 'Failed to update wallet' });
  }
});

// GET /admin/profile - Get admin's own profile
router.get('/profile', async (req, res) => {
  try {
    const adminId = req.user.id;

    const user = await User.findById(adminId).select('-passwordHash').exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Get stats
    const totalUsers = await User.countDocuments({ role: ROLES.CLIENT, isDeleted: { $ne: true } }).exec();
    const activeUsers = await User.countDocuments({ role: ROLES.CLIENT, status: 'ACTIVE', isDeleted: { $ne: true } }).exec();
    const totalTasks = await Task.countDocuments({ isListedInPlans: { $ne: true } }).exec();
    const totalPlans = await Task.countDocuments({ isListedInPlans: true }).exec();

    return res.status(200).json({
      profile: {
        id: user._id.toString(),
        identifier: user.identifier,
        role: user.role,
        status: user.status,
        name: user.profile?.name || '',
        phone: user.profile?.phone || '',
        photoUrl: user.profile?.photoUrl || null,
        avatarUrl: user.profile?.avatarUrl || null,
        company: user.profile?.company || '',
        designation: user.profile?.designation || '',
        timezone: user.profile?.timezone || 'UTC',
        language: user.profile?.language || 'en',
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        // Branding
        appName: user.branding?.appName || 'Go Viral Ads',
        logoUrl: user.branding?.logoUrl || '',
        tagline: user.branding?.tagline || '',
        accentColor: user.branding?.accentColor || '#6366f1',
        secondaryColor: user.branding?.secondaryColor || '#22c55e',
      },
      stats: {
        totalUsers,
        activeUsers,
        totalTasks,
        totalPlans,
      },
    });
  } catch (err) {
    console.error('Failed to get admin profile:', err);
    return res.status(500).json({ error: 'Failed to get admin profile' });
  }
});

// PATCH /admin/profile - Update admin's own profile
router.patch('/profile', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { 
      name, phone, photoUrl, avatarUrl, company, designation, timezone, language,
      appName, logoUrl, tagline, accentColor, secondaryColor
    } = req.body || {};

    const user = await User.findById(adminId).exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Profile fields
    if (name !== undefined) user.profile.name = name.trim();
    if (phone !== undefined) user.profile.phone = phone.trim();
    if (photoUrl !== undefined) user.profile.photoUrl = photoUrl || null;
    if (avatarUrl !== undefined) user.profile.avatarUrl = avatarUrl || null;
    if (company !== undefined) user.profile.company = company.trim();
    if (designation !== undefined) user.profile.designation = designation.trim();
    if (timezone !== undefined) user.profile.timezone = timezone;
    if (language !== undefined) user.profile.language = language;

    // Branding fields (admin only)
    if (!user.branding) user.branding = {};
    if (appName !== undefined) user.branding.appName = appName.trim();
    if (logoUrl !== undefined) user.branding.logoUrl = logoUrl || '';
    if (tagline !== undefined) user.branding.tagline = tagline.trim();
    if (accentColor !== undefined) user.branding.accentColor = accentColor;
    if (secondaryColor !== undefined) user.branding.secondaryColor = secondaryColor;

    user.lastActivityAt = new Date();
    await user.save();

    return res.status(200).json({
      success: true,
      profile: {
        id: user._id.toString(),
        identifier: user.identifier,
        name: user.profile?.name || '',
        phone: user.profile?.phone || '',
        photoUrl: user.profile?.photoUrl || null,
        avatarUrl: user.profile?.avatarUrl || null,
        company: user.profile?.company || '',
        designation: user.profile?.designation || '',
        timezone: user.profile?.timezone || 'UTC',
        language: user.profile?.language || 'en',
        appName: user.branding?.appName || 'Go Viral Ads',
        logoUrl: user.branding?.logoUrl || '',
        tagline: user.branding?.tagline || '',
        accentColor: user.branding?.accentColor || '#6366f1',
        secondaryColor: user.branding?.secondaryColor || '#22c55e',
      },
    });
  } catch (err) {
    console.error('Failed to update admin profile:', err);
    return res.status(500).json({ error: 'Failed to update admin profile' });
  }
});

// POST /admin/profile/change-password - Change admin password
router.post('/profile/change-password', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current and new password are required' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    const user = await User.findById(adminId).exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Verify current password
    const isValid = await verifyPassword(currentPassword, user.passwordHash);
    if (!isValid) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    // Hash and update new password
    user.passwordHash = await hashPassword(newPassword);
    user.lastActivityAt = new Date();
    await user.save();

    return res.status(200).json({ success: true, message: 'Password changed successfully' });
  } catch (err) {
    console.error('Failed to change password:', err);
    return res.status(500).json({ error: 'Failed to change password' });
  }
});

// ========== LEGAL PAGES MANAGEMENT ==========

// Get all legal pages
router.get('/legal-pages', async (req, res) => {
  try {
    const pages = await LegalPage.find().sort({ slug: 1 });
    return res.status(200).json({
      pages: pages.map(p => ({
        id: p._id.toString(),
        slug: p.slug,
        title: p.title,
        content: p.content,
        isPublished: p.isPublished,
        lastUpdated: p.lastUpdated,
        metaDescription: p.metaDescription,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch legal pages' });
  }
});

// Get single legal page
router.get('/legal-pages/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    const page = await LegalPage.findOne({ slug });
    
    if (!page) {
      return res.status(404).json({ error: 'Page not found' });
    }
    
    return res.status(200).json({
      id: page._id.toString(),
      slug: page.slug,
      title: page.title,
      content: page.content,
      isPublished: page.isPublished,
      lastUpdated: page.lastUpdated,
      metaDescription: page.metaDescription,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch legal page' });
  }
});

// ===============================
// SUPPORT TICKETS (ADMIN)
// ===============================
const Ticket = require('../models/Ticket');

// Get all tickets
router.get('/tickets', async (req, res) => {
  try {
    const { status, priority, category } = req.query;

    const filter = {};
    if (status) filter.status = status;
    if (priority) filter.priority = priority;
    // Plan Support (PLAN_INQUIRY) conversations live in their own dedicated
    // /admin/plan-inquiries feed. Keep them out of the generic ticket list unless
    // that category is explicitly requested, so the two never mix.
    if (category) filter.category = category;
    else filter.category = { $ne: 'PLAN_INQUIRY' };

    const tickets = await Ticket.find(filter)
      .populate('clientId', 'identifier profile.name')
      .sort({ updatedAt: -1 })
      .select('-messages')
      .exec();

    return res.status(200).json({
      tickets: tickets.map(t => ({
        id: t._id.toString(),
        ticketNumber: t.ticketNumber,
        subject: t.subject,
        category: t.category,
        priority: t.priority,
        status: t.status,
        client: {
          id: t.clientId._id.toString(),
          identifier: t.clientId.identifier,
          name: t.clientId.profile?.name || t.clientId.identifier,
        },
        lastReplyAt: t.lastReplyAt,
        lastReplyBy: t.lastReplyBy,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get tickets' });
  }
});

// Get single ticket with messages
router.get('/tickets/:ticketId', async (req, res) => {
  try {
    const { ticketId } = req.params;

    const ticket = await Ticket.findById(ticketId)
      .populate('clientId', 'identifier profile.name')
      .populate('relatedTaskId', 'title')
      .populate('assignedTo', 'identifier')
      .exec();

    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    return res.status(200).json({
      ticket: {
        id: ticket._id.toString(),
        ticketNumber: ticket.ticketNumber,
        subject: ticket.subject,
        category: ticket.category,
        priority: ticket.priority,
        status: ticket.status,
        client: {
          id: ticket.clientId._id.toString(),
          identifier: ticket.clientId.identifier,
          name: ticket.clientId.profile?.name || ticket.clientId.identifier,
        },
        relatedTask: ticket.relatedTaskId ? {
          id: ticket.relatedTaskId._id.toString(),
          title: ticket.relatedTaskId.title,
        } : null,
        assignedTo: ticket.assignedTo ? {
          id: ticket.assignedTo._id.toString(),
          identifier: ticket.assignedTo.identifier,
        } : null,
        messages: ticket.messages.map(m => ({
          id: m._id.toString(),
          senderRole: m.senderRole,
          message: m.message,
          createdAt: m.createdAt,
        })),
        createdAt: ticket.createdAt,
        updatedAt: ticket.updatedAt,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get ticket' });
  }
});

// Admin reply to ticket
router.post('/tickets/:ticketId/reply', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { ticketId } = req.params;
    const { message, attachments } = req.body;

    // Allow empty message if there are attachments
    if ((!message || message.trim().length === 0) && (!attachments || attachments.length === 0)) {
      return res.status(400).json({ error: 'Message or attachment is required' });
    }

    // Validate attachments (URLs only, max 5)
    if (attachments && attachments.length > 0) {
      if (attachments.length > 5) {
        return res.status(400).json({ error: 'Maximum 5 attachments allowed' });
      }
      for (const att of attachments) {
        if (typeof att !== 'string' || !att.startsWith('http')) {
          return res.status(400).json({ error: 'Attachments must be valid URLs' });
        }
      }
    }

    const ticket = await Ticket.findById(ticketId);

    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    ticket.messages.push({
      senderId: adminId,
      senderRole: 'ADMIN',
      message: (message || '').trim() || (attachments?.length ? '[Image]' : ''),
      attachments: attachments || [],
    });
    ticket.lastReplyAt = new Date();
    ticket.lastReplyBy = 'ADMIN';
    if (ticket.status === 'OPEN') {
      ticket.status = 'IN_PROGRESS';
    }

    await ticket.save();

    // Create notification for client
    try {
      await createNotification({
        recipientId: ticket.clientId,
        type: NOTIFICATION_TYPES.TICKET_REPLIED,
        title: 'Support Ticket Reply',
        message: `Admin replied to your ticket: ${ticket.subject}`,
        relatedEntity: {
          entityType: 'TICKET',
          entityId: ticket._id,
        },
        notifyByPush: true,
      });
    } catch (err) {
      // Silent fail for notification
    }

    // Send email to client
    try {
      const reminderScheduler = require('../services/reminderScheduler');
      await reminderScheduler.sendTicketReplyEmail(ticket, message.trim(), 'CLIENT');
    } catch (err) {
      // Silent fail for email
    }

    return res.status(200).json({
      success: true,
      message: 'Reply added successfully',
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to add reply' });
  }
});

// Update ticket status
router.patch('/tickets/:ticketId/status', async (req, res) => {
  try {
    const { ticketId } = req.params;
    const { status, priority } = req.body;

    const ticket = await Ticket.findById(ticketId);

    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    const validStatuses = ['OPEN', 'IN_PROGRESS', 'AWAITING_CLIENT', 'RESOLVED', 'CLOSED'];
    const validPriorities = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];

    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    if (priority && !validPriorities.includes(priority)) {
      return res.status(400).json({ error: 'Invalid priority' });
    }

    if (status) ticket.status = status;
    if (priority) ticket.priority = priority;
    if (status === 'RESOLVED') ticket.resolvedAt = new Date();
    if (status === 'CLOSED') ticket.closedAt = new Date();

    await ticket.save();

    // --- Notification Hook (HIGH PRIORITY FIX) ---
    if (status) {
      try {
        await createNotification({
          recipientId: ticket.clientId,
          type: NOTIFICATION_TYPES.TICKET_STATUS_CHANGED,
          title: 'Ticket Status Updated',
          message: `Your ticket #${ticket.ticketNumber} status changed to: ${status}`,
          relatedEntity: {
            entityType: 'TICKET',
            entityId: ticket._id,
          },
          notifyByPush: true,
        });
        console.log('[NOTIFICATION] Ticket status change notification sent to client');
      } catch (notifErr) {
        console.error('[NOTIFICATION] Failed to notify client of ticket status change:', notifErr.message);
      }
    }
    // ------------------------------------

    return res.status(200).json({
      success: true,
      ticket: {
        id: ticket._id.toString(),
        status: ticket.status,
        priority: ticket.priority,
      },
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update ticket' });
  }
});

// Get ticket stats
router.get('/tickets-stats', async (req, res) => {
  try {
    const stats = await Ticket.aggregate([
      {
        $group: {
          _id: '$status',
          count: { $sum: 1 },
        },
      },
    ]);

    const result = {
      total: 0,
      open: 0,
      inProgress: 0,
      awaitingClient: 0,
      resolved: 0,
      closed: 0,
    };

    stats.forEach(s => {
      result.total += s.count;
      switch (s._id) {
        case 'OPEN': result.open = s.count; break;
        case 'IN_PROGRESS': result.inProgress = s.count; break;
        case 'AWAITING_CLIENT': result.awaitingClient = s.count; break;
        case 'RESOLVED': result.resolved = s.count; break;
        case 'CLOSED': result.closed = s.count; break;
      }
    });

    return res.status(200).json(result);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get ticket stats' });
  }
});

// =============================================
// PLAN SUPPORT (dedicated PlanInquiry conversations)
// =============================================
// Plan Support conversations are PlanInquiry documents — a dedicated collection
// that is completely separate from BOTH the Ticket system and task-embedded Task
// Support chat. These endpoints never read or write Tickets or Task.messages, so
// the Plan Support and Task Support feeds can never mix. Admin identity comes from
// the authenticated context (authenticateJWT + requireAdmin applied at the router
// level, req.user.id); the client identity lives on the inquiry document and is
// never trusted from the request body, so cross-client access is impossible.
const { PlanInquiry } = require('../models/PlanInquiry');

const PLAN_INQUIRY_STATUSES = ['OPEN', 'IN_PROGRESS', 'AWAITING_CLIENT', 'RESOLVED', 'CLOSED'];

// List all plan-inquiry conversations (client, plan, latest message, message
// count, last activity, unread flag, status). A single aggregation with $lookup
// for the client and plan avoids N+1 queries, and $size/$arrayElemAt give the
// message count and latest message without loading every thread into memory.
router.get('/plan-inquiries', async (req, res) => {
  try {
    const { status } = req.query;
    const match = {};
    if (status && PLAN_INQUIRY_STATUSES.includes(status)) match.status = status;

    const rows = await PlanInquiry.aggregate([
      { $match: match },
      { $sort: { lastMessageAt: -1, updatedAt: -1 } },
      { $lookup: { from: 'users', localField: 'clientId', foreignField: '_id', as: 'clientArr' } },
      { $unwind: { path: '$clientArr', preserveNullAndEmptyArrays: true } },
      { $lookup: { from: 'tasks', localField: 'planId', foreignField: '_id', as: 'planArr' } },
      { $unwind: { path: '$planArr', preserveNullAndEmptyArrays: true } },
      { $project: {
          status: 1,
          lastMessageAt: 1,
          createdAt: 1,
          updatedAt: 1,
          convertedOrderId: 1,
          convertedTaskId: 1,
          messageCount: { $size: { $ifNull: ['$messages', []] } },
          latestMessage: { $arrayElemAt: ['$messages', -1] },
          clientRef: '$clientArr._id',
          clientIdentifier: '$clientArr.identifier',
          clientName: '$clientArr.profile.name',
          planRef: '$planArr._id',
          planTitle: '$planArr.title',
      } },
    ]);

    return res.status(200).json({
      inquiries: rows.map(r => ({
        id: r._id.toString(),
        status: r.status || 'OPEN',
        client: r.clientRef ? {
          id: r.clientRef.toString(),
          identifier: r.clientIdentifier || null,
          name: r.clientName || r.clientIdentifier || 'Client',
        } : null,
        plan: r.planRef ? {
          id: r.planRef.toString(),
          title: r.planTitle || null,
        } : null,
        latestMessage: r.latestMessage ? {
          senderRole: r.latestMessage.sender,
          message: r.latestMessage.text,
          createdAt: r.latestMessage.createdAt,
        } : null,
        messageCount: r.messageCount || 0,
        lastActivity: r.lastMessageAt || r.updatedAt,
        // Unread = the client spoke last and the conversation is not closed.
        unread: !!r.latestMessage && r.latestMessage.sender === 'CLIENT' && (r.status || 'OPEN') !== 'CLOSED',
        convertedOrderId: r.convertedOrderId ? r.convertedOrderId.toString() : null,
        convertedTaskId: r.convertedTaskId ? r.convertedTaskId.toString() : null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    });
  } catch (err) {
    console.error('[PLAN_INQUIRY] admin list failed:', err.message);
    return res.status(500).json({ error: 'Failed to get plan inquiries' });
  }
});

// Full plan-inquiry conversation detail (all messages + client + plan).
router.get('/plan-inquiries/:inquiryId', async (req, res) => {
  try {
    const { inquiryId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(inquiryId)) {
      return res.status(400).json({ error: 'Invalid inquiry id' });
    }

    const inquiry = await PlanInquiry.findById(inquiryId)
      .populate('clientId', 'identifier profile.name')
      .populate('planId', 'title')
      .exec();

    if (!inquiry) {
      return res.status(404).json({ error: 'Plan inquiry not found' });
    }

    return res.status(200).json({ inquiry: formatAdminPlanInquiry(inquiry) });
  } catch (err) {
    console.error('[PLAN_INQUIRY] admin detail failed:', err.message);
    return res.status(500).json({ error: 'Failed to get plan inquiry' });
  }
});

// Look up the plan-inquiry conversation(s) linked to a purchased Order, so an
// authorized admin can read the original pre-sales conversation from the Order
// context. Returns an empty list when the order had no prior plan conversation.
router.get('/plan-inquiries/by-order/:orderId', async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(400).json({ error: 'Invalid order id' });
    }

    const inquiries = await PlanInquiry.find({ convertedOrderId: orderId })
      .populate('clientId', 'identifier profile.name')
      .populate('planId', 'title')
      .sort({ lastMessageAt: -1, updatedAt: -1 })
      .exec();

    return res.status(200).json({
      inquiries: inquiries.map(formatAdminPlanInquiry),
    });
  } catch (err) {
    console.error('[PLAN_INQUIRY] admin by-order failed:', err.message);
    return res.status(500).json({ error: 'Failed to get plan inquiries for order' });
  }
});

// Admin reply to a plan-inquiry conversation. The admin senderId is taken from
// the authenticated context (never the body). $push + $set make the append
// atomic and concurrency-safe against a client sending at the same moment.
router.post('/plan-inquiries/:inquiryId/reply', async (req, res) => {
  try {
    const { inquiryId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(inquiryId)) {
      return res.status(400).json({ error: 'Invalid inquiry id' });
    }

    let { message, attachments } = req.body || {};
    if (typeof message !== 'string') message = '';
    message = message.trim();
    if (!message && (!Array.isArray(attachments) || attachments.length === 0)) {
      return res.status(400).json({ error: 'Message is required' });
    }
    if (message.length > 2000) {
      return res.status(400).json({ error: 'Message too long (max 2000 characters)' });
    }
    if (attachments && attachments.length > 0) {
      if (!Array.isArray(attachments) || attachments.length > 5) {
        return res.status(400).json({ error: 'Maximum 5 attachments allowed' });
      }
      for (const att of attachments) {
        if (typeof att !== 'string' || !att.startsWith('http')) {
          return res.status(400).json({ error: 'Attachments must be valid URLs' });
        }
      }
    }

    const text = message || (attachments && attachments.length ? '[Image]' : '');
    const now = new Date();

    const updated = await PlanInquiry.findByIdAndUpdate(
      inquiryId,
      {
        $push: {
          messages: {
            sender: 'ADMIN',
            senderId: req.user.id,
            text,
            attachments: attachments || [],
            createdAt: now,
          },
        },
        $set: { lastMessageAt: now },
      },
      { new: true }
    )
      .populate('clientId', 'identifier profile.name')
      .populate('planId', 'title')
      .exec();

    if (!updated) {
      return res.status(404).json({ error: 'Plan inquiry not found' });
    }

    // AI Assistant foundation: mark any queued/review-ready drafts stale after
    // a manual Admin reply. Non-blocking and isolated from manual chat.
    try {
      const { onAdminReply } = require('../services/ai/aiDraftService');
      Promise.resolve(onAdminReply({
        channel: 'PLAN_CHAT',
        inquiryId: updated._id || inquiryId,
        adminId: req.user.id,
      })).catch(aiErr => console.error('[AI ASSISTANT] plan stale hook error (non-blocking):', aiErr?.message || aiErr));
    } catch (aiErr) {
      console.error('[AI ASSISTANT] plan stale hook error (non-blocking):', aiErr?.message || aiErr);
    }

    // Notify the OWNING client about the admin reply, mirroring the working Task
    // Chat admin→client flow (in-app notification + push). Runs ONLY here on
    // reply creation (POST) — the GET poll and the status PATCH never notify, so
    // reading or refreshing the conversation generates no notification. The
    // recipient is always the inquiry's own clientId (from the document, never
    // the request body), so a reply can only reach that conversation's owner;
    // the deep link carries the planId to open the exact Plan Chat. Non-blocking.
    try {
      const clientRef = updated.clientId;
      const planRef = updated.planId;
      const recipientId = clientRef?._id || clientRef;
      const planId = planRef?._id || planRef;
      if (recipientId && planId) {
        const planTitle = planRef?.title || 'your plan inquiry';
        const preview = text || '[Image attachment]';
        await createNotification({
          recipientId,
          type: NOTIFICATION_TYPES.PLAN_MESSAGE,
          title: 'Admin replied to your Plan inquiry',
          message: `${planTitle} — ${preview.substring(0, 200)}${preview.length > 200 ? '...' : ''}`,
          relatedEntity: { entityType: ENTITY_TYPES.PLAN_INQUIRY, entityId: planId },
          notifyByEmail: false,
        });
        pushNotificationService.sendPlanMessageToClient(
          recipientId.toString(),
          planTitle,
          planId.toString(),
          preview
        ).catch(err => console.error('[PLAN_INQUIRY] client push failed (non-fatal):', err.message));
      }
    } catch (notifErr) {
      console.error('[PLAN_INQUIRY] client notification error (non-blocking):', notifErr.message);
    }

    return res.status(200).json({ inquiry: formatAdminPlanInquiry(updated) });
  } catch (err) {
    console.error('[PLAN_INQUIRY] admin reply failed:', err.message);
    if (err.name === 'ValidationError') {
      return res.status(400).json({ error: 'Validation failed' });
    }
    return res.status(500).json({ error: 'Failed to send reply' });
  }
});

// Update the workflow status of a plan-inquiry conversation (admin-controlled).
router.patch('/plan-inquiries/:inquiryId/status', async (req, res) => {
  try {
    const { inquiryId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(inquiryId)) {
      return res.status(400).json({ error: 'Invalid inquiry id' });
    }

    const { status } = req.body || {};
    if (!status || !PLAN_INQUIRY_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const updated = await PlanInquiry.findByIdAndUpdate(
      inquiryId,
      { $set: { status } },
      { new: true }
    )
      .populate('clientId', 'identifier profile.name')
      .populate('planId', 'title')
      .exec();

    if (!updated) {
      return res.status(404).json({ error: 'Plan inquiry not found' });
    }

    return res.status(200).json({ inquiry: formatAdminPlanInquiry(updated) });
  } catch (err) {
    console.error('[PLAN_INQUIRY] admin status failed:', err.message);
    return res.status(500).json({ error: 'Failed to update status' });
  }
});

// Shared serializer for a populated PlanInquiry sent to the admin UI. Storage
// uses the Task-Chat message shape (sender/text); the response keeps the field
// names PlanSupport.jsx already consumes (senderRole/message) so the admin UI
// needs no reshaping.
function formatAdminPlanInquiry(inquiry) {
  const client = inquiry.clientId;
  const plan = inquiry.planId;
  return {
    id: inquiry._id.toString(),
    status: inquiry.status || 'OPEN',
    client: client ? {
      id: (client._id || client).toString(),
      identifier: client.identifier || null,
      name: client.profile?.name || client.identifier || 'Client',
    } : null,
    plan: plan ? {
      id: (plan._id || plan).toString(),
      title: plan.title || null,
    } : null,
    messages: (inquiry.messages || []).map(m => ({
      id: m._id.toString(),
      senderRole: m.sender,
      message: m.text,
      attachments: m.attachments || [],
      createdAt: m.createdAt,
    })),
    lastActivity: inquiry.lastMessageAt || inquiry.updatedAt,
    convertedOrderId: inquiry.convertedOrderId ? inquiry.convertedOrderId.toString() : null,
    convertedTaskId: inquiry.convertedTaskId ? inquiry.convertedTaskId.toString() : null,
    createdAt: inquiry.createdAt,
    updatedAt: inquiry.updatedAt,
  };
}

// Update legal page
router.put('/legal-pages/:slug', async (req, res) => {
  try {
    const { slug } = req.params;
    const caller = await User.findById(req.user.id).select('role customRole');
    if (!caller || caller.role !== 'ADMIN' || caller.customRole) return res.status(403).json({ error: 'Main Admin access required.' });
    const page = await stageContent(LegalPage, { slug }, 'legal', req.body || {}, req.user.id);
    
    if (!page) {
      return res.status(404).json({ error: 'Page not found' });
    }
    
    // Published values remain unchanged until a separately reviewed revision is published.
    
    return res.status(200).json({
      success: true,
      page: {
        id: page._id.toString(),
        slug: page.slug,
        title: page.title,
        content: page.content,
        isPublished: page.isPublished,
        lastUpdated: page.lastUpdated,
        metaDescription: page.metaDescription,
      },
    });
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message || 'Failed to save legal draft' });
  }
});

// ===============================
// EMAIL REMINDER SETTINGS
// ===============================
const reminderScheduler = require('../services/reminderScheduler');

// Get email reminder settings
router.get('/email-reminder-settings', async (req, res) => {
  try {
    const settings = reminderScheduler.getSettings();
    return res.status(200).json(settings);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get settings' });
  }
});

// Update email reminder settings
router.patch('/email-reminder-settings', async (req, res) => {
  try {
    const { taskDeadline, taskOverdue, planExpiry } = req.body;
    
    const updates = {};
    if (taskDeadline) updates.taskDeadline = taskDeadline;
    if (taskOverdue) updates.taskOverdue = taskOverdue;
    if (planExpiry) updates.planExpiry = planExpiry;
    
    reminderScheduler.updateSettings(updates);
    
    return res.status(200).json({
      success: true,
      settings: reminderScheduler.getSettings()
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update settings' });
  }
});

// Manual trigger email reminders
router.post('/email-reminder-settings/trigger', async (req, res) => {
  try {
    const { type } = req.body; // 'deadline', 'overdue', 'expiry'
    
    if (!['deadline', 'overdue', 'expiry'].includes(type)) {
      return res.status(400).json({ error: 'Invalid type. Use: deadline, overdue, expiry' });
    }
    
    await reminderScheduler.triggerNow(type);
    
    return res.status(200).json({
      success: true,
      message: `${type} reminder check completed`
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to trigger reminder' });
  }
});

// ===============================
// OLD REMINDER SETTINGS (KEEP FOR COMPATIBILITY)
// ===============================
const { getReminderSettings, DEFAULT_SETTINGS, runReminderCheck } = require('../services/reminderService');

// Get reminder settings
router.get('/reminder-settings', async (req, res) => {
  try {
    const settings = await getReminderSettings();
    return res.status(200).json(settings);
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get reminder settings' });
  }
});

// Update reminder settings
router.patch('/reminder-settings', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { reminderDays, maxRemindersPerDay, customMessage, enabled } = req.body;

    const admin = await User.findById(adminId);
    if (!admin) {
      return res.status(404).json({ error: 'Admin not found' });
    }

    if (!admin.settings) admin.settings = {};
    if (!admin.settings.reminders) admin.settings.reminders = { ...DEFAULT_SETTINGS };

    if (reminderDays !== undefined) admin.settings.reminders.reminderDays = reminderDays;
    if (maxRemindersPerDay !== undefined) admin.settings.reminders.maxRemindersPerDay = maxRemindersPerDay;
    if (customMessage !== undefined) admin.settings.reminders.customMessage = customMessage;
    if (enabled !== undefined) admin.settings.reminders.enabled = enabled;

    admin.markModified('settings');
    await admin.save();

    return res.status(200).json({
      success: true,
      settings: admin.settings.reminders
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update reminder settings' });
  }
});

// Manual trigger reminder check
router.post('/reminder-settings/run', async (req, res) => {
  try {
    const results = await runReminderCheck();
    return res.status(200).json({
      success: true,
      message: 'Reminder check completed',
      results: results?.length || 0
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to run reminder check' });
  }
});

// GET /admin/admin-users — list all admin users with their custom role (for role assignment UI)
router.get('/admin-users', async (req, res) => {
  try {
    const users = await User.find({ role: 'ADMIN', isDeleted: { $ne: true } })
      .select('identifier customRole status profile createdAt')
      .populate('customRole', 'id displayName')
      .sort({ createdAt: 1 })
      .exec();

    return res.status(200).json({
      users: users.map(u => ({
        id: u._id.toString(),
        identifier: u.identifier,
        name: u.profile?.name || '',
        status: u.status,
        customRole: u.customRole ? u.customRole._id.toString() : null,
        customRoleName: u.customRole?.displayName || null,
        createdAt: u.createdAt,
      }))
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get admin users' });
  }
});

// GET /admin/assignable-clients — Fetch CLIENT users for team assignment dropdowns
router.get('/assignable-clients', async (req, res) => {
  try {
    const clients = await User.find({ role: ROLES.CLIENT, status: 'ACTIVE', isDeleted: { $ne: true } })
      .select('identifier status profile')
      .sort({ identifier: 1 })
      .exec();

    return res.status(200).json({
      success: true,
      users: clients.map(u => ({
        id: u._id.toString(),
        identifier: u.identifier,
        name: u.profile?.name || '',
        designation: u.profile?.designation || '',
        status: u.status,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get assignable clients' });
  }
});

// PATCH /admin/users/:userId/role — Update user's custom role
router.patch('/users/:userId/role', async (req, res) => {
  try {
    // SECURITY: Only main admin can assign roles
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { userId } = req.params;
    const { customRole } = req.body;
    
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    // SAFETY: Prevent main admin from losing access
    if (user.identifier === 'admin') {
      return res.status(400).json({ error: 'Cannot change role of main admin' });
    }
    
    if (customRole) {
      const role = await Role.findById(customRole);
      if (!role || !role.isActive) {
        return res.status(404).json({ error: 'Role not found or inactive' });
      }
      user.customRole = customRole;
    } else {
      user.customRole = null; // Remove role = full access
    }
    
    await user.save();
    
    return res.status(200).json({
      success: true,
      user: {
        id: user._id.toString(),
        identifier: user.identifier,
        customRole: user.customRole?.toString() || null,
      }
    });
  } catch (err) {
    console.error('[USER] Role update error:', err);
    return res.status(500).json({ error: 'Failed to update role' });
  }
});

// ===============================
// CURRENT USER PERMISSIONS
// ===============================

// GET /admin/me/permissions — returns resolved permission set for the calling user
router.get('/me/permissions', async (req, res) => {
  try {
    const user = await User.findById(req.user.id).populate('customRole');
    if (!user) return res.status(404).json({ error: 'User not found' });

    // Strict AI Inbox access flag: only the actual configured Main Admin
    // account (active, non-deleted ADMIN without a custom role, matching the
    // token identifier) may access AI draft review. Custom roles with
    // canReviewAiDrafts:true never get this flag.
    const canAccessAiInbox = isMainAdminAccountRecord(user)
      && Boolean(req.user.identifier && req.user.identifier === user.identifier);

    // Main admin: no customRole — all permissions granted
    if (user.role === 'ADMIN' && !user.customRole) {
      return res.status(200).json({
        isMainAdmin: true,
        canAccessAiInbox,
        roleName: 'Main Admin',
        permissions: ALL_PERMISSIONS,
      });
    }

    // Sub-admin with a custom role
    return res.status(200).json({
      isMainAdmin: false,
      canAccessAiInbox: false,
      roleName: user.customRole?.displayName || null,
      permissions: user.customRole?.permissions || {},
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get permissions' });
  }
});

// ===============================
// ROLE & PERMISSION MANAGEMENT
// ===============================

// Create custom role
router.post('/roles', async (req, res) => {
  try {
    // SECURITY: Only main admin can manage roles
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { name, displayName, permissions } = req.body;
    
    if (!name || !displayName) {
      return res.status(400).json({ error: 'name and displayName are required' });
    }
    
    const existing = await Role.findOne({ name });
    if (existing) {
      return res.status(400).json({ error: 'Role with this name already exists' });
    }
    
    const role = await Role.create({
      name: name.trim(),
      displayName: displayName.trim(),
      permissions: permissions || {},
      createdBy: req.user.id
    });
    
    return res.status(201).json({
      success: true,
      role: {
        id: role._id.toString(),
        name: role.name,
        displayName: role.displayName,
        permissions: role.permissions,
        isActive: role.isActive
      }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create role' });
  }
});

// Get designation options (role displayNames only — for commission role selection)
router.get('/designation-options', async (req, res) => {
  try {
    const roles = await Role.find({ isActive: true }).select('displayName').sort({ displayName: 1 });
    return res.status(200).json({ designations: roles.map(r => r.displayName) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get designation options' });
  }
});

// Get all roles
router.get('/roles', async (req, res) => {
  try {
    const roles = await Role.find({ isActive: true }).sort({ createdAt: -1 });
    
    return res.status(200).json({
      roles: roles.map(r => ({
        id: r._id.toString(),
        name: r.name,
        displayName: r.displayName,
        permissions: r.permissions,
        isActive: r.isActive,
        createdAt: r.createdAt
      }))
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get roles' });
  }
});

// Update role
router.patch('/roles/:roleId', async (req, res) => {
  try {
    // SECURITY: Only main admin can manage roles
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { roleId } = req.params;
    const { displayName, permissions, isActive } = req.body;
    
    const role = await Role.findById(roleId);
    if (!role) {
      return res.status(404).json({ error: 'Role not found' });
    }
    
    if (displayName !== undefined) role.displayName = displayName;
    if (permissions !== undefined) role.permissions = permissions;
    if (isActive !== undefined) role.isActive = isActive;
    
    await role.save();
    
    return res.status(200).json({
      success: true,
      role: {
        id: role._id.toString(),
        name: role.name,
        displayName: role.displayName,
        permissions: role.permissions,
        isActive: role.isActive
      }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update role' });
  }
});

// Delete role
router.delete('/roles/:roleId', async (req, res) => {
  try {
    // SECURITY: Only main admin can manage roles
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { roleId } = req.params;
    
    const role = await Role.findById(roleId);
    if (!role) {
      return res.status(404).json({ error: 'Role not found' });
    }
    
    role.isActive = false;
    await role.save();
    
    return res.status(200).json({ success: true });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete role' });
  }
});

// Assign role to user
router.post('/users/:userId/assign-role', async (req, res) => {
  try {
    const { userId } = req.params;
    const { roleId } = req.body;
    
    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    
    if (roleId) {
      const role = await Role.findById(roleId);
      if (!role || !role.isActive) {
        return res.status(404).json({ error: 'Role not found' });
      }
      user.customRole = roleId;
    } else {
      user.customRole = null;
    }
    
    await user.save();
    
    return res.status(200).json({
      success: true,
      user: {
        id: user._id.toString(),
        identifier: user.identifier,
        customRole: user.customRole ? user.customRole.toString() : null
      }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to assign role' });
  }
});

// ===============================
// CLIENT-MANAGER ASSIGNMENT
// ===============================

// Assign managers to client
router.post('/clients/:clientId/assign-managers', async (req, res) => {
  try {
    const { clientId } = req.params;
    const { managerIds } = req.body; // Array of user IDs
    
    const client = await User.findById(clientId);
    if (!client || client.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }
    
    if (!Array.isArray(managerIds)) {
      return res.status(400).json({ error: 'managerIds must be an array' });
    }
    
    // Verify all managers exist
    const managers = await User.find({ _id: { $in: managerIds }, isDeleted: false });
    if (managers.length !== managerIds.length) {
      return res.status(400).json({ error: 'One or more managers not found' });
    }
    
    client.assignedManagers = managerIds;
    await client.save();
    
    return res.status(200).json({
      success: true,
      client: {
        id: client._id.toString(),
        identifier: client.identifier,
        assignedManagers: client.assignedManagers.map(m => m.toString())
      }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to assign managers' });
  }
});

// Get client with managers
router.get('/clients/:clientId/managers', async (req, res) => {
  try {
    const { clientId } = req.params;
    
    const client = await User.findById(clientId).populate('assignedManagers', 'identifier profile.name');
    if (!client || client.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }
    
    return res.status(200).json({
      client: {
        id: client._id.toString(),
        identifier: client.identifier,
        managers: client.assignedManagers.map(m => ({
          id: m._id.toString(),
          identifier: m.identifier,
          name: m.profile?.name || ''
        }))
      }
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to get managers' });
  }
});

// ===============================
// COMMISSION SETTINGS
// ===============================

// Update client commission settings
router.patch('/clients/:clientId/commission', async (req, res) => {
  try {
    const { clientId } = req.params;
    const { enabled, percentage, recipients } = req.body;
    
    const client = await User.findById(clientId);
    if (!client || client.role !== ROLES.CLIENT) {
      return res.status(404).json({ error: 'Client not found' });
    }
    
    if (!client.commissionSettings) {
      client.commissionSettings = { enabled: false, percentage: 0, recipients: [] };
    }
    
    if (enabled !== undefined) client.commissionSettings.enabled = enabled;
    if (percentage !== undefined) {
      if (percentage < 0 || percentage > 100) {
        return res.status(400).json({ error: 'Percentage must be between 0 and 100' });
      }
      client.commissionSettings.percentage = percentage;
    }
    if (recipients !== undefined) client.commissionSettings.recipients = recipients;
    
    client.markModified('commissionSettings');
    await client.save();
    
    return res.status(200).json({
      success: true,
      commission: client.commissionSettings
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update commission settings' });
  }
});

// Update task commission settings
router.patch('/tasks/:taskId/commission', async (req, res) => {
  try {
    const { taskId } = req.params;
    const { enabled, percentage, recipients } = req.body;
    
    const task = await Task.findById(taskId);
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }
    
    if (!task.commissionSettings) {
      task.commissionSettings = { enabled: false, percentage: 0, recipients: [] };
    }
    
    if (enabled !== undefined) task.commissionSettings.enabled = enabled;
    if (percentage !== undefined) {
      if (percentage < 0 || percentage > 100) {
        return res.status(400).json({ error: 'Percentage must be between 0 and 100' });
      }
      task.commissionSettings.percentage = percentage;
    }
    if (recipients !== undefined) task.commissionSettings.recipients = recipients;
    
    task.markModified('commissionSettings');
    await task.save();
    
    return res.status(200).json({
      success: true,
      commission: task.commissionSettings
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update task commission' });
  }
});

// =============================================
// OFFICE CMS CONFIG ENDPOINTS
// =============================================

// GET Office Config
router.get('/office-config', async (req, res) => {
  try {
    const config = await OfficeConfig.getConfig();
    return res.status(200).json({ config });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch office config' });
  }
});

// UPDATE Office Config (full or partial)
router.patch('/office-config', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify office config
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const updates = req.body;
    let config = await OfficeConfig.getConfig();
    
    // Update allowed fields
    const allowedFields = [
      'banners', 'bannerAutoRotate', 'bannerRotateInterval',
      'sections', 'featuredPlansConfig', 'seeMoreButtonConfig',
      'updatesSectionConfig', 'requirementsSectionConfig', 'pageTitle'
    ];
    
    allowedFields.forEach(field => {
      if (updates[field] !== undefined) {
        config[field] = updates[field];
      }
    });

    // Public header navigation items — validated separately (max 4, bounded sizes)
    if (updates.headerNavItems !== undefined) {
      if (!Array.isArray(updates.headerNavItems)) {
        return res.status(400).json({ error: 'headerNavItems must be an array' });
      }
      if (updates.headerNavItems.length > 4) {
        return res.status(400).json({ error: 'Maximum 4 header navigation items allowed' });
      }
      config.headerNavItems = updates.headerNavItems.slice(0, 4).map((item, idx) => ({
        id: String(item.id || `nav-${Date.now()}-${idx}`),
        title: String(item.title || '').trim().slice(0, 60),
        content: String(item.content || '').slice(0, 50000),
        link: String(item.link || '').trim().slice(0, 300),
        isEnabled: item.isEnabled !== false,
        order: Number.isFinite(Number(item.order)) ? Number(item.order) : idx
      }));
    }

    // WORKING-DAY DEADLINE SYSTEM: holiday calendar — validated separately.
    // Calendar dates (YYYY-MM-DD) only; invalid or duplicate dates rejected.
    if (updates.holidays !== undefined) {
      if (!Array.isArray(updates.holidays)) {
        return res.status(400).json({ error: 'holidays must be an array' });
      }
      if (updates.holidays.length > 200) {
        return res.status(400).json({ error: 'Maximum 200 holidays allowed' });
      }
      const seenDates = new Set();
      const cleanedHolidays = [];
      for (const h of updates.holidays) {
        const dateStr = String(h?.date || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
          return res.status(400).json({ error: 'Each holiday needs a valid date in YYYY-MM-DD format' });
        }
        const parsed = new Date(`${dateStr}T00:00:00Z`);
        if (isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateStr) {
          return res.status(400).json({ error: `Invalid calendar date: ${dateStr}` });
        }
        if (seenDates.has(dateStr)) {
          return res.status(400).json({ error: `Duplicate holiday date: ${dateStr}` });
        }
        seenDates.add(dateStr);
        cleanedHolidays.push({
          id: String(h.id || `hol-${dateStr}`),
          date: dateStr,
          name: String(h?.name || '').trim().slice(0, 80)
        });
      }
      config.holidays = cleanedHolidays;
    }

    // WORKING-DAY DEADLINE SYSTEM: weekly working days — validated separately.
    // JS day numbers (0=Sun ... 6=Sat); strict validation, sorted on save.
    // Applies only to FUTURE automatic deadline calculations.
    if (updates.workingWeek !== undefined) {
      if (!Array.isArray(updates.workingWeek)) {
        return res.status(400).json({ error: 'workingWeek must be an array' });
      }
      if (updates.workingWeek.length < 1) {
        return res.status(400).json({ error: 'At least one working day must be enabled' });
      }
      if (updates.workingWeek.length > 7) {
        return res.status(400).json({ error: 'Maximum 7 working days allowed' });
      }
      const seenDays = new Set();
      for (const d of updates.workingWeek) {
        if (!Number.isInteger(d) || d < 0 || d > 6) {
          return res.status(400).json({ error: 'workingWeek entries must be integers 0–6 (0=Sunday ... 6=Saturday)' });
        }
        if (seenDays.has(d)) {
          return res.status(400).json({ error: `Duplicate working day: ${d}` });
        }
        seenDays.add(d);
      }
      config.workingWeek = [...seenDays].sort((a, b) => a - b);
    }
    
    config.lastUpdatedBy = req.user._id;
    config.updatedAt = new Date();
    await config.save();
    
    return res.status(200).json({ config });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update office config' });
  }
});

// ADD Banner
router.post('/office-config/banners', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify office config
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { title, subtitle, gradient, imageUrl, ctaText, ctaLink, ctaLinkType } = req.body;
    
    // Title is now optional - no validation required
    
    const config = await OfficeConfig.getConfig();
    const newBanner = {
      id: `banner_${Date.now()}`,
      title: title || '',
      subtitle: subtitle || '',
      gradient: gradient || 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)',
      imageUrl: imageUrl || '',
      ctaText: ctaText || '',
      ctaLink: ctaLink || '',
      ctaLinkType: ctaLinkType || 'internal',
      isActive: true,
      order: config.banners.length
    };
    
    config.banners.push(newBanner);
    config.lastUpdatedBy = req.user._id;
    await config.save();
    
    return res.status(201).json({ banner: newBanner, config });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to add banner' });
  }
});

// UPDATE Banner
router.patch('/office-config/banners/:bannerId', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify office config
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { bannerId } = req.params;
    const updates = req.body;
    
    const config = await OfficeConfig.getConfig();
    const bannerIndex = config.banners.findIndex(b => b.id === bannerId);
    
    if (bannerIndex === -1) {
      return res.status(404).json({ error: 'Banner not found' });
    }
    
    const allowedBannerFields = ['title', 'subtitle', 'gradient', 'imageUrl', 'ctaText', 'ctaLink', 'ctaLinkType', 'isActive', 'order'];
    allowedBannerFields.forEach(field => {
      if (updates[field] !== undefined) {
        config.banners[bannerIndex][field] = updates[field];
      }
    });
    
    config.lastUpdatedBy = req.user._id;
    await config.save();
    
    return res.status(200).json({ banner: config.banners[bannerIndex], config });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update banner' });
  }
});

// DELETE Banner
router.delete('/office-config/banners/:bannerId', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify office config
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { bannerId } = req.params;
    const config = await OfficeConfig.getConfig();
    
    const bannerIndex = config.banners.findIndex(b => b.id === bannerId);
    if (bannerIndex === -1) {
      return res.status(404).json({ error: 'Banner not found' });
    }
    
    if (config.banners.length <= 1) {
      return res.status(400).json({ error: 'Cannot delete the last banner. At least one banner is required.' });
    }
    
    config.banners.splice(bannerIndex, 1);
    // Reorder
    config.banners.forEach((b, i) => b.order = i);
    config.lastUpdatedBy = req.user._id;
    await config.save();
    
    return res.status(200).json({ success: true, config });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to delete banner' });
  }
});

// REORDER Banners
router.post('/office-config/banners/reorder', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify office config
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { bannerIds } = req.body; // Array of banner IDs in new order
    
    if (!Array.isArray(bannerIds)) {
      return res.status(400).json({ error: 'bannerIds must be an array' });
    }
    
    const config = await OfficeConfig.getConfig();
    const reorderedBanners = [];
    
    bannerIds.forEach((id, index) => {
      const banner = config.banners.find(b => b.id === id);
      if (banner) {
        banner.order = index;
        reorderedBanners.push(banner);
      }
    });
    
    config.banners = reorderedBanners;
    config.lastUpdatedBy = req.user._id;
    await config.save();
    
    return res.status(200).json({ config });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to reorder banners' });
  }
});

// UPDATE Sections Order/Visibility
router.patch('/office-config/sections', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify office config
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { sections } = req.body;
    
    if (!Array.isArray(sections)) {
      return res.status(400).json({ error: 'sections must be an array' });
    }
    
    const config = await OfficeConfig.getConfig();
    
    sections.forEach(update => {
      const section = config.sections.find(s => s.id === update.id);
      if (section) {
        if (update.title !== undefined) section.title = update.title;
        if (update.icon !== undefined) section.icon = update.icon;
        if (update.isEnabled !== undefined) section.isEnabled = update.isEnabled;
        if (update.order !== undefined) section.order = update.order;
      }
    });
    
    // Sort by order
    config.sections.sort((a, b) => a.order - b.order);
    config.lastUpdatedBy = req.user._id;
    await config.save();
    
    return res.status(200).json({ config });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update sections' });
  }
});

// UPDATE Featured Plans Config
router.patch('/office-config/featured-plans', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify office config
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { displayCount, selectionMode, manualPlanIds, showSeeAllButton, seeAllButtonText } = req.body;
    
    const config = await OfficeConfig.getConfig();
    
    if (displayCount !== undefined) {
      if (displayCount < 2 || displayCount > 12) {
        return res.status(400).json({ error: 'displayCount must be between 2 and 12' });
      }
      config.featuredPlansConfig.displayCount = displayCount;
    }
    if (selectionMode !== undefined) {
      if (!['auto', 'manual'].includes(selectionMode)) {
        return res.status(400).json({ error: 'selectionMode must be auto or manual' });
      }
      config.featuredPlansConfig.selectionMode = selectionMode;
    }
    if (manualPlanIds !== undefined) config.featuredPlansConfig.manualPlanIds = manualPlanIds;
    if (showSeeAllButton !== undefined) config.featuredPlansConfig.showSeeAllButton = showSeeAllButton;
    if (seeAllButtonText !== undefined) config.featuredPlansConfig.seeAllButtonText = seeAllButtonText;
    
    config.lastUpdatedBy = req.user._id;
    await config.save();
    
    return res.status(200).json({ config });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to update featured plans config' });
  }
});

// =============================================
// BILLING ROUTES
// =============================================

// GET /admin/billing/config - Fetch billing configuration
router.get('/billing/config', async (req, res) => {
  try {
    const config = await BillingConfig.getConfig();
    return res.status(200).json({
      config: {
        id: config._id.toString(),
        companyName: config.companyName,
        companyAddress: config.companyAddress,
        companyGST: config.companyGST,
        companyPAN: config.companyPAN,
        companyEmail: config.companyEmail,
        companyPhone: config.companyPhone,
        companyLogo: config.companyLogo,
        invoicePrefix: config.invoicePrefix,
        receiptPrefix: config.receiptPrefix,
        currencySymbol: config.currencySymbol,
        currencyCode: config.currencyCode,
        defaultClientInvoiceDownload: config.defaultClientInvoiceDownload,
        defaultClientReceiptDownload: config.defaultClientReceiptDownload,
        updatedAt: config.updatedAt,
      }
    });
  } catch (err) {
    console.error('[BILLING] Config fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch billing config' });
  }
});

// PATCH /admin/billing/config - Update billing configuration
router.patch('/billing/config', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify billing config
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const updates = req.body;
    // Only allow specific fields to be updated
    const allowedFields = [
      'companyName', 'companyAddress', 'companyGST', 'companyPAN',
      'companyEmail', 'companyPhone', 'companyLogo',
      'invoicePrefix', 'receiptPrefix', 'currencySymbol', 'currencyCode',
      'defaultClientInvoiceDownload', 'defaultClientReceiptDownload'
    ];
    const safeUpdates = {};
    for (const field of allowedFields) {
      if (updates[field] !== undefined) {
        safeUpdates[field] = updates[field];
      }
    }
    const config = await billingService.updateBillingConfig(safeUpdates);
    return res.status(200).json({
      config: {
        id: config._id.toString(),
        companyName: config.companyName,
        companyAddress: config.companyAddress,
        companyGST: config.companyGST,
        companyPAN: config.companyPAN,
        companyEmail: config.companyEmail,
        companyPhone: config.companyPhone,
        companyLogo: config.companyLogo,
        invoicePrefix: config.invoicePrefix,
        receiptPrefix: config.receiptPrefix,
        currencySymbol: config.currencySymbol,
        currencyCode: config.currencyCode,
        defaultClientInvoiceDownload: config.defaultClientInvoiceDownload,
        defaultClientReceiptDownload: config.defaultClientReceiptDownload,
        updatedAt: config.updatedAt,
      }
    });
  } catch (err) {
    console.error('[BILLING] Config update error:', err.message);
    return res.status(500).json({ error: 'Failed to update billing config' });
  }
});

// GET /admin/billing/invoices - List all invoices with filters
router.get('/billing/invoices', async (req, res) => {
  try {
    const { clientId, status, dateFrom, dateTo } = req.query;
    const invoices = await billingService.getInvoices({ clientId, status, dateFrom, dateTo });
    return res.status(200).json({
      invoices: invoices.map(inv => ({
        id: inv._id.toString(),
        invoiceNumber: inv.invoiceNumber,
        clientId: inv.clientId?._id?.toString() || '',
        clientIdentifier: inv.clientId?.identifier || '',
        clientName: inv.clientId?.profile?.name || inv.clientId?.identifier || '',
        rechargeRequestId: inv.rechargeRequestId?.toString() || '',
        amount: inv.amount,
        paymentMethod: inv.paymentMethod,
        paymentReference: inv.paymentReference,
        status: inv.status,
        isDownloadableByClient: inv.isDownloadableByClient,
        generatedBy: inv.generatedBy?.identifier || '',
        notes: inv.notes,
        createdAt: inv.createdAt,
      }))
    });
  } catch (err) {
    console.error('[BILLING] Invoices fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

// GET /admin/billing/receipts - List all receipts with filters
router.get('/billing/receipts', async (req, res) => {
  try {
    const { clientId, status, taskId, dateFrom, dateTo } = req.query;
    const receipts = await billingService.getReceipts({ clientId, status, taskId, dateFrom, dateTo });
    return res.status(200).json({
      receipts: receipts.map(rcp => ({
        id: rcp._id.toString(),
        receiptNumber: rcp.receiptNumber,
        clientId: rcp.clientId?._id?.toString() || '',
        clientIdentifier: rcp.clientId?.identifier || '',
        clientName: rcp.clientId?.profile?.name || rcp.clientId?.identifier || '',
        taskId: rcp.taskId?._id?.toString() || '',
        taskTitle: rcp.taskTitle || rcp.taskId?.title || '',
        creditsUsed: rcp.creditsUsed,
        status: rcp.status,
        isDownloadableByClient: rcp.isDownloadableByClient,
        createdAt: rcp.createdAt,
      }))
    });
  } catch (err) {
    console.error('[BILLING] Receipts fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch receipts' });
  }
});

// PATCH /admin/billing/invoices/:id/download-toggle - Toggle invoice download permission
router.patch('/billing/invoices/:id/download-toggle', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify billing
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { id } = req.params;
    const { isDownloadableByClient } = req.body;
    const invoice = await billingService.toggleInvoiceDownload(id, isDownloadableByClient);
    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    return res.status(200).json({ success: true, isDownloadableByClient: invoice.isDownloadableByClient });
  } catch (err) {
    console.error('[BILLING] Invoice toggle error:', err.message);
    return res.status(500).json({ error: 'Failed to update invoice' });
  }
});

// PATCH /admin/billing/receipts/:id/download-toggle - Toggle receipt download permission
router.patch('/billing/receipts/:id/download-toggle', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify billing
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { id } = req.params;
    const { isDownloadableByClient } = req.body;
    const receipt = await billingService.toggleReceiptDownload(id, isDownloadableByClient);
    if (!receipt) {
      return res.status(404).json({ error: 'Receipt not found' });
    }
    return res.status(200).json({ success: true, isDownloadableByClient: receipt.isDownloadableByClient });
  } catch (err) {
    console.error('[BILLING] Receipt toggle error:', err.message);
    return res.status(500).json({ error: 'Failed to update receipt' });
  }
});

// GET /admin/billing/invoices/:id/pdf - Download invoice PDF
router.get('/billing/invoices/:id/pdf', async (req, res) => {
  try {
    const { id } = req.params;
    const invoice = await billingService.getInvoiceById(id);
    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    const pdfBuffer = await pdfService.generateInvoicePDF(invoice);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${invoice.invoiceNumber}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error('[BILLING] Invoice PDF error:', err.message);
    return res.status(500).json({ error: 'Failed to generate PDF' });
  }
});

// GET /admin/billing/receipts/:id/pdf - Download receipt PDF
router.get('/billing/receipts/:id/pdf', async (req, res) => {
  try {
    const { id } = req.params;
    const receipt = await billingService.getReceiptById(id);
    if (!receipt) {
      return res.status(404).json({ error: 'Receipt not found' });
    }
    const pdfBuffer = await pdfService.generateReceiptPDF(receipt);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${receipt.receiptNumber}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error('[BILLING] Receipt PDF error:', err.message);
    return res.status(500).json({ error: 'Failed to generate PDF' });
  }
});

// ======================================================================
// CREDIT PLANS CRUD (Admin manages credit plans for wallet upgrade)
// NOTE: This does NOT modify wallet logic - only plan definitions
// ======================================================================

// GET /admin/credit-plans - List all credit plans
router.get('/credit-plans', async (req, res) => {
  try {
    const plans = await CreditPlan.find()
      .sort({ type: 1, displayOrder: 1, price: 1 })
      .exec();
    
    return res.status(200).json({
      plans: plans.map(p => ({
        id: p._id.toString(),
        name: p.name,
        price: p.price,
        credits: p.credits,
        bonusCredits: p.bonusCredits,
        totalCredits: p.totalCredits,
        type: p.type,
        description: p.description,
        displayOrder: p.displayOrder,
        validityDays: p.validityDays,
        visibility: p.visibility || 'public',
        visibleToUsers: (p.visibleToUsers || []).map(id => id.toString()),
        isActive: p.isActive,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt
      }))
    });
  } catch (err) {
    console.error('[CREDIT_PLANS] List error:', err.message);
    return res.status(500).json({ error: 'Failed to retrieve credit plans' });
  }
});

// POST /admin/credit-plans - Create a new credit plan
router.post('/credit-plans', async (req, res) => {
  try {
    // SECURITY: Only main admin can manage credit plans
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { name, price, credits, bonusCredits, type, description, displayOrder, isActive } = req.body || {};
    
    // Validation
    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return res.status(400).json({ error: 'Plan name is required' });
    }
    if (price === undefined || typeof price !== 'number' || price < 1) {
      return res.status(400).json({ error: 'Price must be a positive number' });
    }
    if (credits === undefined || typeof credits !== 'number' || credits < 0) {
      return res.status(400).json({ error: 'Credits must be a non-negative number' });
    }
    
    const { validityDays, visibility, visibleToUsers } = req.body || {};
    const planValues = {
      name: name.trim(),
      price,
      credits,
      bonusCredits: bonusCredits || 0,
      type: type === 'PACK' ? 'PACK' : 'PLAN',
      description: description ? description.trim() : '',
      displayOrder: displayOrder || 0,
      validityDays: (validityDays && validityDays > 0) ? validityDays : 30,
      visibility: ['public', 'private', 'selected'].includes(visibility) ? visibility : 'public',
      visibleToUsers: Array.isArray(visibleToUsers) ? visibleToUsers : [],
      isActive: false
    };
    validateContent('creditPlan', planValues);
    const plan = await CreditPlan.create(planValues);
    await stageContent(CreditPlan, { _id: plan._id }, 'creditPlan', { isActive: isActive !== false }, req.user.id);
    
    console.log(`[CREDIT_PLANS] Created: ${plan.name} (${plan.type}) - ₹${plan.price}`);
    
    return res.status(201).json({
      id: plan._id.toString(),
      name: plan.name,
      price: plan.price,
      credits: plan.credits,
      bonusCredits: plan.bonusCredits,
      totalCredits: plan.totalCredits,
      type: plan.type,
      description: plan.description,
      displayOrder: plan.displayOrder,
      validityDays: plan.validityDays,
      visibility: plan.visibility,
      visibleToUsers: (plan.visibleToUsers || []).map(id => id.toString()),
      isActive: plan.isActive
    });
  } catch (err) {
    console.error('[CREDIT_PLANS] Create error:', err.message);
    return res.status(err.status || 400).json({ error: err.message || 'Failed to create credit plan' });
  }
});

// PATCH /admin/credit-plans/:id - Update a credit plan
router.patch('/credit-plans/:id', async (req, res) => {
  try {
    // SECURITY: Only main admin can manage credit plans
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { id } = req.params;
    const plan = await stageContent(CreditPlan, { _id: id }, 'creditPlan', req.body || {}, req.user.id);
    
    console.log(`[CREDIT_PLANS] Updated: ${plan.name} (${plan._id})`);
    
    return res.status(200).json({
      id: plan._id.toString(),
      name: plan.name,
      price: plan.price,
      credits: plan.credits,
      bonusCredits: plan.bonusCredits,
      totalCredits: plan.totalCredits,
      type: plan.type,
      description: plan.description,
      displayOrder: plan.displayOrder,
      validityDays: plan.validityDays,
      visibility: plan.visibility,
      visibleToUsers: (plan.visibleToUsers || []).map(id => id.toString()),
      isActive: plan.isActive
    });
  } catch (err) {
    console.error('[CREDIT_PLANS] Update error:', err.message);
    return res.status(err.status || 400).json({ error: err.message || 'Failed to save credit plan draft' });
  }
});

// DELETE /admin/credit-plans/:id - Delete a credit plan
router.delete('/credit-plans/:id', async (req, res) => {
  try {
    // SECURITY: Only main admin can manage credit plans
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { id } = req.params;
    
    const plan = await CreditPlan.findById(id);
    if (!plan) {
      return res.status(404).json({ error: 'Credit plan not found' });
    }
    
    const planName = plan.name;
    await plan.deleteOne();
    
    console.log(`[CREDIT_PLANS] Deleted: ${planName} (${id})`);
    
    return res.status(200).json({ success: true, message: 'Credit plan deleted' });
  } catch (err) {
    console.error('[CREDIT_PLANS] Delete error:', err.message);
    return res.status(500).json({ error: 'Failed to delete credit plan' });
  }
});

// ======================================================================
// COUPON CRUD (Admin manages coupons for subscription plan purchases)
// ======================================================================

// GET /admin/coupons - List all coupons
router.get('/coupons', async (req, res) => {
  try {
    const coupons = await Coupon.find().sort({ createdAt: -1 }).exec();
    return res.status(200).json({
      coupons: coupons.map(c => ({
        id: c._id.toString(),
        code: c.code,
        type: c.type,
        value: c.value,
        isActive: c.isActive,
        expiryDate: c.expiryDate,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      }))
    });
  } catch (err) {
    console.error('[COUPONS] List error:', err.message);
    return res.status(500).json({ error: 'Failed to retrieve coupons' });
  }
});

// POST /admin/coupons - Create a coupon
router.post('/coupons', async (req, res) => {
  try {
    const { code, type, value, isActive, expiryDate } = req.body || {};
    if (!code || !type || value === undefined) {
      return res.status(400).json({ error: 'code, type, and value are required' });
    }
    if (!['discount', 'bonus'].includes(type)) {
      return res.status(400).json({ error: 'type must be discount or bonus' });
    }
    if (type === 'discount' && (value <= 0 || value > 100)) {
      return res.status(400).json({ error: 'Discount value must be between 1 and 100' });
    }
    if (type === 'bonus' && value <= 0) {
      return res.status(400).json({ error: 'Bonus value must be positive' });
    }
    const coupon = await Coupon.create({
      code: code.toUpperCase().trim(),
      type,
      value,
      isActive: isActive !== false,
      expiryDate: expiryDate || null,
    });
    console.log(`[COUPONS] Created: ${coupon.code}`);
    return res.status(201).json({
      id: coupon._id.toString(),
      code: coupon.code,
      type: coupon.type,
      value: coupon.value,
      isActive: coupon.isActive,
      expiryDate: coupon.expiryDate,
      createdAt: coupon.createdAt,
    });
  } catch (err) {
    if (err.code === 11000) return res.status(400).json({ error: 'Coupon code already exists' });
    console.error('[COUPONS] Create error:', err.message);
    return res.status(500).json({ error: 'Failed to create coupon' });
  }
});

// PATCH /admin/coupons/:id - Update a coupon
router.patch('/coupons/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { code, type, value, isActive, expiryDate } = req.body || {};
    const coupon = await Coupon.findById(id);
    if (!coupon) return res.status(404).json({ error: 'Coupon not found' });
    if (code !== undefined) coupon.code = code.toUpperCase().trim();
    if (type !== undefined) {
      if (!['discount', 'bonus'].includes(type)) return res.status(400).json({ error: 'type must be discount or bonus' });
      coupon.type = type;
    }
    if (value !== undefined) coupon.value = value;
    if (isActive !== undefined) coupon.isActive = Boolean(isActive);
    if (expiryDate !== undefined) coupon.expiryDate = expiryDate || null;
    await coupon.save();
    console.log(`[COUPONS] Updated: ${coupon.code}`);
    return res.status(200).json({
      id: coupon._id.toString(),
      code: coupon.code,
      type: coupon.type,
      value: coupon.value,
      isActive: coupon.isActive,
      expiryDate: coupon.expiryDate,
      updatedAt: coupon.updatedAt,
    });
  } catch (err) {
    if (err.code === 11000) return res.status(400).json({ error: 'Coupon code already exists' });
    console.error('[COUPONS] Update error:', err.message);
    return res.status(500).json({ error: 'Failed to update coupon' });
  }
});

// DELETE /admin/coupons/:id - Delete a coupon
router.delete('/coupons/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const coupon = await Coupon.findById(id);
    if (!coupon) return res.status(404).json({ error: 'Coupon not found' });
    await coupon.deleteOne();
    console.log(`[COUPONS] Deleted: ${coupon.code}`);
    return res.status(200).json({ success: true });
  } catch (err) {
    console.error('[COUPONS] Delete error:', err.message);
    return res.status(500).json({ error: 'Failed to delete coupon' });
  }
});

// ============================================================
// ADMIN SETTINGS (Phase 5 - Invoice Branding)
// ============================================================

// "Download App" destination URL validation. Accepts an empty value (meaning "not
// configured yet") and any absolute http/https URL; rejects everything else, so a
// javascript:, data: or relative URL can never be published into the public footer.
const DOWNLOAD_APP_URL_MAX_LENGTH = 2048;
function normalizeDownloadAppUrl(value) {
  const url = String(value === undefined || value === null ? '' : value).trim();
  if (url === '') return { ok: true, url: '' };
  if (url.length > DOWNLOAD_APP_URL_MAX_LENGTH) {
    return { ok: false, error: `Download App URL must be ${DOWNLOAD_APP_URL_MAX_LENGTH} characters or fewer` };
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, error: 'Download App URL must be a valid absolute URL starting with http:// or https://' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: 'Download App URL must use the http:// or https:// protocol' };
  }
  return { ok: true, url };
}

/** Shapes the Download App config for an admin response (full fidelity). */
function serializeDownloadApp(settings) {
  return {
    enabled: Boolean(settings && settings.downloadApp && settings.downloadApp.enabled),
    url: String((settings && settings.downloadApp && settings.downloadApp.url) || ''),
  };
}

// GET /admin/settings - Get agency/branding settings
router.get('/settings', async (req, res) => {
  try {
    const settings = await Settings.getSettings();
    
    return res.status(200).json({
      settings: {
        agencyName: settings.agencyName || 'Go Viral Ads',
        agencyAddress: settings.agencyAddress || '',
        supportEmail: settings.supportEmail || '',
        gstNumber: settings.gstNumber || '',
        logoUrl: settings.logoUrl || '',
        phoneNumber: settings.phoneNumber || '',
        websiteUrl: settings.websiteUrl || '',
        whatsappNumber: settings.whatsappNumber || '',
        planInquiryWhatsApp: settings.planInquiryWhatsApp || Settings.DEFAULT_PLAN_INQUIRY_WHATSAPP || '',
        planInquiryWhatsAppEnabled: Boolean(settings.planInquiryWhatsAppEnabled),
        upiId: settings.upiId || '',
        upiPayeeName: settings.upiPayeeName || 'Go Viral Ads',
        upiEnabled: Boolean(settings.upiEnabled),
        socialLinks: settings.socialLinks || { facebook: '', instagram: '', twitter: '', linkedin: '', youtube: '' },
        downloadApp: serializeDownloadApp(settings),
        subscriptionReminders: settings.subscriptionReminders || {
          enabled: true,
          beforeExpiry: { enabled: true, days: [7, 3, 1] },
          afterExpiry: { enabled: true, days: [1, 3, 7] },
          inAppEnabled: true,
          emailEnabled: true,
        },
        updatedAt: settings.updatedAt,
      },
    });
  } catch (err) {
    console.error('[SETTINGS] Get error:', err.message);
    return res.status(500).json({ error: 'Failed to get settings' });
  }
});

// PATCH /admin/settings - Update agency/branding settings
router.patch('/settings', async (req, res) => {
  try {
    // SECURITY: Only main admin can modify settings
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const { agencyName, agencyAddress, supportEmail, gstNumber, logoUrl, phoneNumber, websiteUrl, whatsappNumber, planInquiryWhatsApp, planInquiryWhatsAppEnabled, upiId, upiPayeeName, upiEnabled, socialLinks, downloadApp, subscriptionReminders } = req.body || {};
    
    const updates = {};
    if (agencyName !== undefined) updates.agencyName = agencyName.trim();
    if (agencyAddress !== undefined) updates.agencyAddress = agencyAddress.trim();
    if (supportEmail !== undefined) updates.supportEmail = supportEmail.trim();
    if (gstNumber !== undefined) updates.gstNumber = gstNumber.trim();
    if (logoUrl !== undefined) updates.logoUrl = logoUrl.trim();
    if (phoneNumber !== undefined) updates.phoneNumber = phoneNumber.trim();
    if (websiteUrl !== undefined) updates.websiteUrl = websiteUrl.trim();
    if (whatsappNumber !== undefined) updates.whatsappNumber = whatsappNumber.trim();
    // Plan Inquiry WhatsApp Number — powers the marketplace click-to-chat buttons.
    // Validated as an international phone number (7-15 digits after stripping
    // formatting). Empty is not allowed here because the public button relies on
    // it; the schema default keeps a valid value in place.
    if (planInquiryWhatsApp !== undefined) {
      const normalizedInquiry = String(planInquiryWhatsApp).trim();
      const inquiryDigits = normalizedInquiry.replace(/[^0-9]/g, '');
      if (inquiryDigits.length < 7 || inquiryDigits.length > 15) {
        return res.status(400).json({ error: 'Plan Inquiry WhatsApp Number must be a valid phone number (7-15 digits)' });
      }
      updates.planInquiryWhatsApp = normalizedInquiry;
    }
    // Plan Inquiry WhatsApp visibility toggle (default OFF). Boolean only.
    if (planInquiryWhatsAppEnabled !== undefined) {
      updates.planInquiryWhatsAppEnabled = Boolean(planInquiryWhatsAppEnabled);
    }

    // Wallet recharge UPI collection account. Empty is allowed ("not configured
    // yet"); any non-empty value must look like a VPA (name@bank). The UPI ID is
    // stored only here — it is never hardcoded in the application.
    if (upiId !== undefined) {
      const normalizedUpiId = String(upiId || '').trim();
      if (normalizedUpiId && !/^[a-zA-Z0-9._-]{2,256}@[a-zA-Z]{2,64}$/.test(normalizedUpiId)) {
        return res.status(400).json({ error: 'UPI ID must be a valid VPA (e.g. yourname@bank)' });
      }
      updates.upiId = normalizedUpiId;
    }
    if (upiPayeeName !== undefined) {
      const normalizedPayeeName = String(upiPayeeName || '').trim().slice(0, 80);
      updates.upiPayeeName = normalizedPayeeName || 'Go Viral Ads';
    }
    if (upiEnabled !== undefined) {
      updates.upiEnabled = Boolean(upiEnabled);
    }
    // UPI recharge can only be switched on when an effective UPI ID exists.
    if (updates.upiEnabled === true) {
      const effectiveUpiId = updates.upiId !== undefined
        ? updates.upiId
        : ((await Settings.getSettings()).upiId || '');
      if (!effectiveUpiId) {
        return res.status(400).json({ error: 'Configure a UPI ID before enabling UPI recharge' });
      }
    }
    if (socialLinks !== undefined && typeof socialLinks === 'object') {
      updates.socialLinks = {};
      if (socialLinks.facebook !== undefined) updates.socialLinks.facebook = String(socialLinks.facebook || '').trim();
      if (socialLinks.instagram !== undefined) updates.socialLinks.instagram = String(socialLinks.instagram || '').trim();
      if (socialLinks.twitter !== undefined) updates.socialLinks.twitter = String(socialLinks.twitter || '').trim();
      if (socialLinks.linkedin !== undefined) updates.socialLinks.linkedin = String(socialLinks.linkedin || '').trim();
      if (socialLinks.youtube !== undefined) updates.socialLinks.youtube = String(socialLinks.youtube || '').trim();
    }

    // Download App footer link. Written with dotted paths so a partial payload
    // (e.g. only the toggle) can never wipe the sibling field.
    if (downloadApp !== undefined && downloadApp !== null && typeof downloadApp === 'object') {
      if (downloadApp.enabled !== undefined) {
        updates['downloadApp.enabled'] = Boolean(downloadApp.enabled);
      }
      if (downloadApp.url !== undefined) {
        const normalized = normalizeDownloadAppUrl(downloadApp.url);
        if (!normalized.ok) {
          return res.status(400).json({ error: normalized.error });
        }
        updates['downloadApp.url'] = normalized.url;
      }
    }

    // Subscription Reminders configuration
    if (subscriptionReminders !== undefined && typeof subscriptionReminders === 'object') {
      updates.subscriptionReminders = {};
      if (subscriptionReminders.enabled !== undefined) updates.subscriptionReminders.enabled = Boolean(subscriptionReminders.enabled);
      if (subscriptionReminders.inAppEnabled !== undefined) updates.subscriptionReminders.inAppEnabled = Boolean(subscriptionReminders.inAppEnabled);
      if (subscriptionReminders.emailEnabled !== undefined) updates.subscriptionReminders.emailEnabled = Boolean(subscriptionReminders.emailEnabled);
      if (subscriptionReminders.beforeExpiry && typeof subscriptionReminders.beforeExpiry === 'object') {
        updates.subscriptionReminders.beforeExpiry = {};
        if (subscriptionReminders.beforeExpiry.enabled !== undefined) updates.subscriptionReminders.beforeExpiry.enabled = Boolean(subscriptionReminders.beforeExpiry.enabled);
        if (Array.isArray(subscriptionReminders.beforeExpiry.days)) {
          updates.subscriptionReminders.beforeExpiry.days = [...new Set(
            subscriptionReminders.beforeExpiry.days
              .map(d => parseInt(d, 10))
              .filter(d => Number.isInteger(d) && d >= 0)
          )].sort((a, b) => a - b);
        }
      }
      if (subscriptionReminders.afterExpiry && typeof subscriptionReminders.afterExpiry === 'object') {
        updates.subscriptionReminders.afterExpiry = {};
        if (subscriptionReminders.afterExpiry.enabled !== undefined) updates.subscriptionReminders.afterExpiry.enabled = Boolean(subscriptionReminders.afterExpiry.enabled);
        if (Array.isArray(subscriptionReminders.afterExpiry.days)) {
          updates.subscriptionReminders.afterExpiry.days = [...new Set(
            subscriptionReminders.afterExpiry.days
              .map(d => parseInt(d, 10))
              .filter(d => Number.isInteger(d) && d >= 0)
          )].sort((a, b) => a - b);
        }
      }
      // Customizable message templates (all optional strings)
      if (subscriptionReminders.messages && typeof subscriptionReminders.messages === 'object') {
        updates.subscriptionReminders.messages = {};
        const msgFields = ['inAppTitle', 'inAppMessage', 'emailSubject', 'emailBody'];
        for (const direction of ['beforeExpiry', 'afterExpiry']) {
          if (subscriptionReminders.messages[direction] && typeof subscriptionReminders.messages[direction] === 'object') {
            updates.subscriptionReminders.messages[direction] = {};
            for (const field of msgFields) {
              const val = subscriptionReminders.messages[direction][field];
              if (typeof val === 'string' && val.trim().length > 0) {
                updates.subscriptionReminders.messages[direction][field] = val.trim().slice(0, 500);
              } else {
                // Empty/cleared field → remove (scheduler falls back to production default)
                updates.subscriptionReminders.messages[direction][field] = undefined;
              }
            }
          }
        }
      }
    }
    
    const identity = pickContent('identity', updates);
    if (updates['downloadApp.enabled'] !== undefined || updates['downloadApp.url'] !== undefined) {
      const current = await Settings.findOne({ key: 'global' }).select('+contentDraft');
      identity.downloadApp = { ...(current?.downloadApp?.toObject?.() || current?.downloadApp || {}), ...(current?.contentDraft?.values?.downloadApp || {}),
        ...(updates['downloadApp.enabled'] !== undefined ? { enabled: updates['downloadApp.enabled'] } : {}),
        ...(updates['downloadApp.url'] !== undefined ? { url: updates['downloadApp.url'] } : {}) };
      delete updates['downloadApp.enabled'];
      delete updates['downloadApp.url'];
    }
    for (const key of PUBLIC_CONTENT_FIELDS.identity) delete updates[key];
    if (Object.keys(identity).length) await stageContent(Settings, { key: 'global' }, 'identity', { ...identity, _contentVersion: req.body?._contentVersion }, req.user.id);
    const settings = Object.keys(updates).length ? await Settings.updateSettings(updates) : await Settings.getSettings();
    
    console.log(`[SETTINGS] Updated by admin ${req.user.id}`);
    
    return res.status(200).json({
      success: true,
      settings: {
        agencyName: settings.agencyName,
        agencyAddress: settings.agencyAddress,
        supportEmail: settings.supportEmail,
        gstNumber: settings.gstNumber,
        logoUrl: settings.logoUrl,
        phoneNumber: settings.phoneNumber,
        websiteUrl: settings.websiteUrl,
        whatsappNumber: settings.whatsappNumber || '',
        planInquiryWhatsApp: settings.planInquiryWhatsApp || Settings.DEFAULT_PLAN_INQUIRY_WHATSAPP || '',
        planInquiryWhatsAppEnabled: Boolean(settings.planInquiryWhatsAppEnabled),
        upiId: settings.upiId || '',
        upiPayeeName: settings.upiPayeeName || 'Go Viral Ads',
        upiEnabled: Boolean(settings.upiEnabled),
        socialLinks: settings.socialLinks || {},
        downloadApp: serializeDownloadApp(settings),
        subscriptionReminders: settings.subscriptionReminders || {
          enabled: true,
          beforeExpiry: { enabled: true, days: [7, 3, 1] },
          afterExpiry: { enabled: true, days: [1, 3, 7] },
          inAppEnabled: true,
          emailEnabled: true,
        },
        updatedAt: settings.updatedAt,
      },
    });
  } catch (err) {
    console.error('[SETTINGS] Update error:', err.message);
    return res.status(err.status || 400).json({ error: err.message || 'Failed to update settings' });
  }
});

// ===== ANALYTICS DASHBOARD =====

// GET /admin/analytics - Comprehensive read-only business analytics
router.get('/analytics', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    // Build date filter with UTC consistency
    const dateFilter = {};
    if (startDate) dateFilter.$gte = new Date(startDate + 'T00:00:00.000Z');
    if (endDate) dateFilter.$lte = new Date(endDate + 'T23:59:59.999Z');
    const hasDateFilter = Object.keys(dateFilter).length > 0;
    const createdAtFilter = hasDateFilter ? { createdAt: dateFilter } : {};
    const updatedAtFilter = hasDateFilter ? { updatedAt: dateFilter } : {};

    const now = new Date();
    const renewalWindowEnd = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    // Task filter base (exclude plan listings and soft-deleted)
    const taskBase = { isDeleted: { $ne: true }, isListedInPlans: { $ne: true } };

    // Run all aggregations in parallel (16 queries)
    const [
      totalTasks, pendingTasks, inProgressTasks, completedTasks,
      amountReceivedAgg, creditSendAgg, commissionTotal, taskCostAgg,
      pendingOrders, activeChats, upcomingRenewals,
      topClientsRecharge, topClientsSpend, topClientsCommission, serviceAgg
    ] = await Promise.all([
      // Row 1: Task Metrics (by createdAt)
      Task.countDocuments({ ...taskBase, ...createdAtFilter }),
      Task.countDocuments({ ...taskBase, status: { $in: ['PENDING_APPROVAL', 'PENDING'] }, ...createdAtFilter }),
      Task.countDocuments({ ...taskBase, status: 'ACTIVE', ...createdAtFilter }),
      Task.countDocuments({ ...taskBase, status: 'COMPLETED', ...updatedAtFilter }),

      // Row 2: Financial Metrics
      // 5. Amount Received: ONLY RECHARGE_APPROVED (actual money received)
      WalletTransaction.aggregate([
        { $match: { type: 'RECHARGE_APPROVED', ...createdAtFilter } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]),
      // 6. Credit Send: credits issued (RECHARGE_APPROVED.amount + SUBSCRIPTION_PURCHASE.credits + MANUAL_CREDIT/CREDIT amount>0)
      WalletTransaction.aggregate([
        { $match: { $or: [
          { type: 'RECHARGE_APPROVED' },
          { type: 'SUBSCRIPTION_PURCHASE' },
          { type: 'MANUAL_CREDIT', amount: { $gt: 0 } },
          { type: 'CREDIT', amount: { $gt: 0 } }
        ], ...createdAtFilter } },
        { $group: { _id: null, total: { $sum: {
          $cond: [{ $eq: ['$type', 'SUBSCRIPTION_PURCHASE'] }, '$credits', '$amount']
        }}}}
      ]),
      // 7. Commission Generate: CommissionLog.amount sum (by createdAt)
      CommissionLog.aggregate([
        { $match: { ...createdAtFilter } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]),
      // 8. Expenses/Tax/Other: ONLY from COMPLETED tasks, by completion date (updatedAt)
      Task.aggregate([
        { $match: { ...taskBase, status: 'COMPLETED', ...updatedAtFilter } },
        { $group: {
          _id: null,
          totalExpenses: { $sum: { $ifNull: ['$costBreakdown.expenses', 0] } },
          totalTax: { $sum: { $ifNull: ['$costBreakdown.tax', 0] } },
          totalOther: { $sum: { $ifNull: ['$costBreakdown.other', 0] } }
        }}
      ]),

      // Row 3: Operational Metrics
      // 11. Pending Orders (by createdAt)
      Order.countDocuments({ orderStatus: 'PENDING_APPROVAL', ...createdAtFilter }),
      // 12. Active Chats: tickets where admin last replied, not closed/resolved (current state)
      Ticket.countDocuments({
        lastReplyBy: 'ADMIN',
        status: { $in: ['OPEN', 'IN_PROGRESS', 'AWAITING_CLIENT'] },
        isDeleted: { $ne: true }
      }),
      // 10. Upcoming Renewal: subscriptions expiring in next 30 days (NOT date-filtered)
      UserSubscription.countDocuments({
        isActive: true,
        expiresAt: { $gte: now, $lte: renewalWindowEnd }
      }),

      // Supplementary data (for drill-down views)
      WalletTransaction.aggregate([
        { $match: { type: 'RECHARGE_APPROVED', ...createdAtFilter } },
        { $lookup: { from: 'wallets', localField: 'walletId', foreignField: '_id', as: 'wallet' } },
        { $unwind: '$wallet' },
        { $group: { _id: '$wallet.clientId', totalRecharge: { $sum: '$amount' } } },
        { $sort: { totalRecharge: -1 } },
        { $limit: 10 },
        { $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'user' } },
        { $unwind: { path: '$user', preserveNullAndEmptyArrays: true } },
        { $project: {
          clientId: '$_id',
          totalRecharge: 1,
          identifier: { $ifNull: ['$user.profile.name', { $ifNull: ['$user.billing.companyName', { $ifNull: ['$user.billing.name', { $ifNull: ['$user.identifier', 'Unknown'] }] }] }] }
        }}
      ]),
      Order.aggregate([
        { $match: { orderStatus: { $ne: 'REJECTED' }, ...createdAtFilter } },
        { $group: { _id: '$clientId', totalSpend: { $sum: '$totalAmount' } } }
      ]),
      CommissionLog.aggregate([
        { $match: { ...createdAtFilter } },
        { $group: { _id: '$userId', totalCommission: { $sum: '$amount' } } }
      ]),
      Order.aggregate([
        { $match: { orderStatus: { $ne: 'REJECTED' }, ...createdAtFilter } },
        { $unwind: '$items' },
        { $group: { _id: '$items.planId', serviceName: { $first: '$items.planTitle' }, totalOrders: { $sum: '$items.quantity' },
          upiReceived: { $sum: { $cond: [{ $and: [{ $eq: ['$paymentMethod', 'UPI'] }, { $eq: ['$paymentStatus', 'PAID'] }, { $ne: [{ $ifNull: ['$approvedAt', null] }, null] }] }, '$items.totalPrice', 0] } },
          creditsConsumed: { $sum: { $cond: [{ $ne: ['$paymentMethod', 'UPI'] }, '$items.totalPrice', 0] } }
        }},
        { $sort: { totalOrders: -1 } },
        { $limit: 5 }
      ])
    ]);

    // 9. Active Clients: not deactivated AND (has incomplete task OR wallet balance > 0)
    // Current-state metric — NO date filter
    const [clientsWithIncompleteTasks, clientsWithWalletBalance] = await Promise.all([
      Task.aggregate([
        { $match: { ...taskBase, status: { $nin: ['COMPLETED', 'CANCELLED'] }, clientId: { $ne: null } } },
        { $group: { _id: '$clientId' } }
      ]),
      Wallet.find({
        $or: [
          { walletCredits: { $gt: 0 } },
          { subscriptionCredits: { $gt: 0 }, subscriptionExpiresAt: { $gt: now } }
        ]
      }).select('clientId').lean()
    ]);

    const activeClientIds = new Set();
    clientsWithIncompleteTasks.forEach(c => { if (c._id) activeClientIds.add(c._id.toString()); });
    clientsWithWalletBalance.forEach(w => { if (w.clientId) activeClientIds.add(w.clientId.toString()); });
    // Filter out deactivated clients
    const activeClientDocs = activeClientIds.size > 0
      ? await User.countDocuments({ _id: { $in: Array.from(activeClientIds) }, role: 'CLIENT', status: 'ACTIVE', isDeleted: { $ne: true } })
      : 0;

    // Extract values
    const amtReceived = amountReceivedAgg[0]?.total || 0;
    const creditSent = creditSendAgg[0]?.total || 0;
    const commTotal = commissionTotal[0]?.total || 0;
    const costData = taskCostAgg[0] || { totalExpenses: 0, totalTax: 0, totalOther: 0 };

    // Recent activity
    const [recentOrders, recentTasks, recentRecharges] = await Promise.all([
      Order.find({ ...createdAtFilter }).sort({ createdAt: -1 }).limit(5).select('orderId clientId totalAmount orderStatus createdAt').lean(),
      Task.find({ ...taskBase, status: 'COMPLETED', ...updatedAtFilter }).sort({ updatedAt: -1 }).limit(5).select('title clientId creditCost updatedAt').lean(),
      RechargeRequest.find({ status: 'APPROVED', ...createdAtFilter }).sort({ createdAt: -1 }).limit(5).select('amount clientId createdAt').lean()
    ]);
    // Batch-fetch client names for all activity items (max ~15 unique IDs, no N+1)
    const activityClientIds = [
      ...recentOrders.map(o => o.clientId),
      ...recentTasks.map(t => t.clientId),
      ...recentRecharges.map(r => r.clientId)
    ].filter(Boolean);
    const activityClientUsers = activityClientIds.length > 0
      ? await User.find({ _id: { $in: activityClientIds } }).select('identifier profile.name billing.companyName billing.name').lean()
      : [];
    const clientNameMap = {};
    activityClientUsers.forEach(u => {
      clientNameMap[u._id.toString()] = u.profile?.name || u.billing?.companyName || u.billing?.name || u.identifier || 'Unknown';
    });
    const recentActivity = [
      ...recentOrders.map(o => ({ type: 'order', label: `Order ${o.orderId || ''}`, value: o.totalAmount, status: o.orderStatus, date: o.createdAt, clientName: o.clientId ? (clientNameMap[o.clientId.toString()] || 'Unknown') : null })),
      ...recentTasks.map(t => ({ type: 'task', label: t.title || 'Task', value: t.creditCost, status: 'COMPLETED', date: t.updatedAt, clientName: t.clientId ? (clientNameMap[t.clientId.toString()] || 'Unknown') : null })),
      ...recentRecharges.map(r => ({ type: 'recharge', label: 'Recharge Approved', value: r.amount, status: 'APPROVED', date: r.createdAt, clientName: r.clientId ? (clientNameMap[r.clientId.toString()] || 'Unknown') : null }))
    ].sort((a, b) => new Date(b.date) - new Date(a.date)).slice(0, 10);

    // Top 3 Commission Earners (date-filtered, reuses existing topClientsCommission aggregation)
    const topEarnersSorted = [...topClientsCommission]
      .filter(c => c._id)
      .sort((a, b) => (b.totalCommission || 0) - (a.totalCommission || 0))
      .slice(0, 3);
    const earnerIds = topEarnersSorted.map(c => c._id);
    const earnerUsers = earnerIds.length > 0
      ? await User.find({ _id: { $in: earnerIds } }).select('identifier profile.name billing.companyName billing.name').lean()
      : [];
    const earnerNameMap = {};
    earnerUsers.forEach(u => {
      earnerNameMap[u._id.toString()] = u.profile?.name || u.billing?.companyName || u.billing?.name || u.identifier || 'Unknown';
    });
    const topCommissionEarners = topEarnersSorted.map(c => ({
      userId: c._id.toString(),
      identifier: earnerNameMap[c._id.toString()] || 'Unknown',
      totalCommission: c.totalCommission || 0
    }));

    // Top 10 clients
    const spendMap = {};
    topClientsSpend.forEach(c => { spendMap[c._id?.toString()] = c.totalSpend; });
    const commMap = {};
    topClientsCommission.forEach(c => { commMap[c._id?.toString()] = c.totalCommission; });
    const top10 = topClientsRecharge.map(c => {
      const id = c.clientId?.toString();
      return { clientId: c.clientId, identifier: c.identifier || 'Unknown', totalRecharge: c.totalRecharge, totalSpend: spendMap[id] || 0, totalCommission: commMap[id] || 0 };
    });
    const serviceTop5 = serviceAgg.map(s => ({ planId: s._id, serviceName: s.serviceName || 'Unknown', totalOrders: s.totalOrders, upiReceived: s.upiReceived, creditsConsumed: s.creditsConsumed, totalRevenue: null }));

    res.json({
      metrics: {
        totalTasks,
        pendingTasks,
        inProgressTasks,
        completedTasks,
        amountReceived: amtReceived,
        creditSend: creditSent,
        commissionGenerate: commTotal,
        expenses: costData.totalExpenses,
        tax: costData.totalTax,
        other: costData.totalOther,
        activeClients: activeClientDocs,
        upcomingRenewal: upcomingRenewals,
        pendingOrders,
        activeChats,
      },
      top10,
      services: { top5: serviceTop5 },
      recentActivity,
      topCommissionEarners
    });
  } catch (err) {
    console.error('Analytics error:', err);
    res.status(500).json({ error: 'Failed to load analytics' });
  }
});

// ===== COMMISSION TRACKING =====

// GET /admin/commissions - Get commission logs with aggregation (ledger-based totals)
router.get('/commissions', async (req, res) => {
  try {
    const adminUser = await User.findById(req.user.id);
    if (!adminUser) {
      return res.status(404).json({ error: 'Admin not found' });
    }
    
    const { startDate, endDate, userId } = req.query;
    
    // Build date filter with UTC consistency
    const filter = {};
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate + 'T00:00:00.000Z');
      if (endDate) {
        const end = new Date(endDate + 'T23:59:59.999Z');
        filter.createdAt.$lte = end;
      }
    }
    
    // STEP 6: Non-main-admin users can only see their own commissions
    const isMainAdmin = adminUser.role === ROLES.ADMIN && !adminUser.customRole;
    if (!isMainAdmin) {
      filter.userId = adminUser._id;
    } else if (userId) {
      // Main admin can filter by specific user
      filter.userId = userId;
    }
    
    // Get commission logs for history display (unchanged)
    const logs = await CommissionLog.find(filter)
      .populate('userId', 'identifier')
      .sort({ createdAt: -1 })
      .limit(500);
    
    // Get ledger-based totals (single source of truth)
    const ledgerFilter = {};
    if (!isMainAdmin) {
      ledgerFilter.userId = adminUser._id;
    } else if (userId) {
      ledgerFilter.userId = userId;
    }
    
    const ledgerAgg = await EarningsLedger.aggregate([
      { $match: ledgerFilter },
      {
        $group: {
          _id: '$userId',
          totalAmount: { $sum: '$amount' },
          entries: { $sum: 1 },
        },
      },
    ]);
    
    // Get overall total from ledger
    const overallTotal = ledgerAgg.reduce((sum, u) => sum + u.totalAmount, 0);
    const overallTaskCount = logs.length;
    
    // Populate user details for aggregation
    const userIds = ledgerAgg.map(u => u._id);
    const users = await User.find({ _id: { $in: userIds } }).select('identifier');
    const userMap = {};
    users.forEach(u => { userMap[u._id.toString()] = u.identifier; });
    
    const userSummary = ledgerAgg.map(u => ({
      userId: u._id.toString(),
      userIdentifier: userMap[u._id.toString()] || 'Unknown',
      totalAmount: u.totalAmount,
      taskCount: u.entries,
    }));
    
    // Get list of assignable operational users for filter dropdown (main admin only)
    // These are CLIENT users with designations who can be assigned to tasks and earn commissions
    let adminUsers = [];
    if (isMainAdmin) {
      adminUsers = await User.find({ role: ROLES.CLIENT, status: 'ACTIVE', isDeleted: { $ne: true } })
        .select('_id identifier profile')
        .sort({ identifier: 1 });
    }
    
    return res.status(200).json({
      success: true,
      logs: logs.map(l => ({
        id: l._id.toString(),
        userId: l.userId?._id?.toString() || null,
        userIdentifier: l.userId?.identifier || 'Unknown',
        taskId: l.taskId?.toString() || null,
        taskTitle: l.taskTitle,
        amount: l.amount,
        commissionType: l.commissionType,
        commissionValue: l.commissionValue,
        // Payment commission linkage (null/empty for task commission).
        clientId: l.clientId?.toString() || null,
        sourcePaymentType: l.sourcePaymentType || null,
        sourcePaymentId: l.sourcePaymentId?.toString() || null,
        sourceLabel: l.sourceLabel || null,
        baseAmount: l.baseAmount ?? null,
        createdAt: l.createdAt,
      })),
      userSummary,
      overallTotal,
      overallTaskCount,
      adminUsers: adminUsers.map(u => ({ id: u._id.toString(), identifier: u.identifier, name: u.profile?.name || '' })),
      isMainAdmin,
    });
  } catch (err) {
    console.error('[COMMISSIONS] Fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch commissions' });
  }
});

// =============================================================================
// EARNINGS LEDGER SYSTEM
// Immutable append-only financial ledger for computed earnings balance
// =============================================================================

// POST /admin/earnings/adjust - Admin manual adjustment (bonus/deduct/correction)
router.post('/earnings/adjust', async (req, res) => {
  try {
    const { userId, type, amount, note } = req.body;

    // Validate type
    const allowedTypes = ['ADMIN_BONUS', 'ADMIN_DEDUCT', 'ADMIN_CORRECTION'];
    if (!allowedTypes.includes(type)) {
      return res.status(400).json({ error: `Invalid type. Allowed: ${allowedTypes.join(', ')}` });
    }
    if (!userId || !amount || amount <= 0) {
      return res.status(400).json({ error: 'userId and positive amount are required.' });
    }

    // Validate user exists
    const targetUser = await User.findById(userId);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found.' });
    }

    // Determine ledger amount (negative for deductions)
    let ledgerAmount = amount;
    if (type === 'ADMIN_DEDUCT') {
      // Balance protection: prevent deduction exceeding current balance
      const [agg] = await EarningsLedger.aggregate([
        { $match: { userId: new mongoose.Types.ObjectId(userId) } },
        { $group: { _id: null, balance: { $sum: '$amount' } } }
      ]);
      const currentBalance = agg?.balance || 0;
      if (amount > currentBalance) {
        return res.status(400).json({ error: 'Deduction exceeds current earnings balance.', currentBalance });
      }
      ledgerAmount = -amount;
    }

    // Create immutable ledger entry
    const entry = await EarningsLedger.create({
      userId,
      type,
      amount: ledgerAmount,
      note: note || '',
      createdByAdminId: req.user.id,
    });

    // Compute new balance
    const [balAgg] = await EarningsLedger.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(userId) } },
      { $group: { _id: null, balance: { $sum: '$amount' } } }
    ]);

    return res.status(200).json({
      success: true,
      entry: { id: entry._id.toString(), type: entry.type, amount: entry.amount, note: entry.note, createdAt: entry.createdAt },
      newBalance: balAgg?.balance || 0,
    });
  } catch (err) {
    console.error('[EARNINGS-ADJUST] Error:', err.message);
    return res.status(500).json({ error: 'Failed to create earnings adjustment.' });
  }
});

// POST /admin/earnings/backfill-ledger - Backfill EarningsLedger from historical CommissionLog (main admin only)
router.post('/earnings/backfill-ledger', async (req, res) => {
  try {
    // SECURITY: Only main admin can run migration
    const caller = await User.findById(req.user.id).populate('customRole');
    const isMainAdmin = caller && caller.role === 'ADMIN' && !caller.customRole;
    if (!isMainAdmin) {
      return res.status(403).json({ error: 'Only main admin can run this migration.' });
    }

    const { dryRun } = req.body || {};
    const isDryRun = dryRun !== false; // Default to dry run for safety

    console.log(`[BACKFILL-LEDGER] Starting ${isDryRun ? 'DRY RUN' : 'LIVE MIGRATION'}`);

    // Count total CommissionLog entries
    const totalCommissions = await CommissionLog.countDocuments();

    // Count existing EarningsLedger entries linked to CommissionLog
    const existingLedgerCount = await EarningsLedger.countDocuments({
      type: 'COMMISSION_EARNED',
      sourceCommissionLogId: { $exists: true, $ne: null },
    });

    // Fetch all CommissionLog entries
    const allCommissions = await CommissionLog.find({}).sort({ createdAt: 1 }).lean();

    let created = 0;
    let skipped = 0;
    let errors = 0;
    let totalCreatedAmount = 0;
    let totalSkippedAmount = 0;
    const sampleEntries = [];

    for (const commission of allCommissions) {
      try {
        // Check if ledger entry already exists for this commission
        const existingLedger = await EarningsLedger.findOne({
          userId: commission.userId,
          sourceCommissionLogId: commission._id,
          type: 'COMMISSION_EARNED',
        });

        if (existingLedger) {
          skipped++;
          totalSkippedAmount += commission.amount || 0;
          continue;
        }

        // Missing entry found
        if (isDryRun) {
          if (sampleEntries.length < 5) {
            sampleEntries.push({
              userId: commission.userId.toString(),
              amount: commission.amount || 0,
              taskTitle: commission.taskTitle || 'N/A',
            });
          }
          created++;
          totalCreatedAmount += commission.amount || 0;
        } else {
          // Create the ledger entry
          await EarningsLedger.create({
            userId: commission.userId,
            type: 'COMMISSION_EARNED',
            amount: commission.amount || 0,
            sourceTaskId: commission.taskId,
            sourceCommissionLogId: commission._id,
            note: 'Historical backfill from CommissionLog',
          });
          created++;
          totalCreatedAmount += commission.amount || 0;
        }
      } catch (err) {
        errors++;
        console.error(`[BACKFILL-LEDGER] Error processing commission ${commission._id}:`, err.message);
      }
    }

    // Verify a sample user balance
    let verificationSample = null;
    if (!isDryRun && created > 0 && allCommissions.length > 0) {
      const sampleCommission = allCommissions[0];
      const [balanceAgg] = await EarningsLedger.aggregate([
        { $match: { userId: sampleCommission.userId } },
        { $group: { _id: null, balance: { $sum: '$amount' }, entries: { $sum: 1 } } }
      ]);

      const userCommissions = await CommissionLog.find({ userId: sampleCommission.userId });
      const commissionTotal = userCommissions.reduce((sum, c) => sum + (c.amount || 0), 0);

      verificationSample = {
        userId: sampleCommission.userId.toString(),
        commissionLogTotal: commissionTotal,
        commissionLogEntries: userCommissions.length,
        earningsLedgerBalance: balanceAgg?.balance || 0,
        earningsLedgerEntries: balanceAgg?.entries || 0,
        matches: commissionTotal === (balanceAgg?.balance || 0),
      };
    }

    console.log(`[BACKFILL-LEDGER] Complete: ${created} created, ${skipped} skipped, ${errors} errors`);

    return res.status(200).json({
      success: true,
      mode: isDryRun ? 'dry-run' : 'live',
      totalCommissions,
      existingLedgerEntries: existingLedgerCount,
      created,
      skipped,
      errors,
      totalCreatedAmount,
      totalSkippedAmount,
      sampleEntries: sampleEntries.slice(0, 5),
      verificationSample,
    });
  } catch (err) {
    console.error('[BACKFILL-LEDGER] Fatal error:', err.message);
    return res.status(500).json({ error: 'Migration failed: ' + err.message });
  }
});

// GET /admin/earnings/balance/:userId - Computed earnings balance for a user
router.get('/earnings/balance/:userId', async (req, res) => {
  try {
    const { userId } = req.params;
    const [agg] = await EarningsLedger.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(userId) } },
      { $group: { _id: null, balance: { $sum: '$amount' }, entries: { $sum: 1 } } }
    ]);
    return res.status(200).json({
      success: true,
      userId,
      balance: agg?.balance || 0,
      entries: agg?.entries || 0,
    });
  } catch (err) {
    console.error('[EARNINGS-BALANCE] Error:', err.message);
    return res.status(500).json({ error: 'Failed to get earnings balance.' });
  }
});

// GET /admin/earnings/ledger - List ledger entries with filters
router.get('/earnings/ledger', async (req, res) => {
  try {
    const { userId, startDate, endDate, type } = req.query;
    const filter = {};
    if (userId) filter.userId = userId;
    if (type) filter.type = type;
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate + 'T00:00:00.000Z');
      if (endDate) filter.createdAt.$lte = new Date(endDate + 'T23:59:59.999Z');
    }

    const entries = await EarningsLedger.find(filter)
      .populate('userId', 'identifier')
      .populate('createdByAdminId', 'identifier')
      .sort({ createdAt: -1 })
      .limit(500);

    // Compute per-user balances if no userId filter
    let userBalances = [];
    if (!userId) {
      userBalances = await EarningsLedger.aggregate([
        { $group: { _id: '$userId', balance: { $sum: '$amount' }, entries: { $sum: 1 } } },
        { $sort: { balance: -1 } }
      ]);
      const userIds = userBalances.map(u => u._id);
      const users = await User.find({ _id: { $in: userIds } }).select('identifier');
      const userMap = {};
      users.forEach(u => { userMap[u._id.toString()] = u.identifier; });
      userBalances = userBalances.map(u => ({
        userId: u._id.toString(),
        userIdentifier: userMap[u._id.toString()] || 'Unknown',
        balance: u.balance,
        entries: u.entries,
      }));
    }

    return res.status(200).json({
      success: true,
      entries: entries.map(e => ({
        id: e._id.toString(),
        userId: e.userId?._id?.toString() || null,
        userIdentifier: e.userId?.identifier || 'Unknown',
        type: e.type,
        amount: e.amount,
        sourceTaskId: e.sourceTaskId?.toString() || null,
        sourcePaymentType: e.sourcePaymentType || null,
        sourcePaymentId: e.sourcePaymentId?.toString() || null,
        sourceClientId: e.sourceClientId?.toString() || null,
        sourceLabel: e.sourceLabel || null,
        note: e.note,
        createdByAdmin: e.createdByAdminId?.identifier || null,
        createdAt: e.createdAt,
      })),
      userBalances,
    });
  } catch (err) {
    console.error('[EARNINGS-LEDGER] Fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch earnings ledger.' });
  }
});

// GET /admin/earnings/config - Get earnings settings
router.get('/earnings/config', async (req, res) => {
  try {
    const config = await EarningsConfig.getConfig();
    return res.status(200).json({
      success: true,
      config: {
        minimumRedeemAmount: config.minimumRedeemAmount,
        maximumRedeemAmount: config.maximumRedeemAmount,
        redeemEnabled: config.redeemEnabled,
        walletConversionEnabled: config.walletConversionEnabled,
        externalPayoutEnabled: config.externalPayoutEnabled,
      },
    });
  } catch (err) {
    console.error('[EARNINGS-CONFIG] Get error:', err.message);
    return res.status(500).json({ error: 'Failed to get earnings config.' });
  }
});

// PUT /admin/earnings/config - Update earnings settings
router.put('/earnings/config', async (req, res) => {
  try {
    const { minimumRedeemAmount, maximumRedeemAmount, redeemEnabled, walletConversionEnabled, externalPayoutEnabled } = req.body;
    const updates = {};
    if (minimumRedeemAmount !== undefined) updates.minimumRedeemAmount = minimumRedeemAmount;
    if (maximumRedeemAmount !== undefined) updates.maximumRedeemAmount = maximumRedeemAmount;
    if (redeemEnabled !== undefined) updates.redeemEnabled = redeemEnabled;
    if (walletConversionEnabled !== undefined) updates.walletConversionEnabled = walletConversionEnabled;
    if (externalPayoutEnabled !== undefined) updates.externalPayoutEnabled = externalPayoutEnabled;

    const config = await EarningsConfig.updateConfig(updates);
    return res.status(200).json({
      success: true,
      config: {
        minimumRedeemAmount: config.minimumRedeemAmount,
        maximumRedeemAmount: config.maximumRedeemAmount,
        redeemEnabled: config.redeemEnabled,
        walletConversionEnabled: config.walletConversionEnabled,
        externalPayoutEnabled: config.externalPayoutEnabled,
      },
    });
  } catch (err) {
    console.error('[EARNINGS-CONFIG] Update error:', err.message);
    return res.status(500).json({ error: 'Failed to update earnings config.' });
  }
});

// =============================================================================
// EARNINGS REDEEM MANAGEMENT
// =============================================================================

// GET /admin/earnings/redeem-requests - List all redeem requests with filters
router.get('/earnings/redeem-requests', async (req, res) => {
  try {
    const { status, userId, startDate, endDate } = req.query;
    const filter = {};
    if (status) filter.status = status;
    if (userId) filter.userId = userId;
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    const requests = await EarningsRedeemRequest.find(filter)
      .sort({ createdAt: -1 })
      .limit(500)
      .populate('userId', 'identifier email')
      .populate('approvedByAdminId', 'identifier');

    return res.status(200).json({
      success: true,
      requests: requests.map(r => ({
        id: r._id.toString(),
        userId: r.userId?._id?.toString() || '',
        userIdentifier: r.userId?.identifier || 'Unknown',
        userEmail: r.userId?.email || '',
        requestedAmount: r.requestedAmount,
        status: r.status,
        payoutMethod: r.payoutMethod,
        transactionReference: r.transactionReference,
        adminNote: r.adminNote,
        approvedByAdmin: r.approvedByAdminId?.identifier || null,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    });
  } catch (err) {
    console.error('[ADMIN-REDEEM-REQUESTS] Error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch redeem requests.' });
  }
});

// POST /admin/earnings/redeem-approve - Approve a redeem request (wallet or external)
router.post('/earnings/redeem-approve', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { requestId, payoutMethod, transactionReference, adminNote } = req.body || {};

    if (!requestId) return res.status(400).json({ error: 'requestId is required.' });
    if (!payoutMethod || !['WALLET', 'EXTERNAL'].includes(payoutMethod)) {
      return res.status(400).json({ error: 'payoutMethod must be WALLET or EXTERNAL.' });
    }
    if (payoutMethod === 'EXTERNAL' && (!transactionReference || !transactionReference.trim())) {
      return res.status(400).json({ error: 'transactionReference is required for external payouts.' });
    }

    // Find pending request
    const request = await EarningsRedeemRequest.findById(requestId);
    if (!request) return res.status(404).json({ error: 'Redeem request not found.' });
    if (request.status !== 'PENDING') {
      return res.status(400).json({ error: `Request is already ${request.status}. Cannot approve.` });
    }

    // SAFETY: Recompute live balance to prevent double-redeem
    const [agg] = await EarningsLedger.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(request.userId.toString()) } },
      { $group: { _id: null, balance: { $sum: '$amount' } } }
    ]);
    const currentBalance = agg?.balance || 0;

    if (request.requestedAmount > currentBalance) {
      return res.status(400).json({ error: `Insufficient earnings balance. Current: ${currentBalance} credits, Requested: \u20b9${request.requestedAmount}.` });
    }

    const ledgerType = payoutMethod === 'WALLET' ? 'REDEEM_TO_WALLET' : 'EXTERNAL_PAYOUT';
    const newStatus = payoutMethod === 'WALLET' ? 'APPROVED_WALLET' : 'APPROVED_EXTERNAL';
    const ledgerEntryIds = [];

    // Try transactional approach
    try {
      const session = await mongoose.startSession();
      try {
        await session.withTransaction(async () => {
          // 1. Create ledger deduction
          const [ledgerEntry] = await EarningsLedger.create([{
            userId: request.userId,
            type: ledgerType,
            amount: -Math.abs(request.requestedAmount),
            note: adminNote || `Redeem ${payoutMethod.toLowerCase()} - approved`,
            createdByAdminId: adminId,
          }], { session });
          ledgerEntryIds.push(ledgerEntry._id);

          // 2. If WALLET: credit wallet
          if (payoutMethod === 'WALLET') {
            let wallet = await Wallet.findOne({ clientId: request.userId }).session(session);
            if (!wallet) {
              wallet = await Wallet.create([{ clientId: request.userId, balance: 0 }], { session });
              wallet = wallet[0];
            }
            await Wallet.findByIdAndUpdate(wallet._id, { $inc: { walletCredits: request.requestedAmount } }, { session });
            await WalletTransaction.create([{
              walletId: wallet._id,
              type: TRANSACTION_TYPES.EARNINGS_REDEEM,
              amount: request.requestedAmount,
              description: `Earnings redeem to wallet (\u20b9${request.requestedAmount})`,
              referenceId: request._id,
            }], { session });
          }

          // 3. Update request status
          request.status = newStatus;
          request.payoutMethod = payoutMethod;
          request.transactionReference = transactionReference || null;
          request.adminNote = adminNote || '';
          request.approvedByAdminId = adminId;
          request.relatedLedgerEntryIds = ledgerEntryIds;
          await request.save({ session });
        });
      } finally {
        session.endSession();
      }
    } catch (txErr) {
      console.warn('[EARNINGS-REDEEM] Transaction not supported — running in fallback mode');

      // ATOMIC STATUS LOCK: prevent double-approval race condition
      const lockedRequest = await EarningsRedeemRequest.findOneAndUpdate(
        { _id: requestId, status: 'PENDING' },
        {
          $set: {
            status: newStatus,
            payoutMethod,
            transactionReference: transactionReference || null,
            adminNote: adminNote || '',
            approvedByAdminId: adminId,
          },
        },
        { new: true }
      );

      if (!lockedRequest) {
        return res.status(400).json({ error: 'Request was already processed.' });
      }

      // 1. Ledger deduction
      const ledgerEntry = await EarningsLedger.create({
        userId: request.userId,
        type: ledgerType,
        amount: -Math.abs(request.requestedAmount),
        note: adminNote || `Redeem ${payoutMethod.toLowerCase()} - approved`,
        createdByAdminId: adminId,
      });
      ledgerEntryIds.push(ledgerEntry._id);

      // 2. If WALLET: credit wallet
      if (payoutMethod === 'WALLET') {
        let wallet = await Wallet.findOne({ clientId: request.userId });
        if (!wallet) {
          wallet = await Wallet.create({ clientId: request.userId, balance: 0, walletCredits: 0, subscriptionCredits: 0 });
        }
        await Wallet.findByIdAndUpdate(wallet._id, { $inc: { walletCredits: request.requestedAmount } });
        await WalletTransaction.create({
          walletId: wallet._id,
          type: TRANSACTION_TYPES.EARNINGS_REDEEM,
          amount: request.requestedAmount,
          description: `Earnings redeem to wallet (\u20b9${request.requestedAmount})`,
          referenceId: request._id,
        });
      }

      // 3. Link ledger entries to request (status already set atomically above)
      await EarningsRedeemRequest.findByIdAndUpdate(requestId, {
        $set: { relatedLedgerEntryIds: ledgerEntryIds },
      });
    }

    // Compute new balance
    const [newAgg] = await EarningsLedger.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(request.userId.toString()) } },
      { $group: { _id: null, balance: { $sum: '$amount' } } }
    ]);

    return res.status(200).json({
      success: true,
      message: `Redeem request approved via ${payoutMethod}.`,
      newBalance: newAgg?.balance || 0,
    });
  } catch (err) {
    console.error('[ADMIN-REDEEM-APPROVE] Error:', err.message);
    return res.status(500).json({ error: 'Failed to approve redeem request.' });
  }
});

// POST /admin/earnings/redeem-reject - Reject a redeem request
router.post('/earnings/redeem-reject', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { requestId, adminNote } = req.body || {};

    if (!requestId) return res.status(400).json({ error: 'requestId is required.' });

    const request = await EarningsRedeemRequest.findById(requestId);
    if (!request) return res.status(404).json({ error: 'Redeem request not found.' });
    if (request.status !== 'PENDING') {
      return res.status(400).json({ error: `Request is already ${request.status}. Cannot reject.` });
    }

    // No ledger deduction for rejection
    request.status = 'REJECTED';
    request.adminNote = adminNote || '';
    request.approvedByAdminId = adminId;
    await request.save();

    return res.status(200).json({
      success: true,
      message: 'Redeem request rejected.',
    });
  } catch (err) {
    console.error('[ADMIN-REDEEM-REJECT] Error:', err.message);
    return res.status(500).json({ error: 'Failed to reject redeem request.' });
  }
});

// =============================================================================
// PROGRESS ICON LIBRARY SYSTEM
// Dedicated collection for progress bar icons (admin-only)
// =============================================================================

// GET /admin/progress-icons - List all icons in library
router.get('/progress-icons', async (req, res) => {
  try {
    const icons = await ProgressIconLibrary.find()
      .sort({ createdAt: -1 })
      .select('_id name url createdAt');
    
    return res.json({
      success: true,
      icons: icons.map(icon => ({
        _id: icon._id.toString(),
        name: icon.name,
        url: icon.url,
        createdAt: icon.createdAt,
      })),
    });
  } catch (err) {
    console.error('[PROGRESS ICONS LIST ERROR]', err);
    return res.status(500).json({ error: 'Failed to load icon library' });
  }
});

// POST /admin/progress-icons - Upload new icon to library
router.post('/progress-icons', async (req, res) => {
  try {
    const { name, url, publicId } = req.body;
    
    if (!name || !url || !publicId) {
      return res.status(400).json({ error: 'Name, URL, and publicId are required' });
    }
    
    const icon = new ProgressIconLibrary({
      name: name.trim(),
      url: url.trim(),
      publicId: publicId.trim(),
      uploadedBy: req.user.id,
    });
    
    await icon.save();
    
    return res.status(201).json({
      success: true,
      icon: {
        _id: icon._id.toString(),
        name: icon.name,
        url: icon.url,
        createdAt: icon.createdAt,
      },
    });
  } catch (err) {
    console.error('[PROGRESS ICON UPLOAD ERROR]', err);
    return res.status(500).json({ error: 'Failed to save icon' });
  }
});

// DELETE /admin/progress-icons/:iconId - Remove icon from library
router.delete('/progress-icons/:iconId', async (req, res) => {
  try {
    const { iconId } = req.params;
    
    if (!mongoose.Types.ObjectId.isValid(iconId)) {
      return res.status(400).json({ error: 'Invalid icon ID' });
    }
    
    const icon = await ProgressIconLibrary.findById(iconId);
    if (!icon) {
      return res.status(404).json({ error: 'Icon not found' });
    }
    
    // Delete from Cloudinary
    const { v2: cloudinary } = require('cloudinary');
    try {
      await cloudinary.uploader.destroy(icon.publicId);
    } catch (cloudErr) {
      console.warn('[CLOUDINARY DELETE WARNING]', cloudErr.message);
      // Continue even if Cloudinary delete fails
    }
    
    await ProgressIconLibrary.findByIdAndDelete(iconId);
    
    return res.json({
      success: true,
      message: 'Icon deleted successfully',
    });
  } catch (err) {
    console.error('[PROGRESS ICON DELETE ERROR]', err);
    return res.status(500).json({ error: 'Failed to delete icon' });
  }
});

// =======================================================================
// PUSH NOTIFICATION - DEVICE TOKEN MANAGEMENT
// =======================================================================

// GET /admin/push-status - Diagnostic endpoint for push notification status
router.get('/push-status', async (req, res) => {
  try {
    const pushService = require('../services/pushNotificationService');
    
    // Check Firebase status
    const firebaseReady = pushService.isFirebaseReady();
    
    // Get token counts
    const tokenCounts = await pushService.getTokenCounts();
    
    // Get some sample tokens (for debugging)
    const adminTokens = await DeviceToken.find({ role: 'admin', isActive: true })
      .select('userId token createdAt lastUsed')
      .lean();
    const clientTokens = await DeviceToken.find({ role: 'client', isActive: true })
      .select('userId token createdAt lastUsed')
      .lean();
    
    const status = {
      firebaseInitialized: firebaseReady,
      tokenCounts: {
        admin: tokenCounts.adminCount,
        client: tokenCounts.clientCount,
        total: tokenCounts.adminCount + tokenCounts.clientCount
      },
      adminTokens: adminTokens.map(t => ({
        userId: t.userId,
        tokenPreview: t.token ? t.token.substring(0, 30) + '...' : 'null',
        createdAt: t.createdAt,
        lastUsed: t.lastUsed
      })),
      clientTokens: clientTokens.map(t => ({
        userId: t.userId,
        tokenPreview: t.token ? t.token.substring(0, 30) + '...' : 'null',
        createdAt: t.createdAt,
        lastUsed: t.lastUsed
      }))
    };
    
    console.log('[PUSH] Status check:', JSON.stringify(status, null, 2));
    return res.json(status);
  } catch (err) {
    console.error('[PUSH] Status check error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// POST /admin/device-token - Save device token for push notifications
router.post('/device-token', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { token, platform } = req.body || {};

    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Token is required' });
    }

    console.log(`[PUSH] Saving device token for admin ${adminId}`);
    console.log(`[PUSH] Token: ${token.substring(0, 30)}...`);

    // Guard: skip registration if user has disabled push notifications in DB
    const userForPush = await User.findById(adminId).select('preferences').lean();
    if (userForPush?.preferences?.pushNotifications === false) {
      console.log(`[PUSH] Push notifications disabled in DB for admin ${adminId} - skipping token registration`);
      return res.json({ success: true, skipped: true });
    }

    // Upsert token (update if exists, create if new)
    const result = await DeviceToken.findOneAndUpdate(
      { token },
      {
        userId: adminId,
        token,
        role: 'admin',  // Mark as admin token
        platform: platform || 'web',
        userAgent: req.headers['user-agent'],
        isActive: true,
        lastUsed: new Date()
      },
      { upsert: true, new: true }
    );

    console.log(`[PUSH] ✅ Device token saved for admin ${adminId} with role=admin`);
    console.log(`[PUSH] Token document:`, { id: result._id, userId: result.userId, role: result.role, isActive: result.isActive });
    
    return res.json({ success: true });
  } catch (err) {
    console.error('[PUSH] Save device token error:', err.message);
    return res.status(500).json({ error: 'Failed to save device token' });
  }
});

// POST /admin/push-test - Send test push notification
router.post('/push-test', async (req, res) => {
  try {
    const pushService = require('../services/pushNotificationService');
    const { role, userId, message } = req.body || {};
    
    const notification = {
      title: 'Test Notification - Go Viral Ads',
      body: message || 'This is a test push notification'
    };
    
    const data = {
      type: 'test',
      url: '/support'
    };
    
    let result;
    if (role) {
      console.log(`[PUSH] Test send to all ${role}s`);
      result = await pushService.sendToRole(role, notification, data);
    } else if (userId) {
      console.log(`[PUSH] Test send to user ${userId}`);
      result = await pushService.sendToUser(userId, notification, data);
    } else {
      return res.status(400).json({ error: 'Provide role or userId' });
    }
    
    return res.json({ success: true, result });
  } catch (err) {
    console.error('[PUSH] Test send error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// DELETE /admin/device-token - Remove device token (logout/disable notifications)
router.delete('/device-token', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { token } = req.body || {};

    if (!token) {
      return res.status(400).json({ error: 'Token is required' });
    }

    await DeviceToken.findOneAndUpdate(
      { token, userId: adminId },
      { $set: { isActive: false } }
    );

    console.log(`[PUSH] Device token removed for admin ${adminId}`);
    return res.json({ success: true });
  } catch (err) {
    console.error('[PUSH] Remove device token error:', err.message);
    return res.status(500).json({ error: 'Failed to remove device token' });
  }
});

// PATCH /admin/push-preference - Save push notification preference to database
router.patch('/push-preference', async (req, res) => {
  try {
    const adminId = req.user.id;
    const { pushEnabled } = req.body || {};

    if (typeof pushEnabled !== 'boolean') {
      return res.status(400).json({ error: 'pushEnabled must be a boolean' });
    }

    await User.findByIdAndUpdate(adminId, {
      $set: { 'preferences.pushNotifications': pushEnabled }
    });

    console.log(`[PUSH] Push preference saved for admin ${adminId}: ${pushEnabled}`);
    return res.json({ success: true });
  } catch (err) {
    console.error('[PUSH] Save push preference error:', err.message);
    return res.status(500).json({ error: 'Failed to save push preference' });
  }
});

// ==================== PENDING CLIENT REGISTRATIONS ====================

// GET /admin/pending-clients - List pending client registrations
router.get('/pending-clients', async (req, res) => {
  try {
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const pendingClients = await User.find({
      role: 'CLIENT',
      status: 'PENDING_APPROVAL',
      isDeleted: { $ne: true },
    }).select('identifier profile createdAt').sort({ createdAt: -1 });

    return res.json({
      clients: pendingClients.map(u => ({
        id: u._id,
        email: u.identifier,
        name: u.profile?.name || '',
        company: u.profile?.company || '',
        phone: u.profile?.phone || '',
        registeredAt: u.createdAt,
      })),
    });
  } catch (err) {
    console.error('[PENDING] List error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch pending registrations' });
  }
});

// POST /admin/pending-clients/:clientId/approve - Approve a pending client
router.post('/pending-clients/:clientId/approve', async (req, res) => {
  try {
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const client = await User.findById(req.params.clientId);
    if (!client || client.role !== 'CLIENT') {
      return res.status(404).json({ error: 'Client not found' });
    }
    if (client.status !== 'PENDING_APPROVAL') {
      return res.status(400).json({ error: 'Client is not pending approval' });
    }

    client.status = 'ACTIVE';
    await client.save();

    // The account is already active: the confirmation email is fire-and-forget
    // so a provider failure can never roll back or block the decision. The
    // idempotency key keeps a retried approval from sending a second email.
    void emailService.notifyAccount('account-approved', client.email || client.identifier, () =>
      emailService.sendAccountApproved(client.email || client.identifier, {
        customerName: client.profile?.name || '',
        customerEmail: client.identifier,
        loginUrl: `${process.env.CLIENT_URL || 'https://goviralads.com'}/login`,
      }, { idempotencyKey: `account-approved-${client._id}` })
    );

    console.log(`[PENDING] Approved client: ${client.identifier} by admin ${req.user.id}`);
    return res.json({ success: true, message: 'Client approved successfully' });
  } catch (err) {
    console.error('[PENDING] Approve error:', err.message);
    return res.status(500).json({ error: 'Failed to approve client' });
  }
});

// POST /admin/pending-clients/:clientId/reject - Reject a pending client
router.post('/pending-clients/:clientId/reject', async (req, res) => {
  try {
    const _caller = await User.findById(req.user.id).populate('customRole');
    if (!_caller || _caller.customRole) return res.status(403).json({ error: 'Forbidden' });

    const client = await User.findById(req.params.clientId);
    if (!client || client.role !== 'CLIENT') {
      return res.status(404).json({ error: 'Client not found' });
    }
    if (client.status !== 'PENDING_APPROVAL') {
      return res.status(400).json({ error: 'Client is not pending approval' });
    }

    // Soft delete the rejected client
    client.status = 'DISABLED';
    client.isDeleted = true;
    client.deletedAt = new Date();
    client.originalIdentifier = client.identifier;
    await client.save();

    // Rejection notice: fire-and-forget, and deliberately free of any internal
    // review note, admin identity or reason beyond the decision itself.
    // SUPPORT_EMAIL is intentionally independent of ADMIN_EMAIL: changing the
    // signup notification recipient must not change the support contact shown
    // in rejection emails.
    void emailService.notifyAccount('account-rejected', client.email || client.identifier, () =>
      emailService.sendAccountRejected(client.email || client.identifier, {
        customerName: client.profile?.name || '',
        supportEmail: process.env.SUPPORT_EMAIL || 'admin@goviralads.com',
      }, { idempotencyKey: `account-rejected-${client._id}` })
    );

    console.log(`[PENDING] Rejected client: ${client.identifier} by admin ${req.user.id}`);
    return res.json({ success: true, message: 'Client rejected successfully' });
  } catch (err) {
    console.error('[PENDING] Reject error:', err.message);
    return res.status(500).json({ error: 'Failed to reject client' });
  }
});

module.exports = router;
