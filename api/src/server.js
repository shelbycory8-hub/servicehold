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

app.use(cors());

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

app.use(express.json());
app.use('/api/auth', require('./routes/auth'));
app.use('/api/provider', require('./routes/provider'));
app.use('/api/admin', require('./routes/admin'));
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
app.use('/web-assets', express.static(webDir));
app.use('/site', express.static(siteDir));
app.get('/pay/:token', (req, res) => res.sendFile(path.join(webDir, 'pay.html')));
app.get('/job/:token', (req, res) => res.sendFile(path.join(webDir, 'job.html')));
app.get('/', (req, res) => res.sendFile(path.join(webDir, 'index.html')));
app.get('/start', (req, res) => res.sendFile(path.join(webDir, 'start.html')));

app.get('/api/health', (req, res) =>
  res.json({
    ok: true,
    simulation: config.simulation,
    fee: config.fees,
    git_sha: buildMeta.gitSha,
    boot_time: buildMeta.bootTime,
    request_id: req.requestId,
  })
);

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Internal error: ' + err.message });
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
