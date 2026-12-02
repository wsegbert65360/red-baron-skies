import * as THREE from 'three';
import type { GeoOrigin } from './geo';
import { ElevationField } from './elevation';
import { ImageryLayer } from './imagery';

export interface Runway {
  cx: number;
  cz: number;
  heading: number;
  length: number;
  width: number;
  elevation: number;
}

const RUNWAY_LENGTH = 820;
const RUNWAY_WIDTH = 56;

/**
 * The battlefield owns the ground the sortie flies over. It places a grass
 * strip on the flattest ground near the cell centre, flattens the strip into
 * the height field, and exposes the blended height used by both physics and
 * terrain meshes.
 */
export class Battlefield {
  readonly origin: GeoOrigin;
  readonly elevation: ElevationField;
  readonly runway: Runway;
  readonly imagery: ImageryLayer[] = [];

  get windsor(): boolean { return this.origin.isWindsor; }

  constructor(origin: GeoOrigin, elevation: ElevationField) {
    this.origin = origin;
    this.elevation = elevation;
    this.runway = this.chooseRunway();
    if (this.windsor) {
      // Progressive in-flight overlays (Bevy 2 km NAIP spirit). MSDIS 15 cm
      // needs a ToS-aware edge proxy — see public/windsor/SOURCES.md.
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

  /** Pick a strip site on the flattest 800 m patch within 1.4 km of centre. */
  private chooseRunway(): Runway {
    if (this.windsor) {
      // The actual grass-strip thresholds from the native Windsor terrain.
      const cx = (1125 + 1390) / 2;
      const cz = (-1135 - 1800) / 2;
      return {
        cx, cz,
        heading: Math.atan2(265, 665),
        length: Math.hypot(265, 665),
        width: 56,
        elevation: this.elevation.heightAt(cx, cz),
      };
    }
    const candidates: Array<[number, number]> = [[0, 0]];
    for (const r of [600, 1100]) {
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * Math.PI * 2;
        candidates.push([Math.cos(a) * r, Math.sin(a) * r]);
      }
    }
    let best = candidates[0];
    let bestScore = Infinity;
    for (const [cx, cz] of candidates) {
      const heights: number[] = [];
      for (let i = -3; i <= 3; i++) {
        for (let j = -3; j <= 3; j++) {
          heights.push(this.elevation.heightAt(cx + i * 130, cz + j * 130));
        }
      }
      const mean = heights.reduce((a, b) => a + b, 0) / heights.length;
      let variance = 0;
      for (const h of heights) variance += (h - mean) * (h - mean);
      variance /= heights.length;
      // Favour the centre slightly so the strip stays near the action.
      const score = variance + Math.hypot(cx, cz) * 0.0008;
      if (score < bestScore) {
        bestScore = score;
        best = [cx, cz];
      }
    }
    const [cx, cz] = best;
    // Run along the contour: perpendicular to the local uphill gradient.
    const gx = this.elevation.heightAt(cx + 80, cz) - this.elevation.heightAt(cx - 80, cz);
    const gz = this.elevation.heightAt(cx, cz + 80) - this.elevation.heightAt(cx, cz - 80);
    let heading = Math.atan2(-gz, gx);
    if (!Number.isFinite(heading)) heading = 0;
    // Keep the strip broadly north-south for a familiar grass-field look.
    const north = Math.atan2(0, -1);
    const diff = Math.atan2(Math.sin(heading - north), Math.cos(heading - north));
    if (Math.abs(diff) > Math.PI * 0.35) heading = north;
    const elevation = this.elevation.heightAt(cx, cz);
    return { cx, cz, heading, length: RUNWAY_LENGTH, width: RUNWAY_WIDTH, elevation };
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
  /** Streamed NAIP overlays (Windsor progressive + GPS detail). */
  private streamMid: THREE.Mesh | null = null;
  private streamDetail: THREE.Mesh | null = null;
  private disposed = false;
  private sky: THREE.Mesh;
  private sun: THREE.Mesh;
  private lastFocus = new THREE.Vector2(1e9, 1e9);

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
        this.streamMid = this.buildMesh(2048, 128, 3, battlefield.imagery[0]);
        this.group.add(this.streamMid);
      }
      if (battlefield.imagery[1]) {
        this.streamDetail = this.buildMesh(640, 96, 4, battlefield.imagery[1]);
        this.group.add(this.streamDetail);
      }
      void this.primeImagery();
    } else {
      const start = battlefield.startPosition();
      for (const layer of battlefield.imagery) layer.setCentre(start.x, start.z);
      this.overview = this.buildMesh(16384, 224, 0, battlefield.imagery[0]);
      this.midfield = this.buildMesh(4096, 160, 1, battlefield.imagery[1]);
      this.detail = this.buildMesh(1024, 128, 2, battlefield.imagery[2]);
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
    for (let i = 1; i < layers.length; i++) void layers[i].load();
  }

