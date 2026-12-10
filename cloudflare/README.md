# Online play server (Cloudflare)

A Cloudflare Worker with one Durable Object per room. It handles live play (WebSocket relay + who's here), pilot names
and the time-trial leaderboard for the GitHub Pages copy of the game. The browser side is `net/cloudflare-shim.js`.
It fits in the Workers **free plan**.

## First deploy

From this folder:

```bash
npm install
npx wrangler login
```

Pick a token secret (any long random string) and the rooms. Type these yourself; never commit them:

```bash
openssl rand -base64 32 | npx wrangler secret put TOKEN_SECRET
npx wrangler secret put ROOMS
```

At the `ROOMS` prompt paste JSON like `{"friends":"your passphrase here"}`. Several rooms are fine.

```bash
npx wrangler deploy
```

The deploy prints the Worker's URL, `https://ultra-ultralights.<your-subdomain>.workers.dev`. Put it in `API_DEFAULT`
at the top of `net/cloudflare-shim.js`, commit and push. GitHub Pages then uses it.

## Day to day

- **Change a passphrase / add a room:** `npx wrangler secret put ROOMS` again with the whole JSON. Anyone who
  joined with the old passphrase is locked out until they join with the new one.
- **Sign everyone out:** put a new `TOKEN_SECRET`.
- **Logs:** `npx wrangler tail`.
- **Leaderboards are per room** (each room's Durable Object keeps its own pilots and runs).

## Local testing

`.dev.vars` (git-ignored) holds local secrets, e.g.

```
ROOMS={"friends":"pw","other":"pw2"}
TOKEN_SECRET=local-dev-only-secret
```

Then run `npx wrangler dev`, and in another terminal `node test.mjs` (end-to-end API checks). To play against the
local Worker, serve the repo root on localhost and open `index.html?api=http://127.0.0.1:8787`. The `?api=` override only
works on localhost/file: copies.

## Costs on the free plan

Cloudflare bills incoming WebSocket messages at 20 per request; outgoing messages are free, and an idle room hibernates.
The free plan allows 100k Durable Object requests a day. Three pilots flying at the game's 10 Hz send rate is about
5,400 requests an hour, so roughly 18 hours of 3-pilot play a day.
