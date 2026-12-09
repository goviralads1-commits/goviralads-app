/**
 * Account Deletion Service — CLIENT SELF-SERVICE DELETION
 *
 * Google Play requires apps that allow account creation to also let the user
 * delete their account and their data, from inside the app and from a public
 * web link. This service implements the data-handling half of that requirement.
 *
 * ---------------------------------------------------------------------------
 * HOW THIS DIFFERS FROM src/routes/adminClientData.js
 * ---------------------------------------------------------------------------
 * Account access and nonfinancial personal records are deleted separately from
 * protected purchase, payment, delivery and accounting evidence. Financial
 * references and issued invoice snapshots are preserved unchanged. Retained
 * records can contain identifying information; this is not complete erasure or
 * anonymization. Retention duration and legal holds require owner/CA review.
 * External media and backups are not erased by this service. Destructive Admin
 * reset routes are blocked pending a separately approved retention-safe design.
 *
 * ---------------------------------------------------------------------------
 * CROSS-CLIENT SAFETY
 * ---------------------------------------------------------------------------
 * Every function here takes an explicit `clientId` and every query is scoped to
 * that single id. The route layer only ever passes the authenticated caller's
 * own id (req.user.id) and accepts no id from the request body or URL, so a
 * client cannot delete another client's account or data.
 */

const mongoose = require('mongoose');

const User = require('../models/User');
const Wallet = require('../models/Wallet');
const { Order } = require('../models/Order');
const { Task } = require('../models/Task');
const Ticket = require('../models/Ticket');
const Notification = require('../models/Notification');
const DeviceToken = require('../models/DeviceToken');
const { ReminderLog } = require('../models/ReminderLog');
const UserSubscription = require('../models/UserSubscription');
const { SubscriptionRequest } = require('../models/SubscriptionRequest');
const { RechargeRequest } = require('../models/RechargeRequest');
const { Receipt } = require('../models/Receipt');
const { Invoice } = require('../models/Invoice');
const { ClientEmployeeAssignment } = require('../models/ClientEmployeeAssignment');
const Notice = require('../models/Notice');

/** Exact phrase the user must type to confirm an irreversible deletion. */
const DELETION_CONFIRMATION_PHRASE = 'DELETE MY ACCOUNT';

/**
 * Collections retained after deletion, and why. Surfaced by the preview
 * endpoint so the confirmation UI can state it plainly to the user.
 */
const RETENTION_RULES = Object.freeze([
  {
    record: 'Wallet balance and wallet transaction ledger',
    reason: 'Protected balance and accounting evidence, including prospective credit lots and allocations. Account access ends; balances and audit references are not rewritten.',
  },
  {
    record: 'Invoices',
    reason: 'Issued documents and their billing snapshots are preserved unchanged. They may still contain identifying information; retention and legal holds require review.',
  },
  {
    record: 'Receipts',
    reason: 'Protected payment evidence retained unchanged, including any identifying information already recorded.',
  },
  {
    record: 'Orders',
    reason: 'Purchase, scope, payment and refund audit history retained unchanged, including associated task records and content references.',
  },
  {
    record: 'Recharge requests',
    reason: 'Payment verification and attempt history retained unchanged; deleting an account is not a payment cancellation.',
  },
  {
    record: 'Subscription purchases and entitlements',
    reason: 'Approved purchases, request history and entitlement references are preserved for payment, allocation and refund audit review.',
  },
  {
    record: 'Staff commission and earnings accounting',
    reason: 'Employee payroll and business accounting record. Never modified by a client deletion.',
  },
]);

function sessionOptions(session) {
  return session ? { session } : {};
}

/** Attach a session to a query only when one was supplied. */
function withSession(query, session) {
  return session ? query.session(session) : query;
}

/**
 * Read-only preview of exactly what a self-deletion would do.
 * Used by the confirmation screen before anything is destroyed.
 *
 * @param {string|mongoose.Types.ObjectId} clientId
 * @returns {Promise<object>}
 */
