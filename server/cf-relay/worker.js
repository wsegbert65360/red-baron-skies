/**
 * Free Cloudflare Durable Object cell relay for Red Baron Skies Shared mode.
 * Sticky per-cellId rooms so two browsers on Freebuff can fight.
 *
 * Deploy (Cloudflare free account):
 *   cd server/cf-relay && npx wrangler deploy
 *
 * Client:
 *   https://red-baron-skies-….freebuff.site/?relay=wss://rbs-cell-relay.<acct>.workers.dev
 */

const PROTOCOL = 1;
const CAPACITY = 4;
const PEER_LIVERIES = ['tan', 'olive', 'grey', 'ace', 'red'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return Response.json({
        ok: true,
        protocol: PROTOCOL,
        capacity: CAPACITY,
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
    /** @type {Map<string, { id: string, name: string, pose: object, fire: boolean, health: number, spawnGuard: number, livery: string, ws: WebSocket }>} */
    this.peers = new Map();
  }

  async fetch(request) {
    const url = new URL(request.url);
    const cellId = url.searchParams.get('cellId') || 'cell:unknown';

    if (this.peers.size >= CAPACITY) {
      return new Response(JSON.stringify({ t: 'kick', reason: 'Cell full (max 4)' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const peerId = `p-${crypto.randomUUID().slice(0, 8)}`;
    const livery = PEER_LIVERIES[this.peers.size % PEER_LIVERIES.length];
    const peer = {
      id: peerId,
      name: 'Pilot',
      pose: { x: 0, y: 8000, z: 0, yaw: 0, pitch: 0, roll: 0, vx: 0, vy: 0, vz: 0 },
      fire: false,
      health: 1,
      spawnGuard: 8,
      livery,
      ws: server,
    };

    server.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : '');
      } catch {
        return;
      }
      if (msg.t === 'hello') {
        if (msg.protocol !== PROTOCOL) {
          server.send(JSON.stringify({ t: 'error', message: 'Protocol mismatch' }));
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
        this.peers.set(peerId, peer);
        const others = [...this.peers.values()]
          .filter((p) => p.id !== peerId)
          .map((p) => snapshot(p));
        server.send(JSON.stringify({
          t: 'welcome',
          protocol: PROTOCOL,
          peerId,
          cellId,
          players: others,
          livery: peer.livery,
        }));
        this.broadcast(peerId, { t: 'join', peer: snapshot(peer) });
        return;
      }
      if (msg.t === 'pose') {
        if (!this.peers.has(peerId)) return;
        peer.pose = msg.pose;
        peer.fire = !!msg.fire;
        peer.health = Number(msg.health) || 0;
        peer.spawnGuard = Math.max(0, peer.spawnGuard - 0.05);
        if (Number.isFinite(msg.score)) peer.score = Number(msg.score);
        if (Number.isFinite(msg.kills)) peer.kills = Number(msg.kills);
        if (Number.isFinite(msg.hits)) peer.hits = Number(msg.hits);
        this.broadcast(peerId, {
          t: 'state',
          seq: msg.seq || 0,
          peers: [snapshot(peer)],
        });
        return;
      }
      if (msg.t === 'hit') {
        if (!this.peers.has(peerId)) return;
        const targetId = String(msg.targetId || '');
        if (!targetId) return;
        this.broadcast(peerId, {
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
        if (!this.peers.has(peerId)) return;
        const targetId = String(msg.targetId || '');
        if (!targetId) return;
        this.broadcast(null, {
          t: 'kill',
          attackerId: peerId,
          targetId,
          cause: typeof msg.cause === 'string' ? msg.cause.slice(0, 24) : 'guns',
        });
        return;
      }
      if (msg.t === 'leave') {
        server.close(1000, 'leave');
      }
    });

    const cleanup = () => {
      this.peers.delete(peerId);
      this.broadcast(peerId, { t: 'leave', peerId });
    };
    server.addEventListener('close', cleanup);
    server.addEventListener('error', cleanup);

    return new Response(null, { status: 101, webSocket: client });
  }

  /** @param {string | null} exceptId */
  broadcast(exceptId, msg) {
    const raw = JSON.stringify(msg);
    for (const p of this.peers.values()) {
      if (exceptId != null && p.id === exceptId) continue;
      try {
        p.ws.send(raw);
      } catch {
        // peer already closed
      }
    }
  }
}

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
