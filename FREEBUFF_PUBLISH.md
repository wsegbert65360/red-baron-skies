# Freebuff Sites — publish checklist

Cursor / cloud workers **cannot** call Freebuff Desktop `sites_*` tools. Run these on a machine with Freebuff Desktop signed in.

## Preconditions

```bash
cd web
npm run build
```

Confirm `dist/` is under **10 MiB** and **1000** files (`sites-deploy.json` → `assetsDirectory: ./dist`, `spa: true`).

## Publish

1. **`sites_create`** — create the site; write the returned UUID into `freebuff-site.json` as `siteId`.
2. **`sites_deploy`** — `manifestPath` = absolute path to `web/sites-deploy.json` (this folder).
3. **`sites_set_published`** — `published: true`.
4. **`sites_inspect` / `sites_list`** — copy the HTTPS URL; open in iPhone Safari for tilt.

No environment variables. Never store the Sites UUID in `.freebuff/project-id`.

## Local HTTPS fallback (iPhone)

When quick tunnels are rate-limited, retry later:

```bash
npm run preview -- --host 127.0.0.1 --port 4173
# then:
cloudflared tunnel --url http://127.0.0.1:4173 --no-autoupdate
```
