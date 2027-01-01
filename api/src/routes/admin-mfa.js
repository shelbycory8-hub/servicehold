'use strict';
/**
 * admin-mfa.js — Admin TOTP enrollment + MFA settings (Gate 1, Jan 1, 2027).
 *
 * Mounted at /api/admin/mfa behind an admin session. Endpoints:
 *   GET  /status               — is TOTP on? how many recovery codes left?
 *   POST /enroll/start         — stage a new secret; returns the otpauth
 *                                URI, a QR data URL and the base32 secret
 *                                (shown ONCE). Re-enrolling while TOTP is
 *                                already on is an MFA-settings change and
 *                                requires a step-up code.
 *   POST /enroll/verify        — prove possession of the staged secret
 *                                with a valid code; only then does
 *                                totp_enabled flip TRUE and the first set
 *                                of recovery codes get generated.
 *   POST /recovery/regenerate  — step-up (fresh TOTP) required; the old
 *                                set is invalidated, new codes shown once.
 *   POST /disable              — step-up (fresh TOTP) required.
 *   PUT  /email                — step-up (fresh TOTP) required.
 *
 * If MFA_ENC_KEY is not configured, enrollment refuses outright (503 +
 * a clear log line): TOTP secrets are never stored in plaintext.
 */
const express = require('express');
const QRCode = require('qrcode');
const { pool } = require('../db');
const { requireRole } = require('../middleware/auth');
const { rateLimit } = require('../middleware/rate-limit');
const config = require('../config');
const mfa = require('../mfa');

const router = express.Router();
router.use(requireRole('admin'));

// Code-guessing throttle for the verify/settings endpoints.
const mfaLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 20, name: 'admin-mfa' });

async function loadAdmin(id) {
  const r = await pool.query('SELECT * FROM admins WHERE id=$1', [id]);
  return r.rows[0] || null;
}

/**
 * Step-up gate for settings changes: a FRESH TOTP code in
 * req.body.stepup_code. Recovery codes are NOT accepted. Returns true
 * when the request may proceed; otherwise the response is already sent.
 */
async function requireStepUp(req, res) {
  const a = await loadAdmin(req.user.id);
  if (!a) {
    res.status(404).json({ error: 'Admin not found' });
    return false;
  }
  if (!a.totp_enabled) return true; // nothing enrolled yet — nothing to step up against
  const code = (req.body || {}).stepup_code;
  if (!code) {
    res.status(403).json({
      error: 'A fresh authenticator code is required for this change.',
      step_up_required: true,
    });
    return false;
  }
  if (!(await mfa.verifyFreshTotp(pool, a, code))) {
    mfa.logMfa('admin_mfa_failed', req, a.id, 'stepup_settings');
    res.status(403).json({
      error: 'That authenticator code was not accepted. Enter the current code from your app.',
      step_up_required: true,
    });
    return false;
  }
  mfa.logMfa('admin_mfa_verified', req, a.id, 'stepup_settings');
  return true;
}

router.get('/status', async (req, res) => {
  const a = await loadAdmin(req.user.id);
  if (!a) return res.status(404).json({ error: 'Admin not found' });
  res.json({
    totp_enabled: !!a.totp_enabled,
    enrollment_available: config.mfa.enabled,
    recovery_codes_remaining: a.totp_enabled ? await mfa.recoveryCodesRemaining(pool, a.id) : 0,
  });
});

router.post('/enroll/start', mfaLimiter, async (req, res) => {
  if (!config.mfa.enabled) {
    console.error('[mfa] Enrollment refused for admin ' + req.user.id + ': MFA_ENC_KEY is not configured. Set MFA_ENC_KEY (see api/.env.example) and restart — TOTP secrets are never stored in plaintext.');
    return res.status(503).json({
      error: 'Two-factor enrollment is unavailable: the server has no MFA encryption key configured (MFA_ENC_KEY).',
    });
  }
  const a = await loadAdmin(req.user.id);
  if (!a) return res.status(404).json({ error: 'Admin not found' });
  // Replacing an ACTIVE authenticator is a security-settings change.
  if (a.totp_enabled && !(await requireStepUp(req, res))) return;

  const secret = mfa.generateTotpSecret();
  const secretB32 = mfa.base32Encode(secret);
  const enc = mfa.encryptSecret(secret);
  await pool.query('UPDATE admins SET totp_pending_enc=$1 WHERE id=$2', [enc, a.id]);
  const uri = mfa.otpauthUri(secretB32, a.email);
  let qr = null;
  try {
    qr = await QRCode.toDataURL(uri, { margin: 1, width: 220 });
  } catch (e) {
    // QR is a convenience; the URI + manual secret still enroll fine.
    console.error('[mfa] QR generation failed:', e.message);
  }
  // The base32 secret is returned exactly here and never again.
  res.json({ otpauth_uri: uri, qr_data_url: qr, secret: secretB32 });
});

