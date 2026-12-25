import * as THREE from 'three';
import { DAMAGE, GUNS, REARM_SECONDS, type DamageParams, type GunParams } from './config';
import type { RigidState } from './flight';

export type Faction = 'player' | 'enemy';
export type Part = 'engine' | 'pilot' | 'leftWing' | 'rightWing' | 'tail' | 'fuel';
export type AirBreakup = 'structure' | 'fuel';

export const PARTS: Part[] = ['engine', 'pilot', 'leftWing', 'rightWing', 'tail', 'fuel'];

/** How forgiving the hit volumes are. The native game uses 2.0. */
export const HIT_RADIUS_SCALE = 2.0;
/** Seconds a round lives before it is dropped. */
export const BULLET_LIFE = 2.0;
/** Seconds a fuel fire burns before the airframe comes apart. */
export const BURN_SECONDS = 8.0;
export const MUZZLE_HEIGHT = 0.95;
export const MUZZLE_FORWARD = 2.55;
export const GUN_OFFSET = 0.32;
export const AIM_ASSIST_RANGE = 600;
const AIM_ASSIST_CONE = THREE.MathUtils.degToRad(8);
const AIM_ASSIST_MAX_CORRECTION = THREE.MathUtils.degToRad(6);

export interface Volume {
  part: Part;
  a: THREE.Vector3;
  b: THREE.Vector3;
  radius: number;
}

/**
 * Capsule hit volumes in aircraft space (+X right, +Y up, -Z nose), matching the
 * native combat.rs geometry: cowling forward, cockpit centre, wings along X.
 */
export const VOLUMES: Volume[] = [
  { part: 'engine', a: new THREE.Vector3(0, 0.80, -2.35), b: new THREE.Vector3(0, 0.82, -1.20), radius: 0.55 },
  { part: 'pilot', a: new THREE.Vector3(0, 1.05, -0.55), b: new THREE.Vector3(0, 1.05, 0.35), radius: 0.42 },
  { part: 'leftWing', a: new THREE.Vector3(-0.55, 1.55, -0.50), b: new THREE.Vector3(-3.95, 1.58, -0.50), radius: 0.55 },
  { part: 'rightWing', a: new THREE.Vector3(0.55, 1.55, -0.50), b: new THREE.Vector3(3.95, 1.58, -0.50), radius: 0.55 },
  { part: 'tail', a: new THREE.Vector3(0, 1.30, 2.45), b: new THREE.Vector3(0, 1.35, 3.30), radius: 0.45 },
  { part: 'fuel', a: new THREE.Vector3(0, 0.85, 0.45), b: new THREE.Vector3(0, 0.85, 1.35), radius: 0.42 },
];

export interface DamageOutcome {
  broke: Part | null;
  ignited: boolean;
  killed: boolean;
}

/** Per-part hit points plus the state the flight model reads back. */
export class Health {
  hp: Record<Part, number>;
  max: Record<Part, number>;
  leftWingLost = false;
  rightWingLost = false;
  burning: number | null = null;
  fuelRuptured = false;
  overloadSeconds = 0;
  dead = false;
  /** Cumulative bullet damage (Bevy Health.damage_taken). */
  damageTaken = 0;
  /** Rounds that struck this airframe. */
  hitsTaken = 0;
  private params: DamageParams;

  constructor(params: DamageParams = DAMAGE) {
    this.params = params;
    this.max = {
      engine: params.engine,
      pilot: params.pilot,
      leftWing: params.wing,
      rightWing: params.wing,
      tail: params.tail,
      fuel: params.fuel,
    };
    this.hp = { ...this.max };
  }

  fraction(part: Part): number {
    const m = this.max[part];
    return m <= 0 ? 0 : THREE.MathUtils.clamp(this.hp[part] / m, 0, 1);
  }

  engineFraction(): number {
    return this.fraction('engine');
  }

  engineFailed(): boolean {
    return this.engineFraction() <= 0;
  }

  liftFraction(): number {
    if (this.leftWingLost || this.rightWingLost) return 0.28;
    return 0.55 + 0.45 * Math.min(this.fraction('leftWing'), this.fraction('rightWing'));
  }

