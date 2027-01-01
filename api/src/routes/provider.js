'use strict';
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const QRCode = require('qrcode');
const { pool, audit } = require('../db');
const { requireRole } = require('../middleware/auth');
const { computeFees, scheduleFor } = require('../fees');
const billing = require('../billing');
const payments = require('../payments');
const config = require('../config');
const buildMeta = require('../build-meta');

const router = express.Router();
router.use(requireRole('provider'));

const upload = multer({
  storage: multer.diskStorage({
    destination: path.join(__dirname, '..', '..', 'uploads'),
    filename: (req, file, cb) => cb(null, `order-${req.params.id}-${Date.now()}${path.extname(file.originalname || '.jpg')}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  // Images only (Jan 1, 2027 hardening): completion photos are served
  // back from our own origin, so an uploaded HTML/SVG file would be a
  // stored-XSS vector. Two-stage validation: this filter rejects by
  // extension + declared mimetype, and the photo route additionally
  // verifies the file's MAGIC BYTES after upload (see sniffImageType) —
  // a client-supplied mimetype alone is never trusted.
  fileFilter: (req, file, cb) => {
    const okExt = /\.(jpe?g|png|webp|gif)$/i.test(file.originalname || '');
    const okType = /^image\/(jpeg|png|webp|gif)$/.test(file.mimetype || '');
    if (okExt && okType) return cb(null, true);
    const err = new Error('Completion photo must be a JPG, PNG, WEBP or GIF image');
    err.status = 400;
    cb(err);
  },
});

// Magic-byte (file signature) sniffing for uploaded photos — dependency
// free. Returns 'jpeg' | 'png' | 'webp' | 'gif' | 'heic' | null based on
// the file's actual leading bytes, ignoring its name and declared type.
//
// HEIC DECISION (Jan 1, 2027): HEIC is detected explicitly and REJECTED
// by the photo route. iPhones shoot HEIC by default, but browsers cannot
// render HEIC in an <img> tag, so accepting it would show the customer a
// broken completion photo. The rejection message tells the provider to
// re-send as JPG (iOS: share sheet → "Most Compatible", or Settings →
// Camera → Formats). If browser HEIC support ever lands, revisit.
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'mif2', 'msf1']);
function sniffImageType(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const n = fs.readSync(fd, buf, 0, 16, 0);
    const b = buf.subarray(0, n);
    if (n >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
    if (n >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
        b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png';
    if (n >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
    if (n >= 6 && (b.toString('ascii', 0, 6) === 'GIF87a' || b.toString('ascii', 0, 6) === 'GIF89a')) return 'gif';
    if (n >= 12 && b.toString('ascii', 4, 8) === 'ftyp' && HEIC_BRANDS.has(b.toString('ascii', 8, 12))) return 'heic';
    return null;
  } catch (e) {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) { /* already closed */ } }
  }
}
const EXT_TO_TYPE = { '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png', '.webp': 'webp', '.gif': 'gif' };

async function ownOrder(req, res) {
  const r = await pool.query('SELECT * FROM orders WHERE id=$1 AND provider_id=$2', [req.params.id, req.user.id]);
  if (!r.rows.length) {
    res.status(404).json({ error: 'Order not found' });
    return null;
  }
  return r.rows[0];
}

function orderView(o) {
  return {
    ...o,
    pay_url: `${config.publicBaseUrl}/pay/${o.pay_token}`,
    fee_breakdown: {
      fee_payer: o.fee_payer,
      fee_total_cents: o.fee_total_cents,
      fee_customer_cents: o.fee_customer_cents,
      fee_provider_cents: o.fee_provider_cents,
    },
  };
}

// ---------- Service listings ----------
router.get('/services', async (req, res) => {
  const r = await pool.query('SELECT * FROM services WHERE provider_id=$1 ORDER BY id DESC', [req.user.id]);
  res.json({ services: r.rows });
});

router.post('/services', async (req, res) => {
  const { title, description, price_cents } = req.body || {};
  if (!title || !Number.isInteger(price_cents) || price_cents <= 0) {
    return res.status(400).json({ error: 'title and a positive integer price_cents are required' });
  }
  if (price_cents > config.maxJobAmountCents) {
    return res.status(400).json({ error: `Service price exceeds the per-job limit of $${(config.maxJobAmountCents / 100).toFixed(2)}` });
  }
  const r = await pool.query(
    'INSERT INTO services (provider_id, title, description, price_cents) VALUES ($1,$2,$3,$4) RETURNING *',
    [req.user.id, title, description || '', price_cents]
  );
  res.status(201).json({ service: r.rows[0] });
});

// ---------- Orders ----------
router.post('/orders', async (req, res) => {
  const { customer_name, customer_email, customer_phone, service_title, agreement, amount_cents, service_id } = req.body || {};
  if (!customer_name || !service_title || !Number.isInteger(amount_cents) || amount_cents <= 0) {
    return res.status(400).json({ error: 'customer_name, service_title and a positive integer amount_cents are required' });
  }
  if (amount_cents > config.maxJobAmountCents) {
    return res.status(400).json({
      error: `Job amount exceeds the MSLink per-job limit of $${(config.maxJobAmountCents / 100).toFixed(2)}. Split the work into separate jobs or contact support for larger projects.`,
    });
  }
  // Pick the fee schedule by the provider's plan state TODAY (the job's
  // creation date), then snapshot the breakdown onto the order — the
  // customer will agree to exactly this, and it never changes afterwards.
  const me = await pool.query('SELECT * FROM providers WHERE id=$1', [req.user.id]);
  const sched = scheduleFor(me.rows[0], new Date());
  const fees = computeFees(amount_cents, sched.feeConfig);
  const token = crypto.randomBytes(18).toString('hex');
  const r = await pool.query(
    `INSERT INTO orders (provider_id, service_id, customer_name, customer_email, customer_phone, service_title,
       agreement, amount_cents, fee_payer, fee_schedule, fee_split_customer_percent, fee_total_cents, fee_customer_cents, fee_provider_cents,
       customer_total_cents, pay_token)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
    [req.user.id, service_id || null, customer_name, customer_email || '', customer_phone || '',
     service_title, agreement || '', amount_cents, fees.fee_payer, sched.schedule, sched.feeConfig.splitCustomerPercent,
     fees.fee_total_cents, fees.fee_customer_cents, fees.fee_provider_cents, fees.customer_total_cents, token]
  );
  const order = r.rows[0];
  await audit(order.id, `provider:${req.user.id}`, 'order_created',
    `amount=${amount_cents} schedule=${sched.schedule} fee_total=${fees.fee_total_cents} fee_customer=${fees.fee_customer_cents} fee_provider=${fees.fee_provider_cents} payer=${fees.fee_payer}`);
  res.status(201).json({ order: orderView(order) });
});

router.get('/orders', async (req, res) => {
  const r = await pool.query('SELECT * FROM orders WHERE provider_id=$1 ORDER BY id DESC', [req.user.id]);
  res.json({ orders: r.rows.map(orderView) });
});

router.get('/orders/:id', async (req, res) => {
  const o = await ownOrder(req, res);
  if (!o) return;
  const msgs = await pool.query('SELECT * FROM messages WHERE order_id=$1 ORDER BY id', [o.id]);
  const rels = await pool.query('SELECT * FROM release_requests WHERE order_id=$1 ORDER BY id', [o.id]);
  res.json({ order: orderView(o), messages: msgs.rows, releases: rels.rows });
});

// ---------- Milestone / partial release requests ----------
// The job is funded in full up front. The provider asks for a portion
// (fixed amount or a percentage of the job); the customer confirms that
// portion and only that portion transfers. The rest stays secured.
router.post('/orders/:id/releases', async (req, res) => {
  const o = await ownOrder(req, res);
  if (!o) return;
  if (!['secured', 'partially_released', 'completion_submitted'].includes(o.status)) {
    return res.status(409).json({ error: `Cannot request a release while the order is ${o.status}` });
  }
  const remaining = o.amount_cents - o.released_cents;
  let amount = null;
  let percent = null;
  if (req.body && Number.isInteger(req.body.percent)) {
    percent = req.body.percent;
    if (percent < 1 || percent > 100) return res.status(400).json({ error: 'percent must be between 1 and 100' });
    amount = Math.round((o.amount_cents * percent) / 100);
  } else if (req.body && Number.isInteger(req.body.amount_cents)) {
    amount = req.body.amount_cents;
  }
  if (!amount || amount <= 0) return res.status(400).json({ error: 'Provide amount_cents or percent' });
  if (amount > remaining) {
    return res.status(400).json({ error: `Requested amount exceeds the remaining secured balance of $${(remaining / 100).toFixed(2)}` });
  }
  const pending = await pool.query(
    `SELECT COALESCE(SUM(amount_cents),0)::int AS s FROM release_requests WHERE order_id=$1 AND status='pending'`, [o.id]);
  if (pending.rows[0].s + amount > remaining) {
    return res.status(400).json({ error: 'Pending release requests already cover the remaining balance' });
  }
  const r = await pool.query(
    `INSERT INTO release_requests (order_id, amount_cents, percent, note, photo) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [o.id, amount, percent, (req.body && req.body.note) || '', o.completion_photo || '']
  );
  await audit(o.id, `provider:${req.user.id}`, 'release_requested_partial', `amount=${amount} percent=${percent || ''}`);
  res.status(201).json({ release: r.rows[0] });
});

router.get('/orders/:id/releases', async (req, res) => {
  const o = await ownOrder(req, res);
  if (!o) return;
  const rels = await pool.query('SELECT * FROM release_requests WHERE order_id=$1 ORDER BY id', [o.id]);
  res.json({
    releases: rels.rows,
    funded_cents: o.amount_cents,
    released_cents: o.released_cents,
    remaining_cents: o.amount_cents - o.released_cents,
  });
});

router.get('/orders/:id/qr', async (req, res) => {
  const o = await ownOrder(req, res);
  if (!o) return;
  const png = await QRCode.toBuffer(`${config.publicBaseUrl}/pay/${o.pay_token}`, { type: 'png', width: 320 });
  res.type('png').send(png);
});

// ---------- Completion + release request ----------
router.post('/orders/:id/photo', upload.single('photo'), async (req, res) => {
  const o = await ownOrder(req, res);
  if (!o) return;
  if (!req.file) return res.status(400).json({ error: 'photo file is required' });
  // Stage 2 of the upload validation: verify the saved file's magic
  // bytes and require them to match the extension family. Anything else
  // (script/SVG renamed to .jpg, PNG bytes in a .jpg name, empty file)
  // is deleted and rejected — the declared mimetype is never trusted.
  const sniffed = sniffImageType(req.file.path);
  const extType = EXT_TO_TYPE[path.extname(req.file.filename).toLowerCase()];
  if (sniffed === 'heic') {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({
      error: 'HEIC photos are not supported — phone browsers cannot display them. Please re-send the photo as a JPG (on iPhone: Settings → Camera → Formats → Most Compatible).',
    });
  }
  if (!sniffed || sniffed !== extType) {
    fs.unlink(req.file.path, () => {});
    return res.status(400).json({ error: 'The uploaded file is not the image type it claims to be. Please upload a real JPG, PNG, WEBP or GIF photo.' });
  }
  if (!['secured', 'completion_submitted'].includes(o.status)) {
    return res.status(409).json({ error: `Cannot add a completion photo while the order is ${o.status}` });
  }
  await pool.query('UPDATE orders SET completion_photo=$1 WHERE id=$2', [req.file.filename, o.id]);
  await audit(o.id, `provider:${req.user.id}`, 'completion_photo_uploaded', req.file.filename);
  res.json({ ok: true, photo: req.file.filename });
});

router.post('/orders/:id/complete', async (req, res) => {
  const o = await ownOrder(req, res);
  if (!o) return;
  if (o.status !== 'secured') return res.status(409).json({ error: `Order is ${o.status}, not secured` });
  const note = (req.body && req.body.note) || '';
  await pool.query(
    `UPDATE orders SET status='completion_submitted', provider_note=$1, completed_at=NOW() WHERE id=$2`,
    [note, o.id]
  );
  await audit(o.id, `provider:${req.user.id}`, 'release_requested', note);
  res.json({ ok: true });
});

// ---------- Messages (provider side) ----------
router.post('/orders/:id/messages', async (req, res) => {
  const o = await ownOrder(req, res);
  if (!o) return;
  const body = (req.body && req.body.body) || '';
  if (!body.trim()) return res.status(400).json({ error: 'body is required' });
  const r = await pool.query('INSERT INTO messages (order_id, sender, body) VALUES ($1,$2,$3) RETURNING *', [o.id, 'provider', body]);
  await audit(o.id, `provider:${req.user.id}`, 'message_sent', '');
  res.status(201).json({ message: r.rows[0] });
});

// ---------- Stripe Connect payout onboarding ----------
// Primary path for becoming a release destination; the free-text
// stripe_account_id profile field remains as a fallback.
router.post('/connect/onboard', async (req, res) => {
  try {
    const out = await require('../connect').createOnboardingLink(await me(req), { requestId: req.requestId });
    res.json(out);
  } catch (e) {
    // Structured failure (Jan 1, 2027): connect.js has already logged the
    // full Stripe error as one JSON line (stage + Stripe request id).
    // The client gets a safe message plus the identifiers needed to
    // match this attempt against Stripe's own request log — never the
    // raw Stripe message.
    res.status(502).json({
      error: e.clientMessage || 'Could not start payout setup. Please try again.',
      stage: e.stage || 'ONBOARD_FAILED',
      stripe_request_id: e.stripeRequestId || null,
      request_id: req.requestId || null,
      git_sha: buildMeta.gitSha,
    });
  }
});

router.get('/connect/status', async (req, res) => {
  try {
    res.json({ connect: await require('../connect').onboardingStatus(await me(req), { requestId: req.requestId }) });
  } catch (e) {
    res.status(502).json({
      error: e.clientMessage || 'Could not read payout account status. Please try again.',
      stage: e.stage || 'STATUS_FAILED',
      stripe_request_id: e.stripeRequestId || null,
      request_id: req.requestId || null,
      git_sha: buildMeta.gitSha,
    });
  }
});

// ---------- Subscription plan (Standard / Pro) ----------
async function me(req) {
  const r = await pool.query('SELECT * FROM providers WHERE id=$1', [req.user.id]);
  return r.rows[0];
}

router.get('/plan', async (req, res) => {
  res.json({ plan: billing.planSummary(await me(req)) });
});

router.post('/plan/trial', async (req, res) => {
  const p = await me(req);
  if (p.plan_status === 'active') return res.status(409).json({ error: 'You already have an active Pro subscription' });
  const updated = await billing.startTrial(p);
  res.json({ plan: billing.planSummary(updated) });
});

router.post('/plan/subscribe', async (req, res) => {
  try {
    const out = await billing.subscribe(await me(req));
    // Stripe mode: subscribe() starts a Checkout session — the provider
    // completes payment there; the webhook activates Pro on completion.
    if (out && out.checkout_url) {
      return res.json({ checkout_url: out.checkout_url, plan: billing.planSummary(out.provider) });
    }
    res.json({ plan: billing.planSummary(out) });
  } catch (e) {
    if (e.code === 'PRO_NOT_CONFIGURED') return res.status(503).json({ error: e.message });
    res.status(502).json({ error: 'Subscribe failed: ' + e.message });
  }
});

router.post('/plan/cancel', async (req, res) => {
  const updated = await billing.cancel(await me(req));
  res.json({ plan: billing.planSummary(updated) });
});

// ---------- Payouts / earnings ----------
router.get('/payouts', async (req, res) => {
  const r = await pool.query('SELECT * FROM payouts WHERE provider_id=$1 ORDER BY id DESC', [req.user.id]);
  const totals = await pool.query(
    `SELECT COALESCE(SUM(gross_cents),0)::int AS gross, COALESCE(SUM(fee_cents),0)::int AS fees,
            COALESCE(SUM(net_cents),0)::int AS net FROM payouts WHERE provider_id=$1`,
    [req.user.id]
  );
  // Itemized per payout: gross service price, the provider's fee deduction,
  // and the net actually transferred.
  res.json({ payouts: r.rows, totals: totals.rows[0] });
});

module.exports = router;
