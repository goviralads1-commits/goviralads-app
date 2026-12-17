const express = require('express');
const { validCreditPrice, upiPrice, nonDirectPurchaseError, publicCommerce, serviceSnapshot, clientOrderItems } = require('../utils/planCommerce');
const mongoose = require('mongoose');
const crypto = require('crypto');
const Wallet = require('../models/Wallet');
const creditLots = require('../services/creditLotService');
const { WalletTransaction, TRANSACTION_TYPES } = require('../models/WalletTransaction');
const { RechargeRequest, RECHARGE_STATUS } = require('../models/RechargeRequest');
const { RechargeIntent, RECHARGE_INTENT_STATUS, PAYMENT_INTENT_PURPOSE } = require('../models/RechargeIntent');
const Settings = require('../models/Settings');
const { Task, TASK_STATUS } = require('../models/Task');
const { Category } = require('../models/Category');
const TaskTemplate = require('../models/TaskTemplate');
const Subscription = require('../models/Subscription');
const Notice = require('../models/Notice');
const { Order, ORDER_STATUS, PAYMENT_STATUS } = require('../models/Order');
const { Invoice, INVOICE_STATUS } = require('../models/Invoice');
const CreditPlan = require('../models/CreditPlan');
const UserSubscription = require('../models/UserSubscription');
const Coupon = require('../models/Coupon');
const { SubscriptionRequest, SUBSCRIPTION_REQUEST_STATUS } = require('../models/SubscriptionRequest');
const billingService = require('../services/billingService');
const pdfService = require('../services/pdfService');
const User = require('../models/User');
const OfficeConfig = require('../models/OfficeConfig');
const { hashPassword, verifyPassword } = require('../services/passwordService');
const { purchaseTaskFromTemplate, getClientTeamAssignedUsers } = require('../services/taskService');
const { getClientWalletSummary, getClientTaskSummary, getClientRecentActivity } = require('../services/reportingService');
const { getNotificationsForUser, markNotificationAsRead, markAllNotificationsAsRead, createNotification, getUnreadCount, NOTIFICATION_TYPES, ENTITY_TYPES } = require('../services/notificationService');
const { authenticateJWT } = require('../middleware/auth');
const { requireClient } = require('../middleware/authorization');
const DeviceToken = require('../models/DeviceToken');
const Notification = require('../models/Notification');
const CommissionLog = require('../models/CommissionLog');
const { Employee } = require('../models/Employee');
const { ClientEmployeeAssignment } = require('../models/ClientEmployeeAssignment');
const pushNotificationService = require('../services/pushNotificationService');
// Daily Task capacity / booking control (see services/planBookingService.js)
const planBookingService = require('../services/planBookingService');
// Client-controlled plan availability alerts (per client, per plan).
const planAvailabilityNotifications = require('../services/planAvailabilityNotificationService');
const EarningsLedger = require('../models/EarningsLedger');
const EarningsConfig = require('../models/EarningsConfig');
const EarningsRedeemRequest = require('../models/EarningsRedeemRequest');
const { computeCreditDelta } = require('../utils/transactionHelpers');
const mediaStorage = require('../services/mediaStorageService');
const { orderContentFiles } = require('../utils/orderContent');
const { getOrderPaymentEligibility } = require('../utils/orderPaymentEligibility');
// COMMISSION SETTLEMENT: shared completion settlement — the SAME calculation
// and ledger writer as the admin completion paths. projectUserCommission is
// the read-only pre-completion preview of that SAME calculation (display-only).
const { settleTaskCommissionOnCompletion, projectUserCommission } = require('../services/commissionService');

const router = express.Router();

router.use(authenticateJWT);
router.use(requireClient);

// ===== Wallet recharge UPI helpers =====
// Server-issued order reference: RCG-YYYYMMDD-XXXXXX, using an alphabet without
// visually ambiguous characters (no I/O/0/1). The unique index on the model is
// the actual guarantee; this only produces the value.
const RECHARGE_REFERENCE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateRechargeReference() {
  const now = new Date();
  const day = `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}`;
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += RECHARGE_REFERENCE_ALPHABET[bytes[i] % RECHARGE_REFERENCE_ALPHABET.length];
  }
  return `RCG-${day}-${suffix}`;
}

// Standard UPI deep link. The VPA is already restricted to [a-zA-Z0-9._-] and
// a bank handle by the settings validator, so it is emitted as-is (some PSPs
// expect the "@" readable). Every other value is URI-encoded.
function buildUpiPaymentUri({ upiId, payeeName, amount, reference }) {
  const parts = [
    `pa=${upiId}`,
    `pn=${encodeURIComponent(payeeName || 'Go Viral Ads')}`,
    `am=${encodeURIComponent(Number(amount).toFixed(2))}`,
    'cu=INR',
    `tn=${encodeURIComponent(reference)}`,
    `tr=${encodeURIComponent(reference)}`,
  ];
  return `upi://pay?${parts.join('&')}`;
}

function serializeRechargeIntent(intent) {
  const purpose = intent.purpose || PAYMENT_INTENT_PURPOSE.WALLET_RECHARGE;
  return {
    id: intent._id.toString(),
    purpose,
    planId: intent.planId?.toString() || null,
    planName: intent.subscriptionSnapshot?.planName || intent.planLabel || null,
    creditPool: intent.subscriptionSnapshot?.creditPool || null,
    validityDays: intent.subscriptionSnapshot?.creditPool === 'WALLET' ? null : intent.subscriptionSnapshot?.planValidityDays ?? null,
    // Credits agreed at checkout (base + plan bonus + any bonus-coupon credits).
    // Admin approval grants exactly this number from the same snapshot.
    totalCredits: intent.subscriptionSnapshot?.totalCredits ?? null,
    amount: intent.amount,
    reference: intent.reference,
    upiUri: intent.upiUri,
    upiId: intent.upiIdSnapshot,
    payeeName: intent.upiPayeeNameSnapshot || 'Go Viral Ads',
    status: intent.status,
    expiresAt: intent.expiresAt,
    createdAt: intent.createdAt,
  };
}

function serializeRechargeRequest(request) {
  return {
    id: request._id.toString(),
    amount: request.amount,
    paymentReference: request.paymentReference,
    reference: request.reference || null,
    // Legacy UPI requests predate this field but still carry an intentId.
    paymentMethod: request.paymentMethod || (request.intentId ? 'UPI' : null),
    status: request.status,
    createdAt: request.createdAt,
  };
}

// Reads only the payment fields the client needs. Never blocks the wallet load.
async function getClientPaymentConfig() {
  try {
    const settings = await Settings.findOne({ key: 'global' })
      .select('upiEnabled upiId upiPayeeName')
      .lean()
      .exec();
    if (!settings) return { enabled: false, upiId: '', payeeName: 'Go Viral Ads' };
    const upiId = settings.upiId ? String(settings.upiId).trim() : '';
    return {
      enabled: Boolean(settings.upiEnabled) && Boolean(upiId),
      upiId,
      payeeName: (settings.upiPayeeName || '').trim() || 'Go Viral Ads',
    };
  } catch (err) {
    console.error('[WALLET] payment config lookup failed:', err.message);
    return { enabled: false, upiId: '', payeeName: 'Go Viral Ads' };
  }
}

// Same settings document and availability rule as wallet recharge: UPI is
// usable only when it is enabled AND a UPI ID is configured.
async function getUpiPaymentSettings() {
  const settings = await Settings.findOne({ key: 'global' })
    .select('upiEnabled upiId upiPayeeName')
    .lean()
    .exec();
  const upiId = settings?.upiId ? String(settings.upiId).trim() : '';
  if (!settings || !settings.upiEnabled || !upiId) return null;
  return { upiId, payeeName: (settings.upiPayeeName || '').trim() || 'Go Viral Ads' };
}

// Subscription payments share the recharge reference format but use a distinct
// prefix so an admin can tell a plan payment from a wallet top-up at a glance.
function generateSubscriptionReference() {
  return generateRechargeReference().replace(/^RCG-/, 'SUB-');
}

// A service-plan order paid by UPI gets its own prefix for the same reason:
// the bank statement line, the admin queue and the client see the intent.
function generatePlanPurchaseReference() {
  return generateRechargeReference().replace(/^RCG-/, 'PLN-');
}

// Plan pricing + coupon maths for the UPI intent. Mirrors the existing manual
// purchase endpoint exactly (same discount rounding, same bonus addition), so
// the amount paid is the amount recorded.
async function buildSubscriptionOrder(plan, couponCode) {
  const planCredits = Number(plan.credits) || 0;
  const planBonusCredits = Number(plan.bonusCredits) || 0;

  let finalPrice = Number(plan.price) || 0;
  let totalCredits = planCredits + planBonusCredits;
  let couponDiscount = 0;
  let appliedCouponCode = null;

  if (couponCode) {
    const now = new Date();
    const coupon = await Coupon.findOne({ code: String(couponCode).toUpperCase().trim() }).exec();
    if (!coupon) return { error: 'Invalid coupon code' };
    if (!coupon.isActive) return { error: 'Coupon is not active' };
    if (coupon.expiryDate && coupon.expiryDate < now) {
      return { error: 'Coupon has expired' };
    }
    appliedCouponCode = coupon.code;
    if (coupon.type === 'discount') {
      couponDiscount = coupon.value;
      finalPrice = Math.max(0, finalPrice * (1 - coupon.value / 100));
      finalPrice = Math.round(finalPrice * 100) / 100;
    } else if (coupon.type === 'bonus') {
      totalCredits += coupon.value;
    }
  }

  return {
    creditPool: plan.type === 'PACK' ? 'WALLET' : 'SUBSCRIPTION',
    planCredits,
    planBonusCredits,
    planValidityDays: Number(plan.validityDays) || 30,
    finalPrice,
    totalCredits,
    couponDiscount,
    appliedCouponCode,
  };
}

// Serialized shape of the PENDING_APPROVAL Order created when a client pays
// for service plans by UPI. The amount and reference always come from the
// stored order (built from the intent snapshot), never from the request body.
function serializePlanPurchaseOrder(order) {
  return {
    id: order._id.toString(),
    orderId: order.orderId,
    amount: order.totalAmount,
    reference: order.paymentReference || null,
    paymentMethod: order.paymentMethod,
    paymentStatus: order.paymentStatus,
    // True only when the client told us they paid. It is never a verification:
    // Admin bank-receipt approval still decides the final payment status.
    paymentClaimed: Boolean(order.clientPaymentClaimedAt),
    status: order.orderStatus,
    createdAt: order.createdAt,
  };
}

// Event A – "UPI Checkout Started". Fired when the client picks UPI and the
// server issues the payment window, i.e. BEFORE any payment attempt exists.
// At most once per window: the intent is claimed with a conditional atomic
// update, so API retries, replays or page refreshes can never notify twice.
// This event never implies that a payment was attempted or succeeded.
async function notifyAdminPlanCheckoutStarted(intent, clientId) {
  try {
    const claimed = await RechargeIntent.findOneAndUpdate(
      { _id: intent._id, checkoutNotifiedAt: null },
      { $set: { checkoutNotifiedAt: new Date() } },
      { new: true }
    ).exec();
    if (!claimed) return;

    const { mainAdminIdentifier } = require('../config');
    const adminUser = await User.findOne({ identifier: mainAdminIdentifier }).exec();
    if (!adminUser) return;

    const clientUser = await User.findById(clientId).select('identifier profile.name').lean().exec();
    const clientLabel = clientUser?.profile?.name || clientUser?.identifier || 'Client';

    await createNotification({
      recipientId: adminUser._id,
      type: NOTIFICATION_TYPES.NEW_ORDER,
      title: 'UPI Checkout Started – Plan Order',
      message: `Client: ${clientLabel} · Payable: ₹${claimed.amount} · Reference: ${claimed.reference} · Event status: UPI checkout started – payment NOT attempted yet. No order exists and no credits were deducted.`,
      notifyByPush: true,
      // No Order exists yet, so this opens the Plan Requests queue in Wallet
      // Management, where plan payment requests are reviewed.
      pushUrl: '/wallet?tab=planRequests',
    });
  } catch (err) {
    console.error('[UPI CHECKOUT STARTED] Admin notification failed:', err.message);
  }
}

// Validates the cart and builds the exact order items the client is paying for.
// This deliberately runs BEFORE a QR is issued, so a plan that went inactive can
// never be paid for. It never touches the wallet, the plans or any order — the
// wallet checkout keeps its own endpoint and its own atomic deduction path
// untouched. Plan purchases collect no content at checkout: the link, the
// instructions and the files are collected in the Task View chat after approval.
async function buildPlanPurchaseDraft(rawItems, clientId) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { error: 'items array is required', status: 400 };
  }

  const uniquePlanIds = [...new Set(rawItems.map(item => String(item.planId || '')))];
  if (uniquePlanIds.some(id => !mongoose.Types.ObjectId.isValid(id))) {
    return { error: 'One or more plans not found', status: 404 };
  }

  const plans = await Task.find({ _id: { $in: uniquePlanIds } }).populate('categoryId').exec();
  if (plans.length !== uniquePlanIds.length) {
    return { error: 'One or more plans not found', status: 404 };
  }

  const planMap = {};
  plans.forEach(plan => { planMap[plan._id.toString()] = plan; });

  for (const plan of plans) {
    if (!plan.isListedInPlans) return { error: `${plan.title} is not a purchasable plan`, status: 400 };
    if (plan.clientId !== null) return { error: `${plan.title} is no longer available`, status: 400 };
    if (!plan.isActivePlan) return { error: `${plan.title} is not active`, status: 400 };
    const modeError = nonDirectPurchaseError(plan);
    if (modeError) return { ...modeError, status: 400 };
    if (upiPrice(plan) === null) return { error: `Direct UPI pricing for ${plan.title} is awaiting Admin configuration. Credit purchase remains available.`, status: 400 };

    const visibility = plan.visibility || 'PUBLIC';
    if (visibility === 'HIDDEN') return { error: `${plan.title} is not available`, status: 400 };
    if (visibility === 'SELECTED') {
      const isAllowed = (plan.allowedClients || []).some(id => id.toString() === clientId);
      if (!isAllowed) return { error: `You are not eligible for ${plan.title}`, status: 403 };
    }
    if (plan.targetClients && plan.targetClients.length > 0) {
      const isTargeted = plan.targetClients.some(targetId => targetId.toString() === clientId);
      if (!isTargeted) return { error: `You are not eligible for ${plan.title}`, status: 403 };
    }
  }

  const orderItems = [];
  let totalPrice = 0;

  rawItems.forEach((item, index) => {
    const plan = planMap[String(item.planId)];
    const quantity = Math.max(1, parseInt(item.quantity) || 1);
    const unitPrice = upiPrice(plan);
    const itemTotalPrice = Math.round(unitPrice * quantity * 100) / 100;
    totalPrice = Math.round((totalPrice + itemTotalPrice) * 100) / 100;

    orderItems.push({
      planId: plan._id,
      planTitle: plan.title,
      planImage: plan.featureImage || (plan.planMedia && plan.planMedia[0]?.url) || null,
      planIcon: plan.icon || '📦',
      categoryId: plan.categoryId?._id || null,
      categoryName: plan.categoryId?.name || null,
      quantity,
      unitPrice,
      originalPrice: null,
      totalPrice: itemTotalPrice,
      planSnapshot: {
        ...serviceSnapshot(plan),
        description: plan.description || '',
        creditCost: plan.creditCost || 0,
        publicNotes: plan.publicNotes || '',
        progressMode: plan.progressMode || 'AUTO',
        progressTarget: plan.progressTarget || 100,
        milestones: plan.milestones || [],
        autoCompletionCap: plan.autoCompletionCap || 100,
        allowAssignedMilestoneEdit: plan.allowAssignedMilestoneEdit === true,
        internalNotes: plan.internalNotes || '',
        priority: plan.priority || 'Medium',
        showQuantityToClient: plan.showQuantityToClient !== false,
        showCreditsToClient: plan.showCreditsToClient !== false,
        customInputLabel: plan.customInputLabel || '',
        defaultAssignedUsers: plan.defaultAssignedUsers || [],
        defaultCommissionRoles: plan.defaultCommissionRoles || [],
        defaultCostBreakdown: plan.defaultCostBreakdown || { expenses: 0, tax: 0, other: 0 },
        commissionBaseAmount: plan.commissionBaseAmount || null,
        deliveryDuration: plan.deliveryDuration || null,
      },
      // Plan purchases start empty: content is collected in the Task View chat.
      inputs: [],
    });
  });

  return { orderItems, totalPrice };
}

// Subscription requests carry a payment method and reference so the admin can
// verify the bank credit. `amount` is included because the shared UPI panel
// renders it for both wallet and subscription attempts.
function serializeSubscriptionRequest(request) {
  return {
    id: request._id.toString(),
    planId: request.planId?.toString() || null,
    planName: request.planName,
    creditPool: request.creditPool || 'SUBSCRIPTION',
    amount: request.finalPrice,
    finalPrice: request.finalPrice,
    totalCredits: request.totalCredits,
    reference: request.transactionId || null,
    paymentMethod: request.paymentMethod || null,
    status: request.status,
    createdAt: request.createdAt,
  };
}

// GAP-FIX: the AUTO-mode completion transitions on client reads used to create NO
// completion record, so the actual completion time was lost. Mirror the exact
// notification conventions of the admin completion paths (admin.js): a
// TASK_STATUS_CHANGED notification to the task owner and a TASK_COMPLETED
// notification to the main admin. The persisted TASK_COMPLETED record is the
// authoritative actual-completion timestamp consumed by the workflow timelines.
// Only ever called at the real transition INTO COMPLETED (guarded by the caller).
async function notifyAutoCompletion(task) {
  if (!task || !task.clientId) return;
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
    console.error('[AUTO-COMPLETE] Failed to notify client:', notifErr.message);
  }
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
    console.error('[AUTO-COMPLETE] Failed to notify admin:', notifErr.message);
  }
}

router.get('/wallet', async (req, res) => {
  try {
    const clientId = req.user.id;

    const wallet = await Wallet.findOne({ clientId }).exec();

    if (!wallet) {
      return res.status(404).json({ error: 'Wallet not found' });
    }

    // Check if subscription is expired
    const now = new Date();
    const subNotExpired = wallet.subscriptionExpiresAt && new Date(wallet.subscriptionExpiresAt) > now;
    const activeSubCredits = subNotExpired ? (wallet.subscriptionCredits || 0) : 0;

    // SINGLE SOURCE OF TRUTH: walletCredits only (ignore legacy balance)
    const walletCredits = wallet.walletCredits || 0;
    const totalCredits = activeSubCredits + walletCredits;

    // UPI recharge availability travels with the existing wallet payload so the
    // client never needs another request. Read-only; no wallet effect.
    const paymentConfig = await getClientPaymentConfig();

    const limit = parseInt(req.query.limit) || 20;
    const page = parseInt(req.query.page) || 1;
    const skip = (page - 1) * limit;

    // Build query filter
    const queryFilter = {
      walletId: wallet._id,
      isHidden: { $ne: true }  // Don't show hidden admin adjustments
    };

    // Optional date filtering (applied at database level before pagination)
    if (req.query.dateFrom || req.query.dateTo) {
      queryFilter.createdAt = {};
      if (req.query.dateFrom) {
        queryFilter.createdAt.$gte = new Date(req.query.dateFrom);
      }
      if (req.query.dateTo) {
        // Inclusive end: set to end of day (23:59:59.999)
        const endDate = new Date(req.query.dateTo);
        endDate.setHours(23, 59, 59, 999);
        queryFilter.createdAt.$lte = endDate;
      }
    }

    const transactions = await WalletTransaction.find(queryFilter)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .exec();

    const totalTransactions = await WalletTransaction.countDocuments(queryFilter).exec();

    return res.status(200).json({
      balance: totalCredits, // totalCredits for backward compatibility
      subscriptionCredits: activeSubCredits,
      walletCredits: walletCredits,
      totalCredits: totalCredits,
      subscriptionExpiresAt: subNotExpired ? wallet.subscriptionExpiresAt : null,
      paymentConfig,
      transactions: transactions.map((t) => ({
        id: t._id.toString(),
        type: t.type,
        amount: t.amount,
        credits: t.credits || 0,
        creditDelta: computeCreditDelta(t),
        description: t.description,
        createdAt: t.createdAt,
      })),
      pagination: {
        page,
        limit,
        total: totalTransactions,
        totalPages: Math.ceil(totalTransactions / limit),
      },
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve wallet' });
  }
});

router.post('/wallet/recharge', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { amount, paymentReference } = req.body || {};

    if (!amount || !paymentReference) {
      return res.status(400).json({ error: 'amount and paymentReference are required' });
    }

    if (typeof amount !== 'number' || amount < 100 || amount > 100000) {
      return res.status(400).json({ error: 'amount must be between 100 and 100000' });
    }

    if (typeof paymentReference !== 'string' || paymentReference.trim().length === 0) {
      return res.status(400).json({ error: 'paymentReference must be a non-empty string' });
    }

    const pendingCount = await RechargeRequest.countDocuments({
      clientId,
      status: RECHARGE_STATUS.PENDING,
    }).exec();

    if (pendingCount >= 3) {
      return res.status(400).json({ error: 'Maximum 3 pending recharge requests allowed' });
    }

    const rechargeRequest = await RechargeRequest.create({
      clientId,
      amount,
      paymentReference: paymentReference.trim(),
      status: RECHARGE_STATUS.PENDING,
    });

    // --- Notification Hook (Phase 5) ---
    try {
      const mainAdmin = require('../../config').MAIN_ADMIN_ID;
      if (mainAdmin) {
        await createNotification({
          recipientId: mainAdmin,
          type: NOTIFICATION_TYPES.RECHARGE_REQUEST_SUBMITTED,
          title: 'New Recharge Request',
          message: `Client ${req.user.identifier} submitted a recharge request for ₹${amount}.`,
          relatedEntity: {
            entityType: ENTITY_TYPES.RECHARGE_REQUEST,
            entityId: rechargeRequest._id,
          },
          notifyByEmail: true, // Email trigger for admin
        });
      }
    } catch (err) {
      console.error('Failed to notify admin of recharge request:', err.message);
    }
    // ------------------------------------

    return res.status(201).json({
      id: rechargeRequest._id.toString(),
      amount: rechargeRequest.amount,
      paymentReference: rechargeRequest.paymentReference,
      status: rechargeRequest.status,
      createdAt: rechargeRequest.createdAt,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to create recharge request' });
  }
});

// POST /client/wallet/recharge/intent
// Issues a single-use UPI payment window carrying the exact amount, the
// configured UPI ID and a unique order reference. No wallet credit here and no
// RechargeRequest yet — the request only exists after "I've Paid".
router.post('/wallet/recharge/intent', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { amount } = req.body || {};

    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 100 || amount > 100000) {
      return res.status(400).json({ error: 'amount must be between 100 and 100000' });
    }

    const settings = await Settings.findOne({ key: 'global' })
      .select('upiEnabled upiId upiPayeeName')
      .lean()
      .exec();
    const upiId = settings?.upiId ? String(settings.upiId).trim() : '';
    if (!settings || !settings.upiEnabled || !upiId) {
      return res.status(400).json({ error: 'UPI recharge is not available right now' });
    }

    // Preserve the existing limit of 3 pending recharge requests.
    const pendingCount = await RechargeRequest.countDocuments({
      clientId,
      status: RECHARGE_STATUS.PENDING,
    }).exec();
    if (pendingCount >= 3) {
      return res.status(400).json({ error: 'Maximum 3 pending recharge requests allowed' });
    }

    const now = new Date();

    // One open payment window per client. Reuse it for the same amount (double
    // click / back-and-forward), expire it when the client changed the amount.
    const openIntent = await RechargeIntent.findOne({
      clientId,
      purpose: PAYMENT_INTENT_PURPOSE.WALLET_RECHARGE,
      status: RECHARGE_INTENT_STATUS.OPEN,
      expiresAt: { $gt: now },
    }).exec();

    if (openIntent) {
      if (openIntent.amount === amount) {
        return res.status(200).json({ intent: serializeRechargeIntent(openIntent), reused: true });
      }
      await RechargeIntent.updateOne(
        { _id: openIntent._id, status: RECHARGE_INTENT_STATUS.OPEN },
        { $set: { status: RECHARGE_INTENT_STATUS.EXPIRED } }
      ).exec();
    }

    // Expire any stale windows for this client (single cheap update).
    await RechargeIntent.updateMany(
      {
        clientId,
        purpose: PAYMENT_INTENT_PURPOSE.WALLET_RECHARGE,
        status: RECHARGE_INTENT_STATUS.OPEN,
        expiresAt: { $lte: now },
      },
      { $set: { status: RECHARGE_INTENT_STATUS.EXPIRED } }
    ).exec();

    const payeeName = (settings.upiPayeeName || '').trim() || 'Go Viral Ads';
    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);

    // Retry only on a rare reference collision; the unique index is the guard.
    let intent = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3 && !intent; attempt += 1) {
      const reference = generateRechargeReference();
      try {
        intent = await RechargeIntent.create({
          clientId,
          purpose: PAYMENT_INTENT_PURPOSE.WALLET_RECHARGE,
          reference,
          amount,
          upiIdSnapshot: upiId,
          upiPayeeNameSnapshot: payeeName,
          upiUri: buildUpiPaymentUri({ upiId, payeeName, amount, reference }),
          status: RECHARGE_INTENT_STATUS.OPEN,
          expiresAt,
        });
      } catch (err) {
        lastErr = err;
        if (!err || err.code !== 11000) throw err;
      }
    }

    if (!intent) throw lastErr || new Error('Failed to generate a unique recharge reference');

    return res.status(201).json({ intent: serializeRechargeIntent(intent) });
  } catch (err) {
    console.error('[RECHARGE INTENT] Failed:', err.message);
    return res.status(500).json({ error: 'Failed to create recharge payment request' });
  }
});

