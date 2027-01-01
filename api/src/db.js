'use strict';
/**
 * db.js — PostgreSQL access layer.
 *
 * If DATABASE_URL is set, uses a real PostgreSQL server via the `pg` driver.
 * If it is not set (local dev / tests on a machine without PostgreSQL), it
 * falls back to an embedded in-memory PostgreSQL (pg-mem) exposing the same
 * `pg` Pool interface. pg-mem data resets when the process restarts — that
 * is logged loudly at startup. Production must set DATABASE_URL.
 */
const fs = require('fs');
const path = require('path');
const config = require('./config');

let pool;
let usingMem = false;

if (config.databaseUrl) {
  const { Pool } = require('pg');
  // Managed PostgreSQL providers (e.g. DigitalOcean) present certificates
  // signed by a private CA that is not in Node's trust store, so strict
  // verification fails with SELF_SIGNED_CERT_IN_CHAIN. Encrypt the
  // connection but skip chain verification. NOTE: an `sslmode` parameter
  // inside the connection string overrides the Pool `ssl` option in
  // node-postgres, so it must be stripped from the URL first (this was
  // the failure of the first fix attempt, Jan 1, 2027).
  let connectionString = config.databaseUrl;
  let ssl = { rejectUnauthorized: false };
  try {
    const u = new URL(connectionString);
    const mode = (u.searchParams.get('sslmode') || '').toLowerCase();
    if (mode) {
      u.searchParams.delete('sslmode');
      connectionString = u.toString();
    }
    if (mode === 'disable') ssl = false;
  } catch (e) {
    // Unparseable URL: keep the raw string and the lenient ssl setting.
  }
  pool = new Pool({ connectionString, ssl });
} else {
  const { newDb } = require('pg-mem');
  const mem = newDb({ autoCreateForeignKeyIndices: true, noAstCoverageCheck: true });
  const adapter = mem.adapters.createPg();
  pool = new adapter.Pool();
  usingMem = true;
}

// An idle pooled client that errors (managed-PostgreSQL connection drops are
// routine on hosted plans) emits 'error' on the Pool. With NO listener, Node
// treats that as an uncaught exception and KILLS THE PROCESS — if it happens
// while a request is in flight, the client sees a platform-edge 502 with
// nothing in the app logs (the leading suspect in the Jan 1, 2027 Connect
// onboard incident). Log pool errors and keep the process alive instead.
pool.on('error', (err) => {
  console.error('[db] idle pool client error (process kept alive):', err && err.message ? err.message : err);
});

async function initDb() {
  let schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  // Strip SQL comments (pg-mem's parser mishandles inline comments), then
  // run each CREATE TABLE as its own statement.
  schema = schema.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  schema = schema.replace(/--[^\n]*/g, '');
  const statements = schema.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
  for (const stmt of statements) {
    await pool.query(stmt);
  }
  if (usingMem) {
    console.log('[db] DATABASE_URL not set — using embedded in-memory PostgreSQL (pg-mem). Data will NOT persist across restarts.');
  } else {
    console.log('[db] Connected to PostgreSQL via DATABASE_URL.');
  }
}

async function audit(orderId, actor, event, detail) {
  await pool.query(
    'INSERT INTO audit_log (order_id, actor, event, detail) VALUES ($1,$2,$3,$4)',
    [orderId || null, actor, event, detail || '']
  );
}

module.exports = { pool, initDb, audit, usingMem };
