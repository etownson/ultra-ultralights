# Ultra Ultralights

Ultra Ultralights (formerly Ultralight Racing 3D) is a browser-based 3D ultralight flying game, made for friends. Everything — game code and Three.js r159 — lives in one self-contained file, `index.html`.

**Play:** https://etownson.github.io/ultralight-racing/ (GitHub Pages; online play with a room passphrase) or the original artifact on claude.ai: https://claude.ai/artifact/JX51aHcu6bNdjfo7wtrYFE

To run locally, open `index.html` in a browser (Chrome/Edge recommended for gamepads). Online play works from a local copy too.

Courses: **Lazy Sunday** (gentle), **Hump Day** (the original), **Manic Monday** (tight and steep), **Freaky Friday** (hairpins, huge climbs and dives), picked on the title menu.

Modes: **Race** (3 AI rivals, pickups), **Time Trial** (solo against your best ghost), **⚔ Combat** (take off and shoot down 10 enemy planes; co-op in Live with more enemies and 30 s repairs when you're shot down, or a **PVP dogfight** in Live — first to 5 kills, AI bandits optional), **👥 Live** (race, fight co-op or free-fly with friends who have the game open — on the GitHub Pages site, click **JOIN A ROOM** on the title screen and enter your name, the room and its passphrase; on claude.ai it needs an email invite) and **Free Flight**.

## Files

- `index.html` — the game (the same file that is published as the artifact)
- `tests/` — headless jsdom harness and test scripts (see its README)
- `net/cloudflare-shim.js` — online play off claude.ai: provides the same `window.claude.use('room' | 'db' | 'user')` the game uses on claude.ai, backed by the Cloudflare Worker (passphrase rooms, WebSocket relay, leaderboard). Does nothing inside a Claude artifact.
- `cloudflare/` — the Worker + Durable Object server, its end-to-end test, and how to deploy it and change the passphrase (see its README)
- `docs/design-notes.md` — flight model, AI rivals, controls, tuning history and testing approach

## Workflow

Changes are made with Claude, published to the artifact, and committed here so every build has a message and a diff. To roll back, check out an earlier `index.html` and republish it.
