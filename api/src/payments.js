'use strict';
/**
 * payments.js — money movement for MSLink.
 *
 * Architecture (Stripe Connect, marketplace pattern):
 *   1. The customer pays on the PLATFORM's Stripe account (PaymentIntent /
 *      Checkout). The charge succeeds and the funds stay on the platform
 *      balance — NO transfer is made yet. The order becomes 'secured'.
 *   2. When the customer confirms the work is done, the API creates a
 *      Transfer of (service price − provider's fee share) to the provider's
 *      connected account. Only now is the platform fee earned.
 *   3. If a dispute is resolved as a refund, the full amount the customer
 *      paid (service price + customer's fee share) is refunded. No fee is
 *      kept on refunded or never-completed jobs.
 *
 * This is payment protection via delayed transfer. It is NOT a licensed
 * escrow service and is never described as one.
 *
 * When no Stripe secret key is configured, SIMULATION mode runs the exact
 * same state machine against a mock ledger (rows in `payouts` marked
 * simulated=true) so the whole product can be exercised with no keys.
 */
const config = require('./config');
const { pool, audit } = require('./db');

let stripe = null;
if (!config.simulation) {
  // Explicit network behaviour (hardened Jan 1, 2027 after the production
  // Connect-onboard edge-502 incident): stripe-node's defaults are an 80s
  // timeout and no automatic retries, and client creation here previously
  // passed NO options at all. A bounded timeout plus retries means a sick
  // Stripe connection fails as a catchable error the routes can log and
  // answer with JSON — never as a silently dropped request.
  stripe = require('stripe')(config.stripe.secretKey, {
    timeout: 30000,
    maxNetworkRetries: 2,
  });
}

/**
 * Take the customer's payment. Returns { clientSecret?, paymentIntentId }.
 * In simulation mode this instantly "succeeds" and marks the order secured.
 */
async function chargeCustomer(order) {
  if (config.simulation) {
    const fakeId = 'sim_pi_' + order.id + '_' + Date.now();
    await pool.query(
      `UPDATE orders SET status='secured', stripe_payment_intent_id=$1, paid_at=NOW() WHERE id=$2`,
      [fakeId, order.id]
    );
    await audit(order.id, 'customer', 'payment_secured_simulated', `Simulated charge of ${order.customer_total_cents} cents`);
    return { simulated: true, paymentIntentId: fakeId };
  }
  const intent = await stripe.paymentIntents.create({
    amount: order.customer_total_cents,
    currency: 'usd',
    // Funds stay on the platform account. The transfer happens at release.
    // (No transfer_data / on_behalf_of here by design.)
    automatic_payment_methods: { enabled: true },
    metadata: { order_id: String(order.id), kind: 'servicehold_order' },
    receipt_email: order.customer_email || undefined,
    description: `MSLink payment protection — ${order.service_title}`,
  });
  await pool.query('UPDATE orders SET stripe_payment_intent_id=$1 WHERE id=$2', [intent.id, order.id]);
  await audit(order.id, 'system', 'payment_intent_created', intent.id);
  // The pay page needs the publishable key + client_secret to confirm the
  // PaymentIntent with Stripe.js. The publishable key is public by design.
  return { simulated: false, paymentIntentId: intent.id, clientSecret: intent.client_secret, publishableKey: config.stripe.publishableKey };
}

/** Called by the webhook (or, in simulation, directly) once a charge succeeded. */
async function markSecured(order, chargeId) {
  await pool.query(
    `UPDATE orders SET status='secured', stripe_charge_id=$1, paid_at=NOW()
     WHERE id=$2 AND status='awaiting_payment'`,
    [chargeId || '', order.id]
  );
  await audit(order.id, 'stripe-webhook', 'payment_secured', chargeId || '');
}

