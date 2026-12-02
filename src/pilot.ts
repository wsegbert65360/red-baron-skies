import * as THREE from 'three';
import { FLIGHT, PILOT, type PilotParams } from './config';
import { gunIntercept } from './combat';
import { attitude, forward, measure, stallSpeed, type Control, type RigidState } from './flight';

export type PilotMode = 'pursue' | 'attack' | 'evade' | 'extend' | 'recover' | 'glide';

export interface PilotOutcome {
  control: Control;
  firing: boolean;
}

const UP = new THREE.Vector3(0, 1, 0);

interface Perception {
  range: number;
  bearing: number;
  closure: number;
  agl: number;
  speed: number;
  stallSpeed: number;
  stalled: boolean;
  health: number;
  playerOnTail: boolean;
  offTail: number;
  threat: number;
}

/**
 * The enemy pilot. It writes the same control input the player's stick writes,
 * so it can only do what the flight model allows. Reaction lag and ladder
 * multipliers come from Bevy pilot.rs / config.rs.
 */
export class Pilot {
  mode: PilotMode = 'pursue';
  private params: PilotParams;
  private decisionTimer = 0;
  private burstTimer = 0;
  private burstOn = false;
  private breakSide = 1;
  private extendTimer = 0;
  private wanderPhase = Math.random() * Math.PI * 2;
  private wander = new THREE.Vector2();
  /** Stale picture of the target — refreshed every reaction_seconds. */
  private seenPos: THREE.Vector3 | null = null;
  private seenVel = new THREE.Vector3();
  private reactionTimer = 0;

  constructor(params: PilotParams = PILOT) {
    this.params = params;
  }

  get aggression(): number {
    return this.params.aggression;
  }

  update(
    dt: number,
    self: RigidState,
    target: RigidState | null,
    heightAt: (x: number, z: number) => number,
    healthFraction = 1,
    engineFailed = false,
  ): PilotOutcome {
    const instruments = measure(self, FLIGHT);
    const stall = stallSpeed(FLIGHT);

    if (engineFailed) {
      this.mode = 'glide';
      this.burstOn = false;
      return { control: this.glideToLand(self, heightAt), firing: false };
    }

    const agl = self.pos.y - heightAt(self.pos.x, self.pos.z);
    const speed = self.vel.length();
    const fwd = forward(self);
    const projected = self.pos.clone().addScaledVector(self.vel, 2);
    const projectedAgl = projected.y - heightAt(projected.x, projected.z);
    const low = Math.min(agl, projectedAgl) < this.params.minAgl;
    const slow = instruments.stalled || speed < stall * 1.3;

    if (low || slow) {
      this.mode = 'recover';
      this.decisionTimer = 0;
      this.burstOn = false;
      const horizontal = new THREE.Vector3(fwd.x, 0, fwd.z);
      if (horizontal.lengthSq() < 1e-4) horizontal.set(0, 0, -1);
      horizontal.normalize();
      const want = self.pos.clone().addScaledVector(horizontal, 180);
      want.y = low
        ? Math.max(self.pos.y + 36, heightAt(want.x, want.z) + this.params.minAgl * 1.2)
        : self.pos.y - 18;
      return { control: this.steer(self, want, 1, 'path'), firing: false };
    }

    if (!target) {
      this.mode = 'pursue';
      const want = self.pos.clone().addScaledVector(fwd, 400);
      want.y = Math.max(want.y, heightAt(want.x, want.z) + this.params.minAgl);
      return { control: this.steer(self, want, this.params.levelThrottle, 'path'), firing: false };
    }

    // Reaction-lagged perception: lead is always a little stale.
    this.reactionTimer -= dt;
    if (this.reactionTimer <= 0 || !this.seenPos) {
      this.reactionTimer = Math.max(0, this.params.reaction);
      if (!this.seenPos) this.seenPos = target.pos.clone();
      else this.seenPos.copy(target.pos);
      this.seenVel.copy(target.vel);
    }
    const perceived: RigidState = {
      pos: this.seenPos,
      vel: this.seenVel,
      orientation: target.orientation,
      angVel: target.angVel,
    };

    const seen = this.perceive(self, perceived, agl, speed, stall, instruments.stalled, healthFraction);
    this.decisionTimer -= dt;
    if (this.mode === 'extend') this.extendTimer = Math.max(0, this.extendTimer - dt);

    if (this.decisionTimer <= 0) {
      this.decisionTimer = this.params.decision * (0.7 + Math.random() * 0.6);
      const next = this.decide(seen);
      if (next !== this.mode && (next === 'evade' || next === 'extend')) {
        this.breakSide = Math.random() < 0.5 ? -1 : 1;
        this.decisionTimer = next === 'evade' ? 1.7 : this.params.extendSeconds;
        if (next === 'extend') this.extendTimer = this.params.extendSeconds;
      }
      this.mode = next;
    }

    const shot = gunIntercept(self, perceived);
    const lead = shot.aim;
    this.wanderPhase += dt * this.params.aimWanderHz * Math.PI * 2;
    const wobble = this.params.aimWander;
    this.wander.set(
      Math.sin(this.wanderPhase) * wobble,
      Math.cos(this.wanderPhase * 1.3) * wobble,
    );
    lead.x += this.wander.x * seen.range;
    lead.y += this.wander.y * seen.range;
    lead.z += this.wander.x * seen.range * 0.5;

    let want = lead;
    let throttle = this.params.levelThrottle;
    let aimStyle: 'path' | 'nose' = 'nose';

    if (this.mode === 'evade') {
      const breakDir = new THREE.Vector3().crossVectors(fwd, UP).normalize().multiplyScalar(this.breakSide);
      want = self.pos.clone()
        .addScaledVector(breakDir, 260)
        .addScaledVector(fwd, 90)
        .add(new THREE.Vector3(0, this.params.evadeVertical * 120, 0));
      want.y = Math.max(want.y, heightAt(want.x, want.z) + this.params.minAgl);
      throttle = 1;
      aimStyle = 'path';
    } else if (this.mode === 'extend') {
      const outward = new THREE.Vector3().crossVectors(fwd, UP).normalize().multiplyScalar(this.breakSide);
      want = self.pos.clone().addScaledVector(fwd, 460).addScaledVector(outward, 90);
      want.y = Math.max(want.y + 40, heightAt(want.x, want.z) + this.params.minAgl);
      throttle = 1;
      aimStyle = 'path';
    } else if (this.mode === 'pursue' || this.mode === 'attack') {
      const closing = seen.closure;
      if (seen.bearing < 0.5 && seen.range < 260 && closing > 4) {
        throttle = this.params.chaseThrottle;
      } else {
        throttle = THREE.MathUtils.clamp(
          this.params.levelThrottle + 0.25 * this.params.aggression,
          0,
          1,
        );
      }
      aimStyle = this.mode === 'attack' ? 'nose' : 'nose';
    }

    const control = this.steer(self, want, throttle, aimStyle);
    const aimError = fwd.angleTo(lead.clone().sub(self.pos).normalize());
    const firing = this.shouldFire(dt, seen.range, aimError);
    return { control, firing };
  }

