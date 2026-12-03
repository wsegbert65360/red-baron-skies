#!/usr/bin/env node
/**
 * Deploy assertion: is the build in dist/ actually what the live site serves?
 *
 *   npm run verify:live                 # production + preview
 *   npm run verify:live -- --env production
 *   npm run verify:live -- --timeout 180
 *
 * Reads the hashed asset names out of dist/index.html, then polls each Freebuff
 * Sites environment (from freebuff-site.json) until its HTML references those
 * exact files. Also fetches the JS entry and fails if the edge answers with the
 * SPA fallback (text/html) instead of the bundle, which is what a stale or
 * missing deployment looks like from the outside.
 *
 * Exit 0 only when every requested environment matches the local build.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name, fallback) {
  const args = process.argv.slice(2);
  const hit = args.find((a) => a === name || a.startsWith(`${name}=`));
  if (!hit) return fallback;
  if (hit.includes('=')) return hit.slice(hit.indexOf('=') + 1);
  const next = args[args.indexOf(hit) + 1];
  return next && !next.startsWith('--') ? next : fallback;
}

const which = arg('--env', 'both');
const timeoutMs = Number(arg('--timeout', '150')) * 1000;
const intervalMs = Number(arg('--interval', '5')) * 1000;

const site = JSON.parse(await readFile(path.join(root, 'freebuff-site.json'), 'utf8'));
const html = await readFile(path.join(root, 'dist', 'index.html'), 'utf8');

const wanted = [...new Set(html.match(/assets\/[A-Za-z0-9._-]+\.(?:js|css)/g) ?? [])];
if (wanted.length === 0) {
  console.error('verify:live — dist/index.html references no hashed assets. Run `npm run build` first.');
  process.exit(2);
}
const entry = wanted.find((a) => a.endsWith('.js')) ?? wanted[0];

const targets = [];
if (which === 'both' || which === 'production') {
  targets.push({ name: 'production', url: site.productionUrl });
}
if (which === 'both' || which === 'preview') {
  targets.push({ name: 'preview', url: site.previewUrl });
}
if (targets.length === 0) {
  console.error(`verify:live — unknown --env ${which} (use production, preview or both)`);
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function probe(target) {
  const bust = `${target.url}${target.url.includes('?') ? '&' : '?'}verify=${Date.now()}`;
  const page = await fetch(bust, { headers: { 'cache-control': 'no-cache' } });
  if (!page.ok) return { ok: false, seen: [], detail: `HTML ${page.status}` };
  const body = await page.text();
  const seen = [...new Set(body.match(/assets\/[A-Za-z0-9._-]+\.(?:js|css)/g) ?? [])];
  const matched = wanted.every((asset) => seen.includes(asset));
  if (!matched) {
    return { ok: false, seen, detail: `serving ${seen.join(', ') || 'no assets'}` };
  }

  const asset = await fetch(`${target.url}/${entry}?verify=${Date.now()}`, { headers: { 'cache-control': 'no-cache' } });
  const type = asset.headers.get('content-type') ?? '';
  // Cloudflare omits content-length on these assets, so measure the body.
  const bytes = asset.ok ? (await asset.arrayBuffer()).byteLength : 0;
  const size = bytes;
  if (!asset.ok || !/javascript/i.test(type) || size < 1000) {
    return {
      ok: false,
      seen,
      detail: `${entry} answered ${asset.status} ${type || 'no content-type'} (${size} B) — SPA fallback, not the bundle`,
    };
  }
  return { ok: true, seen, detail: `${entry} ${type} ${size} B` };
}

const results = new Map();

console.log(`verify:live — local build: ${wanted.join(', ')}`);
for (const target of targets) {
  let last = { ok: false, detail: 'not polled' };
  // Each environment gets its own window so one stale env cannot starve the next.
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      last = await probe(target);
    } catch (error) {
      last = { ok: false, detail: error instanceof Error ? error.message : String(error) };
    }
    if (last.ok) break;
    await sleep(intervalMs);
  }
  results.set(target.name, { target, ...last });
  console.log(`${last.ok ? 'PASS' : 'FAIL'} ${target.name.padEnd(10)} ${last.detail}`);
}

const failed = [...results.values()].filter((r) => !r.ok);
if (failed.length > 0) {
  const prod = results.get('production');
  const prev = results.get('preview');
  if (prod?.ok && prev && !prev.ok) {
    console.error('\nProduction matches this build; preview is behind. Deploy preview too, or treat it as scratch space.');
  }
  for (const miss of failed) {
    const env = miss.target.name;
    console.error(`\n${env} does not serve this build. Deploy it:`);
    console.error(`  sites_deploy(manifestPath="web/sites-deploy.json", environment="${env}")`);
    console.error('  (Freebuff Desktop tool — this script cannot call it.)');
  }
  process.exit(1);
}

console.log(`\nAll checked environments serve the current build (${entry}).`);
