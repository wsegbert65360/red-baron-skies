/**
 * Visible remote peers — full Dr.I meshes + liveries driven by net snapshots.
 */

import * as THREE from 'three';
import { Aircraft, LIVERIES, type Livery } from '../aircraft';
import { dequantizePose, PEER_LIVERIES, type RemoteSnapshot } from './protocol';

export interface RemotePilot {
  id: string;
  name: string;
  aircraft: Aircraft;
  dead: boolean;
  /** Rising edge of remote fire for muzzle audio. */
  wasFiring: boolean;
  /** Accumulator so held fire keeps spawning rounds at gun cadence. */
  fireAcc: number;
  spawnGuard: number;
  liveryKey: string;
  score: number;
  kills: number;
  hits: number;
}

function liveryForKey(key: string | undefined, slot: number): Livery {
  const pick = key && key in LIVERIES && key !== 'player'
    ? key
    : PEER_LIVERIES[slot % PEER_LIVERIES.length];
  return LIVERIES[pick] ?? LIVERIES.tan;
}

function quatFromAttitude(yaw: number, pitch: number, roll: number): THREE.Quaternion {
  // Matches flight attitude(): heading (Y), pitch (X), bank (Z) — YXZ.
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(pitch, yaw, roll, 'YXZ'));
}

/** Apply a quantized ENU pose onto an Aircraft rigid state + mesh. */
export function applySnapshotPose(aircraft: Aircraft, snap: RemoteSnapshot, dt: number): void {
  const p = dequantizePose(snap.pose);
  const targetPos = new THREE.Vector3(p.x, p.y, p.z);
  const targetQuat = quatFromAttitude(p.yaw, p.pitch, p.roll);
  const blend = 1 - Math.exp(-14 * Math.max(dt, 1 / 60));
  aircraft.state.pos.lerp(targetPos, blend);
  aircraft.state.orientation.slerp(targetQuat, blend);
  aircraft.state.vel.set(p.vx, p.vy, p.vz);
  aircraft.sync(dt);
}

export class RemotePilotRoster {
  private remotes = new Map<string, RemotePilot>();
  private slot = 0;

  constructor(
    private readonly model: THREE.Group,
    private readonly scene: THREE.Scene,
  ) {}

  list(): RemotePilot[] {
    return [...this.remotes.values()];
  }

  get(id: string): RemotePilot | undefined {
    return this.remotes.get(id);
  }

  /** Sync roster to the latest peer list (join / leave / state). */
  sync(peers: RemoteSnapshot[]): void {
    const seen = new Set<string>();
    for (const snap of peers) {
      seen.add(snap.id);
      let remote = this.remotes.get(snap.id);
      if (!remote) {
        const liveryKey = snap.livery && snap.livery !== 'player'
          ? snap.livery
          : PEER_LIVERIES[this.slot % PEER_LIVERIES.length];
        this.slot += 1;
        const p = dequantizePose(snap.pose);
        const aircraft = new Aircraft(this.model, {
          faction: 'enemy',
          livery: liveryForKey(liveryKey, this.slot),
          pos: new THREE.Vector3(p.x, p.y, p.z),
          velocity: new THREE.Vector3(p.vx, p.vy, p.vz),
          orientation: quatFromAttitude(p.yaw, p.pitch, p.roll),
        });
        this.scene.add(aircraft.view);
        remote = {
          id: snap.id,
          name: snap.name,
          aircraft,
          dead: snap.health <= 0,
          wasFiring: false,
          fireAcc: 0,
          spawnGuard: snap.spawnGuard,
          liveryKey,
          score: snap.score ?? 0,
          kills: snap.kills ?? 0,
          hits: snap.hits ?? 0,
        };
        this.remotes.set(snap.id, remote);
      } else {
        remote.name = snap.name;
        // Prefer live snap, but always decay locally so unposed hellos
        // (spawnGuard: 8) do not stay invulnerable forever.
        remote.spawnGuard = Math.max(0, Math.min(remote.spawnGuard, snap.spawnGuard));
        if (snap.score != null) remote.score = snap.score;
        if (snap.kills != null) remote.kills = snap.kills;
        if (snap.hits != null) remote.hits = snap.hits;
        if (snap.health <= 0 && !remote.dead) {
          remote.dead = true;
          remote.aircraft.health.dead = true;
        }
      }
    }
    for (const id of [...this.remotes.keys()]) {
      if (!seen.has(id)) this.remove(id);
    }
  }

  /**
   * Pose + held-fire gun cadence each sim tick.
   * Returns remotes that should spawn rounds this step (not rising-edge only).
   */
  tick(peers: RemoteSnapshot[], dt: number, roundsPerSecond = 20): RemotePilot[] {
    const firing: RemotePilot[] = [];
    const byId = new Map(peers.map((p) => [p.id, p]));
    const interval = 1 / Math.max(1, roundsPerSecond);
    for (const remote of this.remotes.values()) {
      const snap = byId.get(remote.id);
      if (!snap || remote.dead) continue;
      remote.spawnGuard = Math.max(0, Math.min(remote.spawnGuard, snap.spawnGuard) - dt);
      if (snap.score != null) remote.score = snap.score;
      if (snap.kills != null) remote.kills = snap.kills;
      if (snap.hits != null) remote.hits = snap.hits;
      applySnapshotPose(remote.aircraft, snap, dt);
      if (snap.health <= 0) {
        remote.dead = true;
        remote.aircraft.health.dead = true;
        remote.fireAcc = 0;
        remote.wasFiring = false;
        continue;
      }
      const nowFire = !!snap.fire && remote.spawnGuard <= 0;
      if (nowFire) {
        // Rising edge primes a first burst immediately; hold keeps cadence.
        if (!remote.wasFiring) remote.fireAcc = interval;
        else remote.fireAcc += dt;
        while (remote.fireAcc >= interval) {
          remote.fireAcc -= interval;
          firing.push(remote);
        }
      } else {
        remote.fireAcc = 0;
      }
      remote.wasFiring = nowFire;
    }
    return firing;
  }

  markDead(id: string): RemotePilot | undefined {
    const remote = this.remotes.get(id);
    if (!remote || remote.dead) return remote;
    remote.dead = true;
    remote.aircraft.health.dead = true;
    return remote;
  }

  remove(id: string): void {
    const remote = this.remotes.get(id);
    if (!remote) return;
    remote.aircraft.dispose();
    this.remotes.delete(id);
  }

  clear(): void {
    for (const id of [...this.remotes.keys()]) this.remove(id);
    this.slot = 0;
  }
}
