# Red Baron Skies (web)

Browser dogfight: **Vite + TypeScript + Three.js**. Static `dist/` for free hosting.

Ready for **free static hosting** (Vercel Hobby or Freebuff Sites). No paid APIs / env secrets required.

## Run locally

```bash
npm install
npm run build
npm run preview -- --host 0.0.0.0 --port 4174
```

Preview uses **HTTPS** when `certs/lan-*.pem` exist (self-signed for `192.168.1.177`).

### iPhone Safari

Open the game as a top-level page over trusted HTTPS. Hold the phone in a comfortable
flying position and tap **Take off**. Allow motion access when Safari asks.
Tilt left or right to bank, and tip the top of the phone toward you to climb.
**LEVEL** recalibrates the neutral position. If motion is unavailable, drag the
left stick. Hold **FIRE** or **THR+ / THR−**, and tap **VIEW**, **PAUSE**, or **EXIT**.

For a temporary test on a phone, point a Cloudflare quick tunnel at the running
preview. For the existing self-signed local preview, the tunnel command is
`cloudflared tunnel --url https://127.0.0.1:4174 --no-tls-verify`. The public
tunnel URL still uses a trusted certificate. Use the new URL printed by the
tunnel process.

## Deploy on Vercel (Hobby / free)

1. Root Directory: **`web`** (this folder — not the parent Rust tree)
2. Framework preset: **Vite**
3. Build command: `npm run build`
4. Output directory: `dist`
5. Install command: `npm install`
6. Environment variables: **none**

`vercel.json` already sets framework, build, output, SPA rewrite, and cache headers for `/assets`, `/models`, `/audio`.

**Git:** parent folder is not a git repo. Do not create a public repo or Vercel project until confirmed.

## Freebuff Sites (also free)

- `sites-deploy.json` + `sites-worker.js` serve `./dist` as an SPA Worker
- Keep `dist/` under **10 MiB / 1000 assets** (current build ≈ 6 MiB after Draco GLB + compressed Windsor/liveries)
- This Cursor worker **cannot** call Freebuff Desktop `sites_*` tools. Publish from Freebuff Desktop:

```text
1. cd web && npm run test:relay && npm run build
2. sites_deploy          → manifestPath = web/sites-deploy.json
3. npm run verify:live   → asserts the live HTML/JS match this build
```

`npm run ship` = build + `verify:live`. The verifier exits non-zero and prints
the exact `sites_deploy` call when an environment is stale or unpublished.

- No env vars. Do not put the Sites UUID in `.freebuff/project-id`.

### Shared GPS airspace

- Menu **Shared** locks a `BattlefieldSpec` / `cellId`. Remote pilots render as full Dr.I meshes + liveries (local stays crimson).
- Default transport: `BroadcastChannel` **LocalLoop** (two tabs, same browser / origin). AI fills waves while alone.
- Cross-browser: free Cloudflare Durable Object relay in `server/cf-relay/` (`npm run relay:deploy`). Enable it for everyone by setting `RELAY_URL_DEFAULT` in `src/net/relay-default.ts`, or open with `?relay=wss://…` / build with `VITE_RELAY_URL`. Hits are relay-authoritative (protocol 2). See `FREEBUFF_PUBLISH.md` and `server/cf-relay/README.md`.
- LAN: `npm i ws` then `npm run relay` → `?relay=ws://127.0.0.1:8787`.
- Pose / fire / kill sync under `src/net/` (`CellSession`, `RemotePilotRoster`).

## Maps / elevation (free, no keys)

- **Windsor:** The browser ships reduced-resolution copies of the native game's 64 km, 16 km and 4 km aerial and elevation layers, plus the real grass strip northeast of town. See `public/windsor/SOURCES.md`.
- **Other locations:** Use GPS or enter coordinates in the menu.
- **Elevation:** USGS 3DEP ImageServer (CORS `*`). Offline / throttled → procedural prairie fallback.
- **Imagery:** USGS NAIP ImageServer (CORS `*`). Until tiles land → procedural field texture.
- Progressive LOD: 16 km overview → 4 km mid → 1 km detail, recentered while flying.
- GPS or manual pin centers the battlefield (quantized cell); default is Windsor, MO.
- Tile responses cache in IndexedDB (`red-baron-skies`).

## Modes

| Mode | Win condition |
|------|----------------|
| Sortie | Clear four waves, then **LAND AT BASE** and stop on the strip |
| Shared | Join a GPS cell; fight peers (AI fill when alone). LocalLoop or `?relay=` |
| Takeoff practice | Roll, lift off, climb clean (**AIRBORNE**) |
| Landing practice | Approach, touch down, stop on the strip (**TOUCHDOWN**) |

## Controls

| Input | Action |
|-------|--------|
| Xbox D-pad left/right, up/down, A | Choose flight mode, choose difficulty, take off |
| Xbox left stick · WASD / arrows · phone tilt | Flight (pull back or S to climb) |
| Xbox right stick / right-stick click · [ ] / C | Orbit the chase camera / switch chase and cockpit views |
| Xbox RT · Space · FIRE | Guns |
| Xbox A / LT or D-pad up/down · Shift / Ctrl · THR+/− | Raise / lower throttle |
| Xbox LB / RB · Q / E | Left / right rudder |
| Xbox Menu · P · PAUSE | Pause / resume |
| Xbox View or B while paused · Esc · EXIT | Return to menu |
| Xbox A / B at debrief | Fly again / return to menu |
| T · LEVEL | Calibrate tilt |

Touch / coarse pointers also get a large on-screen **FIRE**, plus **THR±** and **LEVEL**.

## Built with Freebuff

Made with [Freebuff](https://freebuff.com) — the free coding agent — and published on Freebuff Sites.

- **Play:** [red-baron-skies-h3dt33.freebuff.site](https://red-baron-skies-h3dt33.freebuff.site) · **Source:** [github.com/wsegbert65360/red-baron-skies](https://github.com/wsegbert65360/red-baron-skies)
- [freebuff.com](https://freebuff.com) — the free coding agent (desktop for Mac / Windows / Linux) that built this game
- [freebuff.com/website-builder](https://freebuff.com/website-builder) — free hosting, sign-in and database for web games and sites like this one
- [freebuff.com/cli](https://freebuff.com/cli) — the same agent on the command line, for programs, scripts and automation

## Notes

- Sortie starts airborne; takeoff/landing practice use a light ground-roll model.
- The browser uses the native Fokker GLB with smaller versions of the native liveries.