  tailFraction(): number {
    return 0.35 + 0.65 * this.fraction('tail');
  }

  structuralIntegrity(): number {
    return Math.min(
      this.fraction('leftWing'),
      this.fraction('rightWing'),
      0.18 + 0.82 * this.fraction('tail'),
    );
  }

  /** Positive rolls the aircraft left, toward the weaker wing. */
  rollBias(): number {
    if (this.leftWingLost) return 1;
    if (this.rightWingLost) return -1;
    return this.fraction('leftWing') - this.fraction('rightWing');
  }

  /**
   * Over-G / overspeed breakup — Bevy Health::structure_fails.
   * Call only when integrity is already soft and wheels are up.
   */
  structureFails(speed: number, gLoad: number, dt: number): boolean {
    if ((this.leftWingLost && this.rightWingLost)
      || (this.fraction('tail') < 0.18 && (this.leftWingLost || this.rightWingLost))) {
      return true;
    }
    const integrity = this.structuralIntegrity();
    const speedLimit = 47 + 66 * integrity;
    const load = (speed / speedLimit) ** 2 + Math.max(0, Math.abs(gLoad) - 3.5) * 0.12;
    if (load > 1) {
      this.overloadSeconds += dt * THREE.MathUtils.clamp((load - 1) * 3, 0.28, 4);
    } else {
      this.overloadSeconds = Math.max(0, this.overloadSeconds - dt * 1.5);
    }
    return this.overloadSeconds >= 0.32;
  }

  /**
   * Tick fire and overload. Returns breakup cause when the airframe is done,
   * or null while it still flies.
   */
  tickBreakup(dt: number, speed: number, gLoad: number, wheelsDown: boolean): AirBreakup | null {
    if (this.dead) return null;

    if (this.burning !== null) {
      this.burning += dt;
      this.fuelRuptured ||= this.burning >= BURN_SECONDS;
      const burned = this.params.fireDps * dt;
      this.hp.engine = Math.max(0, this.hp.engine - burned);
      this.hp.tail = Math.max(0, this.hp.tail - burned);
    }

    if (this.fuelRuptured) {
      this.dead = true;
      this.burning = null;
      return 'fuel';
    }

    if (wheelsDown || this.structuralIntegrity() > 0.78) return null;
    if (!this.structureFails(speed, gLoad, dt)) return null;
    this.dead = true;
    this.burning = null;
    return 'structure';
  }

  /** Burn the airframe for one step. Returns true when the fire finishes it. */
  tickFire(dt: number): boolean {
    if (this.burning === null) return false;
    this.burning += dt;
    for (const p of PARTS) {
      this.hp[p] = Math.max(0, this.hp[p] - this.params.fireDps * dt);
    }
    if (this.burning >= BURN_SECONDS) {
      this.fuelRuptured = true;
      this.dead = true;
      return true;
    }
    return false;
  }
}

export function applyDamage(
  health: Health,
  part: Part,
  amount: number,
  params: DamageParams,
  roll: number,
): DamageOutcome {
  const outcome: DamageOutcome = { broke: null, ignited: false, killed: false };
  if (health.dead) return outcome;

  const before = health.hp[part];
  health.hp[part] = Math.max(0, before - amount);
  health.hitsTaken += 1;
  health.damageTaken += amount;

  if (before > 0 && health.hp[part] <= 0) {
    outcome.broke = part;
    if (part === 'leftWing') health.leftWingLost = true;
    if (part === 'rightWing') health.rightWingLost = true;
    if (part === 'pilot') {
      health.dead = true;
      outcome.killed = true;
    }
  }

  if (part === 'fuel') {
    const remaining = health.fraction('fuel');
    health.fuelRuptured ||= remaining === 0 || (remaining <= 0.4 && roll < params.fireChance * 0.4);
    if (!health.fuelRuptured && health.burning === null && roll < params.fireChance) {
      health.burning = 0;
      outcome.ignited = true;
    }
  }

  return outcome;
}

