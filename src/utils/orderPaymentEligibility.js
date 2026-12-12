// Read-only eligibility for resuming an EXISTING service-plan order. Consuming
// an intent records an attempt, not a bank receipt. No financial state is changed.
function getOrderPaymentEligibility(order, intent, now = Date.now()) {
  const denied = (reason) => ({ canPay: false, reason, expiresAt: intent?.expiresAt || null });
  if (!order || order.paymentMethod !== 'UPI') return denied('NOT_UPI');
  if (order.orderStatus !== 'PENDING_APPROVAL' || order.paymentStatus !== 'PENDING') {
    return denied('ORDER_NOT_PAYABLE');
  }
  if (order.clientPaymentClaimedAt) return denied('AWAITING_VERIFICATION');
  if (!order.intentId || !order.clientId || !intent?._id || !intent.clientId
    || String(intent._id) !== String(order.intentId)
    || String(intent.clientId) !== String(order.clientId)
    || intent.purpose !== 'PLAN_PURCHASE') return denied('WINDOW_UNAVAILABLE');
  if (intent.status !== 'CONSUMED') return denied('WINDOW_INVALID');
  const expiresAt = new Date(intent.expiresAt).getTime();
  if (!Number.isFinite(expiresAt) || expiresAt <= now) return denied('WINDOW_EXPIRED');
  const amount = Number(order.totalAmount);
  if (!Number.isFinite(amount) || amount < 1 || Number(intent.amount) !== amount
    || !order.paymentReference || intent.reference !== order.paymentReference) {
    return denied('WINDOW_MISMATCH');
  }
  // Validate the stored URI too: never present an arbitrary link or mismatched
  // payee/amount/reference, even if a legacy record is incomplete or malformed.
  try {
    const uri = new URL(intent.upiUri);
    const params = uri.searchParams;
    const single = key => params.getAll(key).length === 1;
    if (uri.protocol !== 'upi:' || uri.host !== 'pay' || (uri.pathname && uri.pathname !== '/')
      || uri.username || uri.password || uri.port || uri.hash
      || !['pa', 'am', 'cu', 'tr'].every(single)
      || !intent.upiIdSnapshot || params.get('pa') !== intent.upiIdSnapshot
      || !/^\d+(?:\.\d{1,2})?$/.test(params.get('am'))
      || Number(params.get('am')) !== amount || params.get('cu') !== 'INR'
      || params.get('tr') !== intent.reference) return denied('WINDOW_MISMATCH');
  } catch {
    return denied('WINDOW_INVALID');
  }
  return { canPay: true, reason: null, expiresAt: intent.expiresAt };
}

module.exports = { getOrderPaymentEligibility };
