// End-to-end checks against a running Worker: `npx wrangler dev` (uses .dev.vars: room "friends" / "pw",
// room "other" / "pw2"), then `node test.mjs [base url]`.
const BASE = process.argv[2] || 'http://127.0.0.1:8787';
const WS = BASE.replace(/^http/, 'ws');
let bad = 0;
const ok = (cond, what) => { console.log((cond ? 'ok   ' : 'FAIL ') + what); if (!cond) bad++; };
const post = (path, body, token) => fetch(BASE + path, { method: path === '/tt' ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) });
const get = (path, token) => fetch(BASE + path, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
const join = async (room, pass, name, token) => { const r = await post('/join', { room, pass, name, token }); return { status: r.status, ...(await r.json()) }; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
function open(token, peer) {
  const ws = new WebSocket(`${WS}/ws?token=${encodeURIComponent(token)}&peer=${peer}`), msgs = [];
  ws.onmessage = e => msgs.push(JSON.parse(e.data));
  return new Promise((res, rej) => { ws.onopen = () => res({ ws, msgs }); ws.onerror = () => rej(new Error('ws failed')); });
}

const t0 = Date.now(), wrong = await join('friends', 'nope', 'Mallory');
ok(wrong.status === 403 && Date.now() - t0 >= 900, 'wrong passphrase refused after ~1 s');
ok((await join('constructor', 'x', 'M')).status === 403, 'room names from Object.prototype refused');
ok((await join('friends', 'pw', '')).status === 400, 'empty name refused');
const A = await join('friends', 'pw', 'Eric'), B = await join('Friends ', 'pw', 'Bob'), X = await join('other', 'pw2', 'Xena');
ok(A.status === 200 && B.status === 200 && A.uid !== B.uid && B.room === 'friends', 'two pilots join (room name trimmed, lower-cased)');
const A2 = await join('friends', 'pw', 'Eric the Red', A.token);
ok(A2.uid === A.uid, 'joining again with your token keeps your pilot id');

ok((await get('/profiles?ids=' + A.uid)).status === 401, 'no token: 401');
ok((await get('/profiles?ids=' + A.uid, A.token.slice(0, -2) + 'xx')).status === 401, 'tampered token: 401');
ok((await post('/pilot', { uid: B.uid, name: 'pwned' }, A.token)).status === 404, 'internal /pilot not reachable from outside');
const prof = await (await get(`/profiles?ids=${A.uid},${B.uid},${X.uid}`, B.token)).json();
ok(prof[A.uid]?.name === 'Eric the Red' && prof[B.uid]?.name === 'Bob' && !prof[X.uid], 'profiles: names in your room only');

// leaderboard
ok((await post('/tt', { course: 'tt', rec: { t: 5 } }, A.token)).status === 400, 'implausible time refused');
ok((await post('/tt', { course: 'nope', rec: { t: 50 } }, A.token)).status === 400, 'unknown course refused');
ok((await post('/tt', { course: 'tt', rec: { t: 61.5, g: [1, 2] } }, A.token)).ok, 'Eric posts a run');
ok((await post('/tt', { course: 'tt', rec: { t: 55 } }, B.token)).ok, 'Bob posts a run');
ok((await post('/tt', { course: 'tt', rec: { t: 70 } }, X.token)).ok, 'Xena (other room) posts a run');
const board = await (await get('/tt?course=tt&n=10', A.token)).json();
const ids = board.map(r => r.id), ts = board.map(r => r.rec.t);
ok(ids.indexOf(B.uid) >= 0 && ids.indexOf(B.uid) < ids.indexOf(A.uid) && !ids.includes(X.uid) && ts.every((t, i) => !i || ts[i - 1] <= t)
  && board.find(r => r.id === A.uid).rec.g[1] === 2, 'leaderboard: this room only, fastest first, rec intact');
ok((await post('/tt', { course: 'tt', rec: { t: 1, pad: 'x'.repeat(90000) } }, A.token)).status === 413, 'oversized run refused');

// live room
const a = await open(A.token, 'pa1'), b = await open(B.token, 'pb1'), x = await open(X.token, 'px1');
await sleep(300);
ok(a.msgs[0]?.e === 'hello' && a.msgs[0].self === 'pa1', 'hello names your peer id');
const lastPeers = m => [...m].reverse().find(q => q.e === 'peers' || q.e === 'hello')?.peers || [];
ok(lastPeers(a.msgs).length === 2 && lastPeers(a.msgs).some(p => p.p === 'pb1' && p.b === B.uid), 'Eric sees Bob arrive (2 here)');
ok(lastPeers(x.msgs).length === 1, 'other room is separate');
a.ws.send(JSON.stringify({ e: 'st', d: { x: 1 }, p: 'spoof', b: 'spoof' }));
await sleep(200);
const got = b.msgs.find(m => m.e === 'st');
ok(got && got.p === 'pa1' && got.b === A.uid && got.d.x === 1, 'relay: Bob gets Eric\'s message, sender stamped by the server');
ok(!a.msgs.some(m => m.e === 'st'), 'no echo to the sender');
ok(!x.msgs.some(m => m.e === 'st'), 'nothing leaks to another room');
a.ws.send('{"e":"ka"}'); await sleep(150);
ok(a.msgs.some(m => m.e === 'ka'), 'keepalive answered');
b.ws.close(); await sleep(300);
ok(lastPeers(a.msgs).length === 1, 'Bob leaves: Eric sees 1 here');
let refused = false; try { await open('junk', 'pz1'); } catch (e) { refused = true; }
ok(refused, 'websocket with a bad token refused');
a.ws.close(); x.ws.close();
console.log(bad ? `${bad} FAILED` : 'all passed'); process.exit(bad ? 1 : 0);
