import * as THREE from 'three';
import type { FlightParams } from './config';
import {
  attitude,
  stallSpeed,
  stepFlight,
  type Control,
  type RigidState,
} from './flight';

export interface ApproachRead {
  speed: number;
  sink: number;
  bank: number;
  pitch: number;
  forwardSpeed: number;
  atStrip: boolean;
  slope: number;
  maxSink: number;
}

/** Bevy ground::WHEEL_CLEARANCE / CONTACT_MARGIN. */
export const WHEEL_CLEARANCE = 0.18;
export const CONTACT_MARGIN = 0.24;

/** Horizontal forward along the ground for a compass heading. */
export function forwardOnGround(heading: number): THREE.Vector3 {
  return new THREE.Vector3(Math.sin(heading), 0, -Math.cos(heading));
}

/** Terrain slope along the wheel track — Bevy ground::ground_pitch. */
export function groundPitch(
  pos: THREE.Vector3,
  fwd: THREE.Vector3,
  heightAt: (x: number, z: number) => number,
): number {
  const ahead = pos.clone().addScaledVector(fwd, 4);
  const behind = pos.clone().addScaledVector(fwd, -4);
  return Math.atan((heightAt(ahead.x, ahead.z) - heightAt(behind.x, behind.z)) / 8);
}

/** Bevy ground::takeoff_speed — stall × 1.42. */
export function takeoffSpeed(params: FlightParams): number {
  return stallSpeed(params) * 1.42;
}

/** Bevy ground::approach — horizontal speed, sink vs slope, bank/pitch. */
export function readApproach(
  state: RigidState,
  atStrip: boolean,
  slope = 0,
): ApproachRead {
  const att = attitude(state);
  const dir = forwardOnGround(att.heading);
  const horizVel = state.vel.clone();
  horizVel.y = 0;
  const forwardSpeed = horizVel.dot(dir);
  const speed = horizVel.length();
  const maxSink = atStrip ? 7 : 5.3;
  const sink = forwardSpeed * Math.tan(slope) - state.vel.y;
  return {
    speed,
    sink,
    bank: Math.abs(att.bank) * (180 / Math.PI),
    pitch: (att.pitch - slope) * (180 / Math.PI),
    forwardSpeed,
    atStrip,
    slope,
    maxSink,
  };
}

