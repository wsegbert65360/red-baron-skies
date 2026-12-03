/**
 * Shared-mode cell session: LocalLoop (multi-tab) or NetClient (cross-browser relay).
 */

import { LocalLoop, type SpawnPose } from './local-loop';
import { NetClient, type NetStatus } from './client';
import {
  relayUrlForCell,
  resolveRelayUrl,
  type RemoteSnapshot,
} from './protocol';

export type CellTransport = 'local' | 'relay';

export interface CellSessionOptions {
  cellId: string;
  name?: string;
  livery?: string;
  /** LocalLoop placeholder pose until a peer's first live pose arrives. */
  spawnPose?: SpawnPose;
  /** Override relay base (otherwise ?relay= / VITE_RELAY_URL). */
  relayUrl?: string | null;
  onPeers?: (peers: RemoteSnapshot[]) => void;
  onStatus?: (status: 'alone' | 'joined' | NetStatus, detail?: string) => void;
  onHit?: (
    attackerId: string,
    targetId: string,
    part?: string,
    amount?: number,
    killed?: boolean,
  ) => void;
  onKill?: (attackerId: string, targetId: string, cause?: string) => void;
}

/** Unified send/receive surface for Shared mode. */
export class CellSession {
  readonly transport: CellTransport;
  private local: LocalLoop | null = null;
  private net: NetClient | null = null;

  constructor(private readonly opts: CellSessionOptions) {
    const base = opts.relayUrl === undefined ? resolveRelayUrl() : opts.relayUrl;
    this.transport = base ? 'relay' : 'local';
    if (base) {
      this.net = new NetClient({
        url: relayUrlForCell(base, opts.cellId),
        cellId: opts.cellId,
        name: opts.name,
        livery: opts.livery,
        onPeers: opts.onPeers,
        onStatus: opts.onStatus,
        onHit: opts.onHit,
        onKill: opts.onKill,
      });
    } else {
      this.local = new LocalLoop({
        cellId: opts.cellId,
        name: opts.name,
        livery: opts.livery,
        spawnPose: opts.spawnPose,
        onPeers: opts.onPeers,
        onStatus: opts.onStatus,
        onHit: opts.onHit,
        onKill: opts.onKill,
      });
    }
  }

  get peerId(): string | null {
    return this.local?.peerId ?? this.net?.id ?? null;
  }

  start(): void {
    if (this.net) this.net.connect();
    else this.local?.start();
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
    this.local?.sendPoseFromWorld(p, fire, health, scoreboard);
    this.net?.sendPoseFromWorld(p, fire, health, scoreboard);
  }

  sendHit(
    targetId: string,
    part?: string,
    amount?: number,
    killed?: boolean,
  ): void {
    this.local?.sendHit(targetId, part, amount, killed);
    this.net?.sendHit(targetId, part, amount, killed);
  }

  sendKill(targetId: string, cause = 'guns'): void {
    this.local?.sendKill(targetId, cause);
    this.net?.sendKill(targetId, cause);
  }

  listPeers(): RemoteSnapshot[] {
    return this.local?.listPeers() ?? this.net?.listPeers() ?? [];
  }

  stop(): void {
    this.local?.stop();
    this.local = null;
    this.net?.leave();
    this.net = null;
  }
}
