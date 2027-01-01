'use strict';
/**
 * mail.js — provider-agnostic transactional email.
 *
 * Sending runs through the Resend HTTP API (POST https://api.resend.com/emails)
 * when RESEND_API_KEY is configured. When it is not, the mailer is LOG-ONLY:
 * the full rendered email is written to the app log (the notification log)
 * and nothing leaves the server. Either way, a copy of every rendered email
 * is written to the log, and send functions NEVER throw — a mail failure
 * must never fail or delay the request that triggered it.
 */
const config = require('./config');

const RESEND_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10000;

function logRendered(kind, msg, mode) {
  console.log(
    `[mail] ${kind} (${mode}) from=${msg.from} to=${msg.to} subject=${JSON.stringify(msg.subject)}\n` +
    `----- begin rendered email -----\n${msg.text}\n----- end rendered email -----`
  );
}

async function postToResend(msg) {
  const body = {
    from: msg.from,
    to: [msg.to],
    subject: msg.subject,
    text: msg.text,
  };
  if (msg.html) body.html = msg.html;
  if (typeof fetch === 'function') {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), SEND_TIMEOUT_MS);
    try {
      const resp = await fetch(RESEND_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.mail.resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(`Resend HTTP ${resp.status}: ${data.message || data.name || 'send failed'}`);
      }
      return data.id || '';
    } finally {
      clearTimeout(timer);
    }
  }
  // Fallback for runtimes without global fetch: plain https.
  const https = require('https');
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = https.request(
      RESEND_URL,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.mail.resendApiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: SEND_TIMEOUT_MS,
      },
      (resp) => {
        let buf = '';
        resp.on('data', (c) => { buf += c; });
        resp.on('end', () => {
          let data = {};
          try { data = JSON.parse(buf); } catch (e) { /* keep {} */ }
          if (resp.statusCode >= 200 && resp.statusCode < 300) resolve(data.id || '');
          else reject(new Error(`Resend HTTP ${resp.statusCode}: ${data.message || data.name || 'send failed'}`));
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('Resend request timed out')));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

/**
 * sendMail({ to, subject, text, html }) -> { sent, id?, error? }
 * Always logs the rendered email; sends only when a provider key is set.
 * Never throws.
 */
async function sendMail({ to, subject, text, html }) {
  const msg = { from: config.mail.from, to, subject, text, html };
  try {
    if (!config.mail.enabled) {
      logRendered('log-only, not sent (no RESEND_API_KEY)', msg, 'log-only');
      return { sent: false, logged: true };
    }
    logRendered('sending via Resend', msg, 'resend');
    const id = await postToResend(msg);
    console.log(`[mail] sent via Resend to=${to} id=${id}`);
    return { sent: true, id };
  } catch (e) {
    console.error(`[mail] send failed to=${to}: ${e.message}`);
    return { sent: false, error: e.message };
  }
}

// ---------- Welcome email (new provider signup) ----------

const WELCOME_SUBJECT = 'Welcome to MSLink — your account is ready';

function renderWelcomeEmail(provider) {
  const name = (provider && (provider.owner_name || provider.business_name)) || 'there';
  const dashboardUrl = `${config.publicBaseUrl}/start`;
  const text = [
    `Hi ${name},`,
    '',
    'Welcome to MSLink — your provider account is created and ready to go.',
    '',
    'Here is how MSLink works: you send your client a payment link, and they pay up front before the work starts. The money is held safely until your client confirms the job is done — then it releases straight to you.',
    '',
    'Where things stand right now: sign-ups and payment-link creation are open today, and the full payment service goes live tomorrow, Saturday, January 2. Go ahead and create your first payment link now so you are ready the moment we open.',
    '',
    'The price is simple: you only pay $1 + 3% when a payment is released to you. If a job is refunded, you pay nothing — and there is no monthly fee.',
    '',
    'One next step: finish your payout setup from your dashboard, so your first release can land without a wait on day one.',
    '',
    `Your dashboard: ${dashboardUrl}`,
    '',
    'Questions? We are here to help:',
    'support@mslinkpay.com · (940) 463-5259',
    '',
    '— The MSLink team',
    'MSLink (Money Secure Link), a service of Yawma Inc',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html><body style="margin:0;padding:0;background:#f4f4f5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:24px 0;">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border:1px solid #e4e4e7;">
<tr><td style="background:#0F1E36;padding:20px 28px;">
<span style="font-family:Arial,Helvetica,sans-serif;font-size:22px;font-weight:bold;color:#C5A059;">MSLink</span>
<span style="font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#ffffff;">&nbsp; Money Secure Link</span>
</td></tr>
<tr><td style="padding:28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.55;color:#27272a;">
<p style="margin:0 0 14px;">Hi ${escapeHtml(name)},</p>
<p style="margin:0 0 14px;">Welcome to MSLink — your provider account is created and ready to go.</p>
<p style="margin:0 0 14px;">Here is how MSLink works: you send your client a payment link, and they pay up front before the work starts. The money is held safely until your client confirms the job is done — then it releases straight to you.</p>
<p style="margin:0 0 14px;">Where things stand right now: sign-ups and payment-link creation are open today, and the full payment service goes live <strong>tomorrow, Saturday, January 2</strong>. Go ahead and create your first payment link now so you are ready the moment we open.</p>
<p style="margin:0 0 14px;">The price is simple: you only pay <strong>$1 + 3%</strong> when a payment is released to you. If a job is refunded, you pay nothing — and there is no monthly fee.</p>
<p style="margin:0 0 20px;">One next step: finish your payout setup from your dashboard, so your first release can land without a wait on day one.</p>
<p style="margin:0 0 24px;"><a href="${dashboardUrl}" style="background:#0F1E36;color:#C5A059;text-decoration:none;font-weight:bold;padding:12px 22px;border-radius:6px;display:inline-block;">Open your dashboard</a></p>
<p style="margin:0 0 14px;">Questions? We are here to help:<br>support@mslinkpay.com · (940) 463-5259</p>
<p style="margin:0;">— The MSLink team<br><span style="font-size:12px;color:#71717a;">MSLink (Money Secure Link), a service of Yawma Inc</span></p>
</td></tr>
</table>
</td></tr>
</table>
</body></html>`;

  return { subject: WELCOME_SUBJECT, text, html };
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * Fire-and-forget welcome email for a newly registered provider.
 * Call WITHOUT await from the register route; never throws.
 */
async function sendWelcomeEmail(provider) {
  try {
    if (!provider || !provider.email) return { sent: false, error: 'no recipient' };
    const { subject, text, html } = renderWelcomeEmail(provider);
    return await sendMail({ to: provider.email, subject, text, html });
  } catch (e) {
    console.error('[mail] welcome email failed:', e.message);
    return { sent: false, error: e.message };
  }
}

module.exports = { sendMail, sendWelcomeEmail, renderWelcomeEmail, WELCOME_SUBJECT };
