const finiteAmount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function acquisitionCost(purchase) {
  if (purchase.status !== 'APPROVED' || !finiteAmount(purchase.finalPrice) || !finiteAmount(purchase.totalCredits) || purchase.totalCredits <= 0) return null;
  return purchase.finalPrice / purchase.totalCredits;
}
function orderFinance(order, allocations = []) {
  const upi = order.paymentMethod === 'UPI';
  const verified = upi && order.paymentStatus === 'PAID' && Boolean(order.approvedAt);
  const moneyReceived = upi ? (verified && finiteAmount(order.totalAmount) ? order.totalAmount : null) : 0;
  const costs = order.internalFinancials;
  const costsKnown = finiteAmount(costs?.adSpend) && finiteAmount(costs?.serviceCosts);
  const totalCosts = costsKnown ? costs.adSpend + costs.serviceCosts : null;
  // This is an operational cash contribution, NOT tax-adjusted recognized revenue.
  const contribution = moneyReceived !== null && verified && costsKnown ? moneyReceived - totalCosts : null;
  const splitKnown = !upi && finiteAmount(order.walletCreditsUsed) && finiteAmount(order.subscriptionCreditsUsed)
    && order.walletCreditsUsed + order.subscriptionCreditsUsed === order.totalAmount;
  const allocation = allocations.find(a => a.kind === 'CONSUMPTION' && String(a.ledgerId) === String(order.transactionId));
  const reconciled = !upi && splitKnown && allocation
    && allocation.walletCredits === order.walletCreditsUsed && allocation.subscriptionCredits === order.subscriptionCreditsUsed
    && finiteAmount(allocation.unknownWalletCredits) && finiteAmount(allocation.unknownSubscriptionCredits)
    && (allocation.lots || []).every(p => finiteAmount(p.credits) && finiteAmount(p.acquisitionValue))
    && ['WALLET', 'SUBSCRIPTION'].every(pool => Math.abs(
      (allocation.lots || []).filter(p => p.pool === pool).reduce((sum, p) => sum + p.credits, 0)
      + allocation[pool === 'WALLET' ? 'unknownWalletCredits' : 'unknownSubscriptionCredits']
      - allocation[pool === 'WALLET' ? 'walletCredits' : 'subscriptionCredits']) < 1e-8);
  const fullyKnown = reconciled && allocation.unknownWalletCredits === 0 && allocation.unknownSubscriptionCredits === 0;
  const allocatedPurchaseValue = fullyKnown ? allocation.lots.reduce((sum, p) => sum + p.acquisitionValue, 0) : null;
  const reversal = allocation && allocations.find(a => a.kind === 'REVERSAL' && String(a.originalAllocationId) === String(allocation._id));
  const creditsReversed = reversal ? reversal.walletCredits + reversal.subscriptionCredits : order.paymentStatus === 'REFUNDED' ? null : 0;
  return {
    paymentMethod: upi ? 'UPI' : splitKnown ? [order.walletCreditsUsed > 0 && 'Wallet Credits', order.subscriptionCreditsUsed > 0 && 'Subscription Credits'].filter(Boolean).join(' + ') || 'Credits' : 'Credits — source unknown',
    moneyReceived, creditsConsumed: upi ? 0 : order.totalAmount,
    walletCreditsUsed: splitKnown ? order.walletCreditsUsed : null,
    subscriptionCreditsUsed: splitKnown ? order.subscriptionCreditsUsed : null,
    effectiveCreditCost: fullyKnown && order.totalAmount > 0 ? allocatedPurchaseValue / order.totalAmount : null,
    allocatedPurchaseValue,
    creditsReversed,
    netCreditsConsumed: !upi && creditsReversed !== null ? order.totalAmount - creditsReversed : null,
    creditCostStatus: upi ? 'Not applicable' : fullyKnown ? 'Traceable prospective FIFO (original consumption)' : reconciled ? 'UNKNOWN — includes untraceable credits' : 'Historical Cost Unknown',
    bonusAllocation: upi ? 'Not applicable' : fullyKnown ? 'Blended purchase unit cost includes issued bonuses; no paid/bonus consumption or tax policy inferred' : 'Cost Unavailable — no complete acquisition-lot allocation recorded',
    actualCosts: costs || null, totalCosts, cashContribution: contribution,
    cashContributionMargin: contribution !== null && moneyReceived > 0 ? contribution / moneyReceived * 100 : null,
    recognizedRevenue: null, grossProfit: null, margin: null,
    warnings: [
      'Credit consumption is not a new payment. No revenue is posted by this report.',
      'Recognized revenue, gross profit and GST treatment require CA confirmation.',
      ...(!upi ? [fullyKnown ? 'Allocated purchase value describes original credit funding, not cash received or recognized revenue. Reversals are separate evidence.' : 'Untraceable historical or unsupported credit movements remain UNKNOWN; no ₹1 assumption or backfill is applied.'] : []),
      ...(upi && !verified ? ['UPI payment has not been verified as received.'] : []),
      ...(!costsKnown ? ['Actual campaign and service expenditure has not been recorded. Planned task costs are not actual expenditure.'] : []),
    ],
  };
}
module.exports = { acquisitionCost, orderFinance, finiteAmount };