/**
 * Execute ONE release event of `amountCents` of service value against an
 * order (a milestone/partial release, or the final release of the whole
 * remaining balance).
 *
 * Per-release fee model (Cory's decision): the platform fee is computed on
 * THIS release's amount, using the order's snapshotted schedule and split
 * rules. The provider's share is deducted from this transfer. The
 * customer's share is drawn from the fee amount the customer prepaid at
 * funding time (their share of the fee on the full job). If repeated flat
 * fees across many releases would push total customer shares above what
 * the customer prepaid, MSLink absorbs the difference — the customer
 * is NEVER charged more than the total they agreed to before paying.
 *
 * Order status derives from amounts afterwards:
 *   released_cents < amount  -> partially_released
 *   released_cents = amount  -> released
 */
async function executeRelease(order, provider, amountCents, releaseRequestId) {
  const { feeForRelease } = require('./fees');
  const fee = feeForRelease(order, amountCents);
  const prepaidLeft = order.fee_customer_cents - order.fee_customer_collected_cents;
  const customerCollected = Math.min(fee.fee_customer_cents, Math.max(0, prepaidLeft));
  const net = amountCents - fee.fee_provider_cents;

  let transferId = '';
  if (config.simulation) {
    transferId = 'sim_tr_' + order.id + '_' + Date.now();
  } else {
    if (!provider.stripe_account_id) {
      const err = new Error('Provider has no connected Stripe account yet — release stays pending.');
      err.code = 'NO_CONNECTED_ACCOUNT';
      throw err;
    }
    // The account must be a real Connect account of this platform with
    // payouts enabled — a pasted or unfinished account ID cannot receive
    // transfers. Same refusal code as the missing-account case.
    let acct = null;
    try {
      acct = await stripe.accounts.retrieve(provider.stripe_account_id);
    } catch (e) {
      const err = new Error('Provider payout account could not be verified with Stripe — release stays pending.');
      err.code = 'NO_CONNECTED_ACCOUNT';
      throw err;
    }
    if (!acct.payouts_enabled) {
      const err = new Error('Provider has not finished payout account setup yet — release stays pending.');
      err.code = 'NO_CONNECTED_ACCOUNT';
      throw err;
    }
    const transfer = await stripe.transfers.create({
      amount: net,
      currency: 'usd',
      destination: provider.stripe_account_id,
      metadata: { order_id: String(order.id), release_request_id: String(releaseRequestId || '') },
      description: `MSLink release for order ${order.id}`,
    });
    transferId = transfer.id;
  }

  const newReleased = order.released_cents + amountCents;
  const newStatus = newReleased >= order.amount_cents ? 'released' : 'partially_released';
  await pool.query(
    `UPDATE orders SET released_cents=$1, fee_customer_collected_cents=fee_customer_collected_cents+$2,
       status=$3, stripe_transfer_id=$4, released_at=CASE WHEN $3='released' THEN NOW() ELSE released_at END
     WHERE id=$5`,
    [newReleased, customerCollected, newStatus, transferId, order.id]
  );
  await pool.query(
    `INSERT INTO payouts (provider_id, order_id, release_request_id, gross_cents, fee_cents, net_cents, stripe_transfer_id, simulated)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [order.provider_id, order.id, releaseRequestId || null, amountCents, fee.fee_provider_cents, net, transferId, config.simulation]
  );
  // Tax ledger: the fee on this release is EARNED at this moment — record
  // it (provider share deducted here + customer share collected from the
  // prepaid pool). The gross is pass-through principal, not income.
  await require('./revenue').recordFeeEarned({
    order, releaseRequestId, amountCents,
    feeProviderCents: fee.fee_provider_cents,
    customerCollectedCents: customerCollected,
    transferId,
  });
  if (releaseRequestId) {
    await pool.query(
      `UPDATE release_requests SET status='confirmed', confirmed_at=NOW(), stripe_transfer_id=$1,
         fee_total_cents=$2, fee_customer_cents=$3, fee_provider_cents=$4, fee_customer_collected_cents=$5
       WHERE id=$6`,
      [transferId, fee.fee_total_cents, fee.fee_customer_cents, fee.fee_provider_cents, customerCollected, releaseRequestId]
    );
  }
  await audit(order.id, 'system', 'release_executed',
    `amount=${amountCents} fee_total=${fee.fee_total_cents} fee_provider=${fee.fee_provider_cents} fee_customer_charged=${customerCollected} net=${net} transfer=${transferId} status=${newStatus}`);
  return { transferId, netCents: net, fee, newStatus, releasedCents: newReleased };
}

/** Release the entire remaining balance (final confirmation / dispute resolution). */
async function releaseToProvider(order, provider) {
  const remaining = order.amount_cents - order.released_cents;
  if (remaining <= 0) throw new Error('Nothing left to release on this order');
  return executeRelease(order, provider, remaining, null);
}

/**
 * Refund everything still held for this order: the unreleased service
 * balance PLUS any unspent part of the customer's prepaid fee share.
 * Releases already confirmed are NOT touched here (see reverseRelease for
 * disputes that target a specific release). No fee is kept on money that
 * is refunded.
 */
async function refundCustomer(order) {
  const refundAmount = (order.amount_cents - order.released_cents)
    + (order.fee_customer_cents - order.fee_customer_collected_cents);
  let refundId = '';
  if (config.simulation) {
    refundId = 'sim_re_' + order.id + '_' + Date.now();
  } else {
    const refund = await stripe.refunds.create({
      payment_intent: order.stripe_payment_intent_id,
      amount: refundAmount,
    });
    refundId = refund.id;
  }
  await pool.query(
    `UPDATE orders SET status='refunded', stripe_refund_id=$1, refunded_at=NOW(),
       refunded_cents=refunded_cents+$2 WHERE id=$3`,
    [refundId, refundAmount, order.id]
  );
  await audit(order.id, 'system', 'payment_refunded', `amount=${refundAmount} (unreleased service + unspent customer fee share); no fee kept on refunded money; refund=${refundId}`);
  return { refundId, refundAmount };
}

/**
 * Reverse one confirmed release (dispute resolution targeting that specific
 * release): the provider's transfer is reversed in the ledger and the
 * customer is refunded that release's amount plus the customer fee share
 * that release collected.
 */
async function reverseRelease(order, provider, releaseReq) {
  const payoutRow = await pool.query(
    'SELECT * FROM payouts WHERE release_request_id=$1 ORDER BY id DESC LIMIT 1', [releaseReq.id]
  );
  const payout = payoutRow.rows[0];
  const net = payout ? payout.net_cents : releaseReq.amount_cents - releaseReq.fee_provider_cents;
  if (!config.simulation && releaseReq.stripe_transfer_id) {
    await stripe.transfers.createReversal(releaseReq.stripe_transfer_id, { amount: net });
  }
  await pool.query(
    `INSERT INTO payouts (provider_id, order_id, release_request_id, gross_cents, fee_cents, net_cents, stripe_transfer_id, simulated)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [order.provider_id, order.id, releaseReq.id, -releaseReq.amount_cents, -releaseReq.fee_provider_cents, -net, releaseReq.stripe_transfer_id, config.simulation]
  );
  // Tax ledger: reversing a release gives back the fee that was earned on
  // it — record the negative event so quarterly income nets correctly.
  await require('./revenue').recordReleaseReversal({ order, releaseReq });
  const refundAmount = releaseReq.amount_cents + releaseReq.fee_customer_collected_cents;
  if (!config.simulation) {
    await stripe.refunds.create({ payment_intent: order.stripe_payment_intent_id, amount: refundAmount });
  }
  const newReleased = order.released_cents - releaseReq.amount_cents;
  const newStatus = newReleased > 0 ? 'partially_released' : 'secured';
  await pool.query(
    `UPDATE orders SET released_cents=$1, fee_customer_collected_cents=fee_customer_collected_cents-$2,
       refunded_cents=refunded_cents+$3, status=$4 WHERE id=$5`,
    [newReleased, releaseReq.fee_customer_collected_cents, refundAmount, newStatus, order.id]
  );
  await pool.query(`UPDATE release_requests SET status='rejected' WHERE id=$1`, [releaseReq.id]);
  await audit(order.id, 'system', 'release_reversed',
    `release=${releaseReq.id} amount=${releaseReq.amount_cents} refund=${refundAmount} status=${newStatus}`);
  return { refundAmount, newStatus };
}

module.exports = { chargeCustomer, markSecured, releaseToProvider, refundCustomer, executeRelease, reverseRelease, stripe };
