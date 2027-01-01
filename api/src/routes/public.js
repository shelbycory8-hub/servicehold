'use strict';
/**
 * Public customer flow — NO account required. The unguessable pay token in
 * the shared link is the customer's credential. Customers use these routes
 * from a normal web browser (see web/) or the app's link opener.
 */
const express = require('express');
const path = require('path');
const { pool, audit } = require('../db');
const payments = require('../payments');
const config = require('../config');
const { fmt } = require('../fees');

const router = express.Router();

async function byToken(req, res) {
  const r = await pool.query(
    `SELECT o.*, p.business_name, p.owner_name AS provider_owner
     FROM orders o JOIN providers p ON p.id = o.provider_id WHERE o.pay_token=$1`,
    [req.params.token]
  );
  if (!r.rows.length) {
    res.status(404).json({ error: 'This payment link was not found' });
    return null;
  }
  return r.rows[0];
}

/**
 * What the customer sees BEFORE paying. In customer/split fee modes this
 * includes the plainly labeled transaction fee line and the total the
 * customer is agreeing to. In provider mode there is no fee line.
 * The fee is never labeled as tax and never appears after agreement.
 */
function customerView(o, releases) {
  const lines = [{ label: o.service_title, amount_cents: o.amount_cents, amount: fmt(o.amount_cents) }];
  if (o.fee_customer_cents > 0) {
    lines.push({ label: 'Transaction fee', amount_cents: o.fee_customer_cents, amount: fmt(o.fee_customer_cents) });
  }
  const rels = (releases || []).map((r) => ({
    id: r.id,
    amount_cents: r.amount_cents,
    amount: fmt(r.amount_cents),
    percent: r.percent,
    note: r.note,
    status: r.status,
    // Per-release fee itemization for the receipt.
    fee_total: fmt(r.fee_total_cents),
    fee_your_share: fmt(r.fee_customer_cents),
    created_at: r.created_at,
    confirmed_at: r.confirmed_at,
  }));
  const pending = rels.find((r) => r.status === 'pending') || null;
  return {
    business_name: o.business_name,
    service_title: o.service_title,
    agreement: o.agreement,
    status: o.status,
    simulated: config.simulation,
    lines,
    total_cents: o.customer_total_cents,
    total: fmt(o.customer_total_cents),
    funded_cents: o.amount_cents,
    released_cents: o.released_cents,
    remaining_cents: o.amount_cents - o.released_cents,
    remaining: fmt(o.amount_cents - o.released_cents),
    releases: rels,
    pending_release: pending,
    completion_photo_url: o.completion_photo ? `/api/files/${o.completion_photo}?t=${o.pay_token}` : '',
    provider_note: o.provider_note,
    dispute_reason: o.dispute_reason,
    created_at: o.created_at,
    paid_at: o.paid_at,
    released_at: o.released_at,
    refunded_at: o.refunded_at,
    refunded_cents: o.refunded_cents,
  };
}

async function viewWithReleases(o) {
  const r = await pool.query('SELECT * FROM release_requests WHERE order_id=$1 ORDER BY id', [o.id]);
  return customerView(o, r.rows);
}

router.get('/pay/:token', async (req, res) => {
  const o = await byToken(req, res);
  if (!o) return;
  res.json(await viewWithReleases(o));
});

// Start payment. Stripe mode: returns a client_secret for the web page to
// confirm. Simulation mode: charges instantly and marks the order secured.
router.post('/pay/:token/charge', async (req, res) => {
  const o = await byToken(req, res);
  if (!o) return;
  if (o.status !== 'awaiting_payment') return res.status(409).json({ error: `Order is already ${o.status}` });
  try {
    const result = await payments.chargeCustomer(o);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(502).json({ error: 'Payment could not be started: ' + e.message });
  }
});

// Simulation-mode confirmation of a Stripe-style payment (used when the
// webhook cannot reach a local dev server). No-op in simulation mode.
router.post('/pay/:token/confirm-paid', async (req, res) => {
  const o = await byToken(req, res);
  if (!o) return;
  if (!config.simulation && o.status === 'awaiting_payment') {
    const stripe = payments.stripe;
    const intent = await stripe.paymentIntents.retrieve(o.stripe_payment_intent_id);
    if (intent.status === 'succeeded') {
      await payments.markSecured(o, intent.latest_charge || '');
    }
  }
  const fresh = await byToken(req, res);
  res.json(await viewWithReleases(fresh));
});

// Customer confirms the work is done → release to the provider.
router.post('/pay/:token/confirm', async (req, res) => {
  const o = await byToken(req, res);
  if (!o) return;
  if (o.status !== 'completion_submitted') {
    return res.status(409).json({ error: `Nothing to confirm — order is ${o.status}. The provider must submit completion first.` });
  }
  const prov = await pool.query('SELECT * FROM providers WHERE id=$1', [o.provider_id]);
  try {
    const out = await payments.releaseToProvider(o, prov.rows[0]);
    await audit(o.id, 'customer', 'customer_confirmed_release', `transfer=${out.transferId}`);
    const fresh = await byToken(req, res);
    res.json({ ok: true, receipt: await viewWithReleases(fresh) });
  } catch (e) {
    if (e.code === 'NO_CONNECTED_ACCOUNT') return res.status(409).json({ error: e.message });
    res.status(502).json({ error: 'Release failed: ' + e.message });
  }
});

