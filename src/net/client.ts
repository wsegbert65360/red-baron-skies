import {
  NET_PROTOCOL,
  decodeServer,
  encodeClient,
  quantizePose,
  type ClientMessage,
  type QuantizedPose,
  type RemoteSnapshot,
  type ServerMessage,
} from './protocol';

export type NetStatus = 'idle' | 'connecting' | 'joined' | 'alone' | 'error' | 'closed';

export interface NetClientOptions {
  url: string;
  cellId: string;
  name?: string;
  livery?: string;
  /** Called on remote join/leave/state. */
  onPeers?: (peers: RemoteSnapshot[]) => void;
  onStatus?: (status: NetStatus, detail?: string) => void;
  onMessage?: (msg: ServerMessage) => void;
  onHit?: (
    attackerId: string,
    targetId: string,
    part?: string,
    amount?: number,
    killed?: boolean,
  ) => void;
  onKill?: (attackerId: string, targetId: string, cause?: string) => void;
}

/**
 * Thin WebSocket client for the cell relay (LAN Node or Cloudflare DO).
 * When the relay is unreachable, status becomes `alone` and the caller fills with AI.
 */
export class NetClient {
  private ws: WebSocket | null = null;
  private peers = new Map<string, RemoteSnapshot>();
  private peerId: string | null = null;
  private status: NetStatus = 'idle';
  private seq = 0;
  private readonly opts: NetClientOptions;

  constructor(opts: NetClientOptions) {
    this.opts = opts;
  }

  get id(): string | null {
    return this.peerId;
  }

  get currentStatus(): NetStatus {
    return this.status;
  }

  listPeers(): RemoteSnapshot[] {
    return [...this.peers.values()];
  }

  connect(): void {
    if (this.ws) this.close();
    this.setStatus('connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.opts.url);
    } catch (error) {
      this.setStatus('error', error instanceof Error ? error.message : String(error));
      this.setStatus('alone', 'Relay unavailable — flying with AI fill');
      return;
    }
    this.ws = ws;
    ws.addEventListener('open', () => {
      this.send({
        t: 'hello',
        protocol: NET_PROTOCOL,
        cellId: this.opts.cellId,
        name: this.opts.name ?? 'Pilot',
        livery: this.opts.livery,
      });
    });
    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return;
      const msg = decodeServer(event.data);
      if (!msg) return;
      this.handle(msg);
      this.opts.onMessage?.(msg);
    });
    ws.addEventListener('close', () => {
      this.ws = null;
      this.peers.clear();
      this.opts.onPeers?.([]);
      if (this.status !== 'error') this.setStatus('closed');
      this.setStatus('alone', 'Disconnected — AI fill');
    });
    ws.addEventListener('error', () => {
      this.setStatus('error', 'WebSocket error');
      this.setStatus('alone', 'Relay unavailable — flying with AI fill');
    });
  }

  /** Push local pose at ~NET_TICK_HZ from the game loop. */
  sendPose(
    pose: QuantizedPose,
    fire: boolean,
    health: number,
    scoreboard?: { score: number; kills: number; hits: number },
  ): void {
    this.seq += 1;
    this.send({
      t: 'pose',
      seq: this.seq,
      pose,
      fire,
      health,
      score: scoreboard?.score,
      kills: scoreboard?.kills,
      hits: scoreboard?.hits,
    });
  }

  sendPoseFromWorld(
    p: {
      x: number; y: number; z: number;
      yaw: number; pitch: number; roll: number;
      vx: number; vy: number; vz: number;
    },
    fire: boolean,
    health: number,
    scoreboard?: { score: number; kills: number; hits: number },
  ): void {
    this.sendPose(quantizePose(p), fire, health, scoreboard);
  }

  sendHit(
    targetId: string,
    part?: string,
    amount?: number,
    killed?: boolean,
  ): void {
    this.send({ t: 'hit', targetId, part, amount, killed });
  }

  sendKill(targetId: string, cause = 'guns'): void {
    this.send({ t: 'kill', targetId, cause });
  }

  leave(): void {
    this.send({ t: 'leave' });
    this.close();
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    this.peers.clear();
    this.peerId = null;
  }

  private send(msg: ClientMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(encodeClient(msg));
  }

  private handle(msg: ServerMessage): void {
    switch (msg.t) {
      case 'welcome':
        this.peerId = msg.peerId;
        this.peers.clear();
        for (const p of msg.players) this.peers.set(p.id, p);
        this.setStatus(this.peers.size > 0 ? 'joined' : 'alone');
        this.opts.onPeers?.(this.listPeers());
        break;
      case 'join':
        this.peers.set(msg.peer.id, msg.peer);
        this.setStatus('joined');
        this.opts.onPeers?.(this.listPeers());
        break;
      case 'leave':
        this.peers.delete(msg.peerId);
        this.setStatus(this.peers.size > 0 ? 'joined' : 'alone');
        this.opts.onPeers?.(this.listPeers());
        break;
      case 'state':
        for (const p of msg.peers) {
          const prior = this.peers.get(p.id);
          this.peers.set(p.id, {
            ...p,
            score: p.score ?? prior?.score,
            kills: p.kills ?? prior?.kills,
            hits: p.hits ?? prior?.hits,
          });
        }
        this.opts.onPeers?.(this.listPeers());
        break;
      case 'hit': {
        // Relay-authoritative health: keep the rendered peer in step with the
        // damage the relay actually accepted, not with the shooter's claim.
        if (typeof msg.hp === 'number' && msg.targetId !== this.peerId) {
          const peer = this.peers.get(msg.targetId);
          if (peer) {
            peer.health = msg.hp;
            this.opts.onPeers?.(this.listPeers());
          }
        }
        this.opts.onHit?.(
          msg.attackerId,
          msg.targetId,
          msg.part,
          msg.amount,
          msg.killed,
        );
        break;
      }
      case 'kill':
        this.opts.onKill?.(msg.attackerId, msg.targetId, msg.cause);
        break;
      case 'kick':
        this.setStatus('error', msg.reason);
        this.close();
        break;
      case 'error':
        this.setStatus('error', msg.message);
        break;
      default:
        break;
    }
  }

  private setStatus(status: NetStatus, detail?: string): void {
    this.status = status;
    this.opts.onStatus?.(status, detail);
  }
}