  private buildMesh(
    size: number, segments: number, level: number,
    layer: { rect: { cx: number; cz: number }; texture: THREE.Texture },
    cutout = 0, parentStep = 0,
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
        // Stitch the denser borders to the neighbouring coarse triangle edges.
        if (parentStep && (j === 0 || j === segments)) {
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
    const geometry = new THREE.SphereGeometry(26000, 32, 16);
    const material = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      uniforms: {
        top: { value: new THREE.Color(0x3f74a8) },
        horizon: { value: new THREE.Color(0xd9e4e8) },
        bottom: { value: new THREE.Color(0x9aa88f) },
      },
      vertexShader: `
        varying vec3 vWorld;
        void main() {
          vec4 world = modelMatrix * vec4(position, 1.0);
          vWorld = normalize(world.xyz);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        uniform vec3 top;
        uniform vec3 horizon;
        uniform vec3 bottom;
        varying vec3 vWorld;
        void main() {
          float h = clamp(vWorld.y, -1.0, 1.0);
          vec3 c = h > 0.0 ? mix(horizon, top, pow(h, 0.55)) : mix(horizon, bottom, pow(-h, 0.4));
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

  private buildClouds(): THREE.Group {
    const clouds = new THREE.Group();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const context = canvas.getContext('2d')!;
    // Paint overlapping soft lobes once. Every cloud reuses this small texture.
    const puffs = [[78, 140, 64], [109, 108, 70], [157, 112, 78], [185, 143, 62], [120, 155, 76]];
    for (const [x, y, radius] of puffs) {
      const gradient = context.createRadialGradient(x - 9, y - 13, radius * 0.10, x, y, radius);
      gradient.addColorStop(0, 'rgba(255, 252, 239, 0.91)');
      gradient.addColorStop(0.56, 'rgba(210, 220, 223, 0.56)');
      gradient.addColorStop(1, 'rgba(188, 204, 215, 0)');
      context.fillStyle = gradient;
      context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }
    const map = new THREE.CanvasTexture(canvas);
    map.colorSpace = THREE.SRGBColorSpace;
    const material = new THREE.SpriteMaterial({ map, transparent: true, depthWrite: false, opacity: 0.96 });
    for (let i = 0; i < 30; i++) {
      const angle = i * 2.39996;
      const distance = 2300 + (i * 7919) % 15500;
      const width = 650 + (i * 463) % 1500;
      const cloud = new THREE.Sprite(material);
      cloud.position.set(Math.cos(angle) * distance, 1100 + (i * 181) % 850, Math.sin(angle) * distance);
      cloud.scale.set(width, width * 0.57, 1);
      clouds.add(cloud);
    }
    return clouds;
  }

  private buildSun(): THREE.Mesh {
    const geometry = new THREE.SphereGeometry(260, 12, 12);
    const material = new THREE.MeshBasicMaterial({ color: 0xfff2c4, fog: false });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(-7000, 5200, -9000);
    mesh.name = 'sun';
    mesh.frustumCulled = false;
    return mesh;
  }

  /**
   * Rebuild near LODs / stream overlays. Focus prefers strip corridor → under
   * aircraft → forward (Battlefield.lodFocus).
   */
  update(playerPos: THREE.Vector3, forwardXZ?: THREE.Vector3): void {
    this.sky.position.set(playerPos.x, 0, playerPos.z);
    this.sun.position.set(playerPos.x - 7000, 5200, playerPos.z - 9000);
    const focus = this.battlefield.lodFocus(playerPos, forwardXZ);

    if (this.battlefield.windsor) {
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
    if (detailMove > 180) {
      detail.setCentre(focus.x, focus.z);
      this.rebuild(this.detail, 1024, 128, detail.rect.cx, detail.rect.cz, 2);
      void detail.load();
    }
    this.syncLayer(this.overview, overview);
    this.syncLayer(this.midfield, mid);
    this.syncLayer(this.detail, detail);
  }

  private updateWindsorStream(fx: number, fz: number): void {
    const mid = this.battlefield.imagery[0];
    const detail = this.battlefield.imagery[1];
    if (!mid || !detail || !this.streamMid || !this.streamDetail) return;

    const moved = Math.hypot(fx - this.lastFocus.x, fz - this.lastFocus.y);
    const midMove = Math.hypot(fx - mid.rect.cx, fz - mid.rect.cz);
    if (midMove > 360 || moved > 360) {
      mid.setCentre(fx, fz);
      this.rebuild(this.streamMid, 2048, 128, mid.rect.cx, mid.rect.cz, 3);
      void mid.load();
    }
    const detailMove = Math.hypot(fx - detail.rect.cx, fz - detail.rect.cz);
    if (detailMove > 110 || moved > 110) {
      detail.setCentre(fx, fz);
      this.rebuild(this.streamDetail, 640, 96, detail.rect.cx, detail.rect.cz, 4);
      void detail.load();
    }
    this.lastFocus.set(fx, fz);
    this.syncLayer(this.streamMid, mid);
    this.syncLayer(this.streamDetail, detail);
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
        this.rebuild(this.streamMid, 2048, 128, m.rect.cx, m.rect.cz, 3);
      }
      if (this.streamDetail && this.battlefield.imagery[1]) {
        const d = this.battlefield.imagery[1];
        this.rebuild(this.streamDetail, 640, 96, d.rect.cx, d.rect.cz, 4);
      }
      return;
    }
    const o = this.battlefield.imagery[0];
    this.rebuild(this.overview, 16384, 224, o.rect.cx, o.rect.cz, 0);
    const m = this.battlefield.imagery[1];
    this.rebuild(this.midfield, 4096, 160, m.rect.cx, m.rect.cz, 1);
    const d = this.battlefield.imagery[2];
    this.rebuild(this.detail, 1024, 128, d.rect.cx, d.rect.cz, 2);
  }

  /** Drop GPU resources so a new battlefield can replace this one. */
  dispose(): void {
    this.disposed = true;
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

  private rebuild(mesh: THREE.Mesh, size: number, segments: number, cx: number, cz: number, level: number): void {
    const geometry = mesh.geometry;
    const positions = geometry.getAttribute('position') as THREE.BufferAttribute;
    const step = size / segments;
    let p = 0;
    for (let j = 0; j <= segments; j++) {
      for (let i = 0; i <= segments; i++) {
        const x = cx - size / 2 + i * step;
        const z = cz - size / 2 + j * step;
        positions.setXYZ(p, x, this.battlefield.heightAt(x, z), z);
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