// POST /client/payment-intents/:intentId/attempt
// Records a payment ATTEMPT (not a confirmed payment) for manual bank
// verification BEFORE the client is sent to their UPI app. Amount and reference
// come from the stored intent, never from the request body. The intent is
// consumed atomically, so repeated Pay taps cannot create a second request, and
// nothing is credited or activated here.
//
// One window serves exactly one purpose:
//   WALLET_RECHARGE -> a PENDING RechargeRequest (wallet credits after approval)
//   SUBSCRIPTION    -> a PENDING SubscriptionRequest (plan activation after approval)
// Subscription attempts NEVER create a RechargeRequest and never pass through
// wallet recharge approval.
const recordPaymentAttempt = async (req, res) => {
  try {
    const clientId = req.user.id;
    const { intentId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(intentId)) {
      return res.status(404).json({ error: 'Payment request not found' });
    }

    const intent = await RechargeIntent.findOne({ _id: intentId, clientId }).exec();
    if (!intent) {
      return res.status(404).json({ error: 'Payment request not found' });
    }

    const purpose = intent.purpose || PAYMENT_INTENT_PURPOSE.WALLET_RECHARGE;
    const isSubscription = purpose === PAYMENT_INTENT_PURPOSE.SUBSCRIPTION;
    const isPlanPurchase = purpose === PAYMENT_INTENT_PURPOSE.PLAN_PURCHASE;

    // One intent maps to at most one record. Every replay returns that record
    // instead of creating another one (and another payable amount).
    const findExistingAttempt = () => {
      if (isPlanPurchase) return Order.findOne({ intentId: intent._id }).exec();
      if (isSubscription) return SubscriptionRequest.findOne({ intentId: intent._id }).exec();
      return RechargeRequest.findOne({ intentId: intent._id }).exec();
    };
    const serializeAttempt = (record) => {
      if (isPlanPurchase) return serializePlanPurchaseOrder(record);
      if (isSubscription) return serializeSubscriptionRequest(record);
      return serializeRechargeRequest(record);
    };

    // Idempotent replay: one intent maps to at most one request.
    if (intent.status !== RECHARGE_INTENT_STATUS.OPEN) {
      const existing = await findExistingAttempt();
      if (existing) {
        return res.status(200).json({ duplicate: true, request: serializeAttempt(existing) });
      }
      return res.status(409).json({ error: 'This payment window is no longer valid. Generate a new QR code.' });
    }

    const now = new Date();
    if (new Date(intent.expiresAt) <= now) {
      await RechargeIntent.updateOne(
        { _id: intent._id, status: RECHARGE_INTENT_STATUS.OPEN },
        { $set: { status: RECHARGE_INTENT_STATUS.EXPIRED } }
      ).exec();
      return res.status(409).json({ error: 'This payment window has expired. Generate a new QR code.' });
    }

    if (isSubscription && !intent.planId) {
      return res.status(409).json({ error: 'This payment request is no longer valid. Please start again.' });
    }

    if (isPlanPurchase && (!Array.isArray(intent.cartItems) || intent.cartItems.length === 0)) {
      return res.status(409).json({ error: 'This payment request is no longer valid. Please start again.' });
    }

    // Subscription duplicate guard: a second pending request for the same plan
    // is refused BEFORE the UPI app opens, so no money moves against it.
    if (isSubscription) {
      const pendingSamePlan = await SubscriptionRequest.findOne({
        clientId,
        planId: intent.planId,
        status: SUBSCRIPTION_REQUEST_STATUS.PENDING,
        intentId: { $ne: intent._id },
      }).exec();
      if (pendingSamePlan) {
        return res.status(409).json({ error: 'A subscription request for this plan is already pending approval' });
      }
    }

    // Preserve the existing limit of 3 pending WALLET recharge requests.
    // Subscription purchases and plan orders never pass through RechargeRequest
    // approval, so the wallet recharge queue is never affected by them.
    if (!isSubscription && !isPlanPurchase) {
      const pendingCount = await RechargeRequest.countDocuments({
        clientId,
        status: RECHARGE_STATUS.PENDING,
      }).exec();
      if (pendingCount >= 3) {
        return res.status(400).json({ error: 'Maximum 3 pending recharge requests allowed' });
      }
    }

    // Single-use atomic consumption: a double click can never mint two requests.
    const consumed = await RechargeIntent.findOneAndUpdate(
      {
        _id: intent._id,
        clientId,
        status: RECHARGE_INTENT_STATUS.OPEN,
        expiresAt: { $gt: now },
      },
      { $set: { status: RECHARGE_INTENT_STATUS.CONSUMED, consumedAt: now } },
      { new: true }
    ).exec();

    if (!consumed) {
      const existing = await findExistingAttempt();
      if (existing) {
        return res.status(200).json({ duplicate: true, request: serializeAttempt(existing) });
      }
      return res.status(409).json({ error: 'This payment window is no longer valid. Generate a new QR code.' });
    }

    // Roll the window back so a transient failure can be retried instead of
    // leaving a consumed intent with no request behind it.
    const rollbackIntent = () => RechargeIntent.updateOne(
      { _id: consumed._id, status: RECHARGE_INTENT_STATUS.CONSUMED },
      { $set: { status: RECHARGE_INTENT_STATUS.OPEN, consumedAt: null } }
    ).exec();

    // Service-plan order paid by UPI: the attempt creates a PENDING order and
    // NOTHING else. No credits are deducted and no tasks exist, so only the
    // admin's bank-receipt verification can approve it.
    if (isPlanPurchase) {
      let order;
      try {
        const createdOrders = await Order.create([{
          clientId,
          items: consumed.cartItems,
          subtotal: consumed.cartSubtotal,
          discount: 0,
          totalAmount: consumed.cartSubtotal,
          paymentMethod: 'UPI',
          paymentStatus: PAYMENT_STATUS.PENDING,
          paymentReference: consumed.reference,
          intentId: consumed._id,
          transactionId: null,
          orderStatus: ORDER_STATUS.PENDING_APPROVAL,
        }]);
        order = createdOrders[0];
      } catch (createErr) {
        // Unique intentId collision or a concurrent submission: return the one
        // order that already exists instead of creating a second payable order.
        if (createErr && createErr.code === 11000) {
          const existing = await Order.findOne({ intentId: consumed._id }).exec();
          if (existing) {
            return res.status(200).json({ duplicate: true, request: serializePlanPurchaseOrder(existing) });
          }
        }
        await rollbackIntent();
        throw createErr;
      }

      // Notify the main admin immediately: an attempt exists and the actual
      // bank credit must be verified before this order can be approved.
      // Reached ONLY when a new Order is created: replays return earlier via
      // findExistingAttempt()/the unique intentId index, so Event B is never
      // duplicated by a double tap, API retry or refresh.
      try {
        const { mainAdminIdentifier } = require('../config');
        const adminUser = await User.findOne({ identifier: mainAdminIdentifier }).exec();
        const clientUser = await User.findById(clientId).select('identifier profile.name').lean().exec();
        const clientLabel = clientUser?.profile?.name || clientUser?.identifier || req.user.identifier;
        const attemptedAt = new Date(order.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
        if (adminUser) {
          await createNotification({
            recipientId: adminUser._id,
            type: NOTIFICATION_TYPES.NEW_ORDER,
            title: 'UPI Payment Attempt – Plan Order Verification Required',
            message: `Client: ${clientLabel} · Payable: ₹${order.totalAmount} · Order: ${order.orderId} · Reference: ${consumed.reference} · Plan: ${consumed.planLabel || 'Plan order'} · Status: Payment In Progress – Awaiting Admin Verification · Attempted at ${attemptedAt}. No credits were deducted; tasks are created only after the bank receipt is verified.`,
            relatedEntity: { entityType: ENTITY_TYPES.ORDER, entityId: order._id },
            notifyByEmail: true,
            notifyByPush: true,
            // Admin push opens Wallet Management -> Plan Requests on this exact
            // plan payment request, never a recharge queue.
            pushUrl: `/wallet?tab=planRequests&orderId=${order._id}`,
            // Structured values for the admin email template. The idempotency
            // key is the order id, so a retried event is accepted once by the
            // provider. The recipient is this admin account itself, resolved by
            // the same lookup and address rule the other admin emails use.
            emailData: {
              clientName: clientLabel,
              planNames: consumed.planLabel || 'Plan order',
              orderNumber: order.orderId,
              orderId: String(order._id),
              amount: order.totalAmount,
              paymentReference: consumed.reference,
              attemptedAt,
              adminOrderUrl: `/wallet?tab=planRequests&orderId=${order._id}`,
            },
            emailIdempotencyKey: `admin-new-order-${order._id}`,
          });
        }
        // Preserve the existing client confirmation notification for orders.
        await createNotification({
          recipientId: clientId,
          type: 'NEW_UPDATE',
          title: 'Order Payment In Progress',
          message: `Your UPI payment of ₹${order.totalAmount} for order ${order.orderId} is awaiting admin verification. Tasks are created only after approval.`,
          relatedEntity: { entityType: ENTITY_TYPES.ORDER, entityId: order._id },
          notifyByPush: true,
          pushUrl: `/orders?orderId=${order._id}`,
        });
      } catch (notifErr) {
        console.error('Failed to notify admin of plan order payment attempt:', notifErr.message);
      }

      return res.status(201).json({ duplicate: false, request: serializePlanPurchaseOrder(order) });
    }

    if (isSubscription) {
      const snapshot = consumed.subscriptionSnapshot || {};
      let subRequest;
      try {
        subRequest = await SubscriptionRequest.create({
          clientId,
          planId: consumed.planId,
          creditPool: snapshot.creditPool,
          planName: snapshot.planName || 'Subscription Plan',
          planPrice: snapshot.planPrice || consumed.amount,
          planCredits: snapshot.planCredits || 0,
          planBonusCredits: snapshot.planBonusCredits || 0,
          planValidityDays: snapshot.planValidityDays || 30,
          couponCode: snapshot.couponCode || null,
          couponDiscount: snapshot.couponDiscount || 0,
          finalPrice: snapshot.finalPrice || consumed.amount,
          totalCredits: snapshot.totalCredits || 0,
          transactionId: consumed.reference,
          paymentMethod: 'UPI',
          intentId: consumed._id,
          status: SUBSCRIPTION_REQUEST_STATUS.PENDING,
        });
      } catch (createErr) {
        await rollbackIntent();
        throw createErr;
      }

      // Immediate admin notification: an attempt exists and must be verified
      // against the real bank credit. Approval stays in Subscription Requests.
      try {
        const clientUser = await User.findById(clientId).select('identifier profile.name').lean().exec();
        const clientLabel = clientUser?.profile?.name || clientUser?.identifier || req.user.identifier;
        const attemptedAt = new Date(subRequest.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
        const admins = await User.find({ role: { $in: ['ADMIN', 'MAIN_ADMIN'] } }).select('_id').lean().exec();
        for (const admin of admins) {
          await createNotification({
            recipientId: admin._id,
            type: NOTIFICATION_TYPES.SUBSCRIPTION_REQUEST_SUBMITTED,
            title: 'UPI Payment Attempt – Subscription Verification Required',
            message: `${clientLabel} initiated a UPI payment of ₹${subRequest.finalPrice} for ${subRequest.planName} (Ref: ${subRequest.transactionId}). Payment method: UPI. Attempted at ${attemptedAt}. Status: Payment In Progress.`,
            relatedEntity: { entityType: 'SUBSCRIPTION_REQUEST', entityId: subRequest._id },
            notifyByEmail: true,
            notifyByPush: true,
            // Admin subscription requests are reviewed on the admin wallet page.
            pushUrl: '/wallet',
          });
        }
        // Preserve the existing client confirmation notification for plan requests.
        await createNotification({
          recipientId: clientId,
          type: 'NEW_UPDATE',
          title: 'Subscription Request Submitted',
          message: `Your request for ${subRequest.planName} (₹${subRequest.finalPrice}) has been submitted. Awaiting admin approval.`,
          relatedEntity: { entityType: 'SUBSCRIPTION_REQUEST', entityId: subRequest._id },
          notifyByPush: true,
          pushUrl: '/wallet?scrollToSubscription=true',
        });
      } catch (notifErr) {
        console.error('Failed to notify admin of subscription payment attempt:', notifErr.message);
      }

      return res.status(201).json({
        duplicate: false,
        request: serializeSubscriptionRequest(subRequest),
      });
    }

    const submittedRef = typeof req.body?.paymentReference === 'string' ? req.body.paymentReference.trim() : '';
    const paymentReference = (submittedRef || consumed.reference).slice(0, 120);

    let rechargeRequest;
    try {
      rechargeRequest = await RechargeRequest.create({
        clientId,
        amount: consumed.amount,
        paymentReference,
        reference: consumed.reference,
        intentId: consumed._id,
        paymentMethod: 'UPI',
        status: RECHARGE_STATUS.PENDING,
      });
    } catch (createErr) {
      // Unique reference collision or a concurrent submission: return the one
      // request that already exists instead of creating another.
      if (createErr && createErr.code === 11000) {
        const existing = await RechargeRequest.findOne({ intentId: consumed._id }).exec()
          || await RechargeRequest.findOne({ reference: consumed.reference }).exec();
        if (existing) {
          return res.status(200).json({ duplicate: true, request: serializeRechargeRequest(existing) });
        }
      }
      await rollbackIntent();
      throw createErr;
    }

    // Notify the main admin immediately: a payment attempt exists and must be
    // verified against the actual bank credit. Recipient is resolved with the
    // same main-admin lookup used by the other notification hooks.
    try {
      const { mainAdminIdentifier } = require('../config');
      const adminUser = await User.findOne({ identifier: mainAdminIdentifier }).exec();
      if (adminUser) {
        const clientUser = await User.findById(clientId).select('identifier profile.name').lean().exec();
        const clientLabel = clientUser?.profile?.name || clientUser?.identifier || req.user.identifier;
        const attemptedAt = new Date(rechargeRequest.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
        await createNotification({
          recipientId: adminUser._id,
          type: NOTIFICATION_TYPES.RECHARGE_REQUEST_SUBMITTED,
          title: 'UPI Payment Attempt – Verification Required',
          message: `${clientLabel} initiated a UPI payment of ₹${rechargeRequest.amount} (Ref: ${rechargeRequest.reference}). Payment method: UPI. Attempted at ${attemptedAt}. Status: Payment In Progress.`,
          relatedEntity: {
            entityType: ENTITY_TYPES.RECHARGE_REQUEST,
            entityId: rechargeRequest._id,
          },
          notifyByEmail: true,
          notifyByPush: true,
          // Admin push opens Wallet Management on its Recharge Requests tab, with
          // this request id kept so the matching card is highlighted.
          pushUrl: `/wallet?tab=rechargeRequests&requestId=${rechargeRequest._id}`,
        });
      }
    } catch (notifErr) {
      console.error('Failed to notify admin of recharge request:', notifErr.message);
    }

    return res.status(201).json({
      duplicate: false,
      request: serializeRechargeRequest(rechargeRequest),
    });
  } catch (err) {
    console.error('[PAYMENT ATTEMPT] Failed:', err.message);
    return res.status(500).json({ error: 'Failed to submit payment' });
  }
};

router.post('/payment-intents/:intentId/attempt', recordPaymentAttempt);
// Backward-compatible alias for clients still running the previous bundle.
// It records an attempt too — the name is legacy, not a confirmation.
router.post('/wallet/recharge/:intentId/paid', recordPaymentAttempt);

// GET /client/credit-plans - Get active credit plans for wallet upgrade
// NOTE: This only returns plan definitions - does NOT modify wallet logic
router.get('/credit-plans', async (req, res) => {
  try {
    const userId = req.user.id;
    const allPlans = await CreditPlan.find({ isActive: true })
      .sort({ type: 1, displayOrder: 1, price: 1 })
      .exec();

    // Filter by visibility
    const plans = allPlans.filter(p => {
      if (p.visibility === 'private') return false;
      if (p.visibility === 'selected') {
        return (p.visibleToUsers || []).some(uid => uid.toString() === userId);
      }
      return true; // public
    });
    
    return res.status(200).json({
      plans: plans.map(p => ({
        id: p._id.toString(),
        name: p.name,
        price: p.price,
        credits: p.credits,
        bonusCredits: p.bonusCredits,
        totalCredits: p.totalCredits,
        type: p.type,
        validityDays: p.validityDays,
        description: p.description
      }))
    });
  } catch (err) {
    console.error('[CREDIT_PLANS] Client fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to retrieve credit plans' });
  }
});

// POST /client/credit-plans/:id/purchase - Submit subscription request (requires admin approval)
// Does NOT deduct from wallet - only creates a pending request
router.post('/credit-plans/:id/purchase', async (req, res) => {
  try {
    const { id } = req.params;
    const clientId = req.user.id;
    const { couponCode, transactionId } = req.body || {};

    // 1. Load plan first
    const plan = await CreditPlan.findById(id).exec();
    if (!plan || !plan.isActive) {
      return res.status(404).json({ error: 'Subscription plan not found or inactive' });
    }

    // 2. Check for existing pending request FOR SAME PLAN (duplicate prevention)
    const existingPendingSamePlan = await SubscriptionRequest.findOne({
      clientId,
      planId: plan._id,
      status: SUBSCRIPTION_REQUEST_STATUS.PENDING
    }).exec();
    if (existingPendingSamePlan) {
      return res.status(400).json({ error: 'Request already pending for this plan' });
    }

    // 3. Calculate credits: plan.credits + plan.bonusCredits
    const planCredits = Number(plan.credits) || 0;
    const planBonusCredits = Number(plan.bonusCredits) || 0;
    
    let finalPrice = plan.price;
    let totalCredits = planCredits + planBonusCredits;
    let couponDiscount = 0;
    let appliedCouponCode = null;

    // 3. Validate coupon if provided (but don't check balance yet)
    if (couponCode) {
      const now = new Date();
      const coupon = await Coupon.findOne({ code: couponCode.toUpperCase().trim() }).exec();
      if (!coupon) return res.status(400).json({ error: 'Invalid coupon code' });
      if (!coupon.isActive) return res.status(400).json({ error: 'Coupon is not active' });
      if (coupon.expiryDate && coupon.expiryDate < now) {
        return res.status(400).json({ error: 'Coupon has expired' });
      }
      appliedCouponCode = coupon.code;
      if (coupon.type === 'discount') {
        couponDiscount = coupon.value;
        finalPrice = Math.max(0, finalPrice * (1 - coupon.value / 100));
        finalPrice = Math.round(finalPrice * 100) / 100;
      } else if (coupon.type === 'bonus') {
        totalCredits += coupon.value;
      }
    }

    // 4. Create subscription request - use calculated plan values
    
    const subRequest = await SubscriptionRequest.create({
      clientId,
      planId: plan._id,
      creditPool: plan.type === 'PACK' ? 'WALLET' : 'SUBSCRIPTION',
      planName: plan.name,
      planPrice: plan.price,
      planCredits: planCredits,
      planBonusCredits: planBonusCredits,
      planValidityDays: plan.validityDays || 30,
      couponCode: appliedCouponCode,
      couponDiscount,
      finalPrice,
      totalCredits,
      transactionId: transactionId || null,
      status: SUBSCRIPTION_REQUEST_STATUS.PENDING,
    });

    // 5. Notify admin (async, don't wait)
    try {
      const { createNotification } = require('../services/notificationService');
      const User = require('../models/User');
      const client = await User.findById(clientId).exec();
      const admins = await User.find({ role: { $in: ['ADMIN', 'MAIN_ADMIN'] } }).exec();
      for (const admin of admins) {
        await createNotification({
          recipientId: admin._id,
          type: 'SUBSCRIPTION_REQUEST_SUBMITTED',
          title: 'New Subscription Request',
          message: `${client?.identifier || 'A client'} requested subscription: ${plan.name} (₹${finalPrice})`,
          relatedEntity: { entityType: 'SUBSCRIPTION_REQUEST', entityId: subRequest._id },
          notifyByEmail: true,
        });
      }
      // Also notify the client
      await createNotification({
        recipientId: clientId,
        type: 'NEW_UPDATE',
        title: 'Subscription Request Submitted',
        message: `Your request for ${plan.name} (₹${finalPrice}) has been submitted. Awaiting admin approval.`,
        relatedEntity: { entityType: 'SUBSCRIPTION_REQUEST', entityId: subRequest._id },
        notifyByPush: true,
        pushUrl: '/wallet?scrollToSubscription=true',
      });
    } catch (notifErr) {
      console.error('[SUB_REQ] Notification error:', notifErr.message);
    }

    return res.status(201).json({
      success: true,
      message: 'Subscription request submitted. Waiting for admin approval.',
      request: {
        id: subRequest._id.toString(),
        planId: subRequest.planId?.toString() || id,
        planName: subRequest.planName,
        finalPrice: subRequest.finalPrice,
        totalCredits: subRequest.totalCredits,
        status: subRequest.status,
        createdAt: subRequest.createdAt,
      },
    });
  } catch (err) {
    console.error('[SUB_REQ] Submit error:', err.message);
    return res.status(500).json({ error: 'Failed to submit subscription request' });
  }
});

// POST /client/credit-plans/:id/payment-intent
// Issues the same short-lived UPI payment window used by wallet recharge, but
// tagged SUBSCRIPTION and priced from an immutable snapshot of the plan and the
// applied coupon. Nothing is created until the client taps Pay, and no credits
// are granted until an admin approves the resulting SubscriptionRequest.
router.post('/credit-plans/:id/payment-intent', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { id } = req.params;
    const { couponCode } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ error: 'Subscription plan not found or inactive' });
    }

    const plan = await CreditPlan.findById(id).exec();
    if (!plan || !plan.isActive) {
      return res.status(404).json({ error: 'Subscription plan not found or inactive' });
    }

    // Existing duplicate rule: one pending request per plan.
    const existingPendingSamePlan = await SubscriptionRequest.findOne({
      clientId,
      planId: plan._id,
      status: SUBSCRIPTION_REQUEST_STATUS.PENDING,
    }).exec();
    if (existingPendingSamePlan) {
      return res.status(400).json({ error: 'Request already pending for this plan' });
    }

    const upi = await getUpiPaymentSettings();
    if (!upi) {
      return res.status(400).json({ error: 'UPI payments are not available right now' });
    }

    const order = await buildSubscriptionOrder(plan, couponCode);
    if (order.error) {
      return res.status(400).json({ error: order.error });
    }
    if (!Number.isFinite(order.finalPrice) || order.finalPrice < 1) {
      return res.status(400).json({ error: 'This plan is not available for UPI payment' });
    }

    const now = new Date();

    // One open subscription window per client. Reuse it only for the exact same
    // plan + coupon, otherwise expire it and issue a fresh reference.
    const openIntent = await RechargeIntent.findOne({
      clientId,
      purpose: PAYMENT_INTENT_PURPOSE.SUBSCRIPTION,
      status: RECHARGE_INTENT_STATUS.OPEN,
      expiresAt: { $gt: now },
    }).exec();

    if (openIntent) {
      const sameOrder =
        String(openIntent.planId) === String(plan._id) &&
        openIntent.amount === order.finalPrice &&
        openIntent.subscriptionSnapshot?.creditPool === order.creditPool &&
        Number(openIntent.subscriptionSnapshot?.planValidityDays) === Number(order.planValidityDays) &&
        Number(openIntent.subscriptionSnapshot?.totalCredits) === Number(order.totalCredits) &&
        (openIntent.subscriptionSnapshot?.couponCode || null) === (order.appliedCouponCode || null);
      if (sameOrder) {
        return res.status(200).json({ intent: serializeRechargeIntent(openIntent), reused: true });
      }
      await RechargeIntent.updateOne(
        { _id: openIntent._id, status: RECHARGE_INTENT_STATUS.OPEN },
        { $set: { status: RECHARGE_INTENT_STATUS.EXPIRED } }
      ).exec();
    }

    // Expire any stale subscription windows for this client.
    await RechargeIntent.updateMany(
      {
        clientId,
        purpose: PAYMENT_INTENT_PURPOSE.SUBSCRIPTION,
        status: RECHARGE_INTENT_STATUS.OPEN,
        expiresAt: { $lte: now },
      },
      { $set: { status: RECHARGE_INTENT_STATUS.EXPIRED } }
    ).exec();

    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);
    const snapshot = {
      creditPool: order.creditPool,
      planName: plan.name,
      planPrice: Number(plan.price) || 0,
      planCredits: order.planCredits,
      planBonusCredits: order.planBonusCredits,
      planValidityDays: order.planValidityDays,
      couponCode: order.appliedCouponCode,
      couponDiscount: order.couponDiscount,
      finalPrice: order.finalPrice,
      totalCredits: order.totalCredits,
    };

    // Retry only on a rare reference collision; the unique index is the guard.
    let intent = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3 && !intent; attempt += 1) {
      const reference = generateSubscriptionReference();
      try {
        intent = await RechargeIntent.create({
          clientId,
          purpose: PAYMENT_INTENT_PURPOSE.SUBSCRIPTION,
          planId: plan._id,
          subscriptionSnapshot: snapshot,
          reference,
          amount: order.finalPrice,
          upiIdSnapshot: upi.upiId,
          upiPayeeNameSnapshot: upi.payeeName,
          upiUri: buildUpiPaymentUri({
            upiId: upi.upiId,
            payeeName: upi.payeeName,
            amount: order.finalPrice,
            reference,
          }),
          status: RECHARGE_INTENT_STATUS.OPEN,
          expiresAt,
        });
      } catch (err) {
        lastErr = err;
        if (!err || err.code !== 11000) throw err;
      }
    }

    if (!intent) throw lastErr || new Error('Failed to generate a unique payment reference');

    return res.status(201).json({ intent: serializeRechargeIntent(intent) });
  } catch (err) {
    console.error('[SUBSCRIPTION INTENT] Failed:', err.message);
    return res.status(500).json({ error: 'Failed to create subscription payment request' });
  }
});

// GET /client/subscription-requests - Get client's subscription requests
router.get('/subscription-requests', async (req, res) => {
  try {
    const clientId = req.user.id;
    const requests = await SubscriptionRequest.find({ clientId })
      .sort({ createdAt: -1 })
      .limit(20)
      .exec();
    
    return res.status(200).json({
      requests: requests.map(r => ({
        id: r._id.toString(),
        planId: r.planId?.toString() || null,
        planName: r.planName,
        planPrice: r.planPrice,
        finalPrice: r.finalPrice,
        totalCredits: r.totalCredits,
        couponCode: r.couponCode,
        transactionId: r.transactionId || null,
        paymentMethod: r.paymentMethod || null,
        status: r.status,
        createdAt: r.createdAt,
        rejectionReason: r.rejectionReason,
      })),
    });
  } catch (err) {
    console.error('[SUB_REQ] Fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch subscription requests' });
  }
});

// GET /client/my-subscription - Get current active subscription for the logged-in client
router.get('/my-subscription', async (req, res) => {
  try {
    const clientId = req.user.id;
    const now = new Date();

    // Expire stale subscriptions on every call (lightweight guard)
    await UserSubscription.updateMany(
      { isActive: true, expiresAt: { $lt: now } },
      { $set: { isActive: false, creditsRemaining: 0 } }
    );

    const sub = await UserSubscription.findOne({ userId: clientId, isActive: true })
      .sort({ createdAt: -1 })
      .exec();

    if (!sub) {
      // Return most recent expired subscription so the client can show an expired banner
      const recentExpired = await UserSubscription.findOne({ userId: clientId })
        .sort({ expiresAt: -1 })
        .exec();
      return res.status(200).json({
        subscription: null,
        recentExpired: recentExpired ? {
          planName: recentExpired.planName,
          expiresAt: recentExpired.expiresAt,
          isActive: false
        } : null
      });
    }

    return res.status(200).json({
      subscription: {
        id: sub._id.toString(),
        planName: sub.planName,
        creditsRemaining: sub.creditsRemaining,
        expiresAt: sub.expiresAt,
        isActive: sub.isActive,
        createdAt: sub.createdAt,
      }
    });
  } catch (err) {
    console.error('[SUB] my-subscription error:', err.message);
    return res.status(500).json({ error: 'Failed to retrieve subscription' });
  }
});

