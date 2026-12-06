'use strict';

// ============================================================================
// PAYMENT COMMISSION SOURCES
// These are the ONLY financial events that generate commission on money
// actually received from a client. Credit spending, bonus/promotional credits,
// pending payments and rejected payments never produce a commission here.
//
// Kept in a standalone module (no model imports) so the two ledger models and
// the commission service share one vocabulary without creating a cycle.
// ============================================================================
const PAYMENT_COMMISSION_SOURCE = Object.freeze({
  // Wallet recharge request approved after the bank receipt was verified.
  CREDITS_RECHARGE: 'CREDITS_RECHARGE',
  // Credit plan (recharge pack) purchase approved after payment verification.
  // The plan may grant bonus credits; only the money actually paid is used.
  CREDITS_PLAN: 'CREDITS_PLAN',
  // Plan order paid directly by UPI and approved after verification.
  UPI_PLAN_ORDER: 'UPI_PLAN_ORDER',
});

const PAYMENT_COMMISSION_LABELS = Object.freeze({
  CREDITS_RECHARGE: 'Credits Recharge Commission',
  CREDITS_PLAN: 'Credits Recharge Commission',
  UPI_PLAN_ORDER: 'Direct UPI Plan Commission',
});

const PAYMENT_COMMISSION_SOURCE_VALUES = Object.freeze(
  Object.values(PAYMENT_COMMISSION_SOURCE)
);

// A ledger/log source type is valid when it is empty (task commission, and all
// historical rows) or one of the payment sources above.
function isValidPaymentCommissionSource(value) {
  return value === null || value === undefined || PAYMENT_COMMISSION_SOURCE_VALUES.includes(value);
}

module.exports = {
  PAYMENT_COMMISSION_SOURCE,
  PAYMENT_COMMISSION_LABELS,
  PAYMENT_COMMISSION_SOURCE_VALUES,
  isValidPaymentCommissionSource,
};
