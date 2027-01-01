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
  // connection but skip chain verification unless the URL says otherwise.
  const url = config.databaseUrl;
  const sslDisabled = /sslmode=disable/.test(url);
  const ssl = sslDisabled ? false : { rejectUnauthorized: false };
  pool = new Pool({ connectionString: url, ssl });
} else {
  const { newDb } = require('pg-mem');
  const mem = newDb({ autoCreateForeignKeyIndices: true, noAstCoverageCheck: true });
  const adapter = mem.adapters.createPg();
  pool = new adapter.Pool();
  usingMem = true;
}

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
