'use strict';
// Binary assets (images, video) are stored in the repo as base64 text
// (<name>.b64) because the snapshot push pipeline is text-only. At server
// startup, decode any .b64 file whose binary target is missing or stale.
// Never throws: a failed decode must not block boot.
const fs = require('fs');
const path = require('path');

function scan(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { scan(full); continue; }
    if (!ent.name.endsWith('.b64')) continue;
    const target = full.slice(0, -4);
    try {
      const b64 = fs.readFileSync(full, 'utf8').trim();
      const buf = Buffer.from(b64, 'base64');
      let need = true;
      try { need = fs.statSync(target).size !== buf.length; } catch (e) { need = true; }
      if (need) fs.writeFileSync(target, buf);
    } catch (e) { /* leave the asset missing rather than crash */ }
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
