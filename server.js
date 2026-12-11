'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ORIGIN = 'https://mumuhammadshamsherali123-arch.github.io';
const DAY = 86400000;

/* ---------- database: Postgres in production, node:sqlite for local tests ---------- */
let db;
async function initDb() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'off' ? false : { rejectUnauthorized: false }, max: 8 });
    const conv = (s) => { let i = 0; return s.replace(/\?/g, () => '$' + (++i)); };
    db = {
      all: async (s, p = []) => (await pool.query(conv(s), p)).rows,
      get: async (s, p = []) => (await pool.query(conv(s), p)).rows[0],
      run: async (s, p = []) => { await pool.query(conv(s), p); }
    };
  } else {
    const { DatabaseSync } = require('node:sqlite');
    const d = new DatabaseSync(':memory:');
    db = {
      all: async (s, p = []) => d.prepare(s).all(...p),
      get: async (s, p = []) => d.prepare(s).get(...p),
      run: async (s, p = []) => { d.prepare(s).run(...p); }
    };
  }
  const T = [
    'CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY, phone TEXT UNIQUE NOT NULL, name TEXT NOT NULL, about TEXT NOT NULL DEFAULT \'\', dp TEXT NOT NULL DEFAULT \'\', salt TEXT NOT NULL, hash TEXT NOT NULL, privacy TEXT NOT NULL DEFAULT \'{}\', created BIGINT NOT NULL, seen BIGINT NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, uid TEXT NOT NULL, created BIGINT NOT NULL)',
    'CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY, a TEXT NOT NULL, b TEXT NOT NULL, type TEXT NOT NULL, body TEXT NOT NULL, ts BIGINT NOT NULL, st INTEGER NOT NULL DEFAULT 0, rd INTEGER NOT NULL DEFAULT 0, del INTEGER NOT NULL DEFAULT 0, reply TEXT NOT NULL DEFAULT \'\')',
    'CREATE INDEX IF NOT EXISTS m_a ON messages(a, ts)',
    'CREATE INDEX IF NOT EXISTS m_b ON messages(b, ts)',
    'CREATE TABLE IF NOT EXISTS hidden(uid TEXT NOT NULL, mid TEXT NOT NULL, PRIMARY KEY(uid, mid))',
    'CREATE TABLE IF NOT EXISTS blocks(uid TEXT NOT NULL, bid TEXT NOT NULL, PRIMARY KEY(uid, bid))',
    'CREATE TABLE IF NOT EXISTS statuses(id TEXT PRIMARY KEY, uid TEXT NOT NULL, text TEXT NOT NULL DEFAULT \'\', img TEXT NOT NULL DEFAULT \'\', bg TEXT NOT NULL DEFAULT \'\', ts BIGINT NOT NULL)'
  ];
  for (const s of T) await db.run(s);
  await ext.schema(db);
  await reels.schema(db);
}

/* ---------- helpers ---------- */
const clients = new Map(); // uid -> Set(res)
const uuid = () => crypto.randomUUID();
const now = () => Date.now();
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 32).toString('hex'); }
function send(res, code, obj, origin) {
  const h = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' };
  if (origin === ORIGIN || (process.env.ALLOW_ANY_ORIGIN && origin)) { h['Access-Control-Allow-Origin'] = origin; h['Vary'] = 'Origin'; }
  res.writeHead(code, h); res.end(JSON.stringify(obj));
}
function readBody(req, max = 1200000) {
  return new Promise((ok, no) => {
    let n = 0; const c = [];
    req.on('data', (d) => { n += d.length; if (n > max) { no(new Error('big')); req.destroy(); } else c.push(d); });
    req.on('end', () => { try { ok(c.length ? JSON.parse(Buffer.concat(c).toString('utf8')) : {}); } catch (e) { no(new Error('json')); } });
    req.on('error', no);
  });
}
const rl = new Map();
function limited(key, max, win) {
  const t = now(); const a = (rl.get(key) || []).filter((x) => t - x < win);
  if (a.length >= max) { rl.set(key, a); return true; }
  a.push(t); rl.set(key, a); return false;
}
setInterval(() => { const t = now(); for (const [k, v] of rl) { const a = v.filter((x) => t - x < 3600000); if (a.length) rl.set(k, a); else rl.delete(k); } }, 600000).unref();