router.get('/wallet/recharge-requests', async (req, res) => {
  try {
    const clientId = req.user.id;

    // Fetch both Recharge and Subscription requests for unified payment history
    const [rechargeRequests, subscriptionRequests] = await Promise.all([
      RechargeRequest.find({ clientId }).sort({ createdAt: -1 }).lean().exec(),
      SubscriptionRequest.find({ clientId }).sort({ createdAt: -1 }).lean().exec(),
    ]);

    // Normalize to same shape and merge
    const normalizedRecharges = rechargeRequests.map((r) => ({
      type: 'RECHARGE',
      id: r._id.toString(),
      amount: r.amount,
      paymentReference: r.paymentReference,
      reference: r.reference || null,
      paymentMethod: r.paymentMethod || (r.intentId ? 'UPI' : null),
      status: r.status,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));

    const normalizedSubscriptions = subscriptionRequests.map((r) => ({
      type: 'SUBSCRIPTION',
      id: r._id.toString(),
      amount: r.finalPrice,          // Actual ₹ paid (NOT credits)
      paymentReference: r.transactionId || '',
      planName: r.planName,
      status: r.status,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));

    // Merge and sort by createdAt descending
    const allRequests = [...normalizedRecharges, ...normalizedSubscriptions]
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    return res.status(200).json({ requests: allRequests });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve recharge requests' });
  }
});

// GET /client/coupons - Return active, non-expired coupons for client display
// Only shows code, type, value and expiry — no business logic changed
router.get('/coupons', async (req, res) => {
  try {
    const now = new Date();
    const coupons = await Coupon.find({
      isActive: true,
      $or: [
        { expiryDate: null },
        { expiryDate: { $gt: now } }
      ]
    })
      .select('code type value expiryDate')
      .sort({ value: -1 })
      .lean();

    return res.status(200).json({
      coupons: coupons.map(c => ({
        id: c._id.toString(),
        code: c.code,
        type: c.type,
        value: c.value,
        expiryDate: c.expiryDate || null,
      }))
    });
  } catch (err) {
    console.error('[GET /client/coupons] error:', err.message);
    return res.status(500).json({ error: 'Failed to load coupons' });
  }
});

// Get task details
router.get('/tasks/:taskId', async (req, res) => {
  try {
    const { taskId } = req.params;
    const clientId = req.user.id;

    const task = await Task.findById(taskId).populate('assignedUsers.userId', 'profile.designation').exec();

    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Ensure the task belongs to the current client OR user is assigned through
    // either existing assignment field. Commission calculation already supports
    // both assignedUsers (split) and assignedTo (single-assignee fallback), so
    // the recipient must reach the same existing Task Detail UX in both cases.
    const isTaskOwner = task.clientId && task.clientId.toString() === clientId;
    const isAssignedViaUsers = (task.assignedUsers || []).some(u => {
      if (!u.userId) return false;
      // Handle both populated and non-populated userId
      const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
      return userIdStr === clientId;
    });
    const isAssignedViaAssignedTo = task.assignedTo && task.assignedTo.toString() === clientId;
    const isAssignedUser = isAssignedViaUsers || isAssignedViaAssignedTo;
    
    if (!isTaskOwner && !isAssignedUser) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Determine if this is an assigned user (not the task owner)
    // Assigned users should NOT see sensitive pricing/billing/internal data
    const isAssignedUserOnly = !isTaskOwner && isAssignedUser;
    // The buyer name already lives on Task.clientId -> User.profile.name. Only
    // expose it to an assigned working user so they can identify this task.
    let clientName = null;
    if (isAssignedUserOnly && task.clientId) {
      try {
        const client = await User.findById(task.clientId).select('profile.name').lean();
        clientName = client?.profile?.name || null;
      } catch (clientNameErr) {
        console.error('[CLIENT-TASK] client name lookup failed:', clientNameErr.message);
      }
    }

    // === SAME PROCESSING LOGIC AS GET /tasks LIST ===
    const now = new Date();
    let needsSave = false;
    let autoCompleted = false; // true only at the transition INTO COMPLETED
    let currentStatus = task.status;
    let currentProgress = task.progress;
    let currentMilestones = task.milestones || [];

    // Auto-start scheduled tasks if startDate has passed
    if (currentStatus === 'PENDING' && task.startDate && new Date(task.startDate) <= now) {
      task.status = 'ACTIVE';
      currentStatus = 'ACTIVE';
      needsSave = true;
      console.log(`[SINGLE-TASK] Task ${task._id} auto-started`);
    }

    // Recalculate progress for AUTO mode tasks
    if (task.progressMode === 'AUTO' && task.startDate && task.endDate) {
      const start = new Date(task.startDate);
      const end = new Date(task.endDate);
      const cap = task.autoCompletionCap || 100;
      
      if (now < start) {
        currentProgress = 0;
      } else if (now >= end) {
        currentProgress = cap;
      } else {
        const totalDuration = end - start;
        const elapsed = now - start;
        currentProgress = Math.min((elapsed / totalDuration) * 100, cap);
      }
      currentProgress = Math.round(currentProgress * 10) / 10;
      
      if (Math.abs(currentProgress - task.progress) > 0.1) {
        task.progress = currentProgress;
        needsSave = true;
      }
    } else if (task.progressMode === 'MANUAL') {
      // MANUAL mode: progress is admin-controlled.
      // Do NOT recalculate from progressAchieved.
      currentProgress = task.progress || 0;
    }

    // Evaluate milestones based on current progress
    if (currentMilestones.length > 0) {
      let milestonesChanged = false;
      currentMilestones = currentMilestones.map(m => {
        const shouldBeReached = currentProgress >= m.percentage;
        if (shouldBeReached && !m.reached) {
          milestonesChanged = true;
          return { ...m.toObject ? m.toObject() : m, reached: true, reachedAt: now };
        } else if (!shouldBeReached && m.reached) {
          milestonesChanged = true;
          return { ...m.toObject ? m.toObject() : m, reached: false, reachedAt: null };
        }
        return m.toObject ? m.toObject() : m;
      });
      if (milestonesChanged) {
        task.milestones = currentMilestones;
        needsSave = true;
      }
    }

    // Auto-update status based on progress
    if (currentStatus !== 'CANCELLED' && currentStatus !== 'PENDING_APPROVAL') {
      if (currentProgress >= 100 && currentStatus !== 'COMPLETED') {
        task.status = 'COMPLETED';
        currentStatus = 'COMPLETED';
        needsSave = true;
        autoCompleted = true;
      } else if (currentProgress > 0 && currentStatus === 'PENDING') {
        task.status = 'ACTIVE';
        currentStatus = 'ACTIVE';
        needsSave = true;
      } else if (currentProgress < 100 && currentStatus === 'COMPLETED') {
        // DOWNWARD SYNC: resulting progress is below 100% — COMPLETED
        // ("Delivered") must not persist, even when it was set manually.
        // Revert to the existing active/scheduled status (no new statuses).
        task.status = currentProgress > 0 ? 'ACTIVE' : 'PENDING';
        currentStatus = task.status;
        needsSave = true;
      }
    }

    // Save if any changes detected
    if (needsSave) {
      // COMMISSION SETTLEMENT (current-flow fix): settle commission at the
      // transition INTO COMPLETED using the SAME calculation and ledger
      // writer as the admin completion paths (src/services/commissionService).
      // Read-only for history — the commissionEarned guard inside the service
      // means already-settled tasks, and tasks completed in the past without
      // commission, are never touched. Failure never blocks the task view.
      if (autoCompleted) {
        try {
          await settleTaskCommissionOnCompletion(task);
        } catch (settleErr) {
          console.error(`[SINGLE-TASK SYNC] Commission settlement failed for task ${task._id}:`, settleErr.message);
        }
      }
      await task.save();
      console.log(`[SINGLE-TASK SYNC] Task ${task._id} updated: status=${task.status}, progress=${task.progress}`);
      // Record the actual completion time exactly once — only at the transition
      // INTO COMPLETED (later reads of an already-COMPLETED task never re-fire).
      if (autoCompleted) await notifyAutoCompletion(task);
    }

    // Log milestones for verification
    console.log(`[SINGLE-TASK] Task ${task._id} milestones:`, JSON.stringify(currentMilestones));

    // === COMMISSION DISPLAY (Phase 3) — read-only, recipient-only exposure ===
    // Expose ONLY the authenticated user's own persisted commission for this
    // task. Authoritative source: EarningsLedger (never recalculated).
    // COMMISSION_REVERSED entries are stored as negative amounts, so a plain
    // sum of earned + reversed yields the correct net. Net <= 0 => null.
    let myCommission = null;
    try {
      const [commissionAgg] = await EarningsLedger.aggregate([
        {
          $match: {
            userId: new mongoose.Types.ObjectId(clientId), // authenticated user only — never from request params
            sourceTaskId: new mongoose.Types.ObjectId(taskId),
            type: { $in: ['COMMISSION_EARNED', 'COMMISSION_REVERSED'] },
          },
        },
        { $group: { _id: null, net: { $sum: '$amount' } } },
      ]);
      const net = commissionAgg?.net;
      if (typeof net === 'number' && net > 0) {
        myCommission = net;
      }
    } catch (commissionErr) {
      // Fail safe: any lookup problem means the UI keeps its existing display
      console.error('[SINGLE-TASK] myCommission lookup failed:', commissionErr.message);
      myCommission = null;
    }

    // COMMISSION PRE-COMPLETION DISPLAY (display-only): before completion —
    // and only while the task has never settled (commissionEarned == null) —
    // project the authenticated user's own commission with the SAME
    // calculation the settlement flow uses (computeCommissionAmounts in
    // src/services/commissionService: one calculation, no duplicate). No
    // writes, no ledger rows, no task mutation: actual settlement stays
    // exactly on the existing completion flow. Non-commission users get
    // null (no entry in the calculation), so non-commission tasks and owner
    // displays are unchanged. Settled/completed tasks keep today's behavior.
    let commissionSettled = myCommission !== null;
    if (
      myCommission === null
      && task.commissionEarned == null
      && ['PENDING', 'ACTIVE', 'PENDING_APPROVAL'].includes(currentStatus)
    ) {
      const projected = projectUserCommission(task, clientId);
      if (projected !== null) {
        myCommission = projected;
        commissionSettled = false;
      }
    }

    return res.status(200).json({
      task: {
        id: task._id.toString(),
        title: task.title,
        description: task.description,
        // SENSITIVE FIELDS: Hide from assigned users, show to task owner
        creditCost: isAssignedUserOnly ? undefined : task.creditCost,
        creditsUsed: isAssignedUserOnly ? undefined : task.creditsUsed || 0,
        priority: task.priority,
        startDate: task.startDate,
        endDate: task.endDate,
        publicNotes: task.publicNotes,
        // INTERNAL NOTES: Hidden from assigned users
        internalNotes: isAssignedUserOnly ? undefined : task.internalNotes,
        progressMode: task.progressMode,
        progress: currentProgress,
        progressTarget: task.progressTarget,
        progressAchieved: task.progressAchieved,
        showProgressDetails: task.showProgressDetails,
        status: currentStatus,
        deadline: task.deadline || task.endDate,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
        // TASK OWNERSHIP INFO - needed for UI to show "My Task" vs "Assigned Task"
        isAssignedUser: isAssignedUserOnly,
        // Existing Task.clientId -> User.profile.name, exposed only for the
        // assigned working user; no duplicate client-name storage.
        clientName,
        // ASSIGNED-USER MILESTONE CONTROL: server-computed edit permission for
        // THIS authenticated user. True ONLY for assigned (non-owner) users
        // when admin explicitly enabled it for this task AND the task is in
        // an editable state. Task owners/buyers never receive true here
        // regardless of the flag.
        canEditMilestone: isAssignedUserOnly
          && task.allowAssignedMilestoneEdit === true
          && ['PENDING', 'ACTIVE'].includes(currentStatus),
        // COMMISSION DISPLAY (Phase 3): the logged-in user's OWN net commission
        // for this task — the settled EarningsLedger net after completion, or
        // the display-only pre-completion projection. Never contains another
        // recipient's amount. commissionSettled === false marks the projected
        // "Commission in process" state; true is the ledger-backed amount.
        myCommission,
        commissionSettled,
        // ORDER LINKAGE — expose the existing human-readable Order ID (Order.orderId)
        // via the existing Task.orderId -> Order.orderId relationship; null when the
        // task has no order. Additive, read-only; same pattern as the task-list
        // endpoint; no order logic changed.
        orderCode: task.orderId
          ? await Order.findById(task.orderId).select('orderId').lean().then(o => o?.orderId || null).catch(() => null)
          : null,
        assignedUsers: (task.assignedUsers || []).map(u => ({
          userId: u.userId?.toString(),
          percentage: u.percentage,
          designation: u.userId?.profile?.designation || '', // Include designation for sender identity
        })),
        // PLAN SYSTEM EXTENSIONS (CLIENT VISIBILITY)
        // Hide pricing from assigned users
        quantity: isAssignedUserOnly ? undefined : task.quantity,
        showQuantityToClient: isAssignedUserOnly ? undefined : task.showQuantityToClient,
        showCreditsToClient: isAssignedUserOnly ? undefined : task.showCreditsToClient,
        featureImage: task.featureImage,
        offerPrice: isAssignedUserOnly ? undefined : task.offerPrice,
        originalPrice: isAssignedUserOnly ? undefined : task.originalPrice,
        countdownEndDate: isAssignedUserOnly ? undefined : task.countdownEndDate,
        // MILESTONES - CRITICAL FIX
        // id: subdocument _id — REQUIRED by the assigned-user milestone
        // dropdown (PATCH /client/tasks/:taskId/milestone selects by id).
        milestones: currentMilestones.map(m => ({
          id: m._id ? m._id.toString() : undefined,
          name: m.name,
          percentage: m.percentage,
          color: m.color,
          reached: m.reached || false,
          reachedAt: m.reachedAt || null,
        })),
        // CLIENT CONTENT SUBMISSION (Phase 2)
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
        // Use GET /client/tasks/:taskId/messages?page=X for older messages
        messages: (task.messages || []).slice(-30).map(m => {
          // Resolve sender identity label for better UX
          let senderLabel = 'CLIENT'; // Default for task owner
          
          if (m.sender === 'ADMIN') {
            senderLabel = 'ADMIN';
          } else if (m.senderId) {
            // Check if sender is an assigned operational user
            const assignedUser = (task.assignedUsers || []).find(u => {
              if (!u.userId) return false;
              // Handle both populated and non-populated userId
              const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
              return userIdStr === m.senderId.toString();
            });
            if (assignedUser) {
              // This is an assigned operational user - will show designation in frontend
              senderLabel = 'ASSIGNED_USER';
            }
            // Otherwise it's the task owner client - keep 'CLIENT'
          }
          
          return {
            _id: m._id.toString(), // REQUIRED by the media-delete flow (messageId)
            sender: m.sender,
            senderId: m.senderId?.toString(),
            senderLabel, // New field for UI display
            text: m.text,
            attachments: m.attachments || [],
            createdAt: m.createdAt,
          };
        }),
        // Total count for pagination UI
        totalMessages: (task.messages || []).length,
        hasMoreMessages: (task.messages || []).length > 30,
        // APPROVAL REQUESTS (Phase 7) - Only visible ones
        approvalRequests: (task.approvalRequests || [])
          .filter(a => a.isVisibleToClient !== false)
          .map(a => {
            const hasHistory = (a.selectionsHistory || []).length > 0;
            // FIX 2: Single lock rule - DO NOT rely on separate isLocked flag
            const isLocked = hasHistory && !a.allowChanges;
            return {
              id: a.id,
              title: a.title,
              type: a.type,
              options: a.options || [],
              // Phase 2: Only show history if allowed by admin
              selectionsHistory: a.showHistoryToClient
                ? (a.selectionsHistory || []).map(h => ({
                    selectedOptions: h.selectedOptions || [],
                    selectedBy: h.selectedBy,
                    timestamp: h.timestamp,
                  }))
                : (a.selectionsHistory || []).slice(-1).map(h => ({
                    selectedOptions: h.selectedOptions || [],
                    selectedBy: h.selectedBy,
                    timestamp: h.timestamp,
                  })), // Only show latest selection if history hidden
              isLocked: isLocked,
              allowChanges: a.allowChanges || false,
              showHistoryToClient: a.showHistoryToClient || false,
              createdAt: a.createdAt,
            };
          }),
        // PROGRESS ICON - resolve custom icon URL for client display
        progressIcon: await (async () => {
          const icon = task.progressIcon || { type: 'default', value: '' };
          if (icon.type === 'custom' && icon.value) {
            try {
              const { ProgressIconLibrary } = require('../models/ProgressIconLibrary');
              const customIcon = await ProgressIconLibrary.findById(icon.value).select('url').lean();
              return {
                type: 'custom',
                value: icon.value,
                url: customIcon?.url || null
              };
            } catch {
              return icon;
            }
          }
          return icon;
        })(),
        // CLIENT INPUTS FROM ORDER
        clientInputs: task.clientInputs || [],
        customInputLabel: task.customInputLabel || '',
      },
    });
  } catch (err) {
    console.error('[SINGLE-TASK ERROR]', err);
    return res.status(500).json({ error: 'Failed to retrieve task' });
  }
});

// ======================================================================
// ASSIGNED-USER MILESTONE CONTROL (admin-gated, per-task)
// ======================================================================
// The user ASSIGNED to this task as the commission/working user (a member
// of task.assignedUsers who is NOT the task owner) may select one of the
// task's EXISTING milestones — but ONLY when an admin has explicitly
// enabled milestone editing for this task (task.allowAssignedMilestoneEdit).
//
// BACKEND AUTHORIZATION (mandatory — frontend hiding is never sufficient):
//   1. Router guards: authenticateJWT + requireClient (role CLIENT only).
//   2. Buyers/task owners are ALWAYS rejected, regardless of any flag.
//   3. Only assigned (non-owner) users pass, and only when the admin flag
//      is literally true for THIS task.
//   4. Only PENDING/ACTIVE tasks are editable.
//   5. milestoneId must reference one of this task's own milestones.
//
// Reuses the existing milestone/status semantics (milestone.percentage is
// an absolute progress threshold — same rule as the admin
// MilestoneQuickPanel): the request carries ONLY { milestoneId }, never
// progress/reached/reachedAt; the server derives everything. On the first
// successful edit an AUTO task switches to MANUAL so no automation (the
// AUTO recalculation on client reads, the 10-minute AUTO progress job)
// can overwrite the manual choice afterwards; the admin retains the full
// existing control via the admin routes. lastMilestoneChange records
// who/when/from/to (single slot, no new audit system). Crossing INTO
// COMPLETED settles commission exactly like every other completion path
// (shared commissionService).
// ======================================================================
router.patch('/tasks/:taskId/milestone', async (req, res) => {
  try {
    const { taskId } = req.params;
    const clientId = req.user.id;
    const { milestoneId } = req.body || {};

    if (!milestoneId || typeof milestoneId !== 'string') {
      return res.status(400).json({ error: 'VALIDATION FAILED: milestoneId is required.' });
    }

    const task = await Task.findById(taskId).exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Same ownership/assignment resolution as GET /tasks/:taskId. Both are
    // existing task assignment fields; ownership remains an unconditional deny.
    const isTaskOwner = task.clientId && task.clientId.toString() === clientId;
    const isAssignedViaUsers = (task.assignedUsers || []).some(u => {
      if (!u.userId) return false;
      const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
      return userIdStr === clientId;
    });
    const isAssignedViaAssignedTo = task.assignedTo && task.assignedTo.toString() === clientId;
    const isAssignedUser = isAssignedViaUsers || isAssignedViaAssignedTo;

    // Buyers/task owners NEVER get milestone control — regardless of the flag.
    if (isTaskOwner || !isAssignedUser) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Admin must have explicitly enabled milestone editing for THIS task.
    if (task.allowAssignedMilestoneEdit !== true) {
      return res.status(403).json({ error: 'Milestone editing is not enabled for this task.' });
    }

    // Only editable while scheduled or in progress.
    if (!['PENDING', 'ACTIVE'].includes(task.status)) {
      return res.status(409).json({ error: 'Milestones can only be changed while the task is scheduled or in progress.' });
    }

    const milestones = task.milestones || [];
    const selected = milestones.find(m => m._id && m._id.toString() === milestoneId);
    if (!selected) {
      return res.status(400).json({ error: 'VALIDATION FAILED: Unknown milestone for this task.' });
    }

    // Record who changed what (single-slot record; computed BEFORE mutating).
    const reachedBefore = milestones
      .filter(m => m.reached)
      .sort((a, b) => b.percentage - a.percentage)[0] || null;
    task.lastMilestoneChange = {
      by: clientId,
      at: new Date(),
      from: reachedBefore ? reachedBefore.name : null,
      to: selected.name,
    };

    // AUTO lockout: the first manual edit switches the task to MANUAL so
    // automatic progress recalculation can never overwrite this choice.
    if (task.progressMode === 'AUTO') {
      task.progressMode = 'MANUAL';
    }
    task.progress = selected.percentage;

    // Reuse the existing milestone evaluation + status auto-sync semantics
    // of the client GET routes (identical rules; server-derived state).
    const now = new Date();
    const currentProgress = task.progress;
    let autoCompleted = false;

    task.milestones = milestones.map(m => {
      const shouldBeReached = currentProgress >= m.percentage;
      if (shouldBeReached && !m.reached) {
        return { ...m.toObject ? m.toObject() : m, reached: true, reachedAt: now };
      } else if (!shouldBeReached && m.reached) {
        return { ...m.toObject ? m.toObject() : m, reached: false, reachedAt: null };
      }
      return m.toObject ? m.toObject() : m;
    });

    if (task.status !== 'CANCELLED' && task.status !== 'PENDING_APPROVAL') {
      if (currentProgress >= 100 && task.status !== 'COMPLETED') {
        task.status = 'COMPLETED';
        autoCompleted = true;
      } else if (currentProgress > 0 && task.status === 'PENDING') {
        task.status = 'ACTIVE';
      } else if (currentProgress < 100 && task.status === 'COMPLETED') {
        // DOWNWARD SYNC: same rule as the client GET routes.
        task.status = currentProgress > 0 ? 'ACTIVE' : 'PENDING';
      }
    }

    if (autoCompleted) {
      // Same settlement as every other completion path (no history rewrite:
      // guarded by commissionEarned inside the shared service).
      try {
        await settleTaskCommissionOnCompletion(task);
      } catch (settleErr) {
        console.error(`[MILESTONE CHANGE] Commission settlement failed for task ${task._id}:`, settleErr.message);
      }
    }

    await task.save();
    if (autoCompleted) await notifyAutoCompletion(task);

    return res.status(200).json({
      task: {
        progress: task.progress,
        progressMode: task.progressMode,
        status: task.status,
        milestones: task.milestones.map(m => ({
          id: m._id ? m._id.toString() : undefined,
          name: m.name,
          percentage: m.percentage,
          color: m.color,
          reached: m.reached || false,
          reachedAt: m.reachedAt || null,
        })),
        lastMilestoneChange: task.lastMilestoneChange ? {
          by: task.lastMilestoneChange.by ? task.lastMilestoneChange.by.toString() : null,
          at: task.lastMilestoneChange.at || null,
          from: task.lastMilestoneChange.from || null,
          to: task.lastMilestoneChange.to || null,
        } : null,
        canEditMilestone: task.allowAssignedMilestoneEdit === true
          && ['PENDING', 'ACTIVE'].includes(task.status),
      },
    });
  } catch (err) {
    console.error('[MILESTONE CHANGE ERROR]', err);
    return res.status(500).json({ error: 'Failed to update milestone' });
  }
});

// ======================================================================
// CLIENT CONTENT SUBMISSION (Phase 2)
// Allows client to submit content for their purchased task
// ======================================================================
router.post('/tasks/:taskId/content', async (req, res) => {
  try {
    const { taskId } = req.params;
    const clientId = req.user.id;
    const { contentText, contentLinks, driveLink } = req.body || {};

    // Find the task
    const task = await Task.findById(taskId).exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Ensure the task belongs to the current client OR user is assigned operational user
    const isTaskOwner = task.clientId && task.clientId.toString() === clientId;
    const isAssignedUser = (task.assignedUsers || []).some(u => {
      if (!u.userId) return false;
      const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
      return userIdStr === clientId;
    });
    
    if (!isTaskOwner && !isAssignedUser) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Owner-only: commission recipients (assignedUsers) cannot submit content
    if (!isTaskOwner) {
      return res.status(403).json({ error: 'Only the task owner can perform this action' });
    }

    // Only allow content submission for active/pending tasks (not completed/cancelled)
    if (task.status === 'COMPLETED' || task.status === 'CANCELLED') {
      return res.status(400).json({ error: 'Cannot submit content for completed or cancelled tasks' });
    }

    // Validate contentText (optional, max 5000 chars)
    if (contentText !== undefined) {
      if (typeof contentText !== 'string') {
        return res.status(400).json({ error: 'contentText must be a string' });
      }
      if (contentText.length > 5000) {
        return res.status(400).json({ error: 'contentText cannot exceed 5000 characters' });
      }
      task.clientContentText = contentText.trim();
    }

    // Validate contentLinks (optional, array of strings, max 10)
    if (contentLinks !== undefined) {
      if (!Array.isArray(contentLinks)) {
        return res.status(400).json({ error: 'contentLinks must be an array' });
      }
      if (contentLinks.length > 10) {
        return res.status(400).json({ error: 'Maximum 10 content links allowed' });
      }
      // Filter out empty strings and validate each link
      const validLinks = contentLinks
        .filter(link => typeof link === 'string' && link.trim().length > 0)
        .map(link => link.trim());
      task.clientContentLinks = validLinks;
    }

    // Validate driveLink (optional, string)
    if (driveLink !== undefined) {
      if (typeof driveLink !== 'string') {
        return res.status(400).json({ error: 'driveLink must be a string' });
      }
      task.clientDriveLink = driveLink.trim();
    }

    // Mark content as submitted
    task.clientContentSubmittedAt = new Date();
    task.clientContentSubmitted = true;

    await task.save();

    console.log(`[CONTENT_SUBMIT] Task ${taskId} content submitted by client ${clientId}`);

    return res.status(200).json({
      success: true,
      message: 'Content submitted successfully',
      task: {
        id: task._id.toString(),
        clientContentText: task.clientContentText,
        clientContentLinks: task.clientContentLinks,
        clientDriveLink: task.clientDriveLink,
        clientContentSubmittedAt: task.clientContentSubmittedAt,
        clientContentSubmitted: task.clientContentSubmitted,
      }
    });
  } catch (err) {
    console.error('[CONTENT_SUBMIT ERROR]', err);
    return res.status(500).json({ error: 'Failed to submit content' });
  }
});

// ======================================================================
// TASK DISCUSSION SYSTEM (Phase 6)
// Client can send messages within task context
// ======================================================================

// GET /client/tasks/:taskId/messages - Paginated messages (for load more)
router.get('/tasks/:taskId/messages', async (req, res) => {
  try {
    const { taskId } = req.params;
    const clientId = req.user.id;
    const page = parseInt(req.query.page) || 0; // 0 = latest, 1 = older, etc.
    const limit = parseInt(req.query.limit) || 30;
    
    const task = await Task.findById(taskId).select('messages clientId assignedUsers').populate('assignedUsers.userId', 'profile.designation').exec();
    
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }
    
    // Verify access: task owner OR assigned user
    const isTaskOwner = task.clientId && task.clientId.toString() === clientId;
    const isAssignedUser = (task.assignedUsers || []).some(u => {
      if (!u.userId) return false;
      const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
      return userIdStr === clientId;
    });
    
    if (!isTaskOwner && !isAssignedUser) {
      return res.status(403).json({ error: 'Not authorized' });
    }
    
    const allMessages = task.messages || [];
    const totalMessages = allMessages.length;

    // Helper: map a raw message to response format
    const mapMessage = (m) => {
      let senderLabel = 'CLIENT';
      if (m.sender === 'ADMIN') {
        senderLabel = 'ADMIN';
      } else if (m.senderId) {
        const assignedUser = (task.assignedUsers || []).find(u => {
          if (!u.userId) return false;
          const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
          return userIdStr === m.senderId.toString();
        });
        if (assignedUser) {
          senderLabel = 'ASSIGNED_USER';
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

router.post('/tasks/:taskId/message', async (req, res) => {
  try {
    const { taskId } = req.params;
    const clientId = req.user.id;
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

    const task = await Task.findById(taskId).populate('assignedUsers.userId', 'profile.designation').exec();

    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Verify access: task owner OR assigned user
    const isTaskOwner = task.clientId && task.clientId.toString() === clientId;
    const isAssignedUser = (task.assignedUsers || []).some(u => {
      if (!u.userId) return false;
      const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
      return userIdStr === clientId;
    });
    
    if (!isTaskOwner && !isAssignedUser) {
      return res.status(403).json({ error: 'Not authorized to message on this task' });
    }

    // Add message
    const newMessage = {
      sender: 'CLIENT',
      senderId: clientId,
      text: (text || '').trim() || (attachments?.length ? '[Image]' : ''),
      attachments: attachments || [],
      createdAt: new Date(),
    };

    task.messages = task.messages || [];
    task.messages.push(newMessage);
    await task.save();
    console.log('[DISCUSSION] Client message saved to task:', taskId);

    // AI Assistant foundation: non-blocking enqueue after the existing save.
    // Feature-flagged in the service; errors can never affect manual chat.
    try {
      const savedMessage = task.messages[task.messages.length - 1];
      if (task.clientId && savedMessage?.sender === 'CLIENT') {
        const { notifyClientMessage } = require('../services/ai/aiDraftService');
        notifyClientMessage({
          channel: 'TASK_CHAT',
          clientId: task.clientId,
          taskId: task._id,
          sourceMessageId: savedMessage._id,
          sender: 'CLIENT',
          text: savedMessage.text,
        });
      }
    } catch (aiErr) {
      console.error('[AI ASSISTANT] task chat enqueue hook error (non-blocking):', aiErr?.message || aiErr);
    }

    // Notify admin(s) with email
    try {
      const { createNotification, NOTIFICATION_TYPES, ENTITY_TYPES } = require('../services/notificationService');
      const admins = await User.find({ role: 'ADMIN', isDeleted: { $ne: true } }).select('_id').exec();
      const adminUrl = process.env.ADMIN_FRONTEND_URL || process.env.ADMIN_URL || 'https://admin.goviralads.com';
      const taskUrl = `${adminUrl}/tasks/${task._id}?scrollToChat=true`;
      
      // Get last 3 messages for email preview
      const recentMessages = (task.messages || []).slice(-3).map(m => ({
        sender: m.sender,
        text: m.text.substring(0, 100) + (m.text.length > 100 ? '...' : ''),
        createdAt: m.createdAt
      }));
      
      for (const admin of admins) {
        await createNotification({
          recipientId: admin._id,
          type: NOTIFICATION_TYPES.TASK_MESSAGE,
          title: `New message on: ${task.title}`,
          message: (text || '').trim().substring(0, 200) + ((text || '').length > 200 ? '...' : ''),
          relatedEntity: { entityType: ENTITY_TYPES.TASK, entityId: task._id },
          taskUrl: taskUrl,
          recentMessages: recentMessages,
          notifyByEmail: true,
        });
      }
      console.log(`[DISCUSSION] Notified ${admins.length} admin(s) with email`);
      
      // Send push notifications to ALL admins (using role-based lookup)
      const clientUser = await User.findById(clientId).select('name email').exec();
      const senderName = clientUser?.name || clientUser?.email || 'Client';
      const messagePreview = (text || '').trim() || '[Image attachment]';
      
      console.log('[PUSH] Client → Admin: Sending push notification to ALL admins');
      console.log('[PUSH] Sender:', senderName);
      
      // Use sendMessageToAllAdmins to notify ALL admin device tokens
      pushNotificationService.sendMessageToAllAdmins(
        senderName,
        task.title,
        task._id.toString(),
        messagePreview
      ).then(result => {
        console.log('[PUSH] Client → Admin result:', result);
      }).catch(err => console.error('[PUSH] Admin notification failed:', err.message));
    } catch (notifErr) {
      console.error('[DISCUSSION] Notification error:', notifErr.message);
    }

    console.log(`[DISCUSSION] Client ${clientId} sent message on task ${taskId}`);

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
// CHAT MEDIA (Phase 1) — R2 direct-upload foundation (client)
// Media bytes NEVER pass through this server: browsers PUT directly to
// R2 using the short-lived presigned URLs issued below.
// =======================================================================

// POST /client/tasks/:taskId/media/upload-url — issue a presigned PUT URL
router.post('/tasks/:taskId/media/upload-url', async (req, res) => {
  try {
    if (!mediaStorage.isEnabled()) {
      return res.status(403).json({ error: 'Chat media is disabled' });
    }
    const { taskId } = req.params;
    const clientId = req.user.id; // identity from JWT only — never from body/query
    const { kind, filename, size, mime } = req.body || {};

    const task = await Task.findById(taskId).select('clientId assignedUsers').exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Existing task access rules: owner OR assigned user
    const isTaskOwner = task.clientId && task.clientId.toString() === clientId;
    const isAssignedUser = (task.assignedUsers || []).some(u => {
      if (!u.userId) return false;
      const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
      return userIdStr === clientId;
    });
    if (!isTaskOwner && !isAssignedUser) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    const result = await mediaStorage.issueUpload({ taskId, kind, filename, size, mime });
    return res.status(200).json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[CHAT MEDIA] upload-url error:', err.message);
    return res.status(500).json({ error: 'Failed to issue upload URL' });
  }
});

// GET /client/tasks/:taskId/media-url?key=... — short-lived presigned GET.
// Only keys already stored in this task's message attachments are allowed.
router.get('/tasks/:taskId/media-url', async (req, res) => {
  try {
    if (!mediaStorage.isEnabled()) {
      return res.status(403).json({ error: 'Chat media is disabled' });
    }
    const { taskId } = req.params;
    const clientId = req.user.id; // identity from JWT only
    const key = req.query.key;

    const task = await Task.findById(taskId).select('messages clientId assignedUsers').exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Existing task access rules: owner OR assigned user
    const isTaskOwner = task.clientId && task.clientId.toString() === clientId;
    const isAssignedUser = (task.assignedUsers || []).some(u => {
      if (!u.userId) return false;
      const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
      return userIdStr === clientId;
    });
    if (!isTaskOwner && !isAssignedUser) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    const result = await mediaStorage.issueViewUrl(task, key);
    return res.status(200).json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('[CHAT MEDIA] media-url error:', err.message);
    return res.status(500).json({ error: 'Failed to issue media URL' });
  }
});

// DELETE /client/tasks/:taskId/media — delete ONE chat media attachment.
// Body: { messageId, key }. Server-side authorization (all JWT-derived):
//   1. task access: owner OR assigned user (same rule as media-url)
//   2. message ownership: sender === 'CLIENT' AND senderId === requester
//      — a client can never delete admin media or another client's media.
// The R2 object is deleted FIRST; the Mongo attachment is marked deleted
// ONLY after the storage deletion succeeds. Idempotent. Legacy string
// image attachments are never affected.
router.delete('/tasks/:taskId/media', async (req, res) => {
  try {
    if (!mediaStorage.isEnabled()) {
      return res.status(403).json({ error: 'Chat media is disabled' });
    }
    const { taskId } = req.params;
    const clientId = req.user.id; // identity from JWT only — never from body/query
    const { messageId, key } = req.body || {};
    if (!messageId || typeof key !== 'string') {
      return res.status(400).json({ error: 'messageId and key are required' });
    }

    const task = await Task.findById(taskId).select('messages clientId assignedUsers').exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Existing task access rules: owner OR assigned user
    const isTaskOwner = task.clientId && task.clientId.toString() === clientId;
    const isAssignedUser = (task.assignedUsers || []).some(u => {
      if (!u.userId) return false;
      const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
      return userIdStr === clientId;
    });
    if (!isTaskOwner && !isAssignedUser) {
      return res.status(403).json({ error: 'Not authorized' });
    }

    const message = (task.messages || []).find(m => m._id && m._id.toString() === String(messageId));
    if (!message) {
      return res.status(404).json({ error: 'Message not found' });
    }
    // Message ownership: only the client who sent it may delete its media
    if (message.sender !== 'CLIENT' || !message.senderId || message.senderId.toString() !== clientId) {
      return res.status(403).json({ error: 'Not authorized to delete this media' });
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
// APPROVAL REQUEST SYSTEM (Phase 7) - Client Endpoints
// =======================================================================

// POST /client/tasks/:taskId/approvals/:approvalId/select - Submit selection
router.post('/tasks/:taskId/approvals/:approvalId/select', async (req, res) => {
  try {
    const { taskId, approvalId } = req.params;
    const clientId = req.user.id;
    const { selectedOptions } = req.body || {};

    // Validation
    if (!selectedOptions || !Array.isArray(selectedOptions) || selectedOptions.length === 0) {
      return res.status(400).json({ error: 'At least one option must be selected' });
    }

    const task = await Task.findById(taskId).exec();
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }

    // Verify task belongs to client OR user is assigned operational user
    const isTaskOwner = task.clientId && task.clientId.toString() === clientId;
    const isAssignedUser = (task.assignedUsers || []).some(u => {
      if (!u.userId) return false;
      const userIdStr = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
      return userIdStr === clientId;
    });
    
    if (!isTaskOwner && !isAssignedUser) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Owner-only: commission recipients (assignedUsers) cannot submit approval selections
    if (!isTaskOwner) {
      return res.status(403).json({ error: 'Only the task owner can perform this action' });
    }

    const approval = task.approvalRequests?.find(a => a.id === approvalId);
    if (!approval) {
      return res.status(404).json({ error: 'Approval request not found' });
    }

    // Check if visible to client
    if (!approval.isVisibleToClient) {
      return res.status(403).json({ error: 'Approval request is not visible' });
    }

    // FIX 1/2/5: Single lock rule - locked if has history AND allowChanges is false
    const hasHistory = (approval.selectionsHistory || []).length > 0;
    const isLocked = hasHistory && !approval.allowChanges;
    if (isLocked) {
      return res.status(400).json({ message: 'Approval locked' });
    }

    // Validate selected options
    const validOptions = approval.options || [];
    const invalidSelections = selectedOptions.filter(opt => !validOptions.includes(opt));
    if (invalidSelections.length > 0) {
      return res.status(400).json({ error: 'Invalid option(s) selected' });
    }

    // For single type, only allow one selection
    if (approval.type === 'single' && selectedOptions.length > 1) {
      return res.status(400).json({ error: 'Only one option can be selected for single-type approvals' });
    }

    // Add to history
    approval.selectionsHistory = approval.selectionsHistory || [];
    approval.selectionsHistory.push({
      selectedOptions: selectedOptions.map(o => o.trim()),
      selectedBy: 'CLIENT',
      timestamp: new Date(),
    });

    await task.save();

    // Notify admin(s)
    try {
      const { createNotification, NOTIFICATION_TYPES, ENTITY_TYPES } = require('../services/notificationService');
      const admins = await User.find({ role: 'ADMIN', isDeleted: { $ne: true } }).select('_id').exec();
      const adminUrl = process.env.ADMIN_FRONTEND_URL || process.env.ADMIN_URL || 'https://admin.goviralads.com';
      const taskUrl = `${adminUrl}/tasks/${task._id}?scrollToChat=true`;
      
      for (const admin of admins) {
        await createNotification({
          recipientId: admin._id,
          type: NOTIFICATION_TYPES.TASK_MESSAGE,
          title: `Approval updated: ${task.title}`,
          message: `Client selected: ${selectedOptions.join(', ')}`,
          relatedEntity: { entityType: ENTITY_TYPES.TASK, entityId: task._id },
          taskUrl: taskUrl,
          notifyByEmail: true,
        });
      }
      console.log(`[APPROVAL] Notified ${admins.length} admin(s) of client selection`);
    } catch (notifErr) {
      console.error('[APPROVAL] Notification error:', notifErr.message);
    }

    console.log(`[APPROVAL] Client ${clientId} submitted selection on approval ${approvalId}`);

    return res.status(200).json({
      success: true,
      approval,
    });
  } catch (err) {
    console.error('[APPROVAL SELECTION ERROR]', err);
    return res.status(500).json({ error: 'Failed to submit selection' });
  }
});

router.get('/task-templates', async (req, res) => {
  try {
    const templates = await TaskTemplate.find({ isActive: true })
      .sort({ createdAt: -1 })
      .exec();

    return res.status(200).json({
      templates: templates.map((t) => ({
        id: t._id.toString(),
        name: t.name,
        description: t.description,
        creditCost: t.creditCost,
        createdAt: t.createdAt,
      })),
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve task templates' });
  }
});

router.post('/tasks/purchase', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { templateId, priority, startDate, endDate, publicNotes, progressMode } = req.body || {};

    if (!templateId) {
      return res.status(400).json({ error: 'templateId is required' });
    }

    // Idempotency: prevent duplicate purchase within 30 seconds
    const thirtySecondsAgo = new Date(Date.now() - 30 * 1000);
    const recentTemplatePurchase = await Task.findOne({
      clientId,
      templateId,
      status: TASK_STATUS.PENDING,
      createdAt: { $gte: thirtySecondsAgo },
    }).exec();
    if (recentTemplatePurchase) {
      return res.status(409).json({ error: 'Duplicate purchase detected. Please wait a moment.' });
    }

    // Prepare task options with additional fields
    const taskOptions = {
      priority: priority || 'Medium',  // Default to Medium
      startDate: startDate || new Date(),
      endDate: endDate || null,
      publicNotes: publicNotes || '',
      progressMode: progressMode || 'AUTO',
    };
    
    // Initial progress is included in the service's financial transaction.
    const result = await purchaseTaskFromTemplate(clientId, templateId, taskOptions);

    // --- Notification Hook (Phase 5) ---
    try {
      const mainAdmin = require('../../config').MAIN_ADMIN_ID;
      if (mainAdmin) {
        await createNotification({
          recipientId: mainAdmin,
          type: NOTIFICATION_TYPES.TASK_PURCHASED,
          title: 'New Task Purchased',
          message: `Client ${req.user.identifier} purchased a task: ${result.task.title}`,
          relatedEntity: {
            entityType: ENTITY_TYPES.TASK,
            entityId: result.task._id,
          },
          notifyByEmail: true, // Email trigger for admin
        });
      }
    } catch (err) {
      console.error('Failed to notify admin of task purchase:', err.message);
    }
    // ------------------------------------

    return res.status(201).json({
      task: {
        id: result.task._id.toString(),
        title: result.task.title,
        description: result.task.description,
        creditCost: result.task.creditCost,
        priority: result.task.priority,
        startDate: result.task.startDate,
        endDate: result.task.endDate,
        publicNotes: result.task.publicNotes,
        progressMode: result.task.progressMode,
        progress: result.task.progress,
        status: result.task.status,
        createdAt: result.task.createdAt,
      },
      walletBalance: result.newBalance,
      transactionId: result.transaction._id.toString(),
    });
  } catch (err) {
    if (err.message === 'Insufficient balance') {
      return res.status(400).json({ error: 'Insufficient balance' });
    }
    if (err.message === 'Task template not found') {
      return res.status(404).json({ error: 'Task template not found' });
    }
    if (err.message === 'Task template is not available') {
      return res.status(400).json({ error: 'Task template is not available' });
    }
    return res.status(500).json({ error: 'Failed to purchase task' });
  }
});

router.get('/plans', async (req, res) => {
  console.log('[FORENSIC] ===== GET /client/plans CALLED =====');
  try {
    const clientId = req.user.id;
    const clientObjectId = new mongoose.Types.ObjectId(clientId);
    const { categoryId, search, sort } = req.query;
    
    console.log('[FORENSIC] Client ID:', clientId);
    console.log('[FORENSIC] Category filter:', categoryId || 'ALL');
    console.log('[FORENSIC] Search:', search || 'none');
    console.log('[FORENSIC] Sort:', sort || 'default');

    // STRICT VISIBILITY: Only active plans with proper visibility
    let query = { 
      isListedInPlans: true, 
      clientId: null,
      isActivePlan: true,
      $or: [
        { visibility: 'PUBLIC' },
        { visibility: 'SELECTED', allowedClients: { $in: [clientObjectId] } },
      ]
    };
    
    console.log('[FORENSIC] Query filter:', JSON.stringify(query));
    
    // Category filter
    if (categoryId && categoryId !== 'ALL') {
      query.categoryId = categoryId;
    }
    
    let plansQuery = Task.find(query)
      .populate('categoryId', 'name icon color slug');
    
    // Sorting
    switch(sort) {
      case 'price_low':
        plansQuery = plansQuery.sort({ creditCost: 1 });
        break;
      case 'price_high':
        plansQuery = plansQuery.sort({ creditCost: -1 });
        break;
      case 'newest':
      default:
        plansQuery = plansQuery.sort({ createdAt: -1 });
    }
    
    const allPlans = await plansQuery.exec();
    
    console.log('[FORENSIC] Plans found from DB:', allPlans.length);
    allPlans.forEach(p => console.log('[FORENSIC] - Plan:', p.title, '| Active:', p.isActivePlan));
    
    // Filter by targetClients
    let filteredPlans = allPlans.filter(plan => {
      if (!plan.targetClients || plan.targetClients.length === 0) {
        return true;
      }
      return plan.targetClients.some(targetId => targetId.toString() === clientId);
    });
    
    // Search filter (client-side after DB query for now)
    if (search && search.trim()) {
      const searchLower = search.toLowerCase();
      filteredPlans = filteredPlans.filter(p => 
        p.title?.toLowerCase().includes(searchLower) ||
        p.description?.toLowerCase().includes(searchLower)
      );
    }
    
    console.log('Plans found:', filteredPlans.length);

    // Booking availability for this client. Only { available, statusText } is
    // returned: the daily limit, today's count and the remaining slots are
    // internal and must never reach a customer.
    const bookingByPlan = await planBookingService.buildCustomerBookingMap(filteredPlans);

    return res.status(200).json({
      plans: filteredPlans.map((p) => ({
        id: p._id.toString(),
        title: p.title,
        description: p.description,
        creditCost: p.creditCost,
        ...publicCommerce(p),
        featureImage: p.featureImage,
        planMedia: p.planMedia,
        offerPrice: p.offerPrice,
        originalPrice: p.originalPrice,
        countdownEndDate: p.countdownEndDate,
        quantity: p.showQuantityToClient ? p.quantity : null,
        showCreditsToClient: p.showCreditsToClient,
        progressTarget: p.progressTarget,
        categoryId: p.categoryId ? p.categoryId._id.toString() : null,
        categoryName: p.categoryId ? p.categoryId.name : null,
        categoryIcon: p.categoryId ? p.categoryId.icon : null,
        categoryColor: p.categoryId ? p.categoryId.color : null,
        publicNotes: p.publicNotes,
        // Checkout re-reads this list to merge live plan data into the cart, so
        // the scope block shown before payment needs the same admin-configured
        // delivery/inclusion values the detail endpoint already returns.
        deliveryDuration: p.deliveryDuration ?? null,
        planIncluded: p.planIncluded || [],
        planExcluded: p.planExcluded || [],
        planRevisions: p.planRevisions ?? null,
        createdAt: p.createdAt,
        requireLink: p.requireLink || false,
        requireCustomInput: p.requireCustomInput || false,
        customInputLabel: p.customInputLabel || '',
        customInputPlaceholder: p.customInputPlaceholder || '',
        booking: bookingByPlan.get(p._id.toString()) || { available: true, statusText: null },
      })),
    });
  } catch (err) {
    console.error('Client marketplace error:', err);
    return res.status(500).json({ error: 'Failed to retrieve marketplace plans' });
  }
});

// GET /client/categories - Get all active categories for marketplace
router.get('/categories', async (req, res) => {
  try {
    console.log('[CLIENT CATEGORIES] Fetching active categories');
    const categories = await Category.find({ isActive: true })
      .sort({ order: 1, name: 1 })
      .exec();
    
    console.log('[CLIENT CATEGORIES] Found', categories.length, 'active categories');
    
    // Get plan counts for each category
    const categoryCounts = await Task.aggregate([
      { $match: { isListedInPlans: true, clientId: null, isActivePlan: { $ne: false } } },
      { $group: { _id: '$categoryId', count: { $sum: 1 } } }
    ]);
    
    const countMap = {};
    categoryCounts.forEach(c => {
      if (c._id) countMap[c._id.toString()] = c.count;
    });
    
    // Count uncategorized plans
    const uncategorizedCount = await Task.countDocuments({
      isListedInPlans: true,
      clientId: null,
      isActivePlan: { $ne: false },
      categoryId: null
    });

    return res.status(200).json({
      categories: [
        // Add "All" pseudo-category
        {
          id: 'ALL',
          name: 'All',
          icon: '🏠',
          color: '#6366f1',
          slug: 'all',
          planCount: categoryCounts.reduce((sum, c) => sum + c.count, 0) + uncategorizedCount
        },
        ...categories.map(c => ({
          id: c._id.toString(),
          name: c.name,
          slug: c.slug,
          icon: c.icon,
          image: c.image,
          color: c.color,
          description: c.description,
          planCount: countMap[c._id.toString()] || 0,
        }))
      ],
    });
  } catch (err) {
    console.error('Categories error:', err);
    return res.status(500).json({ error: 'Failed to retrieve categories' });
  }
});

// GET /client/plans/:planId - Get single plan detail
router.get('/plans/:planId', async (req, res) => {
  try {
    const { planId } = req.params;
    const clientId = req.user.id;
    
    const plan = await Task.findById(planId)
      .populate('categoryId', 'name icon color slug')
      .exec();
    
    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }
    
    if (!plan.isListedInPlans || plan.clientId !== null) {
      return res.status(404).json({ error: 'Plan not available' });
    }
    
    // Check if plan is active
    if (!plan.isActivePlan) {
      return res.status(404).json({ error: 'Plan not available' });
    }
    
    // Check visibility rules
    const visibility = plan.visibility || 'PUBLIC';
    if (visibility === 'HIDDEN') {
      return res.status(404).json({ error: 'Plan not available' });
    }
    if (visibility === 'SELECTED') {
      const allowedClients = plan.allowedClients || [];
      const isAllowed = allowedClients.some(id => id.toString() === clientId);
      if (!isAllowed) {
        return res.status(404).json({ error: 'Plan not available' });
      }
    }
    
    // Check targeting (legacy field)
    if (plan.targetClients && plan.targetClients.length > 0) {
      const isTargeted = plan.targetClients.some(targetId => targetId.toString() === clientId);
      if (!isTargeted) {
        return res.status(403).json({ error: 'You are not eligible for this plan' });
      }
    }
    
    const booking = await planBookingService.getCustomerBooking(plan);
    const availabilitySubscription = await planAvailabilityNotifications.getSubscription(clientId, plan._id);

    return res.status(200).json({
      plan: {
        id: plan._id.toString(),
        title: plan.title,
        description: plan.description,
        creditCost: plan.creditCost,
        ...publicCommerce(plan),
        featureImage: plan.featureImage,
        planMedia: plan.planMedia,
        offerPrice: plan.offerPrice,
        originalPrice: plan.originalPrice,
        countdownEndDate: plan.countdownEndDate,
        quantity: plan.showQuantityToClient ? plan.quantity : null,
        showQuantityToClient: plan.showQuantityToClient,
        showCreditsToClient: plan.showCreditsToClient,
        progressTarget: plan.progressTarget,
        progressMode: plan.progressMode,
        milestones: plan.milestones,
        categoryId: plan.categoryId ? plan.categoryId._id.toString() : null,
        categoryName: plan.categoryId ? plan.categoryId.name : null,
        categoryIcon: plan.categoryId ? plan.categoryId.icon : null,
        categoryColor: plan.categoryId ? plan.categoryId.color : null,
        publicNotes: plan.publicNotes,
        // PLAN CONTENT: admin-configured delivery/scope/revision data. All are
        // optional; legacy plans return empty values and the UI hides them.
        deliveryDuration: plan.deliveryDuration ?? null,
        planIncluded: plan.planIncluded || [],
        planExcluded: plan.planExcluded || [],
        planRevisions: plan.planRevisions ?? null,
        createdAt: plan.createdAt,
        requireLink: plan.requireLink || false,
        requireCustomInput: plan.requireCustomInput || false,
        customInputLabel: plan.customInputLabel || '',
        customInputPlaceholder: plan.customInputPlaceholder || '',
        booking,
        availabilitySubscription,
      },
    });
  } catch (err) {
    console.error('Plan detail error:', err);
    return res.status(500).json({ error: 'Failed to retrieve plan' });
  }
});

// ===== Client-controlled plan availability notifications =====
// A client may ask to be alerted when ONE full plan opens again. The plan must
// be one this client can actually see, using the same visibility gate as the
// plan detail route above.
async function loadPlanForClientAlert(planId, clientId) {
  if (!mongoose.Types.ObjectId.isValid(planId)) {
    return { error: 'Plan not found', status: 404 };
  }
  const plan = await Task.findById(planId).exec();
  if (!plan || !plan.isListedInPlans || plan.clientId !== null || !plan.isActivePlan) {
    return { error: 'Plan not found', status: 404 };
  }
  const visibility = plan.visibility || 'PUBLIC';
  if (visibility === 'HIDDEN') {
    return { error: 'Plan not found', status: 404 };
  }
  if (visibility === 'SELECTED') {
    const isAllowed = (plan.allowedClients || []).some(id => id.toString() === clientId);
    if (!isAllowed) return { error: 'Plan not found', status: 404 };
  }
  if (plan.targetClients && plan.targetClients.length > 0) {
    const isTargeted = plan.targetClients.some(targetId => targetId.toString() === clientId);
    if (!isTargeted) return { error: 'You are not eligible for this plan', status: 403 };
  }
  return { plan };
}

// POST /client/plans/:planId/availability-subscription
// Body: { enabled: true | false }
// ON  -> save this client's subscription for THIS plan only.
// OFF -> cancel this client's pending subscription for THIS plan.
// The client identity always comes from the authenticated token, never from the
// request body, so subscriptions stay private to each client.
router.post('/plans/:planId/availability-subscription', async (req, res) => {
  try {
    // Identity ALWAYS comes from the authenticated token, never the body.
    const clientId = req.user.id;
    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be true or false' });
    }
    if (!mongoose.Types.ObjectId.isValid(req.params.planId)) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    if (enabled === false) {
      // Turning an alert OFF must always work for the authenticated client, even
      // when the plan has since been hidden, delisted or closed: otherwise the
      // client could never clear their own pending alert. It only touches this
      // caller's (clientId, planId) row, so it cannot affect anyone else, and no
      // availability verdict is returned for a plan they may no longer see.
      const subscription = await planAvailabilityNotifications.setSubscription(clientId, req.params.planId, false);
      console.log(
        `[AVAILABILITY] client ${clientId} unsubscribed from plan ${req.params.planId}`
      );
      return res.status(200).json({
        subscription: {
          planId: req.params.planId,
          subscribed: subscription.subscribed,
          planAvailableNow: null,
        },
      });
    }

    const { plan, error, status } = await loadPlanForClientAlert(req.params.planId, clientId);
    if (error) return res.status(status).json({ error });

    const subscription = await planAvailabilityNotifications.setSubscription(clientId, plan._id, true);
    console.log(`[AVAILABILITY] client ${clientId} subscribed to plan ${plan._id}`);
    // Report the CURRENT booking verdict so the client is told the truth: a
    // subscription taken while the plan is bookable only fires after the plan
    // becomes unavailable and opens again.
    const booking = await planBookingService.getCustomerBooking(plan);
    return res.status(200).json({
      subscription: {
        planId: plan._id.toString(),
        subscribed: subscription.subscribed,
        planAvailableNow: booking.available !== false,
      },
    });
  } catch (err) {
    console.error('Availability subscription error:', err);
    return res.status(500).json({ error: 'Failed to update availability notification' });
  }
});

// LEGACY DIRECT PLAN PURCHASE - DISABLED
// This endpoint used to deduct credits and create tasks in one step, bypassing
// admin approval. No client build calls it: the cart (/client/purchase-cart)
// is the only plan purchase path. It is kept registered so an old client
// receives an explicit, non-destructive answer instead of a silent 404, and it
// never deducts credits or creates a task.
router.post('/plans/:planId/purchase', async (req, res) => {
  return res.status(410).json({
    error: 'Direct plan purchase is no longer available. Add the plan to your cart and check out; every plan order requires admin approval.',
    code: 'DIRECT_PLAN_PURCHASE_DISABLED',
    cartUrl: '/cart',
  });
});

// CLIENT SUBSCRIPTION ENDPOINTS (PHASE E)

// GET SUBSCRIPTIONS
router.get('/subscriptions', async (req, res) => {
  try {
    const clientId = req.user.id;

    // Fetch active subscriptions
    const allSubscriptions = await Subscription.find({ isActive: true })
      .populate('tasks', 'title creditCost')
      .sort({ createdAt: -1 })
      .exec();

    console.log('Total subscriptions found (before targeting):', allSubscriptions.length);

    // Filter by targetClients
    const filteredSubscriptions = allSubscriptions.filter(sub => {
      // If targetClients is null or empty array, visible to all
      if (!sub.targetClients || sub.targetClients.length === 0) {
        return true;
      }
      // If targetClients is set, check if current client is in the list
      return sub.targetClients.some(targetId => targetId.toString() === clientId);
    });

    console.log('Filtered subscriptions for client:', filteredSubscriptions.length);

    return res.status(200).json({
      subscriptions: filteredSubscriptions.map(s => ({
        id: s._id.toString(),
        title: s.title,
        description: s.description,
        tasks: s.tasks.map(t => ({
          id: t._id.toString(),
          title: t.title,
          creditCost: t.creditCost,
        })),
        totalPrice: s.totalPrice,
        offerPrice: s.offerPrice,
        durationDays: s.durationDays,
        featureImage: s.featureImage,
        createdAt: s.createdAt,
      })),
    });
  } catch (err) {
    console.error('Client subscriptions error:', err);
    return res.status(500).json({ error: 'Failed to retrieve subscriptions' });
  }
});

// PURCHASE SUBSCRIPTION
router.post('/subscriptions/:id/purchase', async (req, res) => {
  try {
    const { id } = req.params;
    const clientId = req.user.id;

    // 1. Fetch the subscription
    const subscription = await Subscription.findById(id).populate('tasks').exec();

    if (!subscription) {
      return res.status(404).json({ error: 'Subscription not found' });
    }

    // 2. Validate it's active
    if (!subscription.isActive) {
      return res.status(400).json({ error: 'This subscription is not available' });
    }

    // 3. Check targeting
    if (subscription.targetClients && subscription.targetClients.length > 0) {
      const isTargeted = subscription.targetClients.some(targetId => targetId.toString() === clientId);
      if (!isTargeted) {
        return res.status(403).json({ error: 'You are not eligible for this subscription' });
      }
    }

    // 4. Determine price (pricing rule unchanged)
    const price = subscription.offerPrice || subscription.totalPrice || 0;

    if (!(price > 0)) {
      return res.status(400).json({ error: 'This subscription has no payable price' });
    }

    // Duplicate guard: a bundle may have at most one pending order. The partial
    // unique index on Order (clientId + subscriptionId) enforces this in the
    // write itself, so two concurrent requests cannot both deduct credits.
    const pendingOrder = await Order.findOne({
      clientId,
      subscriptionId: subscription._id,
      orderStatus: ORDER_STATUS.PENDING_APPROVAL,
    }).exec();
    if (pendingOrder) {
      return res.status(409).json({
        error: 'A subscription order for this bundle is already awaiting approval',
        existingOrderId: pendingOrder.orderId,
      });
    }

    // 5. Get wallet
    const wallet = await Wallet.findOne({ clientId }).exec();

    if (!wallet) {
      return res.status(404).json({ error: 'Wallet not found' });
    }

    // 6. HYBRID CREDIT DEDUCTION: subscriptionCredits first, then walletCredits
    const nowBundle = new Date();
    const subNotExpiredBundle = wallet.subscriptionExpiresAt && new Date(wallet.subscriptionExpiresAt) > nowBundle;
    const availableSubCreditsBundle = subNotExpiredBundle ? (wallet.subscriptionCredits || 0) : 0;
    const availableWalletCreditsBundle = wallet.walletCredits || 0;
    const totalAvailableBundle = availableSubCreditsBundle + availableWalletCreditsBundle;

    if (totalAvailableBundle < price) {
      return res.status(400).json({ error: 'Insufficient credits' });
    }

    // Calculate deduction: subscriptionCredits FIRST, then walletCredits
    const subDeductBundle = Math.min(availableSubCreditsBundle, price);
    const remainingBundle = price - subDeductBundle;
    const walletDeductBundle = Math.min(availableWalletCreditsBundle, remainingBundle);

    // Build the order items from the bundle's tasks. Each task becomes one
    // order line, so approving the order creates exactly the tasks this bundle
    // always produced - through the existing order approval path.
    const orderItems = subscription.tasks.map(task => {
      const unitPrice = Number(task.creditCost) || 0;
      return {
        planId: task._id,
        planTitle: task.title,
        planImage: task.featureImage || (task.planMedia && task.planMedia[0]?.url) || null,
        planIcon: task.icon || '📦',
        categoryId: task.categoryId || null,
        categoryName: null,
        quantity: 1,
        unitPrice,
        originalPrice: task.originalPrice || task.creditCost || null,
        totalPrice: unitPrice,
        planSnapshot: {
          ...serviceSnapshot(task),
          description: task.description || '',
          creditCost: unitPrice,
          publicNotes: task.publicNotes || '',
          progressMode: task.progressMode || 'AUTO',
          progressTarget: task.progressTarget || 100,
          milestones: task.milestones || [],
          autoCompletionCap: task.autoCompletionCap || 100,
          allowAssignedMilestoneEdit: task.allowAssignedMilestoneEdit === true,
          customInputLabel: '',
          defaultAssignedUsers: [],
          defaultCommissionRoles: task.defaultCommissionRoles || [],
          defaultCostBreakdown: task.defaultCostBreakdown || { expenses: 0, tax: 0, other: 0 },
          ...(task.costBreakdown ? { costBreakdown: task.costBreakdown } : {}),
          commissionBaseAmount: task.commissionBaseAmount || null,
          deliveryDuration: task.deliveryDuration || null,
        },
        inputs: [],
      };
    });

    if (orderItems.length === 0) {
      return res.status(400).json({ error: 'This subscription has no tasks to deliver' });
    }

    // Line prices keep each task's own creditCost; the bundle price stays
    // authoritative for what is actually charged.
    const nominalSubtotal = orderItems.reduce((sum, item) => sum + item.totalPrice, 0);
    const subtotal = Math.max(nominalSubtotal, price);
    const discount = subtotal - price;

    // Deduct and create the pending order atomically. The balance predicate is
    // part of the write, so a concurrent deduction cannot overdraw, and the
    // partial unique index on subscriptionId stops a second pending order.
    const session = await mongoose.startSession();
    session.startTransaction();
    let order;
    try {
      const balanceGuard = {};
      if (subDeductBundle > 0) balanceGuard.subscriptionCredits = { $gte: subDeductBundle };
      if (walletDeductBundle > 0) balanceGuard.walletCredits = { $gte: walletDeductBundle };

      const incUpdateBundle = {};
      if (subDeductBundle > 0) incUpdateBundle.subscriptionCredits = -subDeductBundle;
      if (walletDeductBundle > 0) incUpdateBundle.walletCredits = -walletDeductBundle;

      const walletUpdate = await Wallet.findOneAndUpdate(
        { _id: wallet._id, ...balanceGuard },
        { $inc: incUpdateBundle },
        { new: true, session }
      );

      if (!walletUpdate) {
        const conflict = new Error('Your credit balance changed while placing this order. Please review your bundle and try again.');
        conflict.status = 409;
        throw conflict;
      }

      const orderDocs = await Order.create([{
        clientId,
        items: orderItems,
        subtotal,
        discount,
        totalAmount: price,
        subscriptionCreditsUsed: subDeductBundle,
        walletCreditsUsed: walletDeductBundle,
        paymentMethod: 'WALLET',
        paymentStatus: PAYMENT_STATUS.PAID,
        orderStatus: ORDER_STATUS.PENDING_APPROVAL,
        subscriptionId: subscription._id,
      }], { session });

      order = orderDocs[0];

      const transactionDocs = await WalletTransaction.create([{
        walletId: wallet._id,
        type: 'ORDER_PAYMENT',
        amount: -price,
        description: `Order Payment: ${order.orderId} (${subscription.title})`,
        referenceId: order._id,
      }], { session });

      order.transactionId = transactionDocs[0]._id;
      await order.save({ session });

      await session.commitTransaction();
    } catch (txError) {
      await session.abortTransaction();
      if (txError && txError.code === 11000) {
        return res.status(409).json({ error: 'A subscription order for this bundle is already awaiting approval' });
      }
      throw txError;
    } finally {
      session.endSession();
    }

    // Notify the main admin: the bundle is now an order awaiting approval,
    // exactly like a cart order. Push only - only a UPI attempt needs an email.
    try {
      const { mainAdminIdentifier } = require('../config');
      const adminUser = await User.findOne({ identifier: mainAdminIdentifier }).exec();
      if (adminUser) {
        const clientUser = await User.findById(clientId).select('identifier profile.name').lean().exec();
        const clientLabel = clientUser?.profile?.name || clientUser?.identifier || req.user.identifier;
        await createNotification({
          recipientId: adminUser._id,
          type: NOTIFICATION_TYPES.NEW_ORDER,
          title: 'New Plan Order Awaiting Approval',
          message: `${clientLabel} placed wallet order ${order.orderId} for ${subscription.title} (${price} credits: ${subDeductBundle} subscription + ${walletDeductBundle} wallet). Credits are deducted now; tasks are created only after approval.`,
          relatedEntity: { entityType: ENTITY_TYPES.ORDER, entityId: order._id },
          notifyByPush: true,
          pushUrl: `/wallet?tab=planRequests&orderId=${order._id}`,
        });
      }
    } catch (notifErr) {
      console.error('Failed to notify admin of subscription order:', notifErr.message);
    }

    const updatedWallet = await Wallet.findOne({ clientId }).exec();

    return res.status(201).json({
      success: true,
      order: {
        id: order._id.toString(),
        orderId: order.orderId,
        status: order.orderStatus,
        totalAmount: order.totalAmount,
        createdAt: order.createdAt,
      },
      subscription: {
        id: subscription._id.toString(),
        title: subscription.title,
      },
      tasksCreated: 0,
      walletBalance: (updatedWallet?.walletCredits || 0) + (updatedWallet?.subscriptionCredits || 0),
      message: 'Order placed successfully. Awaiting admin approval.',
    });
  } catch (err) {
    console.error('Subscription purchase error:', err);
    return res.status(err.status || 500).json({ error: err.message || 'Failed to purchase subscription' });
  }
});

router.get('/tasks', async (req, res) => {
  try {
    const clientId = req.user.id;

    // STRICT VISIBILITY: Return tasks where user is owner OR assigned operational user
    // This allows assigned team members (project managers/editors) to see their tasks
    const filter = {
      isListedInPlans: { $ne: true },
      $or: [
        { clientId: clientId },  // Task owner
        { 'assignedUsers.userId': clientId }, // Split-assignment user
        { assignedTo: clientId } // Existing single-assignment fallback user
      ]
    };
    console.log('Filter:', JSON.stringify(filter));
    const tasks = await Task.find(filter).sort({ createdAt: -1 }).exec();
    console.log('Tasks found:', tasks.length);

    const now = new Date();
    const processedTasks = [];

    // === COMMISSION DISPLAY (Phase 3) — read-only, recipient-only exposure ===
    // Same semantics as the single-task endpoint: expose ONLY the authenticated
    // user's own persisted net commission per task, sourced from EarningsLedger
    // (never recalculated). COMMISSION_REVERSED entries are stored as negative
    // amounts, so a plain sum yields the correct net. Net <= 0 => null.
    // ONE aggregation for the whole list (no per-task queries).
    let commissionByTask = new Map();
    // Ledger-backed (settled) commissions — drives the "Commission earned"
    // vs display-only "Commission in process" label in the UI.
    const settledByTask = new Map();
    try {
      const taskIds = tasks.map(t => t._id);
      if (taskIds.length > 0) {
        const rows = await EarningsLedger.aggregate([
          {
            $match: {
              userId: new mongoose.Types.ObjectId(clientId), // authenticated user only — never from request params
              sourceTaskId: { $in: taskIds },
              type: { $in: ['COMMISSION_EARNED', 'COMMISSION_REVERSED'] },
            },
          },
          { $group: { _id: '$sourceTaskId', net: { $sum: '$amount' } } },
        ]);
        for (const row of rows || []) {
          if (row && row._id && typeof row.net === 'number' && row.net > 0) {
            commissionByTask.set(row._id.toString(), row.net);
            settledByTask.set(row._id.toString(), true);
          }
        }
      }
    } catch (commissionErr) {
      // Fail safe: any lookup problem means the UI keeps its existing display
      console.error('[CLIENT-TASKS] myCommission lookup failed:', commissionErr.message);
      commissionByTask = new Map();
    }

    // === CLIENT NAME PRELOAD — ONE batch query for the whole list (no N+1) ===
    // Resolves the existing Task.clientId -> User.profile.name relationship.
    // Names are returned only for assigned working-user task views below.
    let clientNameById = new Map();
    try {
      const clientIds = [...new Set(tasks.filter(t => t.clientId).map(t => t.clientId.toString()))];
      if (clientIds.length > 0) {
        const clients = await User.find({ _id: { $in: clientIds } }).select('profile.name').lean();
        for (const client of clients || []) {
          if (client?._id) clientNameById.set(client._id.toString(), client.profile?.name || null);
        }
      }
    } catch (clientNameErr) {
      console.error('[CLIENT-TASKS] client name preload failed:', clientNameErr.message);
      clientNameById = new Map();
    }

    // === ORDER CODE PRELOAD — ONE batch query for the whole list (no N+1) ===
    // Resolves the existing Task.orderId -> Order.orderId relationship. Same
    // source as a per-task Order.findById(), but preloaded in a single find.
    let orderCodeByTask = new Map();
    try {
      const orderIds = [...new Set(tasks.filter(t => t.orderId).map(t => t.orderId.toString()))];
      if (orderIds.length > 0) {
        const orders = await Order.find({ _id: { $in: orderIds } }).select('orderId').lean();
        for (const o of orders || []) {
          if (o && o._id) orderCodeByTask.set(o._id.toString(), o.orderId || null);
        }
      }
    } catch (orderErr) {
      // Fail safe: orderCode stays null for every task
      console.error('[CLIENT-TASKS] orderCode preload failed:', orderErr.message);
      orderCodeByTask = new Map();
    }

    // === CUSTOM PROGRESS ICON PRELOAD — ONE batch query (no N+1) ===
    // Same source/resolution semantics as the single-task endpoint resolver:
    // only icons of type 'custom' need a ProgressIconLibrary URL lookup;
    // preset/default icons carry everything the client needs.
    let customIconUrlByValue = new Map();
    try {
      const customValues = [...new Set(
        tasks
          .filter(t => t.progressIcon && t.progressIcon.type === 'custom' && t.progressIcon.value)
          .map(t => t.progressIcon.value.toString())
      )];
      if (customValues.length > 0) {
        const { ProgressIconLibrary } = require('../models/ProgressIconLibrary');
        const icons = await ProgressIconLibrary.find({ _id: { $in: customValues } }).select('url').lean();
        for (const ic of icons || []) {
          if (ic && ic._id) customIconUrlByValue.set(ic._id.toString(), ic.url || null);
        }
      }
    } catch (iconErr) {
      // Fail safe: custom icons fall back to no-url shape below
      console.error('[CLIENT-TASKS] progressIcon preload failed:', iconErr.message);
      customIconUrlByValue = new Map();
    }

    for (const t of tasks) {
      let needsSave = false;
      let autoCompleted = false; // true only at the transition INTO COMPLETED
      let currentStatus = t.status;
      let currentProgress = t.progress;
      let currentMilestones = t.milestones || [];

      // FIX #2: Auto-start scheduled tasks if startDate has passed
      // PENDING = Scheduled, ACTIVE = In Progress
      if (currentStatus === 'PENDING' && t.startDate && new Date(t.startDate) <= now) {
        t.status = 'ACTIVE';
        currentStatus = 'ACTIVE';
        needsSave = true;
        console.log(`[AUTO-START] Task ${t._id} started: startDate ${t.startDate} <= now`);
      }

      // Recalculate progress for AUTO mode tasks
      if (t.progressMode === 'AUTO' && t.startDate && t.endDate) {
        const start = new Date(t.startDate);
        const end = new Date(t.endDate);
        const cap = t.autoCompletionCap || 100;
        
        if (now < start) {
          currentProgress = 0;
        } else if (now >= end) {
          currentProgress = cap;
        } else {
          const totalDuration = end - start;
          const elapsed = now - start;
          currentProgress = Math.min((elapsed / totalDuration) * 100, cap);
        }
        currentProgress = Math.round(currentProgress * 10) / 10;
        
        if (Math.abs(currentProgress - t.progress) > 0.1) {
          t.progress = currentProgress;
          needsSave = true;
        }
      } else if (t.progressMode === 'MANUAL') {
        // MANUAL mode: progress is admin-controlled.
        // Do NOT recalculate from progressAchieved.
        currentProgress = t.progress || 0;
      }

      // FIX #1: Evaluate milestones based on current progress
      if (currentMilestones.length > 0) {
        let milestonesChanged = false;
        currentMilestones = currentMilestones.map(m => {
          const shouldBeReached = currentProgress >= m.percentage;
          if (shouldBeReached && !m.reached) {
            milestonesChanged = true;
            return { ...m.toObject ? m.toObject() : m, reached: true, reachedAt: now };
          } else if (!shouldBeReached && m.reached) {
            milestonesChanged = true;
            return { ...m.toObject ? m.toObject() : m, reached: false, reachedAt: null };
          }
          return m.toObject ? m.toObject() : m;
        });
        if (milestonesChanged) {
          t.milestones = currentMilestones;
          needsSave = true;
        }
      }

      // FIX #3: Auto-update status based on progress (only if not cancelled/completed manually)
      if (currentStatus !== 'CANCELLED' && currentStatus !== 'PENDING_APPROVAL') {
        if (currentProgress >= 100 && currentStatus !== 'COMPLETED') {
          t.status = 'COMPLETED';
          currentStatus = 'COMPLETED';
          needsSave = true;
          autoCompleted = true;
        } else if (currentProgress > 0 && currentStatus === 'PENDING') {
          t.status = 'ACTIVE';
          currentStatus = 'ACTIVE';
          needsSave = true;
        } else if (currentProgress < 100 && currentStatus === 'COMPLETED') {
          // DOWNWARD SYNC: resulting progress is below 100% — COMPLETED
          // ("Delivered") must not persist, even when it was set manually.
          // Revert to the existing active/scheduled status (no new statuses).
          t.status = currentProgress > 0 ? 'ACTIVE' : 'PENDING';
          currentStatus = t.status;
          needsSave = true;
        }
      }

      // COMMISSION SETTLEMENT (current-flow fix): settle at the transition
      // INTO COMPLETED using the SAME calculation and ledger writer as the
      // admin completion paths. Read-only for history (commissionEarned
      // guard — no backfill, no re-settlement). The settled amounts are
      // merged into commissionByTask so THIS response already shows the
      // authenticated user's own share (the list aggregation above ran
      // before the sync loop).
      if (autoCompleted) {
        try {
          const settled = await settleTaskCommissionOnCompletion(t);
          if (settled.settled) {
            const ownAmount = settled.memberAmounts.get(clientId);
            if (typeof ownAmount === 'number' && ownAmount > 0) {
              commissionByTask.set(t._id.toString(), ownAmount);
              settledByTask.set(t._id.toString(), true);
            }
          }
        } catch (settleErr) {
          console.error(`[TASK SYNC] Commission settlement failed for task ${t._id}:`, settleErr.message);
        }
      }

      // Save if any changes detected
      if (needsSave) {
        await t.save();
        console.log(`[TASK SYNC] Task ${t._id} updated: status=${t.status}, progress=${t.progress}`);
        // Record the actual completion time exactly once — only at the transition
        // INTO COMPLETED (later reads of an already-COMPLETED task never re-fire).
        if (autoCompleted) await notifyAutoCompletion(t);
      }

      // COMMISSION PRE-COMPLETION DISPLAY (display-only): same rule as the
      // single-task endpoint — before completion, and only while the task has
      // never settled (commissionEarned == null), project the authenticated
      // user's own commission with the SAME calculation the settlement flow
      // uses. No writes, no ledger rows; settlement stays exactly on the
      // existing completion flow. Non-commission users get null.
      let myCommission = commissionByTask.get(t._id.toString()) || null;
      let commissionSettled = settledByTask.get(t._id.toString()) === true;
      if (
        myCommission === null
        && t.commissionEarned == null
        && ['PENDING', 'ACTIVE', 'PENDING_APPROVAL'].includes(currentStatus)
      ) {
        const projected = projectUserCommission(t, clientId);
        if (projected !== null) {
          myCommission = projected;
          commissionSettled = false;
        }
      }

      const isTaskOwner = t.clientId && t.clientId.toString() === clientId;
      const isAssignedViaUsers = (t.assignedUsers || []).some(u => {
        if (!u.userId) return false;
        const uid = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
        return uid === clientId;
      });
      const isAssignedViaAssignedTo = t.assignedTo && t.assignedTo.toString() === clientId;
      const isAssignedUser = !isTaskOwner && (isAssignedViaUsers || isAssignedViaAssignedTo);

      processedTasks.push({
        id: t._id.toString(),
        title: t.title,
        description: t.description,
        creditCost: t.creditCost,
        creditsUsed: t.creditsUsed || 0,
        priority: t.priority,
        startDate: t.startDate,
        endDate: t.endDate,
        publicNotes: t.publicNotes,
        progressMode: t.progressMode,
        progress: currentProgress,
        progressTarget: t.progressTarget,
        progressAchieved: t.progressAchieved,
        showProgressDetails: t.showProgressDetails,
        status: currentStatus,
        deadline: t.deadline || t.endDate,
        createdAt: t.createdAt,
        updatedAt: t.updatedAt,
        quantity: t.quantity,
        showQuantityToClient: t.showQuantityToClient,
        showCreditsToClient: t.showCreditsToClient,
        featureImage: t.featureImage,
        offerPrice: t.offerPrice,
        originalPrice: t.originalPrice,
        countdownEndDate: t.countdownEndDate,
        // Commission-only indicator: true for either existing assignment field,
        // but never for the task owner/buyer.
        isAssignedUser,
        // Existing Task.clientId -> User.profile.name, exposed only to the
        // assigned working user; no duplicate client-name storage.
        clientName: isAssignedUser && t.clientId
          ? (clientNameById.get(t.clientId.toString()) || null)
          : null,
        // Expose the owner ID only for an already-authorized assigned task so
        // the Task List can filter its already-loaded task data locally.
        clientId: isAssignedUser && t.clientId ? t.clientId.toString() : null,
        // Server-authoritative list eligibility for the existing milestone
        // PATCH endpoint. No extra request is needed per card.
        canEditMilestone: (() => {
          const isOwner = t.clientId && t.clientId.toString() === clientId;
          if (
            isOwner
            || !['PENDING', 'ACTIVE'].includes(currentStatus)
            || !Array.isArray(currentMilestones)
            || currentMilestones.length === 0
          ) return false;
          const isAssignedViaUsers = (t.assignedUsers || []).some(u => {
            if (!u.userId) return false;
            const uid = typeof u.userId === 'object' && u.userId._id ? u.userId._id.toString() : u.userId.toString();
            return uid === clientId;
          });
          const isAssignedViaAssignedTo = t.assignedTo && t.assignedTo.toString() === clientId;
          return (isAssignedViaUsers || isAssignedViaAssignedTo) && t.allowAssignedMilestoneEdit === true;
        })(),
        // COMMISSION DISPLAY (Phase 3): the logged-in user's OWN net commission
        // for this task — the settled EarningsLedger net after completion, or
        // the display-only pre-completion projection. Never contains another
        // recipient's amount. commissionSettled === false marks the projected
        // "Commission in process" state; true is the ledger-backed amount.
        myCommission,
        commissionSettled,
        // PROGRESS ICON — expose the SAME existing field/source as the single-task
        // endpoint (additive, read-only) so the Task List can render the existing
        // platform icon via the existing PresetIcon system. Custom icon URLs come
        // from the batch-preloaded ProgressIconLibrary map above (no per-task query).
        progressIcon: (() => {
          const icon = t.progressIcon || { type: 'default', value: '' };
          if (icon.type === 'custom' && icon.value) {
            return {
              type: 'custom',
              value: icon.value,
              url: customIconUrlByValue.get(icon.value.toString()) || null
            };
          }
          return icon;
        })(),
        // ORDER LINKAGE — expose the existing human-readable Order ID (Order.orderId)
        // for tasks created from an order; null when the task has no order.
        // Read from the batch-preloaded order map (no per-task query).
        orderCode: t.orderId
          ? (orderCodeByTask.get(t.orderId.toString()) || null)
          : null,
        // FIX #1: Include milestones in response; id is required by the
        // existing PATCH /client/tasks/:taskId/milestone endpoint.
        milestones: currentMilestones.map(m => ({
          id: m._id ? m._id.toString() : undefined,
          name: m.name,
          percentage: m.percentage,
          color: m.color,
          reached: m.reached || false,
          reachedAt: m.reachedAt || null,
        })),
        // SUPPORT NAVIGATION: Include counts for filtering
        messagesCount: t.messages?.length || 0,
        approvalRequestsCount: t.approvalRequests?.length || 0,
        // Include last activity timestamps for sorting
        lastMessageAt: t.messages?.length > 0 ? t.messages[t.messages.length - 1].createdAt : null,
        lastApprovalAt: t.approvalRequests?.length > 0 ? t.approvalRequests[t.approvalRequests.length - 1].createdAt : null,
      });
    }

    return res.status(200).json({ tasks: processedTasks });
  } catch (err) {
    console.error('Client tasks error:', err);
    return res.status(500).json({ error: 'Failed to retrieve tasks' });
  }
});

router.get('/dashboard', async (req, res) => {
  try {
    const clientId = req.user.id;

    const walletSummary = await getClientWalletSummary(clientId);

    if (!walletSummary) {
      return res.status(404).json({ error: 'Wallet not found' });
    }

    const taskSummary = await getClientTaskSummary(clientId);
    const recentActivity = await getClientRecentActivity(clientId, 7);

    return res.status(200).json({
      summary: {
        currentBalance: walletSummary.currentBalance,
        lifetimeSpending: walletSummary.lifetimeSpending,
        lifetimeAdded: walletSummary.lifetimeAdded,
        lifetimeTasks: taskSummary.totalTasks,
      },
      tasksByStatus: taskSummary.tasksByStatus,
      completionRate: taskSummary.completionRate,
      recentActivity: {
        last7Days: {
          spending: recentActivity.spending,
          tasksCreated: recentActivity.tasksCreated,
        },
      },
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve dashboard' });
  }
});

router.get('/insights/spending', async (req, res) => {
  try {
    const clientId = req.user.id;

    const wallet = await Wallet.findOne({ clientId }).exec();

    if (!wallet) {
      return res.status(404).json({ error: 'Wallet not found' });
    }

    const transactions = await WalletTransaction.find({
      walletId: wallet._id,
      amount: { $lt: 0 },
    })
      .populate('referenceId')
      .sort({ createdAt: -1 })
      .exec();

    const totalSpending = transactions.reduce((sum, t) => sum + Math.abs(t.amount), 0);

    const spendingByMonth = {};
    const taskBreakdown = {};

    for (const transaction of transactions) {
      const monthKey = new Date(transaction.createdAt).toISOString().substring(0, 7);

      if (!spendingByMonth[monthKey]) {
        spendingByMonth[monthKey] = 0;
      }
      spendingByMonth[monthKey] += Math.abs(transaction.amount);

      if (transaction.referenceId) {
        const task = await Task.findById(transaction.referenceId).populate('templateId', 'name').exec();

        if (task) {
          const taskName = task.templateId ? task.templateId.name : task.title;

          if (!taskBreakdown[taskName]) {
            taskBreakdown[taskName] = { count: 0, spending: 0 };
          }

          taskBreakdown[taskName].count++;
          taskBreakdown[taskName].spending += Math.abs(transaction.amount);
        }
      }
    }

    const averageTaskCost = transactions.length > 0 ? totalSpending / transactions.length : 0;

    const topTasks = Object.entries(taskBreakdown)
      .map(([name, data]) => ({
        taskName: name,
        count: data.count,
        spending: data.spending,
      }))
      .sort((a, b) => b.spending - a.spending)
      .slice(0, 5);

    return res.status(200).json({
      totalSpending,
      averageTaskCost: Math.round(averageTaskCost * 100) / 100,
      spendingByMonth: Object.entries(spendingByMonth)
        .map(([month, amount]) => ({ month, amount }))
        .sort((a, b) => b.month.localeCompare(a.month)),
      topTasks,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve spending insights' });
  }
});

router.get('/insights/tasks', async (req, res) => {
  try {
    const clientId = req.user.id;

    const taskSummary = await getClientTaskSummary(clientId);

    const tasks = await Task.find({ clientId })
      .populate('templateId', 'name')
      .sort({ createdAt: -1 })
      .exec();

    const tasksByTemplate = {};

    tasks.forEach((task) => {
      const templateName = task.templateId ? task.templateId.name : 'Custom/Assigned';

      if (!tasksByTemplate[templateName]) {
        tasksByTemplate[templateName] = 0;
      }

      tasksByTemplate[templateName]++;
    });

    const completedTasks = tasks.filter((t) => t.status === 'COMPLETED');
    const avgDuration = completedTasks.length > 0
      ? completedTasks.reduce((sum, t) => {
          const duration = new Date(t.updatedAt) - new Date(t.createdAt);
          return sum + duration;
        }, 0) / completedTasks.length
      : 0;

    const avgDurationDays = Math.round((avgDuration / (1000 * 60 * 60 * 24)) * 100) / 100;

    return res.status(200).json({
      taskSummary: {
        totalTasks: taskSummary.totalTasks,
        tasksByStatus: taskSummary.tasksByStatus,
        completionRate: taskSummary.completionRate,
      },
      tasksByTemplate: Object.entries(tasksByTemplate)
        .map(([name, count]) => ({ templateName: name, count }))
        .sort((a, b) => b.count - a.count),
      averageTaskDuration: avgDurationDays,
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to retrieve task insights' });
  }
});

// --- Workflow Timeline (date-wise ORDER -> START -> END insight graph) ---
// Client-scoped by authenticateJWT + requireClient above: clientId is ALWAYS the
// authenticated user's own id — never taken from the request body/query, so no
// other client's orders/tasks can ever be exposed. Same event semantics and the
// same inclusive UTC date-boundary convention as the admin analytics timelines:
// order event = Order.createdAt, start = Task.startDate, end = Task.endDate shown
// strictly as END DATE. The ACTUAL completion date is exposed as `completedAt`
// from the earliest persisted TASK_COMPLETED notification per task (one batched
// query — no N+1); tasks without that record report completedAt = null (no
// legacy backfill, never derived from endDate or updatedAt).
const { buildTimelineJourneyMap, findTimelineEventTaskIds, findTimelineTasks } = require('../utils/workflowTimeline');

router.get('/insights/timeline', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { startDate, endDate } = req.query;
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if ((startDate && (!datePattern.test(startDate) || Number.isNaN(Date.parse(`${startDate}T00:00:00.000Z`))))
      || (endDate && (!datePattern.test(endDate) || Number.isNaN(Date.parse(`${endDate}T23:59:59.999Z`))))) {
      return res.status(400).json({ error: 'startDate and endDate must use YYYY-MM-DD.' });
    }

    const rangeFilter = {};
    if (startDate) rangeFilter.$gte = new Date(`${startDate}T00:00:00.000Z`);
    if (endDate) rangeFilter.$lte = new Date(`${endDate}T23:59:59.999Z`);
    if (rangeFilter.$gte && rangeFilter.$lte && rangeFilter.$gte > rangeFilter.$lte) {
      return res.status(400).json({ error: 'startDate cannot be after endDate.' });
    }
    const hasRange = Object.keys(rangeFilter).length > 0;
    // Unlike the old raw $gte/$lte object, this nests date operators under
    // createdAt exactly as the working Admin timeline does.
    const createdAtFilter = hasRange ? { createdAt: rangeFilter } : {};

    // CLIENT-role working users can reach this route too. Scope Tasks on the
    // server to ownership OR either existing assignment representation; order
    // events remain ownership-only so assignments never reveal another client's order.
    const taskBase = { isDeleted: { $ne: true }, isListedInPlans: { $ne: true } };
    const taskVisibility = {
      $or: [
        { clientId },
        { 'assignedUsers.userId': clientId },
        { assignedTo: clientId },
      ],
    };
    // A task belongs on the timeline when its START or END date falls inside the
    // range, OR when its ACTUAL completion event (a TASK_COMPLETED notification
    // createdAt inside the range) falls inside it — even if startDate/endDate are
    // outside. One batched server-side query; the clientId (= req.user.id, never
    // client-supplied) base filter still ANDs over the whole $or, so completion
    // ids belonging to other clients can never surface here.
    let eventTaskIds = { completedIds: [], approvedIds: [] };
    if (hasRange) {
      try {
        eventTaskIds = await findTimelineEventTaskIds(rangeFilter);
      } catch (err) {
        console.error('Timeline completedInRangeIds query failed:', err.message);
      }
    }
    const orders = await Order.find({ clientId, ...(hasRange ? {
      $or: [{ createdAt: rangeFilter }, { approvedAt: rangeFilter }, { completedAt: rangeFilter }],
    } : {}) }).sort({ createdAt: 1 })
      .select('orderId clientId totalAmount orderStatus createdAt approvedAt completedAt items.planTitle')
      .limit(500).lean();
    const tasks = await findTimelineTasks({
      taskScope: { $and: [taskBase, taskVisibility] },
      rangeFilter, ...eventTaskIds, orderIds: orders.map(o => o._id), limit: 500,
    });

    // Client names are required only for non-owner assigned-task cards. Resolve
    // existing Task.clientId -> User.profile.name once for the whole response.
    const clientNameById = new Map();
    const assignedTaskClientIds = [...new Set(tasks
      .filter(t => t.clientId && t.clientId.toString() !== clientId)
      .map(t => t.clientId.toString()))];
    if (assignedTaskClientIds.length > 0) {
      try {
        const clients = await User.find({ _id: { $in: assignedTaskClientIds } }).select('profile.name').lean();
        for (const client of clients) clientNameById.set(client._id.toString(), client.profile?.name || null);
      } catch (clientNameErr) {
        console.error('Timeline client name lookup failed:', clientNameErr.message);
      }
    }

    // Reuse recorded task events. Order context remains ownership-only, even
    // when the caller is assigned to another client's task.
    const journeyByTask = await buildTimelineJourneyMap(tasks, clientId, orders);

    res.json({
      range: { startDate: startDate || null, endDate: endDate || null },
      orders: orders.map(o => ({
        id: o._id.toString(),
        orderId: o.orderId || '',
        approvedAt: o.approvedAt || null,
        completedAt: o.completedAt || null,
        totalAmount: o.totalAmount || 0,
        orderStatus: o.orderStatus,
        createdAt: o.createdAt,
        services: (o.items || []).map(i => i.planTitle).filter(Boolean)
      })),
      tasks: tasks.map(t => ({
        id: t._id.toString(),
        title: t.title || 'Task',
        status: t.status,
        startDate: t.startDate || null,
        endDate: t.endDate || null,
        deadline: t.deadline || null,
        clientId: t.clientId?.toString() || null,
        // Only an assigned working user receives another client's display name.
        clientName: t.clientId && t.clientId.toString() !== clientId
          ? (clientNameById.get(t.clientId.toString()) || null)
          : null,
        ...journeyByTask.get(t._id.toString()),
        creditCost: t.creditCost || 0
      }))
    });
  } catch (err) {
    console.error('Client insights timeline error:', err);
    res.status(500).json({ error: 'Failed to load workflow timeline' });
  }
});

// --- Notification Routes (Phase 5) ---

router.get('/notifications', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { unreadOnly } = req.query;

    // Enforce inAppNotifications preference: if disabled, hide in-app notifications from bell
    const userPrefs = await User.findById(clientId).select('preferences.inAppNotifications').lean();
    if (userPrefs && userPrefs.preferences?.inAppNotifications === false) {
      return res.status(200).json({ notifications: [], unreadCount: 0 });
    }

    const notifications = await getNotificationsForUser(clientId, {
      unreadOnly: unreadOnly === 'true',
    });

    const unreadCount = await getUnreadCount(clientId);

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
    const clientId = req.user.id;
    const { id: notificationId } = req.params;

    const notification = await markNotificationAsRead(notificationId, clientId);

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
    const clientId = req.user.id;

    const count = await markAllNotificationsAsRead(clientId);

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

// GET /client/notices - Get notices for this client (recent + paginated)
router.get('/notices', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { page = 1, limit = 10, viewAll = false } = req.query;

    // Build filter for notices targeting this client or ALL
    // Combine targeting filter AND expiration filter using $and
    const effectiveFilter = {
      isActive: true,
      $and: [
        {
          $or: [
            { targetType: 'ALL' },
            { targetType: 'SELECTED', targetClients: clientId },
          ],
        },
        {
          $or: [
            { expiresAt: null },
            { expiresAt: { $gt: new Date() } },
          ],
        },
      ],
    };

    const skip = viewAll === 'true' ? (parseInt(page) - 1) * parseInt(limit) : 0;
    const queryLimit = viewAll === 'true' ? parseInt(limit) : 3;

    const notices = await Notice.find(effectiveFilter)
      .sort({ isPinned: -1, priority: -1, createdAt: -1 })
      .skip(skip)
      .limit(queryLimit)
      .exec();

    const total = await Notice.countDocuments(effectiveFilter).exec();

    // Check which notices the client has responded to
    const serializeNotice = n => {
      const hasResponded = n.responses?.some(r => r.clientId?.toString() === clientId);
      const myResponse = n.responses?.find(r => r.clientId?.toString() === clientId);
      return {
        id: n._id.toString(),
        title: n.title,
        content: n.content,
        type: n.type,
        priority: n.priority,
        responseRequired: n.responseRequired,
        responseType: n.responseType,
        hasResponded,
        myResponse: myResponse ? {
          responseType: myResponse.responseType,
          value: myResponse.value,
          respondedAt: myResponse.respondedAt,
        } : null,
        isPinned: n.isPinned,
        imageUrl: n.imageUrl,
        linkUrl: n.linkUrl,
        linkText: n.linkText,
        expiresAt: n.expiresAt,
        createdAt: n.createdAt,
      };
    };
    const attentionNotices = req.query.includeAttention === 'true'
      ? await Notice.find({ $and: [effectiveFilter, { $or: [
        { responseRequired: true, 'responses.clientId': { $ne: clientId } },
        { responseRequired: { $ne: true }, priority: { $in: ['HIGH', 'URGENT'] }, viewedBy: { $ne: clientId } },
      ] }] }).sort({ isPinned: -1, priority: -1, createdAt: -1 }).limit(50).exec()
      : [];

    return res.status(200).json({
      notices: notices.map(serializeNotice),
      ...(req.query.includeAttention === 'true' ? { attentionNotices: attentionNotices.map(serializeNotice) } : {}),
      pagination: viewAll === 'true' ? {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit)),
      } : { total },
    });
  } catch (err) {
    console.error('Failed to retrieve notices:', err);
    return res.status(500).json({ error: 'Failed to retrieve notices' });
  }
});

// GET /client/notices/:noticeId - Get single notice detail
router.get('/notices/:noticeId', async (req, res) => {
  try {
    const { noticeId } = req.params;
    const clientId = req.user.id;

    const notice = await Notice.findById(noticeId).exec();

    if (!notice || !notice.isActive) {
      return res.status(404).json({ error: 'Notice not found' });
    }

    // Check if client is allowed to view this notice
    const isTargeted = notice.targetType === 'ALL' || 
      (notice.targetType === 'SELECTED' && notice.targetClients?.some(t => t.toString() === clientId));
    
    if (!isTargeted) {
      return res.status(403).json({ error: 'Access denied' });
    }

    // Mark as viewed
    if (!notice.viewedBy?.some(v => v.toString() === clientId)) {
      notice.viewedBy = notice.viewedBy || [];
      notice.viewedBy.push(clientId);
      notice.viewCount = (notice.viewCount || 0) + 1;
      await notice.save();
    }

    const myResponse = notice.responses?.find(r => r.clientId?.toString() === clientId);

    return res.status(200).json({
      notice: {
        id: notice._id.toString(),
        title: notice.title,
        content: notice.content,
        type: notice.type,
        priority: notice.priority,
        responseRequired: notice.responseRequired,
        responseType: notice.responseType,
        hasResponded: !!myResponse,
        myResponse: myResponse ? {
          responseType: myResponse.responseType,
          value: myResponse.value,
          fileUrl: myResponse.fileUrl,
          respondedAt: myResponse.respondedAt,
        } : null,
        isPinned: notice.isPinned,
        imageUrl: notice.imageUrl,
        linkUrl: notice.linkUrl,
        linkText: notice.linkText,
        expiresAt: notice.expiresAt,
        createdAt: notice.createdAt,
      },
    });
  } catch (err) {
    console.error('Failed to retrieve notice:', err);
    return res.status(500).json({ error: 'Failed to retrieve notice' });
  }
});

// POST /client/notices/:noticeId/respond - Respond to a notice
router.post('/notices/:noticeId/respond', async (req, res) => {
  try {
    const { noticeId } = req.params;
    const clientId = req.user.id;
    const { responseType, value, fileUrl } = req.body || {};

    const notice = await Notice.findById(noticeId).exec();

    if (!notice || !notice.isActive) {
      return res.status(404).json({ error: 'Notice not found' });
    }

    // Check if client is allowed to respond to this notice
    const isTargeted = notice.targetType === 'ALL' || 
      (notice.targetType === 'SELECTED' && notice.targetClients?.some(t => t.toString() === clientId));
    
    if (!isTargeted) {
      return res.status(403).json({ error: 'Access denied' });
    }

    if (notice.responseType === 'NONE') {
      return res.status(400).json({ error: 'This notice does not accept responses' });
    }

    // Check if already responded
    const existingResponseIdx = notice.responses?.findIndex(r => r.clientId?.toString() === clientId);
    
    const newResponse = {
      clientId,
      responseType: responseType || (notice.responseType === 'YES_NO' ? 'YES' : notice.responseType),
      value: value || null,
      fileUrl: fileUrl || null,
      respondedAt: new Date(),
    };

    if (existingResponseIdx >= 0) {
      // Update existing response
      notice.responses[existingResponseIdx] = newResponse;
    } else {
      // Add new response
      notice.responses = notice.responses || [];
      notice.responses.push(newResponse);
    }

    await notice.save();

    // --- Notification Hook: Notify admin about client response ---
    try {
      const { mainAdminIdentifier } = require('../config');
      const User = require('../models/User');
      
      const adminUser = await User.findOne({ identifier: mainAdminIdentifier }).exec();
      if (adminUser) {
        await createNotification({
          recipientId: adminUser._id,
          type: NOTIFICATION_TYPES.NOTICE_RESPONSE,
          title: 'Client Response Received',
          message: `Client responded to notice: "${notice.title.substring(0, 50)}${notice.title.length > 50 ? '...' : ''}" — Response: ${value !== undefined ? String(value).substring(0, 50) : responseType}`,
          relatedEntity: {
            entityType: ENTITY_TYPES.NOTICE,
            entityId: notice._id,
          },
          metadata: {
            response: value !== undefined ? value : responseType,
            responseType: responseType,
            noticeTitle: notice.title,
          },
          notifyByEmail: true,
        });
        
        console.log(`[NOTICE_RESPONSE] Notification sent to admin for notice ${notice._id}`);
      }
    } catch (notifErr) {
      console.error('[NOTICE_RESPONSE] Notification error (non-fatal):', notifErr.message);
    }

    return res.status(200).json({
      success: true,
      message: 'Response submitted successfully',
      response: {
        responseType: newResponse.responseType,
        value: newResponse.value,
        respondedAt: newResponse.respondedAt,
      },
    });
  } catch (err) {
    console.error('Failed to respond to notice:', err);
    return res.status(500).json({ error: 'Failed to respond to notice' });
  }
});

// =============================================
// PROFILE ROUTES
// =============================================

// GET /client/profile - Get own profile
router.get('/profile', async (req, res) => {
  try {
    const clientId = req.user.id;

    const user = await User.findById(clientId).select('-passwordHash').exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Get wallet balance
    const wallet = await Wallet.findOne({ clientId }).exec();
    
    // Get task counts
    const activeTasks = await Task.countDocuments({ clientId, status: { $in: ['ACTIVE', 'IN_PROGRESS'] }, isListedInPlans: { $ne: true } }).exec();
    const completedTasks = await Task.countDocuments({ clientId, status: 'COMPLETED', isListedInPlans: { $ne: true } }).exec();
    const pendingTasks = await Task.countDocuments({ clientId, status: 'PENDING_APPROVAL', isListedInPlans: { $ne: true } }).exec();

    // Get purchased plans count (tasks that came from plans)
    const purchasedPlans = await Task.countDocuments({ clientId, planId: { $ne: null }, isListedInPlans: { $ne: true } }).exec();

    // Get response count
    const responses = await Notice.aggregate([
      { $unwind: '$responses' },
      { $match: { 'responses.clientId': user._id } },
      { $count: 'total' }
    ]);
    const responseCount = responses[0]?.total || 0;

    return res.status(200).json({
      profile: {
        id: user._id.toString(),
        identifier: user.identifier,
        role: user.role,
        status: user.status,
        name: user.profile?.name || '',
        phone: user.profile?.phone || '',
        photoUrl: user.profile?.photoUrl || null,
        company: user.profile?.company || '',
        timezone: user.profile?.timezone || 'UTC',
        language: user.profile?.language || 'en',
        preferences: user.preferences || {},
        createdAt: user.createdAt,
        lastLoginAt: user.lastLoginAt,
        // Phase 4A+ - Default content folder
        defaultContentFolder: user.defaultContentFolder || '',
        // Phase 4B+ - Default upload folder
        defaultUploadFolder: user.defaultUploadFolder || '',
      },
      billing: {
        name: user.billing?.name || '',
        email: user.billing?.email || user.identifier || '',
        phone: user.billing?.phone || user.profile?.phone || '',
        address: user.billing?.address || '',
        city: user.billing?.city || '',
        state: user.billing?.state || '',
        pincode: user.billing?.pincode || '',
        country: user.billing?.country || 'India',
        gstNumber: user.billing?.gstNumber || '',
        companyName: user.billing?.companyName || user.profile?.company || '',
      },
      stats: {
        walletBalance: (wallet?.walletCredits || 0) + (wallet?.subscriptionCredits || 0),
        activeTasks,
        completedTasks,
        pendingTasks,
        purchasedPlans,
        responseCount,
      },
    });
  } catch (err) {
    console.error('Failed to get profile:', err);
    return res.status(500).json({ error: 'Failed to get profile' });
  }
});

// PATCH /client/profile - Update own profile
router.patch('/profile', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { name, phone, photoUrl, company, timezone, language, preferences, billing, defaultContentFolder } = req.body || {};

    const user = await User.findById(clientId).exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Update profile fields
    if (name !== undefined) user.profile.name = name.trim();
    if (phone !== undefined) user.profile.phone = phone.trim();
    if (photoUrl !== undefined) user.profile.photoUrl = photoUrl || null;
    if (company !== undefined) user.profile.company = company.trim();
    if (timezone !== undefined) user.profile.timezone = timezone;
    if (language !== undefined) user.profile.language = language;

    // Update default content folder (Phase 4A+)
    if (defaultContentFolder !== undefined) {
      user.defaultContentFolder = defaultContentFolder.trim();
    }

    // Update preferences
    if (preferences) {
      if (preferences.emailNotifications !== undefined) user.preferences.emailNotifications = preferences.emailNotifications;
      if (preferences.inAppNotifications !== undefined) user.preferences.inAppNotifications = preferences.inAppNotifications;
      if (preferences.marketingEmails !== undefined) user.preferences.marketingEmails = preferences.marketingEmails;
      // Deduction mode control
      if (preferences.defaultDeductionMode !== undefined) {
        const validModes = ['AUTO', 'SUBSCRIPTION_ONLY', 'WALLET_ONLY'];
        if (validModes.includes(preferences.defaultDeductionMode)) {
          user.preferences.defaultDeductionMode = preferences.defaultDeductionMode;
        }
      }
    }

    // Update billing details
    if (billing) {
      if (!user.billing) user.billing = {};
      if (billing.name !== undefined) user.billing.name = billing.name.trim();
      if (billing.email !== undefined) user.billing.email = billing.email.trim();
      if (billing.phone !== undefined) user.billing.phone = billing.phone.trim();
      if (billing.address !== undefined) user.billing.address = billing.address.trim();
      if (billing.city !== undefined) user.billing.city = billing.city.trim();
      if (billing.state !== undefined) user.billing.state = billing.state.trim();
      if (billing.pincode !== undefined) user.billing.pincode = billing.pincode.trim();
      if (billing.country !== undefined) user.billing.country = billing.country.trim();
      if (billing.gstNumber !== undefined) user.billing.gstNumber = billing.gstNumber.trim();
      if (billing.companyName !== undefined) user.billing.companyName = billing.companyName.trim();
    }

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
        company: user.profile?.company || '',
        timezone: user.profile?.timezone || 'UTC',
        language: user.profile?.language || 'en',
        preferences: user.preferences || {},
        defaultContentFolder: user.defaultContentFolder || '',
      },
      billing: {
        name: user.billing?.name || '',
        email: user.billing?.email || '',
        phone: user.billing?.phone || '',
        address: user.billing?.address || '',
        city: user.billing?.city || '',
        state: user.billing?.state || '',
        pincode: user.billing?.pincode || '',
        country: user.billing?.country || 'India',
        gstNumber: user.billing?.gstNumber || '',
        companyName: user.billing?.companyName || '',
      },
    });
  } catch (err) {
    console.error('Failed to update profile:', err);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
});

// POST /client/profile/change-password - Change password
router.post('/profile/change-password', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { currentPassword, newPassword } = req.body || {};

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    if (newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters' });
    }

    const user = await User.findById(clientId).exec();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Verify current password
    const isValid = await verifyPassword(currentPassword, user.passwordHash);
    if (!isValid) {
      // 403, not 401: a 401 makes the client axios interceptor treat the token as
      // expired, clear the session and bounce the user to /login. The token here is
      // perfectly valid — the re-authentication password was simply wrong.
      return res.status(403).json({
        error: 'Current password is incorrect',
        code: 'CURRENT_PASSWORD_INCORRECT',
      });
    }

    // Hash and save new password
    user.passwordHash = await hashPassword(newPassword);
    user.lastActivityAt = new Date();
    await user.save();

    return res.status(200).json({
      success: true,
      message: 'Password changed successfully',
    });
  } catch (err) {
    console.error('Failed to change password:', err);
    return res.status(500).json({ error: 'Failed to change password' });
  }
});

// GET /client/profile/activity - Get own activity
router.get('/profile/activity', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { page = 1, limit = 20 } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    // Get recent tasks
    const tasks = await Task.find({ clientId, isListedInPlans: { $ne: true } })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit))
      .exec();

    // Get wallet transactions
    const wallet = await Wallet.findOne({ clientId }).exec();
    const transactions = wallet ? await WalletTransaction.find({ walletId: wallet._id })
      .sort({ createdAt: -1 })
      .limit(10)
      .exec() : [];

    // Get responses to notices
    const responses = await Notice.aggregate([
      { $unwind: '$responses' },
      { $match: { 'responses.clientId': new require('mongoose').Types.ObjectId(clientId) } },
      { $sort: { 'responses.respondedAt': -1 } },
      { $limit: 10 },
      { $project: { title: 1, type: 1, 'responses': 1 } }
    ]);

    return res.status(200).json({
      tasks: tasks.map(t => ({
        id: t._id.toString(),
        title: t.title,
        status: t.status,
        progress: t.progress,
        createdAt: t.createdAt,
      })),
      transactions: transactions.map(t => ({
        id: t._id.toString(),
        type: t.type,
        amount: t.amount,
        description: t.description,
        createdAt: t.createdAt,
      })),
      responses: responses.map(r => ({
        noticeTitle: r.title,
        noticeType: r.type,
        responseType: r.responses.responseType,
        value: r.responses.value,
        respondedAt: r.responses.respondedAt,
      })),
    });
  } catch (err) {
    console.error('Failed to get activity:', err);
    return res.status(500).json({ error: 'Failed to get activity' });
  }
});

// ===============================
// SUPPORT TICKETS
// ===============================
const Ticket = require('../models/Ticket');

// Create new ticket
router.post('/tickets', async (req, res) => {
  // Ticket subjects/messages are personal content: never log request bodies.
  try {
    const clientId = req.user.id;

    // Extract and type-check values
    let { subject, category, priority, message, relatedTaskId } = req.body;
    
    // Ensure subject and message are strings
    if (typeof subject !== 'string') {
      console.error('[TICKET] ❌ TYPE ERROR: subject is not a string, got:', typeof subject);
      return res.status(400).json({ error: 'Subject must be a string' });
    }
    if (typeof message !== 'string') {
      console.error('[TICKET] ❌ TYPE ERROR: message is not a string, got:', typeof message);
      return res.status(400).json({ error: 'Message must be a string' });
    }

    // Validation
    subject = subject.trim();
    message = message.trim();
    
    if (!subject || !message) {
      return res.status(400).json({ error: 'Subject and message are required' });
    }

    // Create ticket
    const ticket = await Ticket.create({
      clientId,
      subject: subject,
      category: category || 'GENERAL',
      priority: priority || 'NORMAL',
      relatedTaskId: relatedTaskId || null,
      messages: [{
        senderId: clientId,
        senderRole: 'CLIENT',
        message: message,
      }],
    });
    
    // --- Notification Hook (HIGH PRIORITY FIX) ---
    // Notify admin(s) of new ticket
    try {
      const admins = await User.find({ role: 'ADMIN', status: 'ACTIVE' }).select('_id').exec();
      
      for (const admin of admins) {
        await createNotification({
          recipientId: admin._id,
          type: 'TICKET_CREATED',
          title: 'New Support Ticket',
          message: `New ticket #${ticket.ticketNumber}: ${subject.trim().substring(0, 50)}${subject.length > 50 ? '...' : ''}`,
          relatedEntity: {
            entityType: 'TICKET',
            entityId: ticket._id,
          },
        });
      }
    } catch (notifErr) {
      console.error('[TICKET] ⚠️ Notification failed (non-blocking):', notifErr.message);
    }
    // ------------------------------------

    return res.status(201).json({
      success: true,
      ticket: {
        id: ticket._id.toString(),
        ticketNumber: ticket.ticketNumber,
        subject: ticket.subject,
        category: ticket.category,
        priority: ticket.priority,
        status: ticket.status,
        createdAt: ticket.createdAt,
      },
    });
  } catch (err) {
    console.error('[TICKET] ❌ CREATE TICKET FAILED!');
    console.error('[TICKET]   - Error name:', err.name);
    console.error('[TICKET]   - Error message:', err.message);
    console.error('[TICKET]   - Error code:', err.code);
    
    // Check for specific MongoDB errors
    if (err.name === 'ValidationError') {
      console.error('[TICKET]   - Mongoose validation error');
      const validationErrors = Object.keys(err.errors).map(key => `${key}: ${err.errors[key].message}`);
      console.error('[TICKET]   - Fields:', validationErrors.join(', '));
      return res.status(400).json({ error: 'Validation failed', details: validationErrors });
    }
    
    if (err.code === 11000) {
      console.error('[TICKET]   - Duplicate key error (ticketNumber collision)');
      return res.status(500).json({ error: 'Ticket number collision, please try again' });
    }
    
    console.error('[TICKET]   - Stack:', err.stack);
    console.log('[TICKET] ========== CREATE TICKET END (500) ==========');
    return res.status(500).json({ error: 'Failed to create ticket', details: err.message });
  }
});

// Get all tickets for client
router.get('/tickets', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { status } = req.query;

    const filter = { clientId };
    if (status) filter.status = status;
    // Plan Support conversations are surfaced through the Plan Chat UI
    // (/client/plan-inquiries/:planId), not the generic support-ticket list.
    filter.category = { $ne: 'PLAN_INQUIRY' };

    const tickets = await Ticket.find(filter)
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
    const clientId = req.user.id;
    const { ticketId } = req.params;

    const ticket = await Ticket.findOne({ _id: ticketId, clientId })
      .populate('relatedTaskId', 'title')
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
        relatedTask: ticket.relatedTaskId ? {
          id: ticket.relatedTaskId._id.toString(),
          title: ticket.relatedTaskId.title,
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

// Add reply to ticket
router.post('/tickets/:ticketId/reply', async (req, res) => {
  try {
    const clientId = req.user.id;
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

    const ticket = await Ticket.findOne({ _id: ticketId, clientId });

    if (!ticket) {
      return res.status(404).json({ error: 'Ticket not found' });
    }

    if (ticket.status === 'CLOSED') {
      return res.status(400).json({ error: 'Cannot reply to closed ticket' });
    }

    ticket.messages.push({
      senderId: clientId,
      senderRole: 'CLIENT',
      message: (message || '').trim() || (attachments?.length ? '[Image]' : ''),
      attachments: attachments || [],
    });
    ticket.lastReplyAt = new Date();
    ticket.lastReplyBy = 'CLIENT';
    if (ticket.status === 'AWAITING_CLIENT') {
      ticket.status = 'IN_PROGRESS';
    }

    await ticket.save();

    // Create in-app notification for all admins + send push
    try {
      const admins = await User.find({ role: 'ADMIN', isDeleted: { $ne: true } }).select('_id').exec();
      const clientUser = await User.findById(clientId).select('name email').exec();
      const senderName = clientUser?.name || clientUser?.email || 'Client';
      const messagePreview = (message || '').trim() || (attachments?.length ? '[Image attachment]' : 'New reply');

      for (const admin of admins) {
        await createNotification({
          recipientId: admin._id,
          type: NOTIFICATION_TYPES.TICKET_REPLIED,
          title: `Ticket Reply: ${ticket.subject}`,
          message: messagePreview.substring(0, 200) + (messagePreview.length > 200 ? '...' : ''),
          relatedEntity: { entityType: 'TICKET', entityId: ticket._id },
        });
      }
      console.log(`[TICKET] Notified ${admins.length} admin(s) of client reply on ticket ${ticket._id}`);

      // Send push notification to all admins
      pushNotificationService.sendToRole('admin',
        { title: `Ticket Reply from ${senderName}`, body: messagePreview.substring(0, 100) },
        { type: 'TICKET_REPLIED', ticketId: ticket._id.toString(), url: '/tickets' }
      ).then(result => {
        console.log('[PUSH] Ticket reply → Admins:', result?.successCount || 0, 'sent');
      }).catch(err => console.error('[PUSH] Ticket reply admin push failed:', err.message));
    } catch (notifErr) {
      console.error('[TICKET] Notification error:', notifErr.message);
    }

    // Notify admin via email (existing behavior preserved)
    try {
      const reminderScheduler = require('../services/reminderScheduler');
      await reminderScheduler.sendTicketReplyEmail(ticket, message.trim(), 'ADMIN');
    } catch (emailErr) {
      // Silent fail - email is optional
    }

    return res.status(200).json({
      success: true,
      message: 'Reply added successfully',
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to add reply' });
  }
});

// =============================================
// PLAN SUPPORT CHAT (authenticated pre-purchase inquiries)
// =============================================
// Backed by the dedicated PlanInquiry collection (NOT the Ticket model). A Plan is a
// shared, ownerless Task document (isListedInPlans=true, clientId=null), so a private
// conversation can never live on the Plan itself. Each client gets exactly ONE thread
// per Plan, identified by the compound key {clientId, planId} and enforced by a unique
// index. clientId always comes from the authenticated JWT context (authenticateJWT +
// requireClient) and every query is scoped to it, so a client can never read or write
// another client's conversation. The message shape mirrors Task Chat (sender/text).
const { PlanInquiry } = require('../models/PlanInquiry');

// Resolve planId to a real, publicly-listed Plan this client may view, reusing the
// exact rules from GET /client/plans/:planId. Returns the plan doc or null.
async function resolveVisiblePlan(planId, clientId) {
  const plan = await Task.findOne({ _id: planId, isListedInPlans: true, clientId: null })
    .select('_id title isActivePlan visibility allowedClients targetClients')
    .exec();
  if (!plan || !plan.isActivePlan) return null;
  const visibility = plan.visibility || 'PUBLIC';
  if (visibility === 'HIDDEN') return null;
  if (visibility === 'SELECTED') {
    const allowed = (plan.allowedClients || []).some(id => id.toString() === clientId);
    if (!allowed) return null;
  }
  if (plan.targetClients && plan.targetClients.length > 0) {
    const targeted = plan.targetClients.some(id => id.toString() === clientId);
    if (!targeted) return null;
  }
  return plan;
}

// List the client's OWN plan-inquiry conversations (newest activity first).
// Scoped to the authenticated clientId, so it can never return another client's
// conversations. Uses the same light aggregation shape as the admin list (latest
// message + count instead of the full threads) and the client reuses the existing
// per-plan GET/POST endpoints when a conversation is opened.
router.get('/plan-inquiries', async (req, res) => {
  try {
    const clientId = new mongoose.Types.ObjectId(req.user.id);

    const rows = await PlanInquiry.aggregate([
      { $match: { clientId } },
      { $sort: { lastMessageAt: -1, updatedAt: -1 } },
      { $lookup: { from: 'tasks', localField: 'planId', foreignField: '_id', as: 'planArr' } },
      { $unwind: { path: '$planArr', preserveNullAndEmptyArrays: true } },
      { $project: {
          planId: 1,
          status: 1,
          lastMessageAt: 1,
          createdAt: 1,
          updatedAt: 1,
          messageCount: { $size: { $ifNull: ['$messages', []] } },
          latestMessage: { $arrayElemAt: ['$messages', -1] },
          planRef: '$planArr._id',
          planTitle: '$planArr.title',
      } },
    ]);

    return res.status(200).json({
      inquiries: rows.map(r => ({
        id: r._id.toString(),
        planId: r.planId ? r.planId.toString() : null,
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
        lastMessageAt: r.lastMessageAt,
        status: r.status || 'OPEN',
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    });
  } catch (err) {
    console.error('[PLAN_INQUIRY] client list failed:', err.message);
    return res.status(500).json({ error: 'Failed to load plan inquiries' });
  }
});

// GET the client's plan-inquiry conversation for a specific plan (or null).
router.get('/plan-inquiries/:planId', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { planId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(planId)) {
      return res.status(400).json({ error: 'Invalid plan id' });
    }

    // Ownership is enforced by scoping the query to the authenticated clientId.
    const inquiry = await PlanInquiry.findOne({ clientId, planId })
      .populate('planId', 'title')
      .exec();

    if (!inquiry) {
      return res.status(200).json({ inquiry: null });
    }

    return res.status(200).json({ inquiry: formatPlanInquiry(inquiry) });
  } catch (err) {
    console.error('[PLAN_INQUIRY] get failed:', err.message);
    return res.status(500).json({ error: 'Failed to load plan conversation' });
  }
});

// Find-or-create the plan-inquiry conversation and append the client's message.
router.post('/plan-inquiries', async (req, res) => {
  try {
    const clientId = req.user.id;
    let { planId, message, attachments } = req.body || {};

    if (!planId || !mongoose.Types.ObjectId.isValid(planId)) {
      return res.status(400).json({ error: 'A valid plan id is required' });
    }
    if (typeof message !== 'string') message = '';
    message = message.trim();
    if (!message && (!attachments || attachments.length === 0)) {
      return res.status(400).json({ error: 'Message is required' });
    }
    if (message.length > 2000) {
      return res.status(400).json({ error: 'Message too long (max 2000 characters)' });
    }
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

    // The plan must be a live, publicly-listed Plan this client may view.
    const plan = await resolveVisiblePlan(planId, clientId);
    if (!plan) {
      return res.status(404).json({ error: 'Plan not found' });
    }

    const text = message || (attachments?.length ? '[Image]' : '');
    const clientMessage = () => ({
      sender: 'CLIENT',
      senderId: clientId,
      text,
      attachments: attachments || [],
      createdAt: new Date(),
    });

    // Find-or-create on the compound identity {clientId, planId}.
    let inquiry = await PlanInquiry.findOne({ clientId, planId: plan._id }).exec();
    let isNew = false;

    if (!inquiry) {
      try {
        inquiry = await PlanInquiry.create({
          clientId,
          planId: plan._id,
          messages: [clientMessage()],
          lastMessageAt: new Date(),
        });
        isNew = true;
      } catch (createErr) {
        // Concurrent sends can race past the findOne; the unique index then rejects
        // the second insert with E11000. Recover by loading the winning document and
        // appending to it, so no duplicate thread and no user-facing failure result.
        if (createErr && createErr.code === 11000) {
          inquiry = await PlanInquiry.findOne({ clientId, planId: plan._id }).exec();
          if (!inquiry) throw createErr;
        } else {
          throw createErr;
        }
      }
    }

    if (!isNew) {
      // Atomic append (NOT push + save). Two concurrent sends from the same
      // client (double-tap, retry, or two devices/tabs) each load the document;
      // with push+save the second write would overwrite the first and lose a
      // message. $push is applied server-side so no message can be lost, and it
      // matches the atomic pattern already used by the admin reply endpoint.
      await PlanInquiry.updateOne(
        { _id: inquiry._id },
        { $push: { messages: clientMessage() }, $set: { lastMessageAt: new Date() } }
      );
    }

    const populated = await PlanInquiry.findById(inquiry._id).populate('planId', 'title').exec();

    // AI Assistant foundation: non-blocking enqueue after the existing save.
    // Feature-flagged in the service; errors can never affect manual chat.
    try {
      const savedMessage = populated?.messages?.[populated.messages.length - 1];
      if (savedMessage?.sender === 'CLIENT') {
        const { notifyClientMessage } = require('../services/ai/aiDraftService');
        notifyClientMessage({
          channel: 'PLAN_CHAT',
          clientId,
          inquiryId: populated._id || inquiry._id,
          planId: plan._id,
          sourceMessageId: savedMessage._id,
          sender: 'CLIENT',
          text: savedMessage.text,
        });
      }
    } catch (aiErr) {
      console.error('[AI ASSISTANT] plan chat enqueue hook error (non-blocking):', aiErr?.message || aiErr);
    }

    // Notify admin(s) about the NEW client message, mirroring the working Task
    // Chat client→admin flow: one in-app notification per admin (bell + push).
    // This block runs ONLY here on message creation (POST) — the GET read/poll
    // endpoints never reach it, so fetching or polling never notifies. Every
    // recipient is an ADMIN; the inquiry id is the deep-link target. Fully
    // non-blocking: a notification failure must never fail the send.
    try {
      const planTitle = populated?.planId?.title || 'a plan';
      const sender = await User.findById(clientId)
        .select('name email identifier profile.name')
        .exec();
      const senderName = sender?.profile?.name || sender?.name || sender?.identifier || sender?.email || 'A client';
      const preview = text || '[Image attachment]';
      const admins = await User.find({ role: 'ADMIN', isDeleted: { $ne: true } }).select('_id').exec();
      for (const admin of admins) {
        await createNotification({
          recipientId: admin._id,
          type: NOTIFICATION_TYPES.PLAN_MESSAGE,
          title: `New Plan inquiry: ${senderName}`,
          message: `${planTitle} — ${preview.substring(0, 200)}${preview.length > 200 ? '...' : ''}`,
          relatedEntity: { entityType: ENTITY_TYPES.PLAN_INQUIRY, entityId: inquiry._id },
          notifyByEmail: false,
        });
      }
      pushNotificationService.sendPlanMessageToAllAdmins(
        senderName,
        planTitle,
        inquiry._id.toString(),
        preview
      ).catch(err => console.error('[PLAN_INQUIRY] admin push failed (non-fatal):', err.message));
    } catch (notifErr) {
      console.error('[PLAN_INQUIRY] admin notification error (non-blocking):', notifErr.message);
    }

    return res.status(isNew ? 201 : 200).json({ inquiry: formatPlanInquiry(populated) });
  } catch (err) {
    // Server-side log only; the client receives a generic message (no internals leak).
    console.error('[PLAN_INQUIRY] post failed:', {
      name: err?.name,
      message: err?.message,
      code: err?.code,
      keyValue: err?.keyValue,
      planId: req.body?.planId,
      hasClientId: Boolean(req.user?.id),
    });
    if (err.name === 'ValidationError') {
      return res.status(400).json({ error: 'Validation failed' });
    }
    // A unique-index race that could not be resolved inline is safely retryable.
    if (err.code === 11000) {
      return res.status(409).json({ error: 'Conversation is being created, please try again' });
    }
    return res.status(500).json({ error: 'Failed to send plan inquiry' });
  }
});

// Shared serializer for plan-inquiry conversations sent to the client.
// Storage uses the Task-Chat message shape (sender/text); the response keeps the
// field names the existing PlanChatModal already consumes (senderRole/message) so no
// frontend change is required.
function formatPlanInquiry(inquiry) {
  const planRef = inquiry.planId;
  return {
    id: inquiry._id.toString(),
    plan: planRef ? {
      id: (planRef._id || planRef).toString(),
      title: planRef.title || null,
    } : null,
    messages: (inquiry.messages || []).map(m => ({
      id: m._id.toString(),
      senderRole: m.sender,
      message: m.text,
      attachments: m.attachments || [],
      createdAt: m.createdAt,
    })),
    lastMessageAt: inquiry.lastMessageAt,
    createdAt: inquiry.createdAt,
    updatedAt: inquiry.updatedAt,
  };
}

// =============================================
// OFFICE CONFIG ENDPOINT (CLIENT VIEW)
// =============================================

// GET Office Config for Client (view-only)
router.get('/office-config', async (req, res) => {
  try {
    const config = await OfficeConfig.getConfig();
    const clientObjectId = new mongoose.Types.ObjectId(req.user.id);
    
    const visibilityFilter = {
      $or: [
        { visibility: 'PUBLIC' },
        { visibility: 'SELECTED', allowedClients: { $in: [clientObjectId] } }
      ]
    };
    
    // Filter active banners and sort by order
    const activeBanners = config.banners
      .filter(b => b.isActive)
      .sort((a, b) => a.order - b.order);
    
    // Filter enabled sections and sort by order
    const enabledSections = config.sections
      .filter(s => s.isEnabled)
      .sort((a, b) => a.order - b.order);
    
    // Get featured plans based on config
    let featuredPlans = [];
    if (config.featuredPlansConfig.selectionMode === 'manual') {
      // Manual mode: only show admin-selected plans (empty = no featured plans, no auto fallback)
      if (config.featuredPlansConfig.manualPlanIds.length > 0) {
        featuredPlans = await Task.find({
          _id: { $in: config.featuredPlansConfig.manualPlanIds },
          isListedInPlans: true,
          isActivePlan: true,
          clientId: null,
          ...visibilityFilter
        }).select('_id title description offerPrice originalPrice creditCost planMedia featureImage isFeatured').limit(config.featuredPlansConfig.displayCount);
      }
    } else {
      // Auto mode: fetch featured plans or most recent plans
      featuredPlans = await Task.find({
        isListedInPlans: true,
        isActivePlan: true,
        clientId: null,
        isFeatured: true,
        ...visibilityFilter
      }).select('_id title description offerPrice originalPrice creditCost planMedia featureImage isFeatured').sort({ createdAt: -1 }).limit(config.featuredPlansConfig.displayCount);
      
      // If not enough featured, fill with recent plans
      if (featuredPlans.length < config.featuredPlansConfig.displayCount) {
        const remaining = config.featuredPlansConfig.displayCount - featuredPlans.length;
        const existingIds = featuredPlans.map(p => p._id);
        const morePlans = await Task.find({
          _id: { $nin: existingIds },
          isListedInPlans: true,
          isActivePlan: true,
          clientId: null,
          ...visibilityFilter
        }).select('_id title description offerPrice originalPrice creditCost planMedia featureImage isFeatured').sort({ createdAt: -1 }).limit(remaining);
        featuredPlans = [...featuredPlans, ...morePlans];
      }
    }
    
    return res.status(200).json({
      config: {
        pageTitle: config.pageTitle,
        banners: activeBanners,
        bannerAutoRotate: config.bannerAutoRotate,
        bannerRotateInterval: config.bannerRotateInterval,
        sections: enabledSections,
        featuredPlansConfig: {
          displayCount: config.featuredPlansConfig.displayCount,
          showSeeAllButton: config.featuredPlansConfig.showSeeAllButton,
          seeAllButtonText: config.featuredPlansConfig.seeAllButtonText
        },
        seeMoreButtonConfig: config.seeMoreButtonConfig,
        updatesSectionConfig: config.updatesSectionConfig,
        requirementsSectionConfig: config.requirementsSectionConfig
      },
      featuredPlans: featuredPlans.map(p => ({
        id: p._id.toString(),
        title: p.title,
        description: p.description,
        offerPrice: p.offerPrice,
        originalPrice: p.originalPrice,
        creditCost: p.creditCost,
        ...publicCommerce(p),
        planMedia: p.planMedia,
        featureImage: p.featureImage,
        isFeatured: p.isFeatured
      }))
    });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to fetch office config' });
  }
});

// --- Client Order Routes ---

router.post('/order-content/upload-url', async (req, res) => {
  try {
    const { filename, size, mime } = req.body || {};
    const result = await mediaStorage.issueOrderUpload({ clientId: req.user.id, filename, size, mime });
    return res.set('Cache-Control', 'no-store').json(result);
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Unable to start upload' });
  }
});

router.post('/order-content/validate', async (req, res) => {
  try {
    const attachment = await mediaStorage.validateOrderAttachment(req.user.id, req.body?.attachment);
    return res.set('Cache-Control', 'no-store').json({ attachment });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Unable to verify upload' });
  }
});

router.get('/orders/:orderId/content', async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(400).json({ error: 'Invalid order id' });
    const order = await Order.findOne({ _id: req.params.orderId, clientId: req.user.id })
      .select('clientId items.planTitle items.inputs.attachment').lean();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    const files = orderContentFiles(order);
    res.set('Cache-Control', 'no-store');
    if (req.query.key !== undefined) {
      const attachment = files.find(file => file.key === req.query.key);
      if (!attachment) return res.status(404).json({ error: 'File not found in this order' });
      return res.json(await mediaStorage.issueOrderViewUrl(req.user.id, attachment, req.query.download === '1'));
    }
    return res.json({ files });
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.status ? err.message : 'Unable to load order content' });
  }
});

// Import only the old, locally acknowledged UPI outcomes owned by this client.
// A bounded batch avoids one request per card. Foreign/unknown IDs are ignored.
router.post('/orders/notification-dismissals/import', async (req, res) => {
  try {
    const ids = req.body?.orderIds;
    if (!Array.isArray(ids) || ids.length > 50 || ids.some(id => typeof id !== 'string' || !mongoose.Types.ObjectId.isValid(id))) {
      return res.status(400).json({ error: 'Provide at most 50 valid order IDs' });
    }
    const query = {
      _id: { $in: [...new Set(ids)] }, clientId: req.user.id,
      paymentMethod: 'UPI', orderStatus: { $in: [ORDER_STATUS.APPROVED, ORDER_STATUS.REJECTED] },
    };
    await Order.updateMany(
      { ...query, clientOrderAlertDismissedAt: null },
      { $set: { clientOrderAlertDismissedAt: new Date() } }
    ).exec();
    const orders = await Order.find(query).select('_id clientOrderAlertDismissedAt').lean().exec();
    return res.status(200).json({ dismissals: orders.map(order => ({
      id: order._id.toString(), dismissedAt: order.clientOrderAlertDismissedAt,
    })) });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to import order dismissals' });
  }
});

// Idempotent, owner-scoped alert suppression. Financial fields are never accepted.
router.patch('/orders/:orderId/notification-dismissal', async (req, res) => {
  try {
    const { orderId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).json({ error: 'Order not found' });
    }
    const query = { _id: orderId, clientId: req.user.id };
    const updated = await Order.findOneAndUpdate(
      { ...query, clientOrderAlertDismissedAt: null },
      { $set: { clientOrderAlertDismissedAt: new Date() } },
      { new: true, projection: '_id clientOrderAlertDismissedAt' }
    ).lean().exec();
    const order = updated || await Order.findOne(query).select('_id clientOrderAlertDismissedAt').lean().exec();
    if (!order) return res.status(404).json({ error: 'Order not found' });
    return res.status(200).json({ id: order._id.toString(), dismissedAt: order.clientOrderAlertDismissedAt });
  } catch (err) {
    return res.status(500).json({ error: 'Failed to dismiss order notification' });
  }
});

// GET /client/orders - Fetch client's own orders
router.get('/orders', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { status } = req.query;
    
    const query = { clientId };
    if (status && ORDER_STATUS[status]) {
      query.orderStatus = status;
    }
    
    const orders = await Order.find(query)
      .select('-items.inputs.attachment')
      .sort({ createdAt: -1 })
      .lean();

    // One batch lookup, never a query per order. History is NOT filtered by dismissal.
    const intentIds = orders.filter(order => order.paymentMethod === 'UPI'
      && order.paymentStatus === PAYMENT_STATUS.PENDING
      && order.orderStatus === ORDER_STATUS.PENDING_APPROVAL && order.intentId)
      .map(order => order.intentId);
    const intents = intentIds.length ? await RechargeIntent.find({
      _id: { $in: intentIds }, clientId, purpose: PAYMENT_INTENT_PURPOSE.PLAN_PURCHASE,
    }).select('_id clientId purpose status amount reference upiUri upiIdSnapshot expiresAt').lean().exec() : [];
    const intentMap = new Map(intents.map(intent => [String(intent._id), intent]));

    return res.status(200).json({
      orders: orders.map(order => ({
        clientOrderAlertDismissedAt: order.clientOrderAlertDismissedAt || null,
        paymentEligibility: getOrderPaymentEligibility(order, intentMap.get(String(order.intentId))),
        id: order._id.toString(),
        orderId: order.orderId,
        items: clientOrderItems(order.items),
        subtotal: order.subtotal,
        discount: order.discount,
        totalAmount: order.totalAmount,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        paymentClaimed: Boolean(order.clientPaymentClaimedAt),
        paymentReference: order.paymentReference || null,
        orderStatus: order.orderStatus,
        rejectionReason: order.rejectionReason,
        // Manual-adjustment tracking for a rejected order that was not refunded
        // automatically. Stored source values are exposed without recalculation.
        manualAdjustmentPending: Boolean(order.manualAdjustmentRequiredAt) && !order.manualAdjustmentResolvedAt,
        manualAdjustmentResolved: Boolean(order.manualAdjustmentRequiredAt) && Boolean(order.manualAdjustmentResolvedAt),
        manualAdjustmentReason: order.manualAdjustmentReason || null,
        subscriptionCreditsUsed: order.subscriptionCreditsUsed ?? null,
        walletCreditsUsed: order.walletCreditsUsed ?? null,
        splitRecorded: order.subscriptionCreditsUsed !== undefined && order.subscriptionCreditsUsed !== null
          && order.walletCreditsUsed !== undefined && order.walletCreditsUsed !== null,
        taskIds: order.taskIds,
        createdAt: order.createdAt,
        approvedAt: order.approvedAt,
        rejectedAt: order.rejectedAt,
        completedAt: order.completedAt,
      })),
    });
  } catch (err) {
    console.error('[CLIENT/ORDERS] Fetch error:', err);
    return res.status(500).json({ error: 'Failed to fetch orders' });
  }
});

