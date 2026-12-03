/**
 * Tiny WebSocket cell relay for 2–4 player Shared mode.
 *
 *   npm i ws
 *   npm run relay
 *
 * Clients connect with ?cellId=cell:38.5300:-93.5200
 * No auth, no persistence — local / LAN playtests.
 *
 * For two browsers on Freebuff (cross-device), deploy server/cf-relay
 * to Cloudflare Workers free Durable Objects instead — see FREEBUFF_PUBLISH.md.
 */

import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.RBS_RELAY_PORT || 8787);
const CAPACITY = 4;
const PROTOCOL = 1;
const PEER_LIVERIES = ['tan', 'olive', 'grey', 'ace', 'red'];

/** @typedef {{ id: string, name: string, cellId: string, pose: object, fire: boolean, health: number, spawnGuard: number, livery: string, ws: import('ws').WebSocket }} Peer */

/** @type {Map<string, Map<string, Peer>>} */
const cells = new Map();

const httpServer = createServer((req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  if (url.pathname === '/health') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'access-control-allow-origin': '*',
    });
    res.end(JSON.stringify({
      ok: true,
      protocol: PROTOCOL,
      capacity: CAPACITY,
      cells: cells.size,
      peers: [...cells.values()].reduce((n, room) => n + room.size, 0),
    }));
    return;
  }
  res.writeHead(200, {
    'content-type': 'text/plain',
    'access-control-allow-origin': '*',
  });
  res.end('Red Baron Skies cell relay\nGET /health · WS ?cellId=cell:…\n');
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

  const livery = PEER_LIVERIES[room.size % PEER_LIVERIES.length];

  /** @type {Peer} */
  const peer = {
    id: peerId,
    name: 'Pilot',
    cellId,
    pose: { x: 0, y: 8000, z: 0, yaw: 0, pitch: 0, roll: 0, vx: 0, vy: 0, vz: 0 },
    fire: false,
    health: 1,
    spawnGuard: 8,
    livery,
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
      if (msg.cellId && msg.cellId !== cellId) {
        ws.send(JSON.stringify({ t: 'error', message: 'cellId mismatch' }));
        ws.close();
        return;
      }
      peer.name = String(msg.name || 'Pilot').slice(0, 24);
      if (typeof msg.livery === 'string' && PEER_LIVERIES.includes(msg.livery)) {
        peer.livery = msg.livery;
      }
      room.set(peerId, peer);
      const others = [...room.values()].filter((p) => p.id !== peerId).map(snapshot);
      ws.send(JSON.stringify({
        t: 'welcome',
        protocol: PROTOCOL,
        peerId,
        cellId,
        players: others,
        livery: peer.livery,
      }));
      broadcast(room, peerId, { t: 'join', peer: snapshot(peer) });
      return;
    }
    if (msg.t === 'pose') {
      if (!room.has(peerId)) return;
      peer.pose = msg.pose;
      peer.fire = !!msg.fire;
      peer.health = Number(msg.health) || 0;
      peer.spawnGuard = Math.max(0, peer.spawnGuard - 0.05);
      if (Number.isFinite(msg.score)) peer.score = Number(msg.score);
      if (Number.isFinite(msg.kills)) peer.kills = Number(msg.kills);
      if (Number.isFinite(msg.hits)) peer.hits = Number(msg.hits);
      broadcast(room, peerId, {
        t: 'state',
        seq: msg.seq || 0,
        peers: [snapshot(peer)],
      });
      return;
    }
    if (msg.t === 'hit') {
      if (!room.has(peerId)) return;
      const targetId = String(msg.targetId || '');
      if (!targetId) return;
      broadcast(room, peerId, {
        t: 'hit',
        attackerId: peerId,
        targetId,
        part: typeof msg.part === 'string' ? msg.part.slice(0, 16) : undefined,
        amount: Number.isFinite(msg.amount) ? Number(msg.amount) : undefined,
        killed: !!msg.killed,
      });
      return;
    }
    if (msg.t === 'kill') {
      if (!room.has(peerId)) return;
      const targetId = String(msg.targetId || '');
      if (!targetId) return;
      broadcast(room, null, {
        t: 'kill',
        attackerId: peerId,
        targetId,
        cause: typeof msg.cause === 'string' ? msg.cause.slice(0, 24) : 'guns',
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
    livery: peer.livery,
    score: peer.score,
    kills: peer.kills,
    hits: peer.hits,
  };
}

/** @param {string | null} exceptId  null = include everyone */
function broadcast(room, exceptId, msg) {
  const raw = JSON.stringify(msg);
  for (const p of room.values()) {
    if (exceptId != null && p.id === exceptId) continue;
    if (p.ws.readyState === 1) p.ws.send(raw);
  }
}

httpServer.listen(PORT, () => {
  console.log(`[rbs-relay] ws://127.0.0.1:${PORT}?cellId=cell:…  (capacity ${CAPACITY})`);
  console.log(`[rbs-relay] health http://127.0.0.1:${PORT}/health`);
});