// Confirm ONE pending milestone release — only that portion transfers;
// the remainder stays secured.
router.post('/pay/:token/releases/:rid/confirm', async (req, res) => {
  const o = await byToken(req, res);
  if (!o) return;
  const rr = await pool.query('SELECT * FROM release_requests WHERE id=$1 AND order_id=$2', [req.params.rid, o.id]);
  if (!rr.rows.length) return res.status(404).json({ error: 'Release request not found' });
  const rel = rr.rows[0];
  if (rel.status !== 'pending') return res.status(409).json({ error: `Release is already ${rel.status}` });
  if (o.status === 'disputed') return res.status(409).json({ error: 'This order is in dispute — releases are frozen' });
  const prov = await pool.query('SELECT * FROM providers WHERE id=$1', [o.provider_id]);
  try {
    const out = await payments.executeRelease(o, prov.rows[0], rel.amount_cents, rel.id);
    await audit(o.id, 'customer', 'customer_confirmed_partial_release', `release=${rel.id} amount=${rel.amount_cents}`);
    const fresh = await byToken(req, res);
    res.json({ ok: true, status: out.newStatus, receipt: await viewWithReleases(fresh) });
  } catch (e) {
    if (e.code === 'NO_CONNECTED_ACCOUNT') return res.status(409).json({ error: e.message });
    res.status(502).json({ error: 'Release failed: ' + e.message });
  }
});

router.post('/pay/:token/releases/:rid/reject', async (req, res) => {
  const o = await byToken(req, res);
  if (!o) return;
  const rr = await pool.query(
    `UPDATE release_requests SET status='rejected' WHERE id=$1 AND order_id=$2 AND status='pending' RETURNING *`,
    [req.params.rid, o.id]);
  if (!rr.rows.length) return res.status(404).json({ error: 'Pending release request not found' });
  await audit(o.id, 'customer', 'customer_rejected_release', `release=${req.params.rid}`);
  res.json({ ok: true });
});

// Customer disputes → funds stay put; an admin reviews with AI triage draft.
router.post('/pay/:token/dispute', async (req, res) => {
  const o = await byToken(req, res);
  if (!o) return;
  if (!['secured', 'completion_submitted', 'partially_released'].includes(o.status)) {
    return res.status(409).json({ error: `Cannot dispute an order that is ${o.status}` });
  }
  const reason = ((req.body && req.body.reason) || '').trim();
  // A dispute may target the unreleased remainder (default) or one specific
  // confirmed release via release_request_id.
  let releaseId = null;
  if (req.body && req.body.release_request_id) {
    const rr = await pool.query('SELECT * FROM release_requests WHERE id=$1 AND order_id=$2 AND status=$3',
      [req.body.release_request_id, o.id, 'confirmed']);
    if (!rr.rows.length) return res.status(400).json({ error: 'release_request_id does not match a confirmed release on this order' });
    releaseId = rr.rows[0].id;
  }
  await pool.query(
    `UPDATE orders SET status='disputed', pre_dispute_status=$1, dispute_reason=$2, dispute_status='open' WHERE id=$3`,
    [o.status, reason, o.id]);
  const d = await pool.query('INSERT INTO disputes (order_id, release_request_id, reason) VALUES ($1,$2,$3) RETURNING *',
    [o.id, releaseId, reason]);
  await audit(o.id, 'customer', 'dispute_opened', (releaseId ? `targets release ${releaseId}; ` : 'targets unreleased remainder; ') + reason);
  res.status(201).json({ ok: true, dispute: d.rows[0] });
});

// Message thread (both directions are readable by the customer here).
router.get('/pay/:token/messages', async (req, res) => {
  const o = await byToken(req, res);
  if (!o) return;
  const r = await pool.query('SELECT * FROM messages WHERE order_id=$1 ORDER BY id', [o.id]);
  res.json({ messages: r.rows });
});

router.post('/pay/:token/messages', async (req, res) => {
  const o = await byToken(req, res);
  if (!o) return;
  const body = ((req.body && req.body.body) || '').trim();
  if (!body) return res.status(400).json({ error: 'body is required' });
  const r = await pool.query('INSERT INTO messages (order_id, sender, body) VALUES ($1,$2,$3) RETURNING *', [o.id, 'customer', body]);
  await audit(o.id, 'customer', 'message_sent', '');
  res.status(201).json({ message: r.rows[0] });
});

// Token-scoped photo access (the pay token is the credential).
router.get('/files/:name', async (req, res) => {
  const token = req.query.t;
  if (!token) return res.status(401).json({ error: 'token required' });
  const r = await pool.query('SELECT id FROM orders WHERE pay_token=$1 AND completion_photo=$2', [token, req.params.name]);
  if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
  res.sendFile(path.join(__dirname, '..', '..', 'uploads', req.params.name));
});

module.exports = router;
