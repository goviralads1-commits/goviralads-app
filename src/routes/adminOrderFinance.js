const router = require('express').Router();
const mongoose = require('mongoose');
const { Order } = require('../models/Order');
const CreditLot = require('../models/CreditLot');
const CreditAllocation = require('../models/CreditAllocation');
const { SubscriptionRequest } = require('../models/SubscriptionRequest');
const { mainAdmin } = require('./adminPublication');
const { orderFinance, acquisitionCost, finiteAmount } = require('../services/orderFinanceService');

router.get('/orders/:orderId/finance', mainAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(400).json({ error: 'Invalid order ID' });
  const order = await Order.findById(req.params.orderId).select('+internalFinancials').lean();
  if (!order) return res.status(404).json({ error: 'Order not found' });
  const purchases = await SubscriptionRequest.find({ clientId: order.clientId, status: 'APPROVED' }).sort({ reviewedAt: -1 }).limit(20).lean();
  const allocations = await CreditAllocation.find({ referenceId: order._id }).sort({ createdAt: 1, _id: 1 }).lean();
  const lots = await CreditLot.find({ _id: { $in: allocations.flatMap(a => a.lots.map(p => p.lotId)) } }).lean();
  return res.json({ ...orderFinance(order, allocations), allocationEvidence: allocations, acquisitionLots: lots, acquisitionHistory: purchases.map(p => ({
    id: p._id, reference: p.transactionId, paid: p.finalPrice, credits: p.totalCredits,
    baseCredits: p.planCredits, planBonusCredits: p.planBonusCredits,
    additionalBonusCredits: finiteAmount(p.totalCredits) && finiteAmount(p.planCredits) && finiteAmount(p.planBonusCredits) && p.totalCredits >= p.planCredits + p.planBonusCredits ? p.totalCredits - p.planCredits - p.planBonusCredits : null,
    effectiveUnitCost: acquisitionCost(p), pool: p.creditPool || 'SUBSCRIPTION',
    warning: 'Purchase-level evidence only; not allocated to this order. Latest 20 approved purchases.',
  })) });
});
router.patch('/orders/:orderId/finance', mainAdmin, async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.orderId)) return res.status(400).json({ error: 'Invalid order ID' });
  const { adSpend, serviceCosts, reason, recordedAt } = req.body || {};
  if (!finiteAmount(adSpend) || !finiteAmount(serviceCosts) || typeof reason !== 'string' || !reason.trim() || reason.length > 2000) {
    return res.status(400).json({ error: 'Enter actual non-negative INR costs and a recorded reason/source.' });
  }
  const updated = await Order.findOneAndUpdate(
    { _id: req.params.orderId, 'internalFinancials.recordedAt': recordedAt || null },
    { $set: { internalFinancials: { adSpend, serviceCosts, reason: reason.trim(), recordedBy: req.user.id, recordedAt: new Date() } } },
    { new: true, runValidators: true }
  ).select('+internalFinancials').lean();
  if (!updated) return res.status(409).json({ error: 'Order missing or costs changed. Reload before saving.' });
  return res.json(orderFinance(updated));
});
module.exports = router;
