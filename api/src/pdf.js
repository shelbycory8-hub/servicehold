'use strict';
/**
 * pdf.js — minimal dependency-free PDF writer for invoice PDFs
 * (Phase 5B, Jan 2, 2027).
 *
 * The API ships no PDF library, and an invoice needs nothing fancy:
 * one US-Letter page of text lines in Helvetica / Helvetica-Bold.
 * This builds a valid PDF 1.4 document by hand — text is escaped for
 * PDF string syntax and stripped to printable ASCII (the built-in
 * Helvetica encoding cannot render arbitrary Unicode; amounts and
 * names on invoices are expected in plain ASCII, and anything else
 * degrades to a '?' rather than corrupting the file).
 */

function pdfEscape(s) {
  return String(s == null ? '' : s)
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapText(text, maxChars) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > maxChars) {
      if (cur) lines.push(cur);
      cur = w;
    } else {
      cur = (cur + ' ' + w).trim();
    }
  }
  if (cur) lines.push(cur);
  return lines.length ? lines : [''];
}

/**
 * @param {Array<{text:string, size?:number, bold?:boolean, gap?:number, align?:string}>} lines
 * @returns {Buffer} a complete one-page PDF
 */
function makeTextPdf(lines) {
  const pageW = 612; // US Letter, points
  const pageH = 792;
  const margin = 54;
  let y = pageH - margin;
  const ops = [];
  for (const ln of lines) {
    const size = ln.size || 11;
    const gap = ln.gap != null ? ln.gap : Math.round(size * 1.45);
    y -= gap;
    if (y < margin) break; // one page by design; invoices are short
    const font = ln.bold ? 'F2' : 'F1';
    const text = pdfEscape(ln.text);
    let x = margin;
    if (ln.align === 'right') {
      // Helvetica averages ~0.5em per char at these sizes; good enough
      // for right-aligned money columns in a plain-text invoice.
      x = pageW - margin - text.length * size * 0.5;
    }
    ops.push(`BT /${font} ${size} Tf ${x.toFixed(1)} ${y.toFixed(1)} Td (${text}) Tj ET`);
  }
  const content = Buffer.from(ops.join('\n'), 'ascii');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>',
    null, // content stream, filled below
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  const chunks = [Buffer.from(out, 'ascii')];
  let pos = chunks[0].length;
  objects.forEach((body, i) => {
    offsets.push(pos);
    let chunk;
    if (body === null) {
      const head = Buffer.from(`6 0 obj\n<< /Length ${content.length} >>\nstream\n`, 'ascii');
      const tail = Buffer.from('\nendstream\nendobj\n', 'ascii');
      chunk = Buffer.concat([head, content, tail]);
    } else {
      chunk = Buffer.from(`${i + 1} 0 obj\n${body}\nendobj\n`, 'ascii');
    }
    chunks.push(chunk);
    pos += chunk.length;
  });
  let xref = `xref\n0 7\n0000000000 65535 f \n`;
  for (const off of offsets) {
    xref += String(off).padStart(10, '0') + ' 00000 n \n';
  }
  xref += `trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
  chunks.push(Buffer.from(xref, 'ascii'));
  return Buffer.concat(chunks);
}

module.exports = { makeTextPdf, wrapText, pdfEscape };
