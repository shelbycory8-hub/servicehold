'use strict';
/**
 * stripe-v2.js — minimal Accounts v2 transport for Stripe Connect.
 *
 * Why this exists: the pinned stripe-node v16 (16.12.0) has NO Accounts v2
 * surface at all — no stripe.v2.* resources and no rawRequest — while the
 * Stripe platform now rejects new v1 connected-account creation
 * ("Stripe no longer recommends Accounts v1 for new Connect integrations",
 * HTTP 400, observed in the sandbox request log Jan 1, 2027). Rather than
 * upgrading the SDK (which would re-pin the API version for EVERY v1 call
 * the money paths already rely on), the two v2 calls Connect needs are
 * made here directly, with the same operational discipline as the SDK
 * client in payments.js: a bounded timeout and retries on NETWORK
 * errors only (HTTP error responses are never retried).
 *
 * Timeout budget: the default is 30s / 2 retries, but account CREATION
 * runs on the provider-onboard request path, which sits behind the
 * DigitalOcean App Platform edge — a worst case of 3 attempts x 30s
 * (~91s) outlasts the edge's forwarding window, so a slow Stripe answer
 * surfaced to the caller as an edge error page instead of this app's
 * structured JSON (observed Jan 1, 2027). createAccount therefore uses
 * a 10s timeout + 1 retry (~20s worst case), so failures come back as
 * the app's own stage-tagged error inside the edge window.
 *
 * The Stripe-Version sent is a `.preview` version (see config.js):
 * /v2/core/* is a public-preview feature and Stripe 404s the GA twin.
 *
 * Only account creation and account-link creation live here. Reading an
 * account back stays on the v1 SDK (stripe.accounts.retrieve): Stripe's
 * own docs direct integrations to the v1 API for charges_enabled /
 * payouts_enabled / details_submitted, which v2 does not expose.
 *
 * Errors are thrown as Error objects carrying the Stripe error fields
 * (type, code, param, statusCode, requestId — the last from Stripe's
 * Request-Id response header) so callers can log them structurally and
 * match the attempt against Stripe's Developers → Logs.
 */
const config = require('./config');

const TIMEOUT_MS = 30000;
const MAX_NETWORK_RETRIES = 2;
// Onboard-path budget for account creation (see header comment).
const CREATE_TIMEOUT_MS = 10000;
const CREATE_MAX_NETWORK_RETRIES = 1;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorFromResponse(status, bodyText, requestId) {
  let parsed = null;
  try { parsed = JSON.parse(bodyText); } catch (e) { /* non-JSON body */ }
  const eo = (parsed && parsed.error) || {};
  const err = new Error(eo.message || `Stripe v2 request failed with HTTP ${status}`);
  err.type = eo.type || null;
  err.code = eo.code || null;
  err.param = eo.param || null;
  err.statusCode = status;
  err.requestId = requestId || null;
  return err;
}

async function v2Request(method, pathName, body, opts = {}) {
  const url = config.stripeV2.baseUrl + pathName;
  const timeoutMs = opts.timeoutMs || TIMEOUT_MS;
  const maxNetworkRetries =
    opts.maxNetworkRetries != null ? opts.maxNetworkRetries : MAX_NETWORK_RETRIES;
  const headers = {
    Authorization: `Bearer ${config.stripe.secretKey}`,
    'Stripe-Version': config.stripeV2.apiVersion,
    'Content-Type': 'application/json',
  };
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;

  let attempt = 0;
  for (;;) {
    attempt += 1;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
    } catch (netErr) {
      clearTimeout(timer);
      if (attempt <= maxNetworkRetries) {
        await sleep(300 * attempt);
        continue;
      }
      const err = new Error(`Stripe v2 ${method} ${pathName} connection failed: ${netErr.message}`);
      err.type = 'api_connection_error';
      err.code = null;
      err.param = null;
      err.statusCode = null;
      err.requestId = null;
      throw err;
    }
    clearTimeout(timer);
    const text = await res.text();
    if (!res.ok) throw errorFromResponse(res.status, text, res.headers.get('request-id'));
    try {
      return JSON.parse(text);
    } catch (e) {
      return {};
    }
  }
}

/**
 * POST /v2/core/accounts — create a connected account (Accounts v2).
 * Runs on the onboard request path behind the DO edge, so it uses the
 * short budget (10s timeout, 1 network retry) — see header comment.
 * Caller opts (idempotencyKey) are preserved.
 */
function createAccount(params, opts = {}) {
  return v2Request(
    'POST',
    '/v2/core/accounts',
    params,
    Object.assign({ timeoutMs: CREATE_TIMEOUT_MS, maxNetworkRetries: CREATE_MAX_NETWORK_RETRIES }, opts)
  );
}

/** POST /v2/core/account_links — create a hosted-onboarding link (v2). */
function createAccountLink(params) {
  return v2Request('POST', '/v2/core/account_links', params);
}

module.exports = { createAccount, createAccountLink };
