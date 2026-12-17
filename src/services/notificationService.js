const Notification = require('../models/Notification');
const emailService = require('./emailService');
const pushNotificationService = require('./pushNotificationService');
const User = require('../models/User');

// Safely escape user/admin text before inserting into HTML email templates
const escapeHtml = (str) => {
  if (!str || typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
};

const NOTIFICATION_TYPES = Object.freeze({
  RECHARGE_REQUEST_SUBMITTED: 'RECHARGE_REQUEST_SUBMITTED',
  RECHARGE_APPROVED: 'RECHARGE_APPROVED',
  RECHARGE_REJECTED: 'RECHARGE_REJECTED',
  TASK_PURCHASED: 'TASK_PURCHASED',
  TASK_APPROVED: 'TASK_APPROVED',
  TASK_STATUS_CHANGED: 'TASK_STATUS_CHANGED',
  TASK_CREATED: 'TASK_CREATED',
  TASK_MESSAGE: 'TASK_MESSAGE',
  TASK_REMINDER: 'TASK_REMINDER',
  TASK_OVERDUE: 'TASK_OVERDUE',
  TASK_COMPLETED: 'TASK_COMPLETED',
  MILESTONE_REACHED: 'MILESTONE_REACHED',
  FINAL_DELIVERY_READY: 'FINAL_DELIVERY_READY',
  WALLET_ADJUSTED: 'WALLET_ADJUSTED',
  TICKET_CREATED: 'TICKET_CREATED',
  TICKET_REPLIED: 'TICKET_REPLIED',
  TICKET_STATUS_CHANGED: 'TICKET_STATUS_CHANGED',
  // Plan Support Chat (dedicated PlanInquiry conversations). Additive type —
  // the existing Task/Ticket notification types and templates are untouched.
  PLAN_MESSAGE: 'PLAN_MESSAGE',
  NEW_NOTICE: 'NEW_NOTICE',
  NEW_UPDATE: 'NEW_UPDATE',
  NEW_REQUIREMENT: 'NEW_REQUIREMENT',
  NEW_PROMOTION: 'NEW_PROMOTION',
  NOTICE_RESPONSE: 'NOTICE_RESPONSE',
  RESPONSE_SUBMITTED: 'RESPONSE_SUBMITTED',
  // Order notifications
  NEW_ORDER: 'NEW_ORDER',
  ORDER_APPROVED: 'ORDER_APPROVED',
  ORDER_REJECTED: 'ORDER_REJECTED',
  ORDER_COMPLETED: 'ORDER_COMPLETED',
  // Subscription notifications
  SUBSCRIPTION_EXPIRING: 'SUBSCRIPTION_EXPIRING',
  SUBSCRIPTION_REQUEST_SUBMITTED: 'SUBSCRIPTION_REQUEST_SUBMITTED',
  SUBSCRIPTION_REQUEST_APPROVED: 'SUBSCRIPTION_REQUEST_APPROVED',
  SUBSCRIPTION_REQUEST_REJECTED: 'SUBSCRIPTION_REQUEST_REJECTED',
  // Push delivery health events
  CLIENT_NOTIFICATIONS_DISABLED: 'CLIENT_NOTIFICATIONS_DISABLED',
  ENABLE_NOTIFICATIONS_REMINDER: 'ENABLE_NOTIFICATIONS_REMINDER',
  // Client-controlled plan availability alert (sent once, per plan, only on a
  // real unavailable -> available transition, and only to that plan's
  // subscribers).
  PLAN_AVAILABLE: 'PLAN_AVAILABLE',
  // Internal Main Admin inbox notification when an AI draft is ready for
  // manual review. Never sent to clients.
  AI_DRAFT_READY: 'AI_DRAFT_READY',
});

// Admin-facing notification types always deliver to the central Admin inbox,
// independent of which admin account record is the in-app recipient.
const ADMIN_NOTIFICATION_TYPES = new Set([
  NOTIFICATION_TYPES.RECHARGE_REQUEST_SUBMITTED,
  NOTIFICATION_TYPES.TASK_PURCHASED,
  NOTIFICATION_TYPES.NEW_ORDER,
  NOTIFICATION_TYPES.NOTICE_RESPONSE,
  NOTIFICATION_TYPES.SUBSCRIPTION_REQUEST_SUBMITTED,
  NOTIFICATION_TYPES.AI_DRAFT_READY,
]);

const ENTITY_TYPES = Object.freeze({
  RECHARGE_REQUEST: 'RECHARGE_REQUEST',
  TASK: 'TASK',
  WALLET: 'WALLET',
  TICKET: 'TICKET',
  // Plan Support Chat conversation entity. Frontend click handlers deep-link
  // this to the Plan Chat (client) / Plan Support tab (admin).
  PLAN_INQUIRY: 'PLAN_INQUIRY',
  NOTICE: 'NOTICE',
  ORDER: 'ORDER',
  SUBSCRIPTION: 'SUBSCRIPTION',
  // A marketplace Plan. The client notification deep-links this to /plans/:id.
  PLAN: 'PLAN',
  // Main Admin AI review inbox entity.
  AI_DRAFT: 'AI_DRAFT',
});

async function getNotificationsForUser(userId, options = {}) {
  const { unreadOnly = false, limit = 50 } = options;
  
  const query = { recipientId: userId };
  if (unreadOnly) {
    query.isRead = false;
  }
  
  // Limit results and use .lean() for faster plain-object output
  return await Notification.find(query)
    .sort({ createdAt: -1 })
    .limit(limit)
    .lean()
    .exec();
}

async function markNotificationAsRead(notificationId, userId) {
  const notification = await Notification.findOne({
    _id: notificationId,
    recipientId: userId
  }).exec();
  
  if (!notification) {
    throw new Error('Notification not found');
  }
  
  notification.isRead = true;
  notification.readAt = new Date();
  
  return await notification.save();
}

async function markAllNotificationsAsRead(userId) {
  const result = await Notification.updateMany(
    { recipientId: userId, isRead: false },
    { isRead: true, readAt: new Date() }
  );
  
  return result.nModified;
}

const getClientPushUrl = (relatedEntity, explicitPushUrl) => {
  if (explicitPushUrl) return explicitPushUrl;
  const entityId = relatedEntity?.entityId?.toString();
  switch (relatedEntity?.entityType) {
    case ENTITY_TYPES.TASK: return entityId ? `/tasks/${entityId}` : '/tasks';
    case ENTITY_TYPES.TICKET: return '/tickets';
    case ENTITY_TYPES.WALLET:
    case ENTITY_TYPES.RECHARGE_REQUEST: return '/wallet';
    case ENTITY_TYPES.NOTICE: return '/dashboard';
    case ENTITY_TYPES.ORDER: return '/orders';
    case ENTITY_TYPES.SUBSCRIPTION: return '/wallet?scrollToSubscription=true';
    case ENTITY_TYPES.PLAN: return entityId ? `/plans/${entityId}` : '/plans';
    case ENTITY_TYPES.AI_DRAFT: return entityId ? `/ai-inbox?draftId=${entityId}` : '/ai-inbox';
    default: return '/notifications';
  }
};

async function createNotification(notificationData) {
  const {
    notifyByEmail = false,
    notifyByPush = false,
    pushUrl,
    customEmailSubject,
    customEmailBody,
    // Email-only options: never persisted on the Notification document.
    // `emailData` carries structured order/plan/payment values for the
    // template and `emailIdempotencyKey` lets the provider deduplicate a
    // retried send. Recipient resolution stays exactly as it is for every
    // other notification: the recipient account's own address.
    emailData,
    emailIdempotencyKey,
    ...notifData
  } = notificationData;
  
  // Create notification in database (without delivery-only fields — they don't belong in DB)
  const notification = await Notification.create(notifData);
  
  // Log email trigger decision
  console.log(`[NOTIF] Created notification: ${notifData.type || 'GENERAL'} | notifyByEmail: ${notifyByEmail}`);
  
  // Trigger email if requested (async, non-blocking)
  if (notifyByEmail && notifData.recipientId) {
    console.log(`[NOTIF EMAIL] Email trigger requested for ${notifData.type} to recipient ${notifData.recipientId}`);
    // Pass custom email overrides through to the email handler
    triggerNotificationEmail({
      ...notifData,
      customEmailSubject,
      customEmailBody,
      emailData,
      emailIdempotencyKey,
    }).catch(err => {
      console.error('[NOTIF EMAIL] Error sending email (non-fatal):', err.message);
    });
  } else if (notifyByEmail && !notifData.recipientId) {
    console.log('[NOTIF EMAIL] Email requested but no recipientId provided - skipping');
  }

  // Opt-in only: existing call sites choose push delivery explicitly, preventing
  // duplicates for flows that already call pushNotificationService themselves.
  if (notifyByPush && notifData.recipientId) {
    const relatedEntity = notifData.relatedEntity || {};
    pushNotificationService.sendToUser(
      notifData.recipientId.toString(),
      { title: notifData.title, body: notifData.message },
      {
        type: notifData.type || 'notification',
        entityType: relatedEntity.entityType || '',
        entityId: relatedEntity.entityId?.toString() || '',
        url: getClientPushUrl(relatedEntity, pushUrl),
      }
    ).catch((err) => {
      console.error('[NOTIF PUSH] Error sending push (non-fatal):', err.message);
    });
  }
  
  return notification;
}

// Async email trigger helper
async function triggerNotificationEmail(notifData) {
  console.log('[NOTIF EMAIL] ====== EMAIL TRIGGER START ======');
  console.log('[NOTIF EMAIL] Type:', notifData.type);
  console.log('[NOTIF EMAIL] RecipientId:', notifData.recipientId);
  
  try {
    // Check if email is configured first
    if (!emailService.isConfigured()) {
      console.log('[NOTIF EMAIL] Resend not configured - skipping email');
      return;
    }
    
    // Fetch recipient account
    const user = await User.findById(notifData.recipientId).select('email identifier role').exec();
    const type = notifData.type || 'GENERAL';
    const recipientRole = String(user?.role || '').toUpperCase();
    const isAdminRecipient = recipientRole === 'ADMIN' || recipientRole === 'MAIN_ADMIN';
    const isAdminFacing = ADMIN_NOTIFICATION_TYPES.has(type) || isAdminRecipient;

    // Every Admin-facing email goes to the central Admin inbox. Client-facing
    // notifications keep the client account's email, else its identifier.
    const recipientEmail = isAdminFacing
      ? emailService.getAdminNotificationEmail()
      : (user ? (user.email || user.identifier) : null);

    console.log('[NOTIF EMAIL] Recipient email resolved:', recipientEmail || '(none)');

    if (!emailService.isValidEmail(recipientEmail)) {
      console.error('[NOTIF EMAIL] SKIPPED - no deliverable recipient', {
        type: notifData.type,
        recipientId: String(notifData.recipientId),
        userFound: !!user,
        resolvedValue: recipientEmail || null,
      });
      return;
    }
    
    // Build email based on notification type
    const dashboardUrl = process.env.CLIENT_URL || 'https://goviralads.com';
    const adminDashboardUrl = process.env.ADMIN_URL || 'https://admin.goviralads.com';

    // Structured template data (order/plan/payment details) and the provider
    // idempotency key. `deliveryResult` is only set where a template surfaces
    // the provider's response, so delivery is never assumed from a call alone.
    const emailData = notifData.emailData || {};
    const emailIdempotencyKey = notifData.emailIdempotencyKey || null;
    const sendOptions = emailIdempotencyKey ? { idempotencyKey: emailIdempotencyKey } : undefined;
    let deliveryResult = null;
    
    // Use specific templates for known types
    if (type === NOTIFICATION_TYPES.RECHARGE_REQUEST_SUBMITTED) {
      // Admin email for recharge request
      console.log('[NOTIF EMAIL] Sending RECHARGE_REQUEST_SUBMITTED email to admin:', recipientEmail);
      // The CTA opens the same destination as the in-app notification: Wallet
      // Management on its Recharge Requests tab, with the request preselected.
      const rechargeRequestId = notifData.relatedEntity?.entityId;
      const rechargeRequestsUrl = `${adminDashboardUrl}/wallet?tab=rechargeRequests${rechargeRequestId ? `&requestId=${rechargeRequestId}` : ''}`;
      await emailService.send({
        to: recipientEmail,
        subject: `💰 New Recharge Request - Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 500px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, #f59e0b, #d97706); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">💰 New Recharge Request</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">${notifData.title || 'New Recharge Request'}</h2>
                <p style="color: #475569; font-size: 15px; line-height: 1.6; margin: 0 0 24px;">${notifData.message || 'A client has submitted a recharge request.'}</p>
                <a href="${rechargeRequestsUrl}" style="display: inline-block; padding: 16px 40px; background: linear-gradient(135deg, #f59e0b, #d97706); color: #fff; text-decoration: none; border-radius: 12px; font-weight: 700; font-size: 16px; box-shadow: 0 4px 12px rgba(245,158,11,0.3);">
                  📋 View Requests
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads Admin</p>
              </div>
            </div>
          </body>
          </html>
        `
      });
    } else if (type === NOTIFICATION_TYPES.TASK_PURCHASED) {
      // Admin email for task purchase
      console.log('[NOTIF EMAIL] Sending TASK_PURCHASED email to admin:', recipientEmail);
      await emailService.send({
        to: recipientEmail,
        subject: `🛒 New Task Purchased - Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 500px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, #8b5cf6, #7c3aed); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">🛒 New Task Purchased</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">${notifData.title || 'New Task Purchased'}</h2>
                <p style="color: #475569; font-size: 15px; line-height: 1.6; margin: 0 0 24px;">${notifData.message || 'A client has purchased a new task.'}</p>
                <a href="${adminDashboardUrl}/tasks" style="display: inline-block; padding: 16px 40px; background: linear-gradient(135deg, #8b5cf6, #7c3aed); color: #fff; text-decoration: none; border-radius: 12px; font-weight: 700; font-size: 16px; box-shadow: 0 4px 12px rgba(139,92,246,0.3);">
                  📋 View Tasks
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads Admin</p>
              </div>
            </div>
          </body>
          </html>
        `
      });
    } else if (type === NOTIFICATION_TYPES.RECHARGE_APPROVED || type === NOTIFICATION_TYPES.RECHARGE_REJECTED) {
      deliveryResult = await emailService.sendWalletUpdate(recipientEmail, {
        amount: type === NOTIFICATION_TYPES.RECHARGE_APPROVED ? '+' : '-',
        description: notifData.message || notifData.title,
        newBalance: 'Check dashboard',
        dashboardUrl
      });
    } else if (type === NOTIFICATION_TYPES.TASK_APPROVED || type === NOTIFICATION_TYPES.TASK_CREATED) {
      deliveryResult = await emailService.sendNewTask(recipientEmail, {
        taskTitle: notifData.title,
        description: notifData.message,
        taskUrl: dashboardUrl + '/tasks'
      });
    } else if (type === NOTIFICATION_TYPES.NEW_NOTICE) {
      deliveryResult = await emailService.sendNewNotice(recipientEmail, {
        type: 'UPDATE',
        title: notifData.title,
        content: notifData.message,
        dashboardUrl
      });
    } else if (type === NOTIFICATION_TYPES.NEW_ORDER) {
      // Admin email for a recorded UPI plan-order payment attempt. The in-app
      // notification and the push are created by createNotification; this email
      // is the durable record that links straight to the exact queue entry.
      // The caller supplies an idempotency key, so a retried event is accepted
      // by the provider once.
      const adminOrderUrl = emailData.adminOrderUrl
        || (emailData.orderId ? `/wallet?tab=planRequests&orderId=${emailData.orderId}` : '/wallet?tab=planRequests');
      const details = [
        ['Client', emailData.clientName || ''],
        ['Plan', emailData.planNames || ''],
        ['Order ID', emailData.orderNumber || ''],
        ['Amount', emailData.amount === undefined || emailData.amount === null ? '' : `₹${emailData.amount}`],
        ['Payment reference', emailData.paymentReference || ''],
        ['Attempted at', emailData.attemptedAt || ''],
      ].filter(([, value]) => value !== '');

      console.log('[NOTIF EMAIL] Sending NEW_ORDER email to admin:', recipientEmail);

      deliveryResult = await emailService.send({
        to: recipientEmail,
        subject: `⚠️ UPI Plan Order needs verification${emailData.orderNumber ? ` – ${emailData.orderNumber}` : ''}`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 520px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, #f59e0b, #d97706); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 23px;">⚠️ UPI Plan Order</h1>
                <p style="color: #fef3c7; margin: 8px 0 0; font-size: 13px;">Verification required before approval</p>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">New plan payment attempt recorded</h2>
                <p style="color: #475569; font-size: 14px; line-height: 1.6; margin: 0 0 20px;">A client recorded a UPI plan payment attempt. No credits were deducted and no tasks exist yet. Verify the bank credit, then approve or reject the order.</p>
                <div style="background: #f8fafc; border-radius: 12px; padding: 20px; margin: 0 0 24px;">
                  ${details.map(([label, value]) => `<div style="display: flex; justify-content: space-between; gap: 16px; padding: 6px 0; font-size: 13px;"><span style="color: #94a3b8;">${label}</span><span style="color: #1e293b; font-weight: 600; text-align: right;">${escapeHtml(String(value))}</span></div>`).join('')}
                </div>
                <a href="${adminDashboardUrl}${adminOrderUrl}" style="display: inline-block; padding: 14px 32px; background: linear-gradient(135deg, #f59e0b, #d97706); color: #fff; text-decoration: none; border-radius: 12px; font-weight: 700; font-size: 14px;">
                  Review Plan Request
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads Admin</p>
              </div>
            </div>
          </body>
          </html>
        `
      }, sendOptions);
    } else if (type === NOTIFICATION_TYPES.ORDER_APPROVED || type === NOTIFICATION_TYPES.ORDER_REJECTED) {
      // Order decision emails are payment-method aware. A wallet credit
      // deduction is never described as a UPI payment, and a UPI rejection
      // never claims a refund that was not actually issued.
      const isApproved = type === NOTIFICATION_TYPES.ORDER_APPROVED;
      const isUpi = emailData.paymentMethod === 'UPI';
      const orderNumber = emailData.orderNumber || '';
      const planNames = emailData.planNames || '';
      const hasAmount = emailData.amount !== undefined && emailData.amount !== null && emailData.amount !== '';
      const amount = hasAmount ? Number(emailData.amount) : null;
      const amountLabel = hasAmount ? (isUpi ? `₹${amount}` : `${amount} credits`) : '';
      const subscriptionCredits = Number(emailData.subscriptionCredits) || 0;
      const walletCredits = Number(emailData.walletCredits) || 0;
      const icon = isApproved ? '✅' : '❌';
      const gradient = isApproved ? '#22c55e, #16a34a' : '#ef4444, #dc2626';
      // Approval emails carry the exact generated task: the CTA opens that task
      // with its chat already open, where the client submits the content.
      const taskUrl = isApproved ? (emailData.taskUrl || notifData.taskUrl || null) : null;

      const emailTitle = isApproved
        ? (isUpi ? 'Payment Successfully Received' : 'Your Plan Has Been Approved')
        : 'Order Rejected';
      const headline = isApproved
        ? (isUpi ? 'Your Plan Has Been Approved' : 'Credits Deducted Successfully')
        : 'Order Rejected';

      let bodyText;
      if (isApproved && isUpi) {
        bodyText = `Payment Successfully Received. Your Plan Has Been Approved${planNames ? `: ${planNames}` : ''}.${orderNumber ? ` Order ${orderNumber}.` : ''}${amountLabel ? ` Amount received: ${amountLabel}.` : ''}`;
        if (taskUrl) bodyText += ' Open your task to share the required links, instructions or files through the task chat.';
      } else if (isApproved) {
        const deductedLabel = amountLabel ? `${amountLabel} have` : 'The required credits have';
        const splitLabel = subscriptionCredits > 0 && walletCredits > 0
          ? ` (${subscriptionCredits} subscription credits + ${walletCredits} wallet credits)`
          : '';
        bodyText = `Your Plan Has Been Approved${planNames ? `: ${planNames}` : ''}.${orderNumber ? ` Order ${orderNumber}.` : ''} ${deductedLabel} been deducted successfully from your wallet${splitLabel}. No UPI payment was involved.`;
        if (taskUrl) bodyText += ' Open your task to share the required links, instructions or files through the task chat.';
      } else if (isUpi) {
        bodyText = `Your order${orderNumber ? ` ${orderNumber}` : ''}${planNames ? ` for ${planNames}` : ''} was rejected. No credits were deducted for this order, so no wallet refund applies. No refund has been issued automatically; if you believe a payment was debited from your bank account, please contact support.`;
      } else if (emailData.requiresManualAdjustment === true) {
        // No automatic refund was written for this rejection. The email must
        // never imply otherwise: an admin must verify the amount and source
        // before any adjustment is made.
        const manualReason = emailData.manualAdjustmentReason === 'SPLIT_INCONSISTENT'
          ? 'the recorded credit split does not match the order total'
          : 'the original credit split was not fully recorded';
        bodyText = `Your order${orderNumber ? ` ${orderNumber}` : ''}${planNames ? ` for ${planNames}` : ''} was rejected. No credits have been refunded yet: ${manualReason}, so this refund requires manual review and adjustment by our team.`;
      } else if (amount === 0 && subscriptionCredits === 0 && walletCredits === 0) {
        // A recorded 0/0 (or any zero-deduction) order owes nothing: never say
        // that 0 credits were "returned".
        bodyText = `Your order${orderNumber ? ` ${orderNumber}` : ''}${planNames ? ` for ${planNames}` : ''} was rejected. No credits were deducted for this order, so no refund was issued.`;
      } else if (emailData.refundCompleted === true && (subscriptionCredits > 0 || walletCredits > 0)) {
        bodyText = `Your order${orderNumber ? ` ${orderNumber}` : ''}${planNames ? ` for ${planNames}` : ''} was rejected. ${subscriptionCredits} subscription credits and ${walletCredits} wallet credits have been returned to their original sources.`;
      } else {
        bodyText = `Your order${orderNumber ? ` ${orderNumber}` : ''}${planNames ? ` for ${planNames}` : ''} was rejected. No automatic refund is confirmed. Manual review is required before any credit adjustment.`;
      }

      const details = [
        ['Plan', planNames],
        ['Order ID', orderNumber],
        ['Amount', amountLabel],
        ['Payment method', isUpi ? 'UPI (verified)' : 'Wallet credits'],
      ].filter(([, value]) => value !== '');

      console.log('[NOTIF EMAIL] Sending ORDER email:', { type, to: recipientEmail, paymentMethod: isUpi ? 'UPI' : 'WALLET' });

      deliveryResult = await emailService.send({
        to: recipientEmail,
        subject: `${icon} ${emailTitle} - Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 520px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, ${gradient}); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">${emailTitle} ${icon}</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">${headline}</h2>
                <p style="color: #475569; font-size: 14px; line-height: 1.6; margin: 0 0 20px;">${bodyText}</p>
                ${details.length ? `<div style="background: #f8fafc; border-radius: 12px; padding: 20px; margin: 0 0 24px;">
                  ${details.map(([label, value]) => `<div style="display: flex; justify-content: space-between; gap: 16px; padding: 6px 0; font-size: 13px;"><span style="color: #94a3b8;">${label}</span><span style="color: #1e293b; font-weight: 600; text-align: right;">${escapeHtml(String(value))}</span></div>`).join('')}
                </div>` : ''}
                <a href="${taskUrl ? `${dashboardUrl}${taskUrl}` : `${dashboardUrl}/orders`}" style="display: inline-block; padding: 14px 32px; background: ${isApproved ? '#22c55e' : '#6366f1'}; color: #fff; text-decoration: none; border-radius: 12px; font-weight: 600; font-size: 14px;">
                  ${taskUrl ? 'Open Task & Share Content' : 'View Orders'}
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads</p>
              </div>
            </div>
          </body>
          </html>
        `
      }, sendOptions);
    } else if (type === NOTIFICATION_TYPES.TASK_MESSAGE) {
      // Task discussion message email
      console.log('[NOTIF EMAIL] Sending TASK_MESSAGE email:', { to: recipientEmail, title: notifData.title });
      const taskUrl = notifData.taskUrl || (dashboardUrl + '/tasks');
      
      // Build messages preview HTML
      let messagesHtml = '';
      if (notifData.recentMessages && notifData.recentMessages.length > 0) {
        messagesHtml = `
          <div style="margin: 0 0 24px;">
            <p style="color: #64748b; font-size: 12px; font-weight: 600; margin: 0 0 12px; text-transform: uppercase; letter-spacing: 0.05em;">Recent Messages</p>
            ${notifData.recentMessages.map(m => `
              <div style="padding: 12px 16px; border-radius: 12px; margin-bottom: 8px; ${m.sender === 'CLIENT' ? 'background: #f0f9ff; border-left: 3px solid #3b82f6;' : 'background: #f5f3ff; border-left: 3px solid #6366f1;'}">
                <p style="font-size: 11px; color: ${m.sender === 'CLIENT' ? '#3b82f6' : '#6366f1'}; font-weight: 600; margin: 0 0 4px;">${m.sender === 'CLIENT' ? '👤 Client' : '🔧 Admin'}</p>
                <p style="color: #334155; font-size: 14px; line-height: 1.5; margin: 0;">${m.text}</p>
              </div>
            `).join('')}
          </div>
        `;
      }
      
      await emailService.send({
        to: recipientEmail,
        subject: `💬 New Message on Your Task - Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 500px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, #6366f1, #4f46e5); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">💬 New Message</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">${notifData.title || 'New Message'}</h2>
                ${messagesHtml}
                <a href="${taskUrl}" style="display: inline-block; padding: 16px 40px; background: linear-gradient(135deg, #6366f1, #4f46e5); color: #fff; text-decoration: none; border-radius: 12px; font-weight: 700; font-size: 16px; box-shadow: 0 4px 12px rgba(99,102,241,0.3);">
                  💬 Open Chat
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads</p>
              </div>
            </div>
          </body>
          </html>
        `
      });
    } else if (type === NOTIFICATION_TYPES.FINAL_DELIVERY_READY) {
      // Final delivery ready email
      console.log('[NOTIF EMAIL] Sending FINAL_DELIVERY_READY email:', { to: recipientEmail, title: notifData.title });
      const taskUrl = notifData.taskUrl || (dashboardUrl + '/tasks');
      
      await emailService.send({
        to: recipientEmail,
        subject: `📦 Delivery Ready! - Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 500px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, #10b981, #059669); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">📦 Delivery Ready!</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">${notifData.title || 'Your delivery is ready'}</h2>
                <p style="color: #475569; font-size: 15px; line-height: 1.6; margin: 0 0 24px;">${notifData.message || 'Your task has a delivery ready for download.'}</p>
                <a href="${taskUrl}" style="display: inline-block; padding: 16px 40px; background: linear-gradient(135deg, #10b981, #059669); color: #fff; text-decoration: none; border-radius: 12px; font-weight: 700; font-size: 16px; box-shadow: 0 4px 12px rgba(16,185,129,0.3);">
                  📥 View Task
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads</p>
              </div>
            </div>
          </body>
          </html>
        `
      });
    } else if (type === NOTIFICATION_TYPES.SUBSCRIPTION_EXPIRING) {
      // Subscription expiry reminder email to client
      console.log('[NOTIF EMAIL] Sending SUBSCRIPTION_EXPIRING email to client:', recipientEmail);
      deliveryResult = await emailService.send(emailService.buildSubscriptionReminder(recipientEmail, notifData));
    } else if (type === NOTIFICATION_TYPES.NOTICE_RESPONSE) {
      // Admin email for client response
      console.log('[NOTIF EMAIL] Sending NOTICE_RESPONSE email to admin:', recipientEmail);
      const responseDisplay = notifData.metadata?.response !== undefined ? String(notifData.metadata.response) : 'Response submitted';
      const noticeTitle = notifData.metadata?.noticeTitle || 'Notice';
      
      await emailService.send({
        to: recipientEmail,
        subject: `📝 Client Response Received - Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 500px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, #0ea5e9, #0284c7); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">📝 Client Response</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">${notifData.title || 'Client Response Received'}</h2>
                <div style="background: #f0f9ff; border-left: 4px solid #0ea5e9; border-radius: 8px; padding: 16px; margin: 0 0 24px;">
                  <p style="color: #64748b; font-size: 12px; font-weight: 600; margin: 0 0 8px; text-transform: uppercase;">Notice</p>
                  <p style="color: #1e293b; font-size: 14px; margin: 0 0 12px;">${noticeTitle}</p>
                  <p style="color: #64748b; font-size: 12px; font-weight: 600; margin: 0 0 8px; text-transform: uppercase;">Response</p>
                  <p style="color: #1e293b; font-size: 16px; font-weight: 700; margin: 0;">${responseDisplay}</p>
                </div>
                <a href="${adminDashboardUrl}/notices" style="display: inline-block; padding: 14px 32px; background: linear-gradient(135deg, #0ea5e9, #0284c7); color: #fff; text-decoration: none; border-radius: 12px; font-weight: 700; font-size: 15px; box-shadow: 0 4px 12px rgba(14,165,233,0.3);">
                  💼 View Responses
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads Admin</p>
              </div>
            </div>
          </body>
          </html>
        `
      });
} else if (type === NOTIFICATION_TYPES.SUBSCRIPTION_REQUEST_SUBMITTED) {
      // Admin email for new subscription request
      console.log('[NOTIF EMAIL] Sending SUBSCRIPTION_REQUEST_SUBMITTED email to admin:', recipientEmail);
      await emailService.send({
        to: recipientEmail,
        subject: `📋 New Subscription Request - Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 500px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, #8b5cf6, #7c3aed); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">📋 New Subscription Request</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">${notifData.title || 'New Subscription Request'}</h2>
                <p style="color: #475569; font-size: 15px; line-height: 1.6; margin: 0 0 24px;">${notifData.message || 'A client has submitted a subscription request.'}</p>
                <a href="${adminDashboardUrl}/subscription-requests" style="display: inline-block; padding: 16px 40px; background: linear-gradient(135deg, #8b5cf6, #7c3aed); color: #fff; text-decoration: none; border-radius: 12px; font-weight: 700; font-size: 16px; box-shadow: 0 4px 12px rgba(139,92,246,0.3);">
                  📋 View Requests
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads Admin</p>
              </div>
            </div>
          </body>
          </html>
        `
      });
} else if (type === NOTIFICATION_TYPES.SUBSCRIPTION_REQUEST_APPROVED || type === NOTIFICATION_TYPES.SUBSCRIPTION_REQUEST_REJECTED) {
      // Client email for subscription request decision
      const isApproved = type === NOTIFICATION_TYPES.SUBSCRIPTION_REQUEST_APPROVED;
      const icon = isApproved ? '✅' : '❌';
      const statusText = isApproved ? 'Approved' : 'Rejected';
      const gradient = isApproved ? '#22c55e, #16a34a' : '#ef4444, #dc2626';
      const bodyText = isApproved 
        ? 'Your subscription has been approved! Your credits have been added to your wallet.'
        : 'Unfortunately, your subscription request was rejected. Please check your dashboard for details.';
      
      console.log('[NOTIF EMAIL] Sending SUBSCRIPTION_REQUEST email:', { type, to: recipientEmail });
      
      await emailService.send({
        to: recipientEmail,
        subject: `${icon} Subscription ${statusText} - Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 500px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, ${gradient}); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">Subscription ${statusText} ${icon}</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">Subscription ${statusText}</h2>
                <p style="color: #475569; font-size: 14px; line-height: 1.6; margin: 0 0 24px;">${bodyText}</p>
                <a href="${dashboardUrl}/wallet" style="display: inline-block; padding: 14px 32px; background: ${isApproved ? '#22c55e' : '#6366f1'}; color: #fff; text-decoration: none; border-radius: 12px; font-weight: 600; font-size: 14px;">
                  View Wallet
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads</p>
              </div>
            </div>
          </body>
          </html>
        `
      });
} else if (type === NOTIFICATION_TYPES.ENABLE_NOTIFICATIONS_REMINDER) {
      // Client reminder to re-enable push notifications (sent by admin via
      // Profile dropdown → Client Notifications). Links straight into the
      // existing enable flow: /profile?enablePush=1
      const enableUrl = dashboardUrl + '/profile?enablePush=1';
      const safeTitle = escapeHtml(notifData.title || 'Turn On Notifications');
      const safeMessage = escapeHtml(notifData.message || 'Enable notifications to receive important updates.');
      await emailService.send({
        to: recipientEmail,
        subject: `🔔 Turn On Notifications - Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 500px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, #f59e0b, #d97706); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">🔔 Stay Updated</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">${safeTitle}</h2>
                <p style="color: #475569; font-size: 14px; line-height: 1.6; margin: 0 0 24px;">${safeMessage}</p>
                <a href="${enableUrl}" style="display: inline-block; padding: 16px 40px; background: linear-gradient(135deg, #f59e0b, #d97706); color: #fff; text-decoration: none; border-radius: 12px; font-weight: 700; font-size: 16px; box-shadow: 0 4px 12px rgba(245,158,11,0.3);">
                  Turn On Notifications
                </a>
                <p style="color: #94a3b8; font-size: 12px; line-height: 1.5; margin: 16px 0 0 0;">Your browser will ask for permission once — you stay in full control.</p>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads</p>
              </div>
            </div>
          </body>
          </html>
        `
      });
    } else {
      // Generic notification email
      await emailService.send({
        to: recipientEmail,
        subject: `New Notification from Go Viral Ads`,
        html: `
          <!DOCTYPE html>
          <html>
          <head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
          <body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #f8fafc; padding: 20px;">
            <div style="max-width: 500px; margin: 0 auto; background: #fff; border-radius: 16px; overflow: hidden; box-shadow: 0 4px 20px rgba(0,0,0,0.08);">
              <div style="background: linear-gradient(135deg, #22c55e 0%, #16a34a 100%); padding: 32px; text-align: center;">
                <h1 style="color: #fff; margin: 0; font-size: 24px;">New Notification</h1>
              </div>
              <div style="padding: 32px;">
                <h2 style="color: #1e293b; font-size: 18px; margin: 0 0 16px;">${notifData.title || 'Notification'}</h2>
                <p style="color: #475569; font-size: 14px; line-height: 1.6; margin: 0 0 24px;">${notifData.message || ''}</p>
                <a href="${dashboardUrl}" style="display: inline-block; padding: 14px 32px; background: #22c55e; color: #fff; text-decoration: none; border-radius: 12px; font-weight: 600; font-size: 14px;">
                  Go to Dashboard
                </a>
              </div>
              <div style="padding: 16px 32px; background: #f8fafc; text-align: center;">
                <p style="color: #94a3b8; font-size: 12px; margin: 0;">Go Viral Ads</p>
              </div>
            </div>
          </body>
          </html>
        `
      });
    }
    
    // Delivery is only reported when the provider actually accepted the send.
    // A missing result means this template does not surface one - it is never a
    // claim that the email was delivered.
    if (deliveryResult && deliveryResult.success === true) {
      console.log('[NOTIF EMAIL] Accepted by provider', {
        type,
        to: recipientEmail,
        messageId: deliveryResult.messageId || null,
      });
    } else if (deliveryResult) {
      console.error('[NOTIF EMAIL] NOT DELIVERED', {
        type,
        to: recipientEmail,
        reason: deliveryResult.reason || deliveryResult.error || 'unknown',
        code: deliveryResult.code || null,
      });
    } else {
      console.log('[NOTIF EMAIL] Provider result not surfaced by this template', { type, to: recipientEmail });
    }
  } catch (err) {
    console.error('[NOTIF EMAIL] Failed to send email:', { type: notifData.type, message: err.message });
  }
}

async function getUnreadCount(userId) {
  const count = await Notification.countDocuments({
    recipientId: userId,
    isRead: false
  }).exec();
  
  return count;
}

module.exports = {
  getNotificationsForUser,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  createNotification,
  getUnreadCount,
  NOTIFICATION_TYPES,
  ENTITY_TYPES,
};