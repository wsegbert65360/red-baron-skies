import * as THREE from 'three';
import type { Aircraft } from './aircraft';
import type { AirBreakup } from './combat';
import type { RigidState } from './flight';

/** Bevy wreck.rs piece table — detach named meshes when severity crosses threshold. */
interface PieceDef {
  nodes: string[];
  center: THREE.Vector3;
  half: THREE.Vector3;
  separation: THREE.Vector3;
  threshold: number;
}

const PIECES: PieceDef[] = [
  {
    nodes: ['prop', 'spinner'],
    center: new THREE.Vector3(0, 0.8, -2.8),
    half: new THREE.Vector3(0.85, 0.32, 0.1),
    separation: new THREE.Vector3(0.5, 0.8, -0.75),
    threshold: 5,
  },
  {
    nodes: ['wheel_l'],
    center: new THREE.Vector3(-0.8, 0.3, -0.7),
    half: new THREE.Vector3(0.12, 0.3, 0.3),
    separation: new THREE.Vector3(-0.9, 0.3, -0.2),
    threshold: 8,
  },
  {
    nodes: ['wheel_r', 'axle_fairing'],
    center: new THREE.Vector3(0.65, 0.3, -0.7),
    half: new THREE.Vector3(0.6, 0.3, 0.3),
    separation: new THREE.Vector3(0.9, 0.45, -0.15),
    threshold: 10,
  },
  {
    nodes: ['upper_wing', 'aileron_l', 'aileron_r', 'wing_struts', 'wing_bracing'],
    center: new THREE.Vector3(0, 2.0, 0.3),
    half: new THREE.Vector3(3.5, 0.25, 0.6),
    separation: new THREE.Vector3(-0.75, 0.9, 0.35),
    threshold: 18,
  },
  {
    nodes: ['middle_wing'],
    center: new THREE.Vector3(0, 1.35, 0.35),
    half: new THREE.Vector3(3.1, 0.15, 0.6),
    separation: new THREE.Vector3(0.9, 0.7, 0.2),
    threshold: 22,
  },
  {
    nodes: ['lower_wing'],
    center: new THREE.Vector3(0, 0.85, 0.35),
    half: new THREE.Vector3(2.65, 0.25, 0.6),
    separation: new THREE.Vector3(0.85, 0.35, -0.5),
    threshold: 22,
  },
  {
    nodes: ['tailplane', 'fin', 'elevator', 'rudder'],
    center: new THREE.Vector3(0, 1.0, 2.63),
    half: new THREE.Vector3(1.0, 0.45, 0.55),
    separation: new THREE.Vector3(-0.5, 0.55, 0.85),
    threshold: 30,
  },
];

const SPIN_EULER = new THREE.Euler();
const SPIN = new THREE.Quaternion();

interface DebrisBody {
  root: THREE.Group;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  orientation: THREE.Quaternion;
  angVel: THREE.Vector3;
  half: THREE.Vector3;
  remaining: number;
  quiet: number;
  rebound: number;
  friction: number;
  airDrag: number;
}

function releases(cause: AirBreakup | null, severity: number, piece: PieceDef): boolean {
  if (cause === 'structure') return piece.threshold >= 18;
  if (cause === 'fuel') return true;
  return severity >= piece.threshold;
}

function impactSeverity(state: RigidState): number {
  const intoGround = Math.max(0, -state.vel.y);
  const scrape = state.vel.length() * 0.65;
  return Math.max(intoGround, scrape) + state.vel.length() * 0.18;
}

/**
 * Multi-piece airframe breakup — ports Bevy wreck spawn_breakup spirit:
 * hide named parts on the aircraft, fling cloned fragments that bounce then settle.
 */
export class WreckField {
  readonly group = new THREE.Group();
  private pieces: DebrisBody[] = [];

