'use strict';
// Binary assets (images, video) are stored in the repo as base64 text
// (<name>.b64) because the snapshot push pipeline is text-only. At server
// startup, decode any .b64 file whose binary target is missing or stale.
// Never throws: a failed decode must not block boot.
const fs = require('fs');
const path = require('path');

function writeDecoded(target, b64) {
  try {
    const buf = Buffer.from(b64, 'base64');
    let need = true;
    try { need = fs.statSync(target).size !== buf.length; } catch (e) { need = true; }
    if (need) fs.writeFileSync(target, buf);
  } catch (e) { /* leave the asset missing rather than crash */ }
}

function scan(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  const partGroups = new Map(); // target path -> [part file paths]
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { scan(full); continue; }
    const partMatch = ent.name.match(/^(.*\.b64)\.part(\d+)$/);
    if (partMatch) {
      const target = full.slice(0, -('.part'.length + partMatch[2].length) - 4);
      if (!partGroups.has(target)) partGroups.set(target, []);
      partGroups.get(target).push({ n: parseInt(partMatch[2], 10), full });
      continue;
    }
    if (!ent.name.endsWith('.b64')) continue;
    let b64 = '';
    try { b64 = fs.readFileSync(full, 'utf8').trim(); } catch (e) { continue; }
    writeDecoded(full.slice(0, -4), b64);
  }
  for (const [target, parts] of partGroups) {
    parts.sort((a, b) => a.n - b.n);
    let b64 = '';
    try { b64 = parts.map(p => fs.readFileSync(p.full, 'utf8').trim()).join(''); } catch (e) { continue; }
    writeDecoded(target, b64);
  }
}

function decodeAssets() {
  const roots = [
    path.join(__dirname, '..', 'site'),
    path.join(__dirname, '..', 'web'),
    path.join(__dirname, '..', '..', 'site'),
    path.join(__dirname, '..', '..', 'web'),
  ];
  for (const r of roots) scan(r);
}

module.exports = { decodeAssets };