async function previewSelfDeletion(clientId) {
  const user = await User.findById(clientId).exec();
  if (!user) {
    const err = new Error('Account not found');
    err.status = 404;
    throw err;
  }
  if (user.role !== 'CLIENT') {
    const err = new Error('Only CLIENT accounts can be deleted through this flow');
    err.status = 403;
    throw err;
  }

  const wallets = await Wallet.find({ clientId }, '_id').lean().exec();
  const walletIds = wallets.map((w) => w._id);
  const subscriptions = await UserSubscription.find({ userId: clientId }, '_id').lean().exec();
  const subscriptionIds = subscriptions.map((s) => s._id);

  const [
    deviceTokens, notifications, tickets, clientTasks, assignments,
    subscriptionRequests, userSubscriptions, orders, invoices, receipts,
    rechargeRequests, walletsCount,
  ] = await Promise.all([
    DeviceToken.countDocuments({ userId: clientId }),
    Notification.countDocuments({ recipientId: clientId }),
    Ticket.countDocuments({ clientId }),
    // Marketplace plans (isListedInPlans) are shared catalogue data, never client-owned.
    Task.countDocuments({ clientId, isListedInPlans: { $ne: true } }),
    ClientEmployeeAssignment.countDocuments({ clientId }),
    SubscriptionRequest.countDocuments({ clientId }),
    UserSubscription.countDocuments({ userId: clientId }),
    Order.countDocuments({ clientId }),
    Invoice.countDocuments({ clientId }),
    Receipt.countDocuments({ clientId }),
    RechargeRequest.countDocuments({ clientId }),
    Wallet.countDocuments({ clientId }),
  ]);

  const reminderFilter = subscriptionIds.length
    ? { $or: [{ recipientId: clientId }, { subscriptionId: { $in: subscriptionIds } }] }
    : { recipientId: clientId };
  const reminderLogs = await ReminderLog.countDocuments(reminderFilter);

  const walletTransactions = walletIds.length
    ? await mongoose.connection.db
        .collection('wallettransactions')
        .countDocuments({ walletId: { $in: walletIds } })
    : 0;

  const wallet = wallets.length
    ? await Wallet.findOne({ clientId }, 'walletCredits subscriptionCredits').lean().exec()
    : null;

  return {
    identifier: user.identifier,
    remainingWalletCredits: wallet ? (wallet.walletCredits || 0) : 0,
    willErase: {
      account: 1,
      deviceTokens,
      notifications,
      reminderLogs,
      tickets,
      assignments,
    },
    willRedact: {
      noticeReferences: true,
    },
    willRetainProtected: {
      clientTasks,
      subscriptionRequests,
      userSubscriptions,
      wallets: walletsCount,
      walletTransactions,
      orders,
      invoices,
      receipts,
      rechargeRequests,
    },
    retentionRules: RETENTION_RULES,
    confirmationPhrase: DELETION_CONFIRMATION_PHRASE,
  };
}

/**
 * Execute the deletion cascade for ONE client.
 *
 * The User document is erased LAST so that, if anything earlier fails, the
 * account still exists and the user can retry.
 *
 * @param {string|mongoose.Types.ObjectId} clientId
 * @param {object} [options]
 * @param {object|null} [options.session] MongoDB transaction session
 * @returns {Promise<object>} summary of deleted / redacted / retained counts
 */
