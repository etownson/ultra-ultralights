// Ultra Ultralights: online play off claude.ai on Cloudflare (Worker + one Durable Object per room).
// Replaces the Supabase backend. net/cloudflare-shim.js is the browser side.
//
//   POST /join            {room, pass, name, token?} -> {token, uid, room}   passphrase check, 1 s delay on a wrong guess
//   GET  /ws?token=&peer= WebSocket into the room's Durable Object: relay + who's here
//   GET  /profiles?ids=   {uid: {name}} for pilots of your room                (Authorization: Bearer <token>)
//   GET  /tt?course=&n=   best time-trial runs on a course, fastest first     (Bearer)
//   PUT  /tt              {course, t, rec}: your own best run                  (Bearer)
//
// Secrets (wrangler secret put ...):
//   ROOMS         JSON {"room-name": "passphrase", ...}
//   TOKEN_SECRET  any long random string; changing it signs everyone out
// A token names a pilot (random uid), a room and a fingerprint of that room's passphrase, so changing a
// room's passphrase in ROOMS locks out everyone who joined with the old one until they join again.

const COURSES = new Set(['tt', 'tt-lazy', 'tt-manic', 'tt-freaky']);
const MAX_MSG = 64 * 1024;           // one relayed message
const MAX_REC = 80000;               // one leaderboard run (ghost recording)
const enc = new TextEncoder();

