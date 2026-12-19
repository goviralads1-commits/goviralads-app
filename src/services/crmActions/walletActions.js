'use strict';

// =============================================================================
// Extracted CRM wallet operations.
//
// Moved out of the admin routes (same pattern already used for
// commissionService) so Manager AI action tools and the HTTP admin endpoints
// execute one and the same implementation. Validation order, messages and
// side-effects still match the previous inline route logic.
//
// Authorization deliberately does NOT live here. Callers must already have
// established the Main Admin identity, exactly as the routes did.
//
// Concurrency contract (verified against a real MongoDB replica set):
//   D1  a debit is one guarded write, so the balance can never go negative;
//   D2  the balance move and its ledger row commit or roll back together, and a
//       failure is only reported as "nothing changed" once that is verified;
//   D3  a confirmation carrying preview preconditions is refused when the live
//       balance has moved since the Admin read the card.
// =============================================================================

const Wallet = require('../../models/Wallet');
const User = require('../../models/User');
const { WalletTransaction, TRANSACTION_TYPES } = require('../../models/WalletTransaction');
const { createNotification, NOTIFICATION_TYPES, ENTITY_TYPES } = require('../notificationService');
const { ROLES } = require('../../config');

class WalletActionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'WalletActionError';
    this.status = status;
    this.code = code;
  }
}

// The two independent credit pools, keyed exactly as the stored documents call
// them. `targetPool: 'subscription'` is the only way to reach the expiring pool.
function resolvePool(targetPool) {
  return targetPool === 'subscription' ? 'subscriptionCredits' : 'walletCredits';
}

/**
 * Read-only resolution shared by the preview and the mutation so the numbers an
 * Admin approves are produced by exactly the same code that runs on execution.
 * Throws with the same status/messages the admin route has always returned.
 *
 * `requireDescription` reproduces the route's original validation order (credits,
 * then description, then the records). The AI preview leaves it off because the
 * action schema already requires a description before this runs.
 */
async function resolveWalletAdjustment({ clientId, credits, targetPool, description, requireDescription = false, session = null } = {}, deps = {}) {
  const UserModel = deps.User || User;
  const WalletModel = deps.Wallet || Wallet;

  const creditAmount = credits;
  if (creditAmount === undefined || creditAmount === null) {
    throw new WalletActionError(400, 'CREDITS_REQUIRED', 'credits is required');
  }
  if (typeof creditAmount !== 'number' || creditAmount === 0) {
    throw new WalletActionError(400, 'CREDITS_INVALID', 'credits must be a non-zero number');
  }

  if (requireDescription && (!description || typeof description !== 'string' || description.trim().length === 0)) {
    throw new WalletActionError(400, 'DESCRIPTION_REQUIRED', 'description is required and must be a non-empty string');
  }

  const client = await attachSession(UserModel.findById(clientId), session).exec();
  if (!client || client.role !== ROLES.CLIENT) {
    throw new WalletActionError(404, 'CLIENT_NOT_FOUND', 'Client not found');
  }

  const wallet = await attachSession(WalletModel.findOne({ clientId: client._id }), session).exec();
  if (!wallet) {
    throw new WalletActionError(404, 'WALLET_NOT_FOUND', 'Wallet not found for this client');
  }

  const pool = resolvePool(targetPool);
  const currentValue = wallet[pool] || 0;

  // Keeps the pre-flight answer identical to the guarded write below, so a plain
  // overdraft is rejected with the same 400 the admin route has always returned
  // instead of first attempting a write. This is a convenience check only; the
  // authoritative guard lives in moveCredits(), because this value can be stale
  // the moment it is read.
  if (currentValue + creditAmount < 0) {
    throw new WalletActionError(400, 'INSUFFICIENT_CREDITS', 'Insufficient credits for this adjustment');
  }

  return {
    client,
    wallet,
    pool,
    creditAmount,
    currentValue,
    resultingValue: currentValue + creditAmount,
  };
}

// A session is only attached when the underlying query supports it, so injected
// fakes used by the offline suites keep working unchanged.
function attachSession(query, session) {
  return session && query && typeof query.session === 'function' ? query.session(session) : query;
}

/**
 * Adjusts one client credit pool through the existing approved business logic:
 * a guarded atomic move, an ADMIN_ADJUSTMENT wallet transaction row, and a client
 * notification unless the adjustment is hidden.
 *
 * `preconditions` is optional and is only supplied by the Manager AI confirm path
 * (see actionRegistry). The plain admin route keeps calling this without it, so
 * its behaviour is unchanged apart from no longer being able to go negative.
 */
