import path from 'node:path';
import fs from 'node:fs';
import express from 'express';
import QRCode from 'qrcode';
import { config } from './config.js';
import { db, tx } from './core/db.js';
import { hydrate, resources, syncSchema } from './core/registry.js';
import { EXTRA_SQL, SYSTEM_SQL } from './core/system-tables.sql.js';
import { IN, audit, buildContext, can, isClient, need, needPlatform, platformCan, systemContext } from './core/context.js';
import { ACTIONS, MODULES, PLATFORM_ROLES } from './core/permissions.js';
import { humanize } from '../../shared/fields.js';
import * as engine from './core/engine.js';
import * as auth from './core/auth.js';
import { SETTINGS, clearSettings, getSettings, saveSettings, settingsView } from './core/settings.js';
import { CHANNELS, EVENTS, ruleFor } from './core/notify.js';
import { readFile, saveFile } from './core/files.js';
import { cell, importRows, importTemplate, letter, render, rs, visitorPassPdf } from './core/documents.js';
import { AppError, addDays, addMinutes, addMonths, at, bad, clock, conflict, fieldError, fmtDate, fmtDateTime, forbidden, notFound, nowIso, safeEqual, sha, timeOf, today } from './core/util.js';
import { buildLayout, facilityStaff, ownerLogins, setFacilityStaff } from './modules/setup.js';
import { advanceOf, balanceOf, confirmOrder, createOrder, receiptSign, residentInfo, statement } from './modules/billing.js';
import { renameParents, requestRulesOtp, runRecurring, settlementPreview } from './modules/residents.js';
import { distance, mark } from './modules/operations.js';
import { breakBlock, breakWindow, gateHours, guestRoomFree, logResident, publicPass, readResidentQr, residentQr, scan, slots } from './modules/gate.js';
import './modules/charges.js';
import './modules/cameras.js';
import { addTeamMember, changeTeamMember, platformActivity, platformOverview, setupPlans, teamList } from './modules/platform.js';
import { acceptNotice, answerSurvey, headcount, menuFor, myNotices, mySurveys, noticeReceipts, readNotice, surveyResults } from './modules/community.js';
import * as reports from './modules/reports.js';
import { waitUntil } from '@vercel/functions';
import { tick, tickSoon } from './jobs.js';
import { router as faceRoutes, useVerification } from './face/routes.js';
import { deviceState, faceDevice, router as bridgeRoutes, unlinkedScans } from './bridge.js';
import { profileOf as faceProfileOf } from './face/store.js';

syncSchema(SYSTEM_SQL + EXTRA_SQL);
// The default brand colour is royal blue again: vendors still on one of the cyan defaults (never customised) move back to it.
db.run("UPDATE vendors SET brand_color='#1557c7' WHERE brand_color IS NULL OR lower(brand_color) IN ('#34b3ea','#35aedd')");
// The top role was called "Vendor Admin"; it is now "Owner".
db.run("UPDATE roles SET name='Owner' WHERE system=1 AND name='Vendor Admin'");
// Parents named after a child pick up the child's current name.
renameParents();
// Breaks are new: roles that already handle visitors at the gate get the same rights for breaks, once. An admin who later
// takes the rights away keeps that choice, because this does not run again.
if (!db.val("SELECT value FROM sequences WHERE key='migrated:breaks'")) {
  tx(() => {
    for (const r of db.all('SELECT id, permissions FROM roles WHERE COALESCE(system,0)=0')) {
      const p = typeof r.permissions === 'string' ? JSON.parse(r.permissions || '{}') : { ...(r.permissions ?? {}) };
      if (!p.breaks && p.visitors?.length) { p.breaks = p.visitors.filter((a) => ACTIONS.includes(a)); db.run('UPDATE roles SET permissions=? WHERE id=?', JSON.stringify(p), r.id); }
    }
    db.run("INSERT INTO sequences (key, value) VALUES ('migrated:breaks', 1) ON CONFLICT (key) DO NOTHING");
  });
}
// Cameras are new: roles that run a facility can set them up, and wardens and gate staff can watch them. Once only, like breaks.
if (!db.val("SELECT value FROM sequences WHERE key='migrated:cameras'")) {
  tx(() => {
    for (const r of db.all('SELECT id, permissions FROM roles WHERE COALESCE(system,0)=0')) {
      const p = typeof r.permissions === 'string' ? JSON.parse(r.permissions || '{}') : { ...(r.permissions ?? {}) };
      if (p.cameras) continue;
      if (p.facilities?.includes('edit')) p.cameras = ['view', 'create', 'edit', 'delete', 'export'];
      else if (p.visitors?.includes('edit') || p.attendance?.includes('approve')) p.cameras = ['view'];
      else continue;
      db.run('UPDATE roles SET permissions=? WHERE id=?', JSON.stringify(p), r.id);
    }
    db.run("INSERT INTO sequences (key, value) VALUES ('migrated:cameras', 1) ON CONFLICT (key) DO NOTHING");
  });
}
// Subscription plans: the default ones on a new database, and customers saved before plans existed linked to theirs.
tx(() => setupPlans());
// A new database has no one who can sign in: create the platform owner from OWNER_EMAIL and OWNER_PASSWORD.
if (process.env.OWNER_EMAIL && process.env.OWNER_PASSWORD && !db.val('SELECT COUNT(*) FROM users')) {
  const now = nowIso();
  db.insert('users', { name: 'Platform Owner', email: process.env.OWNER_EMAIL.trim().toLowerCase(), password_hash: auth.checkNewPassword(process.env.OWNER_PASSWORD), portal: 'platform', status: 'active', vendor_id: null, created_at: now, updated_at: now });
  console.log(`Created the platform owner ${process.env.OWNER_EMAIL}`);
}

export const app = express();
app.disable('x-powered-by');
// Vercel replaces X-Forwarded-For with the caller's address, so the whole chain can be trusted there.
if (config.production) app.set('trust proxy', process.env.VERCEL ? true : 1);
// Settings that are unsafe on a live site are reported in the logs at every start.
if (config.production) {
  if (process.env.VERCEL && !process.env.CRON_SECRET) console.warn('Security: CRON_SECRET is not set, so anyone can call /api/cron. Set it in the Vercel project settings.');
  if (config.showOtp) console.warn('Security: SHOW_OTP_ON_SCREEN=true shows sign-in codes on screen. Anyone who knows a mobile number can sign in as that person. Turn it off on a live site.');
}
const api = express.Router();

/* ---------- middleware ---------- */
const cookie = (req) => /(?:^|;\s*)sid=([0-9a-f]{64})/.exec(req.headers.cookie ?? '')?.[1];
const setCookie = (res, s) => res.cookie('sid', s.token, { httpOnly: true, sameSite: 'strict', secure: config.production, maxAge: s.maxAge, path: '/' });
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin', 'Permissions-Policy': 'camera=(self), geolocation=(self), microphone=()', 'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" });
  if (config.production) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
