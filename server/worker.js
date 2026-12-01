/**
 * ============================================================================
 *  GIG Booking Hub — the server, on Cloudflare (free plan)
 *
 *  A Cloudflare Worker (this file) with:
 *    • D1  (binding "DB")    — the data: classes, timetable, bookings, customers, passes, sign-ins
 *    • R2  (binding "FILES") — the photos on the booking page (the cover, one per class or service)
 *
 *  The booking rules live once in ../js/booking/engine.js (wrangler bundles it in), shared with the
 *  in-browser demo. Tables are made automatically on the first request.
 *
 *  Routes:
 *    POST /api                 every action  ({ action, token, …args } → { ok, data })
 *    PUT  /upload/<ticket>     a photo (owners; shrunk in the browser first)
 *    GET  /f/<key>             a photo for the booking page
 *
 *  Who's who:
 *    • Customers  — the booking page (book.html#<booking link key>) and their own booking (book.html#m=<key>).
 *    • The team   — sign in with their name + a 6-digit passcode. They join with the join link and
 *                   wait for an owner's approval. They run the day: check-ins, bookings, customers, passes.
 *    • Owners     — sign in with email + password. They also change the setup and who can sign in.
 *
 *  Setup and deploy: see README.md.
 * ============================================================================
 */

import { createBookingEngine, BookingError } from '../js/booking/engine.js';
import { fmtDay as bkDay, fmtTime as bkTime } from '../js/booking/rules.js';

const TOKEN_DAYS = 30;           // how long a sign-in lasts
const PBKDF2_ROUNDS = 20000;     // password hashing strength (kept modest for the free plan's CPU limit)
const SCHEMA_V = '1';            // bump when SCHEMA changes so new columns get added
const PHOTO_MAX = 10e6;          // biggest photo upload (they're shrunk to ~200 KB in the browser first)
const PHOTO_COUNT_MAX = 300;     // most photos kept at once (one cover + one per class/service, so plenty)

// ── Data model ──────────────────────────────────────────────────────────────
const SCHEMA = {
  // Owners: email + password. session_v goes up when the password changes, which signs out old sessions.
  owners:       { cols: ['id', 'email', 'name', 'pass_hash', 'pass_salt', 'session_v', 'created_at'], num: ['session_v'] },
  // The team: name + 6-digit passcode. status 'pending' until an owner approves; is_active = can sign in.
  // session_key changes when their passcode is reset, which signs them out everywhere.
  staff:        { cols: ['id', 'name', 'login_name', 'pass_hash', 'pass_salt', 'status', 'is_active', 'session_key',
                         'requested_at', 'last_used_at', 'created_at'], bool: ['is_active'] },
  // Phones and computers that get a notification for new online bookings (even with the app closed).
  push_subs:    { cols: ['id', 'endpoint', 'p256dh', 'auth', 'who', 'device', 'access', 'ref', 'key_hash', 'created_at'] },
  // Classes and appointment services customers can book; staff = ids from the booking team (settings).
  bk_services:  { cols: ['id', 'kind', 'name', 'description', 'duration_min', 'price', 'capacity', 'max_people', 'buffer_min', 'staff', 'color',
                         'photo', 'is_active', 'sort_order', 'created_at', 'updated_at'],
                  num: ['duration_min', 'price', 'capacity', 'max_people', 'buffer_min', 'sort_order'], arr: ['staff'], bool: ['is_active'] },
  // The class timetable: one row per class (repeat_id ties a weekly series together).
  bk_sessions:  { cols: ['id', 'service_id', 'date', 'start', 'duration_min', 'staff_id', 'capacity', 'location', 'status', 'repeat_id', 'note',
                         'created_at', 'updated_at'], num: ['duration_min', 'capacity'] },
  bk_bookings:  { cols: ['id', 'booking_no', 'kind', 'service_id', 'service_name', 'session_id', 'staff_id', 'staff_name', 'date', 'start', 'finish',
                         'people', 'price', 'location', 'customer_id', 'customer_name', 'phone', 'email', 'notes', 'internal_notes', 'status', 'paid',
                         'pay_method', 'pass_id', 'manage_key', 'source', 'created_by', 'reminded_at', 'history', 'created_at', 'updated_at'],
                  num: ['people', 'price'], bool: ['paid'], json: ['history'] },
  bk_customers: { cols: ['id', 'name', 'phone', 'email', 'notes', 'created_at', 'updated_at'] },
  // Packages / memberships a customer bought: credits (empty = unlimited) used by their bookings.
  bk_passes:    { cols: ['id', 'customer_id', 'name', 'credits', 'used', 'expires_on', 'price', 'for_kind', 'note', 'status', 'created_by',
                         'created_at', 'updated_at'], num: ['credits', 'used', 'price'] },
};

const DEFAULTS = {
  owners:       { session_v: 0 },
  staff:        { is_active: true, status: 'pending' },
  push_subs:    {},
  bk_services:  { is_active: true, staff: [] },
  bk_sessions:  { status: 'scheduled' },
  bk_bookings:  { people: 1, paid: false, history: [] },
  bk_customers: {},
  bk_passes:    { used: 0, status: 'active' },
};