// GET /client/orders/:orderId - Fetch single order with linked tasks
router.get('/orders/:orderId', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { orderId } = req.params;
    
    const order = await Order.findOne({ _id: orderId, clientId })
      .populate('taskIds')
      .lean();
    
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }
    
    return res.status(200).json({
      order: {
        clientOrderAlertDismissedAt: order.clientOrderAlertDismissedAt || null,
        id: order._id.toString(),
        orderId: order.orderId,
        items: clientOrderItems(order.items),
        subtotal: order.subtotal,
        discount: order.discount,
        totalAmount: order.totalAmount,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        paymentClaimed: Boolean(order.clientPaymentClaimedAt),
        paymentReference: order.paymentReference || null,
        orderStatus: order.orderStatus,
        rejectionReason: order.rejectionReason,
        manualAdjustmentPending: Boolean(order.manualAdjustmentRequiredAt) && !order.manualAdjustmentResolvedAt,
        manualAdjustmentResolved: Boolean(order.manualAdjustmentRequiredAt) && Boolean(order.manualAdjustmentResolvedAt),
        manualAdjustmentReason: order.manualAdjustmentReason || null,
        subscriptionCreditsUsed: order.subscriptionCreditsUsed ?? null,
        walletCreditsUsed: order.walletCreditsUsed ?? null,
        splitRecorded: order.subscriptionCreditsUsed !== undefined && order.subscriptionCreditsUsed !== null
          && order.walletCreditsUsed !== undefined && order.walletCreditsUsed !== null,
        tasks: (order.taskIds || []).map(t => ({
          id: t._id?.toString(),
          title: t.title,
          status: t.status,
          progress: t.progress,
        })),
        createdAt: order.createdAt,
        approvedAt: order.approvedAt,
        rejectedAt: order.rejectedAt,
        completedAt: order.completedAt,
      },
    });
  } catch (err) {
    console.error('[CLIENT/ORDERS] Fetch single error:', err);
    return res.status(500).json({ error: 'Failed to fetch order' });
  }
});