  /**
   * Shed pieces from an aircraft. Returns how many fragments spawned.
   * `cause` null = ground impact; structure/fuel = in-flight breakup.
   */
  spawn(
    aircraft: Aircraft,
    cause: AirBreakup | null,
    opts: { severity?: number } = {},
  ): number {
    const state = aircraft.state;
    const severity = opts.severity
      ?? (cause === 'fuel' ? 42 : cause === 'structure' ? 30 : impactSeverity(state));
    let count = 0;

    PIECES.forEach((piece, index) => {
      if (!releases(cause, severity, piece)) return;
      const fragments: THREE.Object3D[] = [];
      for (const name of piece.nodes) {
        const node = aircraft.part(name);
        if (!node || !node.visible) continue;
        const clone = node.clone(true);
        clone.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (!mesh.isMesh) return;
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          mesh.material = Array.isArray(mesh.material)
            ? mats.map((m) => (m as THREE.Material).clone())
            : (mats[0] as THREE.Material).clone();
        });
        // Re-centre around the piece origin so the debris root owns the offset.
        clone.position.sub(piece.center);
        fragments.push(clone);
        node.visible = false;
      }
      if (!fragments.length) return;

      const offset = piece.center.clone().applyQuaternion(state.orientation);
      const separation = THREE.MathUtils.clamp(severity * 0.28, 1, 14);
      const momentum = cause
        ? state.vel.clone()
        : state.vel.clone().multiplyScalar(0.7).setY(Math.max(state.vel.y, -10) * 0.7 + 2 + separation * 0.5);
      const worldSep = piece.separation.clone().multiplyScalar(separation).applyQuaternion(state.orientation);
      const vel = momentum.add(worldSep);
      const pos = state.pos.clone().add(offset);
      const spin = (index + 1) * 2.37;
      const angVel = state.angVel.clone().add(
        new THREE.Vector3(Math.cos(spin), 0.45, Math.sin(spin)).multiplyScalar(separation),
      );
      if (angVel.length() > 18) angVel.setLength(18);

      const root = new THREE.Group();
      for (const fragment of fragments) root.add(fragment);
      root.position.copy(pos);
      root.quaternion.copy(state.orientation);
      this.group.add(root);

      this.pieces.push({
        root,
        pos,
        vel,
        orientation: state.orientation.clone(),
        angVel,
        half: piece.half.clone(),
        remaining: cause ? 45 : 14,
        quiet: 0,
        rebound: 0.36,
        friction: 0.76,
        airDrag: 0.65,
      });
      count += 1;
    });

    return count;
  }

  update(dt: number, heightAt: (x: number, z: number) => number): void {
    const pieces = this.pieces;
    if (pieces.length === 0) return;
    let write = 0;
    for (let read = 0; read < pieces.length; read++) {
      const piece = pieces[read];
      piece.remaining -= dt;
      if (piece.remaining <= 0) {
        this.disposePiece(piece);
        continue;
      }
      if (piece.quiet < 0.35) {
        this.stepPiece(piece, dt, heightAt);
      }
      piece.root.position.copy(piece.pos);
      piece.root.quaternion.copy(piece.orientation);
      pieces[write++] = piece;
    }
    pieces.length = write;
  }

  private stepPiece(
    piece: DebrisBody,
    dt: number,
    heightAt: (x: number, z: number) => number,
  ): void {
    piece.vel.y -= 9.81 * dt;
    piece.vel.multiplyScalar(Math.max(0, 1 - piece.airDrag * dt));
    piece.pos.addScaledVector(piece.vel, dt);
    SPIN_EULER.set(piece.angVel.x * dt, piece.angVel.y * dt, piece.angVel.z * dt);
    SPIN.setFromEuler(SPIN_EULER);
    piece.orientation.multiply(SPIN).normalize();
    piece.angVel.multiplyScalar(Math.exp(-1.6 * dt));

    const ground = heightAt(piece.pos.x, piece.pos.z);
    const clearance = Math.max(piece.half.y, 0.12) + 0.05;
    if (piece.pos.y <= ground + clearance) {
      piece.pos.y = ground + clearance;
      if (piece.vel.y < -1.2) {
        piece.vel.y *= -piece.rebound;
        piece.vel.x *= 1 - piece.friction * 0.55;
        piece.vel.z *= 1 - piece.friction * 0.55;
        piece.angVel.multiplyScalar(0.55);
        piece.quiet = 0;
      } else if (piece.vel.lengthSq() < 0.35 && piece.angVel.lengthSq() < 0.45) {
        piece.quiet += dt;
        if (piece.quiet >= 0.35) {
          piece.vel.set(0, 0, 0);
          piece.angVel.set(0, 0, 0);
        }
      } else {
        piece.quiet = 0;
        piece.vel.x *= 1 - piece.friction * dt * 2;
        piece.vel.z *= 1 - piece.friction * dt * 2;
        piece.vel.y = Math.min(piece.vel.y, 0);
      }
    } else {
      piece.quiet = 0;
    }
  }

  private disposePiece(piece: DebrisBody): void {
    piece.root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of mats) mat.dispose();
    });
    piece.root.removeFromParent();
  }

  clear(): void {
    for (const piece of this.pieces) this.disposePiece(piece);
    this.pieces = [];
  }
}
