'use strict';

// =============================================================================
// Extracted CRM client-account operations.
//
// Moved verbatim out of the admin routes so the HTTP endpoints and Manager AI
// action tools share one implementation of create/update. Field handling,
// duplicate-identifier release, hashing and wallet provisioning are unchanged;
// only the location changed.
//
// As with walletActions, authorization stays with the caller. The action layer
// additionally restricts what Manager AI may request (CLIENT role only) without
// loosening or changing what the admin routes accept.
// =============================================================================

const User = require('../../models/User');
const Wallet = require('../../models/Wallet');
const { hashPassword } = require('../passwordService');
const { ROLES } = require('../../config');

class ClientActionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ClientActionError';
    this.status = status;
    this.code = code;
  }
}

const ASSIGNABLE_STATUSES = ['ACTIVE', 'SUSPENDED', 'DISABLED'];

// Editable profile fields, in the order the admin edit form has always applied
// them. `trim()` semantics are preserved exactly.
const EDITABLE_PROFILE_FIELDS = ['name', 'phone', 'company', 'designation', 'timezone', 'language'];

const EDITABLE_PREFERENCE_FIELDS = ['emailNotifications', 'inAppNotifications', 'marketingEmails'];

/**
 * Creates an account and, for CLIENT roles, its wallet. Mirrors
 * POST /admin/users minus the caller's own role check.
 */
async function createClientAccount(payload = {}, deps = {}) {
  const UserModel = deps.User || User;
  const WalletModel = deps.Wallet || Wallet;
  const hash = deps.hashPassword || hashPassword;

  const { identifier, password, role, status, name, phone, company } = payload;

  if (!identifier || !identifier.trim()) {
    throw new ClientActionError(400, 'IDENTIFIER_REQUIRED', 'Email/Identifier is required');
  }
  if (!password || password.length < 6) {
    throw new ClientActionError(400, 'PASSWORD_TOO_SHORT', 'Password must be at least 6 characters');
  }
  if (!role || ![ROLES.CLIENT, ROLES.ADMIN].includes(role)) {
    throw new ClientActionError(400, 'ROLE_INVALID', 'Valid role is required (CLIENT or ADMIN)');
  }

  const userStatus = status && ASSIGNABLE_STATUSES.includes(status) ? status : 'ACTIVE';
  const normalizedIdentifier = identifier.trim().toLowerCase();

  // Check if user already exists (exclude soft-deleted users)
  const existingUser = await UserModel.findOne({
    identifier: normalizedIdentifier,
    isDeleted: { $ne: true },
  }).exec();
  if (existingUser) {
    throw new ClientActionError(400, 'IDENTIFIER_TAKEN', 'User with this email/identifier already exists');
  }

  // Also check if there's a soft-deleted user with same identifier and fix them
  // This handles users deleted before the email-release fix was deployed
  const deletedUserWithSameEmail = await UserModel.findOne({
    identifier: normalizedIdentifier,
    isDeleted: true,
  }).exec();
  if (deletedUserWithSameEmail) {
    // Release the email from the deleted user
    deletedUserWithSameEmail.originalIdentifier = deletedUserWithSameEmail.identifier;
    deletedUserWithSameEmail.identifier = `deleted_${Date.now()}_${deletedUserWithSameEmail.identifier}`;
    await deletedUserWithSameEmail.save();
    console.log(`[USER CREATE] Released email from deleted user: ${deletedUserWithSameEmail.originalIdentifier}`);
  }

  const passwordHash = await hash(password);

  const user = await UserModel.create({
    identifier: normalizedIdentifier,
    passwordHash,
    role,
    status: userStatus,
    profile: {
      name: name?.trim() || '',
      phone: phone?.trim() || '',
      company: company?.trim() || '',
    },
  });

  if (role === ROLES.CLIENT) {
    await WalletModel.create({
      clientId: user._id,
      balance: 0,
    });
  }

  return { user };
}

/**
 * Applies the admin user-edit field set to an existing account. Mirrors
 * PATCH /admin/users/:userId exactly, including the silently-ignored invalid
 * status and the unknown-field pass-through behaviour.
 */
async function updateClientAccount({ userId, patch = {} } = {}, deps = {}) {
  const UserModel = deps.User || User;

  const user = await UserModel.findById(userId).exec();
  if (!user) {
    throw new ClientActionError(404, 'USER_NOT_FOUND', 'User not found');
  }

  const before = snapshotClientFields(user);

  if (patch.identifier !== undefined) user.identifier = patch.identifier.trim();
  if (patch.status !== undefined && ASSIGNABLE_STATUSES.includes(patch.status)) {
    user.status = patch.status;
  }
  if (patch.name !== undefined) user.profile.name = patch.name.trim();
  if (patch.phone !== undefined) user.profile.phone = patch.phone.trim();
  if (patch.photoUrl !== undefined) user.profile.photoUrl = patch.photoUrl || null;
  if (patch.company !== undefined) user.profile.company = patch.company.trim();
  if (patch.designation !== undefined) user.profile.designation = patch.designation.trim();
  if (patch.timezone !== undefined) user.profile.timezone = patch.timezone;
  if (patch.language !== undefined) user.profile.language = patch.language;

  if (patch.preferences) {
    for (const field of EDITABLE_PREFERENCE_FIELDS) {
      if (patch.preferences[field] !== undefined) user.preferences[field] = patch.preferences[field];
    }
  }

  // Default upload folder (Phase 4B+)
  if (patch.defaultUploadFolder !== undefined) {
    user.defaultUploadFolder = patch.defaultUploadFolder.trim();
  }

  await user.save();

  return { user, before, after: snapshotClientFields(user) };
}

// Flat, comparable view of every field the edit form can change. Used to build
// honest before/after previews instead of trusting the requested values.
function snapshotClientFields(user) {
  const source = user && typeof user.toObject === 'function' ? user.toObject() : (user || {});
  const snapshot = {
    identifier: source.identifier ?? '',
    status: source.status ?? '',
    photoUrl: source.profile?.photoUrl ?? null,
    defaultUploadFolder: source.defaultUploadFolder ?? '',
  };
  for (const field of EDITABLE_PROFILE_FIELDS) {
    snapshot[field] = source.profile?.[field] ?? '';
  }
  for (const field of EDITABLE_PREFERENCE_FIELDS) {
    snapshot[field] = source.preferences?.[field] ?? null;
  }
  return snapshot;
}

module.exports = {
  ClientActionError,
  ASSIGNABLE_STATUSES,
  EDITABLE_PROFILE_FIELDS,
  EDITABLE_PREFERENCE_FIELDS,
  createClientAccount,
  snapshotClientFields,
  updateClientAccount,
};