// GET /client/orders/:orderId/payment-window
// Read-only resume support for the Pending Payment reminder. It returns the
// stored UPI window that produced this exact order so the client reopens the
// same payment (same reference, same UPI URI). It NEVER creates an order, a
// request, an intent or a reference, and it never treats the window as paid.
router.get('/orders/:orderId/payment-window', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { orderId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const order = await Order.findOne({ _id: orderId, clientId }).lean().exec();
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.paymentMethod !== 'UPI') {
      return res.status(409).json({ error: 'This order is not an online payment.' });
    }

    if (order.orderStatus === ORDER_STATUS.REJECTED) {
      return res.status(409).json({ error: 'This order was not approved. Open the order to see the reason.' });
    }

    if (order.paymentStatus !== PAYMENT_STATUS.PENDING || order.orderStatus !== ORDER_STATUS.PENDING_APPROVAL) {
      return res.status(409).json({ error: 'This order is no longer awaiting payment.' });
    }

    if (!order.intentId) {
      return res.status(409).json({ error: 'The payment window for this order is no longer available.' });
    }

    const intent = await RechargeIntent.findOne({
      _id: order.intentId,
      clientId,
      purpose: PAYMENT_INTENT_PURPOSE.PLAN_PURCHASE,
    }).lean().exec();

    if (!intent) {
      return res.status(409).json({ error: 'The payment window for this order is no longer available.' });
    }

    // The stored window must describe exactly this order, otherwise the client
    // would be shown an amount or reference that does not belong to it.
    if (
      Number(intent.amount) !== Number(order.totalAmount)
      || intent.reference !== order.paymentReference
    ) {
      console.error('[CLIENT/ORDER PAYMENT WINDOW] Mismatch for order', order._id.toString());
      return res.status(409).json({ error: 'The payment window for this order is no longer available.' });
    }

    const paymentEligibility = getOrderPaymentEligibility(order, intent);
    // Ineligible pending orders can still display details / report an earlier
    // transfer, but never receive an actionable QR or payment URI from this API.
    return res.status(200).json({
      intent: { ...serializeRechargeIntent(intent), upiUri: paymentEligibility.canPay ? intent.upiUri : null },
      order: { ...serializePlanPurchaseOrder(order), paymentEligibility },
    });
  } catch (err) {
    console.error('[CLIENT/ORDER PAYMENT WINDOW] Fetch error:', err);
    return res.status(500).json({ error: 'Failed to load the payment window' });
  }
});

