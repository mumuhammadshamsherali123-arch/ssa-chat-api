'use strict';
/* ADN+MSA reels: short videos, likes, comments */
module.exports = (H) => {
  const D = () => H.db;
  const R = (res, code, obj, origin) => H.send(res, code, obj, origin);
  const MAXV = 7000000;
  async function schema(d) {
    const T = [
      "CREATE TABLE IF NOT EXISTS reels(id TEXT PRIMARY KEY, uid TEXT NOT NULL, cap TEXT NOT NULL DEFAULT '', mime TEXT NOT NULL, vid TEXT NOT NULL, ts BIGINT NOT NULL)",
      'CREATE INDEX IF NOT EXISTS reels_ts ON reels(ts)',
      'CREATE TABLE IF NOT EXISTS rlikes(rid TEXT NOT NULL, uid TEXT NOT NULL, PRIMARY KEY(rid, uid))',
      'CREATE TABLE IF NOT EXISTS rcomm(id TEXT PRIMARY KEY, rid TEXT NOT NULL, uid TEXT NOT NULL, text TEXT NOT NULL, ts BIGINT NOT NULL)',
      'CREATE INDEX IF NOT EXISTS rcomm_r ON rcomm(rid, ts)'
    ];
    for (const s of T) await d.run(s);
  }
  async function auth(req, res, url, origin, me) {
    const path = url.pathname, M = req.method, d = D();
    if (!path.startsWith('/reel')) return false;
    const ok = (o) => { R(res, 200, o || { ok: true }, origin); return true; };
    const bad = (c, e) => { R(res, c, { error: e }, origin); return true; };

    if (M === 'GET' && path === '/reels') {
      const before = Number(url.searchParams.get('before')) || Date.now() + 1;
      const bl = await H.blockedSet(me.id);
      const rows = await d.all('SELECT id,uid,cap,ts FROM reels WHERE ts<? ORDER BY ts DESC LIMIT 25', [before]);
      const out = [];
      for (const r of rows) {
        if (bl.has(r.uid) || (await H.blockedMe(me.id, r.uid))) continue;
        const u = await d.get('SELECT * FROM users WHERE id=?', [r.uid]);
        if (!u) continue;
        const lk = await d.get('SELECT COUNT(*) AS n FROM rlikes WHERE rid=?', [r.id]);
        const mine = await d.get('SELECT 1 AS x FROM rlikes WHERE rid=? AND uid=?', [r.id, me.id]);
        const cm = await d.get('SELECT COUNT(*) AS n FROM rcomm WHERE rid=?', [r.id]);
        out.push({ id: r.id, cap: r.cap, ts: Number(r.ts), user: await H.pub(u, me.id), likes: Number(lk.n), liked: !!mine, comments: Number(cm.n), mine: r.uid === me.id });
      }
      return ok({ reels: out, next: rows.length ? Number(rows[rows.length - 1].ts) : 0 });
    }
    if (M === 'GET' && path === '/reel/v') {
      const r = await d.get('SELECT mime,vid FROM reels WHERE id=?', [String(url.searchParams.get('id') || '')]);
      if (!r) return bad(404, 'not found');
      const buf = Buffer.from(r.vid, 'base64'); const size = buf.length;
      const h = { 'Content-Type': r.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=3600' };
      if (origin === 'https://mumuhammadshamsherali123-arch.github.io') h['Access-Control-Allow-Origin'] = origin;
      const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
      if (m) {
        const a = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
        const b = m[1] === '' || m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
        if (a > b || a >= size) { res.writeHead(416, { 'Content-Range': 'bytes */' + size }); res.end(); return true; }
        h['Content-Range'] = `bytes ${a}-${b}/${size}`; h['Content-Length'] = b - a + 1;
        res.writeHead(206, h); res.end(buf.subarray(a, b + 1)); return true;
      }
      h['Content-Length'] = size; res.writeHead(200, h); res.end(buf); return true;
    }
    if (M === 'POST' && path === '/reel/new') {
      if (H.limited('reel:' + me.id, 8, 3600000)) return bad(429, 'بہت زیادہ ریلز، کچھ دیر بعد۔');
      const b = await H.readBody(req, MAXV + 5000);
      const v = String(b.video || ''); const mm = /^data:(video\/(?:mp4|webm|quicktime|3gpp|x-matroska))(?:;[^,]*)?;base64,([A-Za-z0-9+/=]+)$/.exec(v);
      if (!mm || v.length > MAXV) return bad(400, 'ویڈیو درست نہیں یا بہت بڑی ہے۔');
      await d.run('INSERT INTO reels(id,uid,cap,mime,vid,ts) VALUES(?,?,?,?,?,?)', [H.uuid(), me.id, String(b.cap || '').slice(0, 300), mm[1], mm[2], H.now()]);
      const old = await d.all('SELECT id FROM reels ORDER BY ts DESC LIMIT 100 OFFSET 80');
      for (const o of old) { await d.run('DELETE FROM reels WHERE id=?', [o.id]); await d.run('DELETE FROM rlikes WHERE rid=?', [o.id]); await d.run('DELETE FROM rcomm WHERE rid=?', [o.id]); }
      return ok();
    }
    if (M === 'POST' && path === '/reel/like') {
      const b = await H.readBody(req, 2000); const id = String(b.id || '');
      const has = await d.get('SELECT 1 AS x FROM rlikes WHERE rid=? AND uid=?', [id, me.id]);
      if (has) await d.run('DELETE FROM rlikes WHERE rid=? AND uid=?', [id, me.id]);
      else await d.run('INSERT INTO rlikes(rid,uid) VALUES(?,?)', [id, me.id]);
      const n = await d.get('SELECT COUNT(*) AS n FROM rlikes WHERE rid=?', [id]);
      return ok({ liked: !has, likes: Number(n.n) });
    }
    if (M === 'GET' && path === '/reel/comments') {
      const rows = await d.all('SELECT * FROM rcomm WHERE rid=? ORDER BY ts ASC LIMIT 200', [String(url.searchParams.get('id') || '')]);
      const out = [];
      for (const c of rows) { const u = await d.get('SELECT * FROM users WHERE id=?', [c.uid]); out.push({ id: c.id, text: c.text, ts: Number(c.ts), name: u ? u.name : '?', mine: c.uid === me.id }); }
      return ok({ comments: out });
    }
    if (M === 'POST' && path === '/reel/comment') {
      const b = await H.readBody(req, 3000); const t = String(b.text || '').trim().slice(0, 300);
      if (!t) return bad(400, 'خالی');
      await d.run('INSERT INTO rcomm(id,rid,uid,text,ts) VALUES(?,?,?,?,?)', [H.uuid(), String(b.id || ''), me.id, t, H.now()]);
      return ok();
    }
    if (M === 'POST' && path === '/reel/delete') {
      const b = await H.readBody(req, 2000); const id = String(b.id || '');
      await d.run('DELETE FROM reels WHERE id=? AND uid=?', [id, me.id]);
      return ok();
    }
    return false;
  }
  return { schema, auth };
};
