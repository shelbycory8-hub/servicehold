'use strict';
/**
 * invoices.js — Pro invoice generator (Phase 5B, Jan 2, 2027).
 *
 * A signed-in provider creates an itemized invoice (client name/email,
 * title, line items). Creating an invoice ALSO creates the payable
 * order behind it — through the exact same insert and fee snapshot as
 * POST /api/provider/orders — so the invoice's Pay action is the
 * existing /pay/:token flow, untouched. There is no second payment
 * system: an invoice is a presentation layer over one normal order.
 *
 * Outputs per invoice:
 *   1. a shareable public page:  GET /invoice/:token
 *      (data: GET /api/invoice/:token)
 *   2. a downloadable PDF:      GET /api/provider/invoices/:id/pdf
 *
 * THE GATE: invoices are a Pro-plan tool. Enforcement reads the
 * provider's REAL plan state via fees.isProAt (plan_status 'active',
 * or 'trial' with trial_ends_at in the future). The single config
 * switch config.invoicesRequirePro (env INVOICES_REQUIRE_PRO, default
 * true) can turn the requirement off for a deliberate free rollout;
 * it is ON in production. The /access endpoint reports the same state
 * the create endpoint enforces, so the dashboard UI never disagrees
 * with the API.
 */
const express = require('express');
const crypto = require('crypto');
const { pool, audit } = require('../db');
const { requireRole } = require('../middleware/auth');
const { computeFees, scheduleFor, isProAt, fmt } = require('../fees');
const config = require('../config');
const { makeTextPdf, wrapText } = require('../pdf');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

async function loadProvider(id) {
  const r = await pool.query('SELECT * FROM providers WHERE id=$1', [id]);
  return r.rows[0] || null;
}

function invoicesEnabled(provider) {
  if (!config.invoicesRequirePro) return true;
  return isProAt(provider, new Date());
}

function invoiceView(inv, order) {
  return {
    id: inv.id,
    title: inv.title,
    client_name: inv.client_name,
    client_email: inv.client_email,
    items: inv.items,
    total_cents: inv.total_cents,
    created_at: inv.created_at,
    invoice_url: `${config.publicBaseUrl}/invoice/${inv.token}`,
    order_id: inv.order_id,
    order_status: order ? order.status : null,
    pay_url: order ? `${config.publicBaseUrl}/pay/${order.pay_token}` : null,
  };
}

async function loadInvoiceWithOrder(providerId, invoiceId) {
  const r = await pool.query(
    `SELECT i.*, o.status AS order_status, o.pay_token AS order_pay_token
       FROM invoices i LEFT JOIN orders o ON o.id = i.order_id
      WHERE i.id=$1 AND i.provider_id=$2`,
    [invoiceId, providerId]
  );
  if (!r.rows.length) return null;
  const inv = r.rows[0];
  const order = inv.order_id
    ? { status: inv.order_status, pay_token: inv.order_pay_token }
    : null;
  return { inv, order };
}

// ---------------- Provider router (mounted at /api/provider/invoices) ----------------
const providerRouter = express.Router();
providerRouter.use(requireRole('provider'));

providerRouter.get('/access', async (req, res) => {
  const me = await loadProvider(req.user.id);
  if (!me) return res.status(404).json({ error: 'Provider not found' });
  res.json({
    enabled: invoicesEnabled(me),
    pro: isProAt(me, new Date()),
    require_pro: config.invoicesRequirePro,
    plan: me.plan,
    plan_status: me.plan_status,
  });
});

providerRouter.get('/', async (req, res) => {
  const r = await pool.query(
    `SELECT i.*, o.status AS order_status, o.pay_token AS order_pay_token
       FROM invoices i LEFT JOIN orders o ON o.id = i.order_id
      WHERE i.provider_id=$1 ORDER BY i.id DESC`,
    [req.user.id]
  );
  res.json({
    invoices: r.rows.map((row) =>
      invoiceView(row, row.order_id ? { status: row.order_status, pay_token: row.order_pay_token } : null)
    ),
  });
});

