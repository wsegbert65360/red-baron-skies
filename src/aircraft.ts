import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { FLIGHT, type FlightParams } from './config';
import {
  applyDamageTorque,
  damagedParams,
  makeState,
  stepFlight,
  type Control,
  type RigidState,
} from './flight';
import { Guns, Health, type Faction } from './combat';

export interface Livery {
  name: string;
  tint: number;
  strength: number;
  /** When true, replace base color with tint (Red Baron crimson). */
  replace?: boolean;
  paint?: string;
}

export const LIVERIES: Record<string, Livery> = {
  // Match Bevy red_player: solid crimson Dr.I + Iron Cross markings.
  player: { name: 'Crimson', tint: 0xb01a14, strength: 1, replace: true, paint: 'red_player' },
  tan: { name: 'Tan', tint: 0xb79a63, strength: 0.55, paint: 'tan_enemy' },
  olive: { name: 'Olive', tint: 0x4b5136, strength: 0.55, paint: 'olive_enemy' },
  red: { name: 'Red', tint: 0x9e2f26, strength: 0.7 },
  grey: { name: 'Grey', tint: 0x8a8f86, strength: 0.5 },
  ace: { name: 'Black Ace', tint: 0x1a1814, strength: 0.75, paint: 'black_ace' },
};

const paintTextures = new Map<string, Promise<THREE.Texture | null>>();
const paints = new Map<string, THREE.Texture>();

/**
 * Mesh/material names that should receive livery paint (Bevy `fabric`).
 * Keep PaletteMaterial* for older Draco builds that ran with --palette.
 */
function isPaintableMaterial(material: THREE.Material): boolean {
  const name = (material.name || '').toLowerCase();
  return name === 'fabric' || name.startsWith('palettematerial');
}

function loadPaint(name: string): Promise<THREE.Texture | null> {
  const existing = paintTextures.get(name);
  if (existing) return existing;
  const promise = new THREE.TextureLoader().loadAsync(`${import.meta.env.BASE_URL}liveries/${name}.jpg`)
    .then((texture) => {
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.flipY = false;
      texture.anisotropy = 8;
      texture.wrapS = THREE.ClampToEdgeWrapping;
      texture.wrapT = THREE.ClampToEdgeWrapping;
      paints.set(name, texture);
      return texture;
    }, () => {
      paintTextures.delete(name);
      return null;
    });
  paintTextures.set(name, promise);
  return promise;
}

/** Ensure paint JPGs are decoded before the first Aircraft is built. */
export async function preloadLiveries(): Promise<void> {
  await Promise.all(
    Object.values(LIVERIES)
      .filter((livery) => livery.paint)
      .map((livery) => loadPaint(livery.paint!)),
  );
}

let template: THREE.Group | null = null;
let loadPromise: Promise<THREE.Group> | null = null;

/** Load the Fokker Dr.I once; every aircraft clones it. */
export function loadAircraftModel(
  url = `${import.meta.env.BASE_URL}models/fokker-dr1.glb`,
  timeoutMs = 16000,
): Promise<THREE.Group> {
  if (template) return Promise.resolve(template);
  if (loadPromise) return loadPromise;
  loadPromise = new Promise((resolve, reject) => {
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      loadPromise = null;
      reject(new Error(`Aircraft model timed out loading (${timeoutMs} ms)`));
    }, timeoutMs);
    const loader = new GLTFLoader();
    const draco = new DRACOLoader();
    draco.setDecoderPath(`${import.meta.env.BASE_URL}draco/`);
    loader.setDRACOLoader(draco);
    void preloadLiveries();
    loader.load(
      url,
      (gltf) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        template = gltf.scene;
        template.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (mesh.isMesh) {
            mesh.castShadow = true;
            mesh.receiveShadow = false;
          }
        });
        // Wait for paints so the player Dr.I never boots beige then pops red.
        void preloadLiveries().then(() => resolve(template!), () => resolve(template!));
      },
      undefined,
      (err) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        loadPromise = null;
        reject(err);
      },
    );
  });
  return loadPromise;
}

export interface AircraftOptions {
  faction: Faction;
  livery: Livery;
  pos: THREE.Vector3;
  velocity: THREE.Vector3;
  orientation: THREE.Quaternion;
  params?: FlightParams;
}

export class Aircraft {
  readonly faction: Faction;
  readonly livery: Livery;
  readonly health: Health;
  readonly guns: Guns;
  readonly view: THREE.Group;
  readonly base: FlightParams;
  state: RigidState;
  prop: THREE.Object3D | null = null;
  private propSpin = 0;
  private disposed = false;
  private propDisc: THREE.Object3D | null = null;
  private cockpitPilot: THREE.Object3D[] = [];
  private parts = new Map<string, THREE.Object3D>();

