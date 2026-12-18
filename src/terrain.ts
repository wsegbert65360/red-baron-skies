import * as THREE from 'three';
import type { GeoOrigin } from './geo';
import { ElevationField } from './elevation';
import { ImageryLayer } from './imagery';
import type { GraphicsBudget } from './quality';
import { WINDSOR_STRIP, sharedStripPose } from './battlefield-spec';
import { layerMask, maskBelow, setLayerMask, type LayerMask } from './layer-mask';
import { NearTiles } from './near-tiles';

export interface Runway {
  cx: number;
  cz: number;
  heading: number;
  length: number;
  width: number;
  elevation: number;
}

export interface StripPose {
  x: number;
  z: number;
  heading: number;
}

const RUNWAY_LENGTH = 820;
const RUNWAY_WIDTH = 56;

/**
 * Windsor's streamed overlays, and their mesh density. The 640 m sheet is the
 * one under the aircraft; 96 segments put a 6.7 m grid on the creek banks and
 * flattened them, so it takes the finer grid the Bevy chunks use.
 */
const STREAM_MID = { size: 2048, segments: 160 };
const STREAM_DETAIL = { size: 640, segments: 144 };

/**
 * The static 4 km sheet a streamed overlay replaces. Its lattice is the surface
 * the overlay has to meet at its border: measured across the 2 km overlay's edge
 * the two sit up to 1.4 m apart, which reads as a step in the ground.
 */
interface Seam {
  cx: number;
  cz: number;
  size: number;
  segments: number;
}

const SEAM_STATIC: Seam = { cx: 0, cz: 0, size: 4000, segments: 256 };

/**
 * Bevy `golden_hour` sky language for the web look: warm horizon, deep zenith,
 * low WNW sun, distant haze, cumulus banks ~2.6–3.4 km. Colours match
 * `SkyPreset::golden_hour` in crates/game; distances are softened for the
 * smaller web dogfight range (Bevy fog starts at 12 km).
 */
export const SKY = {
  zenith: new THREE.Color(0.16, 0.40, 0.76),
  horizon: new THREE.Color(0.97, 0.85, 0.66),
  glow: new THREE.Color(1.0, 0.88, 0.60),
  bottom: new THREE.Color(0.62, 0.66, 0.58),
  fog: new THREE.Color(0.82, 0.84, 0.88),
  fogStart: 5600,
  fogEnd: 26000,
  sunElevDeg: 9,
  sunAzimuthDeg: 250,
  sunColor: new THREE.Color(1.0, 0.94, 0.82),
  hemiSky: new THREE.Color(0.58, 0.66, 0.86),
  hemiGround: new THREE.Color(0.34, 0.38, 0.22),
  cloudBase: 2600,
  cloudThickness: 850,
  cloudBanks: 26,
  mapSpan: 16000,
} as const;

/** Unit vector from ground toward the sun (Bevy `sun_direction`). */
export function sunDirection(out = new THREE.Vector3()): THREE.Vector3 {
  const elev = (SKY.sunElevDeg * Math.PI) / 180;
  const az = (SKY.sunAzimuthDeg * Math.PI) / 180;
  return out.set(
    Math.cos(elev) * Math.cos(az),
    Math.sin(elev),
    Math.cos(elev) * Math.sin(az),
  ).normalize();
}

/** Deterministic 0..1 hash (Bevy terrain::hash spirit, cheap for layout). */
function skyHash(a: number, b: number, c: number): number {
  const n = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453;
  return n - Math.floor(n);
}

/**
 * The battlefield owns the ground the sortie flies over. GPS / shared cells
 * use one seed-derived shared strip (plan #25) so peers meet over the same
 * field; Windsor keeps the native thresholds. The strip is flattened into the
 * height field for physics and terrain meshes.
 */
export class Battlefield {
  readonly origin: GeoOrigin;
  readonly elevation: ElevationField;
  readonly runway: Runway;
  readonly imagery: ImageryLayer[] = [];

  get windsor(): boolean { return this.origin.isWindsor; }