async function applyWalletAdjustment({ clientId, credits, description, isHidden, targetPool, preconditions } = {}, deps = {}) {
  const WalletModel = deps.Wallet || Wallet;
  const TransactionModel = deps.WalletTransaction || WalletTransaction;
  const createNotificationFn = deps.createNotification || createNotification;
  const db = deps.transactions === false ? null : sharedTransactionDb(WalletModel, TransactionModel);

  const run = async session => {
    const resolved = await resolveWalletAdjustment(
      { clientId, credits, targetPool, description, requireDescription: true, session },
      deps
    );
    const { wallet, pool, creditAmount } = resolved;
    assertPreviewCurrent(preconditions, resolved);

    // D1 — the guard and the $inc are a single statement, so the check cannot be
    // overtaken by another debit between a read and a write.
    const updatedWallet = await moveCredits(WalletModel, wallet._id, pool, creditAmount, session, deps.writeOptions);
    if (!updatedWallet) {
      const latest = await attachSession(WalletModel.findOne({ _id: wallet._id }), session).exec();
      if (!latest) {
        throw new WalletActionError(404, 'WALLET_NOT_FOUND', 'Wallet not found for this client');
      }
      throw new WalletActionError(400, 'INSUFFICIENT_CREDITS', 'Insufficient credits for this adjustment');
    }

    try {
      const transaction = await createLedgerRow(
        TransactionModel,
        buildAdjustmentRow(wallet._id, creditAmount, description, isHidden),
        session
      );
      return { resolved, updatedWallet, transaction };
    } catch (err) {
      if (session) {
        // Inside a transaction the write is expected to be undone. Flag it so the
        // caller can verify that rather than assert it.
        err.walletId = wallet._id;
        err.pool = pool;
        err.balanceBefore = resolved.currentValue;
        throw err;
      }
      // D2 fallback for a deployment without transactions: the credits have
      // already moved, so undo them and record why before reporting anything.
      throw await compensateFailedMove(WalletModel, TransactionModel, wallet._id, pool, creditAmount, description, err, deps);
    }
  };

  let outcome;
  try {
    outcome = db ? await withWalletTransaction(db, run) : await run(null);
  } catch (err) {
    if (err && err.walletId !== undefined && err.balanceBefore !== undefined) {
      await verifyRollback(WalletModel, err);
    }
    throw err;
  }

  const { resolved, updatedWallet, transaction } = outcome;
  const { client, pool, creditAmount, currentValue } = resolved;

  // Only notify if NOT hidden
  if (isHidden !== true) {
    try {
      await createNotificationFn({
        recipientId: client._id,
        type: NOTIFICATION_TYPES.WALLET_ADJUSTED,
        title: 'Credits Adjusted',
        message: `Your credits were adjusted by ${creditAmount > 0 ? '+' : ''}${creditAmount}. Reason: ${description.trim()}`,
        relatedEntity: {
          entityType: ENTITY_TYPES.WALLET,
          entityId: resolved.wallet._id,
        },
        notifyByPush: true,
      });
    } catch (err) {
      console.error('Failed to notify client of wallet adjustment:', err.message);
    }
  }

  return {
    client,
    wallet: updatedWallet,
    transaction,
    pool,
    creditAmount,
    previousValue: currentValue,
    newValue: updatedWallet?.[pool] ?? resolved.resultingValue,
  };
}

/**
 * D3 — the Admin approved the exact figures produced by the preview. If the pool
 * they read has moved since, the stored preconditions no longer describe the live
 * document, so the confirmation is refused instead of applying a different
 * financial result. A fresh preview is required to continue.
 */
function assertPreviewCurrent(preconditions, resolved) {
  if (!preconditions || typeof preconditions !== 'object') return;
  const expectedWalletId = preconditions.walletId ? String(preconditions.walletId) : '';
  const expectedPool = preconditions.pool ? String(preconditions.pool) : '';
  const expectedBalance = typeof preconditions.expectedBalance === 'number' ? preconditions.expectedBalance : null;

  const drifted = (expectedWalletId && expectedWalletId !== String(resolved.wallet._id))
    || (expectedPool && expectedPool !== resolved.pool)
    || (expectedBalance !== null && expectedBalance !== resolved.currentValue);
  if (!drifted) return;

  throw new WalletActionError(
    409,
    'PREVIEW_STALE',
    `The ${expectedPool === 'subscriptionCredits' ? 'subscription' : 'wallet'} balance changed after this preview was generated${expectedBalance === null ? '' : ` (it was ${expectedBalance}, now ${resolved.currentValue})`}. Nothing was changed. Please generate a fresh preview before confirming.`
  );
}

/**
 * D1 — one atomic, conditional write. A debit only lands while the pool still
 * holds enough credits; MongoDB evaluates that filter at write time, so N
 * concurrent debits can no longer all pass the same stale read. Credits need no
 * upper bound and therefore no filter.
 */
async function moveCredits(WalletModel, walletId, pool, creditAmount, session, writeOptions) {
  const filter = creditAmount < 0
    ? { _id: walletId, [pool]: { $gte: Math.abs(creditAmount) } }
    : { _id: walletId };
  return WalletModel.findOneAndUpdate(
    filter,
    { $inc: { [pool]: creditAmount } },
    { new: true, ...(session ? { session } : {}), ...(writeOptions || {}) }
  );
}

