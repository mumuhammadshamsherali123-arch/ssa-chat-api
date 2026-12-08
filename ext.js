'use strict';
/* SSA part 1: groups, stars, archive, favourites, disappearing messages, recovery, voice/file */
module.exports = (H) => {
  const now = H.now, uuid = H.uuid, crypto = H.crypto;
  const R = (res, code, obj, origin) => H.send(res, code, obj, origin);
  const DISAP = [0, 86400, 604800, 7776000];
  const gk = (id) => 'g:' + id;
  const pk = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
  const D = () => H.db;

  async function schema(d) {
    const T = [
      'CREATE TABLE IF NOT EXISTS grp(id TEXT PRIMARY KEY, name TEXT NOT NULL, about TEXT NOT NULL DEFAULT \'\', dp TEXT NOT NULL DEFAULT \'\', owner TEXT NOT NULL, created BIGINT NOT NULL)',
      'CREATE TABLE IF NOT EXISTS grpm(gid TEXT NOT NULL, uid TEXT NOT NULL, admin INTEGER NOT NULL DEFAULT 0, joined BIGINT NOT NULL, PRIMARY KEY(gid, uid))',
      'CREATE TABLE IF NOT EXISTS greads(uid TEXT NOT NULL, gid TEXT NOT NULL, ts BIGINT NOT NULL, PRIMARY KEY(uid, gid))',
      'CREATE TABLE IF NOT EXISTS stars(uid TEXT NOT NULL, mid TEXT NOT NULL, PRIMARY KEY(uid, mid))',
      'CREATE TABLE IF NOT EXISTS archived(uid TEXT NOT NULL, peer TEXT NOT NULL, PRIMARY KEY(uid, peer))',
      'CREATE TABLE IF NOT EXISTS favs(uid TEXT NOT NULL, peer TEXT NOT NULL, PRIMARY KEY(uid, peer))',
      'CREATE TABLE IF NOT EXISTS disap(ckey TEXT PRIMARY KEY, secs INTEGER NOT NULL)'
    ];
    for (const s of T) await d.run(s);
    for (const s of ['ALTER TABLE messages ADD COLUMN exp BIGINT NOT NULL DEFAULT 0', 'ALTER TABLE users ADD COLUMN rhash TEXT NOT NULL DEFAULT \'\'', 'ALTER TABLE users ADD COLUMN rsalt TEXT NOT NULL DEFAULT \'\'']) {
      try { await d.run(s); } catch (e) { /* column exists */ }
    }
    setInterval(() => { D().run('DELETE FROM messages WHERE exp>0 AND exp<?', [now()]).catch(() => {}); }, 60000).unref();
  }

  const out = (m, stars) => ({ id: m.id, a: m.a, b: m.b, type: m.type, body: Number(m.del) ? '' : m.body, ts: Number(m.ts), st: Number(m.st), del: Number(m.del), reply: m.reply || '', exp: Number(m.exp || 0), star: stars ? stars.has(m.id) : false });
  const setOf = async (sql, p) => new Set((await D().all(sql, p)).map((r) => Object.values(r)[0]));
  const member = (gid, uid) => D().get('SELECT gid, admin, joined FROM grpm WHERE gid=? AND uid=?', [gid, uid]);
  const memberIds = async (gid) => (await D().all('SELECT uid FROM grpm WHERE gid=?', [gid])).map((r) => r.uid);
  const dpOk = (s) => s === '' || (typeof s === 'string' && s.length < 200000 && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(s));
  const AUDIO_RE = /^data:audio\/[a-z0-9.+-]+(;[a-z0-9=.,+-]+)*;base64,[A-Za-z0-9+/=]+$/i;
  const secsOf = async (ck) => { const r = await D().get('SELECT secs FROM disap WHERE ckey=?', [ck]); return r ? Number(r.secs) : 0; };

  async function groupInfo(gid, viewer) {
    const g = await D().get('SELECT * FROM grp WHERE id=?', [gid]); if (!g) return null;
    const ms = await D().all('SELECT uid, admin FROM grpm WHERE gid=? ORDER BY joined ASC', [gid]);
    const members = [];
    for (const m of ms) { const u = await D().get('SELECT * FROM users WHERE id=?', [m.uid]); if (u) { const p = await H.pub(u, viewer); p.admin = Number(m.admin) === 1; p.owner = g.owner === m.uid; members.push(p); } }
    return { id: gk(g.id), gid: g.id, name: g.name, about: g.about, dp: g.dp, owner: g.owner, created: Number(g.created), members };
  }
  async function pushTo(uids, ev, data, except) { for (const u of uids) if (u !== except) H.push(u, ev, data); }
  async function sysMsg(gid, me, obj) {
    const m = { id: uuid(), a: me.id, b: gk(gid), type: 'sys', body: JSON.stringify(obj), ts: now(), st: 1, rd: 0, del: 0, reply: '', exp: 0 };
    await D().run('INSERT INTO messages(id,a,b,type,body,ts,st,rd,del,reply,exp) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [m.id, m.a, m.b, m.type, m.body, m.ts, 1, 0, 0, '', 0]);
    const ids = await memberIds(gid); const g = await D().get('SELECT name FROM grp WHERE id=?', [gid]);
    for (const u of ids) H.push(u, 'msg', { m: out(m), from: await H.pub(me, u), group: { id: gk(gid), name: g ? g.name : '' } });
    return m;
  }
  async function leaveGroup(gid, uid) {
    await D().run('DELETE FROM grpm WHERE gid=? AND uid=?', [gid, uid]);
    const left = await D().all('SELECT uid, admin FROM grpm WHERE gid=? ORDER BY joined ASC', [gid]);
    if (!left.length) { await D().run('DELETE FROM grp WHERE id=?', [gid]); await D().run('DELETE FROM messages WHERE b=?', [gk(gid)]); return; }
    const g = await D().get('SELECT owner FROM grp WHERE id=?', [gid]);
    if (g && g.owner === uid) { const n = left.find((x) => Number(x.admin) === 1) || left[0]; await D().run('UPDATE grp SET owner=? WHERE id=?', [n.uid, gid]); await D().run('UPDATE grpm SET admin=1 WHERE gid=? AND uid=?', [gid, n.uid]); }
  }
  const newCode = () => { const a = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const b = crypto.randomBytes(12); let s = ''; for (let i = 0; i < 12; i++) { s += a[b[i] % a.length]; if (i % 4 === 3 && i < 11) s += '-'; } return s; };
  const codeHash = (c, salt) => H.hashPw(String(c).toUpperCase().replace(/[^A-Z0-9]/g, ''), salt);
  async function setRecovery(uid) { const code = newCode(); const salt = crypto.randomBytes(16).toString('hex'); await D().run('UPDATE users SET rhash=?, rsalt=? WHERE id=?', [codeHash(code, salt), salt, uid]); return code; }
  const same = (a, b) => { try { const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex'); return x.length === y.length && crypto.timingSafeEqual(x, y); } catch (e) { return false; } };

  /* ---------- public routes ---------- */
  async function pub(req, res, url, origin, ip) {
    const path = url.pathname;
    if (req.method === 'POST' && path === '/reset') {
      if (H.limited('reset:' + ip, 10, 900000)) { R(res, 429, { error: 'بہت زیادہ کوششیں۔ بعد میں کوشش کریں۔' }, origin); return true; }
      const b = await H.readBody(req, 5000); const phone = H.cleanPhone(b.phone); const pw = String(b.password || '');
      if (!phone) { R(res, 400, { error: 'فون نمبر درست نہیں۔' }, origin); return true; }
      if (pw.length < 6 || pw.length > 64) { R(res, 400, { error: 'نیا پاس ورڈ کم از کم 6 حروف کا ہو۔' }, origin); return true; }
      if (H.limited('resetp:' + phone, 5, 3600000)) { R(res, 429, { error: 'اس نمبر پر بہت کوششیں ہوئیں۔ ایک گھنٹے بعد کوشش کریں۔' }, origin); return true; }
      const u = await D().get('SELECT * FROM users WHERE phone=?', [phone]);
      if (!u || !u.rhash || !same(codeHash(b.code || '', u.rsalt), u.rhash)) { R(res, 401, { error: 'نمبر یا ریکوری کوڈ غلط ہے۔' }, origin); return true; }
      const salt = crypto.randomBytes(16).toString('hex');
      await D().run('UPDATE users SET salt=?, hash=? WHERE id=?', [salt, H.hashPw(pw, salt), u.id]);
      await D().run('DELETE FROM sessions WHERE uid=?', [u.id]);
      const code = await setRecovery(u.id);
      R(res, 200, { ok: true, code }, origin); return true;
    }
    return false;
  }

  /* ---------- authenticated routes ---------- */
  async function auth(req, res, url, origin, me, tok) {
    const path = url.pathname; const M = req.method; const d = D();
    const ok = (o) => { R(res, 200, o || { ok: true }, origin); return true; };
    const bad = (c, e) => { R(res, c, { error: e }, origin); return true; };

    if (M === 'POST' && path === '/recovery/new') {
      const b = await H.readBody(req, 3000);
      if (!same(H.hashPw(String(b.password || ''), me.salt), me.hash)) return bad(401, 'پاس ورڈ غلط ہے۔');
      return ok({ code: await setRecovery(me.id) });
    }
    if (M === 'POST' && path === '/password') {
      const b = await H.readBody(req, 3000); const np = String(b.new || '');
      if (!same(H.hashPw(String(b.old || ''), me.salt), me.hash)) return bad(401, 'پرانا پاس ورڈ غلط ہے۔');
      if (np.length < 6 || np.length > 64) return bad(400, 'نیا پاس ورڈ کم از کم 6 حروف کا ہو۔');
      const salt = crypto.randomBytes(16).toString('hex');
      await d.run('UPDATE users SET salt=?, hash=? WHERE id=?', [salt, H.hashPw(np, salt), me.id]);
      await d.run('DELETE FROM sessions WHERE uid=? AND token<>?', [me.id, tok]);
      return ok();
    }
    if (M === 'POST' && path === '/delete-account') {
      const b = await H.readBody(req, 2000);
      if (!same(H.hashPw(String(b.password || ''), me.salt), me.hash)) return bad(401, 'پاس ورڈ غلط ہے۔');
      for (const g of await d.all('SELECT gid FROM grpm WHERE uid=?', [me.id])) await leaveGroup(g.gid, me.id);
      for (const t of ['sessions', 'blocks', 'statuses', 'hidden', 'stars', 'archived', 'favs', 'greads']) await d.run('DELETE FROM ' + t + ' WHERE uid=?', [me.id]);
      await d.run('DELETE FROM blocks WHERE bid=?', [me.id]);
      await d.run('DELETE FROM messages WHERE a=? OR b=?', [me.id, me.id]);
      await d.run('DELETE FROM users WHERE id=?', [me.id]);
      return ok();
    }

    /* ----- messages ----- */
    if (M === 'POST' && path === '/send') {
      if (H.limited('send:' + me.id, 120, 60000)) return bad(429, 'بہت تیزی سے پیغام بھیج رہے ہیں۔');
      const b = await H.readBody(req, 1300000);
      const to = String(b.to || ''), type = String(b.type || 'text'), body = String(b.body || ''), reply = String(b.reply || '').slice(0, 80);
      if (!['text', 'image', 'call', 'audio', 'file'].includes(type)) return bad(400, 'غلط قسم۔');
      if (type === 'text' && (!body.trim() || body.length > 4000)) return bad(400, 'پیغام خالی یا بہت لمبا ہے۔');
      if (type === 'image' && !(body.length < 900000 && /^data:image\/(jpeg|png|webp);base64,/.test(body))) return bad(400, 'تصویر درست نہیں یا بہت بڑی ہے۔');
      if (type === 'call' && body.length > 300) return bad(400, 'غلط کال۔');
      if (type === 'audio' && !(body.length < 900000 && AUDIO_RE.test(body))) return bad(400, 'آواز درست نہیں یا بہت لمبی ہے۔');
      if (type === 'file') {
        let f; try { f = JSON.parse(body); } catch (e) { f = null; }
        if (!f || typeof f.n !== 'string' || f.n.length > 120 || typeof f.d !== 'string' || !/^data:[a-z0-9.+\/-]*(;[a-z0-9=.,+-]+)*;base64,[A-Za-z0-9+/=]*$/i.test(f.d) || body.length > 980000) return bad(400, 'فائل درست نہیں یا بہت بڑی ہے (زیادہ سے زیادہ تقریباً 700 KB)۔');
      }
      const id = uuid(), ts = now();
      if (to.startsWith('g:')) {
        const gid = to.slice(2); if (!(await member(gid, me.id))) return bad(403, 'آپ اس گروپ کے رکن نہیں۔');
        if (type === 'call') return bad(400, 'گروپ میں کال ابھی دستیاب نہیں۔');
        const secs = await secsOf(to); const exp = secs ? ts + secs * 1000 : 0;
        await d.run('INSERT INTO messages(id,a,b,type,body,ts,st,rd,del,reply,exp) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [id, me.id, to, type, body, ts, 1, 0, 0, reply, exp]);
        const m = { id, a: me.id, b: to, type, body, ts, st: 1, rd: 0, del: 0, reply, exp };
        const g = await d.get('SELECT name FROM grp WHERE id=?', [gid]);
        for (const u of await memberIds(gid)) if (u !== me.id) H.push(u, 'msg', { m: out(m), from: await H.pub(me, u), group: { id: to, name: g.name } });
        return ok({ m: out(m) });
      }
      if (to === me.id) return bad(400, 'خود کو پیغام نہیں بھیج سکتے۔');
      const peer = await d.get('SELECT * FROM users WHERE id=?', [to]); if (!peer) return bad(404, 'صارف نہیں ملا۔');
      if ((await H.blockedSet(me.id)).has(to)) return bad(403, 'آپ نے یہ نمبر بلاک کیا ہوا ہے۔ پہلے اَن بلاک کریں۔');
      const blocked = await H.blockedMe(me.id, to);
      const secs = await secsOf(pk(me.id, to)); const exp = secs ? ts + secs * 1000 : 0;
      await d.run('INSERT INTO messages(id,a,b,type,body,ts,st,rd,del,reply,exp) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [id, me.id, to, type, body, ts, 0, 0, 0, reply, exp]);
      const m = { id, a: me.id, b: to, type, body, ts, st: 0, rd: 0, del: 0, reply, exp };
      if (!blocked && H.push(to, 'msg', { m: out(m), from: await H.pub(me, to) })) { await d.run('UPDATE messages SET st=1 WHERE id=?', [id]); m.st = 1; }
      return ok({ m: out(m) });
    }

    if (M === 'GET' && path === '/chats') {
      const t = now();
      const gm = await d.all('SELECT gid, joined FROM grpm WHERE uid=?', [me.id]);
      const joined = {}; gm.forEach((r) => { joined[gk(r.gid)] = Number(r.joined); });
      const keys = Object.keys(joined);
      const rows = await d.all('SELECT * FROM messages WHERE (a=? OR b=?' + (keys.length ? ' OR b IN (' + keys.map(() => '?').join(',') + ')' : '') + ') AND (exp=0 OR exp>?) AND id NOT IN (SELECT mid FROM hidden WHERE uid=?) ORDER BY ts DESC LIMIT 4000', [me.id, me.id, ...keys, t, me.id]);
      const bl = await H.blockedSet(me.id);
      const greads = {}; (await d.all('SELECT gid, ts FROM greads WHERE uid=?', [me.id])).forEach((r) => { greads[gk(r.gid)] = Number(r.ts); });
      const arch = await setOf('SELECT peer FROM archived WHERE uid=?', [me.id]);
      const fav = await setOf('SELECT peer FROM favs WHERE uid=?', [me.id]);
      const map = new Map();
      for (const m of rows) {
        const isG = m.b.startsWith('g:');
        if (isG && Number(m.ts) < (joined[m.b] || 0)) continue;
        const peer = isG ? m.b : (m.a === me.id ? m.b : m.a);
        let c = map.get(peer); if (!c) { c = { peer, isG, last: out(m), unread: 0 }; map.set(peer, c); }
        if (m.type === 'sys' || Number(m.del) || m.a === me.id) continue;
        if (isG) { if (Number(m.ts) > (greads[peer] || 0)) c.unread++; }
        else if (!Number(m.rd) && !bl.has(m.a)) c.unread++;
      }
      const list = [];
      for (const c of map.values()) {
        if (c.isG) { const g = await d.get('SELECT id,name,dp FROM grp WHERE id=?', [c.peer.slice(2)]); if (!g) continue; list.push({ kind: 'group', key: c.peer, group: { id: c.peer, name: g.name, dp: g.dp }, last: c.last, unread: c.unread, archived: arch.has(c.peer), fav: fav.has(c.peer) }); }
        else { const u = await d.get('SELECT * FROM users WHERE id=?', [c.peer]); if (!u) continue; list.push({ kind: 'user', key: c.peer, user: await H.pub(u, me.id), last: c.last, unread: c.unread, blocked: bl.has(c.peer), archived: arch.has(c.peer), fav: fav.has(c.peer) }); }
      }
      return ok({ chats: list });
    }

    if (M === 'GET' && path === '/messages') {
      const peer = url.searchParams.get('peer') || ''; const t = now();
      const stars = await setOf('SELECT mid FROM stars WHERE uid=?', [me.id]);
      if (peer.startsWith('g:')) {
        const mm = await member(peer.slice(2), me.id); if (!mm) return bad(403, 'آپ اس گروپ کے رکن نہیں۔');
        const rows = await d.all('SELECT * FROM messages WHERE b=? AND ts>=? AND (exp=0 OR exp>?) AND id NOT IN (SELECT mid FROM hidden WHERE uid=?) ORDER BY ts ASC LIMIT 500', [peer, Number(mm.joined), t, me.id]);
        const names = {}; for (const id of new Set(rows.map((r) => r.a))) { const u = await d.get('SELECT id,name,phone FROM users WHERE id=?', [id]); if (u) names[id] = { name: u.name, phone: u.phone }; }
        return ok({ messages: rows.map((m) => out(m, stars)), names, disap: await secsOf(peer) });
      }
      const rows = await d.all('SELECT * FROM messages WHERE ((a=? AND b=?) OR (a=? AND b=?)) AND (exp=0 OR exp>?) AND id NOT IN (SELECT mid FROM hidden WHERE uid=?) ORDER BY ts ASC LIMIT 500', [me.id, peer, peer, me.id, t, me.id]);
      const bl = await H.blockedSet(me.id);
      return ok({ messages: rows.filter((m) => !(m.a === peer && bl.has(peer))).map((m) => out(m, stars)), disap: await secsOf(pk(me.id, peer)) });
    }

    if (M === 'POST' && path === '/read') {
      const b = await H.readBody(req, 5000); const peer = String(b.peer || '');
      if (peer.startsWith('g:')) { await d.run('INSERT INTO greads(uid,gid,ts) VALUES(?,?,?) ON CONFLICT(uid,gid) DO UPDATE SET ts=?', [me.id, peer.slice(2), now(), now()]); return ok(); }
      const rows = await d.all('SELECT id FROM messages WHERE a=? AND b=? AND rd=0 AND del=0', [peer, me.id]);
      if (rows.length) {
        await d.run('UPDATE messages SET rd=1 WHERE a=? AND b=? AND rd=0', [peer, me.id]);
        if (H.prv(me).readReceipts) { await d.run('UPDATE messages SET st=2 WHERE a=? AND b=? AND st<2', [peer, me.id]); H.push(peer, 'ticks', { ids: rows.map((r) => r.id), st: 2 }); }
      }
      return ok();
    }

    if (M === 'POST' && path === '/readall') {
      const rows = await d.all('SELECT id, a FROM messages WHERE b=? AND rd=0 AND del=0', [me.id]);
      if (rows.length) {
        await d.run('UPDATE messages SET rd=1 WHERE b=? AND rd=0', [me.id]);
        if (H.prv(me).readReceipts) {
          await d.run('UPDATE messages SET st=2 WHERE b=? AND st<2', [me.id]);
          const by = {}; rows.forEach((r) => { (by[r.a] = by[r.a] || []).push(r.id); });
          Object.keys(by).forEach((a) => H.push(a, 'ticks', { ids: by[a], st: 2 }));
        }
      }
      for (const g of await d.all('SELECT gid FROM grpm WHERE uid=?', [me.id])) await d.run('INSERT INTO greads(uid,gid,ts) VALUES(?,?,?) ON CONFLICT(uid,gid) DO UPDATE SET ts=?', [me.id, g.gid, now(), now()]);
      return ok();
    }

    if (M === 'POST' && path === '/delete') {
      const b = await H.readBody(req, 5000);
      const m = await d.get('SELECT * FROM messages WHERE id=?', [String(b.id || '')]);
      if (!m) return bad(404, 'پیغام نہیں ملا۔');
      const isG = m.b.startsWith('g:');
      if (isG ? !(await member(m.b.slice(2), me.id)) : (m.a !== me.id && m.b !== me.id)) return bad(404, 'پیغام نہیں ملا۔');
      if (b.all) {
        let allowed = m.a === me.id;
        if (isG && !allowed) { const mm = await member(m.b.slice(2), me.id); allowed = mm && Number(mm.admin) === 1; }
        if (!allowed) return bad(403, 'صرف اپنا بھیجا ہوا پیغام سب کے لیے مٹا سکتے ہیں۔');
        await d.run('UPDATE messages SET del=1, body=? WHERE id=?', ['', m.id]);
        const targets = isG ? await memberIds(m.b.slice(2)) : [m.a, m.b];
        targets.forEach((u) => H.push(u, 'deleted', { id: m.id }));
      } else await d.run('INSERT INTO hidden(uid,mid) VALUES(?,?) ON CONFLICT DO NOTHING', [me.id, m.id]);
      return ok();
    }

    if (M === 'POST' && path === '/clear') {
      const b = await H.readBody(req, 5000); const peer = b.peer ? String(b.peer) : null;
      let rows;
      if (peer && peer.startsWith('g:')) rows = await d.all('SELECT id FROM messages WHERE b=?', [peer]);
      else if (peer) rows = await d.all('SELECT id FROM messages WHERE (a=? AND b=?) OR (a=? AND b=?)', [me.id, peer, peer, me.id]);
      else rows = await d.all('SELECT id FROM messages WHERE a=? OR b=? OR b IN (SELECT \'g:\' || gid FROM grpm WHERE uid=?)', [me.id, me.id, me.id]);
      for (const r of rows) await d.run('INSERT INTO hidden(uid,mid) VALUES(?,?) ON CONFLICT DO NOTHING', [me.id, r.id]);
      return ok();
    }

    /* ----- star / archive / favourite / disappearing ----- */
    if (M === 'POST' && path === '/star') {
      const b = await H.readBody(req, 2000); const id = String(b.id || '');
      if (b.on) await d.run('INSERT INTO stars(uid,mid) VALUES(?,?) ON CONFLICT DO NOTHING', [me.id, id]); else await d.run('DELETE FROM stars WHERE uid=? AND mid=?', [me.id, id]);
      return ok();
    }
    if (M === 'GET' && path === '/starred') {
      const rows = await d.all('SELECT m.* FROM messages m JOIN stars s ON s.mid=m.id WHERE s.uid=? AND m.del=0 ORDER BY m.ts DESC LIMIT 200', [me.id]);
      const items = [];
      for (const m of rows) {
        const isG = m.b.startsWith('g:');
        if (isG && !(await member(m.b.slice(2), me.id))) continue;
        if (!isG && m.a !== me.id && m.b !== me.id) continue;
        const key = isG ? m.b : (m.a === me.id ? m.b : m.a);
        let chat;
        if (isG) { const g = await d.get('SELECT name FROM grp WHERE id=?', [key.slice(2)]); chat = { key, name: g ? g.name : '', group: true }; }
        else { const u = await d.get('SELECT name FROM users WHERE id=?', [key]); chat = { key, name: u ? u.name : '', group: false }; }
        const s = await d.get('SELECT name FROM users WHERE id=?', [m.a]);
        items.push({ m: out(m, new Set([m.id])), chat, from: s ? s.name : '' });
      }
      return ok({ items });
    }
    if (M === 'POST' && (path === '/archive' || path === '/fav')) {
      const b = await H.readBody(req, 2000); const peer = String(b.peer || ''); const tb = path === '/archive' ? 'archived' : 'favs';
      if (b.on) await d.run('INSERT INTO ' + tb + '(uid,peer) VALUES(?,?) ON CONFLICT DO NOTHING', [me.id, peer]); else await d.run('DELETE FROM ' + tb + ' WHERE uid=? AND peer=?', [me.id, peer]);
      return ok();
    }
    if (M === 'POST' && path === '/disappear') {
      const b = await H.readBody(req, 2000); const peer = String(b.peer || ''); const secs = Number(b.secs);
      if (!DISAP.includes(secs)) return bad(400, 'غلط مدت۔');
      const body = JSON.stringify({ k: 'disap', by: me.name, secs });
      const mk = (to) => ({ id: uuid(), a: me.id, b: to, type: 'sys', body, ts: now(), st: 1, rd: 1, del: 0, reply: '', exp: 0 });
      let m, ck, targets;
      if (peer.startsWith('g:')) { if (!(await member(peer.slice(2), me.id))) return bad(403, 'آپ اس گروپ کے رکن نہیں۔'); ck = peer; m = mk(peer); targets = (await memberIds(peer.slice(2))); }
      else { if (!(await d.get('SELECT id FROM users WHERE id=?', [peer]))) return bad(404, 'صارف نہیں ملا۔'); ck = pk(me.id, peer); m = mk(peer); targets = [me.id, peer]; }
      await d.run('INSERT INTO disap(ckey,secs) VALUES(?,?) ON CONFLICT(ckey) DO UPDATE SET secs=?', [ck, secs, secs]);
      await d.run('INSERT INTO messages(id,a,b,type,body,ts,st,rd,del,reply,exp) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [m.id, m.a, m.b, m.type, m.body, m.ts, 1, 1, 0, '', 0]);
      for (const u of targets) H.push(u, 'msg', { m: out(m), from: await H.pub(me, u), group: peer.startsWith('g:') ? { id: peer, name: '' } : undefined });
      return ok({ m: out(m) });
    }

    /* ----- groups ----- */
    if (M === 'POST' && path === '/group/create') {
      if (H.limited('gc:' + me.id, 10, 3600000)) return bad(429, 'بہت زیادہ گروپ بنائے۔ بعد میں کوشش کریں۔');
      const b = await H.readBody(req, 300000); const name = String(b.name || '').trim().slice(0, 40);
      if (!name) return bad(400, 'گروپ کا نام لکھیں۔');
      if (!dpOk(b.dp || '')) return bad(400, 'تصویر درست نہیں۔');
      const phones = Array.isArray(b.phones) ? b.phones.slice(0, 60) : []; const ids = new Set(); const missing = [];
      for (const p of phones) { const ph = H.cleanPhone(p); if (!ph) { missing.push(String(p)); continue; } const u = await d.get('SELECT id FROM users WHERE phone=?', [ph]); if (!u) missing.push(ph); else if (u.id !== me.id) ids.add(u.id); }
      const gid = uuid(), t = now();
      await d.run('INSERT INTO grp(id,name,about,dp,owner,created) VALUES(?,?,?,?,?,?)', [gid, name, '', b.dp || '', me.id, t]);
      await d.run('INSERT INTO grpm(gid,uid,admin,joined) VALUES(?,?,1,?)', [gid, me.id, t]);
      for (const u of ids) await d.run('INSERT INTO grpm(gid,uid,admin,joined) VALUES(?,?,0,?)', [gid, u, t]);
      await sysMsg(gid, me, { k: 'created', by: me.name, name });
      return ok({ group: await groupInfo(gid, me.id), missing });
    }
    if (M === 'GET' && path === '/group') {
      const gid = (url.searchParams.get('id') || '').replace(/^g:/, '');
      if (!(await member(gid, me.id))) return bad(403, 'آپ اس گروپ کے رکن نہیں۔');
      return ok({ group: await groupInfo(gid, me.id) });
    }
    if (M === 'POST' && path.startsWith('/group/')) {
      const b = await H.readBody(req, 400000); const gid = String(b.id || '').replace(/^g:/, '');
      const mm = await member(gid, me.id); if (!mm) return bad(403, 'آپ اس گروپ کے رکن نہیں۔');
      const isAdmin = Number(mm.admin) === 1; const sub = path.slice(7);
      const refresh = async () => { const info = await groupInfo(gid, me.id); (await memberIds(gid)).forEach((u) => H.push(u, 'ginfo', { id: gk(gid), name: info.name })); return info; };
      if (sub === 'leave') { await sysMsg(gid, me, { k: 'left', by: me.name }); await leaveGroup(gid, me.id); await refresh().catch(() => {}); return ok(); }
      if (!isAdmin) return bad(403, 'یہ کام صرف ایڈمن کر سکتا ہے۔');
      if (sub === 'update') {
        const g = await d.get('SELECT * FROM grp WHERE id=?', [gid]);
        const name = b.name === undefined ? g.name : String(b.name).trim().slice(0, 40) || g.name;
        const about = b.about === undefined ? g.about : String(b.about).slice(0, 200);
        const dp = b.dp === undefined ? g.dp : b.dp; if (!dpOk(dp)) return bad(400, 'تصویر درست نہیں۔');
        await d.run('UPDATE grp SET name=?, about=?, dp=? WHERE id=?', [name, about, dp, gid]);
        if (name !== g.name) await sysMsg(gid, me, { k: 'rename', by: me.name, name });
        return ok({ group: await refresh() });
      }
      if (sub === 'add') {
        const ph = H.cleanPhone(b.phone); if (!ph) return bad(400, 'فون نمبر درست نہیں۔');
        const u = await d.get('SELECT * FROM users WHERE phone=?', [ph]); if (!u) return bad(404, 'یہ نمبر SSA پر رجسٹر نہیں ہے۔');
        if (await member(gid, u.id)) return bad(409, 'یہ پہلے سے گروپ میں ہے۔');
        if ((await memberIds(gid)).length >= 100) return bad(400, 'گروپ میں زیادہ سے زیادہ 100 رکن۔');
        await d.run('INSERT INTO grpm(gid,uid,admin,joined) VALUES(?,?,0,?)', [gid, u.id, now()]);
        await sysMsg(gid, me, { k: 'add', by: me.name, who: u.name });
        return ok({ group: await refresh() });
      }
      if (sub === 'remove' || sub === 'admin') {
        const uid = String(b.uid || ''); const g = await d.get('SELECT owner FROM grp WHERE id=?', [gid]);
        const tm = await member(gid, uid); if (!tm) return bad(404, 'رکن نہیں ملا۔');
        if (uid === g.owner) return bad(403, 'گروپ بنانے والے کو نہیں ہٹا سکتے۔');
        const u = await d.get('SELECT name FROM users WHERE id=?', [uid]);
        if (sub === 'remove') {
          await sysMsg(gid, me, { k: 'remove', by: me.name, who: u ? u.name : '' });
          await d.run('DELETE FROM grpm WHERE gid=? AND uid=?', [gid, uid]); H.push(uid, 'ginfo', { id: gk(gid), removed: true });
        } else await d.run('UPDATE grpm SET admin=? WHERE gid=? AND uid=?', [b.on ? 1 : 0, gid, uid]);
        return ok({ group: await refresh() });
      }
    }
    return false;
  }
  return { schema, pub, auth };
};
