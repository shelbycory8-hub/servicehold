'use strict';
const express = require('express');
const path = require('path');
const { pool, audit } = require('../db');
const { requireRole } = require('../middleware/auth');
const payments = require('../payments');
const mfa = require('../mfa');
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

// Account counts (Jan 2, 2027): registered provider accounts in total and
// by signup recency, read straight from providers.created_at. Read-only —
// customers are not accounts (they act per-order through pay tokens), so
// provider accounts are the registered-account count.
router.get('/stats', async (req, res) => {
  // SUM/CASE instead of COUNT(*) FILTER: the pg-mem fallback used in dev
  // and tests ignores FILTER, which would overcount; this form is
  // equivalent in real PostgreSQL and correct in both.
  const r = await pool.query(
    `SELECT COUNT(*)::int AS total,
            COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '7 days' THEN 1 ELSE 0 END), 0)::int AS last_7_days,
            COALESCE(SUM(CASE WHEN created_at >= NOW() - INTERVAL '30 days' THEN 1 ELSE 0 END), 0)::int AS last_30_days
       FROM providers`
  );
  res.json({ accounts: r.rows[0] });
});

// Website intake-form submissions (see routes/forms.js). Read-only list,
// newest first; submissions are reviewed by a human and never auto-publish.
router.get('/submissions', async (req, res) => {
  const r = await pool.query(
    'SELECT id, form_type, payload, created_at FROM submissions ORDER BY id DESC LIMIT 100'
  );
  res.json({ submissions: r.rows });
});

