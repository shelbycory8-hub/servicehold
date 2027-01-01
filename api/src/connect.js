'use strict';
/**
 * connect.js — Stripe Connect onboarding for providers (Accounts v2).
 *
 * A provider can only receive release transfers once they have a Connect
 * account OF THIS PLATFORM with payouts enabled. Onboarding flow:
 *   1. POST /api/provider/connect/onboard — creates the account (if the
 *      provider does not have one yet) via the Accounts v2 API, stores
 *      its id, and returns a Stripe-hosted account-link URL.
 *      return/refresh URLs point at /start.
 *   2. GET /api/provider/connect/status — reads the account back via the
 *      v1 API (details_submitted, charges_enabled, payouts_enabled);
 *      Stripe's docs direct integrations to v1 for those fields, which
 *      the v2 API does not expose.
 *
 * Accounts v2 migration (Jan 1, 2027): the platform's sandbox rejects v1
 * account creation outright ("Stripe no longer recommends Accounts v1
 * for new Connect integrations", HTTP 400 invalid_request_error), and the
 * pinned stripe-node v16 has no v2 surface, so creation + account links
 * go through ./stripe-v2.js. The configuration below reproduces the old
 * Express behaviour exactly:
 *   v1 type:'express'  ==  dashboard:'express'
 *                          + defaults.responsibilities.fees_collector:'application'
 *                          + defaults.responsibilities.losses_collector:'application'
 *                          (requirements_collector is computed by Stripe
 *                           from those two + dashboard; it cannot be set)
 *   v1 capabilities.card_payments  ==  configuration.merchant.capabilities.card_payments
 *   v1 capabilities.transfers      ==  configuration.recipient.capabilities
 *                                        .stripe_balance.stripe_transfers
 *
 * Failure observability (Jan 1, 2027): every Stripe call on this path is
 * wrapped with a stage name (ACCOUNT_CREATE_FAILED / ACCOUNT_LINK_FAILED
 * / ACCOUNT_RETRIEVE_FAILED). Failures are logged as ONE structured JSON
 * line carrying request_id, git_sha, stage and Stripe's type/code/
 * requestId, and rethrown as an error whose clientMessage is safe to show
 * the caller (raw Stripe messages never leave the server) while
 * stripeRequestId rides along so the route can return it for matching
 * against Stripe's Developers → Logs.
 *
 * In simulation mode there is no Stripe client; status reports the local
 * state and onboarding returns simulated:true.
 */
const config = require('./config');
const { pool, audit } = require('./db');
const buildMeta = require('./build-meta');
const stripeV2 = require('./stripe-v2');

function stripeClient() {
  return require('./payments').stripe; // null in simulation mode
}

function logLine(level, fields) {
  console[level](JSON.stringify(fields));
}

function baseLog(ctx, extra) {
  return Object.assign(
    {
      request_id: (ctx && ctx.requestId) || null,
      git_sha: buildMeta.gitSha,
      boot_time: buildMeta.bootTime,
    },
    extra || {}
  );
}

function logStripeFailure(event, stage, ctx, providerId, e) {
  logLine(
    'error',
    baseLog(ctx, {
      event,
      stage,
      provider_id: providerId,
      stripe_type: (e && e.type) || null,
      stripe_code: (e && e.code) || null,
      stripe_param: (e && e.param) || null,
      stripe_status: (e && e.statusCode) || null,
      stripe_request_id: (e && e.requestId) || null,
      message: (e && e.message) || String(e),
    })
  );
  // Diag mirror (Jan 1, 2027): the DO edge can eat the 502 response, so
  // persist a redacted copy (stage/type/code + merchant acct suffix only,
  // never the raw message) to audit_log, readable via /api/health.
  try {
    const msg = (e && e.message) || '';
    const m = msg.match(/acct_[A-Za-z0-9]+/);
    const detail = JSON.stringify({
      stage,
      stripe_type: (e && e.type) || null,
      stripe_code: (e && e.code) || null,
      acct_suffix: m ? m[0].slice(-5) : null,
      stripe_request_id: (e && e.requestId) || null,
    });
    Promise.resolve(audit(null, 'system', 'stripe_connect_failure', detail)).catch(() => {});
  } catch (_) { /* diag must never break the request path */ }
}

/** The error the route layer turns into the structured 502 body. */
function stageError(stage, clientMessage, cause) {
  const err = new Error(clientMessage);
  err.stage = stage;
  err.clientMessage = clientMessage;
  err.stripeRequestId = (cause && cause.requestId) || null;
  err.cause = cause || null;
  return err;
}

