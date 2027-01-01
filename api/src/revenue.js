'use strict';
/**
 * revenue.js — Yawma Inc's revenue ledger (the tax record).
 *
 * WHY THIS EXISTS
 * MSLink moves two very different kinds of money:
 *   1. PASS-THROUGH money — the job price itself. A customer pays it, the
 *      platform holds it, and on release it goes to the provider. It is
 *      NEVER Yawma Inc income and must never be reported as such.
 *   2. MSLink's INCOME — (a) the platform fee, earned ONLY at the moment a
 *      payment is RELEASED (both halves are MSLink's fee: the customer's
 *      half, collected from the fee share the customer prepaid at funding,
 *      and the provider's half, deducted from the transfer), and (b) Pro
 *      subscription payments.
 * A refunded job earns no fee. A reversed release gives its fee back.
 *
 * Every such money event appends ONE row to `revenue_events` (see
 * schema.sql). The admin export (/api/admin/revenue/export.csv) and the
 * quarterly summary (/api/admin/revenue/quarterly) read ONLY this table
 * for income figures, so what the CPA sees is exactly what the code
 * recorded at the moment money moved — never a recomputation.
 *
 * Each row carries the Stripe object id for the event (transfer id,
 * invoice id) so any line can be cross-checked against Stripe's own
 * records and against the payout that landed in the bank.
 */
const { pool } = require('./db');
const config = require('./config');

/** Append one revenue event. Never throws into the caller's money path:
 *  a ledger failure is logged loudly (the audit_log row written by the
 *  caller still exists) but must not strand a completed transfer. */
async function recordRevenueEvent(ev) {
  try {
    await pool.query(
      `INSERT INTO revenue_events
         (event_type, order_id, provider_id, release_request_id, gross_cents,
          fee_cents, fee_customer_cents, fee_provider_cents, stripe_object_id, note, simulated)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        ev.event_type,
        ev.order_id || null,
        ev.provider_id || null,
        ev.release_request_id || null,
        ev.gross_cents || 0,
        ev.fee_cents || 0,
        ev.fee_customer_cents || 0,
        ev.fee_provider_cents || 0,
        ev.stripe_object_id || '',
        ev.note || '',
        !!ev.simulated,
      ]
    );
  } catch (e) {
    console.error('[revenue] FAILED to record revenue event', ev.event_type, e.message);
  }
}

/** A release executed: the fee on THIS release is earned now. */
function recordFeeEarned({ order, releaseRequestId, amountCents, feeProviderCents, customerCollectedCents, transferId }) {
  return recordRevenueEvent({
    event_type: 'fee_earned',
    order_id: order.id,
    provider_id: order.provider_id,
    release_request_id: releaseRequestId || null,
    gross_cents: amountCents, // pass-through principal released (not income)
    fee_cents: feeProviderCents + customerCollectedCents,
    fee_customer_cents: customerCollectedCents,
    fee_provider_cents: feeProviderCents,
    stripe_object_id: transferId || '',
    note: `fee earned on release of order ${order.id}`,
    simulated: config.simulation,
  });
}

/** A confirmed release was reversed (dispute): give its fee back. */
function recordReleaseReversal({ order, releaseReq, transferId }) {
  return recordRevenueEvent({
    event_type: 'refund_reversal',
    order_id: order.id,
    provider_id: order.provider_id,
    release_request_id: releaseReq.id,
    gross_cents: -releaseReq.amount_cents,
    fee_cents: -(releaseReq.fee_provider_cents + releaseReq.fee_customer_collected_cents),
    fee_customer_cents: -releaseReq.fee_customer_collected_cents,
    fee_provider_cents: -releaseReq.fee_provider_cents,
    stripe_object_id: transferId || releaseReq.stripe_transfer_id || '',
    note: `release ${releaseReq.id} on order ${order.id} reversed; fee given back`,
    simulated: config.simulation,
  });
}

/** A Pro subscription payment was received. Deduped on the Stripe object
 *  id (invoice id in Stripe mode) so webhook retries never double-count. */
async function recordProPayment({ providerId, amountCents, stripeObjectId, note }) {
  if (stripeObjectId) {
    const dupe = await pool.query(
      `SELECT id FROM revenue_events WHERE event_type='pro_subscription' AND stripe_object_id=$1 LIMIT 1`,
      [stripeObjectId]
    );
    if (dupe.rows.length) return false;
  }
  await recordRevenueEvent({
    event_type: 'pro_subscription',
    provider_id: providerId,
    fee_cents: amountCents,
    stripe_object_id: stripeObjectId || '',
    note: note || 'Pro subscription payment',
    simulated: config.simulation,
  });
  return true;
}

/** All revenue events in [from, toExclusive), oldest first, with the
 *  provider's business name for the export. */
async function eventsInPeriod(fromIso, toIso, includeSimulated) {
  const r = await pool.query(
    `SELECT e.*, p.business_name AS provider_business_name, p.email AS provider_email
       FROM revenue_events e
       LEFT JOIN providers p ON p.id = e.provider_id
      WHERE e.created_at >= $1 AND e.created_at < $2
        AND ($3 OR e.simulated = FALSE)
      ORDER BY e.created_at ASC, e.id ASC`,
    [fromIso, toIso, !!includeSimulated]
  );
  return r.rows;
}

/** Income totals over a set of revenue-event rows (already fetched). */
function totalsFromEvents(rows) {
  const t = {
    fees_earned_cents: 0,
    pro_revenue_cents: 0,
    total_revenue_cents: 0,
    pass_through_released_cents: 0,
    fee_events: 0,
    pro_payments: 0,
  };
  for (const r of rows) {
    if (r.event_type === 'fee_earned' || r.event_type === 'refund_reversal') {
      t.fees_earned_cents += r.fee_cents;
      t.pass_through_released_cents += r.gross_cents;
      t.fee_events += 1;
    } else if (r.event_type === 'pro_subscription') {
      t.pro_revenue_cents += r.fee_cents;
      t.pro_payments += 1;
    }
  }
  t.total_revenue_cents = t.fees_earned_cents + t.pro_revenue_cents;
  return t;
}

module.exports = {
  recordRevenueEvent,
  recordFeeEarned,
  recordReleaseReversal,
  recordProPayment,
  eventsInPeriod,
  totalsFromEvents,
};
