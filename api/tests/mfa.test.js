'use strict';
/**
 * mfa.test.js — Admin TOTP MFA suite (Gate 1, Jan 1, 2027).
 *
 * Runs against a fresh seeded backend in SIMULATION mode with
 * MFA_ENC_KEY configured (see tests/run-mfa.sh, port 3400). Covers:
 *   - enrollment refuses when MFA_ENC_KEY is unset (second server)
 *   - enrollment activates ONLY after a valid code (wrong code first)
 *   - login with MFA on returns a challenge, never a session token
 *   - challenge tokens are rejected by ordinary routes; expired
 *     challenges are rejected by the verify endpoint
 *   - recovery codes work exactly once; never for step-up
 *   - step-up triggers on a single $1,001 decision and on a cumulative
 *     burst of sub-threshold decisions (3 x $400) inside an hour
 *   - settings changes (recovery regenerate, email) require step-up
 *   - MFA verify is rate-limited by the shared login limiter
 *   - structured log events are emitted (checked by run-mfa.sh)
 *
 * TOTP codes are generated independently of src/mfa.js (own base32 +
 * HMAC-SHA1 implementation below) so the suite is a black-box check.
 * Because the server consumes each accepted code's time-step
 * (anti-replay watermark), freshCode() hands out unconsumed counters
 * in increasing order, waiting for the next 30s step when a window is
 * exhausted — exactly what a real authenticator roll looks like.
 */
const crypto = require('crypto');
const { spawn } = require('child_process');
const path = require('path');
const jwt = require('jsonwebtoken');

