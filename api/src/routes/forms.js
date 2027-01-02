'use strict';
/**
 * forms.js — public website intake forms (Jan 2, 2027).
 *
 * One endpoint for every marketing-site form: POST /api/forms/submit with
 * { type, fields, website }. "website" is a honeypot: real visitors never
 * see or fill it, so a non-empty value means a bot — we answer success
 * and store nothing.
 *
 * Submissions are saved to the generic `submissions` table and a
 * notification email goes to the support inbox through the existing
 * Resend mailer. A mail failure never fails the submission: the saved
 * row is the record, and the failure is logged. NOTHING submitted here
 * is published automatically — listings are reviewed by a human first
 * (the admin area lists submissions read-only).
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const { pool } = require('../db');
const { sendMail } = require('../mail');
const { rateLimit } = require('../middleware/rate-limit');

const SUPPORT_INBOX = 'support@mslinkpay.com';

const FORMS = {
  directory: {
    label: 'Directory — Get listed',
    required: ['business_name', 'category', 'contact_name', 'email'],
    fields: ['business_name', 'category', 'contact_name', 'email', 'phone', 'city', 'description'],
  },
  rental: {
    label: 'Rentals — List your rental',
    required: ['owner_name', 'email', 'city'],
    fields: ['owner_name', 'email', 'phone', 'city', 'monthly_rent', 'bedrooms', 'bathrooms', 'description'],
  },
  marketplace: {
    label: 'Buy & Sell — Sell an item',
    required: ['seller_name', 'email', 'item_title'],
    fields: ['seller_name', 'email', 'phone', 'item_title', 'asking_price', 'city', 'description'],
  },
  services: {
    label: 'Services — Join the list',
    required: ['name', 'email'],
    fields: ['name', 'email', 'phone', 'interests'],
  },
  professional: {
    label: 'Professionals — Advertise / claim a category',
    required: ['name', 'profession', 'email'],
    fields: ['name', 'firm', 'profession', 'email', 'phone', 'city', 'message'],
  },
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanValue(v) {
  if (Array.isArray(v)) {
    return v.map((x) => String(x).slice(0, 200)).filter(Boolean).slice(0, 10);
  }
  if (v === null || v === undefined) return '';
  return String(v).slice(0, 4000).trim();
}

const router = express.Router();

router.post(
  '/submit',
  rateLimit({ windowMs: 10 * 60 * 1000, max: 20, name: 'forms' }),
  async (req, res) => {
    const body = req.body || {};
    // Honeypot: pretend success, store nothing, send nothing.
    if (body.website) return res.json({ ok: true });

    const spec = FORMS[body.type];
    if (!spec) return res.status(400).json({ error: 'Unknown form type.' });

    const incoming = body.fields && typeof body.fields === 'object' ? body.fields : {};
    const payload = {};
    for (const key of spec.fields) {
      if (incoming[key] !== undefined) payload[key] = cleanValue(incoming[key]);
    }
    for (const key of spec.required) {
      if (!payload[key] || (Array.isArray(payload[key]) && !payload[key].length)) {
        return res.status(400).json({ error: 'Please fill in all required fields.' });
      }
    }
    if (!EMAIL_RE.test(payload.email || '')) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }

    let row;
    try {
      const r = await pool.query(
        'INSERT INTO submissions (form_type, payload) VALUES ($1, $2) RETURNING id, created_at',
        [body.type, JSON.stringify(payload)]
      );
      row = r.rows[0];
    } catch (e) {
      console.error('[forms] save failed:', e.message);
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }

    const summary =
      payload.business_name || payload.item_title || payload.owner_name || payload.name || '';
    const lines = Object.keys(payload)
      .filter((k) => payload[k] !== '' && !(Array.isArray(payload[k]) && !payload[k].length))
      .map((k) => `${k}: ${Array.isArray(payload[k]) ? payload[k].join(', ') : payload[k]}`);
    const mail = await sendMail({
      to: SUPPORT_INBOX,
      subject: `[MSLink form] ${spec.label}${summary ? ' — ' + summary : ''}`,
      text: [
        `New submission #${row.id} from the website form "${spec.label}".`,
        `Received: ${row.created_at}`,
        '',
        ...lines,
        '',
        'Listings are reviewed before they appear. This submission is also saved in the admin area under Website form submissions.',
      ].join('\n'),
    });
    if (!mail.sent) {
      console.error(`[forms] notification email not sent for submission #${row.id} (submission saved): ${mail.error || 'mailer log-only'}`);
    }
    return res.json({ ok: true, id: row.id });
  }
);

// ---------- Vehicle listings with photo upload (Phase 8, Jan 2, 2027) ----------
// "Sell your car" is multipart (photos), so it gets its own endpoint:
// POST /api/forms/vehicle with up to 5 image files in the "photos"
// field. Validation mirrors the completion-photo hardening in
// routes/provider.js: extension + declared mimetype at the multer
// filter, then MAGIC-BYTE sniffing of every saved file — a file whose
// bytes do not match its claimed image family (or a HEIC, which
// browsers cannot render) is deleted and the whole submission is
// rejected. Files land in the shared uploads/ directory; the stored
// filenames ride in the submission payload and the admin area serves
// them back through its own authenticated route (admin.js
// /submission-files). Nothing auto-publishes.
const VEHICLE_FIELDS = ['seller_name', 'email', 'phone', 'year', 'make', 'model', 'mileage', 'asking_price', 'city', 'description'];
const VEHICLE_REQUIRED = ['seller_name', 'email', 'year', 'make', 'model', 'asking_price'];

const HEIC_BRANDS_V = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'mif2', 'msf1']);
function sniffImageTypeV(filePath) {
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
    if (n >= 12 && b.toString('ascii', 4, 8) === 'ftyp' && HEIC_BRANDS_V.has(b.toString('ascii', 8, 12))) return 'heic';
    return null;
  } catch (e) {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (e) { /* already closed */ } }
  }
}
const EXT_TO_TYPE_V = { '.jpg': 'jpeg', '.jpeg': 'jpeg', '.png': 'png', '.webp': 'webp', '.gif': 'gif' };