  constructor(
    origin: GeoOrigin,
    elevation: ElevationField,
    stripPose?: StripPose | null,
    cellSeed = 0,
  ) {
    this.origin = origin;
    this.elevation = elevation;
    this.runway = this.chooseRunway(stripPose, cellSeed);
    if (this.windsor) {
      // Progressive in-flight overlays (Bevy 2 km aerial spirit), USGS
      // ImageryOnly export — see public/windsor/SOURCES.md.
      // Pixel counts stay inside browser + Freebuff memory (streamed, not shipped).
      this.imagery.push(new ImageryLayer(origin, 1, 2048, 1280));
      this.imagery.push(new ImageryLayer(origin, 2, 640, 896));
      return;
    }
    // 0 = 16 km overview, 1 = 4 km midfield, 2 = 1 km detail.
    // Modest USGS NAIP sizes — higher than before, still free-tier friendly.
    this.imagery.push(new ImageryLayer(origin, 0, 16384, 1280));
    this.imagery.push(new ImageryLayer(origin, 1, 4096, 1280));
    this.imagery.push(new ImageryLayer(origin, 2, 1024, 1024));
  }

  /**
   * LOD focus: strip corridor first when near the field, else under the
   * aircraft with a forward bias along the flight path.
   */
  lodFocus(playerPos: THREE.Vector3, forwardXZ?: THREE.Vector3): { x: number; z: number } {
    const r = this.runway;
    const distStrip = Math.hypot(playerPos.x - r.cx, playerPos.z - r.cz);
    // Within ~2.5 km of the strip, bias the streamer onto the corridor.
    if (distStrip < 2500) {
      const t = THREE.MathUtils.clamp(1 - distStrip / 2500, 0.35, 0.85);
      return {
        x: THREE.MathUtils.lerp(playerPos.x, r.cx, t),
        z: THREE.MathUtils.lerp(playerPos.z, r.cz, t),
      };
    }
    if (forwardXZ && forwardXZ.lengthSq() > 1e-4) {
      const f = forwardXZ.clone().normalize();
      return {
        x: playerPos.x + f.x * 380,
        z: playerPos.z + f.z * 380,
      };
    }
    return { x: playerPos.x, z: playerPos.z };
  }

  /**
   * Shared strip rule: pose from BattlefieldSpec / cell seed (not live DEM),
   * so every client in the cell shares one field. Elevation is sampled at that
   * pose once tiles arrive.
   */
  private chooseRunway(stripPose?: StripPose | null, cellSeed = 0): Runway {
    if (this.windsor) {
      const pose = stripPose ?? WINDSOR_STRIP;
      return {
        cx: pose.x,
        cz: pose.z,
        heading: pose.heading,
        length: Math.hypot(265, 665),
        width: 56,
        elevation: this.elevation.heightAt(pose.x, pose.z),
      };
    }
    const pose = stripPose ?? sharedStripPose(cellSeed);
    return {
      cx: pose.x,
      cz: pose.z,
      heading: pose.heading,
      length: RUNWAY_LENGTH,
      width: RUNWAY_WIDTH,
      elevation: this.elevation.heightAt(pose.x, pose.z),
    };
  }

  /** Re-sample strip elevation after DEM tiles arrive (GPS / streamed fields). */
  syncRunwayElevation(): void {
    if (this.windsor) return;
    this.runway.elevation = this.elevation.heightAt(this.runway.cx, this.runway.cz);
  }

  /** Height with the runway blended flat into the surrounding ground. */
  heightAt(x: number, z: number): number {
    const terrain = this.elevation.heightAt(x, z);
    if (this.windsor) return terrain;
    const r = this.runway;
    const dx = x - r.cx;
    const dz = z - r.cz;
    const dirx = Math.sin(r.heading);
    const dirz = -Math.cos(r.heading);
    const along = dx * dirx + dz * dirz;
    const across = dx * -dirz + dz * dirx;
    const alongW = 1 - smoothstep(r.length / 2 - 30, r.length / 2 + 95, Math.abs(along));
    const acrossW = 1 - smoothstep(r.width / 2 - 6, r.width / 2 + 55, Math.abs(across));
    const w = alongW * acrossW;
    return terrain + (r.elevation - terrain) * w;
  }

  /** World position of the take-off end of the strip. */
  startPosition(): THREE.Vector3 {
    const r = this.runway;
    const dirx = Math.sin(r.heading);
    const dirz = -Math.cos(r.heading);
    const back = r.length / 2 - 55;
    const x = r.cx - dirx * back;
    const z = r.cz - dirz * back;
    return new THREE.Vector3(x, this.heightAt(x, z) + 0.15, z);
  }

