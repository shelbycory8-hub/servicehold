'use strict';
const jwt = require('jsonwebtoken');
const config = require('../config');

function sign(payload) {
  // Algorithm pinned explicitly (Jan 1, 2027 hardening): never let the
  // token header choose the verification algorithm.
  return jwt.sign(payload, config.jwtSecret, { expiresIn: '7d', algorithm: 'HS256' });
}

/**
 * MFA challenge token (Jan 1, 2027, Gate 1): minted by admin login when
 * the admin has TOTP enabled, INSTEAD of a session token. It carries a
 * distinct `purpose: 'mfa_challenge'` claim and a 5-minute TTL, and is
 * good for exactly one thing — being presented to
 * POST /api/auth/admin/mfa/verify together with the second factor.
 * requireRole below rejects ANY token carrying a purpose claim, so a
 * challenge token can never authenticate a normal route.
 */
function signChallenge(payload) {
  return jwt.sign({ ...payload, purpose: 'mfa_challenge' }, config.jwtSecret, {
    expiresIn: '5m',
    algorithm: 'HS256',
  });
}

function verifyChallenge(token) {
  const decoded = jwt.verify(token || '', config.jwtSecret, { algorithms: ['HS256'] });
  if (decoded.purpose !== 'mfa_challenge') throw new Error('Not an MFA challenge token');
  return decoded;
}

function requireRole(role) {
  return (req, res, next) => {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return res.status(401).json({ error: 'Missing bearer token' });
    try {
      const decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] });
      // Session tokens never carry a purpose claim. Anything that does
      // (today: MFA challenge tokens) is not a session and is rejected
      // by every standard route.
      if (decoded.purpose) return res.status(401).json({ error: 'Invalid or expired token' });
      if (role && decoded.role !== role) return res.status(403).json({ error: 'Forbidden for this role' });
      req.user = decoded;
      next();
    } catch (e) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
  };
}

module.exports = { sign, signChallenge, verifyChallenge, requireRole };