const vehicleUpload = multer({
  storage: multer.diskStorage({
    destination: path.join(__dirname, '..', '..', 'uploads'),
    filename: (req, file, cb) =>
      cb(null, `vehicle-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${path.extname(file.originalname || '.jpg').toLowerCase()}`),
  }),
  limits: { fileSize: 10 * 1024 * 1024, files: 5 },
  fileFilter: (req, file, cb) => {
    const okExt = /\.(jpe?g|png|webp|gif)$/i.test(file.originalname || '');
    const okType = /^image\/(jpeg|png|webp|gif)$/.test(file.mimetype || '');
    if (okExt && okType) return cb(null, true);
    const err = new Error('Vehicle photos must be JPG, PNG, WEBP or GIF images');
    err.status = 400;
    cb(err);
  },
});

router.post(
  '/vehicle',
  rateLimit({ windowMs: 10 * 60 * 1000, max: 20, name: 'forms-vehicle' }),
  vehicleUpload.array('photos', 5),
  async (req, res) => {
    const files = req.files || [];
    const dropFiles = () => files.forEach((f) => fs.unlink(f.path, () => {}));
    const body = req.body || {};
    // Honeypot: pretend success, store nothing, keep nothing.
    if (body.website) { dropFiles(); return res.json({ ok: true }); }

    // Verify every saved photo's magic bytes against its extension.
    for (const f of files) {
      const sniffed = sniffImageTypeV(f.path);
      const extType = EXT_TO_TYPE_V[path.extname(f.filename).toLowerCase()];
      if (sniffed === 'heic') {
        dropFiles();
        return res.status(400).json({
          error: 'HEIC photos are not supported — phone browsers cannot display them. Please re-send the photo as a JPG (on iPhone: Settings → Camera → Formats → Most Compatible).',
        });
      }
      if (!sniffed || sniffed !== extType) {
        dropFiles();
        return res.status(400).json({ error: 'One of the uploaded files is not the image type it claims to be. Please upload real JPG, PNG, WEBP or GIF photos.' });
      }
    }

    const payload = {};
    for (const key of VEHICLE_FIELDS) {
      if (body[key] !== undefined) payload[key] = cleanValue(body[key]);
    }
    for (const key of VEHICLE_REQUIRED) {
      if (!payload[key]) {
        dropFiles();
        return res.status(400).json({ error: 'Please fill in all required fields.' });
      }
    }
    if (!EMAIL_RE.test(payload.email || '')) {
      dropFiles();
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    payload.photos = files.map((f) => f.filename);

    let row;
    try {
      const r = await pool.query(
        'INSERT INTO submissions (form_type, payload) VALUES ($1, $2) RETURNING id, created_at',
        ['vehicle', JSON.stringify(payload)]
      );
      row = r.rows[0];
    } catch (e) {
      dropFiles();
      console.error('[forms] vehicle save failed:', e.message);
      return res.status(500).json({ error: 'Something went wrong. Please try again.' });
    }

    const summary = [payload.year, payload.make, payload.model].filter(Boolean).join(' ');
    const lines = Object.keys(payload)
      .filter((k) => payload[k] !== '' && !(Array.isArray(payload[k]) && !payload[k].length))
      .map((k) => `${k}: ${Array.isArray(payload[k]) ? payload[k].join(', ') : payload[k]}`);
    const mail = await sendMail({
      to: SUPPORT_INBOX,
      subject: `[MSLink form] Vehicles — Sell your car${summary ? ' — ' + summary : ''}`,
      text: [
        `New submission #${row.id} from the website form "Vehicles — Sell your car".`,
        `Received: ${row.created_at}`,
        '',
        ...lines,
        '',
        'Vehicle photos are stored with the submission and shown as thumbnails in the admin area under Website form submissions. Listings are reviewed before they appear.',
      ].join('\n'),
    });
    if (!mail.sent) {
      console.error(`[forms] notification email not sent for vehicle submission #${row.id} (submission saved): ${mail.error || 'mailer log-only'}`);
    }
    return res.json({ ok: true, id: row.id });
  }
);

module.exports = router;