// Serverless: nothing runs between requests, so due jobs run after a response is sent, and once a day from Vercel Cron
// for quiet days. Each job keeps its own schedule, so extra calls do no harm.
if (process.env.VERCEL) {
  app.use((req, res, next) => { res.on('finish', () => { const p = tickSoon(); if (p) waitUntil(p); }); next(); });
  api.get('/cron', async (req, res) => {
    if (process.env.CRON_SECRET && req.get('authorization') !== `Bearer ${process.env.CRON_SECRET}`) return res.status(401).json({ error: 'Not allowed' });
    // Without CRON_SECRET anyone can call this, so it then runs jobs no more often than ordinary requests already do
    // (once a minute, only those that are due). With the secret, Vercel Cron runs every due job at once.
    if (process.env.CRON_SECRET) await tick(); else { const p = tickSoon(); if (p) await p; }
    res.json({ ok: true });
  });
}
// Devices authenticate with an API key, so they are handled before the browser checks.
api.post('/integrations/attendance', express.json({ limit: '10kb' }), (req, res) => res.json(devicePunch(req)));
// Links sent by SMS, WhatsApp and email to people who may have no account. The code or signature is the key.
const html = (s) => String(s ?? '').replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
api.get('/pass/:code', async (req, res) => {
  auth.rateLimit(`pass:${req.ip}`, 60, 15); const p = publicPass(req.params.code); const page = (body) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gate pass</title><style>body{font:17px/1.5 system-ui,sans-serif;margin:0;background:#f3f5f4;color:#17211e}main{max-width:24rem;margin:2rem auto;padding:1.5rem;background:#fff;border-radius:1rem;text-align:center}img{width:min(16rem,80%)}h1{font-size:1.35rem;margin:0}p{margin:.35rem 0}.code{font-weight:600;letter-spacing:.06em}</style><main>${body}</main></html>`;
  if (!p) return res.status(404).send(page('<h1>This pass is not valid</h1><p>It may have been used, cancelled or expired. Ask the person who invited you for a new one.</p>'));
  return res.send(page(`<h1>${html(p.title)}</h1><p>${html(p.name)}</p><img alt="QR code" src="${await QRCode.toDataURL(req.params.code, { margin: 1, width: 512 })}"><p class="code">${html(req.params.code)}</p><p>${html(p.when)}</p><p>${html([p.facility, p.address, p.city].filter(Boolean).join(', '))}</p><p>Show this code at the gate.</p>`));
});
api.get('/receipts/:id/:sign', async (req, res) => {
  auth.rateLimit(`receipt:${req.ip}`, 60, 15); const p = safeEqual(req.params.sign, receiptSign(Number(req.params.id))) && db.get('SELECT vendor_id, facility_id FROM payments WHERE id=?', Number(req.params.id)); if (!p) throw notFound('Receipt not found');
  await receiptPdf(systemContext(p.vendor_id, [p.facility_id]), req.params.id, res);
});
// Browsers cannot add this header across sites, which blocks cross-site request forgery.
api.use((req, res, next) => (req.method === 'GET' || req.get('x-requested-with') === 'hostel-web' ? next() : next(forbidden('Request blocked'))));
const json = express.json({ limit: '1mb' });
// Face routes take several photos per request and parse their own, larger bodies.
api.use((req, res, next) => (req.path === '/files' || req.path.endsWith('/import') || req.path.startsWith('/face/') ? next() : json(req, res, next)));
api.use((req, res, next) => { req.body ??= {}; next(); });

/* ---------- sign-in (public) ---------- */
const ip = (req) => req.ip ?? '';
const finish = (req, res, user) => { const s = auth.createSession(user); setCookie(res, s); audit({ user, vendorId: user.vendor_id, ip: ip(req) }, 'sign in', 'users', user.id); res.json({ ok: true }); };
api.post('/auth/otp/request', (req, res) => {
  const phone = String(req.body.phone ?? '').replace(/\D/g, '').slice(-10);
  if (!/^[6-9]\d{9}$/.test(phone)) throw fieldError('phone', 'Enter a 10-digit mobile number');
  // Per network the limit is high: a whole hostel often shares one connection. The per-phone limit stops guessing.
  auth.rateLimit(`otp:${phone}`, 5, 15); auth.rateLimit(`otp-ip:${ip(req)}`, 300, 15);
  // Say at once when no account uses the number, so nobody waits for a code that will never come.
  // The rate limits above keep this from being used to test many numbers.
  if (!auth.otpAccounts(phone).length) throw fieldError('phone', 'No account uses this number. Check it, or ask your hostel office to add you.');
  const code = tx(() => auth.issueOtp(phone, 'login'));
  res.json({ ok: true, ...(config.showOtp ? { dev_code: code } : {}) });
});
api.post('/auth/otp/verify', (req, res) => {
  const phone = String(req.body.phone ?? '').replace(/\D/g, '').slice(-10); auth.checkOtp(phone, 'login', req.body.code);
  const accounts = auth.otpAccounts(phone);
  if (!accounts.length) throw bad('No account uses this number');
  if (accounts.length === 1) return finish(req, res, db.get('SELECT * FROM users WHERE id=?', accounts[0].id));
  return res.json({ choose: accounts, ticket: auth.makeTicket('choose', accounts.map((a) => a.id)) });
});
api.post('/auth/otp/choose', (req, res) => { const ids = auth.readTicket('choose', req.body.ticket); if (!ids.includes(req.body.user_id)) throw forbidden(); finish(req, res, db.get('SELECT * FROM users WHERE id=?', req.body.user_id)); });
api.post('/auth/login', async (req, res) => {
  auth.rateLimit(`login-ip:${ip(req)}`, 300, 15);
  const user = await auth.passwordLogin(req.body.email, req.body.password);
  if (user.totp_on) return res.json({ need_code: true, ticket: auth.makeTicket('2fa', user.id) });
  return finish(req, res, user);
});
api.post('/auth/2fa', (req, res) => {
  const id = auth.readTicket('2fa', req.body.ticket); auth.rateLimit(`2fa:${id}`, 8, 15); const user = db.get('SELECT * FROM users WHERE id=?', id);
  if (!auth.checkTotp(user.totp_secret, req.body.code)) throw fieldError('code', 'That code is not correct');
  finish(req, res, user);
});
api.post('/auth/forgot', (req, res) => {
  const email = String(req.body.email ?? '').trim().toLowerCase(); if (!email) throw fieldError('email', 'Enter your email');
  auth.rateLimit(`forgot:${email}`, 3, 15); const u = db.get("SELECT id, vendor_id FROM users WHERE email=? AND portal IN ('staff','platform') AND status='active'", email);
  const code = u ? tx(() => auth.issueOtp(email, 'reset', { vendorId: u.vendor_id, channel: 'email', text: 'Use {code} to reset your password.' })) : null;
  res.json({ ok: true, ...(config.showOtp && code ? { dev_code: code } : {}) });
});
api.post('/auth/reset', (req, res) => {
  const email = String(req.body.email ?? '').trim().toLowerCase(); const hash = auth.checkNewPassword(req.body.password); auth.checkOtp(email, 'reset', req.body.code);
  const u = db.get("SELECT id FROM users WHERE email=? AND portal IN ('staff','platform')", email); db.update('users', u.id, { password_hash: hash }); auth.endUserSessions(u.id); res.json({ ok: true });
});
api.post('/auth/logout', (req, res) => { auth.endSession(cookie(req)); res.clearCookie('sid', { path: '/' }); res.json({ ok: true }); });

/* ---------- signed-in requests ---------- */
api.use((req, res, next) => {
  const s = auth.readSession(cookie(req)); if (!s) return next(new AppError(401, 'Please sign in'));
  req.session = s.session; req.ctx = buildContext(s.user, { facility: req.get('x-facility') || req.query.facility, ip: ip(req), vendorOverride: s.session.vendor_override, plan: s.plan });
  return next();
});
// Live updates: every saved change moves the vendor's counter, so all open screens on every device reload within seconds.
// Vendor 0 is the platform itself (plans, vendors), which every screen watches.
/**
 * Whose screens a saved change should reload. A customer's change reloads that customer's screens. The platform team's
 * changes reload every customer only for subscription plans (they change what everyone may use); an edit to one
 * customer reloads that customer; team and support changes reload no customer.
 */
function liveTarget(req) {
  if (req.ctx.portal !== 'platform') return req.ctx.vendorId ?? 0;
  if (/^\/r\/plans\b/.test(req.path)) return 0;
  const vendor = /^\/r\/vendors\/(\d+)/.exec(req.path); return vendor ? Number(vendor[1]) : null;
}
const bumpLive = (vendorId) => db.run('INSERT INTO live_versions VALUES (?,1) ON CONFLICT (vendor_id) DO UPDATE SET v=live_versions.v+1', vendorId ?? 0);
api.use((req, res, next) => {
  if (req.method === 'GET' || req.path === '/pay/order') return next();
  const send = res.json.bind(res);
  res.json = (body) => { if (res.statusCode < 400) { try { const v = liveTarget(req); if (v !== null) bumpLive(v); } catch (e) { console.error('Live update counter', e.message); } } return send(body); };
  return next();
});
// When a subscription ends, staff can still look things up, export and handle emergencies, but not change other records. Residents are not affected.
api.use((req, res, next) => {
  const { ctx } = req; if (req.method === 'GET' || ctx.portal !== 'staff' || ctx.support || /^\/(me|notifications\/read|auth|r\/emergencies)\b/.test(req.path)) return next();
  const until = db.val('SELECT subscription_until FROM vendors WHERE id=?', ctx.vendorId);
  return next(until && until < today() ? forbidden(`Your subscription ended on ${fmtDate(until)}. Renew it to make changes.`) : undefined);
});
const staffOnly = (req, res, next) => next(req.ctx.portal === 'staff' ? undefined : forbidden());
api.use('/face', faceRoutes);
api.use('/device-bridge', staffOnly, bridgeRoutes);
const clientOnly = (req, res, next) => next(isClient(req.ctx) ? undefined : forbidden());
const resource = (req) => engine.getResource(req.params.resource);

const who = (id) => { const r = residentInfo(id); return { id: r.id, name: r.name, room: r.room, status: r.status, facility_id: r.facility_id }; };
api.get('/me', (req, res) => {
  const { ctx } = req; const { user } = ctx; const vendor = ctx.vendorId && db.get('SELECT id, name, logo, brand_color, subscription_until FROM vendors WHERE id=?', ctx.vendorId); if (vendor && ctx.portal !== 'staff') delete vendor.subscription_until;
  res.json({
    user: { id: user.id, name: user.name, email: user.email, phone: user.phone, photo: user.photo ?? null, two_factor: Boolean(user.totp_on) }, portal: ctx.portal, role: ctx.roleName, home: ctx.home ?? null, owner: Boolean(ctx.owner), level: ctx.level, support: Boolean(ctx.support), permissions: ctx.perms, vendor, plan_modules: ctx.planModules ?? null,
    platform: ctx.portal === 'platform' ? { role: ctx.platformRole, label: PLATFORM_ROLES[ctx.platformRole].label, can: [...ctx.platformCan] } : null,
    facilities: db.all(`SELECT id, name, type, status, logo FROM facilities WHERE id ${IN} ORDER BY name`, JSON.stringify(ctx.facilityIds)), residents: isClient(ctx) ? ctx.residentIds.map(who) : [], consent: isClient(ctx) ? Boolean(user.consent_at) : true, test_mode: !config.production,
  });
});
api.get('/meta', (req, res) => res.json({ resources: engine.describe(req.ctx), modules: MODULES, actions: ACTIONS }));
api.post('/me/consent', clientOnly, (req, res) => { tx(() => { db.update('users', req.ctx.user.id, { consent_at: nowIso() }); audit(req.ctx, 'privacy consent', 'users', req.ctx.user.id); }); res.json({ ok: true }); });
// Staff set or clear their own profile photo; the file must already be uploaded and be an image.
api.put('/me/photo', (req, res) => {
  const id = req.body.photo ?? null;
  if (id !== null) { const { meta } = readFile(req.ctx, id); if (!String(meta.mime).startsWith('image/')) throw fieldError('photo', 'Choose an image file'); }
  tx(() => { db.update('users', req.ctx.user.id, { photo: id }); audit(req.ctx, id ? 'profile photo set' : 'profile photo removed', 'users', req.ctx.user.id); });
  res.json({ ok: true, photo: id });
});
// Staff change the name shown on their own account.
api.put('/me/name', (req, res) => {
  if (!['staff', 'platform'].includes(req.ctx.portal) || req.ctx.support) throw forbidden();
  const name = String(req.body.name ?? '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80) throw fieldError('name', 'Enter your name (2 to 80 characters)');
  tx(() => {
    const old = req.ctx.user.name; db.update('users', req.ctx.user.id, { name }); audit(req.ctx, 'name change', 'users', req.ctx.user.id);
    // The owner is the organisation's contact person, so that name follows (see vendors in modules/setup.js).
    const v = req.ctx.owner && req.ctx.vendorId && db.get('SELECT contact_name FROM vendors WHERE id=?', req.ctx.vendorId);
    if (v && (ownerLogins(req.ctx.vendorId).length === 1 || v.contact_name === old)) db.run('UPDATE vendors SET contact_name=?, updated_at=? WHERE id=?', name, nowIso(), req.ctx.vendorId);
  });
  res.json({ ok: true, name });
});
api.post('/me/password', async (req, res) => {
  const u = req.ctx.user; if (!u.password_hash) throw bad('This account signs in with a mobile code');
  if (!(await auth.passwordLogin(u.email, req.body.current))) throw forbidden(); db.update('users', u.id, { password_hash: auth.checkNewPassword(req.body.password) }); auth.endUserSessions(u.id); setCookie(res, auth.createSession(u)); audit(req.ctx, 'password change', 'users', u.id); res.json({ ok: true });
});
api.post('/me/2fa/setup', async (req, res) => {
  if (!req.ctx.user.password_hash) throw bad('This account signs in with a mobile code'); if (req.ctx.user.totp_on) throw bad('Two-factor sign-in is already on');
  const secret = auth.newTotpSecret(); db.update('users', req.ctx.user.id, { totp_secret: secret });
  res.json({ secret, qr: await QRCode.toDataURL(`otpauth://totp/Hostel:${encodeURIComponent(req.ctx.user.email)}?secret=${secret}&issuer=Hostel`) });
});
api.post('/me/2fa', (req, res) => {
  const u = req.ctx.user; auth.rateLimit(`2fa:${u.id}`, 8, 15); if (!u.totp_secret || !auth.checkTotp(u.totp_secret, req.body.code)) throw fieldError('code', 'That code is not correct');
  db.update('users', u.id, req.body.on ? { totp_on: 1 } : { totp_on: 0, totp_secret: null }); audit(req.ctx, req.body.on ? 'two-factor on' : 'two-factor off', 'users', u.id); res.json({ ok: true });
});

/* ---------- generic resources ---------- */
api.get('/r/:resource', (req, res) => res.json(engine.list(req.ctx, resource(req), req.query)));
api.post('/r/:resource', (req, res) => res.status(201).json(engine.create(req.ctx, resource(req), req.body)));
api.get('/options/:resource', (req, res) => {
  const rows = engine.options(req.ctx, resource(req), req.query);
  // The break form's resident list: residents who cannot take a break now come with the reason and cannot be picked.
  if (req.params.resource === 'residents' && req.query.for === 'break' && !isClient(req.ctx)) {
    const windows = new Map();
    for (const o of rows) {
      const r = residentInfo(o.value); if (!r) continue;
      if (!windows.has(r.facility_id)) windows.set(r.facility_id, breakWindow(req.ctx.vendorId, r.facility_id));
      const win = windows.get(r.facility_id); const b = win.ok ? breakBlock(req.ctx, r) : { why: win.why };
      if (b.why) o.why = b.why; else o.max = Math.min(win.max, b.rest);
    }
  }
  res.json(rows);
});
/** Exports are complete or refused, never cut short without saying so. */
const MAX_ROWS = 50000; const notTooMany = (n) => { if (n > MAX_ROWS) throw bad(`This list has ${n.toLocaleString('en-IN')} rows. Filter it to ${MAX_ROWS.toLocaleString('en-IN')} or fewer to export.`); };
const download = (res, name, out) => res.set({ 'Content-Type': out.type, 'Content-Disposition': `attachment; filename="${name.replace(/[^\w.-]+/g, '-')}.${out.ext}"` }).send(out.data);
api.get('/r/:resource/export', async (req, res) => {
  const d = resource(req); if (!engine.access(d, req.ctx, 'export')) throw forbidden();
  const cols = engine.exportColumns(d, req.ctx); const { rows, total } = engine.list(req.ctx, d, { ...req.query, page: 1 }, { limit: MAX_ROWS }); notTooMany(total);
  const out = await render(String(req.query.format ?? 'xlsx'), d.plural, `Exported ${fmtDate(today())}`, cols.map(([key, x]) => ({ key, label: x.label, type: x.type })), rows.map((r) => Object.fromEntries(cols.map(([k, x]) => [k, engine.displayValue(x, r, k)]))));
  audit(req.ctx, 'export', d.name, null, null, { rows: rows.length, format: out.ext }); download(res, `${d.plural}-${today()}`, out);
});
api.get('/r/:resource/template', async (req, res) => { const d = resource(req); if (!d.importable || !engine.access(d, req.ctx, 'create') || isClient(req.ctx)) throw forbidden(); download(res, `${d.plural}-template`, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ext: 'xlsx', data: await importTemplate(d) }); });
api.post('/r/:resource/import', express.raw({ type: () => true, limit: '10mb' }), async (req, res) => { const d = resource(req); if (!d.importable || !engine.access(d, req.ctx, 'create') || isClient(req.ctx)) throw forbidden(); const out = await importRows(req.ctx, d, req.body); if (out.ok) audit(req.ctx, 'import', d.name, null, null, { rows: out.count }); res.json(out); });
api.post('/r/:resource/bulk/:action', (req, res) => res.json(engine.bulkAct(req.ctx, resource(req), req.params.action, req.body)));
api.get('/r/:resource/:id', (req, res) => res.json(engine.read(req.ctx, resource(req), req.params.id)));
api.patch('/r/:resource/:id', (req, res) => res.json(engine.update(req.ctx, resource(req), req.params.id, req.body)));
api.delete('/r/:resource/:id', (req, res) => res.json(engine.remove(req.ctx, resource(req), req.params.id)));
api.get('/r/:resource/:id/activity', (req, res) => res.json(engine.history(req.ctx, resource(req), req.params.id)));
api.post('/r/:resource/:id/:action', (req, res) => res.json(engine.act(req.ctx, resource(req), req.params.id, req.params.action, req.body)));

/* ---------- files and codes ---------- */
api.post('/files', express.raw({ type: () => true, limit: '25mb' }), (req, res) => { auth.rateLimit(`files:${req.ctx.user.id}`, 200, 60); res.status(201).json(saveFile(req.ctx, req.body, String(req.query.name ?? 'file'), String(req.get('content-type') ?? '').split(';')[0], req.query.sensitive === '1')); });
api.get('/files/:id', (req, res) => { const { meta, data } = readFile(req.ctx, req.params.id); if (meta.sensitive) audit(req.ctx, 'view document', 'files', null, null, { name: meta.name }); res.set({ 'Content-Type': meta.mime, 'Content-Disposition': `inline; filename="${meta.name.replace(/[^\w.-]+/g, '-')}"`, 'Cache-Control': 'private, max-age=3600' }).send(data); });
api.get('/files/:id/info', (req, res) => { const m = db.get('SELECT name, mime FROM files WHERE id=? AND (vendor_id=? OR vendor_id IS NULL OR ?)', req.params.id, req.ctx.vendorId ?? -1, req.ctx.portal === 'platform'); if (!m) throw notFound('File not found'); res.json(m); });
api.get('/qr', async (req, res) => { const text = String(req.query.text ?? ''); if (!text || text.length > 200) throw bad('Invalid code'); res.type('svg').send(await QRCode.toString(text, { type: 'svg', margin: 1 })); });

/* ---------- settings ---------- */
function settingsTarget(req, action) {
  need(req.ctx, 'facilities', action);
  const id = req.query.scope === 'vendor' ? null : Number(req.query.scope); if (id === null) { if (!req.ctx.owner) throw forbidden('Only the owner can change shared settings'); return null; }
  if (!req.ctx.facilityIds.includes(id)) throw forbidden(); return id;
}
api.get('/settings', staffOnly, (req, res) => res.json({ schema: SETTINGS, groups: settingsView(req.ctx.vendorId, settingsTarget(req, 'view')) }));
api.put('/settings/:group', staffOnly, (req, res) => { const id = settingsTarget(req, 'edit'); const g = req.params.group; if (!Object.hasOwn(SETTINGS, g)) throw notFound(); tx(() => { const before = getSettings(req.ctx.vendorId, id, g); saveSettings(req.ctx.vendorId, id, g, req.body); audit(req.ctx, `settings: ${g}`, 'settings', id, before, getSettings(req.ctx.vendorId, id, g), id); }); res.json({ ok: true }); });
api.delete('/settings/:group', staffOnly, (req, res) => { const id = settingsTarget(req, 'edit'); tx(() => { clearSettings(req.ctx.vendorId, id, req.params.group); audit(req.ctx, `settings reset: ${req.params.group}`, 'settings', id, null, null, id); }); res.json({ ok: true }); });
const ruleScope = (req, action) => { need(req.ctx, 'notifications', action); if (req.query.scope === 'vendor') { if (action !== 'view' && !req.ctx.owner) throw forbidden(); return null; } const id = Number(req.query.scope); if (!req.ctx.facilityIds.includes(id)) throw forbidden(); return id; };
api.get('/notification-rules', staffOnly, (req, res) => { const id = ruleScope(req, 'view'); res.json({ channels: CHANNELS, events: Object.entries(EVENTS).map(([key, e]) => ({ key, label: e.label, urgent: Boolean(e.urgent), fields: [...new Set(`${e.title} ${e.body}`.match(/\{\w+\}/g) ?? [])], ...ruleFor(req.ctx.vendorId, id, key) })) }); });
api.put('/notification-rules/:event', staffOnly, (req, res) => {
  const id = ruleScope(req, 'edit'); const { event } = req.params; if (!Object.hasOwn(EVENTS, event)) throw notFound(); const channels = CHANNELS.filter((c) => req.body.channels?.includes(c)); const title = String(req.body.title ?? '').trim().slice(0, 200); const body = String(req.body.body ?? '').trim().slice(0, 1000);
  if (!title || !body) throw bad('Title and message are required'); if (event === 'sos' && !channels.includes('in_app')) throw bad('SOS alerts must stay on in the app');
  tx(() => { const before = ruleFor(req.ctx.vendorId, id, event); db.run('DELETE FROM notification_rules WHERE vendor_id=? AND facility_id IS NOT DISTINCT FROM ? AND event=?', req.ctx.vendorId, id, event); db.insert('notification_rules', { vendor_id: req.ctx.vendorId, facility_id: id, event, channels, title, body }); audit(req.ctx, 'notification template', event, null, before, { channels, title, body }, id); }); res.json({ ok: true });
});
api.delete('/notification-rules/:event', staffOnly, (req, res) => { const id = ruleScope(req, 'edit'); const { event } = req.params; if (!Object.hasOwn(EVENTS, event)) throw notFound(); tx(() => { const before = ruleFor(req.ctx.vendorId, id, event); db.run('DELETE FROM notification_rules WHERE vendor_id=? AND facility_id IS NOT DISTINCT FROM ? AND event=?', req.ctx.vendorId, id, event); audit(req.ctx, 'notification template reset', event, null, before, ruleFor(req.ctx.vendorId, id, event), id); }); res.json({ ok: true }); });
api.get('/outbox', staffOnly, (req, res) => {
  need(req.ctx, 'notifications'); const page = Math.max(Number(req.query.page) || 1, 1); const size = pageSize(req.query.size); const ch = CHANNELS.includes(req.query.channel) ? req.query.channel : null; const where = `vendor_id=? AND (facility_id IS NULL OR facility_id ${IN}) AND (? IS NULL OR channel=?)`; const p = [req.ctx.vendorId, JSON.stringify(req.ctx.active), ch, ch];
  // One-time codes are never shown to staff, except during local testing.
  const rows = db.all(`SELECT id, channel, recipient, event, title, body, status, error, send_after, sent_at, at FROM outbox WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, ...p, size, (page - 1) * size).map((m) => ({ ...m, body: config.showOtp || !['otp', 'parcel_arrived', 'parcel_reminder', 'visitor_pass', 'guest_booking'].includes(m.event) ? m.body : 'Contains a private code' }));
  res.json({ rows, total: db.val(`SELECT COUNT(*) FROM outbox WHERE ${where}`, ...p), size });
});

/* ---------- notification centre ---------- */
api.get('/notifications', (req, res) => { const id = req.ctx.user.id; res.json({ unread: db.val('SELECT COUNT(*) FROM notifications WHERE user_id=? AND read_at IS NULL', id), rows: db.all('SELECT id, event, title, body, link, urgent, read_at, at FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 60', id) }); });
api.post('/notifications/read', (req, res) => { const ids = Array.isArray(req.body.ids) ? JSON.stringify(req.body.ids.map(Number)) : null; db.run(`UPDATE notifications SET read_at=? WHERE user_id=? AND read_at IS NULL AND (? IS NULL OR id ${IN})`, nowIso(), req.ctx.user.id, ids, ids ?? '[]'); res.json({ ok: true }); });

/* ---------- occupancy, analytics, reports, audit ---------- */
api.get('/todo', staffOnly, (req, res) => res.json(reports.todo(req.ctx)));
api.get('/occupancy/map', staffOnly, (req, res) => { need(req.ctx, 'occupancy'); res.json(reports.bedMap(req.ctx)); });
api.get('/occupancy/summary', staffOnly, (req, res) => { need(req.ctx, 'occupancy'); res.json(reports.occupancySummary(req.ctx)); });
api.get('/occupancy/search', staffOnly, (req, res) => { need(req.ctx, 'occupancy'); res.json(reports.searchBeds(req.ctx, req.query)); });
api.get('/analytics', staffOnly, (req, res) => { need(req.ctx, 'analytics'); res.json(reports.analytics(req.ctx, req.query)); });
api.get('/reports', staffOnly, (req, res) => res.json(reports.reportList(req.ctx)));
api.get('/reports/tally', staffOnly, (req, res) => download(res, `tally-${today()}`, { type: 'application/xml', ext: 'xml', data: reports.tallyXml(req.ctx, req.query) }));
api.get('/reports/:key', staffOnly, (req, res) => { const r = reports.runReport(req.ctx, req.params.key, req.query); res.json({ ...r, total: r.rows.length, rows: r.rows.slice(0, 500) }); });
api.get('/reports/:key/export', staffOnly, async (req, res) => {
  need(req.ctx, 'reports', 'export'); const r = reports.runReport(req.ctx, req.params.key, req.query); const names = db.all(`SELECT name FROM facilities WHERE id ${IN}`, JSON.stringify(req.ctx.active)).map((x) => x.name).join(', ');
  const out = await render(String(req.query.format ?? 'xlsx'), r.title, `${names}${r.from ? ` | ${fmtDate(r.from)} to ${fmtDate(r.to)}` : ` | ${fmtDate(today())}`}`, r.columns, r.rows.map((row) => Object.fromEntries(r.columns.map((c) => [c.key, cell(c.type, row[c.key])])))); audit(req.ctx, 'export', `report: ${req.params.key}`, null, null, { rows: r.rows.length, format: out.ext }); download(res, `${req.params.key}-${today()}`, out);
});
/** Rows per page asked for by a log page: 1 to 100, 50 when not given. */
const pageSize = (s) => Math.min(Math.max(Math.floor(Number(s)) || 50, 1), 100);
api.get('/audit', staffOnly, (req, res) => res.json(reports.auditRows(req.ctx, req.query, pageSize(req.query.size))));
api.get('/audit/export', staffOnly, async (req, res) => { need(req.ctx, 'audit', 'export'); const { rows, total } = reports.auditRows(req.ctx, { ...req.query, page: 1 }, MAX_ROWS); notTooMany(total); const cols = [['at', 'Time', 'datetime'], ['user_name', 'User'], ['action', 'Action'], ['entity', 'Record type'], ['entity_id', 'Record'], ['before', 'Before'], ['after', 'After'], ['ip', 'IP address']].map(([key, label, type = 'text']) => ({ key, label, type })); download(res, `audit-${today()}`, await render(String(req.query.format ?? 'xlsx'), 'Audit log', fmtDate(today()), cols, rows.map((r) => Object.fromEntries(cols.map((c) => [c.key, cell(c.type, r[c.key])]))))); });

/* ---------- billing ---------- */
/** A resident the caller may see, with billing rights for staff. */
function billable(req, id) { const r = engine.find(req.ctx, resources.residents, id); if (!isClient(req.ctx)) need(req.ctx, 'billing'); return r; }
api.get('/ledger/:id', (req, res) => { const r = billable(req, req.params.id); res.json({ resident: who(r.id), ...statement(r.id, req.query.from, req.query.to) }); });
api.post('/billing/run', staffOnly, (req, res) => { need(req.ctx, 'fees', 'create'); let n = 0; tx(() => { for (const id of req.ctx.active) n += runRecurring({ ...req.ctx, system: true }, id); audit(req.ctx, 'run billing', 'invoices', null, null, { invoices: n }); }); res.json({ message: n ? `${n} invoices created` : 'Everyone is already billed for this period' }); });
api.get('/stays/:id/settlement', staffOnly, (req, res) => { need(req.ctx, 'residents', 'edit'); const a = engine.find(req.ctx, resources.allotments, req.params.id); const exit = String(req.query.exit_date ?? today()); if (!/^\d{4}-\d{2}-\d{2}$/.test(exit) || exit < a.start_date) throw bad('Choose a date after check-in'); let damages = []; try { damages = JSON.parse(req.query.damages ?? '[]').filter((x) => Number.isInteger(x?.amount) && x.amount > 0); } catch { /* ignore incomplete rows while typing */ } const reading = Number(req.query.reading); res.json(settlementPreview(req.ctx, a, exit, damages, req.query.reading && Number.isFinite(reading) ? reading : null)); });
api.post('/pay/order', clientOnly, async (req, res) => res.status(201).json(await createOrder(req.ctx, { residentId: Number(req.body.resident_id) || req.ctx.residentIds[0], amount: req.body.amount, invoiceIds: req.body.invoice_ids })));
api.post('/pay/confirm', clientOnly, async (req, res) => res.json(await confirmOrder(req.ctx, String(req.body.order_id), req.body)));
async function brand(ctx, facilityId) { const vendor = db.get('SELECT * FROM vendors WHERE id=?', ctx.vendorId); const facility = db.get('SELECT * FROM facilities WHERE id=?', facilityId); let logo = null; const id = facility.logo || vendor.logo; if (id) { try { logo = readFile({ ...ctx, portal: 'staff' }, id).data; } catch { logo = null; } } return { vendor, facility, logo }; }
const pdf = (res, name, data) => res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${name.replace(/[^\w.-]+/g, '-')}.pdf"` }).send(data);
api.get('/invoices/:id/pdf', async (req, res) => {
  const d = resources.invoices; if (!engine.access(d, req.ctx, 'view')) throw forbidden(); const i = hydrate(d, engine.find(req.ctx, d, req.params.id)); const credited = i.credited ?? 0;
  pdf(res, i.number, await letter({ ...(await brand(req.ctx, i.facility_id)), title: i.cgst || i.sgst ? 'Tax invoice' : 'Invoice', meta: [['Invoice no.', i.number], ['Date', fmtDate(i.date)], ['Due date', fmtDate(i.due_date)], ['Billed to', i.resident_id__label ?? i.customer_name], ...(i.period_start ? [['Period', `${fmtDate(i.period_start)} to ${fmtDate(i.period_end)}`]] : [])],
    table: { cols: [{ label: 'Description', w: 0.44 }, { label: 'SAC', w: 0.12 }, { label: 'Amount', w: 0.16, right: true }, { label: 'GST %', w: 0.1, right: true }, { label: 'Total', w: 0.18, right: true }], rows: i.lines.map((l) => [l.description, l.sac ?? '', rs(l.amount), `${l.tax_percent}%`, rs(l.amount + l.tax)]) },
    totals: [['Subtotal', rs(i.subtotal)], ...(i.cgst || i.sgst ? [['CGST', rs(i.cgst)], ['SGST', rs(i.sgst)]] : []), ['Total', rs(i.total), true], ...(credited ? [['Credit notes', rs(-credited)]] : []), ['Paid', rs(i.paid)], ['Balance due', rs(Math.max(i.total - credited - i.paid, 0)), true]], notes: 'This is a computer-generated invoice and does not need a signature.' }));
});
/* Pass slips for the 2-inch thermal printer. Only these three passes print, only for staff who can open the record,
 * and only while the pass is still in use. The slip carries the pass code and a few words to recognise the person:
 * no phone numbers or ID details. */
const SLIPS = {
  visitors: { prefix: 'VS-', label: 'VISITOR PASS', live: ['approved', 'expected', 'waiting', 'inside'], lines: (v) => [v.kind === 'service' ? ['Host', v.host_id__label] : ['Visiting', v.resident_id__label], ['Date', fmtDate(v.visit_date)], v.in_at && ['In at', fmtDateTime(v.in_at)], v.due_out && ['Leave by', fmtDateTime(v.due_out)]], name: (v) => v.name },
  leaves: { prefix: 'LV-', label: 'LEAVE PASS', live: ['approved', 'out'], lines: (l) => [['Type', humanize(l.type)], ['From', fmtDateTime(l.from_at)], ['Until', fmtDateTime(l.to_at)]], name: (l) => l.resident_id__label },
  breaks: { prefix: 'BR-', label: 'BREAK PASS', live: ['out'], lines: (b) => [['Reason', b.reason], ['Out at', fmtDateTime(b.out_at)], ['Back by', fmtDateTime(b.due_back)]], name: (b) => b.resident_id__label },
};
/** The building of a facility in one step: blocks, floors and rooms with beds (the step after creating a facility). */
api.post('/facilities/:id/layout', staffOnly, (req, res) => {
  const id = Number(req.params.id); need(req.ctx, 'facilities', 'create');
  if (!req.ctx.facilityIds.includes(id) || !db.get("SELECT 1 x FROM facilities WHERE id=? AND vendor_id=? AND status='active'", id, req.ctx.vendorId)) throw notFound('Facility not found');
  res.status(201).json(tx(() => buildLayout({ ...req.ctx, active: [id] }, id, req.body)));
});
/** Who works in a facility: listed and set together, as the last step after creating it. */
const staffFacility = (req) => {
  const id = Number(req.params.id); need(req.ctx, 'users', req.method === 'GET' ? 'view' : 'edit');
  if (!req.ctx.facilityIds.includes(id) || !db.get('SELECT 1 x FROM facilities WHERE id=? AND vendor_id=?', id, req.ctx.vendorId)) throw notFound('Facility not found');
  return id;
};
api.get('/facilities/:id/staff', staffOnly, (req, res) => res.json(facilityStaff(req.ctx, staffFacility(req))));
api.put('/facilities/:id/staff', staffOnly, (req, res) => { const id = staffFacility(req); res.json(tx(() => setFacilityStaff(req.ctx, id, req.body?.user_ids))); });
api.get('/slips/:kind/:id', staffOnly, (req, res) => {
  const slip = Object.hasOwn(SLIPS, req.params.kind) && SLIPS[req.params.kind]; if (!slip) throw notFound('Nothing to print here');
  const row = engine.read(req.ctx, resources[req.params.kind], req.params.id); // checks the right to view it and its facility
  const code = db.val(`SELECT code FROM ${req.params.kind} WHERE id=?`, row.id);
  if (!code || !slip.live.includes(row.status)) throw conflict('This pass is not in use, so it cannot be printed');
  const place = db.get('SELECT f.name facility, v.name org FROM facilities f JOIN vendors v ON v.id=f.vendor_id WHERE f.id=?', row.facility_id);
  res.json({ kind: req.params.kind, id: row.id, label: slip.label, code: slip.prefix + code, org: place.org, facility: place.facility, name: slip.name(row), lines: slip.lines(row).filter((x) => x && x[1]) });
});
// Printable visitor pass with the QR code the guard scans when the visitor leaves.
api.get('/visitors/:id/pass.pdf', async (req, res) => {
  const v = engine.read(req.ctx, resources.visitors, req.params.id); if (!v.pass_code) throw notFound('This visitor has no pass');
  let photo = null; if (v.photo) { try { photo = readFile(req.ctx, v.photo).data; } catch { photo = null; } }
  pdf(res, `visitor-pass-${v.pass_code}`, await visitorPassPdf({ ...(await brand(req.ctx, v.facility_id)), v, photo, qr: await QRCode.toBuffer(v.pass_code, { margin: 1, width: 512 }) }));
});
api.get('/payments/:id/pdf', (req, res) => receiptPdf(req.ctx, req.params.id, res));
async function receiptPdf(ctx, id, res) {
  const d = resources.payments; if (!engine.access(d, ctx, 'view')) throw forbidden(); const p = hydrate(d, engine.find(ctx, d, id)); const rows = db.all('SELECT i.number, a.amount FROM allocations a JOIN invoices i ON i.id=a.invoice_id WHERE a.payment_id=?', p.id); const used = rows.reduce((s, r) => s + r.amount, 0);
  pdf(res, p.number, await letter({ ...(await brand(ctx, p.facility_id)), title: 'Receipt', meta: [['Receipt no.', p.number], ['Date', fmtDate(p.date)], ['Received from', p.resident_id__label ?? p.customer_name], ['Mode', p.mode.replace('_', ' ')], ...(p.reference ? [['Reference', p.reference]] : []), ...(p.status === 'bounced' ? [['Status', 'CHEQUE BOUNCED']] : [])], table: { cols: [{ label: 'Adjusted against', w: 0.7 }, { label: 'Amount', w: 0.3, right: true }], rows: [...rows.map((r) => [r.number, rs(r.amount)]), ...(p.amount > used ? [['Advance', rs(p.amount - used)]] : [])] }, totals: [['Amount received', rs(p.amount), true]] }));
}
api.get('/ledger/:id/pdf', async (req, res) => { const r = billable(req, req.params.id); const s = statement(r.id, req.query.from, req.query.to); pdf(res, `statement-${r.name}`, await letter({ ...(await brand(req.ctx, r.facility_id)), title: 'Statement of account', meta: [['Resident', r.name], ['Room', residentInfo(r.id).room], ['As on', fmtDate(today())]], table: { cols: [{ label: 'Date', w: 0.14 }, { label: 'Description', w: 0.44 }, { label: 'Debit', w: 0.14, right: true }, { label: 'Credit', w: 0.14, right: true }, { label: 'Balance', w: 0.14, right: true }], rows: s.rows.map((x) => [fmtDate(x.date), x.description, x.debit ? rs(x.debit) : '', x.credit ? rs(x.credit) : '', rs(x.balance)]) }, totals: [['Closing balance', rs(s.closing), true]], notes: 'A negative balance is an advance held for the resident.' })); });
api.get('/stays/:id/settlement.pdf', async (req, res) => { const d = resources.allotments; if (!engine.access(d, req.ctx, 'view')) throw forbidden(); const a = hydrate(d, engine.find(req.ctx, d, req.params.id)); const s = a.settlement; if (!s) throw notFound('This stay has no settlement yet'); pdf(res, `settlement-${a.id}`, await letter({ ...(await brand(req.ctx, a.facility_id)), title: 'Deposit settlement', meta: [['Resident', a.resident_id__label], ['Bed', a.bed_id__label], ['Stay', `${fmtDate(a.start_date)} to ${fmtDate(a.end_date)}`]], table: { cols: [{ label: 'Item', w: 0.7 }, { label: 'Amount', w: 0.3, right: true }], rows: [['Dues before check-out', rs(s.balance)], ['Fees not yet billed', rs(s.unbilled)], ...(s.electricity ? [['Electricity not yet billed', rs(s.electricity)]] : []), ...s.damages.map((x) => [`Damage: ${x.description}`, rs(x.amount)]), ['Unused fees returned', rs(-s.unused)], ...(s.rebate ? [['Rebate for skipped meals', rs(-s.rebate)]] : []), ['Security deposit', rs(-s.deposit)]] }, totals: [[s.net < 0 ? 'Refund to resident' : 'Amount to recover', rs(Math.abs(s.net)), true]] })); });

/* ---------- attendance ---------- */
const openCall = (ctx, id) => { const c = hydrate(resources.roll_calls, engine.find(ctx, resources.roll_calls, id)); if (c.status !== 'open') throw bad('This roll call is closed. Use a correction instead.'); return c; };
const modeOn = (ctx, facilityId, mode, text) => { if (!getSettings(ctx.vendorId, facilityId, 'attendance').modes.includes(mode)) throw bad(text); };
api.get('/attendance/sheet/:id', staffOnly, (req, res) => {
  need(req.ctx, 'attendance'); const call = engine.find(req.ctx, resources.roll_calls, req.params.id); const s = engine.scopeWhere(resources.residents, req.ctx);
  res.json({ call: hydrate(resources.roll_calls, call), rows: db.all(`SELECT t.id, t.name, t.photo, (SELECT ro.number||'-'||b.code FROM beds b JOIN rooms ro ON ro.id=b.room_id WHERE b.id=t.bed_id) room, a.status, a.mode, a.marked_at, a.id record_id FROM residents t LEFT JOIN attendance a ON a.resident_id=t.id AND a.roll_call_id=? WHERE ${s.sql} AND t.facility_id=? AND (t.status IN ('active','notice') OR a.id IS NOT NULL) ORDER BY room, t.name`, call.id, ...s.params, call.facility_id) });
});
api.post('/attendance/mark', staffOnly, (req, res) => {
  need(req.ctx, 'attendance', 'edit'); const call = openCall(req.ctx, req.body.roll_call_id); modeOn(req.ctx, call.facility_id, 'manual', 'Manual roll call is turned off for this facility'); const marks = Array.isArray(req.body.marks) ? req.body.marks.slice(0, 2000) : [];
  tx(() => { for (const m of marks) { if (!['present', 'late', 'absent', 'on_leave'].includes(m.status)) throw bad('Choose a valid status'); const r = engine.find(req.ctx, resources.residents, m.resident_id); if (r.facility_id !== call.facility_id) throw forbidden(); mark(req.ctx, call, r.id, m.status, 'manual'); } }); res.json({ ok: true, message: `Saved ${marks.length} residents` });
});
api.post('/attendance/scan', staffOnly, (req, res) => { need(req.ctx, 'attendance', 'edit'); const call = openCall(req.ctx, req.body.roll_call_id); modeOn(req.ctx, call.facility_id, 'qr', 'QR attendance is turned off for this facility'); const id = readResidentQr(String(req.body.code ?? '').trim()); if (!id) throw bad('This is not a resident QR code'); const r = engine.find(req.ctx, resources.residents, id); if (r.facility_id !== call.facility_id) throw bad(`${r.name} stays in another facility`); const status = tx(() => mark(req.ctx, call, id, 'present', 'qr')); res.json({ message: `${r.name} marked ${status}`, status, resident_id: id }); });
/** How far the resident's phone is from their hostel, in metres. Throws when it is unknown or outside the geofence. */
function nearHostel(r, s, body, doing) {
  const lat = Number(body.lat); const lng = Number(body.lng); if (body.lat == null || !Number.isFinite(lat) || !Number.isFinite(lng)) throw bad(`Allow location access to ${doing}`);
  const fa = db.get('SELECT latitude, longitude FROM facilities WHERE id=?', r.facility_id); if (fa.latitude == null || fa.longitude == null) throw bad('Your hostel has not set its location yet. Ask the warden or guard to record you.');
  const m = distance({ lat, lng }, { lat: fa.latitude, lng: fa.longitude }); if (m > s.geofence_m) throw bad(`You are ${m} m away. Do this at the hostel (within ${s.geofence_m} m).`); return m;
}
/** Where the resident is by the gate record: their last entry, and whether they are inside. */
const gateState = (residentId) => { const g = db.get('SELECT direction, at FROM gate_logs WHERE resident_id=? ORDER BY id DESC LIMIT 1', residentId); return { inside: g?.direction !== 'out', since: g?.at ?? null }; };
/** The resident checks themselves in or out at the gate after a server-side face check, from inside the geofence. */
api.post('/gate/self', clientOnly, (req, res) => {
  if (req.ctx.portal !== 'resident') throw forbidden(); const r = residentInfo(req.ctx.user.resident_id); const s = getSettings(req.ctx.vendorId, r.facility_id, 'attendance');
  if (!s.face_check) throw bad('Face check-in is not turned on for your hostel'); if (!['active', 'notice'].includes(r.status)) throw bad('Only checked-in residents can do this');
  const next = gateState(r.id).inside ? 'out' : 'in'; if (req.body.direction && req.body.direction !== next) throw bad(next === 'in' ? 'You are already checked out. Check in instead.' : 'You are already checked in. Check out instead.');
  nearHostel(r, s, req.body, next === 'in' ? 'check in' : 'check out');
  const out = tx(() => { useVerification(req.ctx, r.id, req.body.verification_id, null); return logResident(req.ctx, r.id, next, 'face'); });
  res.json({ ...out, direction: next, message: next === 'in' ? (out.late ? 'Checked in after gate closing. The warden has been told.' : 'Welcome back. You are checked in.') : out.message.includes('leave') ? 'Checked out on your approved leave' : 'You are checked out. Stay safe.' });
});
api.post('/attendance/check-in', clientOnly, (req, res) => {
  if (req.ctx.portal !== 'resident') throw forbidden(); const r = residentInfo(req.ctx.user.resident_id); const s = getSettings(req.ctx.vendorId, r.facility_id, 'attendance'); if (!s.modes.includes('app')) throw bad('App check-in is turned off for your hostel');
  if (!['active', 'notice'].includes(r.status)) throw bad('Only checked-in residents can do this'); const call = db.get("SELECT * FROM roll_calls WHERE facility_id=? AND status='open' ORDER BY id DESC LIMIT 1", r.facility_id); if (!call) throw bad('No roll call is open right now'); if ((s.face_check || s.selfie) && faceDevice(r.facility_id)) throw bad('Scan your face at the hostel’s face device to be marked present'); const m = nearHostel(r, s, req.body, 'check in');
  // With face check on, the server must have verified the resident's face moments ago; that replaces the selfie.
  if (s.face_check) { const status = tx(() => { useVerification(req.ctx, r.id, req.body.verification_id, call.id); return mark(req.ctx, call, r.id, 'present', 'face', { distance: m }); }); return res.json({ message: `Face verified. You are marked ${status}`, status }); }
  if (s.selfie && !db.get('SELECT 1 x FROM files WHERE id=? AND uploaded_by=?', String(req.body.selfie ?? ''), req.ctx.user.id)) throw bad('Take a selfie to check in'); const status = tx(() => mark(req.ctx, call, r.id, 'present', 'app', { selfie: req.body.selfie ?? null, distance: m })); res.json({ message: `You are marked ${status}`, status });
});
function monthGrid(req) {
  const month = String(req.query.month ?? today().slice(0, 7)); if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw bad('Choose a month'); if (!isClient(req.ctx)) need(req.ctx, 'attendance'); const s = engine.scopeWhere(resources.residents, req.ctx, { active: true }); const room = Number(req.query.room_id) || null;
  const people = db.all(`SELECT t.id, t.name, (SELECT ro.number||'-'||b.code FROM beds b JOIN rooms ro ON ro.id=b.room_id WHERE b.id=t.bed_id) room FROM residents t WHERE ${s.sql} AND (t.status IN ('active','notice') OR EXISTS (SELECT 1 FROM attendance WHERE resident_id=t.id AND date LIKE ?)) AND (? IS NULL OR t.bed_id IN (SELECT id FROM beds WHERE room_id=?)) ORDER BY room NULLS LAST, t.name LIMIT 5000`, ...s.params, `${month}%`, room, room); const rows = db.all(`SELECT resident_id, date, status FROM attendance WHERE date LIKE ? AND resident_id ${IN} ORDER BY id`, `${month}%`, JSON.stringify(people.map((p) => p.id))); const by = {}; const worst = ['present', 'late', 'on_leave', 'absent'];
  for (const r of rows) { const o = (by[r.resident_id] ??= {}); const d = Number(r.date.slice(8)); if (!o[d] || worst.indexOf(r.status) > worst.indexOf(o[d])) o[d] = r.status; } return { month, days: Number(addDays(addMonths(`${month}-01`, 1), -1).slice(8)), rows: people.map((p) => ({ ...p, days: by[p.id] ?? {} })) };
}
api.get('/attendance/month', (req, res) => res.json(monthGrid(req)));
api.get('/attendance/month/export', staffOnly, async (req, res) => {
  need(req.ctx, 'attendance', 'export'); const g = monthGrid(req); const L = { present: 'P', late: 'L', absent: 'A', on_leave: 'V' }; const days = Array.from({ length: g.days }, (_, i) => i + 1);
  const cols = [{ key: 'name', label: 'Resident', type: 'text' }, { key: 'room', label: 'Room', type: 'text' }, ...days.map((n) => ({ key: `d${n}`, label: String(n), type: 'text' })), ...Object.entries(L).map(([key, label]) => ({ key, label, type: 'number' }))];
  const rows = g.rows.map((r) => ({ name: r.name, room: r.room ?? '', ...Object.fromEntries(days.map((n) => [`d${n}`, L[r.days[n]] ?? ''])), ...Object.fromEntries(Object.keys(L).map((k) => [k, Object.values(r.days).filter((x) => x === k).length])) }));
  audit(req.ctx, 'export', 'attendance month', null, null, { month: g.month, rows: rows.length }); download(res, `attendance-${g.month}`, await render(String(req.query.format ?? 'xlsx'), `Attendance ${g.month}`, 'P present, L late, A absent, V on leave', cols, rows));
});
/**
 * One device for roll calls and the gate. While a roll call is open, a resident's first scan marks them present, and checks them in
 * if they were out. Any other scan checks them out, or back in. A second scan within a minute changes nothing. `scan` identifies the
 * scan, so one that is sent twice counts once.
 */
/** Newest scan per resident that changed nothing, so the resident can be told why. */
const unsaved = new Map();
function deviceVisit(ctx, d, residentId, scanId) {
  const key = scanId ? `device:${d.id}:${residentId}:${String(scanId).slice(0, 60)}` : null; const prev = key && db.val('SELECT result FROM synced WHERE client_id=?', key); if (prev) return JSON.parse(prev);
  const done = (status) => { if (key) db.insert('synced', { client_id: key, result: { status }, at: nowIso() }); return { status }; };
  const { inside, since } = gateState(residentId); const marked = db.val("SELECT MAX(marked_at) FROM attendance WHERE resident_id=? AND mode='device'", residentId); const recent = addMinutes(nowIso(), -1); if ((since ?? '') > recent || (marked ?? '') > recent) { unsaved.set(residentId, { result: 'already recorded', at: nowIso() }); return done('already recorded'); }
  const call = getSettings(ctx.vendorId, d.facility_id, 'attendance').modes.includes('device') && db.get("SELECT * FROM roll_calls WHERE facility_id=? AND status='open' ORDER BY id DESC LIMIT 1", d.facility_id);
  if (call && !db.get("SELECT 1 x FROM attendance WHERE roll_call_id=? AND resident_id=? AND status IN ('present','late')", call.id, residentId)) { if (!inside) logResident(ctx, residentId, 'in', 'device'); return done(mark(ctx, call, residentId, 'present', 'device')); }
  logResident(ctx, residentId, inside ? 'out' : 'in', 'device'); return done(inside ? 'checked out' : 'checked in');
}
function devicePunch(req) {
  const key = String(req.get('x-api-key') ?? ''); auth.rateLimit(`device:${req.ip}`, 600, 1); const d = key && db.get("SELECT * FROM devices WHERE api_key=? AND status='active'", sha(key)); if (!d) throw new AppError(401, 'Unknown device'); const r = db.get("SELECT id FROM residents WHERE facility_id=? AND status IN ('active','notice') AND (id=? OR phone=?)", d.facility_id, Number(req.body?.resident_id) || 0, String(req.body?.phone ?? '')); if (!r) throw notFound('Resident not found');
  const ctx = { system: true, portal: 'staff', owner: true, user: { id: null, name: `Device: ${d.name}` }, vendorId: d.vendor_id, facilityIds: [d.facility_id], active: [d.facility_id], perms: {}, level: 0, limit: null };
  const save = () => tx(() => { db.update('devices', d.id, { last_seen: nowIso() }); if (d.purpose === 'both') return deviceVisit(ctx, d, r.id, req.body.scan); if (d.purpose === 'gate') return logResident(ctx, r.id, req.body.direction, 'device'); modeOn(ctx, d.facility_id, 'device', 'Device attendance is turned off'); const call = db.get("SELECT * FROM roll_calls WHERE facility_id=? AND status='open' ORDER BY id DESC LIMIT 1", d.facility_id); if (!call) throw bad('No roll call is open'); return { status: mark(ctx, call, r.id, 'present', 'device') }; });
  let out; try { out = save(); } catch (e) { if (e instanceof AppError) unsaved.set(r.id, { result: 'error', message: e.message, at: nowIso() }); throw e; }
  // Open screens reload within seconds, as they do for every other saved change.
  try { bumpLive(d.vendor_id); } catch (e) { console.error('Live update counter', e.message); } return out;
}

/* ---------- gate console ---------- */
/** The gate's face devices and today's newest scans at them, with who it was. */
api.get('/gate/devices', staffOnly, (req, res) => {
  const c = req.ctx; if (!can(c, 'visitors', 'edit') && !can(c, 'leave', 'edit')) throw forbidden(); need(c, 'attendance');
  const devices = db.all(`SELECT d.id, d.name, d.api_key, f.name facility FROM devices d JOIN facilities f ON f.id=d.facility_id WHERE d.vendor_id=? AND d.facility_id ${IN} AND d.status='active' AND d.purpose IN ('gate','both') AND d.api_key IS NOT NULL ORDER BY d.id`, c.vendorId, JSON.stringify(c.active)).map((d) => ({ id: d.id, name: d.name, facility: d.facility, state: deviceState(d) }));
  if (!devices.length) return res.json({ devices, scans: [] });
  const s = engine.scopeWhere(resources.residents, c, { active: true }); const from = at(today(), '00:00').toISOString(); const LIMIT = 4;
  const saved = (table, when, what, mode) => db.all(`SELECT x.resident_id, x.${when} at, x.${what} said FROM ${table} x JOIN residents t ON t.id=x.resident_id WHERE ${s.sql} AND x.${mode}='device' AND x.${when}>=? ORDER BY x.${when} DESC LIMIT ${LIMIT * 2}`, ...s.params, from);
  const moves = saved('gate_logs', 'at', 'direction', 'method'); const marks = saved('attendance', 'marked_at', 'status', 'mode'); const near = (a, b) => a.resident_id === b.resident_id && Math.abs(new Date(a.at) - new Date(b.at)) < 3000; const word = (m) => `Checked ${m.said}`;
  // One scan can both mark a roll call and check the person in.
  const rows = [...marks.map((m) => ({ ...m, result: `Marked ${m.said}${moves.some((g) => near(g, m)) ? ', checked in' : ''}`, tone: 'good' })), ...moves.filter((g) => !marks.some((m) => near(g, m))).map((g) => ({ ...g, result: word(g), tone: 'good' })),
    ...[...unsaved].map(([id, u]) => ({ resident_id: id, at: u.at, result: u.result === 'error' ? `Not saved: ${u.message}` : 'Already scanned a moment ago', tone: u.result === 'error' ? 'bad' : 'warn' })),
    ...(devices.some((d) => d.state !== 'unknown') ? unlinkedScans().map((u) => ({ ...u, result: 'Not linked to a resident', tone: 'plain' })) : [])].filter((x) => x.at >= from).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const people = new Map(db.all(`SELECT t.id, t.name, t.photo, (SELECT ro.number||'-'||b.code FROM beds b JOIN rooms ro ON ro.id=b.room_id WHERE b.id=t.bed_id) room FROM residents t WHERE ${s.sql} AND t.id ${IN}`, ...s.params, JSON.stringify([...new Set(rows.map((x) => x.resident_id).filter(Boolean))])).map((p) => [p.id, p]));
  res.json({ devices, scans: rows.filter((x) => x.user || people.has(x.resident_id)).slice(0, LIMIT).map((x) => { const p = people.get(x.resident_id); return { id: `${x.resident_id ?? `u${x.user}`}-${x.at}`, user: x.user ?? null, name: p?.name ?? null, photo: p?.photo ?? null, room: p?.room ?? null, result: x.result, tone: x.tone, at: x.at }; }) });
});
/** What the gate allows right now, per facility in view: gate hours, visiting hours and breaks. The app hides what is closed. */
api.get('/gate/now', staffOnly, (req, res) => res.json(Object.fromEntries(req.ctx.active.map((id) => {
  const v = getSettings(req.ctx.vendorId, id, 'visitors'); const t = timeOf(clock.now()); const gate = gateHours(req.ctx.vendorId, id);
  return [id, { gate, visiting: { from: v.from, to: v.to, open: !gate.shut && t >= v.from && t <= v.to }, breaks: breakWindow(req.ctx.vendorId, id) }];
}))));
api.post('/gate/scan', staffOnly, (req, res) => { const c = req.ctx; if (!can(c, 'visitors', 'edit') && !can(c, 'leave', 'edit')) throw forbidden(); const s = scan(c, req.body.code); if (s.kind === 'resident') { need(c, 'attendance', 'edit'); return res.json(s); } const d = resources[s.kind]; return res.json({ ...s, title: d.title, record: engine.read(c, d, s.id) }); });
api.post('/gate/log', staffOnly, (req, res) => { need(req.ctx, 'attendance', 'edit'); res.json(tx(() => logResident(req.ctx, Number(req.body.resident_id), req.body.direction))); });
/** Replays entries saved while the gate app was offline. Each entry runs once, at the time it was recorded (NFR-07). */
api.post('/gate/sync', staffOnly, (req, res) => {
  const c = req.ctx; const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 200) : []; const out = [];
  for (const i of items) {
    const key = `${c.user.id}:${String(i.id).slice(0, 60)}`; const prev = db.val('SELECT result FROM synced WHERE client_id=?', key); if (prev) { out.push({ id: i.id, ...JSON.parse(prev) }); continue; } const when = new Date(i.at); const ok = !Number.isNaN(when.getTime()) && when <= clock.now() && clock.now() - when < 2 * 864e5;
    const run = () => tx(() => { let r; if (i.op === 'create' && ['visitors', 'parcels'].includes(i.resource)) r = { record: engine.create(c, resources[i.resource], i.data).id }; else if (i.op === 'action' && ['visitors', 'leaves'].includes(i.resource)) r = engine.act(c, resources[i.resource], i.record, i.action, i.data); else if (i.op === 'scan') { const s = scan(c, i.code); if (s.kind === 'resident') { need(c, 'attendance', 'edit'); r = logResident(c, s.id, ['in', 'out'].includes(i.direction) ? i.direction : s.next); } else { const row = engine.read(c, resources[s.kind], s.id); const a = ['check_in', 'check_out', 'mark_out', 'mark_in'].find((x) => row._actions.includes(x)); if (!a || s.kind === 'guest_bookings') throw bad('This pass cannot be used in its current status'); r = engine.act(c, resources[s.kind], s.id, a, {}); } } else throw bad('Unknown entry'); const result = { ok: true, message: r.message ?? 'Saved' }; db.insert('synced', { client_id: key, result, at: nowIso() }); return result; });
    try { out.push({ id: i.id, ...(ok ? clock.during(when, run) : run()) }); } catch (e) { if (!(e instanceof AppError)) throw e; out.push({ id: i.id, ok: false, message: e.fields ? Object.values(e.fields).join('; ') : e.message }); }
  }
  res.json({ results: out });
});

/* ---------- live updates ---------- */
/**
 * A short version string that changes whenever something this person can see may have changed: the newest audit entry
 * in their facilities, and their newest notification. Screens poll it every few seconds and reload only when it moves.
 */
api.get('/changes', (req, res) => {
  const c = req.ctx; const ids = JSON.stringify(c.facilityIds ?? []);
  // One query: every open screen asks this every few seconds. The platform team can rename or rebrand a vendor, which
  // is audited without the vendor's id, so the vendor row is watched too.
  const r = db.get(`SELECT ${c.vendorId ? `(SELECT MAX(at) FROM audit_log WHERE vendor_id=? AND (facility_id IS NULL OR facility_id ${IN}))` : '(SELECT MAX(at) FROM audit_log)'} AS at,
    (SELECT MAX(id) FROM notifications WHERE user_id=?) AS note, (SELECT updated_at FROM vendors WHERE id=?) AS brand,
    (SELECT string_agg(vendor_id::text || ':' || v::text, ',' ORDER BY vendor_id) FROM live_versions WHERE vendor_id IN (?, 0)) AS saved,
    GREATEST((SELECT updated_at FROM users WHERE id=?), (SELECT updated_at FROM roles WHERE id=?), (SELECT p.updated_at FROM vendors v JOIN plans p ON p.id=v.plan_id WHERE v.id=?),
      (SELECT MAX(updated_at) FROM facilities WHERE vendor_id=?), (SELECT MAX(updated_at) FROM residents WHERE id ${IN}), (SELECT MAX(updated_at) FROM allotments WHERE resident_id ${IN})) AS me`,
  ...(c.vendorId ? [c.vendorId, ids] : []), c.user.id, c.vendorId ?? 0, c.vendorId ?? 0, c.user.id, c.roleId ?? 0, c.vendorId ?? 0, c.vendorId ?? 0, JSON.stringify(c.residentIds), JSON.stringify(c.residentIds));
  // `me` moves only when what /me shows may have changed (the login, role, plan, facilities, the resident and their
  // room), so open apps reload the account only then, and not on every change in the hostel.
  res.set('Cache-Control', 'no-store').json({ v: `${r.at ?? ''}|${r.note ?? 0}|${r.brand ?? ''}|${r.saved ?? ''}`, me: `${r.brand ?? ''}|${r.me ?? ''}` });
});

/* ---------- resident and parent portal ---------- */
const own = (req) => { const id = Number(req.query.resident_id ?? req.body?.resident_id) || req.ctx.residentIds[0]; if (!req.ctx.residentIds.includes(id)) throw forbidden(); return residentInfo(id); };
const gateDevices = (r) => db.all("SELECT id, name, api_key FROM devices WHERE facility_id=? AND status='active' AND purpose IN ('gate','both') AND api_key IS NOT NULL ORDER BY id", r.facility_id).map((d) => ({ id: d.id, name: d.name, state: deviceState(d, r.id) }));
/** The resident's newest scan at a device. Scans that saved nothing (repeated or refused) are known only to the server that received them. */
function lastScan(id) {
  const g = db.get("SELECT direction, at FROM gate_logs WHERE resident_id=? AND method='device' ORDER BY id DESC LIMIT 1", id); const a = db.get("SELECT a.status result, a.marked_at at, c.name call FROM attendance a JOIN roll_calls c ON c.id=a.roll_call_id WHERE a.resident_id=? AND a.mode='device' ORDER BY a.marked_at DESC LIMIT 1", id);
  const s = [unsaved.get(id), a, g && { result: `checked ${g.direction}`, at: g.at }].filter(Boolean).sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0))[0]; return s ? { ...s, age: Math.round((clock.now() - new Date(s.at)) / 1000) } : null;
}
// Small, because the app asks for it every few seconds while a resident stands at the device.
api.get('/my/scan', clientOnly, (req, res) => { const r = own(req); res.json({ inside: gateState(r.id).inside, devices: gateDevices(r), scan: lastScan(r.id) }); });
api.get('/my/home', clientOnly, (req, res) => {
  const r = own(req); const stay = db.get("SELECT id, start_date, expected_exit, agreement_at, notice_date FROM allotments WHERE resident_id=? AND status='active'", r.id); const next = db.get("SELECT date, due_date, number FROM invoices WHERE resident_id=? AND status IN ('unpaid','partial') ORDER BY due_date LIMIT 1", r.id); const call = db.get("SELECT c.id, c.name, a.status FROM roll_calls c LEFT JOIN attendance a ON a.roll_call_id=c.id AND a.resident_id=? WHERE c.facility_id=? AND c.status='open' ORDER BY c.id DESC LIMIT 1", r.id, r.facility_id); const s = getSettings(req.ctx.vendorId, r.facility_id, 'attendance');
  res.json({ resident: r, facility: db.get('SELECT id, name, contact_phone, address, city FROM facilities WHERE id=?', r.facility_id), balance: balanceOf(r.id), advance: advanceOf(r.id), next_due: next ?? null, stay: stay ?? null, roll_call: call ?? null, checkin: { app: s.modes.includes('app'), selfie: s.selfie, face: Boolean(s.face_check), face_registered: Boolean(faceProfileOf(r.id)), devices: gateDevices(r) }, gate: ['active', 'notice'].includes(r.status) ? gateState(r.id) : null, qr: req.ctx.portal === 'resident' ? residentQr(r.id) : null, rules: getSettings(req.ctx.vendorId, r.facility_id, 'general').rules_text, surveys: req.ctx.portal === 'resident' ? mySurveys(req.ctx).length : 0, menu: menuFor(req.ctx.vendorId, r.facility_id, today()),
    counts: { parcels: db.val("SELECT COUNT(*) FROM parcels WHERE resident_id=? AND status='waiting'", r.id), visitors: db.val("SELECT COUNT(*) FROM visitors WHERE resident_id=? AND status='waiting'", r.id), complaints: db.val("SELECT COUNT(*) FROM complaints WHERE resident_id=? AND status NOT IN ('closed','merged')", r.id), leaves: db.val("SELECT COUNT(*) FROM leaves WHERE resident_id=? AND status='pending_parent'", r.id), notices: db.val('SELECT COUNT(*) FROM notice_receipts WHERE user_id=? AND read_at IS NULL', req.ctx.user.id) } });
});
api.post('/my/rules-otp', clientOnly, (req, res) => { auth.rateLimit(`rules:${req.ctx.user.id}`, 5, 15); const code = tx(() => requestRulesOtp(req.ctx, Number(req.body.stay_id))); res.json({ ok: true, ...(config.showOtp ? { dev_code: code } : {}) }); });
api.get('/my/visit-rules', clientOnly, (req, res) => res.json(getSettings(req.ctx.vendorId, own(req).facility_id, 'visitors')));
api.get('/my/surveys', clientOnly, (req, res) => res.json(mySurveys(req.ctx)));
api.post('/my/surveys/:id', clientOnly, (req, res) => { tx(() => answerSurvey(req.ctx, req.params.id, req.body.context, req.body.answers)); res.json({ ok: true, message: 'Thank you for your feedback' }); });
api.get('/notices/mine', (req, res) => res.json(myNotices(req.ctx)));
api.post('/notices/:id/accept', (req, res) => { tx(() => acceptNotice(req.ctx, req.params.id)); res.json({ ok: true, message: 'Thank you' }); });
api.post('/notices/:id/read', (req, res) => { readNotice(req.ctx, req.params.id); res.json({ ok: true }); });
api.get('/notices/:id/receipts', staffOnly, (req, res) => { const n = engine.read(req.ctx, resources.notices, req.params.id); res.json(noticeReceipts(n.id)); });
api.get('/surveys/:id/results', staffOnly, (req, res) => res.json(surveyResults(req.ctx, engine.read(req.ctx, resources.surveys, req.params.id))));
const isDate = (d) => { if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw bad('Choose a valid date'); return d; };
const facilityOf = (req) => (isClient(req.ctx) ? own(req).facility_id : req.ctx.active.length === 1 ? req.ctx.active[0] : (() => { throw bad('Select one facility in the header'); })());
api.get('/menu', (req, res) => { if (!isClient(req.ctx)) need(req.ctx, 'food'); const start = isDate(String(req.query.from ?? today())); const id = facilityOf(req); res.json(Array.from({ length: 7 }, (_, i) => { const date = addDays(start, i); return { date, meals: menuFor(req.ctx.vendorId, id, date) }; })); });
api.get('/menu/headcount', staffOnly, (req, res) => { need(req.ctx, 'food'); res.json(headcount(req.ctx, facilityOf(req), isDate(String(req.query.date ?? today())))); });
api.get('/amenities/:id/slots', (req, res) => { if (!isClient(req.ctx)) need(req.ctx, 'amenities'); const a = engine.find(req.ctx, resources.amenities, req.params.id); res.json(a.status === 'open' ? slots(a, isDate(String(req.query.date ?? today())), isClient(req.ctx) ? own(req).id : null) : []); });
api.get('/guest-rooms/free', (req, res) => { if (!isClient(req.ctx)) need(req.ctx, 'guesthouse'); const from = isDate(String(req.query.from)); const to = isDate(String(req.query.to)); if (to <= from) throw bad('Departure must be after arrival'); const { rows } = engine.list(req.ctx, resources.guest_rooms, { f_status: 'active', size: 200 }); res.json(rows.map((r) => ({ ...r, free: guestRoomFree(r.id, from, to) }))); });

