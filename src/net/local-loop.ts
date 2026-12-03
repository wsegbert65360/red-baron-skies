/**
 * In-tab 2–4 player prototype using BroadcastChannel (same browser / same origin).
 * Open two tabs on the same Freebuff URL → same cellId → fight without a relay.
 */

import {
  NET_PROTOCOL,
  PEER_LIVERIES,
  quantizePose,
  type QuantizedPose,
  type RemoteSnapshot,
} from './protocol';

interface HelloFrame {
  kind: 'hello';
  protocol: number;
  cellId: string;
  id: string;
  name: string;
  livery: string;
}

interface PoseFrame {
  kind: 'pose';
  cellId: string;
  id: string;
  name: string;
  pose: QuantizedPose;
  fire: boolean;
  health: number;
  spawnGuard: number;
  livery: string;
  score?: number;
  kills?: number;
  hits?: number;
}

interface HitFrame {
  kind: 'hit';
  cellId: string;
  attackerId: string;
  targetId: string;
  part?: string;
  amount?: number;
  killed?: boolean;
}

interface KillFrame {
  kind: 'kill';
  cellId: string;
  attackerId: string;
  targetId: string;
  cause?: string;
}

interface LeaveFrame {
  kind: 'leave';
  cellId: string;
  id: string;
}

type Frame = HelloFrame | PoseFrame | HitFrame | KillFrame | LeaveFrame;

export interface SpawnPose {
  x: number; y: number; z: number;
  yaw: number; pitch: number; roll: number;
  vx: number; vy: number; vz: number;
}

export interface LocalLoopOptions {
  cellId: string;
  name?: string;
  livery?: string;
  /**
   * Where this client starts. Peers that have not sent a live pose yet render
   * here, so a paused/heavily throttled tab does not sit at a fixed altitude
   * below the terrain.
   */
  spawnPose?: SpawnPose;
  onPeers?: (peers: RemoteSnapshot[]) => void;
  onStatus?: (status: 'alone' | 'joined', detail?: string) => void;
  onHit?: (
    attackerId: string,
    targetId: string,
    part?: string,
    amount?: number,
    killed?: boolean,
  ) => void;
  onKill?: (attackerId: string, targetId: string, cause?: string) => void;
}

/** Same-origin multi-tab cell session (no server). */
export class LocalLoop {
  private readonly id = `local-${Math.random().toString(36).slice(2, 9)}`;
  private readonly name: string;
  private readonly cellId: string;
  private readonly livery: string;
  private readonly fallbackPose: QuantizedPose;
  private readonly channel: BroadcastChannel | null;
  private peers = new Map<string, RemoteSnapshot>();
  private onPeers?: (peers: RemoteSnapshot[]) => void;
  private onStatus?: (status: 'alone' | 'joined', detail?: string) => void;
  private onHit?: LocalLoopOptions['onHit'];
  private onKill?: (attackerId: string, targetId: string, cause?: string) => void;
  private alive = false;

  constructor(opts: LocalLoopOptions) {
    this.cellId = opts.cellId;
    this.name = opts.name ?? 'Pilot';
    this.livery = opts.livery
      ?? PEER_LIVERIES[Math.floor(Math.random() * PEER_LIVERIES.length)];
    this.fallbackPose = opts.spawnPose
      ? quantizePose(opts.spawnPose)
      : quantizePose({ x: 0, y: 80, z: 0, yaw: 0, pitch: 0, roll: 0, vx: 0, vy: 0, vz: 0 });
    this.onPeers = opts.onPeers;
    this.onStatus = opts.onStatus;
    this.onHit = opts.onHit;
    this.onKill = opts.onKill;
    if (typeof BroadcastChannel === 'undefined') {
      this.channel = null;
      return;
    }
    this.channel = new BroadcastChannel(`rbs-cell:${opts.cellId}`);
    this.channel.onmessage = (event: MessageEvent<Frame>) => {
      this.handle(event.data);
    };
  }

  get peerId(): string {
    return this.id;
  }

