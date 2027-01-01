'use strict';
/**
 * billing.js — Pro subscription state management.
 *
 * The subscription STATE lives on the provider record (plan, plan_status,
 * trial_ends_at, pro_started_at, intro_ends_at). In simulation mode the
 * money side is stubbed (logged) and subscribe() activates Pro locally.
 * In Stripe mode, subscribe() starts a Stripe Checkout session in
 * subscription mode (STRIPE_PRO_PRICE_ID, trial from config.pro.trialDays)
 * where the provider enters a payment method; Pro is then set/cleared by
 * the webhook handler (handleSubscriptionEvent) from Stripe's own state.
 * If STRIPE_PRO_PRICE_ID is unset in Stripe mode, subscribe() fails loudly
 * with PRO_NOT_CONFIGURED instead of silently stubbing.
 */
const config = require('./config');
const { pool, audit } = require('./db');

function addDays(d, days) { return new Date(d.getTime() + days * 86400000); }
function addMonths(d, months) { const x = new Date(d); x.setMonth(x.getMonth() + months); return x; }

/**
 * Stripe mode: create (or reuse) the provider's Stripe Customer and start
 * a Checkout session in subscription mode. Returns { checkout_url } — Pro
 * is NOT activated here; the checkout.session.completed webhook does that
 * once the provider has actually entered a payment method.
 */
async function stripeCheckout(provider) {
  if (!config.pro.priceId) {
    const err = new Error('Pro billing is not configured: STRIPE_PRO_PRICE_ID is not set. Create the Pro recurring Price in Stripe and set STRIPE_PRO_PRICE_ID before offering Pro.');
    err.code = 'PRO_NOT_CONFIGURED';
    throw err;
  }
  const stripe = require('stripe')(config.stripe.secretKey);
  let customerId = provider.stripe_customer_id;
  if (!customerId) {
    const customer = await stripe.customers.create({
      email: provider.email, name: provider.business_name,
      metadata: { provider_id: String(provider.id) },
    });
    customerId = customer.id;
    await pool.query('UPDATE providers SET stripe_customer_id=$1 WHERE id=$2', [customerId, provider.id]);
  }
  const session = await stripe.checkout.sessions.create({
    mode: 'subscription',
    customer: customerId,
    line_items: [{ price: config.pro.priceId, quantity: 1 }],
    subscription_data: {
      trial_period_days: config.pro.trialDays,
      metadata: { provider_id: String(provider.id), plan: 'servicehold_pro' },
    },
    success_url: `${config.publicBaseUrl}/start?pro=success`,
    cancel_url: `${config.publicBaseUrl}/start?pro=cancel`,
    metadata: { provider_id: String(provider.id), plan: 'servicehold_pro' },
  });
  await audit(null, `provider:${provider.id}`, 'pro_checkout_started', session.id);
  return { checkout_url: session.url, stripe_customer_id: customerId };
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
  if (!config.simulation) {
    // Stripe mode: hand back a Checkout URL; Pro activates via webhook.
    const out = await stripeCheckout(provider);
    const fresh = await pool.query('SELECT * FROM providers WHERE id=$1', [provider.id]);
    return { checkout_url: out.checkout_url, provider: fresh.rows[0] };
  }
  // Simulation mode: unchanged local stub — activate Pro immediately.
  console.log(`[billing] STUB: would create Stripe subscription for provider ${provider.id} at intro price ${config.pro.introPriceCents} cents/mo`);
  const now = new Date();
  const introEnds = addMonths(now, config.pro.introMonths);
  const r = await pool.query(
    `UPDATE providers SET plan='pro', plan_status='active', pro_started_at=$1, intro_ends_at=$2,
       stripe_customer_id=$3, stripe_subscription_id=$4 WHERE id=$5 RETURNING *`,
    [now.toISOString(), introEnds.toISOString(), provider.stripe_customer_id || '', provider.stripe_subscription_id || '', provider.id]
  );
  await audit(null, `provider:${provider.id}`, 'pro_subscribed',
    `intro ${config.pro.introPriceCents} cents/mo until ${introEnds.toISOString()}, then ${config.pro.priceCents} cents/mo`);
  // Tax ledger: in simulation the stub "charge" is the subscription
  // payment event (marked simulated, so real tax exports exclude it).
  await require('./revenue').recordProPayment({
    providerId: provider.id,
    amountCents: config.pro.introPriceCents,
    stripeObjectId: '',
    note: 'Pro subscription activated (simulation stub — no real charge)',
  });
  return r.rows[0];
}