/** The two guns. Ammo counts rounds, not volleys. */
export class Guns {
  ammo: number;
  cooldown = 0;
  trigger = 0;
  jammed = false;
  /** Seconds remaining while clearing a jam (0 = not yet started for player). */
  unjam = 0;
  rounds = 0;
  soundTimer = 0;
  rearmElapsed = 0;
  private params: GunParams;

  constructor(params: GunParams = GUNS) {
    this.params = params;
    this.ammo = params.ammo;
  }

  needsRearm(): boolean {
    return this.jammed || this.ammo < this.params.ammo;
  }

  rearm(): void {
    const rounds = this.rounds;
    this.ammo = this.params.ammo;
    this.cooldown = 0;
    this.trigger = 0;
    this.jammed = false;
    this.unjam = 0;
    this.soundTimer = 0;
    this.rearmElapsed = 0;
    this.rounds = rounds;
  }

  /**
   * Advance the trigger / jam / unjam state.
   * Returns how many rounds left the barrels this step.
   * `requestUnjam` starts clearing (B / pad B); `autoUnjam` clears on trigger release.
   */
  update(
    dt: number,
    firing: boolean,
    opts: { requestUnjam?: boolean; autoUnjam?: boolean; enemy?: boolean } = {},
  ): number {
    // Never let the cooldown wind backwards: a long pause would otherwise
    // let the next squeeze empty hundreds of rounds in a few steps.
    this.cooldown = Math.max(0, this.cooldown - dt);

    if (opts.requestUnjam && this.jammed && this.unjam <= 0) {
      this.unjam = Math.max(0, this.params.unjamSeconds);
    }

    if (this.jammed) {
      if (opts.autoUnjam && !firing && this.unjam <= 0) {
        this.unjam = Math.max(0.01, this.params.unjamSeconds);
      }
      if (this.unjam > 0) {
        this.unjam -= dt;
        if (this.unjam <= 0) {
          this.jammed = false;
          this.unjam = 0;
        }
      }
      return 0;
    }

    if (!firing) {
      this.trigger = 0;
      return 0;
    }

    this.trigger += dt;
    if (this.trigger > this.params.jamAfter
      && Math.random() < this.params.jamChancePerSecond * dt) {
      this.jammed = true;
      // Enemies clear themselves; the player works the bolt.
      this.unjam = opts.enemy ? Math.max(0.1, this.params.unjamSeconds) : 0;
      return 0;
    }

    if (this.ammo <= 0) return 0;
    let shots = 0;
    const interval = 1 / this.params.roundsPerSecond;
    while (this.cooldown <= 0 && this.ammo > 0 && shots < 3) {
      this.cooldown += interval;
      this.ammo -= 1;
      this.rounds += 1;
      shots += 1;
    }
    return shots;
  }

  /** Strip rearm: wheels down, stopped, idle, on strip. Returns true when filled. */
  tickRearm(dt: number, ready: boolean): boolean {
    if (!ready || !this.needsRearm()) {
      this.rearmElapsed = 0;
      return false;
    }
    this.rearmElapsed += dt;
    if (this.rearmElapsed >= REARM_SECONDS) {
      this.rearm();
      return true;
    }
    return false;
  }

  /** True every Nth round so tracers match Bevy cadence. */
  isTracer(roundIndex: number): boolean {
    const every = Math.max(1, this.params.tracerEvery | 0);
    return roundIndex % every === 0;
  }
}

interface Bullet {
  pos: THREE.Vector3;
  prev: THREE.Vector3;
  vel: THREE.Vector3;
  life: number;
  faction: Faction;
  tracer: boolean;
  /** Multiplier applied on hit (enemy→player difficulty damage_scale). */
  damageScale: number;
  /** Visual-only (remote peer tracers); hit authority travels on the wire. */
  harmless: boolean;
}

export interface CombatTarget {
  pos: THREE.Vector3;
  orientation: THREE.Quaternion;
  health: Health;
  faction: Faction;
}

export interface HitEvent {
  target: CombatTarget;
  part: Part;
  point: THREE.Vector3;
  faction: Faction;
  outcome: DamageOutcome;
}

