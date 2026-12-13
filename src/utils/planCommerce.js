// Prices are independent denominations. Never derive INR from a credit balance.
function creditPrice(plan) {
  return plan.offerPrice ?? plan.creditCost ?? 0;
}
// Credits checkout is only sellable at a real price. The legacy
// offerPrice -> creditCost fallback is preserved, but only counts when it
// resolves to a positive finite number. A missing, zero, negative, non-numeric
// or non-finite result is not a price and must never buy a Plan for free.
function validCreditPrice(plan) {
  const price = creditPrice(plan);
  return typeof price === 'number' && Number.isFinite(price) && price > 0 ? price : null;
}
function upiPrice(plan) {
  return typeof plan.upiPrice === 'number' && Number.isFinite(plan.upiPrice) && plan.upiPrice >= 1
    && Math.abs(plan.upiPrice * 100 - Math.round(plan.upiPrice * 100)) < 0.000001
    ? plan.upiPrice : null;
}
// How a Plan can be bought. DIRECT is the only mode the cart may check out.
// EXTERNAL_BILLING Plans are invoiced monthly outside the app. Keeping this
// explicit means a later price edit can never re-enable online checkout by
// accident.
const PURCHASE_MODES = Object.freeze(['DIRECT', 'EXTERNAL_BILLING']);
function purchaseMode(plan) {
  return PURCHASE_MODES.includes(plan.purchaseMode) ? plan.purchaseMode : 'DIRECT';
}
function isDirectPurchase(plan) {
  return purchaseMode(plan) === 'DIRECT';
}
// The client-facing refusal for a Plan that must not be checked out. Returns
// null for a normal DIRECT Plan, so both cart endpoints can call one helper.
function nonDirectPurchaseError(plan) {
  if (purchaseMode(plan) === 'EXTERNAL_BILLING') {
    return {
      error: `${plan.title} is billed outside the app. Contact us to start it; there is no online checkout for this Plan.`,
      code: 'PLAN_EXTERNAL_BILLING',
    };
  }
  return null;
}
function publicCommerce(plan) {
  return {
    purchaseMode: purchaseMode(plan),
    upiPrice: upiPrice(plan),
    estimatedResults: plan.estimatedResults || '',
    campaignDurationDays: plan.campaignDurationDays ?? null,
    allInclusive: typeof plan.allInclusive === 'boolean' ? plan.allInclusive : null,
    serviceConditions: plan.serviceConditions || '',
    shortfallPolicy: plan.shortfallPolicy || '',
  };
}
function serviceSnapshot(plan) {
  return {
    ...publicCommerce(plan),
    planIncluded: plan.planIncluded || [],
    planExcluded: plan.planExcluded || [],
    planRevisions: plan.planRevisions ?? null,
  };
}
// Allowlist, not a denylist: future internal snapshot fields remain private.
function clientOrderItems(items) {
  return (items || []).map(item => {
    const snapshot = item.planSnapshot || {};
    return {
      planId: item.planId, planTitle: item.planTitle, planImage: item.planImage,
      planIcon: item.planIcon, categoryId: item.categoryId, categoryName: item.categoryName,
      quantity: item.quantity, unitPrice: item.unitPrice, originalPrice: item.originalPrice,
      totalPrice: item.totalPrice,
      inputs: (item.inputs || []).map(input => ({ link: input.link, customInput: input.customInput })),
      planSnapshot: {
        ...serviceSnapshot(snapshot), description: snapshot.description || '',
        creditCost: snapshot.creditCost, deliveryDuration: snapshot.deliveryDuration,
        publicNotes: snapshot.publicNotes || '', customInputLabel: snapshot.customInputLabel || '',
      },
    };
  });
}
module.exports = {
  PURCHASE_MODES, purchaseMode, isDirectPurchase, nonDirectPurchaseError,
  creditPrice, validCreditPrice, upiPrice, publicCommerce, serviceSnapshot, clientOrderItems,
};