const BASE = process.env.BASE || 'http://localhost:3400';
const JWT_SECRET = process.env.JWT_SECRET || 'mfa-test-secret';
const ADMIN_EMAIL = 'admin@servicehold.example';
const ADMIN_PASSWORD = 'admin123';

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function req(method, p, { token, body } = {}) {
  const res = await fetch(BASE + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// ---- independent TOTP (RFC 4226/6238) over the enrolled base32 secret ----
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Decode(str) {
  const clean = str.toUpperCase().replace(/=+$/, '');
  let bits = 0, value = 0;
  const bytes = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(bytes);
}
let secretBuf = null;
function totpAt(counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const o = h[h.length - 1] & 0x0f;
  const n = ((h[o] & 0x7f) << 24) | ((h[o + 1] & 0xff) << 16) | ((h[o + 2] & 0xff) << 8) | (h[o + 3] & 0xff);
  return String(n % 1000000).padStart(6, '0');
}
const nowCounter = () => Math.floor(Date.now() / 30000);
let lastHanded = 0;
async function freshCode() {
  for (;;) {
    const now = nowCounter();
    for (const c of [now - 1, now, now + 1]) {
      if (c > lastHanded) { lastHanded = c; return totpAt(c); }
    }
    const waitMs = (30 - ((Date.now() / 1000) % 30)) * 1000 + 400;
    await sleep(waitMs);
  }
}
function wrongCode() {
  const valid = new Set([totpAt(nowCounter() - 1), totpAt(nowCounter()), totpAt(nowCounter() + 1)]);
  let c = '000000';
  while (valid.has(c)) c = String(Math.floor(Math.random() * 1000000)).padStart(6, '0');
  return c;
}

// ---- flow helpers ----
async function adminLogin() {
  return req('POST', '/api/auth/admin/login', { body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD } });
}
async function registerProvider(tag) {
  const email = `mfa-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@example.com`;
  const r = await req('POST', '/api/auth/provider/register', {
    body: { email, password: 'password123', business_name: 'MFA ' + tag },
  });
  if (r.status !== 201) throw new Error('register failed: ' + JSON.stringify(r.data));
  return { token: r.data.token, id: r.data.provider.id };
}
async function makeDisputedOrder(provider, amountCents) {
  const o = await req('POST', '/api/provider/orders', {
    token: provider.token,
    body: {
      customer_name: 'MFA Customer', customer_email: 'cust@example.com',
      service_title: 'MFA Test Job', agreement: 'Test agreement.', amount_cents: amountCents,
    },
  });
  if (o.status !== 201) throw new Error('order failed: ' + JSON.stringify(o.data));
  const order = o.data.order;
  await req('POST', `/api/pay/${order.pay_token}/charge`);
  const d = await req('POST', `/api/pay/${order.pay_token}/dispute`, {
    body: { reason: 'The provider never showed up for the appointment and I want a refund.' },
  });
  if (d.status !== 200 && d.status !== 201) throw new Error('dispute failed: ' + JSON.stringify(d.data));
  return order;
}

async function main() {
  console.log('MSLink admin MFA suite against ' + BASE + '\n');

  // ---------- A: baseline — no MFA yet, password-only login ----------
  console.log('--- A: baseline password-only login ---');
  const base = await adminLogin();
  check('A1 login returns a session token before MFA enrollment', base.status === 200 && !!base.data.token);
  let session = base.data.token;
  const tx = await req('GET', '/api/admin/transactions', { token: session });
  check('A2 session token reaches admin routes', tx.status === 200);
  const st0 = await req('GET', '/api/admin/mfa/status', { token: session });
  check('A3 MFA status reports disabled + enrollment available', st0.data.totp_enabled === false && st0.data.enrollment_available === true);

  // ---------- B: no MFA_ENC_KEY -> enrollment refuses ----------
  console.log('--- B: enrollment refuses without MFA_ENC_KEY ---');
  const noKey = spawn('node', ['src/dev-run.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, PORT: '3401', PUBLIC_BASE_URL: 'http://localhost:3401', MFA_ENC_KEY: '', DATABASE_URL: '' },
    stdio: 'ignore',
  });
  try {
    let up = false;
    for (let i = 0; i < 30 && !up; i++) {
      try { const h = await fetch('http://localhost:3401/api/health'); up = h.ok; } catch (e) { await sleep(500); }
    }
    check('B1 no-key server booted', up);
    const l = await fetch('http://localhost:3401/api/auth/admin/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    }).then((r) => r.json());
    const s = await fetch('http://localhost:3401/api/admin/mfa/enroll/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + l.token },
      body: '{}',
    });
    const sBody = await s.json().catch(() => ({}));
    check('B2 enroll/start refuses (503) when MFA_ENC_KEY is unset', s.status === 503, 'HTTP ' + s.status);
    check('B3 refusal names the missing key', /MFA_ENC_KEY/.test(sBody.error || ''), sBody.error || '');
  } finally {
    noKey.kill();
  }

  // ---------- C: enrollment activates ONLY after a valid code ----------
  console.log('--- C: enrollment requires a valid code ---');
  const start = await req('POST', '/api/admin/mfa/enroll/start', { token: session, body: {} });
  check('C1 enroll/start returns otpauth URI + QR + one-time secret',
    start.status === 200 && /^otpauth:\/\/totp\//.test(start.data.otpauth_uri || '') && !!start.data.qr_data_url && !!start.data.secret);
  secretBuf = base32Decode(start.data.secret);
  const badVerify = await req('POST', '/api/admin/mfa/enroll/verify', { token: session, body: { code: wrongCode() } });
  check('C2 enroll/verify rejects a wrong code', badVerify.status === 401);
  const stC = await req('GET', '/api/admin/mfa/status', { token: session });
  check('C3 TOTP still disabled after the wrong code', stC.data.totp_enabled === false);
  const loginC = await adminLogin();
  check('C4 login is still password-only (no half-enabled state)', loginC.status === 200 && !!loginC.data.token && !loginC.data.mfa_required);
  const goodVerify = await req('POST', '/api/admin/mfa/enroll/verify', { token: session, body: { code: await freshCode() } });
  check('C5 enroll/verify accepts the valid code', goodVerify.status === 200 && goodVerify.data.totp_enabled === true);
  const recoveryCodes = goodVerify.data.recovery_codes || [];
  check('C6 enrollment issues exactly 10 recovery codes', recoveryCodes.length === 10, 'got ' + recoveryCodes.length);

  // ---------- D: login challenge — no session until the second factor ----------
  console.log('--- D: login challenge flow ---');
  const chal = await adminLogin();
  check('D1 login returns mfa_required + challenge, NO session token',
    chal.status === 200 && chal.data.mfa_required === true && !!chal.data.challenge_token && !chal.data.token);
  const challenge = chal.data.challenge_token;
  const asBearer = await req('GET', '/api/admin/transactions', { token: challenge });
  check('D2 challenge token is rejected by admin routes', asBearer.status === 401);
  const asBearer2 = await req('GET', '/api/admin/mfa/status', { token: challenge });
  check('D3 challenge token is rejected by MFA settings routes', asBearer2.status === 401);
  const wrongVerify = await req('POST', '/api/auth/admin/mfa/verify', { body: { challenge_token: challenge, code: wrongCode() } });
  check('D4 verify rejects a wrong TOTP code', wrongVerify.status === 401);
  const expired = jwt.sign(
    { role: 'admin', id: 1, email: ADMIN_EMAIL, purpose: 'mfa_challenge' },
    JWT_SECRET, { algorithm: 'HS256', expiresIn: '-10s' }
  );
  const expVerify = await req('POST', '/api/auth/admin/mfa/verify', { body: { challenge_token: expired, code: '123456' } });
  check('D5 verify rejects an expired challenge (5-minute TTL)', expVerify.status === 401);
  const okVerify = await req('POST', '/api/auth/admin/mfa/verify', { body: { challenge_token: challenge, code: await freshCode() } });
  check('D6 verify with a valid code mints the session token', okVerify.status === 200 && !!okVerify.data.token);
  session = okVerify.data.token;

  // ---------- E: step-up — cumulative burst of sub-threshold releases ----------
  console.log('--- E: step-up cumulative burst (3 x $400) ---');
  const prov = await registerProvider('burst');
  const burstOrders = [];
  for (let i = 0; i < 3; i++) burstOrders.push(await makeDisputedOrder(prov, 40000));
  const b1 = await req('POST', `/api/admin/transactions/${burstOrders[0].id}/resolve`, { token: session, body: { decision: 'release' } });
  check('E1 first $400 release needs no step-up', b1.status === 200, 'HTTP ' + b1.status);
  const b2 = await req('POST', `/api/admin/transactions/${burstOrders[1].id}/resolve`, { token: session, body: { decision: 'release' } });
  check('E2 second $400 release ($800 cumulative) needs no step-up', b2.status === 200, 'HTTP ' + b2.status);
  const b3 = await req('POST', `/api/admin/transactions/${burstOrders[2].id}/resolve`, { token: session, body: { decision: 'release' } });
  check('E3 third $400 release ($1,200 cumulative) demands step-up', b3.status === 403 && b3.data.step_up_required === true, 'HTTP ' + b3.status);
  const stE = await req('GET', '/api/admin/mfa/status', { token: session });
  const remainingBefore = stE.data.recovery_codes_remaining;
  const b3recovery = await req('POST', `/api/admin/transactions/${burstOrders[2].id}/resolve`, {
    token: session, body: { decision: 'release', stepup_code: recoveryCodes[1] },
  });
  check('E4 a recovery code does NOT satisfy step-up', b3recovery.status === 403, 'HTTP ' + b3recovery.status);
  const stE2 = await req('GET', '/api/admin/mfa/status', { token: session });
  check('E5 the failed step-up did not consume the recovery code', stE2.data.recovery_codes_remaining === remainingBefore);
  const b3ok = await req('POST', `/api/admin/transactions/${burstOrders[2].id}/resolve`, {
    token: session, body: { decision: 'release', stepup_code: await freshCode() },
  });
  check('E6 a fresh TOTP code satisfies the burst step-up', b3ok.status === 200, 'HTTP ' + b3ok.status);

  // ---------- F: step-up — single decision above $1,000 ----------
  console.log('--- F: step-up single amount ($1,001) ---');
  const big = await makeDisputedOrder(prov, 100100);
  const f1 = await req('POST', `/api/admin/transactions/${big.id}/resolve`, { token: session, body: { decision: 'release' } });
  check('F1 $1,001 release without a code is refused (403 step_up_required)', f1.status === 403 && f1.data.step_up_required === true);
  const f2 = await req('POST', `/api/admin/transactions/${big.id}/resolve`, {
    token: session, body: { decision: 'release', stepup_code: await freshCode() },
  });
  check('F2 $1,001 release with a fresh TOTP code succeeds', f2.status === 200, 'HTTP ' + f2.status);

  // ---------- G: recovery codes — login once, never twice ----------
  console.log('--- G: recovery code login ---');
  const gLogin = await adminLogin();
  const gUse = await req('POST', '/api/auth/admin/mfa/verify', { body: { challenge_token: gLogin.data.challenge_token, code: recoveryCodes[0] } });
  check('G1 a recovery code completes login', gUse.status === 200 && !!gUse.data.token);
  const gLogin2 = await adminLogin();
  const gReuse = await req('POST', '/api/auth/admin/mfa/verify', { body: { challenge_token: gLogin2.data.challenge_token, code: recoveryCodes[0] } });
  check('G2 the same recovery code can never be used twice', gReuse.status === 401);
  const stG = await req('GET', '/api/admin/mfa/status', { token: session });
  check('G3 exactly one recovery code was consumed', stG.data.recovery_codes_remaining === 9, 'remaining=' + stG.data.recovery_codes_remaining);

  // ---------- H: settings changes require step-up ----------
  console.log('--- H: settings step-up ---');
  const hNo = await req('POST', '/api/admin/mfa/recovery/regenerate', { token: session, body: {} });
  check('H1 recovery regeneration without step-up is refused', hNo.status === 403 && hNo.data.step_up_required === true);
  const hRec = await req('POST', '/api/admin/mfa/recovery/regenerate', { token: session, body: { stepup_code: recoveryCodes[2] } });
  check('H2 recovery regeneration rejects a recovery code as step-up', hRec.status === 403);
  const hOk = await req('POST', '/api/admin/mfa/recovery/regenerate', { token: session, body: { stepup_code: await freshCode() } });
  check('H3 recovery regeneration with a fresh TOTP code succeeds', hOk.status === 200 && (hOk.data.recovery_codes || []).length === 10);
  const newCodes = hOk.data.recovery_codes;
  const oldLogin = await adminLogin();
  const oldUse = await req('POST', '/api/auth/admin/mfa/verify', { body: { challenge_token: oldLogin.data.challenge_token, code: recoveryCodes[3] } });
  check('H4 regeneration invalidated the old recovery set', oldUse.status === 401);
  const hMail = await req('PUT', '/api/admin/mfa/email', { token: session, body: { email: 'admin-mfa@servicehold.example', stepup_code: await freshCode() } });
  check('H5 admin email change with step-up succeeds', hMail.status === 200 && hMail.data.email === 'admin-mfa@servicehold.example');
  const hLogin = await req('POST', '/api/auth/admin/login', { body: { email: 'admin-mfa@servicehold.example', password: ADMIN_PASSWORD } });
  check('H6 login follows the new email (and still challenges)', hLogin.status === 200 && hLogin.data.mfa_required === true);

  // ---------- I: disable requires step-up; login returns to password-only ----------
  console.log('--- I: disable ---');
  const iNo = await req('POST', '/api/admin/mfa/disable', { token: session, body: {} });
  check('I1 disable without step-up is refused', iNo.status === 403);
  const iOk = await req('POST', '/api/admin/mfa/disable', { token: session, body: { stepup_code: await freshCode() } });
  check('I2 disable with a fresh TOTP code succeeds', iOk.status === 200 && iOk.data.totp_enabled === false);
  const iLogin = await req('POST', '/api/auth/admin/login', { body: { email: 'admin-mfa@servicehold.example', password: ADMIN_PASSWORD } });
  check('I3 login is password-only again after disable', iLogin.status === 200 && !!iLogin.data.token && !iLogin.data.mfa_required);

  // ---------- J: MFA verify is rate-limited with the login limiter ----------
  console.log('--- J: rate limiting on the verify endpoint ---');
  const forged = jwt.sign(
    { role: 'admin', id: 1, email: ADMIN_EMAIL, purpose: 'mfa_challenge' },
    JWT_SECRET, { algorithm: 'HS256', expiresIn: '5m' }
  );
  let saw429 = false;
  for (let i = 0; i < 15 && !saw429; i++) {
    const r = await req('POST', '/api/auth/admin/mfa/verify', { body: { challenge_token: forged, code: '123456' } });
    if (r.status === 429) saw429 = true;
  }
  check('J1 repeated verify attempts hit the login rate limit (429)', saw429);

  console.log(`\nMFA RESULT: ${failures === 0 ? 'ALL PASSED' : failures + ' FAILED'}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error('MFA suite crashed:', e); process.exit(1); });
