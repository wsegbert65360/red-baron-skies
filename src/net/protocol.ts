/**
 * Shared GPS cell net protocol.
 * Positions are ENU metres relative to the locked cell origin — never raw GPS.
 */

import { RELAY_URL_DEFAULT } from './relay-default';

/** Bumped when relay hit authority changes: relay and client must match. */
export const NET_PROTOCOL = 2;
export const NET_TICK_HZ = 20;
/** Quantize metres → centimetres for wire (int32). */
export const POS_SCALE = 100;
/** Quantize radians → milliradians. */
export const ANG_SCALE = 1000;

/** Livery keys peers may advertise (local player stays crimson). */
export const PEER_LIVERIES = ['tan', 'olive', 'grey', 'ace', 'red'] as const;
export type PeerLivery = (typeof PEER_LIVERIES)[number];

export type NetRole = 'host' | 'peer';

export interface QuantizedPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  vx: number;
  vy: number;
  vz: number;
}

export type ClientMessage =
  | { t: 'hello'; protocol: number; cellId: string; name: string; livery?: string }
  | {
    t: 'pose';
    seq: number;
    pose: QuantizedPose;
    fire: boolean;
    health: number;
    /** Optional scoreboard fields (older peers ignore). */
    score?: number;
    kills?: number;
    hits?: number;
  }
  | {
    t: 'hit';
    targetId: string;
    part?: string;
    amount?: number;
    killed?: boolean;
  }
  | { t: 'kill'; targetId: string; cause?: string }
  | { t: 'leave' }
  | { t: 'chat'; text: string }
  | { t: 'report'; targetId: string; reason: string };

export type ServerMessage =
  | {
    t: 'welcome';
    protocol: number;
    peerId: string;
    cellId: string;
    players: RemoteSnapshot[];
    livery?: string;
    /** `server` = relay validated hits (Cloudflare/LAN); absent = older peer relay. */
    authority?: 'server' | 'client';
  }
  | { t: 'join'; peer: RemoteSnapshot }
  | { t: 'leave'; peerId: string }
  | { t: 'state'; seq: number; peers: RemoteSnapshot[] }
  | {
    t: 'hit';
    attackerId: string;
    targetId: string;
    part?: string;
    /** Relay-clamped damage, not the shooter's claim. */
    amount?: number;
    /** Relay-decided kill. */
    killed?: boolean;
    /** Authoritative target health fraction after the hit. */
    hp?: number;
  }
  | { t: 'kill'; attackerId: string; targetId: string; cause?: string }
  | { t: 'kick'; reason: string }
  | { t: 'error'; message: string };

export interface RemoteSnapshot {
  id: string;
  name: string;
  pose: QuantizedPose;
  fire: boolean;
  health: number;
  /** Spawn protection remaining (server-authoritative sketch). */
  spawnGuard: number;
  /** Livery key for remote Dr.I paint (never raw GPS). */
  livery?: string;
  /** Peer-advertised scoreboard (kills×100 + hits×10). */
  score?: number;
  kills?: number;
  hits?: number;
}

/** Sortie score: each kill 100, each confirmed hit 10. */
export function planeScore(kills: number, hits: number): number {
  return Math.max(0, kills) * 100 + Math.max(0, hits) * 10;
}

export function quantizePose(p: {
  x: number; y: number; z: number;
  yaw: number; pitch: number; roll: number;
  vx: number; vy: number; vz: number;
}): QuantizedPose {
  return {
    x: Math.round(p.x * POS_SCALE),
    y: Math.round(p.y * POS_SCALE),
    z: Math.round(p.z * POS_SCALE),
    yaw: Math.round(p.yaw * ANG_SCALE),
    pitch: Math.round(p.pitch * ANG_SCALE),
    roll: Math.round(p.roll * ANG_SCALE),
    vx: Math.round(p.vx * POS_SCALE),
    vy: Math.round(p.vy * POS_SCALE),
    vz: Math.round(p.vz * POS_SCALE),
  };
}

export function dequantizePose(q: QuantizedPose): {
  x: number; y: number; z: number;
  yaw: number; pitch: number; roll: number;
  vx: number; vy: number; vz: number;
} {
  return {
    x: q.x / POS_SCALE,
    y: q.y / POS_SCALE,
    z: q.z / POS_SCALE,
    yaw: q.yaw / ANG_SCALE,
    pitch: q.pitch / ANG_SCALE,
    roll: q.roll / ANG_SCALE,
    vx: q.vx / POS_SCALE,
    vy: q.vy / POS_SCALE,
    vz: q.vz / POS_SCALE,
  };
}

/** Encode/decode JSON frames (text WebSocket). Binary later if needed. */
export function encodeClient(msg: ClientMessage): string {
  return JSON.stringify(msg);
}

export function decodeServer(raw: string): ServerMessage | null {
  try {
    const msg = JSON.parse(raw) as ServerMessage;
    if (!msg || typeof msg !== 'object' || typeof (msg as { t?: unknown }).t !== 'string') {
      return null;
    }
    return msg;
  } catch {
    return null;
  }
}

/** Append cellId to a relay base URL. */
export function relayUrlForCell(base: string, cellId: string): string {
  const trimmed = base.trim().replace(/\/$/, '');
  const sep = trimmed.includes('?') ? '&' : '?';
  return `${trimmed}${sep}cellId=${encodeURIComponent(cellId)}`;
}

/**
 * Resolve a public/LAN WebSocket relay.
 * Precedence: `?relay=` query → `VITE_RELAY_URL` build env → null (LocalLoop).
 */
export function resolveRelayUrl(): string | null {
  if (typeof window !== 'undefined') {
    const q = new URLSearchParams(window.location.search).get('relay');
    if (q && q.trim()) return q.trim();
  }
  const env = (import.meta.env.VITE_RELAY_URL as string | undefined)?.trim();
  if (env) return env;
  const baked = RELAY_URL_DEFAULT.trim();
  return baked || null;
}
