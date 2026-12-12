// Prices are independent denominations. Never derive INR from a credit balance.
function creditPrice(plan) {
  return plan.offerPrice ?? plan.creditCost ?? 0;
}
function upiPrice(plan) {
  return typeof plan.upiPrice === 'number' && Number.isFinite(plan.upiPrice) && plan.upiPrice >= 1
    && Math.abs(plan.upiPrice * 100 - Math.round(plan.upiPrice * 100)) < 0.000001
    ? plan.upiPrice : null;
}
function publicCommerce(plan) {
  return {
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
module.exports = { creditPrice, upiPrice, publicCommerce, serviceSnapshot, clientOrderItems };