providerRouter.post('/', async (req, res) => {
  const me = await loadProvider(req.user.id);
  if (!me) return res.status(404).json({ error: 'Provider not found' });
  if (!invoicesEnabled(me)) {
    return res.status(403).json({
      error: 'Invoices are a Pro feature. Start the free 3-day Pro trial or subscribe to Pro to create invoices.',
      code: 'PRO_REQUIRED',
    });
  }
  const { title, client_name, client_email, items } = req.body || {};
  if (!title || !String(title).trim()) return res.status(400).json({ error: 'title is required' });
  if (!client_name || !String(client_name).trim()) return res.status(400).json({ error: 'client_name is required' });
  if (client_email && !EMAIL_RE.test(String(client_email).trim())) {
    return res.status(400).json({ error: 'client_email must be a valid email address' });
  }
  if (!Array.isArray(items) || !items.length || items.length > 50) {
    return res.status(400).json({ error: 'items must be an array of 1 to 50 line items' });
  }
  const cleanItems = [];
  let total = 0;
  for (const it of items) {
    const desc = String((it && it.description) || '').trim().slice(0, 300);
    const amt = it && it.amount_cents;
    if (!desc) return res.status(400).json({ error: 'every line item needs a description' });
    if (!Number.isInteger(amt) || amt <= 0) {
      return res.status(400).json({ error: 'every line item needs a positive integer amount_cents' });
    }
    cleanItems.push({ description: desc, amount_cents: amt });
    total += amt;
  }
  if (total > config.maxJobAmountCents) {
    return res.status(400).json({
      error: `Invoice total exceeds the MSLink per-job limit of $${(config.maxJobAmountCents / 100).toFixed(2)}. Split it into separate invoices or contact support for larger projects.`,
    });
  }

  // Fee snapshot exactly as POST /orders does it: schedule by the
  // provider's plan state today, frozen onto the order at creation.
  const sched = scheduleFor(me, new Date());
  const fees = computeFees(total, sched.feeConfig);
  const agreement = cleanItems.map((it) => `${it.description} — ${fmt(it.amount_cents)}`).join('\n');
  const payToken = crypto.randomBytes(18).toString('hex');
  const invToken = crypto.randomBytes(18).toString('hex');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const or = await client.query(
      `INSERT INTO orders (provider_id, service_id, customer_name, customer_email, customer_phone, service_title,
         agreement, amount_cents, fee_payer, fee_schedule, fee_split_customer_percent, fee_total_cents, fee_customer_cents, fee_provider_cents,
         customer_total_cents, pay_token)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [req.user.id, null, String(client_name).trim(), String(client_email || '').trim(), '',
       String(title).trim().slice(0, 300), agreement, total, fees.fee_payer, sched.schedule,
       sched.feeConfig.splitCustomerPercent, fees.fee_total_cents, fees.fee_customer_cents,
       fees.fee_provider_cents, fees.customer_total_cents, payToken]
    );
    const order = or.rows[0];
    const ir = await client.query(
      `INSERT INTO invoices (provider_id, order_id, client_name, client_email, title, items, total_cents, token)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [req.user.id, order.id, String(client_name).trim(), String(client_email || '').trim(),
       String(title).trim().slice(0, 300), JSON.stringify(cleanItems), total, invToken]
    );
    await client.query('COMMIT');
    const inv = ir.rows[0];
    await audit(order.id, `provider:${req.user.id}`, 'invoice_created',
      `invoice=${inv.id} total=${total} schedule=${sched.schedule}`);
    return res.status(201).json({ invoice: invoiceView(inv, order) });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
});

providerRouter.get('/:id', async (req, res) => {
  const found = await loadInvoiceWithOrder(req.user.id, req.params.id);
  if (!found) return res.status(404).json({ error: 'Invoice not found' });
  res.json({ invoice: invoiceView(found.inv, found.order) });
});

