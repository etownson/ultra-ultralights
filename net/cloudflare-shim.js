// ===== Online play outside claude.ai (GitHub Pages / local copy) =====
// Stands in for window.claude.use('room' | 'db' | 'user') on top of the Cloudflare Worker in cloudflare/, so the game
// code is unchanged. Only active off claude.ai (github.io, localhost, file:) and only when the page has no window.claude.
// Pilots join a room with its passphrase (POST /join -> signed token); the token opens the room's WebSocket and the
// leaderboard. The Worker stamps every relayed message with the sender, so nobody can speak for someone else.
(function(){
  const API_DEFAULT = 'https://ultra-ultralights.arturopius.workers.dev';   // the Worker in cloudflare/ (see its README)
  const CFG_KEY = 'ulr3-online';
  const h = location.hostname, local = location.protocol === 'file:' || h === 'localhost' || h === '127.0.0.1';
  const offClaude = local || /(^|\.)github\.io$/.test(h) || window.ULR_FORCE_NET;
  if (!offClaude || window.claude) return;
  // a local copy may point at another Worker (e.g. `wrangler dev`): index.html?api=http://127.0.0.1:8787
  const qApi = local && new URLSearchParams(location.search).get('api');
  const API = (window.ULR_API || qApi || API_DEFAULT).replace(/\/+$/, '');
  const ready = !/CHANGE-ME/.test(API);
  // Cloudflare bills incoming WebSocket messages only (20 per request), so near claude.ai rates are fine
  window.ULR_NET = { delay: 200, emitMs: 100, ping: false };

  const loadCfg = () => { try { const c = JSON.parse(localStorage.getItem(CFG_KEY) || 'null'); return c && c.room && c.pass && c.name ? c : null; } catch (e) { return null; } };
  const saveCfg = c => { try { c ? localStorage.setItem(CFG_KEY, JSON.stringify(c)) : localStorage.removeItem(CFG_KEY); } catch (e) {} };
  let cfg = loadCfg();
  const netState = { room: null, err: '', live: 'off', peers: 0 };

  async function call(method, path, body, token) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    let r;
    try { r = await window.fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); }
    catch (e) { const x = new Error('server unreachable'); x.code = 'unavailable'; throw x; }
    let data = null; try { data = await r.json(); } catch (e) {}
    if (!r.ok) { const x = new Error((data && data.error) || 'error ' + r.status); x.code = r.status === 401 || r.status === 403 ? 'permission_denied' : 'unavailable'; x.status = r.status; throw x; }
    return data;
  }
  async function joinRoom(room, pass, name, token) {
    if (!ready) throw new Error('online play is not set up on this copy yet');
    return call('POST', '/join', { room, pass, name, token });
  }
  // re-join on every load: a changed passphrase or a reset server shows up here, and the token stays fresh
  let memberP = null;   // resolves to {token, uid, room}, or null when not joined / passphrase no longer valid
  function member() {
    return memberP || (memberP = !cfg ? Promise.resolve(null) : joinRoom(cfg.room, cfg.pass, cfg.name, cfg.token)
      .then(m => { cfg.token = m.token; saveCfg(cfg); return m; })
      .catch(e => { console.warn('[online]', e && e.message); netState.err = (e && e.message) || String(e); paint(); return null; }));
  }

  // ---- user ----
  async function makeUser() {
    const m = await member(); if (!m) return null;
    return {
      id: async () => m.uid,
      can: async () => true,
      profiles: async ids => {
        ids = [...new Set(ids)].filter(Boolean); if (!ids.length) return {};
        return call('GET', '/profiles?ids=' + encodeURIComponent(ids.join(',')), undefined, m.token);
      } };
  }
  // ---- db: just the bits the leaderboard uses: collection(c).orderBy('t').limit(n).onSnapshot / collection(c).doc(id).set ----
  async function makeDb() {
    const m = await member(); if (!m) return null;
    const subs = new Set();
    async function fetchCol(col, n) {
      const rows = await call('GET', '/tt?course=' + encodeURIComponent(col) + '&n=' + n, undefined, m.token);
      return { metadata: { fromCache: false }, docs: (rows || []).map(r => ({ id: r.id, exists: true, data: () => r.rec })) };
    }
    const refresh = col => { for (const s of subs) if (!col || s.col === col) fetchCol(s.col, s.n).then(s.cb, s.err || (() => {})); };
    setInterval(() => { if (!document.hidden) refresh(); }, 60000);
    return { collection: col => {
      const q = { col, n: 25 };
      const api = {
        orderBy: () => api, limit: n => { q.n = n; return api; },
        onSnapshot: (cb, err) => { const s = { ...q, cb, err }; subs.add(s); fetchCol(s.col, s.n).then(cb, err || (() => {})); return () => subs.delete(s); },
        doc: id => ({ set: async rec => {
          if (id !== m.uid) { const e = new Error('not your run'); e.code = 'permission_denied'; throw e; }
          await call('PUT', '/tt', { course: col, rec }, m.token);
          refresh(col);
        } }) };
      return api;
    } };
  }
  // ---- room: one WebSocket into the room's Durable Object; flight state travels as 'st' messages, 'peers' = who is here ----
  async function makeRoom() {
    const m = await member(); if (!m) return null;
    const uid = m.uid, self = 'p' + Math.random().toString(36).slice(2, 10);
    const handlers = {}, peerCbs = [], connCbs = [];
    let status = 'connecting', peerList = [], ws = null, tries = 0, ka = null;
    const setStatus = ok => { const was = status === 'ok'; status = ok ? 'ok' : 'down'; netState.live = status; paint();
      if (ok !== was) for (const [cb] of connCbs) { try { cb(ok); } catch (e) {} } };
    function setPeers(list) {
      const prev = new Map(peerList.map(p => [p.peer, p]));
      peerList = (list || []).map(q => ({ peer: q.p, by: q.b, isMe: q.b === uid, sameTab: q.p === self, kind: 'user', presence: {} }));
      const now = new Set(peerList.map(p => p.peer));
      const change = { peers: peerList, joined: peerList.filter(p => !prev.has(p.peer)), left: [...prev.values()].filter(p => !now.has(p.peer)), updated: [] };
      for (const [cb] of peerCbs) { try { cb(change); } catch (e) { console.error(e); } }
      netState.peers = peerList.length; paint();
    }
    function connect() {
      const url = API.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(m.token) + '&peer=' + self;
      let opened = false;
      try { ws = new window.WebSocket(url); } catch (e) { return retry(); }
      ws.onopen = () => { opened = true; tries = 0; };
      ws.onmessage = ev => {
        let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
        if (msg.e === 'ka') return;
        if (msg.e === 'hello') { setStatus(true); setPeers(msg.peers); return; }
        if (msg.e === 'peers') { setPeers(msg.peers); return; }
        if (msg.p === self) return;
        const out = { peer: msg.p, by: msg.b, isMe: msg.b === uid, sameTab: false, kind: 'user', data: msg.d };
        for (const cb of handlers[msg.e] || []) { try { cb(out); } catch (e) { console.error(e); } }
      };
      ws.onclose = () => { ws = null; setStatus(false); if (!opened) tries++; retry(); };
    }
    function retry() {
      // a few refusals in a row: the token is probably stale (passphrase changed) -> reload to re-join and show why
      if (tries >= 4) { netState.err = 'lost the room; reload to rejoin'; memberP = null; paint(); return; }
      setTimeout(connect, Math.min(15000, 1000 * Math.pow(2, tries)));
    }
    ka = setInterval(() => { if (ws && ws.readyState === 1) ws.send('{"e":"ka"}'); }, 30000);   // answered at the edge, not billed as a wake-up
    connect();
    const api = {
      on(topic, cb) { (handlers[topic] = handlers[topic] || []).push(cb); },
      async emit(topic, data) {
        if (topic === 'ping' && !window.ULR_NET.ping) return;          // diagnostics only
        if (status !== 'ok' || !ws || ws.readyState !== 1) { const e = new Error('not connected'); e.code = 'unavailable'; throw e; }
        ws.send(JSON.stringify({ e: topic, d: data }));
      },
      onPeers(cb, err) { peerCbs.push([cb, err]); },
      onConnection(cb, err) { connCbs.push([cb, err]); setTimeout(() => cb(status === 'ok'), 0); },
      peers: () => peerList,
      presence: async () => {},                                         // flight state goes in 'st' messages instead
      connected: () => status === 'ok',
      join: async () => api };
    return api;
  }

  const cache = {};
  window.claude = { use: k => cache[k] || (cache[k] = (k === 'room' ? makeRoom() : k === 'db' ? makeDb() : k === 'user' ? makeUser() : Promise.resolve(null))
    .catch(e => { console.warn('[online] ' + k + ':', e); netState.err = (e && e.message) || String(e); paint(); return null; })) };

  // ---- title-screen line + join form ----
  const css = document.createElement('style');
  css.textContent = `#netLine{margin:-4px 0 12px;font-size:13px;opacity:.85}#netLine button{padding:4px 10px;font-size:12px;margin-left:8px}
  #netForm{position:fixed;inset:0;z-index:12;display:flex;align-items:center;justify-content:center;background:rgba(10,25,35,.55)}
  #netForm .panel{max-width:380px;text-align:left}#netForm label{display:block;font-size:12px;letter-spacing:1px;opacity:.7;margin:12px 0 4px}
  #netForm input{width:100%;box-sizing:border-box;font:inherit;font-size:16px;padding:8px 10px;border-radius:8px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.08);color:#fff;user-select:text;-webkit-user-select:text}
  #netForm .err{color:#ff9a7a;font-size:13px;min-height:18px;margin-top:10px}`;
  document.head.appendChild(css);
  let line = null;
  function paint() {
    if (!line) return;
    const esc = s => String(s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
    if (!ready) line.innerHTML = '🌐 Online play isn’t set up on this copy yet.';
    else if (!cfg) line.innerHTML = '🌐 Play online with friends: <button class="alt" id="netJoin">JOIN A ROOM</button>';
    else if (netState.room === null && netState.err) line.innerHTML = '🌐 Couldn’t join <b>' + esc(cfg.room) + '</b>: ' + esc(netState.err) + ' <button class="alt" id="netJoin">CHANGE</button>';
    else line.innerHTML = '🌐 <b>' + esc(cfg.name) + '</b> in room <b>' + esc(cfg.room) + '</b> · ' + (netState.live === 'ok' ? 'connected' + (netState.peers ? ' · ' + netState.peers + ' here' : '') : netState.live === 'down' ? (netState.err || 'reconnecting…') : 'connecting…') + ' <button class="alt" id="netJoin">CHANGE</button>';
    const b = line.querySelector('#netJoin'); if (b) b.onclick = openForm;
  }
  function openForm() {
    if (document.getElementById('netForm')) return;
    const f = document.createElement('div'); f.id = 'netForm';
    f.innerHTML = `<div class="panel"><h2>PLAY ONLINE</h2><div class="best" style="opacity:.75">Ask whoever set up the game for the room name and passphrase.</div>
      <label>YOUR PILOT NAME</label><input id="nfName" maxlength="20" autocomplete="nickname">
      <label>ROOM</label><input id="nfRoom" maxlength="24" autocapitalize="off" spellcheck="false">
      <label>PASSPHRASE</label><input id="nfPass" type="password" autocapitalize="off" spellcheck="false">
      <div class="err" id="nfErr"></div>
      <div class="row"><button id="nfGo">JOIN</button><button class="alt" id="nfCancel">CANCEL</button>${cfg ? '<button class="alt" id="nfLeave">LEAVE</button>' : ''}</div></div>`;
    for (const ev of ['keydown', 'keyup', 'keypress']) f.addEventListener(ev, e => e.stopPropagation());   // keep typing away from the flight controls
    document.body.appendChild(f);
    const $ = id => f.querySelector('#' + id);
    $('nfName').value = (cfg && cfg.name) || ''; $('nfRoom').value = (cfg && cfg.room) || 'friends'; $('nfPass').value = (cfg && cfg.pass) || '';
    $('nfName').focus();
    $('nfCancel').onclick = () => f.remove();
    if ($('nfLeave')) $('nfLeave').onclick = () => { saveCfg(null); location.reload(); };
    const go = async () => {
      const c2 = { name: $('nfName').value.trim(), room: $('nfRoom').value.trim().toLowerCase(), pass: $('nfPass').value };
      if (!c2.name || !c2.room || !c2.pass) { $('nfErr').textContent = 'Fill in all three.'; return; }
      $('nfGo').disabled = true; $('nfErr').textContent = 'Joining…';
      try { const m = await joinRoom(c2.room, c2.pass, c2.name, cfg && cfg.token); c2.token = m.token; saveCfg(c2); location.reload(); }
      catch (e) { $('nfGo').disabled = false; $('nfErr').textContent = (e && e.message) || 'Could not join.'; }
    };
    $('nfGo').onclick = go; f.addEventListener('keydown', e => { if (e.key === 'Enter') go(); if (e.key === 'Escape') f.remove(); });
  }
  const mount = () => {
    const sub = document.querySelector('#title .sub'); if (!sub) return;
    line = document.createElement('div'); line.id = 'netLine'; line.className = 'best'; sub.after(line); paint();
    member().then(r => { netState.room = r && r.room; paint(); });
  };
  document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', mount) : mount();
})();
