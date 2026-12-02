import * as THREE from 'three';
import { GRAVITY, type FlightParams } from './config';

// Body frame matches the native game: +X right wing, +Y up, -Z nose.
// Heading 0 flies toward -Z and increases clockwise seen from above.

export interface RigidState {
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  orientation: THREE.Quaternion;
  angVel: THREE.Vector3;
}

export interface Control {
  pitch: number;
  roll: number;
  yaw: number;
  throttle: number;
}

export interface Instruments {
  speed: number;
  aoa: number;
  sideslip: number;
  gLoad: number;
  stalled: boolean;
  stallWarning: boolean;
}

export function makeState(pos: THREE.Vector3, vel: THREE.Vector3, orientation: THREE.Quaternion): RigidState {
  return { pos: pos.clone(), vel: vel.clone(), orientation: orientation.clone().normalize(), angVel: new THREE.Vector3() };
}

export function copyState(s: RigidState): RigidState {
  return {
    pos: s.pos.clone(),
    vel: s.vel.clone(),
    orientation: s.orientation.clone(),
    angVel: s.angVel.clone(),
  };
}

export function forward(s: RigidState): THREE.Vector3 {
  return new THREE.Vector3(0, 0, -1).applyQuaternion(s.orientation);
}

export function right(s: RigidState): THREE.Vector3 {
  return new THREE.Vector3(1, 0, 0).applyQuaternion(s.orientation);
}

export function up(s: RigidState): THREE.Vector3 {
  return new THREE.Vector3(0, 1, 0).applyQuaternion(s.orientation);
}

export interface Attitude {
  pitch: number;
  bank: number;
  heading: number;
}

export function attitude(s: RigidState): Attitude {
  const f = forward(s);
  const r = right(s);
  const u = up(s);
  return {
    pitch: Math.asin(THREE.MathUtils.clamp(f.y, -1, 1)),
    bank: Math.atan2(-r.y, u.y),
    heading: Math.atan2(f.x, -f.z),
  };
}

export function liftCoefficient(params: FlightParams, wingAlpha: number): number {
  const stall = params.stallAngle;
  const magnitude = Math.abs(wingAlpha);
  if (magnitude <= stall) return params.clSlope * wingAlpha;
  // Past the stall the lift falls to a plateau rather than vanishing.
  const peak = params.clSlope * stall;
  const t = THREE.MathUtils.clamp((magnitude - stall) / params.stallDrop, 0, 1);
  return peak * (1 - t * (1 - params.clPostStall)) * Math.sign(wingAlpha);
}

export function stallSpeed(params: FlightParams): number {
  const clMax = params.clSlope * params.stallAngle;
  return Math.sqrt((2 * params.mass * GRAVITY) / (params.airDensity * params.wingArea * clMax));
}

function flowAngles(vBody: THREE.Vector3, speed: number): { alpha: number; beta: number } {
  if (speed <= 0.5) return { alpha: 0, beta: 0 };
  return {
    alpha: Math.atan2(-vBody.y, -vBody.z),
    beta: Math.asin(THREE.MathUtils.clamp(vBody.x / speed, -1, 1)),
  };
}

export function measure(s: RigidState, params: FlightParams): Instruments {
  const inv = s.orientation.clone().invert();
  const vBody = s.vel.clone().applyQuaternion(inv);
  const speed = vBody.length();
  const { alpha, beta } = flowAngles(vBody, speed);
  const wingAlpha = alpha + params.wingIncidence;
  const q = 0.5 * params.airDensity * speed * speed;
  const cl = liftCoefficient(params, wingAlpha);
  const lift = q * params.wingArea * cl;
  return {
    speed,
    aoa: alpha,
    sideslip: beta,
    gLoad: lift / (params.mass * GRAVITY),
    stalled: Math.abs(wingAlpha) > params.stallAngle,
    stallWarning: Math.abs(wingAlpha) > params.stallWarning,
  };
}

