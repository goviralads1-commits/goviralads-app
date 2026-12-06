'use strict';

// ============================================================================
// PAYMENT COMMISSION SERVICE — client-level commission on money actually
// received. This EXTENDS the existing commission infrastructure:
//
//   * percentages come from the USER-LEVEL assignment configured in
//     Admin → Users → Edit User (User.commissionRecipients, keyed by User._id),
//   * clients with no user-level assignment keep the existing Employee-based
//     client team (getClientTeamAssignedUsers) so current payouts do not stop,
//   * the two financial records are written by the existing shared writer
//     (createCommissionWithLedger -> CommissionLog + EarningsLedger),
//   * nothing about the plan-level credit-consumption commission is changed.
//
// The commission base is ALWAYS the verified INR amount paid. Credits granted
// (including bonus/promotional credits) are never used as the base.
//
// Credit spending is never a trigger here: this module is only called from the
// three successful-payment events (wallet recharge approval, credit plan
// approval, direct UPI plan order approval).
// ============================================================================

const {
  PAYMENT_COMMISSION_SOURCE,
  PAYMENT_COMMISSION_LABELS,
} = require('../config/paymentCommission');
const { getClientTeamAssignedUsers } = require('./taskService');
const { createCommissionWithLedger } = require('./commissionService');
const User = require('../models/User');

const ORDER_STATUS_APPROVED = 'APPROVED';
const ORDER_PAYMENT_METHOD_UPI = 'UPI';
const ORDER_PAYMENT_STATUS_PAID = 'PAID';
const PAYMENT_VERIFIED_STATUS = 'APPROVED';

// Deduplicate the client's assigned users and drop anyone without a payable
// percentage. A user holding two roles keeps ONE percentage (the first ACTIVE
// assignment) so the same person is never credited twice for one payment.
function normalizeRecipients(recipients = []) {
  const byUser = new Map();
  for (const recipient of recipients) {
    if (!recipient || !recipient.userId) continue;
    const percentage = Number(recipient.percentage);
    if (!Number.isFinite(percentage) || percentage <= 0) continue;
    const key = String(recipient.userId);
    if (!byUser.has(key)) {
      byUser.set(key, { userId: recipient.userId, percentage });
    }
  }
  return [...byUser.values()];
}

// Pure split calculation (no I/O) so it is directly testable.
// - Rounds each share with the existing ledger convention (Math.round).
// - Caps the running total at the commissionable amount, so rounding or a
//   misconfigured total above 100% can never distribute more than the money
//   actually received.
function computePaymentCommissionShares(baseAmount, recipients = []) {
  const base = Number(baseAmount);
  if (!Number.isFinite(base) || base <= 0) {
    return { base: 0, entries: [], total: 0 };
  }

  const eligible = normalizeRecipients(recipients);
  const entries = [];
  let remaining = base;

  for (const recipient of eligible) {
    if (remaining <= 0) break;
    let amount = Math.round((base * recipient.percentage) / 100);
    if (amount > remaining) amount = remaining;
    if (amount <= 0) continue;
    entries.push({ userId: recipient.userId, percentage: recipient.percentage, amount });
    remaining -= amount;
  }

  const total = entries.reduce((sum, entry) => sum + entry.amount, 0);
  return { base, entries, total };
}

// User-level recipients configured in Admin → Users. Only ACTIVE CLIENT users
// are payable and the paying client is never their own recipient. Returns []
// when nothing is configured (or when every configured recipient has become
// ineligible), in which case the caller falls back to the existing team.
async function resolveUserLevelRecipients(clientId) {
  const client = await User.findById(clientId).select('commissionRecipients').lean();
  const configured = normalizeRecipients(
    (client?.commissionRecipients || [])
      .map((recipient) => ({ userId: recipient.userId, percentage: recipient.percentage }))
      .filter((recipient) => recipient.userId && String(recipient.userId) !== String(clientId))
  );
  if (configured.length === 0) return [];

  const eligible = await User.find({
    _id: { $in: configured.map((recipient) => recipient.userId) },
    role: 'CLIENT',
    status: 'ACTIVE',
    isDeleted: { $ne: true },
  }).select('_id').lean();
  const eligibleIds = new Set(eligible.map((user) => String(user._id)));

  return configured.filter((recipient) => eligibleIds.has(String(recipient.userId)));
}

// Resolve the client's payment-commission recipients. The Users-section
// assignment is authoritative; the existing client team is only a fallback for
// clients that have not been configured there yet.
async function resolveClientCommissionRecipients(clientId) {
  if (!clientId) return [];

  const userLevelRecipients = await resolveUserLevelRecipients(clientId);
  if (userLevelRecipients.length > 0) return userLevelRecipients;

  const recipients = await getClientTeamAssignedUsers(clientId);
  return normalizeRecipients(recipients)
    .filter((recipient) => String(recipient.userId) !== String(clientId));
}

// ---------------------------------------------------------------------------
// SUCCESSFUL-PAYMENT EVENTS
// Each resolver returns null unless the payment has been FINALLY verified.
// Request/order creation and "payment received" claims are never enough.
// ---------------------------------------------------------------------------

// Wallet recharge request — approved by the main admin after bank verification.
function resolveApprovedRechargeCommission(request) {
  if (!request || request.status !== PAYMENT_VERIFIED_STATUS) return null;
  const baseAmount = Number(request.amount);
  if (!Number.isFinite(baseAmount) || baseAmount <= 0) return null;
  return {
    clientId: request.clientId,
    baseAmount,
    sourcePaymentType: PAYMENT_COMMISSION_SOURCE.CREDITS_RECHARGE,
    sourcePaymentId: request._id,
    sourceLabel: PAYMENT_COMMISSION_LABELS[PAYMENT_COMMISSION_SOURCE.CREDITS_RECHARGE],
    reference: request.paymentReference || request.reference || null,
    creditsGranted: baseAmount,
  };
}