  start(): void {
    this.alive = true;
    this.broadcast({
      kind: 'hello',
      protocol: NET_PROTOCOL,
      cellId: this.cellId,
      id: this.id,
      name: this.name,
      livery: this.livery,
    });
    this.emitStatus();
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
    if (!this.alive) return;
    this.broadcast({
      kind: 'pose',
      cellId: this.cellId,
      id: this.id,
      name: this.name,
      pose: quantizePose(p),
      fire,
      health,
      spawnGuard: 0,
      livery: this.livery,
      score: scoreboard?.score,
      kills: scoreboard?.kills,
      hits: scoreboard?.hits,
    });
  }

  sendHit(
    targetId: string,
    part?: string,
    amount?: number,
    killed?: boolean,
  ): void {
    if (!this.alive) return;
    this.broadcast({
      kind: 'hit',
      cellId: this.cellId,
      attackerId: this.id,
      targetId,
      part,
      amount,
      killed,
    });
  }

  sendKill(targetId: string, cause = 'guns'): void {
    if (!this.alive) return;
    this.broadcast({
      kind: 'kill',
      cellId: this.cellId,
      attackerId: this.id,
      targetId,
      cause,
    });
  }

  stop(): void {
    if (!this.alive) return;
    this.alive = false;
    this.broadcast({ kind: 'leave', cellId: this.cellId, id: this.id });
    this.channel?.close();
    this.peers.clear();
  }

  listPeers(): RemoteSnapshot[] {
    return [...this.peers.values()];
  }

  private handle(frame: Frame): void {
    if (!frame || frame.cellId !== this.cellId) return;
    if (frame.kind === 'hello' && frame.id !== this.id) {
      if (frame.protocol !== NET_PROTOCOL) return;
      // Only ACK the first sighting. Replying to every hello caused an
      // infinite A↔B hello storm that starved the game loop / FIGHT ON path.
      const prior = this.peers.get(frame.id);
      const isNew = !prior;
      this.peers.set(frame.id, {
        id: frame.id,
        name: frame.name,
        pose: prior?.pose ?? { ...this.fallbackPose },
        fire: prior?.fire ?? false,
        health: prior?.health ?? 1,
        spawnGuard: prior?.spawnGuard ?? 8,
        livery: frame.livery || prior?.livery,
      });
      if (!isNew) return;
      this.broadcast({
        kind: 'hello',
        protocol: NET_PROTOCOL,
        cellId: this.cellId,
        id: this.id,
        name: this.name,
        livery: this.livery,
      });
      this.emitPeers();
      return;
    }
    if (frame.kind === 'pose' && frame.id !== this.id) {
      this.peers.set(frame.id, {
        id: frame.id,
        name: frame.name,
        pose: frame.pose,
        fire: frame.fire,
        health: frame.health,
        spawnGuard: frame.spawnGuard,
        livery: frame.livery,
        score: frame.score,
        kills: frame.kills,
        hits: frame.hits,
      });
      this.emitPeers();
      return;
    }
    if (frame.kind === 'hit' && frame.attackerId !== this.id) {
      this.onHit?.(
        frame.attackerId,
        frame.targetId,
        frame.part,
        frame.amount,
        frame.killed,
      );
      return;
    }
    if (frame.kind === 'kill' && frame.attackerId !== this.id) {
      this.onKill?.(frame.attackerId, frame.targetId, frame.cause);
      return;
    }
    if (frame.kind === 'leave') {
      this.peers.delete(frame.id);
      this.emitPeers();
    }
  }

  private broadcast(frame: Frame): void {
    try {
      this.channel?.postMessage(frame);
    } catch {
      // Channel closed.
    }
  }

  private emitPeers(): void {
    this.onPeers?.(this.listPeers());
    this.emitStatus();
  }

  private emitStatus(): void {
    const n = this.peers.size;
    this.onStatus?.(n > 0 ? 'joined' : 'alone', n > 0 ? `${n + 1} pilots in cell` : 'Waiting for peers');
  }
}