async function deleteClientAccount(clientId, { session = null } = {}) {
  const user = await withSession(User.findById(clientId), session).exec();
  if (!user) {
    const err = new Error('Account not found');
    err.status = 404;
    throw err;
  }
  if (user.role !== 'CLIENT') {
    const err = new Error('Only CLIENT accounts can be deleted through this flow');
    err.status = 403;
    throw err;
  }
  if (user.isDeleted) {
    const err = new Error('Account is already deleted');
    err.status = 409;
    throw err;
  }

  if (!session?.inTransaction?.()) throw new Error('Account deletion requires an active transaction');
  const s = sessionOptions(session);
  const summary = { erased: {}, redacted: {}, retained: {} };

  const wallets = await withSession(Wallet.find({ clientId }, '_id'), session).lean().exec();
  const walletIds = wallets.map((w) => w._id);
  const subscriptions = await withSession(
    UserSubscription.find({ userId: clientId }, '_id'),
    session
  ).lean().exec();
  const subscriptionIds = subscriptions.map((x) => x._id);

  // Pending scheduled reminder deliveries for this client are cancelled first.
  // Best effort: a failure here must never block the deletion itself.
  try {
    const reminderDelivery = require('./reminderDeliveryService');
    if (typeof reminderDelivery.cancelClientDeliveries === 'function') {
      await reminderDelivery.cancelClientDeliveries([clientId], session);
      summary.erased.scheduledReminders = 'cancelled';
    }
  } catch (err) {
    summary.erased.scheduledReminders = `skipped: ${err.message}`;
  }

  // ---- 1. Personal data with no accounting value: ERASE ----
  summary.erased.deviceTokens =
    (await withSession(DeviceToken.deleteMany({ userId: clientId }), session).exec()).deletedCount || 0;
  summary.erased.notifications =
    (await withSession(Notification.deleteMany({ recipientId: clientId }), session).exec()).deletedCount || 0;

  const reminderFilter = subscriptionIds.length
    ? { $or: [{ recipientId: clientId }, { subscriptionId: { $in: subscriptionIds } }] }
    : { recipientId: clientId };
  summary.erased.reminderLogs =
    (await withSession(ReminderLog.deleteMany(reminderFilter), session).exec()).deletedCount || 0;

  summary.erased.assignments =
    (await withSession(ClientEmployeeAssignment.deleteMany({ clientId }), session).exec()).deletedCount || 0;

  // Support tickets hold the client's own messages and attachments.
  summary.erased.tickets =
    (await withSession(Ticket.deleteMany({ clientId }), session).exec()).deletedCount || 0;

  // Task/source/refund references and issued invoices are protected unchanged.
  // A separate reviewed process must decide content/media erasure boundaries.

  // Notices are shared broadcasts and are never deleted, but the deleted
  // client's embedded references are pulled out of them.
  try {
    const noticeResult = await withSession(
      Notice.updateMany(
        {
          $or: [
            { 'responses.clientId': clientId },
            { viewedBy: clientId },
            { targetClients: clientId },
          ],
        },
        {
          $pull: {
            responses: { clientId },
            viewedBy: clientId,
            targetClients: clientId,
          },
        }
      ),
      session
    ).exec();
    summary.redacted.notices = noticeResult.modifiedCount || 0;
  } catch (err) {
    summary.redacted.notices = `skipped: ${err.message}`;
  }

  // ---- 3. Protected financial and audit records: RETAIN unchanged ----
  summary.retained.clientTasks = await Task.countDocuments({ clientId, isListedInPlans: { $ne: true } }, s);
  summary.retained.subscriptionRequests = await SubscriptionRequest.countDocuments({ clientId }, s);
  summary.retained.userSubscriptions = await UserSubscription.countDocuments({ userId: clientId }, s);
  summary.retained.orders = await Order.countDocuments({ clientId }, s);
  summary.retained.invoices = await Invoice.countDocuments({ clientId }, s);
  summary.retained.receipts = await Receipt.countDocuments({ clientId }, s);
  summary.retained.rechargeRequests = await RechargeRequest.countDocuments({ clientId }, s);
  summary.retained.wallets = await Wallet.countDocuments({ clientId }, s);
  summary.retained.walletTransactions = walletIds.length
    ? await mongoose.connection.db
        .collection('wallettransactions')
        .countDocuments({ walletId: { $in: walletIds } }, s)
    : 0;

  // ---- 4. The account itself: ERASE LAST ----
  // Authentication rejects tokens whose User no longer exists. Stable financial
  // references survive; deleting User does not anonymize embedded snapshots.
  const deleted = await withSession(
    User.deleteOne({ _id: clientId, role: 'CLIENT' }),
    session
  ).exec();
  summary.erased.account = deleted.deletedCount || 0;

  if (!summary.erased.account) {
    const err = new Error('Account could not be erased');
    err.status = 500;
    throw err;
  }

  return summary;
}

module.exports = {
  DELETION_CONFIRMATION_PHRASE,
  RETENTION_RULES,
  previewSelfDeletion,
  deleteClientAccount,
};