function push(uid, ev, data) {
  const set = clients.get(uid); if (!set) return false;
  const line = 'event: ' + ev + '\ndata: ' + JSON.stringify(data) + '\n\n';
  for (const r of set) { try { r.write(line); } catch (e) { /* closed */ } }
  return true;
}
const online = (uid) => clients.has(uid);
const prv = (u) => { try { return Object.assign({ lastSeen: 'everyone', dp: 'everyone', readReceipts: true, about: 'everyone' }, JSON.parse(u.privacy || '{}')); } catch (e) { return { lastSeen: 'everyone', dp: 'everyone', readReceipts: true, about: 'everyone' }; } };
async function isContact(ownerId, viewerId) {
  const r = await db.get('SELECT id FROM messages WHERE (a=? AND b=?) OR (a=? AND b=?) LIMIT 1', [ownerId, viewerId, viewerId, ownerId]);
  return !!r;
}
async function pub(u, viewerId) {
  const p = prv(u); const self = u.id === viewerId;
  const contact = self ? true : await isContact(u.id, viewerId);
  const ok = (rule) => self || rule === 'everyone' || (rule === 'contacts' && contact);
  return {
    id: u.id, phone: u.phone, name: u.name,
    about: ok(p.about) ? u.about : '',
    dp: ok(p.dp) ? u.dp : '',
    online: ok(p.lastSeen) ? online(u.id) : false,
    seen: ok(p.lastSeen) ? Number(u.seen) : 0,
    hiddenSeen: !ok(p.lastSeen)
  };
}
function msgOut(m) {
  return { id: m.id, a: m.a, b: m.b, type: m.type, body: Number(m.del) ? '' : m.body, ts: Number(m.ts), st: Number(m.st), del: Number(m.del), reply: m.reply || '' };
}
const HID = ' AND id NOT IN (SELECT mid FROM hidden WHERE uid=?)';
async function blockedSet(uid) { return new Set((await db.all('SELECT bid FROM blocks WHERE uid=?', [uid])).map((r) => r.bid)); }
async function blockedMe(uid, other) { return !!(await db.get('SELECT uid FROM blocks WHERE uid=? AND bid=?', [other, uid])); }

async function markDelivered(uid) {
  const rows = await db.all('SELECT id,a FROM messages WHERE b=? AND st=0 AND del=0', [uid]);
  if (!rows.length) return;
  const bl = await blockedSet(uid);
  const ids = rows.filter((r) => !bl.has(r.a));
  for (const r of ids) await db.run('UPDATE messages SET st=1 WHERE id=? AND st=0', [r.id]);
  const by = {}; ids.forEach((r) => { (by[r.a] = by[r.a] || []).push(r.id); });
  for (const a of Object.keys(by)) push(a, 'ticks', { ids: by[a], st: 1 });
}

/* ---------- routes ---------- */
async function auth(req, url) {
  const h = req.headers.authorization || '';
  const tok = h.startsWith('Bearer ') ? h.slice(7) : url.searchParams.get('token') || '';
  if (!tok || tok.length < 20) return null;
  const s = await db.get('SELECT uid FROM sessions WHERE token=?', [tok]);
  if (!s) return null;
  const u = await db.get('SELECT * FROM users WHERE id=?', [s.uid]);
  return u ? { u, tok } : null;
}
const cleanPhone = (p) => { p = String(p || '').replace(/[\s-]/g, ''); return /^\+\d{8,15}$/.test(p) ? p : null; };
const dpOk = (s) => s === '' || (typeof s === 'string' && s.length < 200000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s));