// Submission photo files (Phase 8 vehicle listings). Admin-only: this
// router is behind requireRole('admin'), and the filename must match
// the vehicle-upload pattern exactly — no path traversal, no other
// uploads (completion photos keep their own token-scoped route).
router.get('/submission-files/:name', (req, res) => {
  const name = req.params.name;
  if (!/^vehicle-[A-Za-z0-9]+-[A-Za-z0-9]+\.(jpe?g|png|webp|gif)$/i.test(name)) {
    return res.status(404).json({ error: 'Not found' });
  }
  res.sendFile(path.join(__dirname, '..', '..', 'uploads', name));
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
// Step-up (Gate 1, Jan 1, 2027): once the admin has TOTP enabled, moving
// more than $1,000 in one decision — or pushing the admin's rolling
// 1-hour total over $1,000 — additionally requires a FRESH TOTP code in
// `stepup_code` (recovery codes never satisfy step-up). The response to
// a missing/invalid code is 403 { step_up_required: true } so the UI
// can prompt and retry.
router.post('/transactions/:id/resolve', async (req, res) => {
  const { decision, note, stepup_code } = req.body || {};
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

  // Work out whether this decision moves money, and how much — BEFORE
  // anything moves. (Upholding an already-confirmed release moves
  // nothing: the customer's confirmation already moved it.)
  let relRow = null;
  let moveAmountCents = 0;
  let moveAction = null;
  if (dispute && dispute.release_request_id) {
    if (decision === 'refund') {
      const rel = await pool.query('SELECT * FROM release_requests WHERE id=$1', [dispute.release_request_id]);
      relRow = rel.rows[0] || null;
      moveAmountCents = relRow ? relRow.amount_cents : 0;
      moveAction = 'refund';
    }
  } else if (decision === 'release') {
    moveAmountCents = order.amount_cents - order.released_cents;
    moveAction = 'release';
  } else {
    moveAmountCents = (order.amount_cents - order.released_cents)
      + (order.fee_customer_cents - order.fee_customer_collected_cents);
    moveAction = 'refund';
  }

  if (moveAction && moveAmountCents > 0) {
    const adminRow = await pool.query('SELECT * FROM admins WHERE id=$1', [req.user.id]);
    const admin = adminRow.rows[0];
    const step = await mfa.checkMoneyStepUp(pool, admin, moveAmountCents);
    if (step.required) {
      const ok = stepup_code ? await mfa.verifyFreshTotp(pool, admin, stepup_code) : false;
      if (!ok) {
        if (stepup_code) mfa.logMfa('admin_mfa_failed', req, req.user.id, 'stepup_money');
        return res.status(403).json({
          error: 'This ' + decision + ' is over the $1,000 step-up threshold. Enter a fresh authenticator code to continue.',
          step_up_required: true,
        });
      }
      mfa.logMfa('admin_mfa_verified', req, req.user.id, 'stepup_money');
    }
  }

  try {
    const prov = await pool.query('SELECT * FROM providers WHERE id=$1', [order.provider_id]);
    if (dispute && dispute.release_request_id) {
      // Dispute targets ONE specific confirmed release.
      if (decision === 'refund') {
        await payments.reverseRelease(order, prov.rows[0], relRow);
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
  // Feed the step-up policy's rolling 1-hour cumulative arm.
  if (moveAction && moveAmountCents > 0) {
    await mfa.recordMoneyAction(pool, req.user.id, order.id, moveAction, moveAmountCents);
  }
  res.json({ ok: true });
});

router.get('/audit', async (req, res) => {
  const r = await pool.query('SELECT * FROM audit_log ORDER BY id DESC LIMIT 300');
  res.json({ audit_log: r.rows });
});

// ---------------------------------------------------------------------------
// Revenue ledger / tax records (Yawma Inc, C corporation).
// Income figures come ONLY from the revenue_events ledger (src/revenue.js):
// platform fees earned at release + Pro subscription payments. Job
// principal is pass-through and is reported separately, never as income.
// Simulated (no-key) events are excluded unless include_simulated=1 — a
// tax export must contain real-money events only.
// ---------------------------------------------------------------------------
const revenue = require('../revenue');

function parseDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s || '')) return null;
  const d = new Date(s + 'T00:00:00.000Z');
  return Number.isNaN(d.getTime()) ? null : d;
}
function addDays(d, n) { return new Date(d.getTime() + n * 86400000); }
function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// GET /api/admin/revenue/export.csv?from=YYYY-MM-DD&to=YYYY-MM-DD
// One row per money event, then totals rows. Defaults: Jan 1 of the
// current year through today.
router.get('/revenue/export.csv', async (req, res) => {
  const now = new Date();
  const from = parseDay(req.query.from) || new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
  const toDay = parseDay(req.query.to) || now;
  if (req.query.from && !parseDay(req.query.from)) return res.status(400).json({ error: 'from must be YYYY-MM-DD' });
  if (req.query.to && !parseDay(req.query.to)) return res.status(400).json({ error: 'to must be YYYY-MM-DD' });
  const toExclusive = addDays(toDay, 1);
  const includeSimulated = req.query.include_simulated === '1';
  const rows = await revenue.eventsInPeriod(from.toISOString(), toExclusive.toISOString(), includeSimulated);
  const totals = revenue.totalsFromEvents(rows);

  const header = ['date', 'event_id', 'type', 'order_id', 'provider_id', 'provider_business',
    'release_request_id', 'gross_cents', 'fee_revenue_cents', 'fee_customer_share_cents',
    'fee_provider_share_cents', 'stripe_object_id', 'simulated', 'note'];
  const lines = [header.join(',')];
  for (const r of rows) {
    lines.push([
      new Date(r.created_at).toISOString(), r.id, r.event_type, r.order_id || '', r.provider_id || '',
      r.provider_business_name || '', r.release_request_id || '', r.gross_cents, r.fee_cents,
      r.fee_customer_cents, r.fee_provider_cents, r.stripe_object_id || '', r.simulated, r.note || '',
    ].map(csvCell).join(','));
  }
  lines.push('');
  const totalRow = (label, cents) => ['', '', label, '', '', '', '', '', cents, '', '', '', '', ''].map(csvCell).join(',');
  lines.push(totalRow('TOTAL_FEES_EARNED', totals.fees_earned_cents));
  lines.push(totalRow('TOTAL_PRO_REVENUE', totals.pro_revenue_cents));
  lines.push(totalRow('TOTAL_MSLINK_REVENUE', totals.total_revenue_cents));
  lines.push(totalRow('TOTAL_PASS_THROUGH_RELEASED_NOT_INCOME', totals.pass_through_released_cents));

  const fname = `mslink-revenue-${from.toISOString().slice(0, 10)}_to_${toDay.toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  res.send(lines.join('\n') + '\n');
});

// GET /api/admin/revenue/quarterly?year=YYYY
// Calendar-quarter summary for estimated taxes: MSLink revenue (fees +
// Pro), gross volume processed, and pass-through totals for reconciliation.
router.get('/revenue/quarterly', async (req, res) => {
  const year = /^\d{4}$/.test(req.query.year || '') ? Number(req.query.year) : new Date().getUTCFullYear();
  const includeSimulated = req.query.include_simulated === '1';
  const quarters = [];
  for (let q = 0; q < 4; q++) {
    const start = new Date(Date.UTC(year, q * 3, 1));
    const end = new Date(Date.UTC(year, q * 3 + 3, 1));
    const rows = await revenue.eventsInPeriod(start.toISOString(), end.toISOString(), includeSimulated);
    const t = revenue.totalsFromEvents(rows);
    const vol = await pool.query(
      `SELECT COALESCE(SUM(customer_total_cents),0) AS gross_in, COUNT(*) AS paid_orders
         FROM orders WHERE paid_at >= $1 AND paid_at < $2`,
      [start.toISOString(), end.toISOString()]);
    const ref = await pool.query(
      `SELECT COALESCE(SUM(refunded_cents),0) AS refunded FROM orders WHERE refunded_at >= $1 AND refunded_at < $2`,
      [start.toISOString(), end.toISOString()]);
    quarters.push({
      quarter: `Q${q + 1}`,
      from: start.toISOString().slice(0, 10),
      to: addDays(end, -1).toISOString().slice(0, 10),
      gross_volume_processed_cents: Number(vol.rows[0].gross_in),
      paid_orders: Number(vol.rows[0].paid_orders),
      fees_earned_cents: t.fees_earned_cents,
      pro_revenue_cents: t.pro_revenue_cents,
      total_mslink_revenue_cents: t.total_revenue_cents,
      pass_through_released_cents: t.pass_through_released_cents,
      refunds_to_customers_cents: Number(ref.rows[0].refunded),
      fee_events: t.fee_events,
      pro_payments: t.pro_payments,
    });
  }
  const yearTotals = quarters.reduce((a, q) => ({
    gross_volume_processed_cents: a.gross_volume_processed_cents + q.gross_volume_processed_cents,
    fees_earned_cents: a.fees_earned_cents + q.fees_earned_cents,
    pro_revenue_cents: a.pro_revenue_cents + q.pro_revenue_cents,
    total_mslink_revenue_cents: a.total_mslink_revenue_cents + q.total_mslink_revenue_cents,
    pass_through_released_cents: a.pass_through_released_cents + q.pass_through_released_cents,
    refunds_to_customers_cents: a.refunds_to_customers_cents + q.refunds_to_customers_cents,
  }), { gross_volume_processed_cents: 0, fees_earned_cents: 0, pro_revenue_cents: 0, total_mslink_revenue_cents: 0, pass_through_released_cents: 0, refunds_to_customers_cents: 0 });
  res.json({
    entity: 'Yawma Inc (MSLink)',
    year,
    simulated_events_included: includeSimulated,
    note: 'Revenue = platform fees earned at release + Pro subscription payments. Gross volume and pass-through are other people\'s money in transit — reported for reconciliation, never as income.',
    quarters,
    year_totals: yearTotals,
  });
});

module.exports = router;