  constructor(source: THREE.Group, opts: AircraftOptions) {
    this.faction = opts.faction;
    this.livery = opts.livery;
    this.base = opts.params ?? FLIGHT;
    this.health = new Health();
    this.guns = new Guns();
    this.state = makeState(opts.pos, opts.velocity, opts.orientation);
    this.view = this.buildView(source, opts.livery);
    this.sync();
  }

  /** Named mesh lookup for wreck breakup (Bevy node names). */
  part(name: string): THREE.Object3D | undefined {
    return this.parts.get(name.toLowerCase());
  }

  private buildView(source: THREE.Group, livery: Livery): THREE.Group {
    const group = source.clone(true);
    const tint = new THREE.Color(livery.tint);
    group.traverse((obj) => {
      const name = obj.name.toLowerCase();
      this.parts.set(name, obj);
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) {
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const cloned = materials.map((material) => {
          const copy = (material as THREE.MeshStandardMaterial).clone();
          // Shared fabric (or palette-merged stand-in) gets the livery albedo.
          // Cockpit leather, wood, steel and prop materials keep theirs.
          if (isPaintableMaterial(copy)) {
            this.applyLivery(copy, livery, tint);
          }
          return copy;
        });
        mesh.material = Array.isArray(mesh.material) ? cloned : cloned[0];
        mesh.castShadow = true;
      }
      if (name === 'prop') this.prop = obj;
      if (name === 'prop_disc') {
        this.propDisc = obj;
        obj.visible = false;
      }
      if (name === 'pilot' || name === 'pilot_head' || name === 'scarf') this.cockpitPilot.push(obj);
    });
    return group;
  }

  private applyLivery(
    material: THREE.MeshStandardMaterial,
    livery: Livery,
    tint: THREE.Color,
  ): void {
    // Drop any baked palette atlas so red_player / enemy paints show.
    material.map = null;
    const paint = livery.paint ? paints.get(livery.paint) : undefined;
    if (paint) {
      material.map = paint;
      material.color.set(0xffffff);
    } else {
      if (livery.replace) material.color.set(livery.tint);
      else material.color.lerp(tint, livery.strength);
      if (livery.paint) {
        void loadPaint(livery.paint).then((loaded) => {
          if (!loaded || this.disposed) return;
          material.map = loaded;
          material.color.set(0xffffff);
          material.needsUpdate = true;
        });
      }
    }
    material.needsUpdate = true;
  }

  setCockpitView(active: boolean): void {
    for (const part of this.cockpitPilot) part.visible = !active;
  }

  updateInstruments(airspeed: number, altitude: number, rpm: number): void {
    const needles: [string, number][] = [
      ['needle_airspeed', airspeed * 3.6 / 300],
      ['needle_altitude', altitude / 4000],
      ['needle_rpm', rpm / 1600],
    ];
    for (const [name, value] of needles) {
      const needle = this.parts.get(name);
      if (needle) needle.rotation.z = (0.5 - THREE.MathUtils.clamp(value, 0, 1)) * 1.5 * Math.PI;
    }
  }

  /** Flight params after damage: lost thrust, lift and control authority. */
  get params(): FlightParams {
    return damagedParams(
      this.base,
      this.health.engineFraction(),
      this.health.liftFraction(),
      this.health.tailFraction(),
      this.health.dead,
    );
  }

  sync(dt = 0): void {
    this.view.position.copy(this.state.pos);
    this.view.quaternion.copy(this.state.orientation);
    if (this.prop) {
      const throttle = this.health.engineFraction();
      this.propSpin += dt * (6 + 42 * throttle);
      this.prop.rotation.z = this.propSpin;
    }
  }

  /** Advance the flight model by one fixed step. */
  step(control: Control, dt: number): void {
    this.state = stepFlight(this.state, control, this.params, dt);
    applyDamageTorque(
      this.state,
      {
        rollBias: this.health.rollBias(),
        wingLost: this.health.leftWingLost || this.health.rightWingLost,
        dead: this.health.dead,
      },
      dt,
    );
    this.sync(dt);
    const left = this.parts.get('aileron_l');
    const right = this.parts.get('aileron_r');
    const elevator = this.parts.get('elevator');
    const rudder = this.parts.get('rudder');
    const column = this.parts.get('control_column');
    if (left) left.rotation.x = control.roll * 0.35;
    if (right) right.rotation.x = -control.roll * 0.35;
    if (elevator) elevator.rotation.x = -control.pitch * 0.40;
    if (rudder) rudder.rotation.y = control.yaw * 0.40;
    if (column) column.rotation.set(-control.pitch * 0.2, 0, -control.roll * 0.2);
    if (this.propDisc) this.propDisc.visible = control.throttle > 0.6 && this.health.engineFraction() > 0.35;
  }

  dispose(): void {
    this.disposed = true;
    this.view.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh) {
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) m.dispose();
      }
    });
    this.view.removeFromParent();
  }
}
