'use strict';
/**
 * connect.js — Stripe Connect Express onboarding for providers.
 *
 * A provider can only receive release transfers once they have a Connect
 * account OF THIS PLATFORM with payouts enabled. Onboarding flow:
 *   1. POST /api/provider/connect/onboard — creates the Express account (if
 *      the provider does not have one yet), stores its id, and returns a
 *      Stripe-hosted account-link URL. return/refresh URLs point at /start.
 *   2. GET /api/provider/connect/status — reads the account back from
 *      Stripe: details_submitted, charges_enabled, payouts_enabled.
 * The free-text stripe_account_id profile field remains as a fallback, but
 * this is the primary path. In simulation mode there is no Stripe client;
 * status reports the local state and onboarding returns simulated:true.
 */
const config = require('./config');
const { pool, audit } = require('./db');

function stripeClient() {
  return require('./payments').stripe; // null in simulation mode
}

/**
 * Log a Stripe failure with everything needed to diagnose it from the app
 * logs (error type/code/message, HTTP status, Stripe request id), then
 * rethrow a clean Error whose message is safe to show the caller.
 * Added Jan 1, 2027 after the production onboard incident, where failures
 * surfaced only as a DigitalOcean edge 502 and NOTHING was logged anywhere.
 */
function stripeFailure(context, providerId, e) {
  console.error(`[connect] ${context} failed for provider ${providerId}:`, {
    type: e && e.type,
    code: e && e.code,
    message: e && e.message,
    statusCode: e && e.statusCode,
    requestId: e && e.requestId,
    rawType: e && e.rawType,
  });
  const detail = (e && e.message) || 'unknown Stripe error';
  return new Error(`Stripe ${context} failed: ${detail}`);
}

/** Create the provider's Express account if needed; returns the account id. */
async function ensureAccount(provider) {
  if (provider.stripe_account_id) return provider.stripe_account_id;
  const stripe = stripeClient();
  let acct;
  try {
    acct = await stripe.accounts.create({
      type: 'express',
      country: 'US',
      email: provider.email,
      business_profile: { name: provider.business_name || undefined },
      capabilities: {
        card_payments: { requested: true },
        transfers: { requested: true },
      },
      metadata: { provider_id: String(provider.id), platform: 'mslink' },
      // Deterministic per provider: an SDK retry, a double-submit, or a
      // re-run after a crash can never create a second account — Stripe
      // replays the original create instead.
    }, { idempotencyKey: `mslink_acct_create_provider_${provider.id}` });
  } catch (e) {
    throw stripeFailure('accounts.create', provider.id, e);
  }
  await pool.query('UPDATE providers SET stripe_account_id=$1 WHERE id=$2', [acct.id, provider.id]);
  await audit(null, `provider:${provider.id}`, 'connect_account_created', acct.id);
  return acct.id;
}

async function createOnboardingLink(provider) {
  if (config.simulation) return { simulated: true, url: null };
  const stripe = stripeClient();
  const accountId = await ensureAccount(provider);
  let link;
  try {
    link = await stripe.accountLinks.create({
      account: accountId,
      refresh_url: `${config.publicBaseUrl}/start?connect=refresh`,
      return_url: `${config.publicBaseUrl}/start?connect=return`,
      type: 'account_onboarding',
    });
  } catch (e) {
    throw stripeFailure('accountLinks.create', provider.id, e);
  }
  await audit(null, `provider:${provider.id}`, 'connect_onboarding_link_created', accountId);
  return { simulated: false, url: link.url, account_id: accountId };
}

async function onboardingStatus(provider) {
  const base = {
    account_id: provider.stripe_account_id || '',
    connected: !!provider.stripe_account_id,
    details_submitted: false,
    charges_enabled: false,
    payouts_enabled: false,
    requirements_due: [],
  };
  if (!provider.stripe_account_id) return { ...base, simulated: config.simulation };
  if (config.simulation) {
    // No Stripe to ask; a stored id counts as connected for the mock ledger.
    return { ...base, simulated: true, details_submitted: true, charges_enabled: true, payouts_enabled: true };
  }
  const stripe = stripeClient();
  let acct;
  try {
    acct = await stripe.accounts.retrieve(provider.stripe_account_id);
  } catch (e) {
    throw stripeFailure('accounts.retrieve', provider.id, e);
  }
  return {
    account_id: acct.id,
    connected: true,
    details_submitted: !!acct.details_submitted,
    charges_enabled: !!acct.charges_enabled,
    payouts_enabled: !!acct.payouts_enabled,
    requirements_due: (acct.requirements && acct.requirements.currently_due) || [],
    simulated: false,
  };
}

module.exports = { ensureAccount, createOnboardingLink, onboardingStatus };