const INDEXES = [
  'CREATE UNIQUE INDEX IF NOT EXISTS owners_email ON owners (email)',
  'CREATE UNIQUE INDEX IF NOT EXISTS staff_login ON staff (login_name)',
  'CREATE UNIQUE INDEX IF NOT EXISTS push_subs_endpoint ON push_subs (endpoint)',
  'CREATE INDEX IF NOT EXISTS bk_sessions_date ON bk_sessions (date)',
  'CREATE INDEX IF NOT EXISTS bk_bookings_date ON bk_bookings (date)',
  'CREATE INDEX IF NOT EXISTS bk_bookings_session ON bk_bookings (session_id)',
  'CREATE INDEX IF NOT EXISTS bk_bookings_customer ON bk_bookings (customer_id)',
  'CREATE UNIQUE INDEX IF NOT EXISTS bk_bookings_manage ON bk_bookings (manage_key)',
  'CREATE INDEX IF NOT EXISTS bk_customers_phone ON bk_customers (phone)',
];

// Photos live under booking/ in R2.
const FOLDER = 'booking/';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Range',
  'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Disposition, ETag, Accept-Ranges',
  'Access-Control-Max-Age': '86400',
};

// Bindings are the same for every request in this isolate, so keep them handy.
let DB, FILES, ENV, SELF;

// ════════════════════════════════════════════════════════════════════════════
//  Entry point
// ════════════════════════════════════════════════════════════════════════════
export default {
  async fetch(request, env, ctx) {
    DB = env.DB; FILES = env.FILES; ENV = env;
    const url = new URL(request.url);
    SELF = url.origin;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      if (!DB || !FILES) throw new AppError('The Worker is missing its D1 (DB) or R2 (FILES) binding — see README.md.');
      if (url.pathname.startsWith('/f/') && (request.method === 'GET' || request.method === 'HEAD')) return await serveFile(request, url);
      await ensureSetup();
      if (url.pathname === '/api' && request.method === 'POST') {
        let req;
        try { req = JSON.parse(await request.text() || '{}'); } catch { throw new AppError('Bad request.'); }
        req._ip = request.headers.get('CF-Connecting-IP') || 'local';
        return json({ ok: true, data: await route(req, ctx) });
      }
      if (url.pathname.startsWith('/upload/') && request.method === 'PUT') return json({ ok: true, data: await handleUpload(request, url) });
      if (url.pathname === '/' || url.pathname === '/api') {
        return json({ ok: true, data: { app: 'GIG Booking Hub', message: 'The GIG Booking Hub server is running. Paste this address into config.js (API_URL).' } });
      }
      return json({ ok: false, error: 'Not found.' }, 404);
    } catch (err) {
      if (!(err instanceof AppError)) console.error(err && err.stack || err);
      return json({ ok: false, error: err instanceof AppError ? err.message : 'Something went wrong on the server. Please try again.', code: err.code || null });
    }
  },
};

class AppError extends Error {
  constructor(message, code) { super(message); this.code = code || null; }
}
const fail = (message, code) => { throw new AppError(message, code); };

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });
}

const nowIso = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const newKey = () => uuid().replace(/-/g, '') + uuid().replace(/-/g, '').slice(0, 8);

// ════════════════════════════════════════════════════════════════════════════
//  Router
// ════════════════════════════════════════════════════════════════════════════
async function route(req, ctx) {
  const a = String(req.action || '');

  // ── No sign-in needed ──
  if (a === 'status') return { needsSetup: (await count('owners')) === 0 };
  if (a === 'setupOwner') return setupOwner(req);
  if (a === 'login') return login(req);
  if (a === 'passcodeLogin') return passcodeLogin(req);
  if (a === 'joinInfo') return joinInfo(req.joinKey);
  if (a === 'joinRequest') return joinRequest(req, ctx);

  const engine = bookingEngine();
  try {
    // ── Customers: the booking page and their own booking ──
    if (engine.isPublic(a)) {
      if (a === 'bookingCreate') {
        const g = await guard('bkip:' + req._ip, 30, 'Too many bookings from this connection — please wait 15 minutes, or message us to book.');
        await g.count();
      }
      const r = await engine.run(a, req, null);
      if (r.events.length) ctx.waitUntil(pushBookingEvents(r.events).catch((e) => console.error(e)));
      return r.data;
    }

    // ── Signed in: the team and owners ──
    const actor = await whoIs(req.token);
    const ownersOnly = () => { if (actor.role !== 'owner') fail('Only owners can do that.', 'OWNERS'); };
    switch (a) {
      case 'bkMe': return { role: actor.role, name: actor.who, passcode: actor.role === 'staff', pushKey: (await vapid()).publicKey };
      case 'changePasscode': if (actor.role !== 'staff') fail('Owners sign in with a password.'); return changePasscode(actor, req.passcode);
      case 'changePassword': ownersOnly(); return changePassword(actor, req.current, req.password);
      case 'bkPushSubscribe': return pushSubscribe(actor, req.subscription || {}, req.device);
      case 'bkPushUnsubscribe': await DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(String(req.endpoint || '')).run(); return true;
      case 'bkPushTest': {
        const r = await DB.prepare('SELECT * FROM push_subs WHERE endpoint = ?').bind(String(req.endpoint || '')).first();
        if (!r) return { ok: false, detail: 'This device isn\'t subscribed yet.' };
        return sendPush(r, { title: 'Booking alerts are on', body: 'You\'ll get a notification like this for every new online booking — even when the app is closed.', tag: 'gig-bk-test' });
      }
      // ── Who can sign in (owners) ──
      case 'accessLoad': ownersOnly(); return accessLoad(actor);
      case 'accessJoin': ownersOnly(); return accessJoin(actor, req);
      case 'accessApprove': ownersOnly(); await staffSet(req.id, { status: 'approved', is_active: true }); return accessLoad(actor);
      case 'accessUpdate': ownersOnly(); return accessUpdate(actor, req);
      case 'accessResetPasscode': ownersOnly(); return accessResetPasscode(actor, req.id);
      case 'accessRemove': ownersOnly(); return accessRemove(actor, req.id);
      case 'ownerAdd': ownersOnly(); return ownerAdd(actor, req);
      case 'ownerRemove': ownersOnly(); return ownerRemove(actor, req.id);
      // ── A photo for the booking page (owners) ──
      case 'bkStartUpload': ownersOnly(); return startPhotoUpload(req);
    }
    if (!engine.handles(a)) fail('Unknown action: ' + a);
    // A photo that's replaced or removed is deleted from storage once the change is saved.
    const photoBefore = a === 'bkSettingsSave' ? (await d1BookingStore.getSettings())?.cover
      : a === 'bkServiceSave' || a === 'bkServiceDelete' ? (await getRow('bk_services', String((a === 'bkServiceSave' ? req.service?.id : req.id) || '')))?.photo : null;
    const r = await engine.run(a, req, actor);
    const photoAfter = a === 'bkSettingsSave' ? r.data?.cover : a === 'bkServiceSave' ? r.data?.photo : null;
    if (photoBefore && photoBefore !== photoAfter && String(photoBefore).startsWith(FOLDER)) ctx.waitUntil(removeFiles([photoBefore]).catch((e) => console.error(e)));
    const promoted = r.events.filter((e) => e.type === 'promoted');
    if (promoted.length) ctx.waitUntil(pushBookingEvents(promoted, actor).catch((e) => console.error(e)));
    return { data: r.data, changes: r.changes, removed: r.removed, events: r.events.map((e) => ({ type: e.type, id: e.booking.id })) };
  } catch (e) {
    if (e instanceof BookingError) throw new AppError(e.message, e.code);
    throw e;
  }
}