  private perceive(
    self: RigidState,
    target: RigidState,
    agl: number,
    speed: number,
    stallSpeed: number,
    stalled: boolean,
    health: number,
  ): Perception {
    const toTarget = target.pos.clone().sub(self.pos);
    const range = Math.max(1, toTarget.length());
    const dir = toTarget.clone().multiplyScalar(1 / range);
    const fwd = forward(self);
    const bearing = fwd.angleTo(dir);
    const closure = self.vel.clone().sub(target.vel).dot(dir);
    const behind = dir.clone().negate();
    const targetFwd = forward(target);
    const offTail = targetFwd.angleTo(behind);
    const playerOnTail = range < this.params.tailThreatRange
      && bearing > Math.PI / 2
      && offTail < this.params.tailThreatDegrees;
    const close = 1 - THREE.MathUtils.clamp(range / this.params.tailThreatRange, 0, 1);
    const pointed = 1 - THREE.MathUtils.clamp(offTail / this.params.tailThreatDegrees, 0, 1);
    const threat = playerOnTail ? (0.35 + 0.65 * close) * (0.5 + 0.5 * pointed) : 0;
    return {
      range, bearing, closure, agl, speed, stallSpeed, stalled, health,
      playerOnTail, offTail, threat,
    };
  }

  /** Bevy pilot::decide — survive, then hurt-extend / evade, then attack gate. */
  private decide(seen: Perception): PilotMode {
    if (seen.agl < this.params.minAgl) return 'recover';
    if (seen.stalled || seen.speed < seen.stallSpeed * 1.3) return 'recover';

    const hurt = seen.health < this.params.damagedFraction;
    if (hurt && (seen.threat > 0.25 || seen.range < this.params.gunRange * 0.5)) {
      return 'extend';
    }
    if (seen.playerOnTail && seen.threat > 0.3) return 'evade';
    if (seen.range < this.params.minGunRange && seen.closure > 10) return 'extend';
    if (this.mode === 'extend' && this.extendTimer > 0) return 'extend';
    if (seen.range > this.params.engageRange) return 'pursue';

    const cone = this.params.attackCone;
    const gate = this.mode === 'attack' ? cone * 1.4 : cone;
    const inGuns = seen.range <= this.params.gunRange && seen.range >= this.params.minGunRange;
    if (inGuns && seen.bearing < gate && !seen.playerOnTail) return 'attack';
    return 'pursue';
  }

