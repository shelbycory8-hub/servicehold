'use strict';
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const { initDb, pool, audit } = require('./db');
const config = require('./config');
const buildMeta = require('./build-meta');
require('./decode-assets').decodeAssets();

const app = express();
app.disable('x-powered-by');

// Security headers (Jan 1, 2027 hardening pass). Applied to every
// response — API JSON, app pages and static site files alike.
//  - HSTS: browsers must use HTTPS for a year (the site is HTTPS-only;
//    Cloudflare already 301-redirects plain HTTP).
//  - nosniff + frame denial: no MIME sniffing, and no third-party site
//    may frame our pages (clickjacking protection for the pay/confirm
//    buttons). X-Frame-Options is set alongside CSP frame-ancestors.
//  - Referrer-Policy: payment-link tokens live in page URLs; never leak
//    a full URL (token included) to third parties via the Referer header.
//  - CSP ships in REPORT-ONLY mode for now: the policy below is the one
//    we intend to enforce, but the pages still use inline scripts, so
//    script-src carries 'unsafe-inline'. Moving to nonce-based inline
//    scripts is the follow-up that makes CSP a real XSS barrier; until
//    then report-only canaries violations without breaking Stripe.js,
//    fonts or embeds. NOTE: if Google AdSense is approved, its domains
//    must be added here before the policy is switched to enforcing.
const CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://js.stripe.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  'frame-src https://js.stripe.com https://hooks.stripe.com https://www.youtube.com https://www.youtube-nocookie.com',
  "connect-src 'self' https://api.stripe.com https://m.stripe.network https://q.stripe.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');
app.use((req, res, next) => {
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy-Report-Only', CSP_REPORT_ONLY);
  next();
});

// Request IDs + build marker (Jan 1, 2027 observability): every response
// carries X-Request-Id (the caller's own id when it is well-formed, else
// a fresh UUID; also on req.requestId for structured logs) and
// X-Build-Sha (the deployed commit), so any failure can be attributed to
// an exact build and matched against Stripe's own request log.
app.use((req, res, next) => {
  const incoming = (req.header('x-request-id') || '').trim();
  req.requestId = /^[A-Za-z0-9._-]{8,128}$/.test(incoming) ? incoming : crypto.randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  res.setHeader('X-Build-Sha', buildMeta.gitSha);
  next();
});

// Process-level safety nets (Jan 1, 2027 hardening): this app runs as a
// SINGLE small instance, so any unhandled rejection (Node's default is to
// crash) or stray 'error' event takes the whole API down and clients see a
// platform-edge 502 with nothing in the logs. Log every such event with its
// stack so the cause is diagnosable, and keep serving.
process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandledRejection:', reason && reason.stack ? reason.stack : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[process] uncaughtException:', err && err.stack ? err.stack : err);
});

// CORS (Jan 1, 2027 hardening): previously wide open (Access-Control-
// Allow-Origin: *). The API authenticates with Bearer tokens, not
// cookies, and every first-party caller is same-origin (web pages) or a
// native app (no Origin header) — so cross-origin browser access is now
// limited to our own public origin (plus its www/apex twin). Requests
// with no Origin header (curl, native apps, server-to-server) pass.
const corsAllowlist = (() => {
  const set = new Set();
  try {
    const u = new URL(config.publicBaseUrl);
    set.add(u.origin);
    const host = u.hostname;
    const twin = host.startsWith('www.') ? host.slice(4) : 'www.' + host;
    set.add(u.protocol + '//' + twin + (u.port ? ':' + u.port : ''));
  } catch (e) { /* publicBaseUrl unparsable — allowlist stays empty */ }
  return set;
})();
app.use(cors({
  origin(origin, cb) {
    if (!origin || corsAllowlist.has(origin)) return cb(null, true);
    return cb(null, false);
  },
}));

