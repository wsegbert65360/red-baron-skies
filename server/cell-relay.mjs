/**
 * Tiny WebSocket cell relay for the 2–4 player spike.
 *
 *   npm run build
 *   node server/cell-relay.mjs
 *
 * Clients connect with ?cellId=cell:38.5300:-93.5200
 * No auth, no persistence — local / LAN playtests only.
 *
 * Requires: npm i ws   (optional peer dep; not bundled with the Vite app)
 */

import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.RBS_RELAY_PORT || 8787);
const CAPACITY = 4;
const PROTOCOL = 1;

/** @typedef {{ id: string, name: string, cellId: string, pose: object, fire: boolean, health: number, spawnGuard: number, ws: import('ws').WebSocket }} Peer */

/** @type {Map<string, Map<string, Peer>>} */
const cells = new Map();

const httpServer = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('Red Baron Skies cell relay\n');
});

const wss = new WebSocketServer({ server: httpServer });

wss.on('connection', (ws, req) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const cellId = url.searchParams.get('cellId') || 'cell:unknown';
  const peerId = `p-${Math.random().toString(36).slice(2, 8)}`;

  let room = cells.get(cellId);
  if (!room) {
    room = new Map();
    cells.set(cellId, room);
  }
  if (room.size >= CAPACITY) {
    ws.send(JSON.stringify({ t: 'kick', reason: 'Cell full (max 4)' }));
    ws.close();
    return;
  }

  /** @type {Peer} */
  const peer = {
    id: peerId,
    name: 'Pilot',
    cellId,
    pose: { x: 0, y: 8000, z: 0, yaw: 0, pitch: 0, roll: 0, vx: 0, vy: 0, vz: 0 },
    fire: false,
    health: 1,
    spawnGuard: 8,
    ws,
  };

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (msg.t === 'hello') {
      if (msg.protocol !== PROTOCOL) {
        ws.send(JSON.stringify({ t: 'error', message: 'Protocol mismatch' }));
        return;
      }
      peer.name = String(msg.name || 'Pilot').slice(0, 24);
      room.set(peerId, peer);
      const others = [...room.values()].filter((p) => p.id !== peerId).map(snapshot);
      ws.send(JSON.stringify({
        t: 'welcome',
        protocol: PROTOCOL,
        peerId,
        cellId,
        players: others,
      }));
      broadcast(room, peerId, { t: 'join', peer: snapshot(peer) });
      return;
    }
    if (msg.t === 'pose') {
      peer.pose = msg.pose;
      peer.fire = !!msg.fire;
      peer.health = Number(msg.health) || 0;
      peer.spawnGuard = Math.max(0, peer.spawnGuard - 0.05);
      // Fan out compact state to others in the cell.
      broadcast(room, peerId, {
        t: 'state',
        seq: msg.seq || 0,
        peers: [snapshot(peer)],
      });
      return;
    }
    if (msg.t === 'leave') {
      ws.close();
    }
  });

  ws.on('close', () => {
    room.delete(peerId);
    broadcast(room, peerId, { t: 'leave', peerId });
    if (room.size === 0) cells.delete(cellId);
  });
});

function snapshot(peer) {
  return {
    id: peer.id,
    name: peer.name,
    pose: peer.pose,
    fire: peer.fire,
    health: peer.health,
    spawnGuard: peer.spawnGuard,
  };
}

function broadcast(room, exceptId, msg) {
  const raw = JSON.stringify(msg);
  for (const p of room.values()) {
    if (p.id === exceptId) continue;
    if (p.ws.readyState === 1) p.ws.send(raw);
  }
}

httpServer.listen(PORT, () => {
  console.log(`[rbs-relay] ws://127.0.0.1:${PORT}?cellId=cell:…  (capacity ${CAPACITY})`);
});
