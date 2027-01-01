'use strict';
/**
 * billing.js — Pro subscription state management.
 *
 * The subscription STATE lives on the provider record (plan, plan_status,
 * trial_ends_at, pro_started_at, intro_ends_at) and is fully functional.
 * The money side — Stripe Billing — is STUBBED in simulation mode (logged),
 * and in Stripe mode the calls below are written against the Stripe API but
 * unexercised until Cory's Stripe account, a Pro Price ID
 * (STRIPE_PRO_PRICE_ID), and live verification exist. Same status as the
 * rest of Stripe mode in this build; see docs/GO-LIVE-CHECKLIST.md.
 */
const config = require('./config');
const { pool, audit } = require('./db');

function addDays(d, days) { return new Date(d.getTime() + days * 86400000); }
function addMonths(d, months) { const x = new Date(d); x.setMonth(x.getMonth() + months); return x; }

async function stripeSubscribe(provider) {
  if (config.simulation || !process.env.STRIPE_PRO_PRICE_ID) {
    console.log(`[billing] STUB: would create Stripe subscription for provider ${provider.id} at intro price ${config.pro.introPriceCents} cents/mo`);
    return { stripe_customer_id: provider.stripe_customer_id || '', stripe_subscription_id: provider.stripe_subscription_id || '' };
  }
  // Written against the Stripe API; unexercised in this build.
  const stripe = require('stripe')(config.stripe.secretKey);
  let customerId = provider.stripe_customer_id;
  if (!customerId) {
    const customer = await stripe.customers.create({ email: provider.email, name: provider.business_name });
    customerId = customer.id;
  }
  const sub = await stripe.subscriptions.create({
    customer: customerId,
    items: [{ price: process.env.STRIPE_PRO_PRICE_ID }],
    metadata: { provider_id: String(provider.id), plan: 'servicehold_pro' },
  });
  return { stripe_customer_id: customerId, stripe_subscription_id: sub.id };
}

async function startTrial(provider) {
  const ends = addDays(new Date(), config.pro.trialDays);
  const r = await pool.query(
    `UPDATE providers SET plan='pro', plan_status='trial', trial_ends_at=$1
     WHERE id=$2 RETURNING *`,
    [ends.toISOString(), provider.id]
  );
  await audit(null, `provider:${provider.id}`, 'pro_trial_started', `trial_ends_at=${ends.toISOString()}`);
  return r.rows[0];
}

async function subscribe(provider) {
  const now = new Date();
  const ids = await stripeSubscribe(provider);
  const introEnds = addMonths(now, config.pro.introMonths);
  const r = await pool.query(
    `UPDATE providers SET plan='pro', plan_status='active', pro_started_at=$1, intro_ends_at=$2,
       stripe_customer_id=$3, stripe_subscription_id=$4 WHERE id=$5 RETURNING *`,
    [now.toISOString(), introEnds.toISOString(), ids.stripe_customer_id, ids.stripe_subscription_id, provider.id]
  );
  await audit(null, `provider:${provider.id}`, 'pro_subscribed',
    `intro ${config.pro.introPriceCents} cents/mo until ${introEnds.toISOString()}, then ${config.pro.priceCents} cents/mo`);
  return r.rows[0];
}

async function cancel(provider) {
  if (!config.simulation && provider.stripe_subscription_id) {
    try {
      const stripe = require('stripe')(config.stripe.secretKey);
      await stripe.subscriptions.cancel(provider.stripe_subscription_id);
    } catch (e) {
      console.log('[billing] Stripe cancel failed (stub environment?):', e.message);
    }
  }
  const r = await pool.query(
    `UPDATE providers SET plan='standard', plan_status='cancelled' WHERE id=$1 RETURNING *`,
    [provider.id]
  );
  await audit(null, `provider:${provider.id}`, 'pro_cancelled', '');
  return r.rows[0];
}

/** What the provider currently pays / would pay — for plan screens. */
function planSummary(provider) {
  const pro = require('./fees').isProAt(provider, new Date());
  return {
    plan: provider.plan,
    plan_status: provider.plan_status,
    on_pro_rates: pro,
    trial_ends_at: provider.trial_ends_at,
    intro_ends_at: provider.intro_ends_at,
    pricing: {
      standard: { percent: config.fees.percent, flat_cents: config.fees.flatCents, payer: config.fees.payer },
      pro: {
        percent: config.pro.feePercent, flat_cents: config.pro.feeFlatCents, payer: 'split',
        monthly_cents: config.pro.priceCents,
        intro_monthly_cents: config.pro.introPriceCents,
        intro_months: config.pro.introMonths,
        trial_days: config.pro.trialDays,
      },
    },
  };
}

module.exports = { startTrial, subscribe, cancel, planSummary };