/* ---------- platform owner ---------- */
api.get('/platform/summary', (req, res) => { needPlatform(req.ctx, 'customers'); res.json({ ...platformOverview(), jobs: platformCan(req.ctx, 'system') ? db.all('SELECT * FROM job_runs ORDER BY job') : null }); });
api.get('/platform/roles', (req, res) => { if (req.ctx.portal !== 'platform') throw forbidden(); res.json(Object.entries(PLATFORM_ROLES).map(([value, r]) => ({ value, label: r.label, about: r.about, can: r.can }))); });
api.get('/platform/team', (req, res) => { needPlatform(req.ctx, 'team'); res.json(teamList()); });
api.post('/platform/team', (req, res) => { needPlatform(req.ctx, 'team'); res.status(201).json(tx(() => addTeamMember(req.ctx, req.body))); });
api.patch('/platform/team/:id', (req, res) => { needPlatform(req.ctx, 'team'); res.json(tx(() => changeTeamMember(req.ctx, req.params.id, req.body ?? {}))); });
api.get('/platform/activity', (req, res) => { needPlatform(req.ctx, 'activity'); res.json(platformActivity(req.query)); });
api.post('/platform/support/:id', (req, res) => { needPlatform(req.ctx, 'support'); const v = db.get('SELECT id, name FROM vendors WHERE id=?', Number(req.params.id)); if (!v) throw notFound(); const reason = String(req.body.reason ?? '').trim(); if (reason.length < 5) throw fieldError('reason', 'Explain why access is needed'); tx(() => { db.run('UPDATE sessions SET vendor_override=? WHERE token=?', v.id, req.session.token); audit({ ...req.ctx, vendorId: v.id }, 'support access started', 'vendors', v.id, null, { reason }); }); res.json({ ok: true }); });
api.delete('/platform/support', (req, res) => { if (!req.ctx.support) throw forbidden(); audit(req.ctx, 'support access ended', 'vendors', req.ctx.vendorId); db.run('UPDATE sessions SET vendor_override=NULL WHERE token=?', req.session.token); res.json({ ok: true }); });

/* ---------- errors and static files ---------- */
api.use((req, res, next) => next(notFound('Not found')));
app.use('/api', api);
const dist = path.join(config.root, 'frontend/dist');
if (fs.existsSync(dist)) { app.use(express.static(dist, { maxAge: '1h', setHeaders: (res, file) => { if (file.endsWith('.html') || file.endsWith('sw.js')) res.set('Cache-Control', 'no-cache'); } })); app.get('/{*any}', (req, res) => res.sendFile(path.join(dist, 'index.html'))); }
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err instanceof AppError) return res.status(err.status).json({ error: err.message, fields: err.fields });
  // Database refusals that did not pass through the engine get the same answers as those that did.
  if (['HM400', '23505', '23503'].includes(err.code)) { const e = engine.translate(err); return res.status(e.status).json({ error: e.message, fields: e.fields }); }
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'This file is too large (25 MB at most)' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'The request was not valid' });
  console.error(`${req.method} ${req.path}`, err);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
});
// Vercel starts the app from this file and needs it as the default export.
export default app;