// ════════════════════════════════════════════════════════════════════════════
//  Database (D1)
// ════════════════════════════════════════════════════════════════════════════
const colType = (t, c) => (c === 'id' ? 'TEXT PRIMARY KEY'
  : SCHEMA[t].num?.includes(c) ? 'NUMERIC' : SCHEMA[t].bool?.includes(c) ? 'INTEGER' : 'TEXT');

let ready = null;
function ensureSetup() {
  if (!ready) ready = setup().catch((e) => { ready = null; throw e; });
  return ready;
}

async function setup() {
  try {
    if ((await getSetting('SCHEMA_V')) === SCHEMA_V) return;
  } catch { /* first run: the settings table doesn't exist yet */ }
  const stmts = ['CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)'];
  for (const t of Object.keys(SCHEMA)) {
    stmts.push(`CREATE TABLE IF NOT EXISTS ${t} (${SCHEMA[t].cols.map((c) => `${c} ${colType(t, c)}`).join(', ')})`);
  }
  await DB.batch(stmts.map((s) => DB.prepare(s)));
  // Add any columns that are missing (after an update).
  for (const t of Object.keys(SCHEMA)) {
    const have = new Set((await DB.prepare(`PRAGMA table_info(${t})`).all()).results.map((c) => c.name));
    for (const c of SCHEMA[t].cols) if (!have.has(c)) await DB.prepare(`ALTER TABLE ${t} ADD COLUMN ${c} ${colType(t, c)}`).run();
  }
  await DB.batch(INDEXES.map((s) => DB.prepare(s)));
  await setSetting('SCHEMA_V', SCHEMA_V);
}

async function getSetting(key) {
  const r = await DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return r ? r.value : null;
}
async function setSetting(key, value) {
  await DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value).run();
}
const readJson = async (key) => { try { return JSON.parse(await getSetting(key)) || null; } catch { return null; } };

function toDb(t, c, v) {
  const s = SCHEMA[t];
  if (v === undefined || v === null) return null;
  if (s.json?.includes(c)) return JSON.stringify(v);
  if (s.arr?.includes(c)) return JSON.stringify((Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim()).filter(Boolean));
  if (s.bool?.includes(c)) return v === true || v === 1 || String(v).toLowerCase() === 'true' ? 1 : 0;
  if (v === '') return null;
  if (s.num?.includes(c)) { const n = Number(v); return Number.isFinite(n) ? n : null; }
  return String(v);
}

function fromDb(t, c, v) {
  const s = SCHEMA[t];
  if (s.arr?.includes(c)) {
    if (!v) return [];
    try { const a = JSON.parse(v); return Array.isArray(a) ? a : []; } catch { return String(v).split(',').map((x) => x.trim()).filter(Boolean); }
  }
  if (s.bool?.includes(c)) return v === 1 || v === true || v === '1';
  if (v === null || v === undefined || v === '') return null;
  if (s.json?.includes(c)) { try { return JSON.parse(v); } catch { return null; } }
  if (s.num?.includes(c)) return Number(v);
  return String(v);
}

const rowOut = (t, r) => Object.fromEntries(SCHEMA[t].cols.map((c) => [c, fromDb(t, c, r[c])]));
const norm = (t, obj) => Object.fromEntries(SCHEMA[t].cols.map((c) => [c, fromDb(t, c, toDb(t, c, obj[c]))]));

