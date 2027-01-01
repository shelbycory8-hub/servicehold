'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const { pool, audit } = require('../db');
const { sign, signChallenge, verifyChallenge, requireRole } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rate-limit');
const mail = require('../mail');
const config = require('../config');
const mfa = require('../mfa');

const router = express.Router();

// Brute-force / abuse throttles (Jan 1, 2027 hardening). Generous enough
// for real users and the test suites, far too slow for password guessing.
const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, name: 'login' });
const registerLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10, name: 'register' });

// ---------- Provider registration ----------
router.post('/provider/register', registerLimiter, async (req, res) => {
  const { email, password, business_name, owner_name, phone, business_type, tax_id_last4, address } = req.body || {};
  if (!email || !password || !business_name) {
    return res.status(400).json({ error: 'email, password and business_name are required' });
  }
  const existing = await pool.query('SELECT id FROM providers WHERE email=$1', [email.toLowerCase()]);
  if (existing.rows.length) return res.status(409).json({ error: 'An account with that email already exists' });
  const hash = await bcrypt.hash(password, 10);
  const r = await pool.query(
    `INSERT INTO providers (email, password_hash, business_name, owner_name, phone, business_type, tax_id_last4, address, verification_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'submitted') RETURNING id, email, business_name, verification_status`,
    [email.toLowerCase(), hash, business_name, owner_name || '', phone || '', business_type || '', tax_id_last4 || '', address || '']
  );
  const p = r.rows[0];
  await audit(null, `provider:${p.id}`, 'provider_registered', p.email);
  // Welcome email — fire-and-forget (deliberately NOT awaited): a mail
  // failure must never fail or delay the signup response. sendWelcomeEmail
  // never throws, and with no RESEND_API_KEY configured it is log-only.
  mail.sendWelcomeEmail({ email: p.email, business_name: p.business_name, owner_name: owner_name || '' });
  res.status(201).json({ token: sign({ role: 'provider', id: p.id, email: p.email }), provider: p });
});

router.post('/provider/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  const r = await pool.query('SELECT * FROM providers WHERE email=$1', [(email || '').toLowerCase()]);
  const p = r.rows[0];
  if (!p || !(await bcrypt.compare(password || '', p.password_hash))) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  res.json({
    token: sign({ role: 'provider', id: p.id, email: p.email }),
    provider: { id: p.id, email: p.email, business_name: p.business_name, verification_status: p.verification_status, stripe_account_id: p.stripe_account_id },
  });
});

// ---------- Admin login ----------
// With TOTP enabled, a correct password does NOT mint a session token:
// the response carries a 5-minute MFA challenge token instead, and the
// session JWT is minted only by POST /admin/mfa/verify after the second
// factor checks out (see src/mfa.js).
router.post('/admin/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  const r = await pool.query('SELECT * FROM admins WHERE email=$1', [(email || '').toLowerCase()]);
  const a = r.rows[0];
  if (!a || !(await bcrypt.compare(password || '', a.password_hash))) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  if (a.totp_enabled) {
    if (!config.mfa.enabled) {
      // Fail closed: the admin enrolled a secret we can no longer
      // decrypt (MFA_ENC_KEY missing/rotated wrong). Never silently
      // downgrade a money-moving account to password-only.
      console.error('[mfa] Admin ' + a.id + ' has TOTP enabled but MFA_ENC_KEY is not configured — login refused.');
      mfa.logMfa('admin_mfa_failed', req, a.id, 'enc_key_missing');
      return res.status(503).json({ error: 'Two-factor authentication is temporarily unavailable. Contact the platform operator.' });
    }
    return res.json({
      mfa_required: true,
      challenge_token: signChallenge({ role: 'admin', id: a.id, email: a.email }),
      admin: { id: a.id, email: a.email, name: a.name },
    });
  }
  res.json({ token: sign({ role: 'admin', id: a.id, email: a.email }), admin: { id: a.id, email: a.email, name: a.name } });
});

// Second factor for admin login: TOTP code or a one-time recovery code,
// presented with the challenge token from /admin/login. Rate-limited by
// the same login limiter as the password step.
router.post('/admin/mfa/verify', loginLimiter, async (req, res) => {
  const { challenge_token, code } = req.body || {};
  let claims;
  try {
    claims = verifyChallenge(challenge_token);
  } catch (e) {
    mfa.logMfa('admin_mfa_failed', req, null, 'bad_challenge');
    return res.status(401).json({ error: 'Verification session expired. Log in again.' });
  }
  const r = await pool.query('SELECT * FROM admins WHERE id=$1', [claims.id]);
  const a = r.rows[0];
  if (!a || !a.totp_enabled) {
    mfa.logMfa('admin_mfa_failed', req, claims.id, 'not_enrolled');
    return res.status(401).json({ error: 'Invalid verification code' });
  }
  // TOTP first (with anti-replay watermark consumption).
  if (mfa.isTotpShaped(code)) {
    let secret = null;
    try { secret = mfa.decryptSecret(a.totp_secret_enc); } catch (e) { /* falls through to failure */ }
    const matched = secret ? mfa.matchTotp(secret, code, a.totp_last_step) : -1;
    if (matched >= 0) {
      await pool.query('UPDATE admins SET totp_last_step=$1 WHERE id=$2', [matched, a.id]);
      mfa.logMfa('admin_mfa_verified', req, a.id, 'totp');
      return res.json({
        token: sign({ role: 'admin', id: a.id, email: a.email }),
        admin: { id: a.id, email: a.email, name: a.name },
      });
    }
  } else if (mfa.isRecoveryShaped(code)) {
    // Recovery codes are for LOGIN only — never for step-up.
    if (await mfa.consumeRecoveryCode(pool, a.id, code)) {
      mfa.logMfa('admin_recovery_used', req, a.id);
      mfa.logMfa('admin_mfa_verified', req, a.id, 'recovery');
      return res.json({
        token: sign({ role: 'admin', id: a.id, email: a.email }),
        admin: { id: a.id, email: a.email, name: a.name },
      });
    }
  }
  mfa.logMfa('admin_mfa_failed', req, a.id, 'bad_code');
  return res.status(401).json({ error: 'Invalid verification code' });
});

// ---------- Provider profile ----------
router.get('/provider/me', requireRole('provider'), async (req, res) => {
  const r = await pool.query(
    'SELECT id, email, business_name, owner_name, phone, business_type, verification_status, stripe_account_id, plan, plan_status, trial_ends_at, pro_started_at, intro_ends_at, created_at FROM providers WHERE id=$1',
    [req.user.id]
  );
  if (!r.rows.length) return res.status(404).json({ error: 'Provider not found' });
  res.json({ provider: r.rows[0] });
});

router.put('/provider/me', requireRole('provider'), async (req, res) => {
  const { business_name, owner_name, phone, business_type, address, stripe_account_id } = req.body || {};
  const r = await pool.query(
    `UPDATE providers SET business_name=COALESCE($1,business_name), owner_name=COALESCE($2,owner_name),
       phone=COALESCE($3,phone), business_type=COALESCE($4,business_type), address=COALESCE($5,address),
       stripe_account_id=COALESCE($6,stripe_account_id)
     WHERE id=$7 RETURNING id, email, business_name, owner_name, phone, business_type, verification_status, stripe_account_id`,
    [business_name, owner_name, phone, business_type, address, stripe_account_id, req.user.id]
  );
  res.json({ provider: r.rows[0] });
});

module.exports = router;