  startOrientation(): THREE.Quaternion {
    return new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -this.runway.heading, 0));
  }

  /** Whether a point lies over the grass strip. */
  isOnRunway(x: number, z: number, margin = 0): boolean {
    const r = this.runway;
    const dx = x - r.cx;
    const dz = z - r.cz;
    const dirx = Math.sin(r.heading);
    const dirz = -Math.cos(r.heading);
    const along = dx * dirx + dz * dirz;
    const across = dx * -dirz + dz * dirx;
    return Math.abs(along) <= r.length / 2 + margin && Math.abs(across) <= r.width / 2 + margin;
  }
}

export class TerrainRenderer {
  readonly group = new THREE.Group();
  readonly battlefield: Battlefield;
  private overview: THREE.Mesh;
  private midfield: THREE.Mesh;
  private detail: THREE.Mesh;
  /** Streamed aerial overlays (Windsor progressive + GPS detail). */
  private streamMid: THREE.Mesh | null = null;
  private streamDetail: THREE.Mesh | null = null;
  /** Holes cut in the sheets below the streamed overlays (Windsor only). */
  private midMask: LayerMask | null = null;
  private detailMask: LayerMask | null = null;
  /** Streamed 500 m aerial tiles over downtown and the strip (Windsor only). */
  private near: NearTiles | null = null;
  /** Overlay centre the near tiles were last stitched to. */
  private stitchedFor = '';
  private disposed = false;
  private sky: THREE.Mesh;
  private sun: THREE.Group;
  private readonly sunDir = sunDirection();
  private lastFocus = new THREE.Vector2(1e9, 1e9);
  private detailTerrain = true;
  private maxImageryLevel = 2;

  constructor(battlefield: Battlefield) {
    this.battlefield = battlefield;
    this.group.name = 'battlefield';
    if (battlefield.windsor) {
      this.overview = this.buildWindsorMesh('region', 64000, 256, 16000, 0);
      this.midfield = this.buildWindsorMesh('overview', 16000, 128, 4000, 250);
      this.detail = this.buildWindsorMesh('central', 4000, 256, 0, 125);
      const focus = battlefield.startPosition();
      for (const layer of battlefield.imagery) layer.setCentre(focus.x, focus.z);
      // Progressive overlays on top of the static Windsor sheets.
      if (battlefield.imagery[0]) {
        this.streamMid = this.buildMesh(
          STREAM_MID.size, STREAM_MID.segments, 3, battlefield.imagery[0], 0, 0, SEAM_STATIC,
        );
        this.group.add(this.streamMid);
      }
      if (battlefield.imagery[1]) {
        this.streamDetail = this.buildMesh(
          STREAM_DETAIL.size, STREAM_DETAIL.segments, 4, battlefield.imagery[1],
        );
        this.group.add(this.streamDetail);
      }
      // Static sheets and the 2 km overlay hand their ground to the finer layer,
      // and the streamed tiles sit on top of all of them.
      this.midMask = layerMask();
      this.detailMask = layerMask();
      this.near = new NearTiles(battlefield);
      this.group.add(this.near.group);
      const near = this.near.masks;
      maskBelow(this.overview, [this.midMask, ...near]);
      maskBelow(this.midfield, [this.midMask, ...near]);
      maskBelow(this.detail, [this.midMask, ...near]);
      if (this.streamMid) maskBelow(this.streamMid, [this.detailMask, ...near]);
      if (this.streamDetail) maskBelow(this.streamDetail, near);
      this.stitchNear();
      void this.primeImagery();
    } else {
      const start = battlefield.startPosition();
      for (const layer of battlefield.imagery) layer.setCentre(start.x, start.z);
      // Mesh density tracks denser 3DEP samples (~16 m / ~4 m) without shipping lidar.
      this.overview = this.buildMesh(16384, 224, 0, battlefield.imagery[0]);
      this.midfield = this.buildMesh(4096, 192, 1, battlefield.imagery[1]);
      this.detail = this.buildMesh(1024, 192, 2, battlefield.imagery[2]);
      this.group.add(this.buildRunway());
      void this.primeImagery();
    }
    this.group.add(this.overview, this.midfield, this.detail);
    this.sky = this.buildSky();
    this.sun = this.buildSun();
    this.group.add(this.sky, this.sun, this.buildClouds());

  }