async function count(t) {
  return (await DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n;
}

async function readTable(t, where = '', ...binds) {
  const order = SCHEMA[t].cols.includes('created_at') ? ' ORDER BY created_at' : '';
  const res = await DB.prepare(`SELECT * FROM ${t} ${where}${order}`).bind(...binds).all();
  return res.results.map((r) => rowOut(t, r));
}

async function getRow(t, id) {
  if (!id) return null;
  const r = await DB.prepare(`SELECT * FROM ${t} WHERE id = ?`).bind(String(id)).first();
  return r ? rowOut(t, r) : null;
}

function buildRow(t, row) {
  const obj = { ...(DEFAULTS[t] || {}) };
  for (const c of SCHEMA[t].cols) if (row[c] !== undefined) obj[c] = row[c];
  obj.id = uuid();
  obj.created_at = nowIso();
  if (SCHEMA[t].cols.includes('updated_at')) obj.updated_at = obj.created_at;
  return obj;
}

async function insertRow(t, row) {
  const obj = buildRow(t, row);
  const cols = SCHEMA[t].cols;
  await DB.prepare(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .bind(...cols.map((c) => toDb(t, c, obj[c]))).run();
  return norm(t, obj);
}

async function updateRow(t, id, patch) {
  const obj = await getRow(t, id);
  if (!obj) fail('That item no longer exists.');
  const set = [];
  for (const k of Object.keys(patch)) {
    if (k !== 'id' && k !== 'created_at' && SCHEMA[t].cols.includes(k)) { obj[k] = patch[k]; set.push(k); }
  }
  if (SCHEMA[t].cols.includes('updated_at')) { obj.updated_at = nowIso(); set.push('updated_at'); }
  if (set.length) {
    await DB.prepare(`UPDATE ${t} SET ${set.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`)
      .bind(...set.map((k) => toDb(t, k, obj[k])), obj.id).run();
  }
  return norm(t, obj);
}

// Runs fn over ids in groups small enough for D1's limit on query parameters.
async function inGroups(ids, fn) {
  for (let i = 0; i < ids.length; i += 90) {
    const g = ids.slice(i, i + 90).map(String);
    await fn(g, g.map(() => '?').join(', '));
  }
}

async function deleteRows(t, ids) {
  await inGroups(ids, (g, q) => DB.prepare(`DELETE FROM ${t} WHERE id IN (${q})`).bind(...g).run());
}

// ════════════════════════════════════════════════════════════════════════════
//  Sign-ins: owners (email + password) and the team (name + 6-digit passcode), signed tokens
// ════════════════════════════════════════════════════════════════════════════
const enc = new TextEncoder();

function b64url(buf) {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  s = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function sameText(a, b) { // constant-time compare
  a = String(a); b = String(b);
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
async function sha256(text) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(text))))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let hmacKey = null;
async function secretKey() {
  if (hmacKey) return hmacKey;
  await DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('SECRET', ?)").bind(newKey() + newKey()).run();
  const secret = await getSetting('SECRET');
  hmacKey = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hmacKey;
}
async function sign(text) {
  return b64url(await crypto.subtle.sign('HMAC', await secretKey(), enc.encode(text)));
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(String(salt)), iterations: PBKDF2_ROUNDS }, key, 256);
  return b64url(bits);
}

async function makeToken(data) {
  const payload = b64url(enc.encode(JSON.stringify({ ...data, x: Date.now() + TOKEN_DAYS * 86400000 })));
  return payload + '.' + await sign(payload);
}
const ownerToken = (o) => makeToken({ o: o.id, v: Number(o.session_v) || 0 });
const staffMark = async (st) => (await sha256(st.session_key + '|' + (st.pass_hash || ''))).slice(0, 16);
const staffToken = async (st) => makeToken({ s: st.id, k: await staffMark(st) });

const ownerUser = (o) => ({ role: 'owner', name: o.name || o.email, email: o.email });
const staffUser = (st) => ({ role: 'staff', name: st.name });

// Who is signed in. Owners: { role: 'owner' }. The team: { role: 'staff' }. Used by the booking rules as the "actor".
async function whoIs(token) {
  const parts = String(token || '').split('.');
  if (!token) fail('Please sign in.', 'AUTH');
  if (parts.length !== 2 || !sameText(await sign(parts[0]), parts[1])) fail('Please sign in again.', 'AUTH');
  let data;
  try { data = JSON.parse(new TextDecoder().decode(fromB64url(parts[0]))); } catch { fail('Please sign in again.', 'AUTH'); }
  if (!data.x || data.x < Date.now()) fail('Your session expired. Please sign in again.', 'AUTH');
  if (data.s) {
    const st = await getRow('staff', data.s);
    if (!st || !st.is_active || st.status !== 'approved' || (await staffMark(st)) !== data.k) fail('Please sign in again.', 'AUTH');
    await touchStaff(st);
    return { role: 'staff', who: st.name, access: 'staff', ref: st.id, keyHash: await sha256(st.session_key), staff: st };
  }
  const o = await getRow('owners', data.o);
  if (!o || (Number(o.session_v) || 0) !== data.v) fail('Please sign in again.', 'AUTH');
  return { role: 'owner', who: o.name || o.email, access: 'owner', ref: o.id, owner: o };
}

async function touchStaff(st) { // "last opened" — written at most once an hour
  if (!st.last_used_at || Date.now() - new Date(st.last_used_at).getTime() > 3600e3) {
    await DB.prepare('UPDATE staff SET last_used_at = ? WHERE id = ?').bind(nowIso(), st.id).run();
  }
}

