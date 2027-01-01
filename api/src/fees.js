'use strict';
/**
 * fees.js — platform fee computation for ServiceHold.
 *
 * Total platform fee = round(amount_cents * percent / 100) + flat_cents.
 *
 * Who pays it is controlled by FEE_PAYER:
 *   'provider' — the whole fee is deducted from the provider's transfer at
 *                release. The customer is charged exactly the service price
 *                and never sees a fee line.
 *   'customer' — the whole fee is added on top of the service price. The pay
 *                page shows, BEFORE payment: service price, a line labeled
 *                "Transaction fee: $X.XX", and the total. The customer agrees
 *                to that total. The provider receives the full service price.
 *   'split'    — the fee is split. The customer's share (FEE_SPLIT_CUSTOMER_
 *                PERCENT of the fee, default 50%) is added on top and shown
 *                as the "Transaction fee" line before payment. The provider's
 *                share is deducted from the transfer at release. Both shares
 *                are itemized: the customer receipt shows the customer's fee
 *                line; the provider payout view shows the provider's fee
 *                deduction.
 *
 * Rules that hold in every mode:
 *   - The fee is NEVER labeled as tax.
 *   - The fee is NEVER added silently after the customer has agreed.
 *   - The breakdown is snapshotted onto the order at creation time, so a
 *     later config change can never alter an order a customer already saw.
 *   - The fee is EARNED ONLY ON RELEASE. If a job is refunded or never
 *     completed, no fee is kept: a refund returns the customer's full
 *     payment (service price + their fee share), and the provider share
 *     only ever comes out of a transfer that actually happens at release.
 *
 * Shipped defaults (Cory's chosen launch pricing, decided Jan 1, 2027):
 * 3% + $2.00 flat, FEE_PAYER=split, customer share 50%.
 */

const config = require('./config');

/**
 * @param {number} amountCents service price in cents
 * @param {object} [feeConfig] defaults to the live env config
 * @returns {{fee_total_cents:number, fee_customer_cents:number,
 *            fee_provider_cents:number, fee_payer:string,
 *            customer_total_cents:number, provider_net_cents:number}}
 */
function computeFees(amountCents, feeConfig) {
  const fc = feeConfig || config.fees;
  const totalFee = Math.max(
    0,
    Math.round((amountCents * fc.percent) / 100) + fc.flatCents
  );

  let customerShare = 0;
  let providerShare = 0;
  if (fc.payer === 'customer') {
    customerShare = totalFee;
  } else if (fc.payer === 'split') {
    customerShare = Math.round((totalFee * fc.splitCustomerPercent) / 100);
    providerShare = totalFee - customerShare;
  } else {
    providerShare = totalFee;
  }

  return {
    fee_total_cents: totalFee,
    fee_customer_cents: customerShare,
    fee_provider_cents: providerShare,
    fee_payer: fc.payer,
    customer_total_cents: amountCents + customerShare,
    provider_net_cents: amountCents - providerShare,
  };
}

/** Format cents as $X.XX */
function fmt(cents) {
  return '$' + (cents / 100).toFixed(2);
}

/**
 * Is this provider on Pro fee rates at the given date?
 * Pro applies when the subscription is active, or when a free trial is
 * still running (trial_ends_at in the future at `atDate`).
 */
function isProAt(provider, atDate) {
  if (!provider || provider.plan !== 'pro') return false;
  const at = atDate ? new Date(atDate) : new Date();
  if (provider.plan_status === 'active') return true;
  if (provider.plan_status === 'trial' && provider.trial_ends_at) {
    return new Date(provider.trial_ends_at) > at;
  }
  return false;
}

/**
 * The fee schedule that applies to a NEW order for this provider, judged by
 * the provider's plan state on the order's creation date. The resulting
 * breakdown is snapshotted onto the order (see computeFees), so the rates a
 * customer agreed to can never change afterwards — even if the provider's
 * trial later expires or converts.
 */
function scheduleFor(provider, atDate) {
  if (isProAt(provider, atDate)) {
    return {
      schedule: 'pro',
      feeConfig: {
        payer: 'split',
        percent: config.pro.feePercent,
        flatCents: config.pro.feeFlatCents,
        splitCustomerPercent: config.fees.splitCustomerPercent,
      },
    };
  }
  return { schedule: 'standard', feeConfig: config.fees };
}

/**
 * Rebuild the fee config that applies to an EXISTING order (from its
 * snapshotted schedule + payer mode). Per-release fees are computed with
 * this config on each release amount — Cory's model: the platform fee
 * applies per release event, on the amount released in that event, with
 * the same split rules each time.
 */
function feeConfigForOrder(order) {
  const rates = order.fee_schedule === 'pro'
    ? { percent: config.pro.feePercent, flatCents: config.pro.feeFlatCents }
    : { percent: config.fees.percent, flatCents: config.fees.flatCents };
  return {
    payer: order.fee_payer,
    percent: rates.percent,
    flatCents: rates.flatCents,
    splitCustomerPercent: order.fee_split_customer_percent != null
      ? order.fee_split_customer_percent
      : config.fees.splitCustomerPercent,
  };
}

/** Fee for one release event of `amountCents` against an existing order. */
function feeForRelease(order, amountCents) {
  return computeFees(amountCents, feeConfigForOrder(order));
}

module.exports = { computeFees, fmt, isProAt, scheduleFor, feeConfigForOrder, feeForRelease };
