'use strict';
/**
 * mfa.js — Admin TOTP two-factor authentication (Gate 1 bundle, Jan 1, 2027).
 *
 * Design (Cory-approved template + stack adaptations, Jan 1, 2027):
 *  - Enrollment: a 160-bit base32 TOTP secret is generated, shown ONCE
 *    (otpauth URI + QR + manual-entry secret), and only activated after
 *    the admin proves possession with a valid 6-digit code.
 *  - Storage: the secret is NEVER stored in plaintext. It is encrypted
 *    with AES-256-GCM (unique random IV per secret) under the dedicated
 *    MFA_ENC_KEY environment key and stored with a versioned prefix
 *    ("v1:...") so the key can be rotated later. If MFA_ENC_KEY is not
 *    configured, enrollment REFUSES — there is no plaintext fallback.
 *  - Recovery codes: 10 one-time codes, stored bcrypt-hashed, consumed
 *    atomically (UPDATE ... WHERE used=FALSE) so a code can never be
 *    replayed, even concurrently. Regenerating invalidates the old set.
 *  - Step-up: a FRESH TOTP code (recovery codes are NOT accepted) is
 *    required for large money movements and security-setting changes.
 *    "Fresh" is enforced with an anti-replay watermark: every accepted
 *    TOTP verification records the highest time-step counter consumed
 *    (admins.totp_last_step), and a code from an already-consumed step
 *    is rejected everywhere (login, step-up, settings).
 *  - Logging: structured JSON lines admin_mfa_verified /
 *    admin_mfa_failed / admin_recovery_used (+ admin_mfa_enrolled /
 *    admin_mfa_disabled) carrying request_id + git_sha. Secrets and
 *    codes are NEVER logged.
 *
 * No new dependencies: TOTP/base32 are implemented here on Node's
 * crypto; QR rendering uses the already-present `qrcode` package.
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const config = require('./config');
const buildMeta = require('./build-meta');

// ---------------------------------------------------------------------------
// Structured logging (never log secrets or codes)
// ---------------------------------------------------------------------------
function logMfa(event, req, adminId, detail) {
  const line = {
    ts: new Date().toISOString(),
    event,
    request_id: req && req.requestId ? req.requestId : null,
    git_sha: buildMeta.gitSha,
    admin_id: adminId == null ? null : adminId,
  };
  if (detail) line.detail = detail;
  console.log(JSON.stringify(line));
}

// ---------------------------------------------------------------------------
// base32 (RFC 4648)
// ---------------------------------------------------------------------------
const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  while (out.length % 8 !== 0) out += '=';
  return out;
}
function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/=+$/, '').replace(/[\s-]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

// ---------------------------------------------------------------------------
// TOTP (RFC 6238: HMAC-SHA1, 30-second step, 6 digits)
// ---------------------------------------------------------------------------
const TOTP_STEP_SECONDS = 30;
const TOTP_DIGITS = 6;
function totpForCounter(secretBuf, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}
function currentCounter(nowMs) {
  return Math.floor((nowMs == null ? Date.now() : nowMs) / 1000 / TOTP_STEP_SECONDS);
}
function generateTotpSecret() {
  // 160 bits, per the enrollment spec.
  return crypto.randomBytes(20);
}
function otpauthUri(secretBase32, accountLabel) {
  const issuer = 'MSLink';
  return (
    'otpauth://totp/' +
    encodeURIComponent(issuer + ':' + accountLabel) +
    '?secret=' + secretBase32 +
    '&issuer=' + encodeURIComponent(issuer) +
    '&algorithm=SHA1&digits=' + TOTP_DIGITS +
    '&period=' + TOTP_STEP_SECONDS
  );
}
function normalizeTotpCode(code) {
  return String(code == null ? '' : code).replace(/\s/g, '');
}
function isTotpShaped(code) {
  return /^\d{6}$/.test(normalizeTotpCode(code));
}
/**
 * Match a TOTP code against counters in the ±1 step window, skipping any
 * counter at or below `lastConsumedStep` (the anti-replay watermark).
 * Returns the matched counter, or -1. Callers MUST persist the returned
 * counter as the new watermark when the match is accepted.
 */
