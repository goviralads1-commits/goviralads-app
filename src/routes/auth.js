const express = require('express');
const User = require('../models/User');
const { verifyPassword, hashPassword } = require('../services/passwordService');
const { signAuthToken } = require('../services/jwtService');
const emailService = require('../services/emailService');

const router = express.Router();

// New client signup notifications go to the documented admin notification
// inbox (ADMIN_EMAIL), defaulting to info@goviralads.com. The main-admin
// login identifier is intentionally not used here: it is the CRM login
// (admin@goviralads.com), not the signup notification recipient.
const DEFAULT_ADMIN_NOTIFICATION_EMAIL = 'info@goviralads.com';
const ADMIN_LOGIN_EMAIL = 'admin@goviralads.com';
const getSignupNotificationRecipient = () => {
  const configured = (process.env.ADMIN_EMAIL || '').trim();
  if (configured.toLowerCase() === ADMIN_LOGIN_EMAIL) {
    console.warn('[ACCOUNT EMAIL] ADMIN_EMAIL is the admin login address; using info@goviralads.com for signup notifications');
    return DEFAULT_ADMIN_NOTIFICATION_EMAIL;
  }
  return emailService.isValidEmail(configured) ? configured : DEFAULT_ADMIN_NOTIFICATION_EMAIL;
};

// POST /auth/register - Public client self-registration
router.post('/register', async (req, res) => {
  try {
    const { name, company, email, phone, password } = req.body || {};

    // Validation
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const cleanEmail = email.trim().toLowerCase();

    // Check if email already exists
    const existingUser = await User.findOne({ identifier: cleanEmail, isDeleted: { $ne: true } });
    if (existingUser) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    // Business decision: self-registration stays gated. Every new client is
    // created PENDING_APPROVAL and cannot sign in until an admin reviews the
    // submitted details and approves the account from the Admin panel
    // (POST /admin/pending-clients/:clientId/approve sets ACTIVE). Do not flip
    // this to ACTIVE: login rejects PENDING_APPROVAL by design.
    const passwordHash = await hashPassword(password);
    const user = await User.create({
      identifier: cleanEmail,
      passwordHash,
      role: 'CLIENT',
      status: 'PENDING_APPROVAL',
      profile: {
        name: name.trim(),
        phone: phone?.trim() || '',
        company: company?.trim() || '',
      },
    });

    console.log(`[REGISTER] New client registration: ${cleanEmail} (ID: ${user._id})`);

    // Tell the admin that a registration is waiting for review. This runs
    // AFTER the account is persisted as PENDING_APPROVAL and is fire-and-forget:
    // a mail outage must never turn a successful registration into an error.
    try {
      const adminEmail = getSignupNotificationRecipient();
      if (!(process.env.ADMIN_EMAIL || '').trim()) {
        console.warn('[ACCOUNT EMAIL] ADMIN_EMAIL not set; using default admin notification address');
      }
      void emailService.notifyAccount('registration-admin', adminEmail, () =>
        emailService.sendRegistrationPendingAdmin(adminEmail, {
          appName: process.env.EMAIL_FROM_NAME || 'Go Viral Ads',
          customerName: user.profile?.name || name.trim(),
          customerEmail: cleanEmail,
          customerPhone: user.profile?.phone || '',
          customerCompany: user.profile?.company || '',
          registeredAt: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
          adminUrl: `${process.env.ADMIN_URL || 'https://admin.goviralads.com'}/dashboard`,
        }, { idempotencyKey: `admin-new-registration-${user._id}` })
      );
    } catch (err) {
      console.error('[ACCOUNT EMAIL] registration-admin failed:', err.message);
    }

    res.status(201).json({
      success: true,
      message: 'Registration received. Your account is pending admin approval; you will be able to sign in once it is approved.',
      userId: user._id,
    });
  } catch (err) {
    console.error('[REGISTER] Error:', err.message);
    res.status(500).json({ error: 'Registration failed. Please try again.' });
  }
});

router.post('/login', async (req, res) => {
  console.log('==================== LOGIN HIT ====================');
  console.log('[LOGIN] Request received at:', new Date().toISOString());
  try {
    const { identifier, password } = req.body;

    console.log('[LOGIN] ========== NEW LOGIN ATTEMPT ==========');
    console.log('[LOGIN] Raw email received:', identifier ? 'YES' : 'NO');
    console.log('[LOGIN] Raw password received:', password ? 'YES' : 'NO');
    console.log('[LOGIN] Password length:', password ? password.length : 0);
    console.log('[LOGIN] Request from:', req.get('user-agent'));
    console.log('[LOGIN] Origin:', req.get('origin'));
    console.log('[LOGIN] IP:', req.ip || req.connection.remoteAddress);

    if (!identifier || !password) {
      console.log('[LOGIN] ❌ Missing credentials');
      return res.status(400).json({ error: 'Identifier and password are required' });
    }

    // Trim whitespace and remove invisible characters
    const cleanIdentifier = identifier.trim().toLowerCase();
    const cleanPassword = password.trim();

    console.log('[LOGIN] Trimmed email:', cleanIdentifier);
    console.log('[LOGIN] Trimmed password length:', cleanPassword.length);

    const user = await User.findOne({ 
      identifier: cleanIdentifier,
      isDeleted: { $ne: true }  // Exclude soft-deleted users
    }).exec();
    if (!user) {
      console.log('[LOGIN] ❌ User not found:', cleanIdentifier);
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    console.log('[LOGIN] ✓ User found - Role:', user.role, 'Status:', user.status);

    if (user.status === 'PENDING_APPROVAL') {
      console.log('[LOGIN] ❌ Account pending approval');
      return res.status(403).json({ error: 'Your account is awaiting admin approval.', pendingApproval: true });
    }

    if (user.status !== 'ACTIVE') {
      console.log('[LOGIN] ❌ Account disabled');
      return res.status(403).json({ error: 'Account is disabled' });
    }

    const isValidPassword = await verifyPassword(cleanPassword, user.passwordHash);
    console.log('[LOGIN] bcrypt verification result:', isValidPassword);
    
    if (!isValidPassword) {
      console.log('[LOGIN] ❌ Password mismatch for:', cleanIdentifier);
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = signAuthToken(user);
    console.log('[LOGIN] ✓ JWT token generated');
    console.log('[LOGIN] ✓ Token length:', token ? token.length : 0);
    console.log('[LOGIN] ✓✓✓ SUCCESS - Sending response');
    console.log('[LOGIN] ==========================================');
    
    res.status(200).json({ 
      token, 
      user: { 
        id: user._id, 
        identifier: user.identifier, 
        role: user.role, 
        status: user.status 
      } 
    });
  } catch (error) {
    console.error('[LOGIN] ❌❌❌ EXCEPTION:', error.message);
    console.error('[LOGIN] Stack:', error.stack);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;