export function stepFlight(state: RigidState, control: Control, params: FlightParams, dt: number): RigidState {
  const step = Math.min(dt, 0.05);
  if (step <= 0) return copyState(state);

  const pitchInput = THREE.MathUtils.clamp(control.pitch, -1, 1);
  const rollInput = THREE.MathUtils.clamp(control.roll, -1, 1);
  const yawInput = THREE.MathUtils.clamp(control.yaw, -1, 1);
  const throttle = THREE.MathUtils.clamp(control.throttle, 0, 1);

  const orientation = state.orientation.clone().normalize();
  const inv = orientation.clone().invert();
  const vBody = state.vel.clone().applyQuaternion(inv);
  const speed = vBody.length();
  const q = 0.5 * params.airDensity * speed * speed;
  const { alpha, beta } = flowAngles(vBody, speed);
  const wingAlpha = alpha + params.wingIncidence;
  const stalled = Math.abs(wingAlpha) > params.stallAngle;
  const cl = liftCoefficient(params, wingAlpha);

  const wind = speed > 0.5 ? vBody.clone().divideScalar(speed) : new THREE.Vector3(0, 0, -1);
  const liftDir = new THREE.Vector3(1, 0, 0).cross(wind).normalize();
  const aspect = (params.wingSpan * params.wingSpan) / params.wingArea;
  const induced = (cl * cl) / (Math.PI * params.oswald * aspect);
  const cd = params.cd0 + induced + (stalled ? params.stallDrag : 0);
  const lift = q * params.wingArea * cl;
  const drag = q * params.wingArea * cd;
  const side = q * params.wingArea * params.sideForce * beta;

  const prop = THREE.MathUtils.clamp(1 - speed / params.propPitchSpeed, 0, 1);
  const thrust = params.maxThrust * throttle * prop;

  // Body force: lift up, drag backwards, side force, thrust forward.
  const forceBody = liftDir.clone().multiplyScalar(lift)
    .addScaledVector(wind, -drag)
    .addScaledVector(new THREE.Vector3(1, 0, 0), -side)
    .addScaledVector(new THREE.Vector3(0, 0, -1), thrust);
  const forceWorld = forceBody.applyQuaternion(orientation);
  forceWorld.y -= params.mass * GRAVITY;

  const accel = forceWorld.divideScalar(params.mass);
  const vel = state.vel.clone().addScaledVector(accel, step);
  const pos = state.pos.clone().addScaledVector(vel, step);

  // Rate at which the flight path itself is turning in the pitch plane. This is
  // what makes the pitch damping act on AoA rather than on the nose alone.
  let pathRate = 0;
  if (speed > 2) {
    const pathTurn = state.vel.clone().cross(accel).divideScalar(speed * speed);
    pathRate = pathTurn.applyQuaternion(inv).x;
    pathRate = THREE.MathUtils.clamp(pathRate, -params.maxPitchRate, params.maxPitchRate);
  }

  const authority = THREE.MathUtils.clamp(Math.pow(speed / params.controlReferenceSpeed, 2), 0.05, 3);
  const elevator = stalled ? params.stallPitchAuthority : 1;

  const pitchAccel = authority * elevator * (
    params.pitchAuthority * (pitchInput + params.elevatorTrim)
    - params.pitchStability * alpha
    - params.pitchDamping * (state.angVel.x - pathRate)
  );
  const rollAccel = authority * (-params.rollAuthority * rollInput - params.rollDamping * state.angVel.z)
    + params.engineTorqueRoll * throttle * prop;
  const rudder = THREE.MathUtils.clamp(yawInput + params.autoCoordination * rollInput, -1, 1);
  const yawAccel = authority * (-params.yawAuthority * rudder - params.yawDamping * state.angVel.y - params.yawStability * beta)
    + params.engineTorqueYaw * throttle * prop;

  const angVel = new THREE.Vector3(
    THREE.MathUtils.clamp(state.angVel.x + pitchAccel * step, -params.maxPitchRate, params.maxPitchRate),
    THREE.MathUtils.clamp(state.angVel.y + yawAccel * step, -params.maxYawRate, params.maxYawRate),
    THREE.MathUtils.clamp(state.angVel.z + rollAccel * step, -params.maxRollRate, params.maxRollRate),
  );

  const dq = new THREE.Quaternion();
  const angSpeed = angVel.length();
  if (angSpeed > 1e-6) {
    dq.setFromAxisAngle(angVel.clone().divideScalar(angSpeed), angSpeed * step);
  }
  const nextOrientation = orientation.clone().multiply(dq).normalize();

  return { pos, vel, orientation: nextOrientation, angVel };
}

/**
 * Flight params after damage — Bevy `params_for`.
 * Dead / failed engine → no thrust (no residual floor). Lift may fall to the
 * wing-loss fraction (~0.28); authority follows the passed tail scale.
 */
export function damagedParams(
  base: FlightParams,
  engine: number,
  lift: number,
  tail: number,
  dead = false,
): FlightParams {
  const thrustScale = dead ? 0 : THREE.MathUtils.clamp(engine, 0, 1);
  return {
    ...base,
    maxThrust: base.maxThrust * thrustScale,
    // Dead rotary: no residual gyro from a spinning prop that isn't there.
    engineTorqueYaw: base.engineTorqueYaw * thrustScale,
    engineTorqueRoll: base.engineTorqueRoll * thrustScale,
    wingArea: base.wingArea * THREE.MathUtils.clamp(lift, 0.28, 1),
    pitchAuthority: base.pitchAuthority * THREE.MathUtils.clamp(tail, 0.3, 1),
    rollAuthority: base.rollAuthority * THREE.MathUtils.clamp(tail, 0.3, 1),
    yawAuthority: base.yawAuthority * THREE.MathUtils.clamp(tail, 0.3, 1),
  };
}

/**
 * Wing / structure damage tumble — Bevy `apply_damage_torque`.
 * Mutates body angular velocity: missing wing hauls into the dead side;
 * a dead airframe keeps a slow deepening tumble.
 */
export function applyDamageTorque(
  state: RigidState,
  opts: { rollBias: number; wingLost: boolean; dead: boolean },
  dt: number,
): void {
  const step = Math.min(dt, 0.05);
  if (step <= 0) return;

  const bias = opts.rollBias;
  if (Math.abs(bias) > 0.01) {
    const pull = opts.wingLost ? 9.5 : 6.5;
    state.angVel.z += bias * pull * step;
    state.angVel.y += bias * 2.2 * step;
    state.angVel.x += Math.abs(bias) * 0.55 * step;
  }
  if (opts.dead) {
    state.angVel.z += 0.55 * step;
    state.angVel.y += 0.4 * step;
  }
}