  private buildWindsorMesh(name: string, width: number, segments: number, cutout: number, parentStep: number): THREE.Mesh {
    const texture = new THREE.TextureLoader().load(`${import.meta.env.BASE_URL}windsor/${name}.jpg`);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.flipY = false; // UV v=0 is north in these north-up rasters.
    texture.anisotropy = 4;
    return this.buildMesh(width, segments, 0, { rect: { cx: 0, cz: 0 }, texture }, cutout, parentStep);
  }

  /** First-wave imagery fetch. Strip corridor first, then nearer LODs. */
  private async primeImagery(): Promise<void> {
    const layers = this.battlefield.imagery;
    if (!layers.length) return;
    // Prefer strip corridor on first load so landing fairness upgrades early.
    const strip = this.battlefield.runway;
    for (const layer of layers) layer.setCentre(strip.cx, strip.cz);
    await layers[0].load();
    if (this.disposed) return;
    for (let i = 1; i < layers.length; i++) {
      if (layers[i].level > this.maxImageryLevel) continue;
      void layers[i].load();
    }
  }

  /**
   * Apply render/bandwidth budget without rebuilding the sky or liveries.
   * Smaller NAIP/DEM requests when data-saver or low quality; detail stream
   * may hide but overview/mid stay so the strip never goes blank.
   */
  applyQuality(budget: GraphicsBudget): void {
    this.detailTerrain = budget.detailTerrain;
    this.maxImageryLevel = budget.maxImageryLevel;
    this.battlefield.elevation.setFetchBudget({
      maxLevel: budget.maxElevLevel,
      maxConcurrent: budget.elevConcurrent,
    });
    for (const layer of this.battlefield.imagery) {
      const enabled = layer.level <= budget.maxImageryLevel;
      layer.setBudget({
        scale: budget.imageryScale,
        enabled,
        anisotropy: budget.anisotropy,
      });
      if (enabled && !layer.loading) void layer.load();
    }
    if (this.streamDetail) this.streamDetail.visible = budget.detailTerrain;
    this.near?.setEnabled(budget.detailTerrain);
    if (this.detail && !this.battlefield.windsor) {
      this.detail.visible = budget.detailTerrain;
    }
  }