// The array form is what carries a session into the insert; it is only used while
// a real transaction is open, so injected fakes keep their single-document create.
async function createLedgerRow(Model, row, session) {
  if (!session) return Model.create(row);
  const [doc] = await Model.create([row], { session });
  return doc;
}

/**
 * Returns the connection that can wrap both writes in one transaction, or null
 * when it cannot. A standalone mongod reports topology 'Single' and rejects
 * multi-document transactions, and test doubles have no connection at all; both
 * must fall back to the compensating path instead of silently failing.
 */
function sharedTransactionDb(WalletModel, TransactionModel) {
  const db = WalletModel && WalletModel.db;
  if (!db || typeof db.startSession !== 'function') return null;
  if (!TransactionModel || TransactionModel.db !== db) return null;
  let topology = '';
  try {
    topology = db.getClient().topology.description.type;
  } catch {
    return null;
  }
  return /ReplicaSet|Sharded/.test(String(topology)) ? db : null;
}

async function withWalletTransaction(db, work) {
  const session = await db.startSession();
  try {
    let result;
    // withTransaction resolves only once the commit is durable, and aborts the
    // whole unit on any throw, which is exactly the all-or-nothing D2 needs.
    await session.withTransaction(async () => { result = await work(session); });
    return result;
  } finally {
    session.endSession();
  }
}

/**
 * D2 on a deployment without transactions: reverse the exact amount that moved,
 * through its own guarded write, and leave a hidden ledger row explaining the
 * reversal. The client-facing balance ends where it started either way; what
 * differs is whether the audit trail records the round trip.
 */
async function compensateFailedMove(WalletModel, TransactionModel, walletId, pool, creditAmount, description, originalError, deps) {
  const failure = String(originalError?.message || 'unknown error').slice(0, 200);
  let reverted = null;
  let revertError = null;
  try {
    reverted = await WalletModel.findOneAndUpdate(
      { _id: walletId },
      { $inc: { [pool]: -creditAmount } },
      { new: true, ...(deps.writeOptions || {}) }
    );
  } catch (err) {
    revertError = err;
  }

  if (!reverted) {
    console.error('[WALLET-ADJUSTMENT] ledger row failed and the move could not be reversed:', failure, revertError && revertError.message);
    return new WalletActionError(
      500,
      'WALLET_STATE_UNCORRECTED',
      `The ledger row could not be written (${failure}) and the credit move could not be reversed. Verify this wallet balance before retrying.`
    );
  }

  let recorded = true;
  try {
    await TransactionModel.create(buildAdjustmentRow(
      walletId,
      -creditAmount,
      `Reversal of failed adjustment: ${String(description || '').trim().slice(0, 180)}`,
      true
    ));
  } catch (err) {
    recorded = false;
    console.error('[WALLET-ADJUSTMENT] reversal applied but its ledger row could not be written:', err.message);
  }

  return recorded
    ? new WalletActionError(
      500,
      'ADJUSTMENT_REVERSED',
      `The ledger row could not be written (${failure}). The credits were returned to their previous value and the reversal is recorded. Nothing was changed.`
    )
    : new WalletActionError(
      500,
      'ADJUSTMENT_REVERSAL_UNRECORDED',
      `The ledger row could not be written (${failure}). The credits were returned to their previous value, but the reversal itself could not be recorded. Nothing was changed.`
    );
}

/**
 * Never tell an Admin "nothing was changed" on an assumption. After an aborted
 * transaction the balance is re-read; if it did move, the failure is reported as
 * an uncorrected wallet state so the card cannot claim safety it does not have.
 */
async function verifyRollback(WalletModel, err) {
  try {
    const latest = await WalletModel.findOne({ _id: err.walletId }).exec();
    const nowBalance = latest ? Number(latest[err.pool]) || 0 : null;
    if (nowBalance === err.balanceBefore) {
      err.code = 'ADJUSTMENT_ROLLED_BACK';
      err.message = `The ledger row could not be written (${err.message}). The transaction was aborted; nothing was changed.`;
      return;
    }
    err.code = 'WALLET_STATE_UNCORRECTED';
    err.status = 500;
    err.message = `The ledger row failed and the wallet did not return to ${err.balanceBefore} (it now reads ${nowBalance}). Verify this wallet before retrying.`;
  } catch (verifyError) {
    err.code = 'WALLET_STATE_UNCORRECTED';
    err.status = 500;
    err.message = `The ledger row failed and the resulting wallet state could not be read (${verifyError.message}). Verify this wallet before retrying.`;
  }
}

function buildAdjustmentRow(walletId, creditAmount, description, isHidden) {
  return {
    walletId,
    type: TRANSACTION_TYPES.ADMIN_ADJUSTMENT,
    amount: 0,
    credits: creditAmount,
    description: description.trim(),
    isHidden: isHidden === true,
    referenceId: null,
  };
}

module.exports = {
  WalletActionError,
  applyWalletAdjustment,
  resolvePool,
  resolveWalletAdjustment,
  sharedTransactionDb,
};