// POST /client/orders/:orderId/payment-claim
// Records the client's OWN statement that they completed the transfer. This is
// a CLAIM, not a verification: paymentStatus/orderStatus are never changed here
// and Admin bank-receipt approval remains mandatory. It never creates an order,
// request, intent or reference, so the same-order resume path stays duplicate-free.
router.post('/orders/:orderId/payment-claim', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { orderId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(orderId)) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const order = await Order.findOne({ _id: orderId, clientId }).exec();
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (order.paymentMethod !== 'UPI') {
      return res.status(409).json({ error: 'This order is not an online payment.' });
    }

    if (order.paymentStatus !== PAYMENT_STATUS.PENDING || order.orderStatus !== ORDER_STATUS.PENDING_APPROVAL) {
      return res.status(409).json({ error: 'This order is no longer awaiting payment.' });
    }

    // First claim wins; repeated taps are a no-op. The conditional filter also
    // guarantees this write can never touch paymentStatus or orderStatus.
    await Order.updateOne(
      {
        _id: order._id,
        clientId,
        paymentStatus: PAYMENT_STATUS.PENDING,
        orderStatus: ORDER_STATUS.PENDING_APPROVAL,
        clientPaymentClaimedAt: null,
      },
      { $set: { clientPaymentClaimedAt: new Date() } }
    ).exec();

    const claimedOrder = await Order.findOne({ _id: order._id, clientId }).lean().exec();
    if (!claimedOrder) {
      return res.status(404).json({ error: 'Order not found' });
    }

    return res.status(200).json({ order: serializePlanPurchaseOrder(claimedOrder) });
  } catch (err) {
    console.error('[CLIENT/ORDER PAYMENT CLAIM] Failed:', err);
    return res.status(500).json({ error: 'Failed to save your payment confirmation' });
  }
});