function matchTotp(secretBuf, code, lastConsumedStep) {
  const c = normalizeTotpCode(code);
  if (!/^\d{6}$/.test(c)) return -1;
  const now = currentCounter();
  const last = Number(lastConsumedStep) || 0;
  for (const counter of [now, now - 1, now + 1]) {
    if (counter <= last) continue;
    const expected = totpForCounter(secretBuf, counter);
    const a = Buffer.from(expected);
    const b = Buffer.from(c);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return counter;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// Secret encryption at rest: AES-256-GCM, "v1:<iv>:<tag>:<ciphertext>"
// (base64 parts). The versioned prefix lets MFA_ENC_KEY rotate later:
// a future "v2:" decoder can be added without breaking existing rows.
// ---------------------------------------------------------------------------
function encryptionKey() {
  const raw = config.mfa.encKey;
  if (!raw) return null;
  const b64 = Buffer.from(raw, 'base64');
  if (b64.length === 32 && b64.toString('base64').replace(/=+$/, '') === raw.replace(/=+$/, '')) return b64;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) return Buffer.from(raw, 'hex');
  // Any other string: derive a stable 32-byte key from it.
  return crypto.createHash('sha256').update(raw, 'utf8').digest();
}
function encryptSecret(secretBuf) {
  const key = encryptionKey();
  if (!key) throw new Error('MFA_ENC_KEY is not configured');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(secretBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'v1:' + [iv, tag, ct].map((b) => b.toString('base64')).join(':');
}
function decryptSecret(stored) {
  if (!stored) throw new Error('No stored MFA secret');
  const parts = String(stored).split(':');
  if (parts[0] !== 'v1' || parts.length !== 4) throw new Error('Unsupported MFA secret format');
  const key = encryptionKey();
  if (!key) throw new Error('MFA_ENC_KEY is not configured');
  const [iv, tag, ct] = parts.slice(1).map((p) => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

// ---------------------------------------------------------------------------
// Recovery codes: 10 one-time codes "XXXX-XXXX" from an unambiguous
// alphabet (no 0/O/1/I/L). Stored bcrypt-hashed; plaintext is returned
// to the admin exactly once, at generation time.
// ---------------------------------------------------------------------------
const RECOVERY_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const RECOVERY_CODE_COUNT = 10;
function generateRecoveryCodePlaintext() {
  let body = '';
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) body += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  return body.slice(0, 4) + '-' + body.slice(4);
}
function normalizeRecoveryCode(code) {
  return String(code == null ? '' : code).toUpperCase().replace(/[\s-]/g, '');
}
function isRecoveryShaped(code) {
  return /^[A-Z2-9]{8}$/.test(normalizeRecoveryCode(code)) && !isTotpShaped(code);
}
/** Replace the admin's whole recovery set; returns the plaintext codes ONCE. */
async function regenerateRecoveryCodes(pool, adminId) {
  const plaintext = [];
  for (let i = 0; i < RECOVERY_CODE_COUNT; i++) plaintext.push(generateRecoveryCodePlaintext());
  await pool.query('DELETE FROM admin_recovery_codes WHERE admin_id=$1', [adminId]);
  for (const code of plaintext) {
    const hash = await bcrypt.hash(normalizeRecoveryCode(code), 10);
    await pool.query('INSERT INTO admin_recovery_codes (admin_id, code_hash) VALUES ($1,$2)', [adminId, hash]);
  }
  return plaintext;
}
/**
 * Verify + atomically consume a recovery code. The hash match identifies
 * the row; consumption is a single conditional UPDATE so two concurrent
 * requests cannot both spend the same code.
 */
async function consumeRecoveryCode(pool, adminId, code) {
  const normalized = normalizeRecoveryCode(code);
  if (!/^[A-Z2-9]{8}$/.test(normalized)) return false;
  const rows = await pool.query(
    'SELECT id, code_hash FROM admin_recovery_codes WHERE admin_id=$1 AND used=FALSE ORDER BY id',
    [adminId]
  );
  for (const row of rows.rows) {
    if (await bcrypt.compare(normalized, row.code_hash)) {
      const upd = await pool.query(
        'UPDATE admin_recovery_codes SET used=TRUE, used_at=NOW() WHERE id=$1 AND used=FALSE RETURNING id',
        [row.id]
      );
      return upd.rows.length === 1;
    }
  }
  return false;
}
async function recoveryCodesRemaining(pool, adminId) {
  const r = await pool.query(
    'SELECT COUNT(*) AS n FROM admin_recovery_codes WHERE admin_id=$1 AND used=FALSE',
    [adminId]
  );
  return Number(r.rows[0].n);
}

// ---------------------------------------------------------------------------
// Step-up policy for admin money movement
// ---------------------------------------------------------------------------
/** Sum of this admin's recorded money movements inside the rolling window. */
async function moneyMovedInWindow(pool, adminId, windowMs) {
  const since = new Date(Date.now() - windowMs).toISOString();
  const r = await pool.query(
    'SELECT COALESCE(SUM(amount_cents),0) AS total FROM admin_money_actions WHERE admin_id=$1 AND created_at >= $2',
    [adminId, since]
  );
  return Number(r.rows[0].total);
}
async function recordMoneyAction(pool, adminId, orderId, action, amountCents) {
  await pool.query(
    'INSERT INTO admin_money_actions (admin_id, order_id, action, amount_cents) VALUES ($1,$2,$3,$4)',
    [adminId, orderId || null, action, amountCents]
  );
}
/**
 * Decide whether a money movement needs a step-up. Step-up exists only
 * once the admin has TOTP enabled — there is no code to check against
 * before that. Required when the single amount is above the threshold
 * OR the rolling 1-hour cumulative total (prior movements + this one)
 * crosses it — the cumulative arm stops a session from slicing one big
 * release into small ones under the threshold.
 */
async function checkMoneyStepUp(pool, adminRow, amountCents) {
  if (!adminRow || !adminRow.totp_enabled) return { required: false, recentCents: 0 };
  const threshold = config.mfa.stepUpThresholdCents;
  const recentCents = await moneyMovedInWindow(pool, adminRow.id, config.mfa.stepUpWindowMs);
  const required = amountCents > threshold || recentCents + amountCents > threshold;
  return { required, recentCents };
}
/**
 * Verify a FRESH TOTP code for step-up / settings changes. Recovery
 * codes are deliberately NOT accepted here. On success the matched
 * counter is persisted as the new anti-replay watermark.
 */
async function verifyFreshTotp(pool, adminRow, code) {
  if (!adminRow || !adminRow.totp_enabled || !adminRow.totp_secret_enc) return false;
  let secret;
  try {
    secret = decryptSecret(adminRow.totp_secret_enc);
  } catch (e) {
    return false;
  }
  const matched = matchTotp(secret, code, adminRow.totp_last_step);
  if (matched < 0) return false;
  await pool.query('UPDATE admins SET totp_last_step=$1 WHERE id=$2', [matched, adminRow.id]);
  adminRow.totp_last_step = matched;
  return true;
}

module.exports = {
  logMfa,
  base32Encode,
  base32Decode,
  totpForCounter,
  currentCounter,
  generateTotpSecret,
  otpauthUri,
  normalizeTotpCode,
  isTotpShaped,
  isRecoveryShaped,
  matchTotp,
  encryptSecret,
  decryptSecret,
  regenerateRecoveryCodes,
  consumeRecoveryCode,
  recoveryCodesRemaining,
  moneyMovedInWindow,
  recordMoneyAction,
  checkMoneyStepUp,
  verifyFreshTotp,
};