providerRouter.get('/:id/pdf', async (req, res) => {
  const found = await loadInvoiceWithOrder(req.user.id, req.params.id);
  if (!found) return res.status(404).json({ error: 'Invoice not found' });
  const me = await loadProvider(req.user.id);
  const { inv, order } = found;
  const dateStr = new Date(inv.created_at).toISOString().slice(0, 10);
  const lines = [
    { text: 'MSLink', size: 20, bold: true, gap: 26 },
    { text: `Invoice #${inv.id}`, size: 15, bold: true, gap: 22 },
    { text: `From: ${me.business_name}`, size: 11, gap: 16 },
    { text: `Bill to: ${inv.client_name}${inv.client_email ? ' <' + inv.client_email + '>' : ''}`, size: 11, gap: 15 },
    { text: `Date: ${dateStr}`, size: 11, gap: 15 },
    { text: `For: ${inv.title}`, size: 11, gap: 20 },
  ];
  for (const it of inv.items) {
    for (const w of wrapText(it.description, 62)) lines.push({ text: w, size: 11, gap: 15 });
    lines.push({ text: fmt(it.amount_cents), size: 11, align: 'right', gap: 15 });
  }
  lines.push({ text: `Total due: ${fmt(inv.total_cents)}`, size: 13, bold: true, gap: 24 });
  if (order) {
    lines.push({ text: `Pay online: ${config.publicBaseUrl}/pay/${order.pay_token}`, size: 10, gap: 22 });
    lines.push({ text: `Invoice page: ${config.publicBaseUrl}/invoice/${inv.token}`, size: 10, gap: 14 });
  }
  lines.push({ text: 'Payments are processed and held by Stripe, and released when the', size: 9, gap: 20 });
  lines.push({ text: 'customer confirms the work is done. MSLink is a payment protection', size: 9, gap: 12 });
  lines.push({ text: 'service; it is not an escrow service, a bank, or a money transmitter.', size: 9, gap: 12 });
  const pdf = makeTextPdf(lines);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="mslink-invoice-${inv.id}.pdf"`);
  res.send(pdf);
});

// ---------------- Public router (mounted at /api/invoice) ----------------
const publicRouter = express.Router();

publicRouter.get('/:token', async (req, res) => {
  const r = await pool.query(
    `SELECT i.*, p.business_name, o.status AS order_status, o.pay_token AS order_pay_token,
            o.fee_customer_cents, o.customer_total_cents, o.amount_cents
       FROM invoices i
       JOIN providers p ON p.id = i.provider_id
       LEFT JOIN orders o ON o.id = i.order_id
      WHERE i.token=$1`,
    [req.params.token]
  );
  if (!r.rows.length) return res.status(404).json({ error: 'Invoice not found' });
  const row = r.rows[0];
  const lines = row.items.map((it) => ({ label: it.description, amount: fmt(it.amount_cents) }));
  if (row.fee_customer_cents > 0) {
    lines.push({ label: 'Transaction fee', amount: fmt(row.fee_customer_cents) });
  }
  res.json({
    invoice_id: row.id,
    title: row.title,
    business_name: row.business_name,
    client_name: row.client_name,
    items: row.items,
    lines,
    total_cents: row.total_cents,
    total: fmt(row.total_cents),
    customer_total: row.customer_total_cents != null ? fmt(row.customer_total_cents) : fmt(row.total_cents),
    created_at: row.created_at,
    status: row.order_status || 'awaiting_payment',
    pay_url: row.order_pay_token ? `${config.publicBaseUrl}/pay/${row.order_pay_token}` : null,
    job_url: row.order_pay_token ? `${config.publicBaseUrl}/job/${row.order_pay_token}` : null,
    simulated: config.simulation,
  });
});

module.exports = { providerRouter, publicRouter };
