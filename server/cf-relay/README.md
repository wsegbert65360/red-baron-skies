# RBS cell relay (Cloudflare Durable Objects)

Free-tier path so **two browsers on Freebuff** can share a GPS cell.

Freebuff Sites today serves static `dist/` (SPA Worker + assets). It does **not** expose Durable Object bindings in `sites-deploy.json`, so cross-browser WebSockets need this small companion Worker.

## Deploy (Cloudflare free)

```bash
cd server/cf-relay
npm install
npx wrangler login
npx wrangler deploy
```

Note the `wss://rbs-cell-relay.<account>.workers.dev` URL.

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