// Counts tries for a key (a name, an email or a network address) — blocks for 15 minutes after `max`.
async function guard(key, max, message = 'Too many tries. Please wait 15 minutes and try again.') {
  const now = Date.now();
  let t = { n: 0, until: 0 };
  try { t = JSON.parse(await getSetting(key)) || t; } catch { /* first try */ }
  if (t.until > now && t.n >= max) fail(message);
  return {
    count: () => setSetting(key, JSON.stringify({ n: t.until > now ? t.n + 1 : 1, until: now + 900000 })),
    clear: async () => { if (t.n) await DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run(); },
  };
}

const cleanEmail = (e) => {
  const email = String(e || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) fail('Type a valid email address.');
  return email;
};
const checkPassword = (p) => { if (String(p || '').length < 8) fail('Use a password of at least 8 characters.'); };
const findOwner = async (email) => {
  const r = await DB.prepare('SELECT * FROM owners WHERE email = ?').bind(String(email || '').trim().toLowerCase()).first();
  return r ? rowOut('owners', r) : null;
};

// ── Owners ──
async function newOwner(name, email, password) {
  email = cleanEmail(email);
  checkPassword(password);
  if (await findOwner(email)) fail('That email is already an owner.');
  const salt = uuid();
  return insertRow('owners', { email, name: String(name || '').trim().slice(0, 60) || null, pass_salt: salt, pass_hash: await hashPassword(password, salt) });
}

// The very first visit: the person setting the Booking Hub up becomes its owner.
async function setupOwner(req) {
  if ((await count('owners')) > 0) fail('Setup is already done. Please sign in.');
  const o = await newOwner(req.name, req.email, req.password);
  if ((await count('owners')) > 1) { // someone else finished setup at the same moment
    await deleteRows('owners', [o.id]);
    fail('Setup is already done. Please sign in.');
  }
  return { token: await ownerToken(o), user: ownerUser(o) };
}

async function login(req) {
  const email = String(req.email || '').trim().toLowerCase();
  const byEmail = await guard('login:' + email, 10, 'Too many attempts. Please wait 15 minutes and try again.');
  const byIp = await guard('loginip:' + req._ip, 30);
  const o = email ? await findOwner(email) : null;
  if (!o || !sameText(await hashPassword(req.password || '', o.pass_salt), o.pass_hash)) {
    await byEmail.count(); await byIp.count();
    fail("That email and password don't match.");
  }
  await byEmail.clear();
  return { token: await ownerToken(o), user: ownerUser(o) };
}

async function changePassword(actor, current, password) {
  const o = actor.owner;
  if (!sameText(await hashPassword(current || '', o.pass_salt), o.pass_hash)) fail('Your current password isn\'t right.');
  checkPassword(password);
  const salt = uuid();
  const fresh = await updateRow('owners', o.id, { pass_salt: salt, pass_hash: await hashPassword(password, salt), session_v: (Number(o.session_v) || 0) + 1 });
  return { token: await ownerToken(fresh), user: ownerUser(fresh) }; // this device stays signed in; others sign in again
}

async function ownerAdd(actor, req) {
  if ((await count('owners')) >= 10) fail('You can have up to 10 owners.');
  await newOwner(req.name, req.email, req.password);
  return accessLoad(actor);
}

async function ownerRemove(actor, id) {
  if (String(id) === actor.ref) fail("You can't remove yourself — ask another owner.");
  if (!(await getRow('owners', id))) fail('That owner no longer exists.');
  await deleteRows('owners', [String(id)]);
  await DB.prepare("DELETE FROM push_subs WHERE access = 'owner' AND ref = ?").bind(String(id)).run();
  return accessLoad(actor);
}

// ── The team: name + 6-digit passcode ──
const loginName = (n) => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();
function checkPasscode(p) {
  if (!/^\d{6}$/.test(String(p || ''))) fail('Your passcode must be exactly 6 digits.');
}
const cleanPersonName = (n) => {
  const name = String(n || '').trim().replace(/\s+/g, ' ');
  if (name.length < 2) fail('Type your name.');
  if (name.length > 40) fail('Please use a shorter name (up to 40 characters).');
  return name;
};

async function passcodeLogin(req) {
  const ln = loginName(req.name);
  const byName = await guard('pc:' + ln, 5);
  const byIp = await guard('pcip:' + req._ip, 30);
  const r = ln ? await DB.prepare('SELECT * FROM staff WHERE login_name = ?').bind(ln).first() : null;
  const st = r && rowOut('staff', r);
  const good = st && st.pass_hash && /^\d{6}$/.test(String(req.passcode || '')) && sameText(await hashPassword(req.passcode, st.pass_salt), st.pass_hash);
  if (!good) { await byName.count(); await byIp.count(); fail("That name and passcode don't match."); }
  await byName.clear();
  if (st.status !== 'approved') fail("You're waiting for approval — ask the owner to approve you, then try again.", 'PENDING');
  if (!st.is_active) fail('Your access is turned off. Please ask the owner.');
  await touchStaff(st);
  return { token: await staffToken(st), user: staffUser(st) };
}

async function changePasscode(actor, passcode) {
  checkPasscode(passcode);
  const salt = uuid();
  const st = await updateRow('staff', actor.ref, { pass_salt: salt, pass_hash: await hashPassword(passcode, salt) });
  return { token: await staffToken(st), user: staffUser(st) };
}

// ── Joining: one shared join link; new people wait for an owner's approval ──
async function joinSettings() {
  let j = await readJson('JOIN');
  if (!j) {
    await DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('JOIN', ?)").bind(JSON.stringify({ key: newKey(), active: true })).run();
    j = await readJson('JOIN');
  }
  return j;
}
const joinKeyOk = async (key) => { const j = await joinSettings(); return !!(j.active && key && sameText(key, j.key)); };

