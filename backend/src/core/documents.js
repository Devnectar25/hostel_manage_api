// Excel, CSV and PDF output, and Excel import.
import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import { humanize, optionLabel, optionValue, validate } from '../../../shared/fields.js';
import { resources } from './registry.js';
import { create, options } from './engine.js';
import { savepoint, tx } from './db.js';
import { AppError, bad, dateOf, fmtDate, fmtDateTime, today } from './util.js';

const asNumber = new Set(['number', 'money', 'rating']);
/** Turns a raw report value into export text or number. */
export function cell(type, v) {
  if (v == null || v === '') return '';
  if (type === 'money') return v / 100;
  if (type === 'bool') return v ? 'Yes' : 'No';
  if (type === 'status') return humanize(v);
  if (type === 'datetime') return fmtDateTime(v);
  if (type === 'date') return fmtDate(v);
  return v;
}
// Stops spreadsheet programs from running text that starts like a formula.
const safe = (v) => (typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

export async function toXlsx(title, cols, rows) {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet(title.replace(/[\\/*?:[\]]/g, ' ').slice(0, 31));
  ws.columns = cols.map((c) => ({ header: c.label, key: c.key, width: Math.min(Math.max(c.label.length + 4, 14), 40), style: c.type === 'money' ? { numFmt: '#,##0.00' } : {} }));
  ws.getRow(1).font = { bold: true }; ws.views = [{ state: 'frozen', ySplit: 1 }];
  for (const r of rows) ws.addRow(Object.fromEntries(cols.map((c) => [c.key, safe(r[c.key])])));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
export function toCsv(cols, rows) {
  const q = (v) => { const s = String(typeof v === 'number' ? v : safe(v ?? '')); return /[",\n\r]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s; };
  return Buffer.from(`﻿${[cols.map((c) => q(c.label)), ...rows.map((r) => cols.map((c) => q(r[c.key])))].map((l) => l.join(',')).join('\r\n')}\r\n`);
}
function collect(doc) { return new Promise((ok, fail) => { const parts = []; doc.on('data', (d) => parts.push(d)); doc.on('end', () => ok(Buffer.concat(parts))); doc.on('error', fail); }); }
// Built-in PDF fonts cover Latin text only, so the rupee sign and typographic marks are replaced.
const pdfText = (s) => String(s ?? '').replaceAll('₹', 'Rs. ').replace(/[–—]/g, '-').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[^\x20-\x7e\xa0-\xff\n]/g, '?');
const rupees = new Intl.NumberFormat('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const inr = (p) => rupees.format(p / 100);

/** Measures and wraps text from a table of letter widths. PDFKit's own measuring is too slow for thousands of rows. */
function textFitter(doc, font, size) {
  const widths = new Map(); const char = (c) => { if (!widths.has(c)) widths.set(c, doc.font(font).fontSize(size).widthOfString(c)); return widths.get(c); };
  const measure = (t) => { let n = 0; for (const c of t) n += char(c); return n; };
  const wrap = (text, max) => {
    const lines = [];
    for (const part of text.split('\n')) {
      let line = '';
      for (let word of part.split(' ')) {
        const joined = line ? `${line} ${word}` : word; if (measure(joined) <= max) { line = joined; continue; }
        if (line) lines.push(line);
        while (measure(word) > max) { let n = 1; while (n < word.length && measure(word.slice(0, n + 1)) <= max) n++; if (n >= word.length) break; lines.push(word.slice(0, n)); word = word.slice(n); }
        line = word;
      }
      lines.push(line);
    }
    return lines;
  };
  return { measure, wrap };
}
export async function toPdf(title, subtitle, cols, rows) {
  const doc = new PDFDocument({ size: 'A4', layout: cols.length > 6 ? 'landscape' : 'portrait', margin: 36, bufferPages: true }); const done = collect(doc); const SIZE = 7.5; const LINE = 9;
  const fit = { head: textFitter(doc, 'Helvetica-Bold', SIZE), body: textFitter(doc, 'Helvetica', SIZE) };
  const width = doc.page.width - 72; const weight = cols.map((c) => Math.min(Math.max(c.label.length, ...rows.slice(0, 50).map((r) => String(r[c.key] ?? '').length), 5), 26)); const sum = weight.reduce((a, b) => a + b, 0); const w = weight.map((x) => (x / sum) * width);
  doc.font('Helvetica-Bold').fontSize(15).text(pdfText(title)); doc.font('Helvetica').fontSize(9).fillColor('#555').text(pdfText(subtitle)).moveDown(0.6);
  let y = doc.y; const bottom = doc.page.height - 48; const maxLines = Math.floor((bottom - 80) / LINE);
  const draw = (vals, head) => {
    const f = head ? fit.head : fit.body; const lines = vals.map((v, i) => f.wrap(v, w[i] - 6).slice(0, maxLines)); const h = Math.max(...lines.map((l) => l.length)) * LINE + 6;
    if (y + h > bottom) { doc.addPage(); y = 36; if (!head) draw(cols.map((c) => pdfText(c.label)), true); }
    if (head) doc.rect(36, y, width, h).fill('#e8eeec');
    // One PDF text block per row: doc.text() for every cell takes far longer on big reports.
    doc.font(head ? 'Helvetica-Bold' : 'Helvetica').fillColor('#111'); const font = doc._font; doc.page.fonts[font.id] ??= font.ref(); let x = 36; let out = `BT /${font.id} ${SIZE} Tf`;
    lines.forEach((l, i) => { const right = asNumber.has(cols[i].type); l.forEach((t, n) => { if (t) out += ` 1 0 0 -1 ${(right ? x + w[i] - 3 - f.measure(t) : x + 3).toFixed(2)} ${(y + 9.5 + n * LINE).toFixed(2)} Tm <${Buffer.from(t, 'latin1').toString('hex')}> Tj`; }); x += w[i]; });
    doc.addContent(`${out} ET`);
    y += h; doc.moveTo(36, y).lineTo(36 + width, y).lineWidth(0.4).stroke('#d5dbd9');
  };
  draw(cols.map((c) => pdfText(c.label)), true);
  for (const [n, r] of rows.entries()) {
    draw(cols.map((c) => pdfText(c.type === 'money' && r[c.key] !== '' ? inr(Math.round(r[c.key] * 100)) : r[c.key])));
    if (n % 250 === 249) await new Promise(setImmediate); // lets other requests through during a long export
  }
  if (!rows.length) doc.fontSize(10).text('No records for these filters.', 36, y + 12);
  const range = doc.bufferedPageRange(); for (let i = 0; i < range.count; i++) { doc.switchToPage(i); doc.page.margins.bottom = 0; doc.font('Helvetica').fontSize(7).fillColor('#777').text(`Page ${i + 1} of ${range.count}`, 36, doc.page.height - 28, { width, align: 'right' }); }
  doc.end(); return done;
}
export async function render(format, title, subtitle, cols, rows) {
  if (format === 'csv') return { type: 'text/csv; charset=utf-8', ext: 'csv', data: toCsv(cols, rows) };
  if (format === 'pdf') return { type: 'application/pdf', ext: 'pdf', data: await toPdf(title, subtitle, cols, rows) };
  if (format === 'xlsx') return { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx', data: await toXlsx(title, cols, rows) };
  throw bad('Choose Excel, PDF or CSV');
}

/** Branded one-page document for invoices, receipts, statements and settlements. */
export function letter({ vendor, facility, logo, title, meta, table, totals, notes }) {
  const doc = new PDFDocument({ size: 'A4', margin: 48 }); const done = collect(doc); const color = /^#[0-9a-f]{6}$/i.test(vendor.brand_color ?? '') ? vendor.brand_color : '#1557c7'; const W = doc.page.width - 96;
  doc.rect(0, 0, doc.page.width, 8).fill(color); let left = 48;
  if (logo) { try { doc.image(logo, 48, 34, { fit: [48, 48] }); left = 106; } catch { /* unsupported logo type: fall back to text */ } }
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(16).text(pdfText(facility.legal_entity || vendor.name), left, 36, { width: 300 });
  doc.font('Helvetica').fontSize(9).fillColor('#555').text(pdfText([facility.name, facility.address, `${facility.city}, ${facility.state} ${facility.pincode}`, facility.gstin && `GSTIN: ${facility.gstin}`, `Phone: ${facility.contact_phone}`].filter(Boolean).join('\n')), { width: 300 });
  const below = doc.y; doc.font('Helvetica-Bold').fontSize(14).fillColor(color).text(pdfText(title), 360, 36, { width: W - 312, align: 'right' }); doc.y = Math.max(below, doc.y) + 14;
  for (const [k, v] of meta) { const y = doc.y; doc.font('Helvetica').fontSize(9).fillColor('#777').text(pdfText(k), 48, y, { width: 110 }); doc.fillColor('#111').text(pdfText(v), 160, y, { width: W - 112 }); }
  doc.moveDown(1); const cw = table.cols.map((c) => c.w * W);
  const row = (vals, head) => { doc.font(head ? 'Helvetica-Bold' : 'Helvetica').fontSize(8.5); const h = Math.max(...vals.map((v, i) => doc.heightOfString(pdfText(v) || ' ', { width: cw[i] - 8 }))) + 9; if (doc.y + h > doc.page.height - 60) doc.addPage(); const y = doc.y; if (head) doc.rect(48, y, W, h).fill('#eef3f2'); let x = 48; doc.fillColor('#111'); vals.forEach((v, i) => { doc.text(pdfText(v), x + 4, y + 5, { width: cw[i] - 8, align: table.cols[i].right ? 'right' : 'left' }); x += cw[i]; }); doc.moveTo(48, y + h).lineTo(48 + W, y + h).lineWidth(0.5).stroke('#d9e0de'); doc.y = y + h; };
  row(table.cols.map((c) => c.label), true); table.rows.forEach((r) => row(r)); doc.moveDown(0.8);
  for (const [k, v, strong] of totals) { const y = doc.y; doc.font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(strong ? 11 : 9.5).fillColor('#111').text(pdfText(k), 280, y, { width: 150, align: 'right' }); doc.text(pdfText(v), 435, y, { width: W + 48 - 435, align: 'right' }); doc.y = y + (strong ? 18 : 15); }
  if (notes) doc.moveDown(1.5).font('Helvetica').fontSize(8.5).fillColor('#666').text(pdfText(notes), 48, doc.y, { width: W });
  doc.end(); return done;
}
/** A visitor pass the size of a postcard (A6): who the visitor is, whom they visit, until when, and the QR code
 * the guard scans again at the gate when they leave. */
export function visitorPassPdf({ vendor, facility, logo, v, qr, photo }) {
  const doc = new PDFDocument({ size: 'A6', margin: 22 }); const done = collect(doc); const color = /^#[0-9a-f]{6}$/i.test(vendor.brand_color ?? '') ? vendor.brand_color : '#1557c7';
  const PW = doc.page.width; const W = PW - 44;
  doc.rect(0, 0, PW, 6).fill(color); let left = 22;
  if (logo) { try { doc.image(logo, 22, 18, { fit: [30, 30] }); left = 58; } catch { /* unsupported logo type */ } }
  doc.fillColor('#172b3c').font('Helvetica-Bold').fontSize(11).text(pdfText(vendor.name), left, 20, { width: W - (left - 22) });
  doc.font('Helvetica').fontSize(7.5).fillColor('#64748b').text(pdfText([facility.name, facility.city].filter(Boolean).join(', ')), left, doc.y, { width: W - (left - 22) });
  doc.font('Helvetica-Bold').fontSize(13).fillColor(color).text('VISITOR PASS', 22, 58, { width: W, align: 'center', characterSpacing: 1.5 });
  const size = 128; const top = 80; doc.image(qr, (PW - size) / 2, top, { width: size, height: size });
  doc.font('Helvetica-Bold').fontSize(14).fillColor('#172b3c').text(pdfText(v.pass_code), 22, top + size + 4, { width: W, align: 'center', characterSpacing: 1 });
  let y = top + size + 26; const photoSize = 46;
  if (photo) { try { doc.image(photo, 22, y, { fit: [photoSize, photoSize] }); doc.rect(22, y, photoSize, photoSize).lineWidth(0.5).stroke('#e5edf3'); } catch { photo = null; } }
  const tx = photo ? 22 + photoSize + 10 : 22; const tw = W - (tx - 22);
  doc.font('Helvetica-Bold').fontSize(12).fillColor('#172b3c').text(pdfText(v.name), tx, y + 2, { width: tw });
  doc.font('Helvetica').fontSize(8).fillColor('#64748b').text(pdfText([v.phone, v.kind === 'service' ? v.company : v.relation].filter(Boolean).join('  |  ')), tx, doc.y + 1, { width: tw });
  y = Math.max(doc.y, photo ? y + photoSize : 0) + 8;
  const rows = [
    v.kind === 'service' ? ['Host', v.host_id__label] : ['Visiting', v.resident_id__label], v.kind === 'service' && ['Purpose', v.purpose],
    ['Date', fmtDate(v.visit_date)], v.in_at ? ['Checked in', fmtDateTime(v.in_at)] : v.from_time && ['Time', `${v.from_time} to ${v.to_time}`],
    v.due_out && ['Leave by', fmtDateTime(v.due_out)], v.area && ['Allowed area', v.area],
  ].filter((r) => r && r[1]);
  for (const [k, val] of rows) { doc.font('Helvetica').fontSize(8).fillColor('#64748b').text(pdfText(k), 22, y, { width: 70 }); doc.font('Helvetica-Bold').fillColor('#172b3c').text(pdfText(val), 96, y, { width: W - 74 }); y = Math.max(doc.y, y + 11) + 3; }
  doc.font('Helvetica').fontSize(7).fillColor('#64748b').text('Keep this pass with you. Show it at the gate when you leave so the guard can scan it.', 22, doc.page.height - 40, { width: W, align: 'center' });
  doc.end(); return done;
}
export const rs = (p) => `Rs. ${inr(p ?? 0)}`;

/* ---------- import ---------- */
const importFields = (d) => Object.entries(d.fields).filter(([, x]) => x.form !== false && !['file', 'files', 'json', 'audience', 'items', 'refs', 'password'].includes(x.type));
export function importTemplate(d) {
  const cols = importFields(d).map(([key, x]) => ({ key, label: `${x.label}${x.required ? ' *' : ''}`, type: 'text' }));
  const hint = Object.fromEntries(importFields(d).map(([k, x]) => [k, x.type === 'select' ? x.options.map(optionLabel).join(' / ') : x.type === 'date' ? today() : x.type === 'bool' ? 'Yes / No' : x.type === 'ref' ? `${resources[x.ref].title} name` : x.type === 'money' ? 'Amount in rupees' : x.help ?? '']));
  return toXlsx(d.plural, cols, [hint]);
}
function parseValue(x, v, ctx, rowFacility) {
  if (v && typeof v === 'object' && !(v instanceof Date)) v = v.text ?? v.result ?? (v.richText ? v.richText.map((t) => t.text).join('') : '');
  if (v == null || v === '') return undefined;
  if (v instanceof Date) return x.type === 'date' ? new Date(v.getTime() + 6e4).toISOString().slice(0, 10) : x.type === 'text' ? dateOf(v).slice(0, 7) : v.toISOString();
  const s = String(v).trim();
  if (x.type === 'money') { const n = Number(s.replace(/[₹,\s]/g, '')); return Number.isFinite(n) ? Math.round(n * 100) : s; }
  if (x.type === 'select') { const o = x.options.find((y) => [String(optionValue(y)), optionLabel(y)].some((t) => t.toLowerCase() === s.toLowerCase())); return o ? optionValue(o) : s; }
  if (x.type === 'ref') { const hit = options({ ...ctx, active: rowFacility }, resources[x.ref], { q: s }).filter((o) => String(o.label).toLowerCase() === s.toLowerCase()); if (hit.length === 1) return hit[0].value; throw bad(hit.length ? `${x.label}: more than one match for “${s}”` : `${x.label}: “${s}” was not found`); }
  return s;
}
/** Imports every row or none. Returns row-by-row problems if anything is wrong. */
export async function importRows(ctx, d, buffer) {
  if (ctx.active.length !== 1 && d.scope === 'facility') throw bad('Select one facility in the header before importing');
  const wb = new ExcelJS.Workbook();
  try { await wb.xlsx.load(buffer); } catch { throw bad('This is not a valid Excel (.xlsx) file'); }
  const ws = wb.worksheets[0]; if (!ws || ws.rowCount < 2) throw bad('The file has no rows');
  if (ws.rowCount > 5001) throw bad('Import up to 5,000 rows at a time');
  const heads = {}; ws.getRow(1).eachCell((c, i) => { heads[String(c.text).replace(/\s*\*$/, '').trim().toLowerCase()] = i; });
  const fields = importFields(d); const missing = fields.filter(([, x]) => x.required && !x.when && !heads[x.label.toLowerCase()]).map(([, x]) => x.label); if (missing.length) throw bad(`Missing columns: ${missing.join(', ')}. Download the template for the right format.`);
  const errors = []; let count = 0; const fail = new Error('rollback');
  try {
    tx(() => {
      for (let n = 2; n <= ws.rowCount; n++) {
        const row = ws.getRow(n); const input = {}; let filled = false;
        try {
          for (const [k, x] of fields) { const i = heads[x.label.toLowerCase()]; if (!i) continue; const raw = row.getCell(i).value; if (raw == null || raw === '') continue; filled = true; input[k] = parseValue(x, raw, ctx, ctx.active); }
          if (!filled) continue;
          const pre = validate(Object.fromEntries(fields), input); if (Object.keys(pre.errors).length) throw bad(Object.values(pre.errors).join('; '));
          savepoint(() => create(ctx, d, input)); count++; // a rejected row must not abort the others
        } catch (e) { if (!(e instanceof AppError)) throw e; errors.push({ row: n, message: e.fields ? Object.values(e.fields).join('; ') : e.message }); if (errors.length >= 100) break; }
      }
      if (errors.length) throw fail;
    });
  } catch (e) { if (e !== fail) throw e; }
  if (errors.length) return { ok: false, errors };
  return { ok: true, count, message: `Imported ${count} rows` };
}