// POST /client/cart/payment-intent
// Issues the same short-lived UPI payment window used by wallet recharge and
// subscription purchases, priced from the exact cart the client is ordering.
// Nothing is deducted and no Order exists until the client taps Pay; the order
// that Pay creates starts PENDING_APPROVAL with paymentStatus PENDING.
router.post('/cart/payment-intent', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { items } = req.body || {};

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items array is required' });
    }

    const upi = await getUpiPaymentSettings();
    if (!upi) {
      return res.status(400).json({ error: 'UPI payments are not available right now' });
    }

    const draft = await buildPlanPurchaseDraft(items, clientId);
    if (draft.error) {
      return res.status(draft.status || 400).json({
        error: draft.error,
        ...(draft.code ? { code: draft.code } : {}),
      });
    }
    if (req.body.expectedTotal !== undefined && req.body.expectedTotal !== draft.totalPrice) {
      return res.status(409).json({ error: 'UPI pricing changed. Reload your cart and review the current price.' });
    }
    if (!Number.isFinite(draft.totalPrice) || draft.totalPrice < 1) {
      return res.status(400).json({ error: 'This cart is not available for UPI payment' });
    }

    // BOOKING CONTROL: never issue a payment window for a cart whose plans are
    // closed (daily approved-Task capacity reached or manually closed). This is
    // a read-only pre-check: no capacity is held here. A plan's Tasks are counted
    // only when Admin approves the order. No UPI window, reference or admin alert
    // is created for a purchase that cannot be accepted.
    const bookingBlock = await planBookingService.assertBookingOpen(draft.orderItems);
    if (bookingBlock) {
      return res.status(409).json({
        error: bookingBlock.statusText,
        code: 'BOOKING_CLOSED',
      });
    }

    const now = new Date();
    const planLabel = draft.orderItems.length === 1
      ? draft.orderItems[0].planTitle
      : `${draft.orderItems.length} plans`;
    const cartSignature = draft.orderItems
      .map(item => `${item.planId}:${item.quantity}`)
      .sort()
      .join('|');

    // One open plan window per client. Reuse it only for the exact same cart;
    // otherwise expire it and issue a fresh reference and amount.
    const openIntent = await RechargeIntent.findOne({
      clientId,
      purpose: PAYMENT_INTENT_PURPOSE.PLAN_PURCHASE,
      status: RECHARGE_INTENT_STATUS.OPEN,
      expiresAt: { $gt: now },
    }).exec();

    if (openIntent) {
      const openSignature = (openIntent.cartItems || [])
        .map(item => `${item.planId}:${item.quantity}`)
        .sort()
        .join('|');
      if (openSignature === cartSignature && Number(openIntent.cartSubtotal) === draft.totalPrice) {
        return res.status(200).json({ intent: serializeRechargeIntent(openIntent), reused: true });
      }
      await RechargeIntent.updateOne(
        { _id: openIntent._id, status: RECHARGE_INTENT_STATUS.OPEN },
        { $set: { status: RECHARGE_INTENT_STATUS.EXPIRED } }
      ).exec();
    }

    await RechargeIntent.updateMany(
      {
        clientId,
        purpose: PAYMENT_INTENT_PURPOSE.PLAN_PURCHASE,
        status: RECHARGE_INTENT_STATUS.OPEN,
        expiresAt: { $lte: now },
      },
      { $set: { status: RECHARGE_INTENT_STATUS.EXPIRED } }
    ).exec();

    const expiresAt = new Date(now.getTime() + 60 * 60 * 1000);

    // Retry only on a rare reference collision; the unique index is the guard.
    let intent = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 3 && !intent; attempt += 1) {
      const reference = generatePlanPurchaseReference();
      try {
        intent = await RechargeIntent.create({
          clientId,
          purpose: PAYMENT_INTENT_PURPOSE.PLAN_PURCHASE,
          reference,
          amount: draft.totalPrice,
          cartItems: draft.orderItems,
          cartSubtotal: draft.totalPrice,
          planLabel,
          upiIdSnapshot: upi.upiId,
          upiPayeeNameSnapshot: upi.payeeName,
          upiUri: buildUpiPaymentUri({
            upiId: upi.upiId,
            payeeName: upi.payeeName,
            amount: draft.totalPrice,
            reference,
          }),
          status: RECHARGE_INTENT_STATUS.OPEN,
          expiresAt,
        });
      } catch (err) {
        lastErr = err;
        if (!err || err.code !== 11000) throw err;
      }
    }

    if (!intent) throw lastErr || new Error('Failed to generate a unique payment reference');

    // Event A: the admin is told the client entered UPI checkout. Sent only for
    // a NEWLY issued window (a reused window was already notified) and claimed
    // atomically inside the helper, so it can never be duplicated.
    await notifyAdminPlanCheckoutStarted(intent, clientId);

    return res.status(201).json({ intent: serializeRechargeIntent(intent) });
  } catch (err) {
    console.error('[PLAN PURCHASE INTENT] Failed:', err.message);
    return res.status(500).json({ error: 'Failed to create plan payment request' });
  }
});

// POST /client/purchase-cart - Create order from cart (Phase 1: Order System)
// FEATURES: Atomic MongoDB Transaction + Duplicate Order Protection
router.post('/purchase-cart', async (req, res) => {
  // Start MongoDB session for atomic transaction
  const session = await mongoose.startSession();
  
  try {
    // Accept both old format (planIds) and new format (items with quantities)
    let { planIds, items } = req.body;
    const clientId = req.user.id;

    console.log('=== ORDER CREATION START ===');
    console.log('Client ID:', clientId);

    // Convert old format to new format for backward compatibility
    if (planIds && !items) {
      items = planIds.map(id => ({ planId: id, quantity: 1 }));
    }

    // 1. Validate input
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'items array is required' });
    }

    // Extract unique plan IDs
    const uniquePlanIds = [...new Set(items.map(item => item.planId))];
    console.log('Plan IDs:', uniquePlanIds);
    console.log('Items with quantities:', items);

    // 2. Fetch all plans
    const plans = await Task.find({ _id: { $in: uniquePlanIds } }).populate('categoryId').exec();

    if (plans.length !== uniquePlanIds.length) {
      return res.status(404).json({ error: 'One or more plans not found' });
    }

    // Create a map for quick plan lookup
    const planMap = {};
    plans.forEach(plan => {
      planMap[plan._id.toString()] = plan;
    });

    // 3. Validate all plans
    for (const plan of plans) {
      if (!plan.isListedInPlans) {
        return res.status(400).json({ error: `${plan.title} is not a purchasable plan` });
      }
      if (plan.clientId !== null) {
        return res.status(400).json({ error: `${plan.title} is no longer available` });
      }
      if (!plan.isActivePlan) {
        return res.status(400).json({ error: `${plan.title} is not active` });
      }
      const modeError = nonDirectPurchaseError(plan);
      if (modeError) {
        return res.status(400).json(modeError);
      }
      const visibility = plan.visibility || 'PUBLIC';
      if (visibility === 'HIDDEN') {
        return res.status(400).json({ error: `${plan.title} is not available` });
      }
      if (visibility === 'SELECTED') {
        const allowedClients = plan.allowedClients || [];
        const isAllowed = allowedClients.some(id => id.toString() === clientId);
        if (!isAllowed) {
          return res.status(403).json({ error: `You are not eligible for ${plan.title}` });
        }
      }
      if (plan.targetClients && plan.targetClients.length > 0) {
        const isTargeted = plan.targetClients.some(targetId => targetId.toString() === clientId);
        if (!isTargeted) {
          return res.status(403).json({ error: `You are not eligible for ${plan.title}` });
        }
      }
    }

    // 3b. Plan purchases collect no content at checkout. The client shares the
    // link, the instructions and the files in the Task View chat after approval,
    // so checkout never blocks on missing content.
    items = items.map(item => ({ ...item, inputs: [] }));

    // 4. Build order items and calculate total price
    const orderItems = [];
    let totalPrice = 0;

    for (const item of items) {
      const plan = planMap[item.planId];
      if (!plan) {
        return res.status(404).json({ error: `Plan ${item.planId} not found` });
      }

      const quantity = Math.max(1, parseInt(item.quantity) || 1);
      // CREDITS CHECKOUT GUARD: this endpoint spends credits, so the Plan must
      // carry a real credit price. Hiding the Credits option in the client is a
      // display concern only; a crafted request must be refused here. UPI is a
      // separate endpoint (POST /cart/payment-intent) priced by upiPrice and is
      // deliberately unaffected.
      const unitPrice = validCreditPrice(plan);
      if (unitPrice === null) {
        return res.status(400).json({
          error: `${plan.title} is not available for credit checkout because it has no credit price.`,
          code: 'PLAN_CREDITS_PRICE_MISSING',
        });
      }
      const itemTotalPrice = unitPrice * quantity;
      totalPrice += itemTotalPrice;

      orderItems.push({
        planId: plan._id,
        planTitle: plan.title,
        planImage: plan.featureImage || (plan.planMedia && plan.planMedia[0]?.url) || null,
        planIcon: plan.icon || '📦',
        categoryId: plan.categoryId?._id || null,
        categoryName: plan.categoryId?.name || null,
        quantity: quantity,
        unitPrice: unitPrice,
        originalPrice: plan.originalPrice || plan.creditCost || null,
        totalPrice: itemTotalPrice,
        planSnapshot: {
          ...serviceSnapshot(plan),
          description: plan.description || '',
          creditCost: plan.creditCost || 0,
          publicNotes: plan.publicNotes || '',
          progressMode: plan.progressMode || 'AUTO',
          progressTarget: plan.progressTarget || 100,
          milestones: plan.milestones || [],
          autoCompletionCap: plan.autoCompletionCap || 100,
          // Checkout snapshot prevents later Plan edits from changing a
          // pending order's eventual Task-level value.
          allowAssignedMilestoneEdit: plan.allowAssignedMilestoneEdit === true,
          internalNotes: plan.internalNotes || '',
          priority: plan.priority || 'Medium',
          showQuantityToClient: plan.showQuantityToClient !== false,
          showCreditsToClient: plan.showCreditsToClient !== false,
          customInputLabel: plan.customInputLabel || '',
          // Plan default commission setup
          defaultAssignedUsers: plan.defaultAssignedUsers || [],
          defaultCommissionRoles: plan.defaultCommissionRoles || [],
          defaultCostBreakdown: plan.defaultCostBreakdown || { expenses: 0, tax: 0, other: 0 },
          // INTERNAL: Commission basis in ₹ (admin-only, never exposed to client)
          commissionBaseAmount: plan.commissionBaseAmount || null,
          // WORKING-DAY DEADLINE SYSTEM: plan delivery duration snapshot (null for legacy plans)
          deliveryDuration: plan.deliveryDuration || null,
        },
        inputs: item.inputs || [],
      });
    }

    if (req.body.expectedTotal !== undefined && req.body.expectedTotal !== totalPrice) {
      return res.status(409).json({ error: 'Credit pricing changed. Reload your cart and review the current price.' });
    }
    console.log('Total price:', totalPrice);
    console.log('Order items count:', orderItems.length);

    // 5. DUPLICATE ORDER PROTECTION (before wallet deduction)
    // Check if same client has a wallet-paid PENDING_APPROVAL order within the
    // last 30 seconds with the same totalAmount. The payment method is part of
    // the filter: a UPI order of the same amount is a different payment path and
    // must not block a legitimate wallet checkout (it is never deducted twice).
    const thirtySecondsAgo = new Date(Date.now() - 30 * 1000);
    const duplicateOrder = await Order.findOne({
      clientId: clientId,
      paymentMethod: 'WALLET',
      orderStatus: ORDER_STATUS.PENDING_APPROVAL,
      totalAmount: totalPrice,
      createdAt: { $gte: thirtySecondsAgo },
    }).exec();

    if (duplicateOrder) {
      console.log('Duplicate order detected:', duplicateOrder.orderId);
      return res.status(409).json({ 
        error: 'Duplicate order attempt detected.',
        existingOrderId: duplicateOrder.orderId,
      });
    }

    // 6. Get wallet (outside transaction for validation)
    const wallet = await Wallet.findOne({ clientId }).exec();

    if (!wallet) {
      return res.status(404).json({ error: 'Wallet not found' });
    }

    // 7. HYBRID CREDIT CHECK (subscriptionCredits first, then walletCredits)
    const now = new Date();
    const subNotExpired = wallet.subscriptionExpiresAt && new Date(wallet.subscriptionExpiresAt) > now;
    const availableSubCredits = subNotExpired ? (wallet.subscriptionCredits || 0) : 0;
    const availableWalletCredits = wallet.walletCredits || 0;
    const totalAvailable = availableSubCredits + availableWalletCredits;

    console.log('Wallet credits before:', { walletCredits: availableWalletCredits, subscriptionCredits: availableSubCredits, totalAvailable });

    if (totalAvailable < totalPrice) {
      return res.status(400).json({ error: 'Insufficient credits' });
    }

    // Calculate deduction: subscriptionCredits FIRST, then walletCredits
    const subDeduct = Math.min(availableSubCredits, totalPrice);
    const remaining = totalPrice - subDeduct;
    const walletDeduct = Math.min(availableWalletCredits, remaining);

    console.log('[ORDER DEDUCTION]', {
      totalPrice,
      subDeduct,
      walletDeduct,
      walletCredits: availableWalletCredits,
      subscriptionCredits: availableSubCredits
    });

    // BOOKING CONTROL: a plan that is closed right now (approved-Task capacity
    // reached or manually closed) cannot be ordered. This check is read-only:
    // checkout never holds capacity, only an admin approval consumes it.
    const bookingBlock = await planBookingService.assertBookingOpenForPlans(plans, new Date());
    if (bookingBlock) {
      return res.status(409).json({ error: bookingBlock.statusText, code: 'BOOKING_CLOSED' });
    }

    // ============================================================
    // START ATOMIC TRANSACTION
    // All database modifications happen inside this transaction
    // ============================================================
    session.startTransaction();
    console.log('Transaction started');

    let order;
    let transaction;

    try {
      // 8. Deduct credits (INSIDE TRANSACTION) - subscriptionCredits first, then walletCredits
      const incUpdate = {};
      if (subDeduct > 0) incUpdate.subscriptionCredits = -subDeduct;
      if (walletDeduct > 0) incUpdate.walletCredits = -walletDeduct;

      // A concurrent checkout can change the balance between the read above and
      // this write. $inc bypasses min: 0, so the predicate (not the earlier
      // check) is what makes the deduction safe: if the balance dropped, this
      // matches nothing and the transaction is aborted instead of overdrawing.
      const balanceGuard = {};
      if (subDeduct > 0) {
        balanceGuard.subscriptionCredits = { $gte: subDeduct };
        balanceGuard.subscriptionExpiresAt = { $gt: new Date() };
      }
      if (walletDeduct > 0) balanceGuard.walletCredits = { $gte: walletDeduct };

      const walletUpdate = await Wallet.findOneAndUpdate(
        { _id: wallet._id, ...balanceGuard },
        { $inc: incUpdate },
        { new: true, ...creditLots.managed(session) }
      );

      if (!walletUpdate) {
        const conflict = new Error('Your credit balance changed while placing this order. Please review your cart and try again.');
        conflict.status = 409;
        throw conflict;
      }

      console.log('Wallet credits after deduction:', { walletCredits: walletUpdate.walletCredits, subscriptionCredits: walletUpdate.subscriptionCredits });

      // 9. Create Order with PENDING_APPROVAL status (INSIDE TRANSACTION)
      const orderDocs = await Order.create([{
        clientId: clientId,
        items: orderItems,
        subtotal: totalPrice,
        discount: 0,
        totalAmount: totalPrice,
        // Source-wise split, so a rejection can refund each credit source exactly.
        subscriptionCreditsUsed: subDeduct,
        walletCreditsUsed: walletDeduct,
        paymentMethod: 'WALLET',
        paymentStatus: PAYMENT_STATUS.PAID,
        transactionId: null, // Will update after transaction creation
        orderStatus: ORDER_STATUS.PENDING_APPROVAL,
      }], { session });

      order = orderDocs[0];
      console.log('Order created:', order.orderId);

      // 10. Create wallet transaction (INSIDE TRANSACTION)
      const transactionDocs = await WalletTransaction.create([{
        walletId: wallet._id,
        type: 'ORDER_PAYMENT',
        amount: -totalPrice,
        description: `Order Payment: ${order.orderId}`,
        referenceId: order._id,
      }], { session });

      transaction = transactionDocs[0];
      await creditLots.consume({ walletId: wallet._id, ledger: transaction,
        walletCredits: walletDeduct, subscriptionCredits: subDeduct, session });

      // 11. Link transaction to order (INSIDE TRANSACTION)
      order.transactionId = transaction._id;
      await order.save({ session });

      // ============================================================
      // COMMIT TRANSACTION - All operations succeeded
      // ============================================================
      await session.commitTransaction();
      console.log('Transaction committed successfully');

    } catch (txError) {
      // ============================================================
      // ABORT TRANSACTION - Rollback all changes
      // ============================================================
      await session.abortTransaction();
      console.error('Transaction aborted:', txError.message);
      throw txError; // Re-throw to be caught by outer catch
    }

    // 12. Send notification to admin(s) (OUTSIDE TRANSACTION - non-critical)
    try {
      const admins = await User.find({ role: 'ADMIN', status: 'ACTIVE' }).exec();
      console.log(`[ORDER NOTIFICATION] Sending NEW_ORDER notification to ${admins.length} admin(s)`);
      for (const admin of admins) {
        console.log(`[ORDER NOTIFICATION] Creating notification for admin: ${admin._id}`);
        await createNotification({
          recipientId: admin._id,  // FIXED: was 'userId'
          type: NOTIFICATION_TYPES.NEW_ORDER,
          title: 'New Order Received',
          message: `New order ${order.orderId} from client (${orderItems.length} item(s), ${totalPrice} credits)`,
          relatedEntity: {  // FIXED: was flat entityType/entityId
            entityType: ENTITY_TYPES.ORDER,
            entityId: order._id,
          },
        });
        console.log(`[ORDER NOTIFICATION] Notification created for admin: ${admin._id}`);
      }

      // PUSH NOTIFICATION to all admins
      console.log('[PUSH TRIGGER] NEW_ORDER - order._id:', order._id);
      await pushNotificationService.sendToRole('admin', {
        title: 'New Order Received',
        body: `New order ${order.orderId} (${orderItems.length} item(s), ${totalPrice} credits)`
      }, {
        type: 'order_event',
        orderId: String(order._id),
        url: `/orders?orderId=${order._id}`
      });
      console.log('[ORDER PUSH] Push notification sent to admins');
    } catch (notifErr) {
      console.error('Failed to send order notification:', notifErr);
      // Don't fail the order creation if notification fails
    }

    console.log('=== ORDER CREATION COMPLETE ===');

    // Get updated wallet balance for response
    const updatedWallet = await Wallet.findOne({ clientId }).exec();

    // Return order info (compatible response for frontend)
    return res.status(201).json({
      success: true,
      order: {
        id: order._id.toString(),
        orderId: order.orderId,
        status: order.orderStatus,
        totalAmount: order.totalAmount,
        itemCount: orderItems.length,
        createdAt: order.createdAt,
      },
      // Include tasks array for backward compatibility (empty since tasks created on approval)
      tasks: [],
      walletBalance: (updatedWallet?.walletCredits || 0) + (updatedWallet?.subscriptionCredits || 0),
      message: 'Order placed successfully. Awaiting admin approval.',
    });

  } catch (err) {
    console.error('Order creation error:', err);
    return res.status(err.status || 500).json({ error: err.message || 'Failed to create order' });
  } finally {
    // Always end the session
    session.endSession();
  }
});