/**
 * Webhook entry point for Pro state (called from server.js):
 *   checkout.session.completed   -> attach the subscription, set Pro
 *                                   (status/trial read from the subscription)
 *   customer.subscription.updated -> mirror status (trialing/active/canceled)
 *   customer.subscription.deleted -> clear Pro
 * Providers are matched by stripe_subscription_id, falling back to the
 * Stripe customer id / checkout metadata provider_id.
 */
async function handleSubscriptionEvent(event) {
  const obj = event.data.object;
  const stripe = require('stripe')(config.stripe.secretKey);

  async function findProvider(subscriptionId, customerId, providerId) {
    if (providerId) {
      const r = await pool.query('SELECT * FROM providers WHERE id=$1', [Number(providerId)]);
      if (r.rows.length) return r.rows[0];
    }
    if (subscriptionId) {
      const r = await pool.query('SELECT * FROM providers WHERE stripe_subscription_id=$1', [subscriptionId]);
      if (r.rows.length) return r.rows[0];
    }
    if (customerId) {
      const r = await pool.query('SELECT * FROM providers WHERE stripe_customer_id=$1', [customerId]);
      if (r.rows.length) return r.rows[0];
    }
    return null;
  }

  async function applySubscription(provider, sub) {
    if (!provider || !sub) return;
    if (sub.status === 'canceled' || sub.status === 'incomplete_expired') {
      await pool.query(
        `UPDATE providers SET plan='standard', plan_status='cancelled', stripe_subscription_id=$1 WHERE id=$2`,
        [sub.id, provider.id]);
      await audit(null, `provider:${provider.id}`, 'pro_cleared_by_webhook', `subscription ${sub.id} status=${sub.status}`);
      return;
    }
    const trialing = sub.status === 'trialing';
    const trialEnds = sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null;
    await pool.query(
      `UPDATE providers SET plan='pro', plan_status=$1, stripe_subscription_id=$2,
         stripe_customer_id=COALESCE(NULLIF($3,''), stripe_customer_id),
         pro_started_at=COALESCE(pro_started_at, NOW()), trial_ends_at=COALESCE($4, trial_ends_at)
       WHERE id=$5`,
      [trialing ? 'trial' : 'active', sub.id, sub.customer || '', trialEnds, provider.id]);
    await audit(null, `provider:${provider.id}`, 'pro_synced_by_webhook', `subscription ${sub.id} status=${sub.status}`);
  }

  if (event.type === 'invoice.paid') {
    // A Pro invoice was actually PAID (first charge after trial, and every
    // renewal). This — not the subscription state change — is the revenue
    // event for the tax ledger. Deduped on the invoice id inside
    // recordProPayment, so webhook retries cannot double-count.
    const provider = await findProvider(obj.subscription, obj.customer, null);
    if (provider && obj.amount_paid > 0) {
      await require('./revenue').recordProPayment({
        providerId: provider.id,
        amountCents: obj.amount_paid,
        stripeObjectId: obj.id,
        note: `Pro subscription payment, invoice ${obj.id}, subscription ${obj.subscription || ''}`,
      });
      await audit(null, `provider:${provider.id}`, 'pro_payment_recorded', `invoice ${obj.id} amount_paid=${obj.amount_paid}`);
    }
    return;
  }
  if (event.type === 'checkout.session.completed') {
    if (obj.mode !== 'subscription' || !obj.subscription) return;
    const provider = await findProvider(obj.subscription, obj.customer, obj.metadata && obj.metadata.provider_id);
    if (!provider) return;
    const sub = await stripe.subscriptions.retrieve(obj.subscription);
    await applySubscription(provider, sub);
  } else if (event.type === 'customer.subscription.updated') {
    const provider = await findProvider(obj.id, obj.customer, obj.metadata && obj.metadata.provider_id);
    await applySubscription(provider, obj);
  } else if (event.type === 'customer.subscription.deleted') {
    const provider = await findProvider(obj.id, obj.customer, obj.metadata && obj.metadata.provider_id);
    if (!provider) return;
    await pool.query(
      `UPDATE providers SET plan='standard', plan_status='cancelled' WHERE id=$1`, [provider.id]);
    await audit(null, `provider:${provider.id}`, 'pro_cancelled_by_webhook', `subscription ${obj.id} deleted`);
  }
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

module.exports = { startTrial, subscribe, cancel, planSummary, handleSubscriptionEvent };
