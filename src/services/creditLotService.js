const { randomUUID } = require('node:crypto');
const Wallet = require('../models/Wallet');
const CreditLot = require('../models/CreditLot');
const CreditAllocation = require('../models/CreditAllocation');
const pools = { WALLET: 'walletCredits', SUBSCRIPTION: 'subscriptionCredits' };
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const sameId = (a, b) => String(a) === String(b);
const EPS = 1e-8;
function managed(session) {
  if (!session?.inTransaction?.()) throw new Error('Credit accounting requires an active transaction');
  return { session, creditAccountingManaged: true };
}
async function state(walletId, session) {
  managed(session);
  let wallet = await Wallet.findById(walletId).select('+accountingEpoch').session(session).lean().exec();
  if (!wallet) throw new Error('Accounting wallet missing');
  if (!wallet.accountingEpoch) {
    wallet = await Wallet.findOneAndUpdate(
      { _id: walletId, accountingEpoch: { $exists: false } },
      { $set: { accountingEpoch: randomUUID() } },
      { ...managed(session), new: true }
    ).select('+accountingEpoch').lean().exec();
    if (!wallet) throw new Error('Accounting epoch changed; retry transaction');
  }
  return wallet;
}
function validateLedger(walletId, ledger) {
  if (!ledger?._id || !sameId(ledger.walletId, walletId)) throw new Error('Credit ledger linkage missing');
}
async function issuePurchase({ walletId, request, ledger, sourceModel, session }) {
  managed(session);
  validateLedger(walletId, ledger);
  if (request.status !== 'APPROVED' || !sameId(ledger.referenceId, request._id)) throw new Error('Approved purchase evidence missing');
  const recharge = sourceModel === 'RechargeRequest';
  if (!recharge && sourceModel !== 'SubscriptionRequest') throw new Error('Unsupported credit acquisition source');
  const pool = recharge ? 'WALLET' : request.creditPool;
  const paidAmount = recharge ? request.amount : request.finalPrice;
  const baseCredits = recharge ? request.amount : request.planCredits;
  const totalCredits = recharge ? ledger.credits : request.totalCredits;
  // Missing legacy snapshots remain UNKNOWN; no fallback to list price or ₹1.
  if (!pools[pool] || !finite(paidAmount) || !finite(baseCredits) || !finite(totalCredits)
      || totalCredits <= 0 || totalCredits < baseCredits || ledger.credits !== totalCredits) return null;
  if (recharge ? ledger.type !== 'RECHARGE_APPROVED' || ledger.amount !== paidAmount
    : ledger.type !== 'SUBSCRIPTION_PURCHASE' || ledger.amount !== -paidAmount) throw new Error('Purchase ledger does not reconcile');
  const wallet = await state(walletId, session);
  const docs = await CreditLot.create([{
    walletId, epoch: wallet.accountingEpoch, pool, sourceModel, sourceId: request._id,
    ledgerId: ledger._id, paidAmount, currency: 'INR', baseCredits,
    bonusCredits: totalCredits - baseCredits, totalCredits, remainingCredits: totalCredits,
    issuedAt: ledger.createdAt || new Date(),
    initialExpiresAt: pool === 'SUBSCRIPTION' ? wallet.subscriptionExpiresAt : null,
  }], { session });
  return docs[0];
}
// Unknown residual credits are consumed first within each pool. Only the proven
// remainder is FIFO; this is not an invented acquisition history for the residual.
function fifo(lots, before, spent) {
  if (!finite(before) || !finite(spent) || spent > before + EPS) throw new Error('Invalid credit allocation balance');
  const sorted = [...lots].sort((a, b) => new Date(a.issuedAt) - new Date(b.issuedAt) || String(a._id).localeCompare(String(b._id)));
  const known = sorted.reduce((sum, lot) => sum + lot.remainingCredits, 0);
  if (known > before + EPS) throw new Error('Credit lots exceed pool balance; review required');
  const unknown = Math.min(spent, Math.max(0, before - known));
  let remaining = spent - unknown;
  const allocations = [];
  for (const lot of sorted) {
    if (remaining <= EPS) break;
    const credits = Math.min(remaining, lot.remainingCredits);
    if (credits > 0) allocations.push({ lotId: lot._id, pool: lot.pool, credits, acquisitionValue: credits * lot.paidAmount / lot.totalCredits });
    remaining -= credits;
  }
  if (remaining > EPS) throw new Error('Incomplete FIFO allocation');
  return { unknown, allocations };
}
async function changeLot(lot, delta, session) {
  const next = lot.remainingCredits + delta;
  if (next < -EPS || next > lot.totalCredits + EPS) throw new Error('Lot balance out of range');
  const result = await CreditLot.updateOne(
    { _id: lot._id, remainingCredits: lot.remainingCredits },
    { $set: { remainingCredits: Math.max(0, next) } }, { session }
  );
  if (result.modifiedCount !== 1) throw new Error('Lot changed concurrently; retry transaction');
}
async function consume({ walletId, ledger, walletCredits = 0, subscriptionCredits = 0, kind = 'CONSUMPTION', session }) {
  managed(session);
  validateLedger(walletId, ledger);
  if (!finite(walletCredits) || !finite(subscriptionCredits)) throw new Error('Invalid source split');
  if (!['CONSUMPTION', 'EXPIRY'].includes(kind)) throw new Error('Invalid allocation event');
  const total = walletCredits + subscriptionCredits;
  if (kind === 'EXPIRY' ? walletCredits !== 0 || ledger.type !== 'SUBSCRIPTION_EXPIRED' || ledger.credits !== -total
    : !['ORDER_PAYMENT', 'TASK_PURCHASE', 'TASK_ASSIGNED'].includes(ledger.type) || ledger.amount !== -total
      || (ledger.type !== 'ORDER_PAYMENT' && !ledger.referenceId)) throw new Error('Consumption ledger does not reconcile');
  const wallet = await state(walletId, session);
  const record = {
    walletId, ledgerId: ledger._id, referenceId: ledger.referenceId || ledger._id, kind,
    epoch: wallet.accountingEpoch, walletCredits, subscriptionCredits,
    unknownWalletCredits: 0, unknownSubscriptionCredits: 0, lots: [],
  };
  for (const [pool, field] of Object.entries(pools)) {
    const spent = field === 'walletCredits' ? walletCredits : subscriptionCredits;
    if (!spent) continue;
    const lots = await CreditLot.find({ walletId, epoch: wallet.accountingEpoch, pool, remainingCredits: { $gt: 0 } }).session(session).lean().exec();
    const result = fifo(lots, wallet[field] + spent, spent);
    record[pool === 'WALLET' ? 'unknownWalletCredits' : 'unknownSubscriptionCredits'] = result.unknown;
    for (const part of result.allocations) {
      await changeLot(lots.find(lot => sameId(lot._id, part.lotId)), -part.credits, session);
      record.lots.push(part);
    }
  }
  return (await CreditAllocation.create([record], { session }))[0];
}
async function reverse({ walletId, ledger, originalLedgerId, walletCredits, subscriptionCredits, session }) {
  managed(session);
  validateLedger(walletId, ledger);
  if (!finite(walletCredits) || !finite(subscriptionCredits) || ledger.type !== 'ORDER_REFUND'
      || ledger.amount !== walletCredits + subscriptionCredits || ledger.credits !== ledger.amount) throw new Error('Reversal ledger does not reconcile');
  const wallet = await state(walletId, session);
  const original = originalLedgerId ? await CreditAllocation.findOne({ walletId, ledgerId: originalLedgerId, kind: 'CONSUMPTION' }).session(session).lean().exec() : null;
  const record = {
    walletId, ledgerId: ledger._id, referenceId: ledger.referenceId, kind: 'REVERSAL',
    epoch: wallet.accountingEpoch, walletCredits, subscriptionCredits,
    unknownWalletCredits: walletCredits, unknownSubscriptionCredits: subscriptionCredits, lots: [],
  };
  if (original) {
    if (!sameId(original.referenceId, ledger.referenceId) || original.walletCredits !== walletCredits || original.subscriptionCredits !== subscriptionCredits) throw new Error('Reversal does not match original allocation');
    record.originalAllocationId = original._id;
    // After an unsupported mutation, source costs cannot safely be restored.
    if (original.epoch === wallet.accountingEpoch) {
      for (const part of original.lots) {
        const lot = await CreditLot.findOne({ _id: part.lotId, walletId, epoch: wallet.accountingEpoch, pool: part.pool }).session(session).lean().exec();
        if (!lot) throw new Error('Original acquisition lot missing');
        await changeLot(lot, part.credits, session);
        record.lots.push(part);
        record[part.pool === 'WALLET' ? 'unknownWalletCredits' : 'unknownSubscriptionCredits'] -= part.credits;
      }
    }
  }
  return (await CreditAllocation.create([record], { session }))[0];
}
module.exports = { managed, issuePurchase, consume, reverse, fifo };