// =============================================
// CLIENT BILLING ROUTES
// =============================================

// GET /client/invoices - Fetch client's own invoices
router.get('/invoices', async (req, res) => {
  try {
    const clientId = req.user.id;
    const invoices = await Invoice.find({ clientId })
      .sort({ createdAt: -1 })
      .lean();
    
    return res.status(200).json({
      invoices: invoices.map(inv => ({
        id: inv._id.toString(),
        invoiceNumber: inv.invoiceNumber,
        invoiceType: inv.invoiceType || 'RECHARGE',
        amount: inv.amount,
        totalAmount: inv.totalAmount || inv.amount,
        status: inv.status,
        isDownloadableByClient: inv.isDownloadableByClient,
        orderId: inv.orderId?.toString() || null,
        items: inv.items || [],
        createdAt: inv.createdAt,
      }))
    });
  } catch (err) {
    console.error('[CLIENT/INVOICES] Fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

// GET /client/invoices/:invoiceId - Get single invoice
router.get('/invoices/:invoiceId', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { invoiceId } = req.params;
    
    const invoice = await Invoice.findOne({ _id: invoiceId, clientId })
      .populate('orderId')
      .lean();
    
    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    
    return res.status(200).json({
      invoice: {
        id: invoice._id.toString(),
        invoiceNumber: invoice.invoiceNumber,
        invoiceType: invoice.invoiceType || 'RECHARGE',
        amount: invoice.amount,
        totalAmount: invoice.totalAmount || invoice.amount,
        status: invoice.status,
        isDownloadableByClient: invoice.isDownloadableByClient,
        orderId: invoice.orderId?._id?.toString() || null,
        orderNumber: invoice.orderId?.orderId || null,
        items: invoice.items || [],
        billingSnapshot: invoice.billingSnapshot || {},
        paymentMethod: invoice.paymentMethod,
        paymentReference: invoice.paymentReference,
        createdAt: invoice.createdAt,
      }
    });
  } catch (err) {
    console.error('[CLIENT/INVOICES] Fetch single error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch invoice' });
  }
});

// GET /client/invoices/:invoiceId/download - Download invoice PDF
router.get('/invoices/:invoiceId/download', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { invoiceId } = req.params;
    
    const invoice = await billingService.getInvoiceById(invoiceId);
    
    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    
    // Verify ownership
    if (invoice.clientId?._id?.toString() !== clientId) {
      return res.status(403).json({ error: 'Access denied' });
    }
    
    // Check if download is allowed
    if (!invoice.isDownloadableByClient) {
      return res.status(403).json({ error: 'Download not allowed for this invoice' });
    }
    
    const pdfBuffer = await pdfService.generateInvoicePDF(invoice);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${invoice.invoiceNumber}.pdf"`);
    return res.send(pdfBuffer);
  } catch (err) {
    console.error('[CLIENT/INVOICES] Download error:', err.message);
    return res.status(500).json({ error: 'Failed to download invoice' });
  }
});

// GET /client/orders/:orderId/invoice - Get invoice for specific order
router.get('/orders/:orderId/invoice', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { orderId } = req.params;
    
    const invoice = await Invoice.findOne({ orderId, clientId }).lean();
    
    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found for this order' });
    }
    
    return res.status(200).json({
      invoice: {
        id: invoice._id.toString(),
        invoiceNumber: invoice.invoiceNumber,
        invoiceType: invoice.invoiceType || 'ORDER',
        amount: invoice.amount,
        totalAmount: invoice.totalAmount || invoice.amount,
        status: invoice.status,
        isDownloadableByClient: invoice.isDownloadableByClient,
        items: invoice.items || [],
        createdAt: invoice.createdAt,
      }
    });
  } catch (err) {
    console.error('[CLIENT/ORDERS] Fetch invoice error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch invoice' });
  }
});

// =======================================================================
// PUSH NOTIFICATION - DEVICE TOKEN MANAGEMENT
// =======================================================================

// POST /client/device-token - Save device token for push notifications
router.post('/device-token', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { token, platform } = req.body || {};

    if (!token || typeof token !== 'string') {
      console.error('[PUSH] Invalid token provided');
      return res.status(400).json({ error: 'Token is required' });
    }

    console.log(`[PUSH] ========== DEVICE TOKEN SAVE START ==========`);
    console.log('[PUSH] Client ID:', clientId);
    console.log('[PUSH] Token exists:', !!token);
    console.log('[PUSH] Platform:', platform || 'web');
    console.log(`[PUSH] Saving device token for client ${clientId}`);
    console.log(`[PUSH] Token: ${token.substring(0, 30)}...`);

    // Guard: skip registration if user has disabled push notifications in DB
    const userForPush = await User.findById(clientId).select('preferences').lean();
    if (userForPush?.preferences?.pushNotifications === false) {
      console.log(`[PUSH] Push notifications disabled in DB for client ${clientId} - skipping token registration`);
      return res.json({ success: true, skipped: true });
    }

    // Upsert token (update if exists, create if new)
    const result = await DeviceToken.findOneAndUpdate(
      { token },
      {
        userId: clientId,
        token,
        role: 'client',  // Mark as client token
        platform: platform || 'web',
        userAgent: req.headers['user-agent'],
        isActive: true,
        lastUsed: new Date()
      },
      { upsert: true, new: true }
    );

    console.log(`[PUSH] ✅ Device token saved for client ${clientId} with role=client`);
    console.log(`[PUSH] Token document:`, { id: result._id, userId: result.userId, role: result.role, isActive: result.isActive });
    console.log(`[PUSH] ========== DEVICE TOKEN SAVE SUCCESS ==========\n`);
    
    return res.json({ success: true });
  } catch (err) {
    console.error('[PUSH] Save device token error:', err.message);
    console.error('[PUSH] Stack:', err.stack);
    return res.status(500).json({ error: 'Failed to save device token' });
  }
});

// DELETE /client/device-token - Remove device token (logout/disable notifications)
router.delete('/device-token', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { token } = req.body || {};

    if (!token) {
      return res.status(400).json({ error: 'Token is required' });
    }

    await DeviceToken.findOneAndUpdate(
      { token, userId: clientId },
      { $set: { isActive: false } }
    );

    console.log(`[PUSH] Device token removed for client ${clientId}`);
    return res.json({ success: true });
  } catch (err) {
    console.error('[PUSH] Remove device token error:', err.message);
    return res.status(500).json({ error: 'Failed to remove device token' });
  }
});

// PATCH /client/push-preference - Save push notification preference to database
router.patch('/push-preference', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { pushEnabled } = req.body || {};

    if (typeof pushEnabled !== 'boolean') {
      return res.status(400).json({ error: 'pushEnabled must be a boolean' });
    }

    await User.findByIdAndUpdate(clientId, {
      $set: { 'preferences.pushNotifications': pushEnabled }
    });

    console.log(`[PUSH] Push preference saved for client ${clientId}: ${pushEnabled}`);
    return res.json({ success: true });
  } catch (err) {
    console.error('[PUSH] Save push preference error:', err.message);
    return res.status(500).json({ error: 'Failed to save push preference' });
  }
});

// PATCH /client/push-state - Client-reported browser push state (permission UX pass)
// States: healthy | token_missing | not_requested | denied | disabled | unsupported
// Alerts main admin(s) ONLY on an actual transition into an unavailable state
// (denied / disabled / unsupported) — never duplicates for repeated same-state reports.
const CLIENT_PUSH_STATES = ['healthy', 'token_missing', 'not_requested', 'denied', 'disabled', 'unsupported'];
const CLIENT_PUSH_UNAVAILABLE = ['denied', 'disabled', 'unsupported'];

router.patch('/push-state', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { state } = req.body || {};

    if (!CLIENT_PUSH_STATES.includes(state)) {
      return res.status(400).json({ error: 'Invalid push state' });
    }

    const user = await User.findById(clientId).select('identifier preferences');
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const previousState = user.preferences?.pushState || null;
    if (previousState === state) {
      // No change — do not write, do not re-alert
      return res.json({ success: true, changed: false });
    }

    user.preferences = user.preferences || {};
    user.preferences.pushState = state;
    user.preferences.pushStateUpdatedAt = new Date();
    await user.save();

    console.log(`[PUSH] Push state for client ${clientId}: ${previousState || '(none)'} -> ${state}`);

    // Notify main admin(s) only when delivery becomes unavailable
    if (CLIENT_PUSH_UNAVAILABLE.includes(state)) {
      try {
        const mainAdmins = await User.find({
          role: 'ADMIN',
          customRole: null,
          isDeleted: { $ne: true },
        }).select('_id').exec();

        const reason = state === 'denied'
          ? 'blocked browser notifications in their browser settings'
          : state === 'disabled'
            ? 'turned off push notifications in the app'
            : 'is on a device/browser that does not support notifications';

        for (const adminUser of mainAdmins) {
          await createNotification({
            recipientId: adminUser._id,
            type: NOTIFICATION_TYPES.CLIENT_NOTIFICATIONS_DISABLED,
            title: 'Client Notifications Unavailable',
            message: `Client ${user.identifier} has ${reason}. Push reminders may not reach them until they re-enable notifications.`,
            relatedEntity: { entityType: 'USER', entityId: user._id },
          });
        }
      } catch (alertErr) {
        // Alerting is non-critical — never fail the state report because of it
        console.error('[PUSH] Admin alert for push state failed (non-fatal):', alertErr.message);
      }
    }

    return res.json({ success: true, changed: true });
  } catch (err) {
    console.error('[PUSH] Save push state error:', err.message);
    return res.status(500).json({ error: 'Failed to save push state' });
  }
});

// ================== PENDING "ENABLE NOTIFICATIONS" REMINDER ==================
// The reminder created by the admin (ENABLE_NOTIFICATIONS_REMINDER notification)
// is SERVER-SIDE PENDING state — it never depends on push delivery, survives
// logout/login, and is surfaced once after the client signs in.
// SECURITY: both endpoints live behind authenticateJWT + requireClient and are
// scoped strictly to req.user's own account — a client can never read or
// resolve another client's reminder.
const ENABLE_REMINDER_FRESH_MS = 3 * 24 * 60 * 60 * 1000; // mirrors admin-side freshness

// GET /client/enable-notifications-reminder
// Lightweight post-login check: is there an unresolved reminder AND is this
// client's delivery currently not verified-healthy?
router.get('/enable-notifications-reminder', async (req, res) => {
  try {
    const userId = req.user.id;

    // Already verified healthy (recent report + active token)? Never nag.
    const user = await User.findById(userId).select('preferences').exec();
    if (!user) return res.status(404).json({ error: 'User not found' });
    const reported = user.preferences?.pushState || null;
    const updatedAt = user.preferences?.pushStateUpdatedAt || null;
    const activeTokenCount = await DeviceToken.countDocuments({ userId, isActive: true });
    const age = updatedAt ? Date.now() - new Date(updatedAt).getTime() : Infinity;
    const verifiedHealthy = reported === 'healthy'
      && Number.isFinite(age) && age >= 0 && age < ENABLE_REMINDER_FRESH_MS
      && activeTokenCount > 0;
    if (verifiedHealthy) {
      return res.json({ hasPendingReminder: false });
    }

    const reminder = await Notification.findOne({
      recipientId: userId,
      type: NOTIFICATION_TYPES.ENABLE_NOTIFICATIONS_REMINDER,
      isRead: false,
    }).sort({ createdAt: -1 }).select('_id title message createdAt').exec();

    if (!reminder) return res.json({ hasPendingReminder: false });
    return res.json({
      hasPendingReminder: true,
      reminderId: reminder._id,
      title: reminder.title,
      message: reminder.message,
      sentAt: reminder.createdAt,
    });
  } catch (err) {
    console.error('[PUSH] Pending reminder check error:', err.message);
    // Never block the client app because of this check
    return res.json({ hasPendingReminder: false });
  }
});

// POST /client/enable-notifications-reminder/:reminderId/resolve
// Marks the pending reminder resolved (client turned notifications back on).
// Only the recipient themselves can resolve their own reminder.
router.post('/enable-notifications-reminder/:reminderId/resolve', async (req, res) => {
  try {
    const { reminderId } = req.params;
    if (!mongoose.isValidObjectId(reminderId)) {
      return res.status(400).json({ error: 'Invalid reminder id' });
    }
    const reminder = await Notification.findOne({
      _id: reminderId,
      recipientId: req.user.id,
      type: NOTIFICATION_TYPES.ENABLE_NOTIFICATIONS_REMINDER,
    }).exec();
    if (!reminder) return res.status(404).json({ error: 'Reminder not found' });
    if (!reminder.isRead) {
      reminder.isRead = true;
      reminder.readAt = new Date();
      await reminder.save();
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('[PUSH] Resolve reminder error:', err.message);
    return res.status(500).json({ error: 'Failed to resolve reminder' });
  }
});

// GET /client/my-commissions - Client sees their own commission logs (history) + ledger balance
router.get('/my-commissions', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { startDate, endDate, clientId: requestedClientId, includeClients } = req.query;
    const hasClientFilter = typeof requestedClientId === 'string' && requestedClientId.trim() !== '';

    if (hasClientFilter && !mongoose.Types.ObjectId.isValid(requestedClientId)) {
      return res.status(400).json({ error: 'Invalid client selection' });
    }

    // Commission users can only select clients they are actually assigned to:
    //   * the existing task assignment forms, or
    //   * the existing client-level team assignment, or
    //   * the USER-LEVEL payment assignment configured in Admin → Users.
    // Either way only their OWN commission rows are ever returned.
    const assignedTaskFilter = {
      isListedInPlans: { $ne: true },
      clientId: { $ne: null },
      $or: [
        { 'assignedUsers.userId': clientId },
        { assignedTo: clientId },
      ],
    };

    let authorizedClients = [];
    let selectedTaskIds = null;
    if (hasClientFilter || includeClients === 'true') {
      const taskClientIds = await Task.distinct('clientId', assignedTaskFilter);
      const assignedEmployee = await Employee.findOne({ userId: clientId }).select('_id').lean();
      const teamClientIds = assignedEmployee
        ? await ClientEmployeeAssignment.distinct('clientId', {
            employeeId: assignedEmployee._id,
            status: 'ACTIVE',
          })
        : [];
      // USER-LEVEL PAYMENT COMMISSION: clients this user is configured as a
      // recipient for. Additive to the task/team sources; it only widens which
      // clients this user may FILTER their own history by.
      const userLevelClientIds = await User.distinct('_id', {
        commissionRecipients: { $elemMatch: { userId: new mongoose.Types.ObjectId(clientId) } },
        role: 'CLIENT',
        isDeleted: { $ne: true },
      });
      const authorizedClientIds = [...new Set(
        [...taskClientIds, ...teamClientIds, ...userLevelClientIds].map((id) => id.toString())
      )];
      const authorizedClientIdSet = new Set(authorizedClientIds);

      if (hasClientFilter) {
        if (!authorizedClientIdSet.has(requestedClientId)) {
          return res.status(403).json({ error: 'Access denied' });
        }
        selectedTaskIds = await Task.distinct('_id', {
          ...assignedTaskFilter,
          clientId: requestedClientId,
        });
      }

      if (includeClients === 'true' && authorizedClientIds.length > 0) {
        const clients = await User.find({ _id: { $in: authorizedClientIds } })
          .select('profile.name')
          .lean();
        authorizedClients = clients.map((client) => ({
          id: client._id.toString(),
          name: client.profile?.name || 'Client',
        })).sort((a, b) => a.name.localeCompare(b.name));
      }
    }

    // Build filter: always scoped to current user only
    const filter = { userId: clientId };
    if (selectedTaskIds !== null) {
      // Task commissions for this client PLUS payment commissions linked to this
      // client (a payment commission has no task).
      filter.$or = [
        { taskId: { $in: selectedTaskIds } },
        { clientId: new mongoose.Types.ObjectId(requestedClientId) },
      ];
    }
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    // Get commission logs for history display (unchanged)
    const logs = await CommissionLog.find(filter)
      .sort({ createdAt: -1 })
      .limit(500);

    // Preserve the existing global balance calculation without a client filter.
    // A selected client is task-scoped, so only task-linked commission ledger
    // entries can be attributed safely; payouts and admin adjustments remain global.
    const ledgerMatch = hasClientFilter
      ? {
          userId: new mongoose.Types.ObjectId(clientId),
          type: { $in: ['COMMISSION_EARNED', 'COMMISSION_REVERSED'] },
          $or: [
            { sourceTaskId: { $in: selectedTaskIds } },
            { sourceClientId: new mongoose.Types.ObjectId(requestedClientId) },
          ],
        }
      : { userId: new mongoose.Types.ObjectId(clientId) };
    const [ledgerAgg] = await EarningsLedger.aggregate([
      { $match: ledgerMatch },
      { $group: { _id: null, balance: { $sum: '$amount' }, entries: { $sum: 1 } } }
    ]);

    const overallTotal = ledgerAgg?.balance || 0;
    const overallTaskCount = logs.length;

    return res.status(200).json({
      success: true,
      logs: logs.map(l => ({
        id: l._id.toString(),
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
      overallTotal,
      overallTaskCount,
      selectedClientId: hasClientFilter ? requestedClientId : null,
      ...(includeClients === 'true' ? { authorizedClients } : {}),
    });
  } catch (err) {
    console.error('[CLIENT-COMMISSIONS] Fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch commissions' });
  }
});

// GET /client/earnings-balance - Ledger-based earnings balance + entries
router.get('/earnings-balance', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { startDate, endDate } = req.query;

    // Compute balance
    const [agg] = await EarningsLedger.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(clientId) } },
      { $group: { _id: null, balance: { $sum: '$amount' }, entries: { $sum: 1 } } }
    ]);

    // Get entries with optional date filter
    const filter = { userId: clientId };
    if (startDate || endDate) {
      filter.createdAt = {};
      if (startDate) filter.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.createdAt.$lte = end;
      }
    }

    const entries = await EarningsLedger.find(filter)
      .populate('sourceTaskId', 'title')
      .sort({ createdAt: -1 })
      .limit(500);

    return res.status(200).json({
      success: true,
      balance: agg?.balance || 0,
      totalEntries: agg?.entries || 0,
      entries: entries.map(e => ({
        id: e._id.toString(),
        type: e.type,
        amount: e.amount,
        sourceTaskId: e.sourceTaskId?._id?.toString() || null,
        taskTitle: e.sourceTaskId?.title || null,
        sourcePaymentType: e.sourcePaymentType || null,
        sourcePaymentId: e.sourcePaymentId?.toString() || null,
        sourceClientId: e.sourceClientId?.toString() || null,
        sourceLabel: e.sourceLabel || null,
        note: e.note,
        createdAt: e.createdAt,
      })),
    });
  } catch (err) {
    console.error('[CLIENT-EARNINGS-BALANCE] Fetch error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch earnings balance.' });
  }
});

// GET /client/earnings/config - Get redeem config for client display
router.get('/earnings/config', async (req, res) => {
  try {
    const config = await EarningsConfig.getConfig();
    return res.status(200).json({
      success: true,
      redeemEnabled: config.redeemEnabled,
      minimumRedeemAmount: config.minimumRedeemAmount,
      maximumRedeemAmount: config.maximumRedeemAmount,
      walletConversionEnabled: config.walletConversionEnabled,
      externalPayoutEnabled: config.externalPayoutEnabled,
    });
  } catch (err) {
    console.error('[CLIENT-EARNINGS-CONFIG] Error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch earnings config.' });
  }
});

// GET /client/earnings/redeem-requests - Get user's redeem request history
router.get('/earnings/redeem-requests', async (req, res) => {
  try {
    const clientId = req.user.id;
    const requests = await EarningsRedeemRequest.find({ userId: clientId })
      .sort({ createdAt: -1 })
      .limit(100);

    return res.status(200).json({
      success: true,
      requests: requests.map(r => ({
        id: r._id.toString(),
        requestedAmount: r.requestedAmount,
        status: r.status,
        payoutMethod: r.payoutMethod,
        transactionReference: r.transactionReference,
        adminNote: r.adminNote,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      })),
    });
  } catch (err) {
    console.error('[CLIENT-REDEEM-REQUESTS] Error:', err.message);
    return res.status(500).json({ error: 'Failed to fetch redeem requests.' });
  }
});

// POST /client/earnings/redeem-request - Create new redeem request
router.post('/earnings/redeem-request', async (req, res) => {
  try {
    const clientId = req.user.id;
    const { amount } = req.body || {};

    if (!amount || typeof amount !== 'number' || amount <= 0) {
      return res.status(400).json({ error: 'A valid positive amount is required.' });
    }

    // 1. Read config
    const config = await EarningsConfig.getConfig();

    // 2. Validate redeem is enabled
    if (!config.redeemEnabled) {
      return res.status(400).json({ error: 'Redeem is currently disabled.' });
    }

    // 3. Validate amount limits
    if (amount < config.minimumRedeemAmount) {
      return res.status(400).json({ error: `Minimum redeem amount is ₹${config.minimumRedeemAmount}.` });
    }
    if (amount > config.maximumRedeemAmount) {
      return res.status(400).json({ error: `Maximum redeem amount is ₹${config.maximumRedeemAmount}.` });
    }

    // 4. Compute current balance
    const [agg] = await EarningsLedger.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(clientId) } },
      { $group: { _id: null, balance: { $sum: '$amount' } } }
    ]);
    const currentBalance = agg?.balance || 0;

    if (amount > currentBalance) {
      return res.status(400).json({ error: `Insufficient balance. Your current earnings balance is ${currentBalance} credits.` });
    }

    // 5. Check for existing PENDING request
    const existingPending = await EarningsRedeemRequest.findOne({
      userId: clientId,
      status: 'PENDING',
    });
    if (existingPending) {
      return res.status(400).json({ error: 'You already have a pending redeem request. Please wait for it to be processed.' });
    }

    // 6. Create request
    const request = await EarningsRedeemRequest.create({
      userId: clientId,
      requestedAmount: amount,
    });

    return res.status(201).json({
      success: true,
      message: 'Redeem request submitted successfully.',
      request: {
        id: request._id.toString(),
        requestedAmount: request.requestedAmount,
        status: request.status,
        createdAt: request.createdAt,
      },
    });
  } catch (err) {
    console.error('[CLIENT-REDEEM-REQUEST] Error:', err.message);
    return res.status(500).json({ error: 'Failed to submit redeem request.' });
  }
});

// ================== ACCOUNT DELETION (CLIENT SELF-SERVICE) ==================
// Google Play account-deletion requirement: an authenticated client can delete
// their own account and personal data from inside the app.
//
// CROSS-CLIENT SAFETY: both routes act ONLY on req.user.id. No user id is ever
// read from the URL, query string or body, so it is structurally impossible for
// one client to delete or preview another client's account or data.
const {
  DELETION_CONFIRMATION_PHRASE,
  RETENTION_RULES,
  previewSelfDeletion,
  deleteClientAccount,
} = require('../services/accountDeletionService');

// GET /client/account/deletion-preview
// Read-only summary powering the confirmation screen. Destroys nothing.
router.get('/account/deletion-preview', async (req, res) => {
  try {
    const preview = await previewSelfDeletion(req.user.id);
    return res.status(200).json({ success: true, preview });
  } catch (err) {
    if (!err.status) console.error('[ACCOUNT-DELETE] preview error:', err.message);
    return res
      .status(err.status || 500)
      .json({ error: err.status ? err.message : 'Failed to build deletion preview' });
  }
});

// DELETE /client/account
// Permanently deletes the signed-in client's own account.
// Requires BOTH the typed confirmation phrase AND the current password, so a
// stolen but still-valid token cannot destroy the account on its own.
router.delete('/account', async (req, res) => {
  const clientId = req.user.id;
  const { confirmPhrase, currentPassword } = req.body || {};

  if (confirmPhrase !== DELETION_CONFIRMATION_PHRASE) {
    return res.status(400).json({
      error: `Confirmation phrase must be exactly: ${DELETION_CONFIRMATION_PHRASE}`,
      expectedPhrase: DELETION_CONFIRMATION_PHRASE,
    });
  }

  if (typeof currentPassword !== 'string' || !currentPassword) {
    return res.status(400).json({ error: 'Your current password is required to delete your account' });
  }

  try {
    const user = await User.findById(clientId).exec();
    if (!user) return res.status(404).json({ error: 'Account not found' });
    if (user.role !== 'CLIENT') {
      return res.status(403).json({ error: 'Only CLIENT accounts can be deleted through this flow' });
    }

    const isValid = await verifyPassword(currentPassword, user.passwordHash);
    // 403, not 401 — see handleChangePassword above. A wrong password must leave the
    // user signed in on the confirmation screen so they can retry, not log them out.
    if (!isValid) {
      return res.status(403).json({
        error: 'Current password is incorrect',
        code: 'CURRENT_PASSWORD_INCORRECT',
      });
    }

    const remainingCredits = await (async () => {
      try {
        const wallet = await Wallet.findOne({ clientId }, 'walletCredits').lean().exec();
        return wallet ? wallet.walletCredits || 0 : 0;
      } catch {
        return 0;
      }
    })();

    const session = await mongoose.startSession();
    try {
      let summary = null;
      await session.withTransaction(async () => {
        summary = await deleteClientAccount(clientId, { session });
      });

      console.log(`[ACCOUNT-DELETE] Client account erased by self-service request: ${clientId}`);

      return res.status(200).json({
        success: true,
        accountDeleted: true,
        message: 'Your account access and listed nonfinancial records have been deleted. Protected financial and audit records remain unchanged and may contain identifying information.',
        deleted: summary,
        inaccessibleWalletCredits: remainingCredits,
        retentionRules: RETENTION_RULES,
      });
    } catch (txErr) {
      console.error('[ACCOUNT-DELETE] transaction error:', txErr.message);
      return res.status(500).json({
        error: 'Account deletion failed. The operation was rolled back and your account is unchanged.',
      });
    } finally {
      await session.endSession();
    }
  } catch (err) {
    if (!err.status) console.error('[ACCOUNT-DELETE] error:', err.message);
    return res
      .status(err.status || 500)
      .json({ error: err.status ? err.message : 'Account deletion failed' });
  }
});

module.exports = router;
