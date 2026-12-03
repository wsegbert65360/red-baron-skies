# Freebuff Sites — publish checklist

Cursor / cloud workers **cannot** call Freebuff Desktop `sites_*` tools. Run these on a machine with Freebuff Desktop signed in.

## Preconditions

```bash
cd web
npm run build
```

Confirm `dist/` is under **10 MiB** and **1000** files (`sites-deploy.json` → `assetsDirectory: ./dist`, `spa: true`).

## Publish / redeploy

Site already live:

- Preview: https://red-baron-skies-h3dt33-preview.freebuff.site/
- Production: https://red-baron-skies-h3dt33.freebuff.site/
- `siteId`: see `freebuff-site.json`

**Desktop redeploy is required** after auto GPS match + MP damage/score. Deploy branch: local **`main`**. Expected JS: `assets/index-Bv9WQJbA.js`.

1. `npm run build` in `web/` (already green on `main`)
2. Freebuff Desktop → **Red Baron Skies** → Chat mode
3. `sites_deploy` with `manifestPath` = `D:\projects\Red Baron Skies\web\sites-deploy.json`, environment `production` (and `preview` if you use it)
4. Hard-refresh https://red-baron-skies-h3dt33.freebuff.site/ — HTML must reference `assets/index-Bv9WQJbA.js` (or newer hash if rebuilt); two **Sortie** (or Shared) tabs same cell should toast **FIGHT ON**, deal bullet damage, and show per-plane scores

No environment variables in Freebuff Sites. Never store the Sites UUID in `.freebuff/project-id`.

## Shared multiplayer — how to test

### A. LocalLoop (no relay) — two tabs, same browser

1. Open production (or `npm run preview`) twice as tabs **same origin** (not preview+prod, not Chrome+Edge).
2. Both: **Sortie** (default) or Shared → same place (Windsor or same GPS/pin) → Take off. No Shared toggle required.
3. First tab’s AI fill ends; both show **FIGHT ON**; other pilot is a full Dr.I (tan/olive/…), not a stub.
4. Pose / guns / **hit damage** / kills / scores sync over `BroadcastChannel` (`cellId` must match).

Local player stays **crimson** (`LIVERIES.player` / `red_player`).

### B. Two browsers / two devices on Freebuff (needs free WS relay)

Freebuff Sites is static SPA assets — no Durable Object binding in `sites-deploy.json` today. Cross-browser fights need a free companion relay:

```bash
cd web/server/cf-relay
npm install
npx wrangler login
npx wrangler deploy
# → wss://rbs-cell-relay.<account>.workers.dev
```

Both players open the **same** URL with the relay query (no rebuild needed):

```text
https://red-baron-skies-h3dt33.freebuff.site/?relay=wss://rbs-cell-relay.<account>.workers.dev
```

Then Shared → same cell → Take off. Details: `server/cf-relay/README.md`.

Optional bake-in before Desktop redeploy:

```bash
set VITE_RELAY_URL=wss://rbs-cell-relay.<account>.workers.dev
npm run build
```

### C. LAN Node relay

```bash
npm i ws
npm run relay   # ws://127.0.0.1:8787
# browsers: ?relay=ws://127.0.0.1:8787
```

### Freebuff hosting the relay later

If Freebuff adds Durable Object / sticky WebSocket rooms on Sites workers, bind `CELL_ROOM` like `server/cf-relay/wrangler.toml` and route `Upgrade: websocket` from `sites-worker.js`. Until then: game on Freebuff, relay on Cloudflare Workers free.

## Local HTTPS fallback (iPhone)

When quick tunnels are rate-limited, retry later:

```bash
npm run preview -- --host 127.0.0.1 --port 4173
# then:
cloudflared tunnel --url http://127.0.0.1:4173 --no-autoupdate
```
