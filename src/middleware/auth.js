const jwt = require('jsonwebtoken');
const { jwtConfig } = require('../config');
const User = require('../models/User');

// In-memory cache for auth lookups — avoids a DB round-trip on every request.
// TTL is short (30s) so status/isDeleted changes propagate quickly.
const authCache = new Map();
const AUTH_CACHE_TTL = 30_000; // 30 seconds
const AUTH_CACHE_MAX = 500; // cap memory usage

function getCachedAuth(userId) {
  const entry = authCache.get(userId);
  if (!entry) return null;
  if (Date.now() - entry.ts > AUTH_CACHE_TTL) {
    authCache.delete(userId);
    return null;
  }
  return entry.data;
}

function setCacheAuth(userId, data) {
  // Evict oldest entries when cache is full
  if (authCache.size >= AUTH_CACHE_MAX) {
    const firstKey = authCache.keys().next().value;
    authCache.delete(firstKey);
  }
  authCache.set(userId, { data, ts: Date.now() });
}

async function authenticateJWT(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid authorization header' });
  }

  const token = authHeader.substring(7);

  try {
    const decoded = jwt.verify(token, jwtConfig.secret, {
      algorithms: [jwtConfig.algorithm],
    });

    // Check cache first to skip DB round-trip
    let user = getCachedAuth(decoded.sub);
    if (!user) {
      user = await User.findById(decoded.sub).select('status isDeleted').lean().exec();
      if (user) setCacheAuth(decoded.sub, user);
    }

    if (!user || user.isDeleted) {
      authCache.delete(decoded.sub); // invalidate on delete
      return res.status(401).json({ error: 'Account no longer exists' });
    }
    if (user.status === 'SUSPENDED') {
      authCache.delete(decoded.sub); // invalidate on suspension
      return res.status(403).json({ error: 'Account suspended. Please contact support.' });
    }

    req.user = {
      id: decoded.sub,
      role: decoded.role,
      identifier: decoded.identifier,
    };

    next();
  } catch (error) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

module.exports = {
  authenticateJWT,
};





