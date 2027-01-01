'use strict';
/**
 * Minimal in-memory rate limiter (no new dependency — added Jan 1, 2027
 * as part of the security-hardening pass). The app runs as a single
 * small instance, so per-process buckets are sufficient; if the app is
 * ever scaled to multiple instances this must move to a shared store.
 *
 * Buckets are keyed by client IP. Behind Cloudflare + DigitalOcean the
 * socket IP is a proxy's, so prefer CF-Connecting-IP, then the first
 * X-Forwarded-For hop, then the socket address.
 */

function clientIp(req) {
  const cf = (req.headers['cf-connecting-ip'] || '').trim();
  if (cf) return cf;
  const xff = (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  if (xff) return xff;
  return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}

/**
 * rateLimit({ windowMs, max, name }) -> Express middleware.
 * Counts every request that reaches it; on exceeding `max` within the
 * window it answers 429 with a client-safe message.
 */
function rateLimit({ windowMs, max, name }) {
  const buckets = new Map(); // key -> { count, resetAt }
  return (req, res, next) => {
    const now = Date.now();
    const key = name + ':' + clientIp(req);
    let b = buckets.get(key);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + windowMs };
      buckets.set(key, b);
    }
    b.count += 1;
    // Opportunistic cleanup so the map cannot grow without bound.
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) if (now >= v.resetAt) buckets.delete(k);
    }
    if (b.count > max) {
      res.setHeader('Retry-After', Math.ceil((b.resetAt - now) / 1000));
      return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.' });
    }
    next();
  };
}

module.exports = { rateLimit, clientIp };