const cors = {
  'Access-Control-Allow-Origin': '*',          // auth is a bearer token, never a cookie
  'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors } });
const fail = (status, message) => json({ error: message }, status);

const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
async function hmacKey(env) {
  if (!env.TOKEN_SECRET) throw new Error('TOKEN_SECRET is not set');
  return crypto.subtle.importKey('raw', enc.encode(env.TOKEN_SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function passPrint(room, pass) {
  return b64u(await crypto.subtle.digest('SHA-256', enc.encode('ulr|' + room + '|' + pass))).slice(0, 12);
}
function roomPass(env, room) {   // the room's passphrase, or undefined
  let all; try { all = JSON.parse(env.ROOMS || '{}'); } catch (e) { return undefined; }
  return all && Object.hasOwn(all, room) && typeof all[room] === 'string' ? all[room] : undefined;
}
function sameText(a, b) {   // compare without leaking how much matched
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) d |= (x[i] || 0) ^ (y[i] || 0);
  return d === 0;
}
async function sign(env, claims) {
  const body = b64u(enc.encode(JSON.stringify(claims)));
  return body + '.' + b64u(await crypto.subtle.sign('HMAC', await hmacKey(env), enc.encode(body)));
}
// -> {u, r, n} or null. Also null when the room is gone or its passphrase changed since the token was made.
async function verify(env, token) {
  if (!token || typeof token !== 'string') return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  try {
    if (!(await crypto.subtle.verify('HMAC', await hmacKey(env), unb64u(sig), enc.encode(body)))) return null;
    const c = JSON.parse(new TextDecoder().decode(unb64u(body)));
    const pass = roomPass(env, c.r);
    if (pass === undefined || c.v !== (await passPrint(c.r, pass))) return null;
    return c;
  } catch (e) { return null; }
}
const bearer = req => (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
const roomStub = (env, room) => env.ROOM.get(env.ROOM.idFromName(room));

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    if (url.pathname === '/join' && req.method === 'POST') {
      let a; try { a = await req.json(); } catch (e) { return fail(400, 'bad request'); }
      const room = String(a.room || '').trim().toLowerCase(), name = String(a.name || '').trim();
      if (name.length < 1 || name.length > 20) return fail(400, 'name must be 1-20 characters');
      const pass = roomPass(env, room);
      if (pass === undefined || !sameText(pass, a.pass || '')) {
        await new Promise(r => setTimeout(r, 1000));
        return fail(403, 'wrong room or passphrase');
      }
      const old = await verify(env, a.token);           // keep your pilot id (and leaderboard runs) when re-joining
      const uid = (old && old.u) || crypto.randomUUID();
      const claims = { u: uid, r: room, v: await passPrint(room, pass) };
      await roomStub(env, room).fetch('https://room/pilot', { method: 'POST', body: JSON.stringify({ uid, name }) });
      return json({ token: await sign(env, claims), uid, room });
    }

    if (!['/ws', '/profiles', '/tt'].includes(url.pathname)) return fail(404, 'not found');
    const tokenIn = url.pathname === '/ws' ? url.searchParams.get('token') : bearer(req);
    const me = await verify(env, tokenIn);
    if (!me) return fail(401, 'not a member of this room (join again)');
    const fwd = new Request('https://room' + url.pathname + url.search, req);
    fwd.headers.set('X-Pilot', me.u);
    const res = await roomStub(env, me.r).fetch(fwd);
    if (res.webSocket) return res;
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
    return out;
  } };

// One per room: pilots and leaderboard in its SQLite storage; WebSockets use the hibernation API, so an idle
// room costs nothing and a busy one is billed only for incoming messages (outgoing are free).
export class Room {
  constructor(ctx, env) {
    this.ctx = ctx; this.sql = ctx.storage.sql;
    this.sql.exec(`create table if not exists pilots (uid text primary key, name text not null, joined integer not null);
      create table if not exists tt (course text not null, uid text not null, t real not null, rec text not null,
        updated integer not null, primary key (course, uid));
      create index if not exists tt_course_t on tt (course, t);`);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"e":"ka"}', '{"e":"ka"}'));   // keepalive without waking
  }
  async fetch(req) {
    const url = new URL(req.url), uid = req.headers.get('X-Pilot');
    if (url.pathname === '/pilot' && req.method === 'POST') {
      const { uid: u, name } = await req.json();
      this.sql.exec('insert into pilots (uid, name, joined) values (?, ?, ?) on conflict (uid) do update set name = excluded.name', u, name, Date.now());
      this.sendPeers();
      return json({ ok: true });
    }
    if (!uid) return fail(401, 'no pilot');
    if (url.pathname === '/ws') {
      if (req.headers.get('Upgrade') !== 'websocket') return fail(426, 'expected a websocket');
      const peer = /^[a-z0-9]{2,16}$/i.test(url.searchParams.get('peer') || '') ? url.searchParams.get('peer') : 'p' + crypto.randomUUID().slice(0, 8);
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ p: peer, b: uid });
      pair[1].send(JSON.stringify({ e: 'hello', self: peer, peers: this.peers() }));
      this.sendPeers(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (url.pathname === '/profiles' && req.method === 'GET') {
      const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 200), out = {};
      if (ids.length) for (const r of this.sql.exec(`select uid, name from pilots where uid in (${ids.map(() => '?').join(',')})`, ...ids)) out[r.uid] = { name: r.name };
      return json(out);
    }
    if (url.pathname === '/tt' && req.method === 'GET') {
      const course = url.searchParams.get('course'), n = Math.max(1, Math.min(100, +url.searchParams.get('n') || 25));
      if (!COURSES.has(course)) return fail(400, 'unknown course');
      const rows = [...this.sql.exec('select uid, rec from tt where course = ? order by t limit ?', course, n)];
      return json(rows.map(r => ({ id: r.uid, rec: JSON.parse(r.rec) })));
    }
    if (url.pathname === '/tt' && req.method === 'PUT') {
      const text = await req.text();
      if (text.length > MAX_REC + 200) return fail(413, 'run too large');
      let a; try { a = JSON.parse(text); } catch (e) { return fail(400, 'bad request'); }
      const t = +(a.rec && a.rec.t);
      if (!COURSES.has(a.course) || !(t > 20 && t < 3600)) return fail(400, 'bad run');
      this.sql.exec(`insert into tt (course, uid, t, rec, updated) values (?, ?, ?, ?, ?)
        on conflict (course, uid) do update set t = excluded.t, rec = excluded.rec, updated = excluded.updated`, a.course, uid, t, JSON.stringify(a.rec), Date.now());
      return json({ ok: true });
    }
    return fail(404, 'not found');
  }
  peers() { return this.ctx.getWebSockets().map(ws => ws.deserializeAttachment()).filter(Boolean); }
  sendPeers(except) {
    const msg = JSON.stringify({ e: 'peers', peers: this.peers() });
    for (const ws of this.ctx.getWebSockets()) if (ws !== except) { try { ws.send(msg); } catch (e) {} }
  }
  // {e: topic, d: data} from a pilot -> {e, p: sender's peer, b: sender's pilot id, d} to everyone else in the room
  webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > MAX_MSG) return;
    let m; try { m = JSON.parse(msg); } catch (e) { return; }
    if (!m || typeof m.e !== 'string' || m.e === 'hello' || m.e === 'peers' || m.e === 'ka') return;
    const me = ws.deserializeAttachment(); if (!me) return;
    const out = JSON.stringify({ e: m.e, p: me.p, b: me.b, d: m.d });
    for (const o of this.ctx.getWebSockets()) if (o !== ws) { try { o.send(out); } catch (e) {} }
  }
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye'); } catch (e) {} this.left(ws); }
  webSocketError(ws) { this.left(ws); }
  left(ws) { try { ws.serializeAttachment(null); } catch (e) {} this.sendPeers(ws); }
}