router.post('/enroll/verify', mfaLimiter, async (req, res) => {
  const a = await loadAdmin(req.user.id);
  if (!a) return res.status(404).json({ error: 'Admin not found' });
  if (!a.totp_pending_enc) {
    return res.status(409).json({ error: 'No enrollment in progress. Start enrollment first.' });
  }
  let secret = null;
  try { secret = mfa.decryptSecret(a.totp_pending_enc); } catch (e) { /* handled below */ }
  const matched = secret ? mfa.matchTotp(secret, (req.body || {}).code, a.totp_last_step) : -1;
  if (matched < 0) {
    mfa.logMfa('admin_mfa_failed', req, a.id, 'enroll_verify');
    return res.status(401).json({ error: 'That code was not accepted. Check the time on your phone and try the current code.' });
  }
  await pool.query(
    'UPDATE admins SET totp_secret_enc=totp_pending_enc, totp_pending_enc=\'\', totp_enabled=TRUE, totp_last_step=$1 WHERE id=$2',
    [matched, a.id]
  );
  const recoveryCodes = await mfa.regenerateRecoveryCodes(pool, a.id);
  mfa.logMfa('admin_mfa_enrolled', req, a.id);
  mfa.logMfa('admin_mfa_verified', req, a.id, 'enroll');
  // Recovery codes are shown exactly once — here.
  res.json({ ok: true, totp_enabled: true, recovery_codes: recoveryCodes });
});

router.post('/recovery/regenerate', mfaLimiter, async (req, res) => {
  const a = await loadAdmin(req.user.id);
  if (!a) return res.status(404).json({ error: 'Admin not found' });
  if (!a.totp_enabled) return res.status(409).json({ error: 'Two-factor authentication is not enabled.' });
  if (!(await requireStepUp(req, res))) return;
  const recoveryCodes = await mfa.regenerateRecoveryCodes(pool, a.id);
  res.json({ ok: true, recovery_codes: recoveryCodes });
});

router.post('/disable', mfaLimiter, async (req, res) => {
  const a = await loadAdmin(req.user.id);
  if (!a) return res.status(404).json({ error: 'Admin not found' });
  if (!a.totp_enabled) return res.status(409).json({ error: 'Two-factor authentication is not enabled.' });
  if (!(await requireStepUp(req, res))) return;
  await pool.query(
    'UPDATE admins SET totp_enabled=FALSE, totp_secret_enc=\'\', totp_pending_enc=\'\' WHERE id=$1',
    [a.id]
  );
  await pool.query('DELETE FROM admin_recovery_codes WHERE admin_id=$1', [a.id]);
  mfa.logMfa('admin_mfa_disabled', req, a.id);
  res.json({ ok: true, totp_enabled: false });
});

router.put('/email', mfaLimiter, async (req, res) => {
  const { email } = req.body || {};
  const clean = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clean)) {
    return res.status(400).json({ error: 'Enter a valid email address.' });
  }
  if (!(await requireStepUp(req, res))) return;
  const dupe = await pool.query('SELECT id FROM admins WHERE email=$1 AND id<>$2', [clean, req.user.id]);
  if (dupe.rows.length) return res.status(409).json({ error: 'Another admin already uses that email.' });
  await pool.query('UPDATE admins SET email=$1 WHERE id=$2', [clean, req.user.id]);
  res.json({ ok: true, email: clean });
});

module.exports = router;
