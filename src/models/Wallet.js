const mongoose = require('mongoose');
const { randomUUID } = require('node:crypto');

const walletSchema = new mongoose.Schema(
  {
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      unique: true,
      index: true,
    },
    accountingEpoch: { type: String, select: false },
    // Legacy field - kept for backward compatibility, will be migrated
    balance: {
      type: Number,
      default: 0,
      required: true,
      min: 0,
    },
    // Non-expiring wallet credits (from recharge/upgrade)
    walletCredits: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Expiring subscription credits
    subscriptionCredits: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Subscription expiry date
    subscriptionExpiresAt: {
      type: Date,
      default: null,
    },
    // Current plan price (for upgrade comparison)
    currentPlanPrice: {
      type: Number,
      default: 0,
    },
    // Current plan ID
    currentPlanId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CreditPlan',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// Unsupported balance writers invalidate provenance in the SAME wallet write.
// A debit followed by a credit cannot make old lots look spendable again.
const financialPaths = ['walletCredits', 'subscriptionCredits', 'subscriptionExpiresAt', 'balance'];
walletSchema.pre('save', function () {
  if (this.isNew || financialPaths.some(path => this.isModified(path))) this.accountingEpoch = randomUUID();
});
for (const op of ['updateOne', 'updateMany', 'findOneAndUpdate']) {
  walletSchema.pre(op, function () {
    const options = this.getOptions();
    const managed = options.creditAccountingManaged === true;
    delete options.creditAccountingManaged;
    if (managed) {
      if (!options.session?.inTransaction?.()) throw new Error('Managed credit accounting requires a transaction');
      return;
    }
    const update = this.getUpdate() || {};
    if (Array.isArray(update)) throw new Error('Wallet pipeline updates require explicit accounting integration');
    const changes = Object.entries(update).flatMap(([key, value]) => key.startsWith('$') ? Object.keys(value || {}) : [key]);
    if (changes.some(key => financialPaths.includes(key.split('.')[0]) || key === 'accountingEpoch')) {
      if (update.$unset) delete update.$unset.accountingEpoch;
      if (update.$inc) delete update.$inc.accountingEpoch;
      update.$set = { ...update.$set, accountingEpoch: randomUUID() };
      delete update.accountingEpoch;
      this.setUpdate(update);
    }
  });
}
for (const op of ['replaceOne', 'findOneAndReplace', 'bulkWrite']) {
  walletSchema.pre(op, function () { throw new Error('Wallet replacement/bulk writes require explicit accounting integration'); });
}
const Wallet = mongoose.model('Wallet', walletSchema);

module.exports = Wallet;
