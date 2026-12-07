// Pure derivations for the Office "Pending Payment" reminder.
//
// Everything here reads the client-scoped /client/orders payload the Office page
// already loads. Nothing is persisted and nothing writes: an order is listed only
// while the server still reports it as an unpaid UPI plan order awaiting Admin
// verification, so the reminder disappears by itself once Admin decides.

const formatMoney = (value) =>
  `\u20b9${Number(value || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

// A UPI plan order that still needs a payment outcome. Rejected UPI orders keep
// paymentStatus PENDING in the database, so orderStatus must be checked too.
export const isResumableUpiPlanOrder = (order) =>
  Boolean(order) &&
  order.paymentMethod === 'UPI' &&
  order.paymentStatus === 'PENDING' &&
  order.orderStatus === 'PENDING_APPROVAL';

// All eligible orders, in the server's order (newest first). The caller must
// render every entry: no cap, no carousel and no "show more" hiding.
export const selectPendingUpiPlanOrders = (orders) =>
  (Array.isArray(orders) ? orders : []).filter(isResumableUpiPlanOrder);

export const describeOrderPlans = (order) => {
  const titles = (Array.isArray(order?.items) ? order.items : [])
    .map((item) => item?.planTitle)
    .filter(Boolean);
  if (titles.length === 0) return 'Plan order';
  if (titles.length === 1) return titles[0];
  return `${titles[0]} +${titles.length - 1} more`;
};

export const formatPendingAmount = formatMoney;

// Admin decisions are shown once as a resolved confirmation and are never part
// of the active list. A 7-day window keeps old history out of the Office page.
export const RECENT_OUTCOME_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const selectRecentUpiOutcomes = (orders, now = Date.now()) =>
  (Array.isArray(orders) ? orders : []).filter((order) => {
    if (!order || order.paymentMethod !== 'UPI') return false;
    if (order.orderStatus === 'APPROVED' && order.paymentStatus === 'PAID') {
      const approvedAt = order.approvedAt ? new Date(order.approvedAt).getTime() : 0;
      return approvedAt > 0 && now - approvedAt <= RECENT_OUTCOME_WINDOW_MS;
    }
    if (order.orderStatus === 'REJECTED') {
      const rejectedAt = order.rejectedAt ? new Date(order.rejectedAt).getTime() : 0;
      return rejectedAt > 0 && now - rejectedAt <= RECENT_OUTCOME_WINDOW_MS;
    }
    return false;
  });
