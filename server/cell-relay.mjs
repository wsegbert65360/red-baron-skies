/**
 * Tiny WebSocket cell relay for 2–4 player Shared mode.
 *
 *   npm i ws
 *   npm run relay
 *
 * Clients connect with ?cellId=cell:38.5300:-93.5200
 * Hit authority matches the Cloudflare relay (../authority.mjs): spawn guard,
 * range, claim rate, per-part damage and kill credit are decided here, not by
 * the client that claims them.
 *
 * For two browsers on Freebuff (cross-device), deploy server/cf-relay
 * to Cloudflare Workers free Durable Objects instead — see FREEBUFF_PUBLISH.md.
 */

import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

import {
  AUTHORITY,
  addPeer,
  applyHit,
  applyKillClaim,
  applyPose,
  createAuthority,
  removePeer,
  snapshot,
} from './authority.mjs';

const PORT = Number(process.env.RBS_RELAY_PORT || 8787);
const CAPACITY = AUTHORITY.capacity;
const PROTOCOL = AUTHORITY.protocol;
const PEER_LIVERIES = ['tan', 'olive', 'grey', 'ace', 'red'];

/** @type {Map<string, { authority: ReturnType<typeof createAuthority>, sockets: Map<string, import('ws').WebSocket> }>} */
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
      authority: 'server',
      cells: cells.size,
      peers: [...cells.values()].reduce((n, room) => n + room.sockets.size, 0),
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

  let cell = cells.get(cellId);
  if (!cell) {
    cell = { authority: createAuthority(), sockets: new Map() };
    cells.set(cellId, cell);
  }
  if (cell.authority.peers.size >= CAPACITY) {
    ws.send(JSON.stringify({ t: 'kick', reason: 'Cell full (max 4)' }));
    ws.close();
    return;
  }

  const livery = PEER_LIVERIES[cell.authority.peers.size % PEER_LIVERIES.length];
  const peer = addPeer(cell.authority, { id: peerId, livery, now: Date.now() });
  cell.sockets.set(peerId, ws);

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const now = Date.now();

    if (msg.t === 'hello') {
      if (msg.protocol !== PROTOCOL) {
        ws.send(JSON.stringify({
          t: 'error',
          message: `Protocol mismatch (relay ${PROTOCOL}, client ${msg.protocol})`,
        }));
        ws.close();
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
      const others = [...cell.authority.peers.values()]
        .filter((p) => p.id !== peerId)
        .map((p) => snapshot(p, now));
      ws.send(JSON.stringify({
        t: 'welcome',
        protocol: PROTOCOL,
        peerId,
        cellId,
        authority: 'server',
        players: others,
        livery: peer.livery,
      }));
      broadcast(cell, peerId, { t: 'join', peer: snapshot(peer, now) });
      return;
    }

    if (msg.t === 'pose') {
      const result = applyPose(cell.authority, peerId, msg, now);
      if (!result.ok) return;
      broadcast(cell, null, { t: 'state', seq: msg.seq || 0, peers: [snapshot(peer, now)] });
      if (result.death) broadcast(cell, null, { t: 'kill', ...result.death });
      return;
    }

    if (msg.t === 'hit') {
      const result = applyHit(cell.authority, peerId, msg, now);
      if (!result.ok) return;
      broadcast(cell, null, { t: 'hit', ...result.hit });
      if (result.hit.killed) {
        broadcast(cell, null, {
          t: 'kill',
          attackerId: result.hit.attackerId,
          targetId: result.hit.targetId,
          cause: 'guns',
        });
      }
      return;
    }

    if (msg.t === 'kill') {
      const result = applyKillClaim(cell.authority, peerId, msg, now);
      if (!result.ok) return;
      broadcast(cell, null, { t: 'kill', ...result.kill });
      return;
    }

    if (msg.t === 'leave') {
      ws.close();
    }
  });

  ws.on('close', () => {
    if (!cell.authority.peers.has(peerId)) return;
    removePeer(cell.authority, peerId);
    cell.sockets.delete(peerId);
    broadcast(cell, null, { t: 'leave', peerId });
    if (cell.sockets.size === 0) cells.delete(cellId);
  });
});

/**
 * @param {{ authority: ReturnType<typeof createAuthority>, sockets: Map<string, import('ws').WebSocket> }} cell
 * @param {string | null} exceptId  null = include everyone
 */
function broadcast(cell, exceptId, msg) {
  const raw = JSON.stringify(msg);
  for (const [id, socket] of cell.sockets) {
    if (exceptId != null && id === exceptId) continue;
    if (socket.readyState === 1) socket.send(raw);
  }
}

httpServer.listen(PORT, () => {
  console.log(`[rbs-relay] ws://127.0.0.1:${PORT}?cellId=cell:…  (capacity ${CAPACITY}, protocol ${PROTOCOL}, server hit authority)`);
  console.log(`[rbs-relay] health http://127.0.0.1:${PORT}/health`);
});