// Stripe webhook needs the RAW body for signature verification — mount it
// before the JSON parser.
app.post('/api/webhooks/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const payments = require('./payments');
  if (config.simulation || !payments.stripe) {
    return res.status(200).json({ received: true, simulated: true });
  }
  const sig = req.headers['stripe-signature'];
  let event;
  try {
    event = payments.stripe.webhooks.constructEvent(req.body, sig, config.stripe.webhookSecret);
  } catch (e) {
    return res.status(400).json({ error: 'Webhook signature verification failed' });
  }
  try {
    const obj = event.data.object;
    const orderId = obj.metadata && obj.metadata.order_id ? Number(obj.metadata.order_id) : null;
    if (event.type === 'payment_intent.succeeded' && orderId) {
      const r = await pool.query('SELECT * FROM orders WHERE id=$1', [orderId]);
      if (r.rows.length) await payments.markSecured(r.rows[0], obj.latest_charge || '');
    } else if (event.type === 'charge.refunded' && orderId) {
      await audit(orderId, 'stripe-webhook', 'charge_refunded', obj.id);
    } else if (event.type === 'checkout.session.completed' || event.type.startsWith('customer.subscription.') || event.type === 'invoice.paid') {
      // Pro billing: set/clear the provider's Pro status from Stripe state.
      // invoice.paid additionally records the Pro revenue event (billing.js).
      await require('./billing').handleSubscriptionEvent(event);
      await audit(null, 'stripe-webhook', event.type, obj.id || '');
    } else if (event.type === 'transfer.created') {
      await audit(orderId, 'stripe-webhook', 'transfer_created', obj.id);
    } else {
      await audit(orderId, 'stripe-webhook', event.type, obj.id || '');
    }
  } catch (e) {
    console.error('[webhook]', e.message);
  }
  res.json({ received: true });
});