async function joinInfo(key) {
  if (!(await joinKeyOk(key))) return { ok: false };
  const s = await d1BookingStore.getSettings();
  return { ok: true, business: s?.businessName || '' };
}

async function joinRequest(req, ctx) {
  const ipGuard = await guard('join:' + req._ip, 5, 'Too many sign-ups from here. Please wait 15 minutes.');
  if (!(await joinKeyOk(req.joinKey))) fail('This join link is no longer active. Please ask the owner for a new one.');
  const name = cleanPersonName(req.name);
  checkPasscode(req.passcode);
  await ipGuard.count();
  const ln = loginName(name);
  if (await DB.prepare('SELECT 1 FROM staff WHERE login_name = ?').bind(ln).first()) {
    fail('That name is already taken — add your surname or an initial (e.g. "Ali K").');
  }
  const waiting = (await DB.prepare("SELECT COUNT(*) AS n FROM staff WHERE status = 'pending'").first()).n;
  if (waiting >= 30) fail('There are too many people waiting for approval. Please ask the owner.');
  if ((await count('staff')) >= 200) fail('The team is full (200 people). Please ask the owner.');
  const salt = uuid();
  const st = await insertRow('staff', { name, login_name: ln, pass_salt: salt, pass_hash: await hashPassword(req.passcode, salt),
    status: 'pending', is_active: true, session_key: newKey(), requested_at: nowIso() });
  ctx.waitUntil(pushOwners({ title: `${name} wants to join`, body: 'Tap to approve or decline.', url: 'index.html#/access', tag: 'join-' + st.id, at: Date.now() })
    .catch((e) => console.error(e)));
  return { status: 'pending', name };
}

// ── Who can sign in (owners manage this) ──
async function accessLoad(actor) {
  const j = await joinSettings();
  const staff = (await readTable('staff')).map((x) => ({ id: x.id, name: x.name, status: x.status, active: x.is_active,
    requested_at: x.requested_at, last_used_at: x.last_used_at, created_at: x.created_at }));
  const owners = (await readTable('owners')).map((o) => ({ id: o.id, name: o.name, email: o.email, me: o.id === actor.ref, created_at: o.created_at }));
  return { join: { key: j.key, active: !!j.active }, staff, owners };
}

async function accessJoin(actor, req) {
  const j = await joinSettings();
  if (req.renew) j.key = newKey();
  if (req.active !== undefined) j.active = !!req.active;
  await setSetting('JOIN', JSON.stringify(j));
  return accessLoad(actor);
}

async function staffSet(id, patch) {
  if (!(await getRow('staff', String(id || '')))) fail('That person is no longer on the team.');
  return updateRow('staff', String(id), patch);
}

async function accessUpdate(actor, req) {
  const p = {};
  if (req.name !== undefined) {
    p.name = cleanPersonName(req.name);
    p.login_name = loginName(p.name);
    if (await DB.prepare('SELECT 1 FROM staff WHERE login_name = ? AND id <> ?').bind(p.login_name, String(req.id || '')).first()) {
      fail('Someone already has that name — add a surname or an initial.');
    }
  }
  if (req.active !== undefined) p.is_active = !!req.active;
  await staffSet(req.id, p);
  return accessLoad(actor);
}

// Forgot passcode: a new 6-digit passcode for the owner to pass on. Signs them out everywhere and stops old devices' alerts.
const randomPasscode = () => String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
async function accessResetPasscode(actor, id) {
  const passcode = randomPasscode();
  const salt = uuid();
  await staffSet(id, { pass_salt: salt, pass_hash: await hashPassword(passcode, salt), session_key: newKey() });
  return { access: await accessLoad(actor), passcode };
}

async function accessRemove(actor, id) {
  await staffSet(id, {});
  await deleteRows('staff', [String(id)]);
  await DB.prepare("DELETE FROM push_subs WHERE access = 'staff' AND ref = ?").bind(String(id)).run();
  return accessLoad(actor);
}

// ════════════════════════════════════════════════════════════════════════════
//  Photos in R2 (the booking page's cover and one per class or service)
// ════════════════════════════════════════════════════════════════════════════
const safeName = (name) => String(name || 'file').normalize('NFKD').replace(/[^\w.\-]+/g, '-').replace(/-+/g, '-').replace(/^[-.]+/, '').slice(-100) || 'file';
const knownKey = (key) => String(key).startsWith(FOLDER) && !String(key).includes('..');

async function makeTicket(data) {
  const p = b64url(enc.encode(JSON.stringify({ ...data, x: Date.now() + 3600e3 })));
  return p + '.' + await sign('upload:' + p);
}
async function readTicket(ticket) {
  const [p, s] = String(ticket || '').split('.');
  if (!p || !s || !sameText(await sign('upload:' + p), s)) fail('Invalid upload.');
  const d = JSON.parse(new TextDecoder().decode(fromB64url(p)));
  if (!d.x || d.x < Date.now()) fail('This upload took too long. Please try again.');
  return d;
}

