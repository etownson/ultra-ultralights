// A stand-in for the Cloudflare Worker in cloudflare/ (same HTTP + WebSocket protocol), on the harness's virtual clock
// and bus, so net/cloudflare-shim.js can be tested headless. Relayed messages cross with 40–90 ms latency.
// Counts incoming WebSocket messages, which is what Cloudflare bills (20 messages = 1 Durable Object request).
// The real Worker has its own end-to-end checks: cloudflare/test.mjs.
const ROOMS = { friends: 'pw' };
const shared = { pilots: {}, tt: {}, sockets: [], incoming: 0 };
let nextUid = 0;
const tokens = {};   // token -> {u, r}
function makeCloudflare(bus, clock) {
  const res = (status, body) => ({ ok: status < 300, status, json: async () => JSON.parse(JSON.stringify(body)) });
  const peers = room => shared.sockets.filter(s => s.room === room && s.open).map(s => ({ p: s.peer, b: s.uid }));
  const deliver = (s, msg, lat = 40 + Math.random() * 50) => { const data = JSON.stringify(msg); bus.q.push({ at: clock.t + lat, fn: () => s.open && s.ws.onmessage && s.ws.onmessage({ data }) }); };
  const sendPeers = room => { for (const s of shared.sockets) if (s.room === room && s.open) deliver(s, { e: 'peers', peers: peers(room) }, 20); };
  async function fetch(url, opt = {}) {
    const u = new URL(url), body = opt.body ? JSON.parse(opt.body) : null;
    const me = tokens[((opt.headers || {}).Authorization || '').replace('Bearer ', '')];
    if (u.pathname === '/join') {
      const room = String(body.room).trim().toLowerCase();
      if (!Object.hasOwn(ROOMS, room) || ROOMS[room] !== body.pass) return res(403, { error: 'wrong room or passphrase' });
      const uid = (tokens[body.token] && tokens[body.token].u) || 'u' + nextUid++, token = 'tok-' + uid + '-' + room;
      tokens[token] = { u: uid, r: room }; shared.pilots[uid] = { room, name: body.name };
      return res(200, { token, uid, room });
    }
    if (!me) return res(401, { error: 'not a member of this room (join again)' });
    if (u.pathname === '/profiles') {
      const out = {}; for (const id of u.searchParams.get('ids').split(',')) { const p = shared.pilots[id]; if (p && p.room === me.r) out[id] = { name: p.name }; }
      return res(200, out);
    }
    if (u.pathname === '/tt' && opt.method === 'PUT') { shared.tt[me.r + '/' + body.course + '/' + me.u] = { course: body.course, room: me.r, id: me.u, rec: body.rec }; return res(200, { ok: true }); }
    if (u.pathname === '/tt') {
      const c = u.searchParams.get('course'), n = +u.searchParams.get('n');
      return res(200, Object.values(shared.tt).filter(r => r.room === me.r && r.course === c).sort((a, b) => a.rec.t - b.rec.t).slice(0, n).map(r => ({ id: r.id, rec: r.rec })));
    }
    return res(404, { error: 'not found' });
  }
  class WebSocket {
    constructor(url) {
      const u = new URL(url), me = tokens[u.searchParams.get('token')];
      this.readyState = 0;
      const s = { ws: this, room: me && me.r, uid: me && me.u, peer: u.searchParams.get('peer'), open: false };
      this._s = s;
      bus.q.push({ at: clock.t + 30, fn: () => {
        if (!me) { this.readyState = 3; this.onclose && this.onclose({ code: 1006 }); return; }
        s.open = true; this.readyState = 1; shared.sockets.push(s);
        this.onopen && this.onopen({});
        deliver(s, { e: 'hello', self: s.peer, peers: peers(s.room) }, 5);
        for (const o of shared.sockets) if (o !== s && o.room === s.room && o.open) deliver(o, { e: 'peers', peers: peers(s.room) }, 20);
      } });
    }
    send(text) {
      const s = this._s; if (!s.open) throw new Error('not open');
      shared.incoming++;
      const m = JSON.parse(text); if (m.e === 'ka') return deliver(s, { e: 'ka' }, 20);
      for (const o of shared.sockets) if (o !== s && o.room === s.room && o.open) deliver(o, { e: m.e, p: s.peer, b: s.uid, d: m.d });
    }
    close() { const s = this._s; if (!s.open) return; s.open = false; this.readyState = 3; sendPeers(s.room); this.onclose && this.onclose({ code: 1000 }); }
  }
  return { fetch, WebSocket };
}
module.exports = { makeCloudflare, shared };