function roundFlightTime(distance: number, speed: number, drag: number): number {
  const travel = Math.max(0, distance - MUZZLE_FORWARD);
  return (drag > 0 ? Math.expm1(drag * travel) / drag : travel) / Math.max(speed, 1);
}

/** Compare the game's projected round with the target's movement in the same frame. */
export function gunIntercept(shooter: RigidState, target: RigidState): {
  aim: THREE.Vector3; impact: THREE.Vector3; distance: number; time: number;
} {
  const offset = target.pos.clone().sub(shooter.pos);
  const relativeVelocity = target.vel.clone().sub(shooter.vel);
  let distance = offset.length();
  let time = 0;
  for (let i = 0; i < 3; i++) {
    time = Math.min(BULLET_LIFE, roundFlightTime(distance, GUNS.muzzleSpeed, GUNS.bulletDrag));
    distance = offset.clone().addScaledVector(relativeVelocity, time).length();
  }
  const impact = target.pos.clone().addScaledVector(target.vel, time);
  const aim = impact.clone().addScaledVector(shooter.vel, -time);
  aim.y += 0.5 * 9.81 * time * time;
  aim.addScaledVector(
    new THREE.Vector3(0, 1, 0).applyQuaternion(shooter.orientation),
    MUZZLE_HEIGHT * (distance - GUNS.convergence) / (GUNS.convergence - MUZZLE_FORWARD),
  );
  return { aim, impact, distance: shooter.pos.distanceTo(impact), time };
}

function assistedDirection(bore: THREE.Vector3, desired: THREE.Vector3): THREE.Vector3 {
  if (desired.lengthSq() < 0.5) return bore;
  const angle = bore.angleTo(desired);
  if (angle > AIM_ASSIST_CONE) return bore;
  if (angle <= AIM_ASSIST_MAX_CORRECTION) return bore.copy(desired);
  const axis = new THREE.Vector3().crossVectors(bore, desired).normalize();
  return bore.applyAxisAngle(axis, AIM_ASSIST_MAX_CORRECTION);
}

/** Closest distance between two segments. */
function segmentDistance(
  p1: THREE.Vector3,
  q1: THREE.Vector3,
  p2: THREE.Vector3,
  q2: THREE.Vector3,
): { distance: number; along: number } {
  const d1 = q1.clone().sub(p1);
  const d2 = q2.clone().sub(p2);
  const r = p1.clone().sub(p2);
  const a = d1.dot(d1);
  const e = d2.dot(d2);
  const f = d2.dot(r);
  const EPS = 1e-9;
  let s = 0;
  let t = 0;

  if (a <= EPS && e <= EPS) return { distance: r.length(), along: 0 };
  if (a <= EPS) {
    t = THREE.MathUtils.clamp(f / e, 0, 1);
  } else {
    const c = d1.dot(r);
    if (e <= EPS) {
      s = THREE.MathUtils.clamp(-c / a, 0, 1);
    } else {
      const b = d1.dot(d2);
      const denom = a * e - b * b;
      if (denom !== 0) s = THREE.MathUtils.clamp((b * f - c * e) / denom, 0, 1);
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = THREE.MathUtils.clamp(-c / a, 0, 1);
      } else if (t > 1) {
        t = 1;
        s = THREE.MathUtils.clamp((b - c) / a, 0, 1);
      }
    }
  }

  const c1 = p1.clone().addScaledVector(d1, s);
  const c2 = p2.clone().addScaledVector(d2, t);
  return { distance: c1.distanceTo(c2), along: s };
}

/** Soft-edged particles with independent opacity fades. */
class Particles {
  readonly points: THREE.Points;
  private capacity: number;
  private positions: Float32Array;
  private colors: Float32Array;
  private velocities: Float32Array;
  private life: Float32Array;
  private maxLife: Float32Array;
  private base: Float32Array;
  private cursor = 0;
  /** Live particle count; 0 means nothing to simulate or upload. */
  private active = 0;

