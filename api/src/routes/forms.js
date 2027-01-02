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

module.exports = router;
