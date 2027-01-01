'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const { pool, audit } = require('../db');
const { sign, requireRole } = require('../middleware/auth');
const mail = require('../mail');

const router = express.Router();

// ---------- Provider registration ----------
router.post('/provider/register', async (req, res) => {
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

router.post('/provider/login', async (req, res) => {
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
router.post('/admin/login', async (req, res) => {
  const { email, password } = req.body || {};
  const r = await pool.query('SELECT * FROM admins WHERE email=$1', [(email || '').toLowerCase()]);
  const a = r.rows[0];
  if (!a || !(await bcrypt.compare(password || '', a.password_hash))) {
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  res.json({ token: sign({ role: 'admin', id: a.id, email: a.email }), admin: { id: a.id, email: a.email, name: a.name } });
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
