'use strict';
const express = require('express');
const { pool, audit } = require('../db');
const { requireRole } = require('../middleware/auth');
const payments = require('../payments');
const { triage, countPriorDisputes } = require('../triage');

const router = express.Router();
router.use(requireRole('admin'));

// Search / monitor all transactions.
router.get('/transactions', async (req, res) => {
  const { q, status } = req.query;
  const clauses = [];
  const args = [];
  if (status) { args.push(status); clauses.push(`o.status = $${args.length}`); }
  if (q) {
    args.push('%' + q + '%');
    clauses.push(`(o.customer_name ILIKE $${args.length} OR o.service_title ILIKE $${args.length} OR p.business_name ILIKE $${args.length} OR CAST(o.id AS TEXT) = $${args.length})`);
  }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const r = await pool.query(
    `SELECT o.*, p.business_name FROM orders o JOIN providers p ON p.id=o.provider_id ${where} ORDER BY o.id DESC LIMIT 200`,
    args
  );
  res.json({ transactions: r.rows });
});

router.get('/transactions/:id', async (req, res) => {
  const r = await pool.query(
    `SELECT o.*, p.business_name, p.email AS provider_email FROM orders o JOIN providers p ON p.id=o.provider_id WHERE o.id=$1`,
    [req.params.id]
  );
  if (!r.rows.length) return res.status(404).json({ error: 'Transaction not found' });
  const order = r.rows[0];
  const msgs = await pool.query('SELECT * FROM messages WHERE order_id=$1 ORDER BY id', [order.id]);
  const audits = await pool.query('SELECT * FROM audit_log WHERE order_id=$1 ORDER BY id', [order.id]);
  const disputes = await pool.query('SELECT * FROM disputes WHERE order_id=$1 ORDER BY id DESC', [order.id]);
  res.json({ transaction: order, messages: msgs.rows, audit_log: audits.rows, disputes: disputes.rows });
});

// Generate (or regenerate) the AI triage DRAFT for a disputed order.
// Draft only — this endpoint never moves money and never resolves anything.
router.post('/transactions/:id/triage', async (req, res) => {
  const r = await pool.query('SELECT * FROM orders WHERE id=$1', [req.params.id]);
  if (!r.rows.length) return res.status(404).json({ error: 'Transaction not found' });
  const order = r.rows[0];
  if (order.status !== 'disputed') return res.status(409).json({ error: 'Order is not in dispute' });
  const msgs = await pool.query('SELECT * FROM messages WHERE order_id=$1 ORDER BY id', [order.id]);
  const prior = await countPriorDisputes(pool, order.provider_id, order.id);
  const draft = triage(order, { priorDisputes: prior, messages: msgs.rows, hasPhoto: !!order.completion_photo });
  await pool.query(
    `UPDATE disputes SET triage_recommendation=$1, triage_confidence=$2, triage_reasons=$3
     WHERE order_id=$4 AND status='open'`,
    [draft.recommendation, draft.confidence, JSON.stringify(draft.reasons), order.id]
  );
  await audit(order.id, `admin:${req.user.id}`, 'triage_draft_generated', draft.recommendation);
  res.json({ triage: draft });
});

// HUMAN admin decision: release or refund. This is the only dispute path
// that moves money, and it requires an admin JWT + an explicit decision.
router.post('/transactions/:id/resolve', async (req, res) => {
  const { decision, note } = req.body || {};
  if (!['release', 'refund'].includes(decision)) {
    return res.status(400).json({ error: "decision must be 'release' or 'refund'" });
  }
  const r = await pool.query('SELECT * FROM orders WHERE id=$1', [req.params.id]);
  if (!r.rows.length) return res.status(404).json({ error: 'Transaction not found' });
  const order = r.rows[0];
  if (order.status !== 'disputed') return res.status(409).json({ error: 'Order is not in dispute' });
  const dRow = await pool.query(
    `SELECT * FROM disputes WHERE order_id=$1 AND status='open' ORDER BY id DESC LIMIT 1`, [order.id]);
  const dispute = dRow.rows[0];
  try {
    const prov = await pool.query('SELECT * FROM providers WHERE id=$1', [order.provider_id]);
    if (dispute && dispute.release_request_id) {
      // Dispute targets ONE specific confirmed release.
      if (decision === 'refund') {
        const rel = await pool.query('SELECT * FROM release_requests WHERE id=$1', [dispute.release_request_id]);
        await payments.reverseRelease(order, prov.rows[0], rel.rows[0]);
      } else {
        // Release decision = the release stands; restore the derived status.
        const derived = order.released_cents >= order.amount_cents ? 'released'
          : order.released_cents > 0 ? 'partially_released' : (order.pre_dispute_status || 'secured');
        await pool.query('UPDATE orders SET status=$1 WHERE id=$2', [derived, order.id]);
        await audit(order.id, `admin:${req.user.id}`, 'dispute_release_upheld', `release=${dispute.release_request_id}`);
      }
    } else if (decision === 'release') {
      await payments.releaseToProvider(order, prov.rows[0]);
    } else {
      await payments.refundCustomer(order);
      if (order.released_cents > 0) {
        // Part was already released and stands; only the remainder was refunded.
        await pool.query('UPDATE orders SET status=$1 WHERE id=$2', ['partially_released', order.id]);
      }
    }
  } catch (e) {
    if (e.code === 'NO_CONNECTED_ACCOUNT') return res.status(409).json({ error: e.message });
    return res.status(502).json({ error: 'Resolution failed: ' + e.message });
  }
  await pool.query(
    `UPDATE disputes SET status='resolved', resolution=$1, resolution_note=$2, resolved_at=NOW()
     WHERE order_id=$3 AND status='open'`,
    [decision, note || '', order.id]
  );
  await pool.query('UPDATE orders SET dispute_status=$1, resolution_note=$2 WHERE id=$3',
    [decision === 'release' ? 'resolved_release' : 'resolved_refund', note || '', order.id]);
  await audit(order.id, `admin:${req.user.id}`, 'dispute_resolved_' + decision, note || '');
  res.json({ ok: true });
});

router.get('/audit', async (req, res) => {
  const r = await pool.query('SELECT * FROM audit_log ORDER BY id DESC LIMIT 300');
  res.json({ audit_log: r.rows });
});

module.exports = router;
