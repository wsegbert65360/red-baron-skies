/**
 * Free Cloudflare Durable Object cell relay for Red Baron Skies Shared mode.
 * Sticky per-cellId rooms so two browsers can fight.
 *
 * Hit authority lives in ../authority.mjs, shared with the LAN Node relay, so
 * the same rules (spawn guard, range, claim rate, per-part damage, kill credit)
 * apply whichever transport a cell uses.
 *
 * Deploy (Cloudflare free account):
 *   cd server/cf-relay && npx wrangler login && npm run deploy
 *
 * Client:
 *   https://red-baron-skies-h3dt33.freebuff.site/?relay=wss://rbs-cell-relay.<acct>.workers.dev
 */

import {
  AUTHORITY,
  addPeer,
  applyHit,
  applyKillClaim,
  applyPose,
  createAuthority,
  removePeer,
  snapshot,
} from '../authority.mjs';

const PROTOCOL = AUTHORITY.protocol;
const CAPACITY = AUTHORITY.capacity;
const PEER_LIVERIES = ['tan', 'olive', 'grey', 'ace', 'red'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({
        ok: true,
        protocol: PROTOCOL,
        capacity: CAPACITY,
        authority: 'server',
        service: 'rbs-cell-relay',
      }, {
        headers: { 'access-control-allow-origin': '*' },
      });
    }

    if (request.headers.get('Upgrade') !== 'websocket') {
      return new Response(
        'Red Baron Skies cell relay (Durable Object)\n'
        + 'WS ?cellId=cell:lat:lon · GET /health\n',
        { status: 200, headers: { 'content-type': 'text/plain' } },
      );
    }

    const cellId = url.searchParams.get('cellId') || 'cell:unknown';
    const id = env.CELL_ROOM.idFromName(cellId);
    const stub = env.CELL_ROOM.get(id);
    return stub.fetch(request);
  },
};

/**
 * One Durable Object instance per GPS cellId.
 * Hibernates when empty (Workers free-tier friendly).
 */
export class CellRoom {
  constructor(state) {
    this.state = state;
    /** @type {Map<string, object>} authority peers id → peer */
    this.authority = createAuthority();
    /** @type {Map<string, WebSocket>} */
    this.sockets = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const cellId = url.searchParams.get('cellId') || 'cell:unknown';

    if (this.authority.peers.size >= CAPACITY) {
      return new Response(JSON.stringify({ t: 'kick', reason: 'Cell full (max 4)' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const peerId = `p-${crypto.randomUUID().slice(0, 8)}`;
    const livery = PEER_LIVERIES[this.authority.peers.size % PEER_LIVERIES.length];
    const peer = addPeer(this.authority, { id: peerId, livery, now: Date.now() });
    this.sockets.set(peerId, server);

    server.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : '');
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      const now = Date.now();

      if (msg.t === 'hello') {
        if (msg.protocol !== PROTOCOL) {
          server.send(JSON.stringify({
            t: 'error',
            message: `Protocol mismatch (relay ${PROTOCOL}, client ${msg.protocol})`,
          }));
          server.close(1008, 'protocol mismatch');
          return;
        }
        if (msg.cellId && msg.cellId !== cellId) {
          server.send(JSON.stringify({ t: 'error', message: 'cellId mismatch' }));
          server.close(1008, 'cellId mismatch');
          return;
        }
        peer.name = String(msg.name || 'Pilot').slice(0, 24);
        if (typeof msg.livery === 'string' && PEER_LIVERIES.includes(msg.livery)) {
          peer.livery = msg.livery;
        }
        const others = [...this.authority.peers.values()]
          .filter((p) => p.id !== peerId)
          .map((p) => snapshot(p, now));
        server.send(JSON.stringify({
          t: 'welcome',
          protocol: PROTOCOL,
          peerId,
          cellId,
          authority: 'server',
          players: others,
          livery: peer.livery,
        }));
        this.broadcast(peerId, { t: 'join', peer: snapshot(peer, now) });
        return;
      }

      if (msg.t === 'pose') {
        const result = applyPose(this.authority, peerId, msg, now);
        if (!result.ok) return;
        this.broadcast(null, { t: 'state', seq: msg.seq || 0, peers: [snapshot(peer, now)] });
        if (result.death) this.broadcast(null, { t: 'kill', ...result.death });
        return;
      }

      if (msg.t === 'hit') {
        const result = applyHit(this.authority, peerId, msg, now);
        if (!result.ok) return;
        this.broadcast(null, { t: 'hit', ...result.hit });
        if (result.hit.killed) {
          this.broadcast(null, {
            t: 'kill',
            attackerId: result.hit.attackerId,
            targetId: result.hit.targetId,
            cause: 'guns',
          });
        }
        return;
      }

      if (msg.t === 'kill') {
        const result = applyKillClaim(this.authority, peerId, msg, now);
        if (!result.ok) return;
        this.broadcast(null, { t: 'kill', ...result.kill });
        return;
      }

      if (msg.t === 'leave') {
        server.close(1000, 'leave');
      }
    });

    const cleanup = () => {
      if (!this.authority.peers.has(peerId)) return;
      removePeer(this.authority, peerId);
      this.sockets.delete(peerId);
      this.broadcast(null, { t: 'leave', peerId });
    };
    server.addEventListener('close', cleanup);
    server.addEventListener('error', cleanup);

    return new Response(null, { status: 101, webSocket: client });
  }

  /** @param {string | null} exceptId */
  broadcast(exceptId, msg) {
    const raw = JSON.stringify(msg);
    for (const [id, ws] of this.sockets) {
      if (exceptId != null && id === exceptId) continue;
      try {
        ws.send(raw);
      } catch {
        // peer already closed
      }
    }
  }
}