// Reserves a place for a photo and returns where to send it.
async function startPhotoUpload(req) {
  const mime = String(req.mimeType || '');
  if (!/^image\/(jpeg|png|webp)$/.test(mime)) fail('Pick a photo (JPEG, PNG or WebP).');
  const size = Math.max(0, Number(req.size) || 0);
  if (size > PHOTO_MAX) fail('That photo is too big.');
  const listed = await FILES.list({ prefix: FOLDER, limit: PHOTO_COUNT_MAX });
  if (listed.truncated) fail('There are too many photos stored. Remove some classes\' photos first.');
  const name = String(req.name || 'photo.jpg').slice(0, 200);
  const key = `${FOLDER}${uuid()}/${safeName(name)}`;
  return { uploadUrl: `${SELF}/upload/${await makeTicket({ k: key, t: mime, n: name, s: size })}` };
}

async function handleUpload(request, url) {
  const d = await readTicket(url.pathname.slice('/upload/'.length));
  const length = Number(request.headers.get('content-length') || 0);
  if (length > (d.s || 0) + 4096 || length > PHOTO_MAX) fail('This photo is bigger than expected. Please try again.');
  await FILES.put(d.k, request.body, { httpMetadata: { contentType: d.t }, customMetadata: { name: d.n } });
  return { done: true, fileId: d.k };
}

async function serveFile(request, url) {
  let key;
  try { key = decodeURIComponent(url.pathname.slice(3)); } catch { key = ''; }
  if (!knownKey(key)) return new Response('Not found', { status: 404, headers: CORS });
  const obj = request.method === 'HEAD' ? await FILES.head(key) : await FILES.get(key);
  if (!obj) return new Response('Not found', { status: 404, headers: CORS });
  const headers = new Headers(CORS);
  obj.writeHttpMetadata(headers);
  if (!/^image\/(jpeg|png|webp)$/.test(headers.get('content-type') || '')) headers.set('content-type', 'application/octet-stream');
  headers.set('etag', obj.httpEtag);
  headers.set('content-length', String(obj.size));
  headers.set('cache-control', 'public, max-age=31536000, immutable');
  headers.set('x-content-type-options', 'nosniff');
  return new Response(request.method === 'HEAD' ? null : obj.body, { status: 200, headers });
}

async function removeFiles(keys) {
  keys = keys.map(String).filter(knownKey);
  if (keys.length) await FILES.delete(keys);
  return true;
}

// ════════════════════════════════════════════════════════════════════════════
//  Push notifications (Web Push with VAPID, no outside service) — new bookings on the team's phones
// ════════════════════════════════════════════════════════════════════════════
const concatBytes = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of parts) { out.set(a, o); o += a.length; }
  return out;
};
async function hmacBytes(keyBytes, data) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, data));
}