async function handle(req, res) {
  const origin = req.headers.origin || '';
  const url = new URL(req.url, 'http://x');
  const path = url.pathname; const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (req.method === 'OPTIONS') {
    res.writeHead(204, (origin === ORIGIN || (process.env.ALLOW_ANY_ORIGIN && origin)) ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Access-Control-Max-Age': '600', 'Vary': 'Origin' } : {});
    return res.end();
  }
  if (req.method === 'GET' && path === '/') return send(res, 200, { ok: true, app: 'SSA' }, origin);

  /* public */
  if (req.method === 'POST' && (path === '/register' || path === '/login')) {
    if (limited('auth:' + ip, 30, 600000)) return send(res, 429, { error: 'بہت زیادہ کوششیں۔ کچھ دیر بعد کوشش کریں۔' }, origin);
    const b = await readBody(req, 300000);
    const phone = cleanPhone(b.phone); const pw = String(b.password || '');
    if (!phone) return send(res, 400, { error: 'فون نمبر درست نہیں۔' }, origin);
    if (path === '/register') {
      const name = String(b.name || '').trim().slice(0, 40);
      if (!name) return send(res, 400, { error: 'نام لکھیں۔' }, origin);
      if (pw.length < 6 || pw.length > 64) return send(res, 400, { error: 'پاس ورڈ کم از کم 6 حروف کا ہو۔' }, origin);
      const dp = b.dp || ''; if (!dpOk(dp)) return send(res, 400, { error: 'تصویر درست نہیں۔' }, origin);
      if (await db.get('SELECT id FROM users WHERE phone=?', [phone])) return send(res, 409, { error: 'یہ نمبر پہلے سے رجسٹر ہے۔ لاگ اِن کریں۔' }, origin);
      const id = uuid(); const salt = crypto.randomBytes(16).toString('hex');
      await db.run('INSERT INTO users(id,phone,name,about,dp,salt,hash,privacy,created,seen) VALUES(?,?,?,?,?,?,?,?,?,?)', [id, phone, name, 'السلام علیکم! میں SSA استعمال کر رہا ہوں', dp, salt, hashPw(pw, salt), '{}', now(), now()]);
      const token = crypto.randomBytes(32).toString('hex');
      await db.run('INSERT INTO sessions(token,uid,created) VALUES(?,?,?)', [token, id, now()]);
      const u = await db.get('SELECT * FROM users WHERE id=?', [id]);
      return send(res, 200, { token, me: await pub(u, id), privacy: prv(u) }, origin);
    }
    if (limited('login:' + phone, 10, 900000)) return send(res, 429, { error: 'اس نمبر پر بہت کوششیں ہوئیں۔ 15 منٹ بعد کوشش کریں۔' }, origin);
    const u = await db.get('SELECT * FROM users WHERE phone=?', [phone]);
    const okPw = u && crypto.timingSafeEqual(Buffer.from(hashPw(pw, u.salt), 'hex'), Buffer.from(u.hash, 'hex'));
    if (!okPw) return send(res, 401, { error: 'نمبر یا پاس ورڈ غلط ہے۔' }, origin);
    const token = crypto.randomBytes(32).toString('hex');
    await db.run('INSERT INTO sessions(token,uid,created) VALUES(?,?,?)', [token, u.id, now()]);
    return send(res, 200, { token, me: await pub(u, u.id), privacy: prv(u) }, origin);
  }

  if (await ext.pub(req, res, url, origin, ip)) return;
  /* authenticated */
  const A = await auth(req, url);
  if (!A) return send(res, 401, { error: 'دوبارہ لاگ اِن کریں۔' }, origin);
  const me = A.u;
  if (await ext.auth(req, res, url, origin, me, A.tok)) return;
  if (await reels.auth(req, res, url, origin, me)) return;

  if (req.method === 'GET' && path === '/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': (origin === ORIGIN || (process.env.ALLOW_ANY_ORIGIN && origin)) ? origin : '' });
    res.write('retry: 3000\n\n');
    let set = clients.get(me.id); const first = !set;
    if (!set) { set = new Set(); clients.set(me.id, set); }
    set.add(res);
    res.write('event: hello\ndata: {}\n\n');
    const ping = setInterval(() => { try { res.write(': p\n\n'); } catch (e) { /* */ } }, 20000);
    req.on('close', async () => {
      clearInterval(ping); set.delete(res);
      if (!set.size) {
        clients.delete(me.id);
        await db.run('UPDATE users SET seen=? WHERE id=?', [now(), me.id]).catch(() => {});
        const peers = await db.all('SELECT DISTINCT CASE WHEN a=? THEN b ELSE a END AS p FROM messages WHERE a=? OR b=?', [me.id, me.id, me.id]).catch(() => []);
        peers.forEach((r) => push(r.p, 'presence', { id: me.id, online: false, seen: now() }));
      }
    });
    await markDelivered(me.id);
    if (first) {
      const peers = await db.all('SELECT DISTINCT CASE WHEN a=? THEN b ELSE a END AS p FROM messages WHERE a=? OR b=?', [me.id, me.id, me.id]);
      peers.forEach((r) => push(r.p, 'presence', { id: me.id, online: true, seen: now() }));
    }
    return;
  }

  if (req.method === 'GET' && path === '/me') return send(res, 200, { me: await pub(me, me.id), privacy: prv(me) }, origin);

  if (req.method === 'POST' && path === '/profile') {
    const b = await readBody(req, 400000);
    const name = b.name === undefined ? me.name : String(b.name).trim().slice(0, 40) || me.name;
    const about = b.about === undefined ? me.about : String(b.about).slice(0, 140);
    const dp = b.dp === undefined ? me.dp : b.dp;
    if (!dpOk(dp)) return send(res, 400, { error: 'تصویر درست نہیں۔' }, origin);
    let p = prv(me);
    if (b.privacy && typeof b.privacy === 'object') {
      const R = ['everyone', 'contacts', 'nobody'];
      ['lastSeen', 'dp', 'about'].forEach((k) => { if (R.includes(b.privacy[k])) p[k] = b.privacy[k]; });
      if (typeof b.privacy.readReceipts === 'boolean') p.readReceipts = b.privacy.readReceipts;
    }
    await db.run('UPDATE users SET name=?, about=?, dp=?, privacy=? WHERE id=?', [name, about, dp, JSON.stringify(p), me.id]);
    const u = await db.get('SELECT * FROM users WHERE id=?', [me.id]);
    return send(res, 200, { me: await pub(u, me.id), privacy: prv(u) }, origin);
  }

  if (req.method === 'GET' && path === '/lookup') {
    const phone = cleanPhone(url.searchParams.get('phone'));
    if (!phone) return send(res, 400, { error: 'فون نمبر درست نہیں۔' }, origin);
    if (limited('lk:' + me.id, 60, 600000)) return send(res, 429, { error: 'بہت زیادہ تلاش۔ کچھ دیر بعد کوشش کریں۔' }, origin);
    const u = await db.get('SELECT * FROM users WHERE phone=?', [phone]);
    if (!u) return send(res, 404, { error: 'یہ نمبر SSA پر رجسٹر نہیں ہے۔' }, origin);
    return send(res, 200, { user: await pub(u, me.id) }, origin);
  }

  if (req.method === 'GET' && path === '/user') {
    const u = await db.get('SELECT * FROM users WHERE id=?', [url.searchParams.get('id') || '']);
    if (!u) return send(res, 404, { error: 'صارف نہیں ملا۔' }, origin);
    const x = await pub(u, me.id);
    x.blocked = (await blockedSet(me.id)).has(u.id);
    return send(res, 200, { user: x }, origin);
  }

  if (req.method === 'GET' && path === '/chats') {
    const rows = await db.all('SELECT * FROM messages WHERE (a=? OR b=?)' + HID + ' ORDER BY ts DESC LIMIT 3000', [me.id, me.id, me.id]);
    const bl = await blockedSet(me.id);
    const map = new Map();
    for (const m of rows) {
      const peer = m.a === me.id ? m.b : m.a;
      let c = map.get(peer); if (!c) { c = { peer, last: msgOut(m), unread: 0 }; map.set(peer, c); }
      if (m.b === me.id && !Number(m.rd) && !Number(m.del) && !bl.has(m.a)) c.unread++;
    }
    const out = [];
    for (const c of map.values()) {
      const u = await db.get('SELECT * FROM users WHERE id=?', [c.peer]); if (!u) continue;
      out.push({ user: await pub(u, me.id), last: c.last, unread: c.unread, blocked: bl.has(c.peer) });
    }
    return send(res, 200, { chats: out }, origin);
  }

  if (req.method === 'GET' && path === '/messages') {
    const peer = url.searchParams.get('peer') || '';
    const rows = await db.all('SELECT * FROM messages WHERE ((a=? AND b=?) OR (a=? AND b=?))' + HID + ' ORDER BY ts ASC LIMIT 500', [me.id, peer, peer, me.id, me.id]);
    const bl = await blockedSet(me.id);
    return send(res, 200, { messages: rows.filter((m) => !(m.a === peer && bl.has(peer))).map(msgOut) }, origin);
  }

  if (req.method === 'POST' && path === '/send') {
    if (limited('send:' + me.id, 120, 60000)) return send(res, 429, { error: 'بہت تیزی سے پیغام بھیج رہے ہیں۔' }, origin);
    const b = await readBody(req, 1200000);
    const to = String(b.to || ''); const type = String(b.type || 'text'); let body = String(b.body || '');
    if (!['text', 'image', 'call'].includes(type)) return send(res, 400, { error: 'غلط قسم۔' }, origin);
    if (type === 'text' && (!body.trim() || body.length > 4000)) return send(res, 400, { error: 'پیغام خالی یا بہت لمبا ہے۔' }, origin);
    if (type === 'image' && !(body.length < 900000 && /^data:image\/(jpeg|png|webp);base64,/.test(body))) return send(res, 400, { error: 'تصویر درست نہیں یا بہت بڑی ہے۔' }, origin);
    if (type === 'call' && body.length > 300) return send(res, 400, { error: 'غلط کال۔' }, origin);
    if (to === me.id) return send(res, 400, { error: 'خود کو پیغام نہیں بھیج سکتے۔' }, origin);
    const peer = await db.get('SELECT * FROM users WHERE id=?', [to]); if (!peer) return send(res, 404, { error: 'صارف نہیں ملا۔' }, origin);
    const reply = String(b.reply || '').slice(0, 80);
    const id = uuid(); const ts = now();
    const blocked = await blockedMe(me.id, to);
    const iBlocked = (await blockedSet(me.id)).has(to);
    if (iBlocked) return send(res, 403, { error: 'آپ نے یہ نمبر بلاک کیا ہوا ہے۔ پہلے اَن بلاک کریں۔' }, origin);
    await db.run('INSERT INTO messages(id,a,b,type,body,ts,st,rd,del,reply) VALUES(?,?,?,?,?,?,0,0,0,?)', [id, me.id, to, type, body, ts, reply]);
    let m = { id, a: me.id, b: to, type, body, ts, st: 0, rd: 0, del: 0, reply };
    if (!blocked && push(to, 'msg', { m: msgOut(m), from: await pub(me, to) })) {
      await db.run('UPDATE messages SET st=1 WHERE id=?', [id]); m.st = 1;
    }
    return send(res, 200, { m: msgOut(m) }, origin);
  }

  if (req.method === 'POST' && path === '/read') {
    const b = await readBody(req, 5000); const peer = String(b.peer || '');
    const rows = await db.all('SELECT id FROM messages WHERE a=? AND b=? AND rd=0 AND del=0', [peer, me.id]);
    if (rows.length) {
      await db.run('UPDATE messages SET rd=1 WHERE a=? AND b=? AND rd=0', [peer, me.id]);
      if (prv(me).readReceipts) {
        await db.run('UPDATE messages SET st=2 WHERE a=? AND b=? AND st<2', [peer, me.id]);
        if (!(await blockedMe(peer, me.id)) || true) push(peer, 'ticks', { ids: rows.map((r) => r.id), st: 2 });
      }
    }
    return send(res, 200, { ok: true }, origin);
  }

  if (req.method === 'POST' && path === '/delete') {
    const b = await readBody(req, 5000);
    const m = await db.get('SELECT * FROM messages WHERE id=?', [String(b.id || '')]);
    if (!m || (m.a !== me.id && m.b !== me.id)) return send(res, 404, { error: 'پیغام نہیں ملا۔' }, origin);
    if (b.all) {
      if (m.a !== me.id) return send(res, 403, { error: 'صرف اپنا بھیجا ہوا پیغام سب کے لیے مٹا سکتے ہیں۔' }, origin);
      await db.run('UPDATE messages SET del=1, body=? WHERE id=?', ['', m.id]);
      push(m.b, 'deleted', { id: m.id }); push(m.a, 'deleted', { id: m.id });
    } else {
      await db.run('INSERT INTO hidden(uid,mid) VALUES(?,?) ON CONFLICT DO NOTHING', [me.id, m.id]);
    }
    return send(res, 200, { ok: true }, origin);
  }

  if (req.method === 'POST' && path === '/clear') {
    const b = await readBody(req, 5000);
    const peer = b.peer ? String(b.peer) : null;
    const rows = peer ? await db.all('SELECT id FROM messages WHERE (a=? AND b=?) OR (a=? AND b=?)', [me.id, peer, peer, me.id])
      : await db.all('SELECT id FROM messages WHERE a=? OR b=?', [me.id, me.id]);
    for (const r of rows) await db.run('INSERT INTO hidden(uid,mid) VALUES(?,?) ON CONFLICT DO NOTHING', [me.id, r.id]);
    return send(res, 200, { ok: true }, origin);
  }

  if (req.method === 'POST' && path === '/typing') {
    const b = await readBody(req, 2000); const to = String(b.to || '');
    if (!(await blockedMe(me.id, to)) && !limited('ty:' + me.id, 60, 60000)) push(to, 'typing', { id: me.id });
    return send(res, 200, { ok: true }, origin);
  }

  if (req.method === 'POST' && path === '/block') {
    const b = await readBody(req, 2000); const id = String(b.id || '');
    if (id === me.id) return send(res, 400, { error: 'خود کو بلاک نہیں کر سکتے۔' }, origin);
    if (b.on) await db.run('INSERT INTO blocks(uid,bid) VALUES(?,?) ON CONFLICT DO NOTHING', [me.id, id]);
    else await db.run('DELETE FROM blocks WHERE uid=? AND bid=?', [me.id, id]);
    return send(res, 200, { ok: true }, origin);
  }

  if (req.method === 'GET' && path === '/blocked') {
    const ids = [...(await blockedSet(me.id))]; const out = [];
    for (const id of ids) { const u = await db.get('SELECT * FROM users WHERE id=?', [id]); if (u) out.push(await pub(u, me.id)); }
    return send(res, 200, { users: out }, origin);
  }

  if (req.method === 'POST' && path === '/status') {
    if (limited('st:' + me.id, 20, 3600000)) return send(res, 429, { error: 'بہت زیادہ اسٹیٹس۔' }, origin);
    const b = await readBody(req, 900000);
    const text = String(b.text || '').slice(0, 700); const img = String(b.img || ''); const bg = /^#[0-9a-fA-F]{6}$/.test(b.bg || '') ? b.bg : '#075E54';
    if (!text.trim() && !img) return send(res, 400, { error: 'اسٹیٹس خالی ہے۔' }, origin);
    if (img && !(img.length < 800000 && /^data:image\/(jpeg|png|webp);base64,/.test(img))) return send(res, 400, { error: 'تصویر درست نہیں۔' }, origin);
    await db.run('INSERT INTO statuses(id,uid,text,img,bg,ts) VALUES(?,?,?,?,?,?)', [uuid(), me.id, text, img, bg, now()]);
    return send(res, 200, { ok: true }, origin);
  }

  if (req.method === 'POST' && path === '/status/delete') {
    const b = await readBody(req, 2000);
    await db.run('DELETE FROM statuses WHERE id=? AND uid=?', [String(b.id || ''), me.id]);
    return send(res, 200, { ok: true }, origin);
  }

  if (req.method === 'GET' && path === '/statuses') {
    const since = now() - DAY;
    await db.run('DELETE FROM statuses WHERE ts<?', [since]).catch(() => {});
    const peers = (await db.all('SELECT DISTINCT CASE WHEN a=? THEN b ELSE a END AS p FROM messages WHERE a=? OR b=?', [me.id, me.id, me.id])).map((r) => r.p);
    const bl = await blockedSet(me.id);
    const mine = await db.all('SELECT * FROM statuses WHERE uid=? AND ts>? ORDER BY ts ASC', [me.id, since]);
    const others = [];
    for (const p of peers) {
      if (bl.has(p) || (await blockedMe(me.id, p))) continue;
      const rows = await db.all('SELECT * FROM statuses WHERE uid=? AND ts>? ORDER BY ts ASC', [p, since]);
      if (!rows.length) continue;
      const u = await db.get('SELECT * FROM users WHERE id=?', [p]);
      others.push({ user: await pub(u, me.id), items: rows.map((s) => ({ id: s.id, text: s.text, img: s.img, bg: s.bg, ts: Number(s.ts) })) });
    }
    others.sort((x, y) => y.items[y.items.length - 1].ts - x.items[x.items.length - 1].ts);
    return send(res, 200, { mine: mine.map((s) => ({ id: s.id, text: s.text, img: s.img, bg: s.bg, ts: Number(s.ts) })), others }, origin);
  }

  if (req.method === 'POST' && path === '/logout') {
    await db.run('DELETE FROM sessions WHERE token=?', [A.tok]);
    return send(res, 200, { ok: true }, origin);
  }

  if (req.method === 'POST' && path === '/delete-account') {
    const b = await readBody(req, 2000);
    if (hashPw(String(b.password || ''), me.salt) !== me.hash) return send(res, 401, { error: 'پاس ورڈ غلط ہے۔' }, origin);
    for (const t of [['sessions', 'uid'], ['blocks', 'uid'], ['statuses', 'uid'], ['hidden', 'uid']]) await db.run(`DELETE FROM ${t[0]} WHERE ${t[1]}=?`, [me.id]);
    await db.run('DELETE FROM blocks WHERE bid=?', [me.id]);
    await db.run('DELETE FROM messages WHERE a=? OR b=?', [me.id, me.id]);
    await db.run('DELETE FROM users WHERE id=?', [me.id]);
    return send(res, 200, { ok: true }, origin);
  }

  return send(res, 404, { error: 'not found' }, origin);
}

const H = {
  get db() { return db; }, now, uuid, crypto, send, readBody, limited, push, pub, prv, hashPw, cleanPhone,
  blockedSet, blockedMe
};
const ext = require('./ext.js')(H);
const reels = require('./reels.js')(H);

initDb().then(() => {
  const srv = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      const msg = e && e.message;
      if (!res.headersSent) send(res, msg === 'big' ? 413 : msg === 'json' ? 400 : 500, { error: msg === 'big' ? 'ڈیٹا بہت بڑا ہے۔' : 'سرور میں خرابی۔' }, req.headers.origin || '');
      if (!['big', 'json'].includes(msg)) console.error(e);
    });
  });
  srv.keepAliveTimeout = 65000;
  srv.listen(PORT, () => console.log('SSA api on', PORT));
}).catch((e) => { console.error('DB init failed', e); process.exit(1); });