/** Touchdown advice string when the approach is outside Bevy's safe envelope. */
export function landingAdvice(
  state: RigidState,
  atStrip: boolean,
  slope = 0,
): string | null {
  const approach = readApproach(state, atStrip, slope);
  const [maxSpeed, maxBank, minPitch, maxPitch, minAlign] = atStrip
    ? [49, 25, -16, 25, 0.8]
    : [46, 18, -12, 20, 0.88];
  if (approach.bank > maxBank) return 'Level the wings';
  if (approach.pitch < minPitch || approach.sink > approach.maxSink) {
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
 * Rollout / stop cues once the wheels are planted — light Bevy-style coaching
 * without flooding the combat strip.
 */
export function rolloutAdvice(
  state: RigidState,
  onRunway: boolean,
  throttle: number,
): string | null {
  const horiz = state.vel.clone();
  horiz.y = 0;
  const speed = horiz.length();
  if (!onRunway && speed > 8) return 'Steer back onto the strip';
  if (onRunway && speed > 18 && throttle > 0.35) return 'Ease off the throttle to settle';
  if (onRunway && speed > 3 && speed < 12 && throttle < 0.08) return null;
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

export interface TouchdownResult {
  /** 0 soft … 1 firm — drives audio / camera settle. */
  firmness: number;
  /** Brief upward rebound for a firm plant that damps on the next rolls. */
  bounce: number;
}

/**
 * Plant the gear safely — Bevy ground::touch_down.
 * Projects velocity along the strip heading and returns impact firmness.
 */
export function plantTouchdown(
  state: RigidState,
  ground: number,
  atStrip: boolean,
  heightAt: (x: number, z: number) => number,
): TouchdownResult {
  const att = attitude(state);
  const fwd = forwardOnGround(att.heading);
  const slope = groundPitch(state.pos, fwd, heightAt);
  const approach = readApproach(state, atStrip, slope);
  const firmness = THREE.MathUtils.clamp(approach.sink / approach.maxSink, 0, 1);
  state.pos.y = ground + WHEEL_CLEARANCE;
  state.vel.copy(fwd).multiplyScalar(Math.max(0, approach.forwardSpeed));
  state.angVel.set(0, 0, 0);
  state.orientation.setFromEuler(new THREE.Euler(slope, -att.heading, 0, 'YXZ'));
  // Soft compress then a tiny rebound so firm landings settle instead of sticking.
  const bounce = firmness > 0.35 ? 0.55 + firmness * 1.4 : 0;
  if (bounce > 0) state.vel.y = bounce;
  return { firmness, bounce };
}

export interface GroundRollResult {
  lifted: boolean;
}

/**
 * Bevy ground::roll — flight::step thrust/drag, rolling friction, speed-scaled
 * steering, terrain pitch, and liftoff past takeoff speed.
 *
 * `rollBias` is a cheap #14 leftover: damaged wing pulls the taxi heading.
 */
export function stepGroundRoll(
  state: RigidState,
  control: Control,
  params: FlightParams,
  dt: number,
  heightAt: (x: number, z: number) => number,
  rollBias = 0,
): GroundRollResult {
  const step = Math.min(dt, 0.05);
  if (step <= 0) return { lifted: false };

  const horiz = state.vel.clone();
  horiz.y = 0;
  let speed = horiz.length();
  const att = attitude(state);

  // Damage torque on the ground: missing wing hauls the taxi one way.
  const damageSteer = THREE.MathUtils.clamp(rollBias, -1, 1) * 0.22;
  const steer = THREE.MathUtils.clamp(control.yaw + control.roll * 0.25 + damageSteer, -1, 1)
    * THREE.MathUtils.clamp(speed / 8, 0, 1)
    * 0.46
    * step;
  const heading = att.heading + steer;
  const fwd = forwardOnGround(heading);
  const slope = groundPitch(state.pos, fwd, heightAt);

  state.orientation.setFromEuler(new THREE.Euler(slope, -heading, 0, 'YXZ'));
  // Keep any settle bounce vertical while rolling forward.
  const bounceY = state.vel.y;
  state.vel.copy(fwd).multiplyScalar(speed);
  if (bounceY > 0) state.vel.y = bounceY * Math.max(0, 1 - step * 6);

  const next = stepFlight(state, control, params, step);
  const throttle = THREE.MathUtils.clamp(control.throttle, 0, 1);
  // Bevy: light rest resistance; rollout drag builds as power is cut.
  const rollingDrag = 0.3 + 2.0 * THREE.MathUtils.clamp(speed / 6, 0, 1) * (1 - throttle);
  speed = Math.max(0, next.vel.dot(fwd) - rollingDrag * step);
  state.vel.copy(fwd).multiplyScalar(speed);
  if (bounceY > 0.05) state.vel.y = bounceY * Math.max(0, 1 - step * 6);
  else state.vel.y = 0;

  state.pos.addScaledVector(state.vel, step);
  const ground = heightAt(state.pos.x, state.pos.z);
  // Settle: bounce compresses then plants; no re-hop once below the clearance.
  if (state.pos.y <= ground + WHEEL_CLEARANCE || state.vel.y <= 0) {
    state.pos.y = ground + WHEEL_CLEARANCE;
    if (state.vel.y < 0) state.vel.y = 0;
  }
  state.angVel.set(0, 0, 0);

  const rotate = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -heading, 0, 'YXZ'));
  if (control.pitch >= 0.16 && speed >= takeoffSpeed(params)) {
    state.orientation.copy(rotate).multiply(
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), slope + 10 * Math.PI / 180),
    );
    state.pos.y += CONTACT_MARGIN;
    state.vel.y = Math.tan(slope) * speed + 0.8;
    return { lifted: true };
  }

  state.orientation.copy(rotate).multiply(
    new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), slope),
  );
  return { lifted: false };
}