  constructor(capacity = 1600) {
    this.capacity = capacity;
    this.positions = new Float32Array(capacity * 3);
    this.colors = new Float32Array(capacity * 4);
    this.velocities = new Float32Array(capacity * 3);
    this.life = new Float32Array(capacity);
    this.maxLife = new Float32Array(capacity);
    this.base = new Float32Array(capacity * 3);
    for (let i = 0; i < capacity; i++) this.positions[i * 3 + 1] = -9999;

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(this.colors, 4));
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const context = canvas.getContext('2d')!;
    const gradient = context.createRadialGradient(16, 16, 0, 16, 16, 16);
    gradient.addColorStop(0, 'rgba(255,255,255,1)');
    gradient.addColorStop(0.28, 'rgba(255,255,255,0.65)');
    gradient.addColorStop(1, 'rgba(255,255,255,0)');
    context.fillStyle = gradient;
    context.fillRect(0, 0, 32, 32);
    const map = new THREE.CanvasTexture(canvas);
    const mat = new THREE.PointsMaterial({
      size: 1.35,
      map,
      vertexColors: true,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
      sizeAttenuation: true,
      blending: THREE.AdditiveBlending,
    });
    this.points = new THREE.Points(geo, mat);
    this.points.frustumCulled = false;
  }

  spawn(
    p: THREE.Vector3,
    v: THREE.Vector3,
    life: number,
    color: THREE.Color,
  ): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.capacity;
    // Reusing a live slot keeps the count unchanged.
    if (this.life[i] <= 0) this.active += 1;
    this.positions[i * 3] = p.x;
    this.positions[i * 3 + 1] = p.y;
    this.positions[i * 3 + 2] = p.z;
    this.velocities[i * 3] = v.x;
    this.velocities[i * 3 + 1] = v.y;
    this.velocities[i * 3 + 2] = v.z;
    this.base[i * 3] = color.r;
    this.base[i * 3 + 1] = color.g;
    this.base[i * 3 + 2] = color.b;
    this.life[i] = life;
    this.maxLife[i] = life;
  }

  update(dt: number): void {
    // Idle air: skip the 1600-slot scan and the two buffer uploads.
    if (this.active === 0) return;
    for (let i = 0; i < this.capacity; i++) {
      if (this.life[i] <= 0) continue;
      this.life[i] -= dt;
      if (this.life[i] <= 0) {
        this.positions[i * 3 + 1] = -9999;
        this.colors[i * 4 + 3] = 0;
        this.active -= 1;
        continue;
      }
      this.positions[i * 3] += this.velocities[i * 3] * dt;
      this.positions[i * 3 + 1] += this.velocities[i * 3 + 1] * dt;
      this.positions[i * 3 + 2] += this.velocities[i * 3 + 2] * dt;
      const fade = Math.max(0, this.life[i] / this.maxLife[i]);
      this.colors[i * 4] = this.base[i * 3];
      this.colors[i * 4 + 1] = this.base[i * 3 + 1];
      this.colors[i * 4 + 2] = this.base[i * 3 + 2];
      this.colors[i * 4 + 3] = fade * fade;
    }
    const geo = this.points.geometry;
    (geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    (geo.getAttribute('color') as THREE.BufferAttribute).needsUpdate = true;
  }
}

const SPARK = new THREE.Color(0xe9bf87);
const FIRE = new THREE.Color(0xbe5b27);
const DUST = new THREE.Color(0x8a7a5c);
const SMOKE = new THREE.Color(0x2a2722);

/**
 * Bullets in flight, swept against the six capsule volumes of every aircraft.
 * The native game runs this at 120 Hz; the web loop calls it at the fixed step.
 */
export class CombatSystem {
  readonly group = new THREE.Group();
  private bullets: Bullet[] = [];
  private tracer: THREE.LineSegments;
  private tracerPositions: Float32Array;
  private tracerMax = 1200;
  /** Tracers drawn on the last step (-1 before the first draw). */
  private lastTracers = -1;
  private particles: Particles;
  private params: GunParams;
  private damage: DamageParams;

