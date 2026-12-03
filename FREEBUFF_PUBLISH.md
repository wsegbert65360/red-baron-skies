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

Deploy branch: local **`main`**. Never hardcode the bundle hash in this file — `verify:live` reads it from `dist/index.html`.

1. `npm run test:relay` — relay hit-authority tests (seconds, no browser)
2. `npm run build` in `web/`
3. Freebuff Desktop → **Red Baron Skies** → Chat mode: `sites_deploy` with `manifestPath` = `D:\projects\Red Baron Skies\web\sites-deploy.json`, environment `production` (and `preview` to keep it in step)
4. `npm run verify:live` — polls production **and** preview until each serves this build's hashed assets and the JS entry returns `text/javascript` (not the SPA fallback). Non-zero exit means the deploy did not land; it prints the exact `sites_deploy` call to re-run. Use `npm run ship` to build + verify in one go.
5. Two **Sortie** (or Shared) tabs same cell should toast **FIGHT ON**, deal bullet damage, and show per-plane scores

No environment variables in Freebuff Sites. Never store the Sites UUID in `.freebuff/project-id`.

## Shared multiplayer — how to test

### A. LocalLoop (no relay) — two tabs, same browser

1. Open production (or `npm run preview`) twice as tabs **same origin** (not preview+prod, not Chrome+Edge).
2. Both: **Sortie** (default) or Shared → same place (Windsor or same GPS/pin) → Take off. No Shared toggle required.
3. First tab’s AI fill ends; both show **FIGHT ON**; other pilot is a full Dr.I (tan/olive/…), not a stub.
4. Pose / guns / **hit damage** / kills / scores sync over `BroadcastChannel` (`cellId` must match).

Local player stays **crimson** (`LIVERIES.player` / `red_player`).

### B. Two browsers / two devices on Freebuff (needs free WS relay)

Freebuff Sites is static SPA assets — no Durable Object binding in `sites-deploy.json` today. Cross-browser fights need the free companion relay:

```bash
cd web
npm run relay:deploy      # wraps: cd server/cf-relay && wrangler deploy
# first time on a machine, authenticate once:
#   cd server/cf-relay && npm install && npx wrangler login
# → wss://rbs-cell-relay.<account>.workers.dev
```

Then either put that URL in `web/src/net/relay-default.ts` (`RELAY_URL_DEFAULT`) and rebuild, or send players the link with the relay query (no rebuild needed):

```text
https://red-baron-skies-h3dt33.freebuff.site/?relay=wss://rbs-cell-relay.<account>.workers.dev
```

Then Shared → same cell → Take off. Details: `server/cf-relay/README.md`.

Optional bake-in before Desktop redeploy:

```bash
set VITE_RELAY_URL=wss://rbs-cell-relay.<account>.workers.dev
npm run build
```

### Hit authority (relay v2)

Protocol 2 relays validate hits instead of forwarding claims. `server/authority.mjs` is shared by the Cloudflare Worker and the LAN Node relay and is covered by `npm run test:relay`.

- Per-part hit points (engine 95, pilot 45, wings 60, tail 65, fuel 55) live on the relay; a claim is clamped to one round (≤ 7) no matter what `amount` the shooter sends.
- Spawn protection (8 s), 950 m range — measured from the relay's own last poses — and a 30 claims/s token bucket are enforced per shooter.
- The relay decides pilot kills, credits the shooter once, rejects self-hits, cross-kills and dead targets, and publishes its own health fraction so peers render damage consistently.
- Victim-declared deaths (ground, structure, fuel) are still trusted from that victim's `health: 0` pose; the relay credits the last valid attacker from the previous 12 s.
- Client and relay must match: `NET_PROTOCOL` is 2. A v1 tab against a v2 relay is refused with `Protocol mismatch`.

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
