import * as THREE from 'three';
import { attitude, forward, type Control, type RigidState } from './flight';

export interface ApproachRead {
  speed: number;
  sink: number;
  bank: number;
  pitch: number;
  forwardSpeed: number;
  atStrip: boolean;
}

/** Bevy ground::approach — horizontal speed, sink vs slope, bank/pitch. */
export function readApproach(
  state: RigidState,
  atStrip: boolean,
  groundPitch = 0,
): ApproachRead {
  const att = attitude(state);
  const dir = forward(state);
  const horizontal = new THREE.Vector3(dir.x, 0, dir.z);
  if (horizontal.lengthSq() < 1e-6) horizontal.set(0, 0, -1);
  horizontal.normalize();
  const horizVel = state.vel.clone();
  horizVel.y = 0;
  const forwardSpeed = horizVel.dot(horizontal);
  const speed = horizVel.length();
  const sink = forwardSpeed * Math.tan(groundPitch) - state.vel.y;
  return {
    speed,
    sink,
    bank: Math.abs(att.bank) * (180 / Math.PI),
    pitch: (att.pitch - groundPitch) * (180 / Math.PI),
    forwardSpeed,
    atStrip,
  };
}

/** Touchdown advice string when the approach is outside Bevy's safe envelope. */
export function landingAdvice(
  state: RigidState,
  atStrip: boolean,
): string | null {
  const approach = readApproach(state, atStrip);
  const maxSink = atStrip ? 7 : 5.3;
  const [maxSpeed, maxBank, minPitch, maxPitch, minAlign] = atStrip
    ? [49, 25, -16, 25, 0.8]
    : [46, 18, -12, 20, 0.88];
  if (approach.bank > maxBank) return 'Level the wings';
  if (approach.pitch < minPitch || approach.sink > maxSink) {
    return 'Pull back gently to slow the descent';
  }
  if (approach.pitch > maxPitch) return 'Ease the nose down';
  if (approach.speed > maxSpeed) return 'Reduce power';
  if (approach.speed > 3 && approach.forwardSpeed < minAlign * approach.speed) {
    return 'Point the nose along your flight path';
  }
  return null;
}

/**
 * Optional flare assist (Bevy assist_flare): shallow strip descent, stick centred.
 * Mutates pitch on `control` when conditions hold.
 */
export function assistFlare(
  state: RigidState,
  control: Control,
  stickPitch: number,
  atStrip: boolean,
  agl: number,
): void {
  if (!atStrip
    || control.throttle > 0.35
    || Math.abs(stickPitch) > 0.12
    || state.vel.y >= 0
    || agl < 0
    || agl > 24) {
    return;
  }
  const approach = readApproach(state, true);
  if (!(approach.sink >= 0 && approach.sink < 9
    && approach.speed >= 23 && approach.speed <= 49
    && approach.bank < 20
    && approach.pitch >= -16 && approach.pitch <= 20
    && approach.forwardSpeed >= 0.87 * approach.speed)) {
    return;
  }
  const weight = (1 - agl / 24) * (1 - Math.abs(stickPitch) / 0.12);
  const pull = THREE.MathUtils.clamp(0.3 + (3 - approach.pitch) * 0.036, 0, 0.65);
  control.pitch = THREE.MathUtils.clamp(control.pitch + pull * weight, -1, 1);
}
