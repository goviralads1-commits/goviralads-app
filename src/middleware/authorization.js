// Role and main-admin guards.
// These middlewares assume authenticateJWT has already run
// and populated req.user with { id, role, identifier }.

const { ROLES, isClientRole, isAdminRole, isMainAdminIdentifier } = require('../config');
const User = require('../models/User');

function ensureAuthenticated(req, res, next) {
  if (!req.user || !req.user.id || !req.user.role) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  return next();
}

function requireClient(req, res, next) {
  if (!req.user || !isClientRole(req.user.role)) {
    return res.status(403).json({ error: 'CLIENT role required' });
  }
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.user || !isAdminRole(req.user.role)) {
    return res.status(403).json({ error: 'ADMIN role required' });
  }
  return next();
}

function requireMainAdmin(req, res, next) {
  if (!req.user || !isAdminRole(req.user.role)) {
    return res.status(403).json({ error: 'MAIN ADMIN required' });
  }

  const identifier = req.user.identifier;

  if (!identifier || !isMainAdminIdentifier(identifier)) {
    return res.status(403).json({ error: 'MAIN ADMIN required' });
  }

  return next();
}

// Strict Main Admin account check used by AI review/delivery routes.
// The configured main-admin identifier is necessary but not sufficient: the
// account must also be an active, non-deleted ADMIN without a custom role.
function isMainAdminAccountRecord(user) {
  if (!user) return false;
  if (user.role !== ROLES.ADMIN) return false;
  if (user.isDeleted === true) return false;
  if (user.customRole) return false;
  if (user.status && user.status !== 'ACTIVE') return false;
  return Boolean(user.identifier && isMainAdminIdentifier(user.identifier));
}

async function requireMainAdminAccount(req, res, next) {
  try {
    if (!req.user || !req.user.id || !isAdminRole(req.user.role)) {
      return res.status(403).json({ error: 'MAIN ADMIN required' });
    }

    const user = await User.findById(req.user.id)
      .select('role identifier customRole status isDeleted')
      .lean()
      .exec();

    if (!isMainAdminAccountRecord(user)) {
      return res.status(403).json({ error: 'MAIN ADMIN required' });
    }
    if (!req.user.identifier || req.user.identifier !== user.identifier) {
      return res.status(403).json({ error: 'MAIN ADMIN required' });
    }

    req.mainAdmin = { id: String(user._id), identifier: user.identifier };
    return next();
  } catch (err) {
    return res.status(500).json({ error: 'Authorization check failed' });
  }
}

module.exports = {
  ensureAuthenticated,
  requireClient,
  requireAdmin,
  requireMainAdmin,
  requireMainAdminAccount,
  isMainAdminAccountRecord,
};