  private buildMesh(
    size: number, segments: number, level: number,
    layer: { rect: { cx: number; cz: number }; texture: THREE.Texture },
    cutout = 0, parentStep = 0, seam?: Seam,
  ): THREE.Mesh {
    const cx = layer.rect.cx;
    const cz = layer.rect.cz;
    const geometry = new THREE.BufferGeometry();
    const count = (segments + 1) * (segments + 1);
    const positions = new Float32Array(count * 3);
    const uvs = new Float32Array(count * 2);
    const indices: number[] = [];
    const step = size / segments;
    let p = 0;
    for (let j = 0; j <= segments; j++) {
      for (let i = 0; i <= segments; i++) {
        const x = cx - size / 2 + i * step;
        const z = cz - size / 2 + j * step;
        let y = this.battlefield.heightAt(x, z);
        // A streamed overlay meets the sheet it replaces on that sheet's own
        // lattice, so the handover cannot leave a step behind.
        if (seam && (i === 0 || j === 0 || i === segments || j === segments)) {
          y = this.sheetHeight(x, z, seam);
        } else if (parentStep && (j === 0 || j === segments)) {
          const left = Math.floor(x / parentStep) * parentStep;
          y = THREE.MathUtils.lerp(this.battlefield.heightAt(left, z),
            this.battlefield.heightAt(left + parentStep, z), (x - left) / parentStep);
        } else if (parentStep && (i === 0 || i === segments)) {
          const top = Math.floor(z / parentStep) * parentStep;
          y = THREE.MathUtils.lerp(this.battlefield.heightAt(x, top),
            this.battlefield.heightAt(x, top + parentStep), (z - top) / parentStep);
        }
        positions[p * 3] = x;
        positions[p * 3 + 1] = y;
        positions[p * 3 + 2] = z;
        uvs[p * 2] = i / segments;
        uvs[p * 2 + 1] = j / segments;
        p++;
      }
    }
    for (let j = 0; j < segments; j++) {
      for (let i = 0; i < segments; i++) {
        const middle = Math.max(Math.abs(i + 0.5 - segments / 2), Math.abs(j + 0.5 - segments / 2));
        if (middle * step < cutout / 2) continue;
        const a = j * (segments + 1) + i;
        const b = a + 1;
        const c = a + segments + 1;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    // Flat shading off — smooth normals read hills closer to Bevy aerial lighting.
    const material = new THREE.MeshStandardMaterial({
      map: layer.texture,
      roughness: 0.92,
      metalness: 0,
      envMapIntensity: 0.35,
      polygonOffset: true,
      polygonOffsetFactor: -level * 2,
      polygonOffsetUnits: -level * 2,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `terrain-${level}`;
    mesh.frustumCulled = false;
    mesh.receiveShadow = true;
    return mesh;
  }

  private buildRunway(): THREE.Mesh {
    const r = this.battlefield.runway;
    const geometry = new THREE.PlaneGeometry(r.length, r.width, 1, 1);
    geometry.rotateX(-Math.PI / 2);
    const material = new THREE.MeshStandardMaterial({
      map: runwayTexture(),
      roughness: 0.95,
      metalness: 0,
      polygonOffset: true,
      polygonOffsetFactor: -8,
      polygonOffsetUnits: -8,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(r.cx, r.elevation + 0.06, r.cz);
    mesh.rotation.y = Math.PI / 2 - r.heading;
    mesh.name = 'runway';
    mesh.receiveShadow = true;
    return mesh;
  }

  private buildSky(): THREE.Mesh {
    const geometry = new THREE.SphereGeometry(28000, 32, 16);
    const material = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        top: { value: SKY.zenith.clone() },
        horizon: { value: SKY.horizon.clone() },
        bottom: { value: SKY.bottom.clone() },
        glow: { value: SKY.glow.clone() },
        sunDir: { value: this.sunDir.clone() },
      },
      vertexShader: `
        varying vec3 vDir;
        void main() {
          vec4 world = modelMatrix * vec4(position, 1.0);
          vDir = normalize(world.xyz - cameraPosition);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 top;
        uniform vec3 horizon;
        uniform vec3 bottom;
        uniform vec3 glow;
        uniform vec3 sunDir;
        varying vec3 vDir;
        void main() {
          vec3 dir = normalize(vDir);
          float h = clamp(dir.y, -1.0, 1.0);
          // Warm Bevy-style gradient: cream horizon, deep zenith, soft ground haze.
          vec3 c = h > 0.0
            ? mix(horizon, top, pow(h, 0.62))
            : mix(horizon, bottom, pow(-h, 0.42));
          float mu = max(dot(dir, normalize(sunDir)), 0.0);
          // Cheap Mie glow + tight disk highlight (Bevy SunDisk spirit).
          float mie = pow(mu, 12.0) * 0.42 + pow(mu, 64.0) * 0.72;
          c += glow * mie;
          float band = exp(-abs(h) * 7.5);
          c = mix(c, mix(c, glow, 0.4), band * pow(mu, 3.5) * 0.55);
          gl_FragColor = vec4(c, 1.0);
        }
      `,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'sky';
    mesh.frustumCulled = false;
    mesh.renderOrder = -10;
    return mesh;
  }

  /**
   * Bevy billboard-fallback spirit: 26 cumulus banks of cream lobes at
   * 2.6–3.4 km. Shared low-poly spheres — no volumetric march (size/perf).
   */
  private buildClouds(): THREE.Group {
    const clouds = new THREE.Group();
    clouds.name = 'clouds';
    const geometry = new THREE.SphereGeometry(1, 10, 8);
    const material = new THREE.MeshLambertMaterial({
      color: 0xfffcf2,
      emissive: 0x8c877d,
      emissiveIntensity: 0.55,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
      fog: true,
    });
    const half = SKY.mapSpan * 0.44;
    for (let bank = 0; bank < SKY.cloudBanks; bank++) {
      const cx = (skyHash(bank, 0, 901) * 2 - 1) * half;
      const cz = (skyHash(bank, 1, 902) * 2 - 1) * half;
      const alt = SKY.cloudBase + skyHash(bank, 2, 903) * SKY.cloudThickness;
      // Fewer lobes than Bevy's 9–15 — enough silhouette, cheap draw.
      const count = 4 + Math.floor(skyHash(bank, 3, 904) * 4);
      for (let puff = 0; puff < count; puff++) {
        const ox = (skyHash(bank, puff * 2 + 5, 905) * 2 - 1) * 620;
        const oz = (skyHash(bank, puff * 2 + 6, 906) * 2 - 1) * 620;
        const width = 240 + skyHash(bank, puff + 11, 907) * 380;
        const lift = (skyHash(bank, puff + 19, 908) * 2 - 1) * 90;
        const depth = width * (0.7 + skyHash(bank, puff + 23, 909) * 0.6);
        const lobe = new THREE.Mesh(geometry, material);
        lobe.position.set(cx + ox, alt + lift, cz + oz);
        lobe.scale.set(width, width * 0.5, depth);
        lobe.rotation.y = skyHash(bank, puff + 31, 910) * Math.PI * 2;
        lobe.renderOrder = -5;
        lobe.castShadow = false;
        lobe.receiveShadow = false;
        clouds.add(lobe);
      }
    }
    return clouds;
  }

  private buildSun(): THREE.Group {
    const group = new THREE.Group();
    group.name = 'sun';
    const disk = new THREE.Mesh(
      new THREE.SphereGeometry(220, 12, 12),
      new THREE.MeshBasicMaterial({ color: SKY.sunColor, fog: false }),
    );
    disk.name = 'sun-disk';
    // Soft corona sprite — cheap Bevy SunDisk halo without a second atmosphere pass.
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    const grad = ctx.createRadialGradient(64, 64, 4, 64, 64, 64);
    grad.addColorStop(0, 'rgba(255, 244, 210, 0.95)');
    grad.addColorStop(0.28, 'rgba(255, 214, 140, 0.45)');
    grad.addColorStop(1, 'rgba(255, 180, 90, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);
    const haloMap = new THREE.CanvasTexture(canvas);
    haloMap.colorSpace = THREE.SRGBColorSpace;
    const halo = new THREE.Sprite(new THREE.SpriteMaterial({
      map: haloMap,
      transparent: true,
      depthWrite: false,
      fog: false,
      blending: THREE.AdditiveBlending,
      opacity: 0.85,
    }));
    halo.scale.set(2400, 2400, 1);
    halo.name = 'sun-halo';
    group.add(halo, disk);
    group.position.copy(this.sunDir).multiplyScalar(18000);
    group.frustumCulled = false;
    return group;
  }

  /**
   * Rebuild near LODs / stream overlays. Focus prefers strip corridor → under
   * aircraft → forward (Battlefield.lodFocus).
   */
  update(playerPos: THREE.Vector3, forwardXZ?: THREE.Vector3): void {
    this.sky.position.set(playerPos.x, 0, playerPos.z);
    this.sun.position.set(
      playerPos.x + this.sunDir.x * 18000,
      playerPos.y + this.sunDir.y * 18000,
      playerPos.z + this.sunDir.z * 18000,
    );
    const focus = this.battlefield.lodFocus(playerPos, forwardXZ);

    if (this.battlefield.windsor) {
      this.near?.update(focus.x, focus.z);
      this.updateWindsorStream(focus.x, focus.z);
      return;
    }

    const overview = this.battlefield.imagery[0];
    const mid = this.battlefield.imagery[1];
    const detail = this.battlefield.imagery[2];
    const midMove = Math.hypot(focus.x - mid.rect.cx, focus.z - mid.rect.cz);
    if (midMove > 720) {
      mid.setCentre(focus.x, focus.z);
      this.rebuild(this.midfield, 4096, 160, mid.rect.cx, mid.rect.cz, 1);
      void mid.load();
    }
    const detailMove = Math.hypot(focus.x - detail.rect.cx, focus.z - detail.rect.cz);
    if (this.detailTerrain && detail.level <= this.maxImageryLevel && detailMove > 180) {
      detail.setCentre(focus.x, focus.z);
      this.rebuild(this.detail, 1024, 128, detail.rect.cx, detail.rect.cz, 2);
      void detail.load();
    }
    this.syncLayer(this.overview, overview);
    this.syncLayer(this.midfield, mid);
    if (this.detailTerrain) this.syncLayer(this.detail, detail);
  }

  private updateWindsorStream(fx: number, fz: number): void {
    const mid = this.battlefield.imagery[0];
    const detail = this.battlefield.imagery[1];
    if (!mid || !this.streamMid) return;
    // Mask with a layer only while it has real NAIP: a fallback-textured overlay
    // must not blank out the photography underneath it.
    setLayerMask(this.midMask, mid.level <= this.maxImageryLevel, mid.rect.cx, mid.rect.cz,
      STREAM_MID.size / 2, STREAM_MID.size / 2);
    if (detail) {
      const detailOn = detail.level <= this.maxImageryLevel && this.streamDetail?.visible === true;
      setLayerMask(this.detailMask, detailOn, detail.rect.cx, detail.rect.cz,
        STREAM_DETAIL.size / 2, STREAM_DETAIL.size / 2);
    }

    const moved = Math.hypot(fx - this.lastFocus.x, fz - this.lastFocus.y);
    const midMove = Math.hypot(fx - mid.rect.cx, fz - mid.rect.cz);
    if (mid.level <= this.maxImageryLevel && (midMove > 360 || moved > 360)) {
      mid.setCentre(fx, fz);
      this.rebuild(
        this.streamMid, STREAM_MID.size, STREAM_MID.segments, mid.rect.cx, mid.rect.cz, 3,
        SEAM_STATIC,
      );
      void mid.load();
    }
    if (this.detailTerrain && detail && this.streamDetail && detail.level <= this.maxImageryLevel) {
      const detailMove = Math.hypot(fx - detail.rect.cx, fz - detail.rect.cz);
      if (detailMove > 110 || moved > 110) {
        detail.setCentre(fx, fz);
        this.rebuild(
          this.streamDetail, STREAM_DETAIL.size, STREAM_DETAIL.segments,
          detail.rect.cx, detail.rect.cz, 4,
        );
        void detail.load();
      }
      this.syncLayer(this.streamDetail, detail);
    }
    this.lastFocus.set(fx, fz);
    this.syncLayer(this.streamMid, mid);
    this.stitchNear();
  }

  /**
   * The surface a near tile's border has to meet: the 2 km overlay where it
   * covers the point, otherwise the static 4 km sheet. Both are sampled on their
   * own lattice, the same way their meshes are built.
   */
  private coarseSurface(x: number, z: number): number {
    const mid = this.battlefield.imagery[0]?.rect;
    if (mid && Math.abs(x - mid.cx) < STREAM_MID.size / 2 && Math.abs(z - mid.cz) < STREAM_MID.size / 2) {
      return this.sheetHeight(x, z, {
        cx: mid.cx, cz: mid.cz, size: STREAM_MID.size, segments: STREAM_MID.segments,
      });
    }
    return this.sheetHeight(x, z, SEAM_STATIC);
  }

  /**
   * Re-stitch the near tiles after the streamed overlay moved under them. Cheap
   * to call every frame: it only does work when the overlay's centre changed.
   */
  private stitchNear(): void {
    if (!this.near) return;
    const mid = this.battlefield.imagery[0]?.rect;
    const key = mid ? `${mid.cx}:${mid.cz}` : 'none';
    if (key === this.stitchedFor) return;
    this.stitchedFor = key;
    this.near.stitchPerimeter((x, z) => this.coarseSurface(x, z));
  }

  private syncLayer(mesh: THREE.Mesh, layer: ImageryLayer): void {
    const material = mesh.material as THREE.MeshStandardMaterial;
    if (material.map !== layer.texture) {
      material.map = layer.texture;
      material.needsUpdate = true;
    }
  }

  /** Rebuild every mesh from the current height field. */
  refresh(): void {
    if (this.disposed) return;
    if (this.battlefield.windsor) {
      if (this.streamMid && this.battlefield.imagery[0]) {
        const m = this.battlefield.imagery[0];
        this.rebuild(
          this.streamMid, STREAM_MID.size, STREAM_MID.segments, m.rect.cx, m.rect.cz, 3,
          SEAM_STATIC,
        );
      }
      if (this.streamDetail && this.battlefield.imagery[1]) {
        const d = this.battlefield.imagery[1];
        this.rebuild(
          this.streamDetail, STREAM_DETAIL.size, STREAM_DETAIL.segments,
          d.rect.cx, d.rect.cz, 4,
        );
      }
      this.stitchedFor = '';
      this.stitchNear();
      return;
    }
    const o = this.battlefield.imagery[0];
    this.rebuild(this.overview, 16384, 224, o.rect.cx, o.rect.cz, 0);
    const m = this.battlefield.imagery[1];
    this.rebuild(this.midfield, 4096, 192, m.rect.cx, m.rect.cz, 1);
    const d = this.battlefield.imagery[2];
    this.rebuild(this.detail, 1024, 192, d.rect.cx, d.rect.cz, 2);
  }

  /** Drop GPU resources so a new battlefield can replace this one. */
  dispose(): void {
    this.disposed = true;
    this.near?.dispose();
    for (const layer of this.battlefield.imagery) layer.dispose();
    this.group.removeFromParent();
    const disposedMaterials = new Set<THREE.Material>();
    this.group.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh || obj instanceof THREE.Sprite)) return;
      if (obj instanceof THREE.Mesh) obj.geometry.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (disposedMaterials.has(mat)) continue;
        disposedMaterials.add(mat);
        const std = mat as THREE.MeshStandardMaterial;
        if (std.map && 'dispose' in std.map) std.map.dispose();
        mat.dispose();
      }
    });
  }

  /**
   * Height of a coarser sheet's surface, interpolated on its own lattice with
   * the same triangle split `buildMesh` uses.
   */
  private sheetHeight(x: number, z: number, seam: Seam): number {
    const step = seam.size / seam.segments;
    const gx = (x - (seam.cx - seam.size / 2)) / step;
    const gz = (z - (seam.cz - seam.size / 2)) / step;
    const i = Math.floor(gx);
    const j = Math.floor(gz);
    const fx = gx - i;
    const fz = gz - j;
    const x0 = seam.cx - seam.size / 2 + i * step;
    const z0 = seam.cz - seam.size / 2 + j * step;
    const nw = this.battlefield.heightAt(x0, z0);
    const ne = this.battlefield.heightAt(x0 + step, z0);
    const sw = this.battlefield.heightAt(x0, z0 + step);
    const se = this.battlefield.heightAt(x0 + step, z0 + step);
    return fx + fz <= 1
      ? nw + (ne - nw) * fx + (sw - nw) * fz
      : se + (sw - se) * (1 - fx) + (ne - se) * (1 - fz);
  }

  private rebuild(
    mesh: THREE.Mesh, size: number, segments: number, cx: number, cz: number, level: number,
    seam?: Seam,
  ): void {
    const geometry = mesh.geometry;
    const positions = geometry.getAttribute('position') as THREE.BufferAttribute;
    const step = size / segments;
    let p = 0;
    for (let j = 0; j <= segments; j++) {
      for (let i = 0; i <= segments; i++) {
        const x = cx - size / 2 + i * step;
        const z = cz - size / 2 + j * step;
        const y = seam && (i === 0 || j === 0 || i === segments || j === segments)
          ? this.sheetHeight(x, z, seam)
          : this.battlefield.heightAt(x, z);
        positions.setXYZ(p, x, y, z);
        p++;
      }
    }
    positions.needsUpdate = true;
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
  }

}

function smoothstep(a: number, b: number, x: number): number {
  const t = THREE.MathUtils.clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}

function runwayTexture(): THREE.Texture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  // Mown grass base.
  ctx.fillStyle = '#6f7f4b';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < 32; i++) {
    ctx.fillStyle = i % 2 === 0 ? 'rgba(88,104,58,0.35)' : 'rgba(120,136,82,0.22)';
    ctx.fillRect((i / 32) * canvas.width, 0, canvas.width / 32, canvas.height);
  }
  // Wheel-worn centre and two mown edges.
  ctx.fillStyle = 'rgba(152,142,94,0.28)';
  ctx.fillRect(0, canvas.height * 0.32, canvas.width, canvas.height * 0.36);
  ctx.fillStyle = 'rgba(226,218,186,0.8)';
  ctx.fillRect(0, canvas.height * 0.055, canvas.width, 4);
  ctx.fillRect(0, canvas.height * 0.945 - 4, canvas.width, 4);
  // Threshold bars at both ends.
  ctx.fillStyle = 'rgba(235,228,200,0.9)';
  for (let i = 0; i < 6; i++) {
    ctx.fillRect(18, canvas.height * (0.18 + i * 0.11), 54, 8);
    ctx.fillRect(canvas.width - 72, canvas.height * (0.18 + i * 0.11), 54, 8);
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = 4;
  return texture;
}