// Credit plan (recharge pack) request — approved after payment verification.
// The plan may grant MORE credits than the money paid (bonus credits); the
// base is the money actually paid (finalPrice after any discount coupon).
function resolveApprovedCreditPlanCommission(request) {
  if (!request || request.status !== PAYMENT_VERIFIED_STATUS) return null;
  const baseAmount = Number(request.finalPrice);
  if (!Number.isFinite(baseAmount) || baseAmount <= 0) return null;
  const totalCredits = Number(request.totalCredits);
  return {
    clientId: request.clientId,
    baseAmount,
    sourcePaymentType: PAYMENT_COMMISSION_SOURCE.CREDITS_PLAN,
    sourcePaymentId: request._id,
    sourceLabel: PAYMENT_COMMISSION_LABELS[PAYMENT_COMMISSION_SOURCE.CREDITS_PLAN],
    reference: request.planName || null,
    creditsGranted: Number.isFinite(totalCredits) ? totalCredits : null,
  };
}

// Plan order paid directly by UPI — approving it IS the bank-receipt
// verification (the handler moves paymentStatus to PAID and the order to
// APPROVED). WALLET/subscription-credit orders never qualify, and a pending
// or rejected order never qualifies.
function resolveApprovedUpiOrderCommission(order) {
  if (!order) return null;
  if (order.paymentMethod !== ORDER_PAYMENT_METHOD_UPI) return null;
  if (order.paymentStatus !== ORDER_PAYMENT_STATUS_PAID) return null;
  if (order.orderStatus !== ORDER_STATUS_APPROVED) return null;
  const baseAmount = Number(order.totalAmount);
  if (!Number.isFinite(baseAmount) || baseAmount <= 0) return null;
  return {
    clientId: order.clientId,
    baseAmount,
    sourcePaymentType: PAYMENT_COMMISSION_SOURCE.UPI_PLAN_ORDER,
    sourcePaymentId: order._id,
    sourceLabel: PAYMENT_COMMISSION_LABELS[PAYMENT_COMMISSION_SOURCE.UPI_PLAN_ORDER],
    reference: order.orderId || null,
    creditsGranted: null,
  };
}

// Build the audit note stored on every ledger entry of one payment.
function buildPaymentCommissionNote({ sourceLabel, baseAmount, reference, creditsGranted }) {
  const parts = [`${sourceLabel} \u2014 \u20b9${baseAmount} verified payment`];
  if (reference) parts.push(`Ref: ${reference}`);
  // Only mention a credit grant when there actually is one (a direct UPI plan
  // order grants no credits, and Number(null) would read as 0).
  const hasCreditsGranted = creditsGranted !== null && creditsGranted !== undefined && creditsGranted !== '';
  if (hasCreditsGranted && Number.isFinite(Number(creditsGranted))) {
    parts.push(`${Number(creditsGranted)} credits granted; commission base is the amount paid`);
  }
  return parts.join(' \u2014 ');
}

// Distribute one verified payment across the client's assigned users.
// Idempotent: repeated approvals/retries for the same sourcePaymentId can never
// create a second commission (enforced again by unique indexes).
async function distributePaymentCommission({
  clientId,
  baseAmount,
  sourcePaymentType,
  sourcePaymentId,
  sourceLabel,
  reference = null,
  creditsGranted = null,
  createdByAdminId = null,
}) {
  const base = Number(baseAmount);
  if (!clientId || !sourcePaymentId || !Number.isFinite(base) || base <= 0) {
    return { distributed: false, reason: 'INVALID_PAYMENT', base: 0, entries: [] };
  }

  const recipients = await resolveClientCommissionRecipients(clientId);
  if (recipients.length === 0) {
    // No client-level assignment => no entitled recipient. Nothing is created.
    return { distributed: false, reason: 'NO_RECIPIENTS', base, entries: [] };
  }

  const { entries, total } = computePaymentCommissionShares(base, recipients);
  if (entries.length === 0) {
    return { distributed: false, reason: 'ZERO_COMMISSION', base, entries: [] };
  }

  const label = sourceLabel || PAYMENT_COMMISSION_LABELS[sourcePaymentType] || 'Payment Commission';
  const note = buildPaymentCommissionNote({
    sourceLabel: label,
    baseAmount: base,
    reference,
    creditsGranted,
  });

  const created = [];
  for (const entry of entries) {
    const log = await createCommissionWithLedger({
      userId: entry.userId,
      taskTitle: label,
      amount: entry.amount,
      commissionType: 'percentage',
      commissionValue: entry.percentage,
      clientId,
      sourcePaymentType,
      sourcePaymentId,
      sourceLabel: label,
      baseAmount: base,
      note,
      createdByAdminId,
    });
    // null means this payment + recipient was already commissioned.
    if (log) {
      created.push({ userId: String(entry.userId), percentage: entry.percentage, amount: entry.amount });
    }
  }

  return {
    distributed: created.length > 0,
    base,
    total,
    entries: created,
  };
}

module.exports = {
  normalizeRecipients,
  computePaymentCommissionShares,
  resolveClientCommissionRecipients,
  resolveApprovedRechargeCommission,
  resolveApprovedCreditPlanCommission,
  resolveApprovedUpiOrderCommission,
  buildPaymentCommissionNote,
  distributePaymentCommission,
};
