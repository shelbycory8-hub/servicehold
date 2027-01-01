'use strict';
/**
 * dev-run.js — one-process dev runner for machines WITHOUT a PostgreSQL
 * server (the embedded pg-mem database lives per-process, so the seed and
 * the server must share a process for seeded data to be visible).
 *
 * Usage: node src/dev-run.js
 * With a real DATABASE_URL you do NOT need this: run `node seed.js` and
 * `npm start` as separate steps instead.
 */
const { initDb } = require('./db');
const config = require('./config');

initDb()
  .then(() => require('../seed').runSeed())
  .then(() => {
    const app = require('./server');
    app.listen(config.port, () => {
      console.log(`ServiceHold API (seeded, dev-run) on http://localhost:${config.port}`);
      console.log(config.simulation ? '[mode] SIMULATION — mock ledger.' : `[mode] STRIPE ${config.stripeMode.toUpperCase()} MODE (key prefix).`);
    });
  })
  .catch((e) => { console.error(e); process.exit(1); });