/** Create the provider's Connect account (Accounts v2) if needed; returns the account id. */
async function ensureAccount(provider, ctx = {}) {
  if (provider.stripe_account_id) return provider.stripe_account_id;
  logLine('log', baseLog(ctx, { event: 'stripe_v2_account_create_start', provider_id: provider.id }));
  let acct;
  try {
    acct = await stripeV2.createAccount(
      {
        contact_email: provider.email,
        display_name: provider.business_name || undefined,
        dashboard: 'express',
        identity: { country: 'US' },
        defaults: {
          responsibilities: { fees_collector: 'application', losses_collector: 'application' },
        },
        configuration: {
          merchant: { capabilities: { card_payments: { requested: true } } },
          recipient: { capabilities: { stripe_balance: { stripe_transfers: { requested: true } } } },
        },
        metadata: { provider_id: String(provider.id), platform: 'mslink' },
      },
      // Deterministic per provider: a transport retry, a double-submit,
      // or a re-run after a crash can never create a second account —
      // Stripe replays the original create instead.
      { idempotencyKey: `mslink_acct_create_provider_${provider.id}` }
    );
  } catch (e) {
    logStripeFailure('stripe_v2_account_create_error', 'ACCOUNT_CREATE_FAILED', ctx, provider.id, e);
    throw stageError('ACCOUNT_CREATE_FAILED', 'Stripe could not create the payout account. Please try again.', e);
  }
  logLine(
    'log',
    baseLog(ctx, { event: 'stripe_v2_account_create_ok', provider_id: provider.id, account_id: acct.id })
  );
  await pool.query('UPDATE providers SET stripe_account_id=$1 WHERE id=$2', [acct.id, provider.id]);
  await audit(null, `provider:${provider.id}`, 'connect_account_created', acct.id);
  return acct.id;
}

async function createOnboardingLink(provider, ctx = {}) {
  if (config.simulation) return { simulated: true, url: null };
  const accountId = await ensureAccount(provider, ctx);
  logLine(
    'log',
    baseLog(ctx, { event: 'stripe_v2_account_link_create_start', provider_id: provider.id, account_id: accountId })
  );
  let link;
  try {
    link = await stripeV2.createAccountLink({
      account: accountId,
      use_case: {
        type: 'account_onboarding',
        account_onboarding: {
          // Current documented shape (Stripe-Version 2026-12-16.preview;
          // "Onboard your connected account" guide, docs.stripe.com/
          // connect/saas/tasks/onboard): the link collects for the
          // configurations ALREADY on the account — there is no
          // `configurations` field on the link in this API version. An
          // earlier preview iteration had one; the current API rejects
          // it with HTTP 400 invalid_fields ("use_case.account_onboarding
          // .configurations: Unknown field"), observed live Jan 1, 2027
          // (Stripe requests req_v2yOCLZnx6xiDpk7v, req_v2alDIxIexXugtTCk).
          // collection_options.fields='eventually_due' reproduces the
          // old v1 Express up-front onboarding (collect everything due
          // now or eventually in one pass); the v2 default is
          // 'currently_due'.
          collection_options: { fields: 'eventually_due' },
          refresh_url: `${config.publicBaseUrl}/start?connect=refresh`,
          return_url: `${config.publicBaseUrl}/start?connect=return`,
        },
      },
    });
  } catch (e) {
    logStripeFailure('stripe_v2_account_link_error', 'ACCOUNT_LINK_FAILED', ctx, provider.id, e);
    throw stageError('ACCOUNT_LINK_FAILED', 'Stripe could not start the payout setup flow. Please try again.', e);
  }
  logLine(
    'log',
    baseLog(ctx, { event: 'stripe_v2_account_link_create_ok', provider_id: provider.id, account_id: accountId })
  );
  await audit(null, `provider:${provider.id}`, 'connect_onboarding_link_created', accountId);
  return { simulated: false, url: link.url, account_id: accountId };
}

async function onboardingStatus(provider, ctx = {}) {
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
    logStripeFailure('stripe_account_retrieve_error', 'ACCOUNT_RETRIEVE_FAILED', ctx, provider.id, e);
    throw stageError('ACCOUNT_RETRIEVE_FAILED', 'Stripe could not read the payout account status. Please try again.', e);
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
