#!/usr/bin/env node
/**
 * End-to-end relay probe: boots the LAN cell relay in-process, connects two
 * WebSocket clients and checks the protocol-2 contract.
 *
 *   npm run probe:relay
 *
 * Covers what unit tests cannot: the relay wiring itself (hello → welcome,
 * pose fan-out, spawn-guard rejection, cross-kill rejection).
 *
 * Against an already-running relay (e.g. `wrangler dev` for the Cloudflare
 * Worker) set RBS_RELAY_PROBE_URL and nothing is spawned:
 *   RBS_RELAY_PROBE_URL="ws://127.0.0.1:8788?cellId=cell:probe:0" npm run probe:relay
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 8000 + Math.floor(Math.random() * 900);
const cellId = 'cell:probe:0';
const external = process.env.RBS_RELAY_PROBE_URL?.trim();
const url = external || `ws://127.0.0.1:${port}?cellId=${encodeURIComponent(cellId)}`;

function healthEndpoint(target) {
  if (!target) return `http://127.0.0.1:${port}/health`;
  const u = new URL(target);
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  u.search = '';
  u.pathname = '/health';
  return u.toString();
}
const healthUrl = healthEndpoint(external);

const relay = external
  ? null
  : spawn(process.execPath, [path.join(root, 'server', 'cell-relay.mjs')], {
    cwd: root,
    env: { ...process.env, RBS_RELAY_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
let relayLog = '';
relay?.stdout.on('data', (d) => { relayLog += d.toString(); });
relay?.stderr.on('data', (d) => { relayLog += d.toString(); });

const fail = (message) => {
  console.error(`FAIL ${message}`);
  relay?.kill();
  process.exit(1);
};
const pass = (message) => console.log(`PASS ${message}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client() {
  const ws = new WebSocket(url);
  const inbox = [];
  ws.addEventListener('message', (event) => {
    try {
      inbox.push(JSON.parse(String(event.data)));
    } catch {
      // ignore non-JSON
    }
  });
  return { ws, inbox, open: new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  }) };
}

try {
  // Wait for /health rather than trusting the spawn.
  let health = null;
  for (let i = 0; i < 40 && !health; i += 1) {
    await sleep(150);
    try {
      const res = await fetch(healthUrl);
      if (res.ok) health = await res.json();
    } catch {
      // not up yet
    }
  }
  if (!health) fail(`relay never answered /health\n${relayLog}`);

  if (health.protocol !== 2) fail(`protocol ${health.protocol} !== 2`);
  if (health.authority !== 'server') fail(`authority ${health.authority} !== server`);
  pass('health reports protocol 2 + server authority');

  const a = client();
  const b = client();
  await Promise.all([a.open, b.open]);
  a.ws.send(JSON.stringify({ t: 'hello', protocol: 2, cellId, name: 'Probe A' }));
  b.ws.send(JSON.stringify({ t: 'hello', protocol: 2, cellId, name: 'Probe B' }));
  await sleep(300);

  const welcomeA = a.inbox.find((m) => m.t === 'welcome');
  const welcomeB = b.inbox.find((m) => m.t === 'welcome');
  if (!welcomeA || !welcomeB) fail('no welcome frame');
  if (welcomeA.protocol !== 2) fail(`welcome protocol ${welcomeA.protocol}`);
  if (welcomeA.authority !== 'server') fail('welcome did not advertise server authority');
  if (!welcomeB.players.some((p) => p.id === welcomeA.peerId)) fail('B did not see A in its roster');
  pass('both clients handshake on protocol 2 and see each other');

  // Pose so the relay has positions for both.
  const pose = { x: 0, y: 100000, z: 0, yaw: 0, pitch: 0, roll: 0, vx: 0, vy: 0, vz: 0 };
  a.ws.send(JSON.stringify({ t: 'pose', seq: 1, pose, fire: false, health: 1 }));
  b.ws.send(JSON.stringify({ t: 'pose', seq: 1, pose, fire: false, health: 1 }));
  await sleep(200);
  if (!b.inbox.some((m) => m.t === 'state')) fail('B never received A’s state');
  pass('pose fan-out works');

  // Spawn protection is still active (8 s), so this claim must be dropped.
  const before = b.inbox.filter((m) => m.t === 'hit').length;
  a.ws.send(JSON.stringify({ t: 'hit', targetId: welcomeB.peerId, part: 'pilot', amount: 7 }));
  await sleep(300);
  const after = b.inbox.filter((m) => m.t === 'hit').length;
  if (after !== before) fail('hit landed during spawn protection');
  pass('spawn-guard hit claim rejected');

  // A cross-kill claim for a peer must be refused too.
  a.ws.send(JSON.stringify({ t: 'kill', targetId: welcomeB.peerId, cause: 'guns' }));
  await sleep(300);
  if (b.inbox.some((m) => m.t === 'kill')) fail('cross-kill claim was broadcast');
  pass('cross-kill claim rejected');

  a.ws.close();
  b.ws.close();
  console.log(`\nRelay probe passed (${external ? 'external relay' : 'spawned LAN relay'}).`);
  relay?.kill();
  process.exit(0);
} catch (error) {
  fail(error instanceof Error ? error.stack ?? error.message : String(error));
}