// Explicit body-size cap (Jan 1, 2027 hardening): 100kb matches the
// previous implicit Express default — no legitimate MSLink payload
// (orders, messages, disputes) comes close.
app.use(express.json({ limit: '100kb' }));
app.use('/api/auth', require('./routes/auth'));
app.use('/api/provider/invoices', require('./routes/invoices').providerRouter);
app.use('/api/provider', require('./routes/provider'));
app.use('/api/admin/mfa', require('./routes/admin-mfa'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/forms', require('./routes/forms')); // website intake forms
app.use('/api/invoice', require('./routes/invoices').publicRouter); // public invoice data
app.use('/api', require('./routes/public')); // /pay/:token..., /files/:name

// Customer web pages (Phase 3) — served by the API. The token in the URL
// selects the order; the pages call the /api/pay/:token endpoints.
// Directory resolution supports both layouts: the repo layout (web/ and
// site/ beside api/) and the deployed layout (DigitalOcean ships only the
// api/ folder, so copies live at api/web and api/site there).
const fs = require('fs');
function findSiblingDir(name) {
  const candidates = [
    path.join(__dirname, '..', '..', name),
    path.join(__dirname, '..', name),
  ];
  return candidates.find((p) => fs.existsSync(p)) || candidates[0];
}
const webDir = findSiblingDir('web');
const siteDir = findSiblingDir('site');
// Phase 7 (Jan 2, 2027): let browsers and the Cloudflare edge cache
// static media/CSS for a day — repeat visits stop re-downloading the
// photos and videos. HTML is deliberately NOT covered (it keeps the
// default max-age=0) so page content updates always land immediately.
const staticCache = {
  setHeaders: (res, filePath) => {
    if (/\.(?:jpe?g|png|webp|gif|svg|mp4|css)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  },
};
app.use('/web-assets', express.static(webDir, staticCache));
app.use('/site', express.static(siteDir, staticCache));
app.get('/pay/:token', (req, res) => res.sendFile(path.join(webDir, 'pay.html')));
app.get('/invoice/:token', (req, res) => res.sendFile(path.join(webDir, 'invoice.html')));
app.get('/job/:token', (req, res) => res.sendFile(path.join(webDir, 'job.html')));
app.get('/', (req, res) => res.sendFile(path.join(webDir, 'index.html')));
app.get('/start', (req, res) => res.sendFile(path.join(webDir, 'start.html')));
app.get('/ads.txt', (req, res) => res.sendFile(path.join(siteDir, 'ads.txt')));
app.get('/admin', (req, res) => res.sendFile(path.join(webDir, 'admin.html')));

app.get('/api/health', async (req, res) => {
  // last_stripe_failure: redacted diag mirror of the most recent Stripe
  // Connect failure (see connect.js logStripeFailure). Lets operators read
  // the failure class through the edge even when the 502 response is eaten.
  let lastStripeFailure = null;
  try {
    const r = await pool.query(
      "SELECT detail, created_at FROM audit_log WHERE event = 'stripe_connect_failure' ORDER BY id DESC LIMIT 1"
    );
    if (r.rows.length) {
      let parsed = null;
      try { parsed = JSON.parse(r.rows[0].detail); } catch (_) { parsed = null; }
      lastStripeFailure = Object.assign({}, parsed, { at: r.rows[0].created_at });
    }
  } catch (_) { /* health must never fail on the diag read */ }
  res.json({
    ok: true,
    simulation: config.simulation,
    fee: config.fees,
    git_sha: buildMeta.gitSha,
    boot_time: buildMeta.bootTime,
    request_id: req.requestId,
    last_stripe_failure: lastStripeFailure,
  });
});

app.use((err, req, res, next) => {
  // Client-safe errors (Jan 1, 2027 hardening): the full error (which may
  // contain database or library internals) is logged server-side only.
  // 4xx errors we raised deliberately (e.g. upload validation) keep their
  // message; everything else is a generic 500.
  console.error(err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500
    ? err.status
    : (err.code && String(err.code).startsWith('LIMIT_') ? 400 : 500);
  res.status(status).json({ error: status < 500 ? err.message : 'Internal error' });
});

if (require.main === module) {
  // Key guard: the mode comes from the secret key prefix (config.stripeMode).
  // LIVE mode without a webhook secret is a hard stop — in live mode the
  // webhook is the only path that marks orders secured, so booting without
  // it would strand paid orders at awaiting_payment.
  if (config.stripeMode === 'live' && !config.stripe.webhookSecret) {
    console.error('[mode] REFUSING TO BOOT: STRIPE_SECRET_KEY is a LIVE key (sk_live_) but STRIPE_WEBHOOK_SECRET is not set. Set the webhook secret (register /api/webhooks/stripe in the Stripe dashboard) and restart.');
    process.exit(1);
  }
  if (!process.env.JWT_SECRET) {
    console.error('[auth] WARNING: JWT_SECRET is not set — auth tokens are being signed with the built-in development default. Set a long random JWT_SECRET in the environment before taking real customers.');
  }
  if (!config.mfa.enabled) {
    console.error('[mfa] WARNING: MFA_ENC_KEY is not set — admin TOTP enrollment is DISABLED (enrollment refuses rather than storing secrets in plaintext). Generate a key with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'base64\'))" and set it as MFA_ENC_KEY.');
  }
  if (config.stripeMode === 'unknown') {
    console.error('[mode] WARNING: STRIPE_SECRET_KEY does not start with sk_test_ or sk_live_ — Stripe mode cannot be determined. Treating the key as configured (NOT simulation).');
  }
  initDb()
    .then(() => {
      app.listen(config.port, () => {
        console.log(`ServiceHold API listening on http://localhost:${config.port}`);
        if (config.stripeMode === 'simulation') {
          console.log('[mode] SIMULATION — no Stripe keys configured; mock ledger in use. Every page is badged accordingly.');
        } else if (config.stripeMode === 'test') {
          console.log('[mode] STRIPE TEST MODE (sk_test_ key) — charges on the platform account, transfers only on release.');
        } else if (config.stripeMode === 'live') {
          console.log('[mode] STRIPE LIVE MODE (sk_live_ key) — REAL money. Charges on the platform account, transfers only on release.');
        } else {
          console.log('[mode] STRIPE MODE UNKNOWN KEY PREFIX — see warning above.');
        }
        console.log(`[fees] payer=${config.fees.payer} percent=${config.fees.percent} flat_cents=${config.fees.flatCents} split_customer_percent=${config.fees.splitCustomerPercent}`);
      });
    })
    .catch((e) => { console.error('DB init failed:', e); process.exit(1); });
}

module.exports = app;
