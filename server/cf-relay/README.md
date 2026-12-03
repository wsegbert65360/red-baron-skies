# RBS cell relay (Cloudflare Durable Objects)

Free-tier path so **two browsers on Freebuff** can share a GPS cell.

Freebuff Sites today serves static `dist/` (SPA Worker + assets). It does **not** expose Durable Object bindings in `sites-deploy.json`, so cross-browser WebSockets need this small companion Worker.

## Deploy (Cloudflare free)

```bash
cd server/cf-relay && npm install && npx wrangler login   # once per machine
cd ../.. && npm run relay:deploy                          # wrangler deploy
curl https://rbs-cell-relay.<account>.workers.dev/health   # {"ok":true,"protocol":2,"authority":"server",…}
```

Note the `wss://rbs-cell-relay.<account>.workers.dev` URL. Put it in
`src/net/relay-default.ts` (`RELAY_URL_DEFAULT`) to enable cross-browser cells
for everyone, or hand out `?relay=` links.

## Local Workers check (no Cloudflare account needed)

```bash
npx wrangler dev --port 8788 --local        # workerd + local Durable Object
# in another shell, from web/:
RBS_RELAY_PROBE_URL="ws://127.0.0.1:8788?cellId=cell:probe:0" npm run probe:relay
```

`wrangler deploy --dry-run` also bundles the Worker without authenticating, so a
broken import or missing binding shows up before you have an account.

## Hit authority

`../authority.mjs` is shared with the LAN relay (`../cell-relay.mjs`) and is the
only place hits are decided:

- per-part hit points live on the relay; each claim is clamped to one gun round (`≤ 7`)
- spawn protection (8 s), 950 m range from the relay's last poses, 30 claims/s per shooter
- pilot hits kill; the relay credits the shooter once and broadcasts its own `kill`
- self-hits, cross-kills, dead targets and forged ranges are rejected
- the relay publishes `health` (structural fraction) so peers see consistent damage
- victim-declared crash/structure deaths are accepted from that victim only, credited to its last attacker within 12 s

Protocol is **2**; older clients are refused with `Protocol mismatch`. Tests:
`cd web && npm run test:relay`.

## Point the game at it

**No rebuild:** open production with a query param:

```text
https://red-baron-skies-h3dt33.freebuff.site/?relay=wss://rbs-cell-relay.<account>.workers.dev
```

Both players must use the **same** `?relay=` URL and the **same** Shared cell (same GPS/Windsor choice → same `cellId`).

**Or bake it in** before Freebuff Desktop redeploy:

```bash
# from web/
set VITE_RELAY_URL=wss://rbs-cell-relay.<account>.workers.dev
npm run build
# then Freebuff sites_deploy (see FREEBUFF_PUBLISH.md)
```

## Local Node alternative

```bash
# from web/
npm i ws
npm run relay   # ws://127.0.0.1:8787
# open two browsers with ?relay=ws://127.0.0.1:8787
```

## Freebuff hosting the relay later

If Freebuff Sites gains Durable Object / WebSocket room support, bind a `CELL_ROOM` class the same way as `wrangler.toml` and route `Upgrade: websocket` in `sites-worker.js`. Until then, keep the static game on Freebuff and the relay on `workers.dev`.