  constructor(gunParams: GunParams = GUNS, damageParams: DamageParams = DAMAGE) {
    this.params = gunParams;
    this.damage = damageParams;
    this.tracerPositions = new Float32Array(this.tracerMax * 2 * 3);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.tracerPositions, 3));
    const mat = new THREE.LineBasicMaterial({
      color: 0xffb347,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.tracer = new THREE.LineSegments(geo, mat);
    this.tracer.frustumCulled = false;
    this.particles = new Particles();
    this.group.add(this.tracer, this.particles.points);
  }

  /** Centre of the simulated burst at convergence, before random spread. */
  sightPoint(state: RigidState, distance = this.params.convergence): THREE.Vector3 {
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(state.orientation);
    const speed = this.params.muzzleSpeed + state.vel.dot(forward);
    const flightTime = roundFlightTime(distance, speed, this.params.bulletDrag);
    const drift = state.vel.clone().addScaledVector(forward, -state.vel.dot(forward));
    const vertical = new THREE.Vector3(0, 1, 0).applyQuaternion(state.orientation);
    const height = MUZZLE_HEIGHT * (this.params.convergence - distance)
      / (this.params.convergence - MUZZLE_FORWARD);
    const point = state.pos.clone().addScaledVector(forward, distance)
      .addScaledVector(vertical, height).addScaledVector(drift, flightTime);
    point.y -= 0.5 * 9.81 * flightTime * flightTime;
    return point;
  }

  /** Find the live target whose intercept is closest to the gunsight. */
  findAssistTarget(shooter: RigidState, candidates: readonly RigidState[]): RigidState | undefined {
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(shooter.orientation);
    const muzzle = new THREE.Vector3(0, MUZZLE_HEIGHT, -MUZZLE_FORWARD)
      .applyQuaternion(shooter.orientation).add(shooter.pos);
    const aim = shooter.pos.clone().addScaledVector(forward, this.params.convergence);
    const bore = aim.sub(muzzle).normalize();
    let best: RigidState | undefined;
    let bestDot = Math.cos(AIM_ASSIST_CONE);
    for (const target of candidates) {
      if (muzzle.distanceToSquared(target.pos) > AIM_ASSIST_RANGE ** 2) continue;
      const desired = this.assistAim(shooter, target).sub(muzzle).normalize();
      const dot = bore.dot(desired);
      if (dot <= bestDot) continue;
      bestDot = dot;
      best = target;
    }
    return best;
  }

  private assistAim(shooter: RigidState, target: RigidState): THREE.Vector3 {
    const intercept = gunIntercept(shooter, target);
    const aim = intercept.impact.addScaledVector(shooter.vel, -intercept.time);
    aim.y += MUZZLE_HEIGHT + 0.5 * 9.81 * intercept.time * intercept.time;
    return aim;
  }

  /**
   * Fire from both barrels toward the convergence point.
   * `damageScale` scales hits (enemy→player difficulty). `tracerEvery` gates draw.
   */
  fireFrom(
    state: RigidState,
    faction: Faction,
    shots: number,
    assistTarget?: RigidState,
    opts: {
      damageScale?: number;
      startRound?: number;
      aimAssist?: boolean;
      /** Peer muzzle flashes — no local hit authority (wire carries hits). */
      harmless?: boolean;
    } = {},
  ): void {
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(state.orientation);
    const aim = state.pos.clone().addScaledVector(forward, this.params.convergence);
    const aimAssist = opts.aimAssist !== false;
    const target = faction === 'player' && aimAssist ? assistTarget : undefined;
    let assistedAim: THREE.Vector3 | undefined;
    // The native game corrects the direction at launch. Rounds then fly normally.
    if (target && state.pos.distanceToSquared(target.pos) <= (AIM_ASSIST_RANGE + MUZZLE_FORWARD + MUZZLE_HEIGHT) ** 2) {
      assistedAim = this.assistAim(state, target);
    }
    const damageScale = opts.damageScale ?? 1;
    const harmless = !!opts.harmless;
    const every = Math.max(1, this.params.tracerEvery | 0);
    let round = opts.startRound ?? 0;
    for (let i = 0; i < shots; i++) {
      round += 1;
      const side = round % 2 === 1 ? 1 : -1;
      const muzzle = new THREE.Vector3(side * GUN_OFFSET, MUZZLE_HEIGHT, -MUZZLE_FORWARD)
        .applyQuaternion(state.orientation)
        .add(state.pos);
      const dir = aim.clone().sub(muzzle).normalize();
      if (assistedAim && target && muzzle.distanceToSquared(target.pos) <= AIM_ASSIST_RANGE ** 2) {
        assistedDirection(dir, assistedAim.clone().sub(muzzle).normalize());
      }
      dir.x += (Math.random() - 0.5) * this.params.spread * 2;
      dir.y += (Math.random() - 0.5) * this.params.spread * 2;
      dir.z += (Math.random() - 0.5) * this.params.spread * 2;
      dir.normalize();
      const vel = state.vel.clone().addScaledVector(dir, this.params.muzzleSpeed);
      this.bullets.push({
        pos: muzzle.clone(),
        prev: muzzle.clone(),
        vel,
        life: BULLET_LIFE,
        faction,
        tracer: round % every === 0,
        damageScale,
        harmless,
      });
    }
  }

  private hitTest(bullet: Bullet, targets: CombatTarget[]): HitEvent | null {
    const inv = new THREE.Quaternion();
    let best: { target: CombatTarget; part: Part; along: number } | null = null;
    let bestDistance = Infinity;

    for (const target of targets) {
      if (target.faction === bullet.faction || target.health.dead) continue;
      inv.copy(target.orientation).invert();
      const p0 = bullet.prev.clone().sub(target.pos).applyQuaternion(inv);
      const p1 = bullet.pos.clone().sub(target.pos).applyQuaternion(inv);

      for (const volume of VOLUMES) {
        if (target.health.hp[volume.part] <= 0) continue;
        const { distance, along } = segmentDistance(p0, p1, volume.a, volume.b);
        if (distance <= volume.radius * HIT_RADIUS_SCALE
            && (!best || along < best.along || (along === best.along && distance < bestDistance))) {
          bestDistance = distance;
          best = { target, part: volume.part, along };
        }
      }
    }
    if (!best) return null;
    const { target, part, along } = best;
    const point = bullet.prev.clone().lerp(bullet.pos, along);
    const dealt = this.params.damage * bullet.damageScale;
    const outcome = applyDamage(target.health, part, dealt, this.damage, Math.random());
    return { target, part, point, faction: bullet.faction, outcome };
  }

  step(
    dt: number,
    targets: CombatTarget[],
    heightAt: (x: number, z: number) => number,
    onHit: (event: HitEvent) => void,
  ): void {
    const survivors: Bullet[] = [];

    for (const bullet of this.bullets) {
      bullet.prev.copy(bullet.pos);
      bullet.life -= dt;
      if (bullet.life <= 0) continue;

      const speed = bullet.vel.length();
      bullet.vel.y -= 9.81 * dt;
      bullet.vel.multiplyScalar(Math.max(0, 1 - this.params.bulletDrag * speed * dt));
      bullet.pos.addScaledVector(bullet.vel, dt);

      if (bullet.pos.y < heightAt(bullet.pos.x, bullet.pos.z)) {
        this.particles.spawn(bullet.pos.clone(), new THREE.Vector3(0, 2, 0), 0.35, DUST);
        continue;
      }

      if (!bullet.harmless) {
        const hit = this.hitTest(bullet, targets);
        if (hit) {
          onHit(hit);
          continue;
        }
      }

      survivors.push(bullet);
    }

    this.bullets = survivors;
    this.drawTracers();
    this.particles.update(dt);
  }

  private drawTracers(): void {
    // No tracers in flight and none shown last step: skip the buffer upload.
    const hadTracers = this.lastTracers > 0;
    let drawn = 0;
    for (let i = 0; i < this.bullets.length && drawn < this.tracerMax; i++) {
      const b = this.bullets[i];
      if (!b.tracer) continue;
      const tail = b.pos.clone().addScaledVector(b.vel, -0.012);
      this.tracerPositions[drawn * 6 + 0] = tail.x;
      this.tracerPositions[drawn * 6 + 1] = tail.y;
      this.tracerPositions[drawn * 6 + 2] = tail.z;
      this.tracerPositions[drawn * 6 + 3] = b.pos.x;
      this.tracerPositions[drawn * 6 + 4] = b.pos.y;
      this.tracerPositions[drawn * 6 + 5] = b.pos.z;
      drawn += 1;
    }
    if (drawn === 0 && !hadTracers && this.lastTracers === 0) return;
    const geo = this.tracer.geometry;
    (geo.getAttribute('position') as THREE.BufferAttribute).needsUpdate = true;
    geo.setDrawRange(0, drawn * 2);
    this.lastTracers = drawn;
  }

  /** Short airframe flecks, with a brief puff for structural damage. */
  burst(point: THREE.Vector3, big: boolean): void {
    const count = big ? 18 : 5;
    for (let i = 0; i < count; i++) {
      const v = new THREE.Vector3(
        (Math.random() - 0.5) * (big ? 18 : 10),
        Math.random() * (big ? 9 : 5),
        (Math.random() - 0.5) * (big ? 18 : 10),
      );
      this.particles.spawn(point, v, 0.12 + Math.random() * 0.22, SPARK);
    }
    if (big) {
      for (let i = 0; i < 10; i++) {
        this.particles.spawn(
          point.clone().add(new THREE.Vector3((Math.random() - 0.5) * 2, Math.random(), (Math.random() - 0.5) * 2)),
          new THREE.Vector3((Math.random() - 0.5) * 5, 3 + Math.random() * 6, (Math.random() - 0.5) * 5),
          0.55 + Math.random() * 0.7,
          i % 2 === 0 ? SMOKE : FIRE,
        );
      }
      for (let i = 0; i < 6; i++) {
        this.particles.spawn(
          point,
          new THREE.Vector3((Math.random() - 0.5) * 3, 1 + Math.random() * 3, (Math.random() - 0.5) * 3),
          0.25 + Math.random() * 0.2,
          FIRE,
        );
      }
    }
  }

  impactDust(point: THREE.Vector3, velocity: THREE.Vector3): void {
    for (let i = 0; i < 12; i += 1) {
      const drift = velocity.clone().multiplyScalar(0.12).add(new THREE.Vector3(
        (Math.random() - 0.5) * 5,
        0.5 + Math.random() * 3,
        (Math.random() - 0.5) * 5,
      ));
      this.particles.spawn(point, drift, 0.5 + Math.random() * 0.4, DUST);
    }
  }

  /** Dense fire + smoke column — Bevy emit_damage_smoke spirit. */
  smoke(point: THREE.Vector3, velocity: THREE.Vector3, intense = false): void {
    const lift = intense ? 2.8 : 1.5;
    const life = intense ? 2.4 : 1.6;
    this.particles.spawn(
      point,
      velocity.clone().multiplyScalar(0.18).add(new THREE.Vector3(0, lift * 0.35, 0)),
      life,
      SMOKE,
    );
    this.particles.spawn(
      point.clone().add(new THREE.Vector3((Math.random() - 0.5) * 1.4, 0.35, (Math.random() - 0.5) * 1.4)),
      velocity.clone().multiplyScalar(0.1).add(new THREE.Vector3(0, lift, 0)),
      life * 0.75,
      FIRE,
    );
    if (intense) {
      this.particles.spawn(
        point.clone().add(new THREE.Vector3((Math.random() - 0.5) * 0.8, 0.2, (Math.random() - 0.5) * 0.8)),
        new THREE.Vector3((Math.random() - 0.5) * 2, lift * 1.2, (Math.random() - 0.5) * 2),
        0.55 + Math.random() * 0.35,
        FIRE,
      );
      this.particles.spawn(
        point,
        velocity.clone().multiplyScalar(0.08).add(new THREE.Vector3(0, lift * 0.55, 0)),
        life * 1.15,
        SMOKE,
      );
    }
  }

  clear(): void {
    this.bullets = [];
  }
}
