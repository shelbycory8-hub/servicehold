'use strict';
require('dotenv').config();

function num(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

const feePayerRaw = (process.env.FEE_PAYER || 'split').toLowerCase();
const feePayer = ['provider', 'customer', 'split'].includes(feePayerRaw) ? feePayerRaw : 'provider';

module.exports = {
  port: num(process.env.PORT, 3200),
  // Per-job cap (Cory's decision, Jan 1, 2027): contractor jobs commonly run
  // $5,000–$6,000; $10,000 is the ceiling for a single protected job.
  maxJobAmountCents: Math.round(num(process.env.MAX_JOB_AMOUNT_CENTS, 1000000)),
  // Invoice feature gate (Phase 5B, Jan 2, 2027): itemized invoices are
  // a Pro-plan tool. Enforcement reads the provider's REAL plan state
  // (fees.isProAt — plan_status 'active', or 'trial' inside its window).
  // INVOICES_REQUIRE_PRO is the single, clearly-marked off switch: set
  // it to 'false' ONLY for a deliberate free rollout. Default (unset) is
  // true — Pro required — which is the production state.
  invoicesRequirePro: (process.env.INVOICES_REQUIRE_PRO || 'true').toLowerCase() !== 'false',
  databaseUrl: process.env.DATABASE_URL || '',
  jwtSecret: process.env.JWT_SECRET || 'dev-only-secret-change-me',
  publicBaseUrl: (process.env.PUBLIC_BASE_URL || 'http://localhost:3200').replace(/\/$/, ''),
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY || '',
    publishableKey: process.env.STRIPE_PUBLISHABLE_KEY || '',
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  },
  // Accounts v2 (Connect) transport — see api/src/stripe-v2.js. The
  // pinned stripe-node v16 has no v2 surface, so the v2 endpoints are
  // called directly with this pinned API version. /v2/core/* is a
  // public-preview feature: Stripe REQUIRES an explicit `.preview`
  // Stripe-Version header — the GA twin (2025-04-30.basil) is answered
  // with HTTP 404 not_found ("you must explicitly specify a .preview
  // Stripe-Version"), observed live Jan 1, 2027 (Stripe request
  // req_v2TJXiNJWY3hX4NDI). The current preview version per
  // docs.stripe.com/sdks/versioning and the Connect create-account
  // guides (which show it on POST /v2/core/accounts) is
  // 2026-12-16.preview. Override via STRIPE_V2_API_VERSION if Stripe
  // moves the preview forward. STRIPE_V2_BASE_URL exists for
  // failure-injection tests against a stub server.
  stripeV2: {
    apiVersion: process.env.STRIPE_V2_API_VERSION || '2026-12-16.preview',
    baseUrl: (process.env.STRIPE_V2_BASE_URL || 'https://api.stripe.com').replace(/\/$/, ''),
  },
  // Transactional email (Resend). When RESEND_API_KEY is unset the mailer
  // runs log-only: the full rendered email is written to the app log and
  // nothing is sent. Set RESEND_API_KEY (and optionally MAIL_FROM) in the
  // environment to turn real sending on. The sending domain in MAIL_FROM
  // must be verified in Resend before sends will succeed.
  mail: {
    resendApiKey: process.env.RESEND_API_KEY || '',
    from: process.env.MAIL_FROM || 'MSLink <welcome@mslinkpay.com>',
    get enabled() {
      return !!this.resendApiKey;
    },
  },
  // Admin two-factor authentication (TOTP), Gate 1 (Jan 1, 2027).
  // MFA_ENC_KEY encrypts admin TOTP secrets at rest (AES-256-GCM; see
  // src/mfa.js). Generate one with:
  //   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  // When it is unset, MFA enrollment REFUSES (no plaintext fallback) and
  // the server logs a warning at boot. Step-up policy: a fresh TOTP code
  // is required for a single admin release/refund above
  // stepUpThresholdCents, or when an admin's releases/refunds inside a
  // rolling stepUpWindowMs total above the threshold (anti-slicing).
  mfa: {
    encKey: process.env.MFA_ENC_KEY || '',
    get enabled() {
      return !!this.encKey;
    },
    stepUpThresholdCents: 100000, // $1,000
    stepUpWindowMs: 60 * 60 * 1000, // rolling 1 hour
  },
  // Simulation mode whenever no Stripe secret key is configured.
  get simulation() {
    return !this.stripe.secretKey;
  },
  // The Stripe mode is DERIVED from the secret key prefix — never assumed:
  // no key -> 'simulation', sk_test_ -> 'test', sk_live_ -> 'live',
  // anything else -> 'unknown' (server startup warns loudly).
  get stripeMode() {
    const k = this.stripe.secretKey;
    if (!k) return 'simulation';
    if (k.startsWith('sk_test_')) return 'test';
    if (k.startsWith('sk_live_')) return 'live';
    return 'unknown';
  },
  fees: {
    payer: feePayer, // 'provider' | 'customer' | 'split'
    // Shipped defaults = Cory's chosen launch pricing (decided Jan 1, 2027):
    // 3% + $2.00 flat, split 50/50 between customer and provider.
    // UPDATED Jan 1, 2027 (later): standard-tier flat fee reduced to $1.00
    // (3% + $1.00). Pro tier is unchanged ($2.00 + 1%).
    // The fee is earned ONLY when a payment is RELEASED — refunded or
    // never-completed jobs are charged no fee (see payments.js).
    percent: num(process.env.PLATFORM_FEE_PERCENT, 3),
    flatCents: Math.round(num(process.env.PLATFORM_FEE_FLAT_CENTS, 100)),
    splitCustomerPercent: Math.min(100, Math.max(0, num(process.env.FEE_SPLIT_CUSTOMER_PERCENT, 50))),
  },
  // Pro plan (Cory's pricing decisions, Jan 1, 2027; repriced later the
  // same day). Pro members pay a flat $10/month subscription and a reduced
  // per-job fee ($2.00 + 1%, still split 50/50, released payments only).
  // A free PRO_TRIAL_DAYS-day trial at Pro fee rates runs first; when the
  // trial ends the $10/month charge starts automatically. The earlier
  // intro tier ($9.99/mo for 3 months, then $19/mo) was retired — intro
  // fields remain for config compatibility, set equal to the flat price
  // with zero intro months so there is effectively one price.
  pro: {
    priceId: process.env.STRIPE_PRO_PRICE_ID || '',
    priceCents: Math.round(num(process.env.PRO_PRICE_CENTS, 1000)),
    introPriceCents: Math.round(num(process.env.PRO_INTRO_PRICE_CENTS, 1000)),
    introMonths: Math.round(num(process.env.PRO_INTRO_MONTHS, 0)),
    feeFlatCents: Math.round(num(process.env.PRO_FEE_FLAT_CENTS, 200)),
    feePercent: num(process.env.PRO_FEE_PERCENT, 1),
    trialDays: Math.round(num(process.env.PRO_TRIAL_DAYS, 3)),
  },
};
