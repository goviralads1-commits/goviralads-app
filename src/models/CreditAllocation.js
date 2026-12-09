const mongoose = require('mongoose');
const id = mongoose.Schema.Types.ObjectId;
const schema = new mongoose.Schema({
  walletId: { type: id, ref: 'Wallet', required: true, index: true },
  ledgerId: { type: id, ref: 'WalletTransaction', required: true, unique: true },
  referenceId: { type: id, required: true, index: true },
  kind: { type: String, enum: ['CONSUMPTION', 'REVERSAL', 'EXPIRY'], required: true },
  originalAllocationId: { type: id, default: undefined },
  epoch: { type: String, required: true },
  walletCredits: { type: Number, required: true, min: 0 },
  subscriptionCredits: { type: Number, required: true, min: 0 },
  unknownWalletCredits: { type: Number, required: true, min: 0 },
  unknownSubscriptionCredits: { type: Number, required: true, min: 0 },
  lots: [{
    _id: false,
    lotId: { type: id, ref: 'CreditLot', required: true },
    pool: { type: String, enum: ['WALLET', 'SUBSCRIPTION'], required: true },
    credits: { type: Number, required: true, min: 0 },
    acquisitionValue: { type: Number, required: true, min: 0 },
  }],
}, { timestamps: true });
schema.index({ originalAllocationId: 1 }, { unique: true, partialFilterExpression: { kind: 'REVERSAL', originalAllocationId: { $exists: true } } });
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate', 'replaceOne', 'findOneAndReplace', 'deleteOne', 'deleteMany', 'findOneAndDelete']) {
  schema.pre(op, function () { throw new Error('Credit allocations are append-only'); });
}
schema.pre('save', function () { if (!this.isNew) throw new Error('Credit allocations are append-only'); });
module.exports = mongoose.model('CreditAllocation', schema);