  private shouldFire(dt: number, range: number, error: number): boolean {
    this.burstTimer -= dt;
    if (this.mode !== 'attack' || range >= this.params.gunRange
      || range <= this.params.minGunRange || error >= this.params.fireCone) {
      this.burstOn = false;
      return false;
    }
    if (this.burstOn) {
      if (this.burstTimer <= 0) {
        this.burstOn = false;
        this.burstTimer = this.params.burstPause * (0.7 + Math.random() * 0.7);
        return false;
      }
      return true;
    }
    if (this.burstTimer <= 0) {
      this.burstOn = true;
      this.burstTimer = this.params.burst * (0.6 + Math.random() * 0.5);
      return true;
    }
    return false;
  }

  /** Dead-engine glide toward lower ground with a late flare. */
  private glideToLand(self: RigidState, heightAt: (x: number, z: number) => number): Control {
    const fwd = forward(self);
    const horizontal = new THREE.Vector3(fwd.x, 0, fwd.z);
    if (horizontal.lengthSq() < 1e-4) horizontal.set(0, 0, -1);
    horizontal.normalize();
    const want = self.pos.clone().addScaledVector(horizontal, 220);
    const ground = heightAt(want.x, want.z);
    const agl = self.pos.y - heightAt(self.pos.x, self.pos.z);
    const glideSpeed = THREE.MathUtils.clamp(28, 28, 40);
    const speed = self.vel.length();
    want.y = ground + Math.max(8, agl * 0.55);
    const flare = THREE.MathUtils.clamp(1 - agl / 40, 0, 1);
    const control = this.steer(self, want, 0, 'path');
    const pitchBias = THREE.MathUtils.clamp((-5 + (speed - glideSpeed) * 0.55) / 20, -0.7, 0.2);
    control.pitch = THREE.MathUtils.clamp(pitchBias + flare * 0.45, -1, 1);
    control.throttle = 0;
    return control;
  }

  /**
   * Bank-to-turn: roll the lift vector toward the target, then pull.
   * `nose` aims the bore (attack); `path` flies the flight path (evade/extend/recover).
   */
  private steer(
    self: RigidState,
    want: THREE.Vector3,
    throttle: number,
    style: 'path' | 'nose',
  ): Control {
    const inv = self.orientation.clone().invert();
    const local = want.clone().sub(self.pos).applyQuaternion(inv);
    const yaw = Math.atan2(local.x, -local.z);
    let pitch = Math.atan2(local.y, Math.max(1, Math.hypot(local.x, local.z)));
    // Guns sit above the flight path: nose aim pulls slightly more.
    if (style === 'nose') pitch -= 0.04;
    const bank = attitude(self).bank;
    const maxBank = this.params.maxBank * (0.55 + 0.45 * this.params.aggression);

    const desiredBank = THREE.MathUtils.clamp(yaw * 2.4, -maxBank, maxBank);
    const roll = THREE.MathUtils.clamp((desiredBank - bank) * 2.6, -1, 1);
    // Banked lift tilts the nose off the aim point, so a turn needs a little
    // back stick. This term used to be 0.25 x bank (~15 deg at max bank), which
    // in a fight (always banked) added a permanent climb and let the AI ratchet
    // above the player in every turn. Keep it small and capped so the nose
    // tracks the lead instead of climbing away from it.
    const bankHold = Math.min(Math.abs(desiredBank) * 0.08, 0.1);
    const pitchCmd = THREE.MathUtils.clamp(pitch * 2.4 + bankHold, -1, 1);
    const yawCmd = THREE.MathUtils.clamp(yaw * 0.25, -0.5, 0.5);

    return {
      pitch: pitchCmd,
      roll,
      yaw: yawCmd,
      throttle: THREE.MathUtils.clamp(throttle, 0, 1),
    };
  }
}