// This server's signing keys, made once and kept in the database.
let vapidCache = null;
async function vapid() {
  if (vapidCache) return vapidCache;
  let v = await readJson('VAPID');
  if (!v) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const made = { publicKey: b64url(await crypto.subtle.exportKey('raw', kp.publicKey)), privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
    await DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('VAPID', ?)").bind(JSON.stringify(made)).run();
    v = await readJson('VAPID'); // another request may have made them first
  }
  const key = await crypto.subtle.importKey('jwk', v.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  return (vapidCache = { publicKey: v.publicKey, key });
}

async function vapidHeader(endpoint) {
  const v = await vapid();
  const part = (obj) => b64url(enc.encode(JSON.stringify(obj)));
  const unsigned = part({ typ: 'JWT', alg: 'ES256' }) + '.' +
    part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: SELF || 'mailto:alerts@example.com' });
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, v.key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64url(sig)}, k=${v.publicKey}`;
}

// Encrypts a message for one device (aes128gcm, RFC 8291).
async function encryptPush(sub, text) {
  const uaPublic = fromB64url(sub.p256dh), authSecret = fromB64url(sub.auth);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const one = new Uint8Array([1]);
  const prkKey = await hmacBytes(authSecret, shared);
  const ikm = (await hmacBytes(prkKey, concatBytes(enc.encode('WebPush: info\0'), uaPublic, asPublic, one))).slice(0, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmacBytes(salt, ikm);
  const cek = (await hmacBytes(prk, concatBytes(enc.encode('Content-Encoding: aes128gcm\0'), one))).slice(0, 16);
  const nonce = (await hmacBytes(prk, concatBytes(enc.encode('Content-Encoding: nonce\0'), one))).slice(0, 12);
  const aes = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concatBytes(enc.encode(text), new Uint8Array([2]))));
  return concatBytes(salt, new Uint8Array([0, 0, 16, 0]), new Uint8Array([asPublic.length]), asPublic, cipher);
}

async function sendPush(sub, data) {
  try {
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: { Authorization: await vapidHeader(sub.endpoint), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', TTL: '86400', Urgency: 'high' },
      body: await encryptPush(sub, JSON.stringify(data)),
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 404 || res.status === 410) { // the device unsubscribed or the app was removed
      await DB.prepare('DELETE FROM push_subs WHERE id = ?').bind(sub.id).run();
      return { ok: false, detail: 'This device is no longer subscribed.' };
    }
    return res.ok ? { ok: true } : { ok: false, detail: `The notification service replied ${res.status}.` };
  } catch (e) {
    return { ok: false, detail: 'Could not reach the notification service.' };
  }
}

const validB64 = (v, min, max) => typeof v === 'string' && /^[A-Za-z0-9_-]+=*$/.test(v) && v.length >= min && v.length <= max;

async function pushSubscribe(actor, sub, device) {
  const endpoint = String(sub.endpoint || '');
  let url;
  try { url = new URL(endpoint); } catch { fail('That device can\'t receive notifications.'); }
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if ((url.protocol !== 'https:' && !local) || endpoint.length > 1000) fail('That device can\'t receive notifications.');
  const keys = sub.keys || {};
  if (!validB64(keys.p256dh, 80, 100) || !validB64(keys.auth, 16, 30)) fail('That device can\'t receive notifications.');
  if ((await count('push_subs')) >= 500) fail('Too many devices have alerts turned on. Turn some off first.');
  await DB.prepare('DELETE FROM push_subs WHERE endpoint = ?').bind(endpoint).run();
  await insertRow('push_subs', { endpoint, p256dh: keys.p256dh, auth: keys.auth, who: actor.who, device: String(device || '').slice(0, 40) || null,
    access: actor.access, ref: actor.ref, key_hash: actor.keyHash || null });
  return true;
}

// Devices whose sign-in still works: a turned-off team member's alerts pause; a removed person's or a reset passcode's end.
async function allowedSubs() {
  const subs = (await DB.prepare('SELECT * FROM push_subs').all()).results;
  if (!subs.length) return [];
  const staff = new Map((await readTable('staff')).map((x) => [x.id, x]));
  const owners = new Set((await readTable('owners')).map((x) => x.id));
  const out = [], stale = [];
  for (const sub of subs) {
    if (sub.access === 'owner') (owners.has(sub.ref) ? out : stale).push(sub);
    else if (sub.access === 'staff') {
      const st = staff.get(sub.ref);
      if (!st || st.status !== 'approved' || sub.key_hash !== await sha256(st.session_key)) stale.push(sub);
      else if (st.is_active) out.push(sub);
    } else stale.push(sub);
  }
  if (stale.length) await deleteRows('push_subs', stale.map((x) => x.id));
  return out;
}

async function pushOwners(data) {
  const subs = (await allowedSubs()).filter((x) => x.access === 'owner');
  await Promise.all(subs.map((sub) => sendPush(sub, data)));
}

// Notifications on the team's phones: a new online booking, a customer cancelling, someone off the waitlist.
async function pushBookingEvents(events, except = null) {
  const subs = (await allowedSubs()).filter((sub) => !except || !(sub.access === except.access && (sub.ref || null) === (except.ref || null)));
  if (!subs.length) return;
  for (const e of events) {
    const b = e.booking;
    const when = `${bkDay(b.date)}, ${bkTime(b.start)}`;
    const party = Number(b.people) > 1 ? ` (${b.people} people)` : '';
    const data = e.type === 'new'
      ? { title: b.status === 'waitlist' ? `Waitlist ${b.booking_no}: ${b.service_name}` : b.status === 'pending' ? `To approve: booking ${b.booking_no}` : `New booking ${b.booking_no}`,
          body: `${b.customer_name} — ${b.service_name}, ${when}${party}` }
      : e.type === 'cancelled' ? { title: `Cancelled ${b.booking_no}`, body: `${b.customer_name} cancelled ${b.service_name}, ${when}${party}` }
      : { title: `Off the waitlist: ${b.customer_name}`, body: `${b.service_name}, ${when} — a spot opened up. WhatsApp them to let them know.` };
    await Promise.all(subs.map((sub) => sendPush(sub, { ...data, tag: b.id, at: Date.now(), url: 'index.html#/booking/' + b.id })));
  }
}

// ════════════════════════════════════════════════════════════════════════════
//  The booking rules (js/booking/engine.js) on top of D1
// ════════════════════════════════════════════════════════════════════════════
const BK_TABLES = ['bk_services', 'bk_sessions', 'bk_bookings', 'bk_customers', 'bk_passes'];
const bkTable = (t) => { if (!BK_TABLES.includes(t)) fail('Unknown table: ' + t); return t; };
const d1BookingStore = {
  async getSettings() { return readJson('BOOKING_SETTINGS'); },
  async createSettings(st) { await DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('BOOKING_SETTINGS', ?)").bind(JSON.stringify(st)).run(); },
  async saveSettings(st) { await setSetting('BOOKING_SETTINGS', JSON.stringify(st)); },
  async rows(t, where = {}) {
    bkTable(t);
    const parts = [], binds = [];
    for (const [k, v] of Object.entries(where || {})) {
      if (!SCHEMA[t].cols.includes(k)) fail('Unknown column: ' + k);
      if (v && typeof v === 'object') {
        if (v.gte !== undefined) { parts.push(`${k} >= ?`); binds.push(toDb(t, k, v.gte)); }
        if (v.lte !== undefined) { parts.push(`${k} <= ?`); binds.push(toDb(t, k, v.lte)); }
      } else if (v === null) parts.push(`${k} IS NULL`);
      else { parts.push(`${k} = ?`); binds.push(toDb(t, k, v)); }
    }
    return readTable(t, parts.length ? 'WHERE ' + parts.join(' AND ') : '', ...binds);
  },
  get: (t, id) => getRow(bkTable(t), id),
  insert: (t, row) => insertRow(bkTable(t), row),
  update: (t, id, patch) => updateRow(bkTable(t), id, patch),
  remove: (t, ids) => deleteRows(bkTable(t), ids),
  async nextNo() { // B-1001, B-1002… — one counter, so two bookings never get the same number
    await DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('BK_NEXT_NO', '1000')").run();
    const r = await DB.prepare("UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'BK_NEXT_NO' RETURNING value").first();
    return Number(r.value);
  },
};
let bkEngine = null;
const bookingEngine = () => (bkEngine ||= createBookingEngine(d1BookingStore, { countryCode: String(ENV.WHATSAPP_COUNTRY_CODE || '60') }));
