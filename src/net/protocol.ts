/**
 * Shared GPS cell net protocol (Phase 0 spike).
 * Positions are ENU metres relative to the locked cell origin — never raw GPS.
 */

export const NET_PROTOCOL = 1;
export const NET_TICK_HZ = 20;
/** Quantize metres → centimetres for wire (int32). */
export const POS_SCALE = 100;
/** Quantize radians → milliradians. */
export const ANG_SCALE = 1000;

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
  | { t: 'hello'; protocol: number; cellId: string; name: string }
  | { t: 'pose'; seq: number; pose: QuantizedPose; fire: boolean; health: number }
  | { t: 'leave' }
  | { t: 'chat'; text: string }
  | { t: 'report'; targetId: string; reason: string };

export type ServerMessage =
  | { t: 'welcome'; protocol: number; peerId: string; cellId: string; players: RemoteSnapshot[] }
  | { t: 'join'; peer: RemoteSnapshot }
  | { t: 'leave'; peerId: string }
  | { t: 'state'; seq: number; peers: RemoteSnapshot[] }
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
