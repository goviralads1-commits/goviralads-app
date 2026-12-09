const mongoose = require('mongoose');
const id = mongoose.Schema.Types.ObjectId;
const fixed = (type, extra = {}) => ({ type, required: true, immutable: true, ...extra });
const schema = new mongoose.Schema({
  walletId: fixed(id, { ref: 'Wallet', index: true }),
  epoch: fixed(String),
  pool: fixed(String, { enum: ['WALLET', 'SUBSCRIPTION'] }),
  sourceModel: fixed(String, { enum: ['SubscriptionRequest', 'RechargeRequest'] }),
  sourceId: fixed(id),
  ledgerId: fixed(id, { ref: 'WalletTransaction' }),
  paidAmount: fixed(Number, { min: 0 }),
  currency: fixed(String, { enum: ['INR'] }),
  baseCredits: fixed(Number, { min: 0 }),
  bonusCredits: fixed(Number, { min: 0 }),
  totalCredits: fixed(Number, { min: 0 }),
  issuedAt: fixed(Date),
  // Evidence at issuance only. Subscription renewal resets the ENTIRE pool's expiry.
  initialExpiresAt: { type: Date, default: null, immutable: true },
  remainingCredits: { type: Number, required: true, min: 0 },
}, { timestamps: true });
schema.index({ sourceModel: 1, sourceId: 1 }, { unique: true });
schema.index({ ledgerId: 1 }, { unique: true });
schema.index({ walletId: 1, epoch: 1, pool: 1, issuedAt: 1, _id: 1 });
for (const op of ['deleteOne', 'deleteMany', 'findOneAndDelete', 'replaceOne', 'findOneAndReplace']) {
  schema.pre(op, function () { throw new Error('Credit acquisition evidence is protected'); });
}
module.exports = mongoose.model('CreditLot', schema);
