'use strict';
/**
 * build-meta.js — which build is running.
 *
 * The push pipeline stamps the deployed commit SHA into api/build-meta.json
 * (a stamp commit immediately after the code commit; the stamped file
 * therefore names the commit that contains all functional code of the
 * deployment). GIT_SHA in the environment overrides the file when set.
 * Local dev has neither and reports 'unknown'. boot_time is when this
 * process started. Together git_sha + boot_time identify the exact
 * running build in the structured logs, in GET /api/health, and in the
 * X-Build-Sha response header — added Jan 1, 2027 after an incident where
 * a failing request could not be attributed to any build at all.
 */
const fs = require('fs');
const path = require('path');

const bootTime = new Date().toISOString();

let stampedSha = '';
try {
  const parsed = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'build-meta.json'), 'utf8'));
  if (parsed && typeof parsed.git_sha === 'string') stampedSha = parsed.git_sha.trim();
} catch (e) {
  // No stamp file (local dev) — fall through to the env / 'unknown'.
}

const gitSha = (process.env.GIT_SHA || '').trim() || stampedSha || 'unknown';

module.exports = { gitSha, bootTime };
