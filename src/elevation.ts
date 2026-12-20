import { cacheGet, cachePut } from './cache';
import { decodeTiff } from './tiff';
import { Backoff } from './retry';
import type { GeoOrigin } from './geo';
import { allowNetworkFetch, proxiedTileUrl, recordSessionBytes } from './tile-budget';
import { tileCachePrefixForOrigin } from './tile-manifest';

export interface ElevationLevel {
  size: number;
  n: number;
}

// Nested LODs toward Bevy lidar feel on free USGS 3DEP (streamed — not Freebuff).
// Overview ~102 m, mid ~16 m, detail ~4 m, near-field ~2 m (strip / under aircraft).
// #16 data-saver / #17 session soft-cap still gate finer levels.
export const ELEVATION_LEVELS: ElevationLevel[] = [
  { size: 16384, n: 161 },
  { size: 4096, n: 257 },
  { size: 1024, n: 257 },
  { size: 512, n: 257 },
];

/** Highest elevation LOD index (near-field ~2 m). */
export const ELEV_MAX_LEVEL = ELEVATION_LEVELS.length - 1;

interface Block {
  level: number;
  ix: number;
  iz: number;
  size: number;
  n: number;
  cx: number;
  cz: number;
  data: Float32Array | null;
  loading: boolean;
}

const WINDSOR_LAYERS = [
  { name: 'region', width: 64000, n: 257, blend: 1500 },
  { name: 'overview', width: 16000, n: 513, blend: 500 },
  { name: 'central', width: 4000, n: 513, blend: 125 },
] as const;

type WindsorGrid = (typeof WINDSOR_LAYERS)[number] & { heights: DataView };

const DEP_URL = 'https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage';

/** Cache namespace bump when grid sizes change so stale rasters are not reused. */
const DEP_CACHE_VER = 'dep3';

export class ElevationField {
  readonly origin: GeoOrigin;
  readonly levels: ElevationLevel[];
  readonly blocks = new Map<string, Block>();
  baseHeight = 280;
  onUpdate: (() => void) | null = null;

  private windsorGrids: WindsorGrid[] = [];
  private queue: Block[] = [];
  private queued = new Set<string>();
  private active = 0;
  private maxConcurrent = 2;
  /** Highest DEM LOD that may enqueue (quality / data-saver). */
  private maxLevel = ELEV_MAX_LEVEL;
  // 3DEP throttles bursts and its CORS headers come and go, so a failing run
  // backs off instead of hammering the endpoint.
  private backoff = new Backoff();
  private retryTimer = 0;
  /** Pause finer DEM fetches when the soft session budget is hit. */
  private budgetHoldUntil = 0;
  /**
   * Soft absolute vertical bias (metres) from device GPS altitude vs DEM.
   * Applied uniformly so relative hills stay 3DEP-shaped.
   * Disabled in shared cells so peers share absolute 3DEP heights.
   */
  private gpsBias = 0;
  private gpsBiasTarget = 0;
  private gpsAltitude: number | null = null;
  private gpsAltitudeAccuracy: number | null = null;
  private gpsBiasSolved = false;
  private gpsBiasEnabled = true;
  /** Versioned IndexedDB prefix: tm{ver}:cellId. */
  private readonly cachePrefix: string;

  /** Cap concurrent 3DEP fetches and which LODs may stream. */
  setFetchBudget(opts: { maxLevel: number; maxConcurrent: number }): void {
    this.maxLevel = Math.max(0, Math.min(ELEV_MAX_LEVEL, Math.floor(opts.maxLevel)));
    this.maxConcurrent = Math.max(1, Math.min(3, Math.floor(opts.maxConcurrent)));
  }

  /**
   * Seed procedural fallback and schedule a soft GPS→DEM altitude blend.
   * Device altitude is often ellipsoid; 3DEP is orthometric — we only bias
   * when accuracy is usable, and never warp relative relief.
   * Shared cells should call `setGpsBiasEnabled(false)` so peers converge.
   */
  setGpsAltitude(altitude: number | null, accuracy: number | null = null): void {
    if (altitude == null || !Number.isFinite(altitude)) {
      this.gpsAltitude = null;
      this.gpsAltitudeAccuracy = null;
      return;
    }
    // Reject absurd phone readings (ocean trench / stratosphere).
    if (altitude < -400 || altitude > 9000) return;
    this.gpsAltitude = altitude;
    this.gpsAltitudeAccuracy = accuracy != null && Number.isFinite(accuracy) ? Math.max(1, accuracy) : null;
    // Before DEM arrives, prairie fallback sits near the reported altitude.
    this.baseHeight = altitude;
    this.gpsBiasSolved = false;
    this.solveGpsBias();
  }

  /** Shared cells: stick to 3DEP absolute heights (no per-device bias). */
  setGpsBiasEnabled(enabled: boolean): void {
    this.gpsBiasEnabled = enabled;
    if (!enabled) {
      this.gpsBias = 0;
      this.gpsBiasTarget = 0;
      this.gpsBiasSolved = true;
    } else {
      this.gpsBiasSolved = false;
      this.solveGpsBias();
    }
  }

  constructor(origin: GeoOrigin, levels = ELEVATION_LEVELS) {
    this.origin = origin;
    this.levels = levels;
    this.cachePrefix = tileCachePrefixForOrigin(origin.lat, origin.lon);
  }

  /** True when overview DEM covers (x,z), or Windsor grids are loaded. */
  hasLod0(x = 0, z = 0): boolean {
    if (this.origin.isWindsor) return this.windsorGrids.length > 0;
    const block = this.blockAt(0, x, z);
    return !!(block?.data);
  }

  /**
   * Prefetch + wait for elev LOD0. Returns false if the overview never lands
   * (CORS / throttle / offline) — callers should block the sortie.
   */
  async waitLod0(
    x = 0,
    z = 0,
    timeoutMs = 12_000,
    strip?: { x: number; z: number },
  ): Promise<boolean> {
    if (this.origin.isWindsor) {
      await this.loadWindsor();
      return this.hasLod0(x, z);
    }
    this.ensureAround(x, z, strip);
    const start = performance.now();
    while (performance.now() - start < timeoutMs) {
      if (this.hasLod0(x, z)) return true;
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 120);
      });
      // Re-kick the queue in case a backoff cleared.
      this.ensureAround(x, z, strip);
    }
    return this.hasLod0(x, z);
  }

  async loadWindsor(): Promise<void> {
    if (!this.origin.isWindsor || this.windsorGrids.length) return;
    const grids = await Promise.all(WINDSOR_LAYERS.map(async (grid) => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 4000);
      try {
        const response = await fetch(`${import.meta.env.BASE_URL}windsor/${grid.name}.dm`, {
          signal: controller.signal,
        });
        if (!response.ok) return null;
        const heights = new DataView(await response.arrayBuffer());
        return heights.byteLength === grid.n * grid.n * 2 ? { ...grid, heights } : null;
      } catch {
        return null;
      } finally {
        window.clearTimeout(timer);
      }
    }));
    this.windsorGrids = grids.filter(grid => grid !== null);
  }

  private key(level: number, ix: number, iz: number): string {
    return `${level}:${ix}:${iz}`;
  }

  private blockFor(level: number, ix: number, iz: number): Block {
    const key = this.key(level, ix, iz);
    let block = this.blocks.get(key);
    if (!block) {
      const { size, n } = this.levels[level];
      block = {
        level,
        ix,
        iz,
        size,
        n,
        cx: (ix + 0.5) * size,
        cz: (iz + 0.5) * size,
        data: null,
        loading: false,
      };
      this.blocks.set(key, block);
    }
    return block;
  }

  /**
   * Request blocks around a world position. Optional strip focus is enqueued
   * first so the corridor upgrades before under-aircraft / forward tiles.
   */
  ensureAround(x: number, z: number, strip?: { x: number; z: number }): void {
    if (this.origin.isWindsor) return;
    if (strip) this.enqueueAround(strip.x, strip.z, true);
    this.enqueueAround(x, z, false);
    this.pump();
  }

  private enqueueAround(x: number, z: number, front: boolean): void {
    // Overview: one 16 km block is enough for the whole battlefield.
    const l0 = this.levels[0];
    this.enqueue(this.blockFor(0, Math.floor(x / l0.size), Math.floor(z / l0.size)), front);

    // Mid / detail / near-field: 2×2 union centred on the point so the terrain
    // mesh does not run off the edge of its height data.
    for (let level = 1; level < this.levels.length; level++) {
      if (level > this.maxLevel) continue;
      // Near-field (~2 m) only when close to the focus — Bevy lidar spirit.
      if (level >= 3) {
        const { size } = this.levels[level];
        // Keep a modest footprint: one block ring around the point.
        const half = size;
        const ix0 = Math.floor((x - half) / size);
        const iz0 = Math.floor((z - half) / size);
        for (let dz = 0; dz < 2; dz++) {
          for (let dx = 0; dx < 2; dx++) {
            this.enqueue(this.blockFor(level, ix0 + dx, iz0 + dz), front);
          }
        }
        continue;
      }
      const { size } = this.levels[level];
      const ix = Math.floor((x - size / 2) / size);
      const iz = Math.floor((z - size / 2) / size);
      for (let dz = 0; dz < 2; dz++) {
        for (let dx = 0; dx < 2; dx++) {
          this.enqueue(this.blockFor(level, ix + dx, iz + dz), front);
        }
      }
    }
  }

  private enqueue(block: Block, front = false): void {
    if (block.data || block.loading) return;
    const key = this.key(block.level, block.ix, block.iz);
    if (this.queued.has(key)) return;
    this.queued.add(key);
    if (front) this.queue.unshift(block);
    else this.queue.push(block);
  }

  private pump(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      if (!this.backoff.ready) {
        this.scheduleRetry();
        return;
      }
      const block = this.queue.shift()!;
      const key = this.key(block.level, block.ix, block.iz);
      this.queued.delete(key);
      if (block.data || block.loading) continue;
      block.loading = true;
      this.active++;
      void this.loadBlock(block).finally(() => {
        block.loading = false;
        this.active--;
        this.pump();
      });
    }
  }

  /** Keep the queue alive across a backoff without touching the network. */
  private scheduleRetry(): void {
    if (this.retryTimer) return;
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = 0;
      this.pump();
    }, 1000);
  }

  private async loadBlock(block: Block): Promise<void> {
    // Versioned per cellId so peers share cache namespace + stale schema drops.
    const key = `${this.cachePrefix}:${DEP_CACHE_VER}:${block.level}:${block.ix}:${block.iz}:n${block.n}`;
    try {
      const cached = await cacheGet(key);
      if (cached) {
        if (this.applyBlock(block, cached)) this.backoff.reset();
        else this.backoff.fail();
        return;
      }
      // Soft session cap: overview DEM stays available; finer LODs defer.
      const estimate = block.n * block.n * 2 + 4096;
      if (!allowNetworkFetch(block.level, estimate)) {
        this.budgetHoldUntil = performance.now() + 12_000;
        this.scheduleRetry();
        return;
      }
      if (block.level > 0 && performance.now() < this.budgetHoldUntil) {
        this.scheduleRetry();
        return;
      }
      const b = this.origin.mercatorBounds(block.cx, block.cz, block.size);
      const raw = `${DEP_URL}?bbox=${b.minX},${b.minY},${b.maxX},${b.maxY}` +
        `&bboxSR=3857&imageSR=3857&size=${block.n},${block.n}` +
        `&format=tiff&pixelType=U16&interpolation=RSP_BilinearInterpolation&f=image`;
      const url = proxiedTileUrl(raw);
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), 22000);
      let response: Response;
      try {
        response = await fetch(url, { signal: controller.signal, mode: 'cors' });
      } finally {
        window.clearTimeout(timer);
      }
      if (!response.ok) throw new Error(`3DEP ${response.status}`);
      const type = response.headers.get('content-type') ?? '';
      if (!type.includes('tiff') && !type.includes('image')) throw new Error('3DEP returned no raster');
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength < 200) throw new Error('3DEP raster too small');
      recordSessionBytes(buffer.byteLength);
      await cachePut(key, buffer);
      if (this.applyBlock(block, buffer)) this.backoff.reset();
      else this.backoff.fail();
      // 3DEP throttles bursts of export requests; space them out.
      await new Promise((resolve) => window.setTimeout(resolve, 250));
    } catch {
      this.backoff.fail();
    }
  }

  private applyBlock(block: Block, buffer: ArrayBuffer): boolean {
    try {
      const raster = decodeTiff(buffer);
      // ArcGIS occasionally returns a different raster size; resample it into
      // the expected grid with bilinear sampling.
      block.data = raster.width === block.n && raster.height === block.n
        ? raster.data
        : resample(raster.data, raster.width, raster.height, block.n);
      // An all-zero raster is what a failed/no-data request looks like once
      // decoded.
      let sum = 0;
      let count = 0;
      for (let i = 0; i < block.data.length; i += 97) {
        const v = block.data[i];
        if (Number.isFinite(v) && v > -1000 && v < 9000) {
          sum += v;
          count++;
        }
      }
      if (count === 0 || sum / count <= 0) {
        block.data = null;
        return false;
      }
      this.solveGpsBias();
      this.onUpdate?.();
      return true;
    } catch {
      block.data = null;
      return false;
    }
  }

  /**
   * Once any DEM covers the origin, soft-blend device GPS altitude into a
   * uniform bias. Weight falls with altitudeAccuracy; horizontal accuracy is
   * not used here (cell already locked).
   */
  private solveGpsBias(): void {
    if (!this.gpsBiasEnabled || this.gpsBiasSolved || this.gpsAltitude == null || this.origin.isWindsor) {
      return;
    }
    const dem = this.rawHeightAt(0, 0);
    if (!Number.isFinite(dem)) return;
    // Need a real DEM sample, not pure procedural fallback.
    let hasDem = false;
    for (let level = 0; level < this.levels.length; level++) {
      const block = this.blockAt(level, 0, 0);
      if (block?.data) {
        hasDem = true;
        break;
      }
    }
    if (!hasDem) return;
    const delta = this.gpsAltitude - dem;
    const acc = this.gpsAltitudeAccuracy ?? 80;
    // Trust GPS vertical only when accuracy is decent; still clamp residual.
    const trust = clamp01(1 - (acc - 8) / 72);
    const capped = Math.max(-45, Math.min(45, delta));
    this.gpsBiasTarget = capped * trust * 0.55;
    this.gpsBiasSolved = true;
  }

  /** Ease GPS bias toward the solved target (smooth across DEM arrivals). */
  private tickGpsBias(): number {
    if (Math.abs(this.gpsBias - this.gpsBiasTarget) < 0.05) {
      this.gpsBias = this.gpsBiasTarget;
      return this.gpsBias;
    }
    this.gpsBias += (this.gpsBiasTarget - this.gpsBias) * 0.18;
    return this.gpsBias;
  }

  /** DEM sample without GPS bias (for bias solve + diagnostics). */
  private rawHeightAt(x: number, z: number): number {
    const withinRegion = this.windsorGrids[0]?.name === 'region' && Math.max(Math.abs(x), Math.abs(z)) < 30500;
    let h = withinRegion ? 0 : this.fallbackHeight(x, z);
    if (this.origin.isWindsor) {
      for (const grid of this.windsorGrids) {
        const edge = grid.width / 2 - Math.max(Math.abs(x), Math.abs(z));
        if (edge <= 0) continue;
        const offset = grid.name === 'overview' ? 0.5 : 0;
        const steps = grid.n - (offset ? 0 : 1);
        const gx = Math.max(0, Math.min(grid.n - 1, (x / grid.width + 0.5) * steps - offset));
        const gz = Math.max(0, Math.min(grid.n - 1, (z / grid.width + 0.5) * steps - offset));
        const ix = Math.min(Math.floor(gx), grid.n - 2);
        const iz = Math.min(Math.floor(gz), grid.n - 2);
        const fx = gx - ix;
        const fz = gz - iz;
        const at = (col: number, row: number) => grid.heights.getUint16(2 * (row * grid.n + col), true) * 0.1;
        const nw = at(ix, iz);
        const ne = at(ix + 1, iz);
        const sw = at(ix, iz + 1);
        const se = at(ix + 1, iz + 1);
        const height = fx + fz <= 1
          ? nw + (ne - nw) * fx + (sw - nw) * fz
          : se + (sw - se) * (1 - fx) + (ne - se) * (1 - fz);
        h += (height - h) * smoothstep(0, grid.blend, edge);
      }
      return h;
    }
    for (let level = 0; level < this.levels.length; level++) {
      const block = this.blockAt(level, x, z);
      if (!block || !block.data) continue;
      const sample = this.sampleBlock(block, x, z);
      if (!Number.isFinite(sample)) continue;
      const edge = this.edgeDistance(block, x, z);
      // Slightly wider blend on near-field so ~2 m tiles feather into detail.
      const margin = block.level >= 3 ? block.size * 0.12 : block.size * 0.07;
      const blend = smoothstep(0, margin, edge);
      h = h * (1 - blend) + sample * blend;
    }
    return h;
  }

  /** Bilinear/triangle sample of the finest loaded block, blended to coarser edges. */
  heightAt(x: number, z: number): number {
    const h = this.rawHeightAt(x, z);
    if (this.origin.isWindsor) return h;
    return h + this.tickGpsBias();
  }

  private blockAt(level: number, x: number, z: number): Block | null {
    const { size } = this.levels[level];
    const ix = Math.floor(x / size);
    const iz = Math.floor(z / size);
    return this.blocks.get(this.key(level, ix, iz)) ?? null;
  }

  /**
   * Bevy-style two-triangle split (same as windsor Grid::height) so GPS meshes
   * and physics share the same facet language as native lidar grids.
   */
  private sampleBlock(block: Block, x: number, z: number): number {
    const data = block.data;
    if (!data) return NaN;
    const minX = block.cx - block.size / 2;
    const minZ = block.cz - block.size / 2;
    const u = clamp01((x - minX) / block.size);
    const v = clamp01((z - minZ) / block.size);
    const gx = u * (block.n - 1);
    const gz = v * (block.n - 1);
    const x0 = Math.min(Math.floor(gx), block.n - 2);
    const z0 = Math.min(Math.floor(gz), block.n - 2);
    const fx = gx - x0;
    const fz = gz - z0;
    const nw = data[z0 * block.n + x0];
    const ne = data[z0 * block.n + x0 + 1];
    const sw = data[(z0 + 1) * block.n + x0];
    const se = data[(z0 + 1) * block.n + x0 + 1];
    if (fx + fz <= 1) return nw + (ne - nw) * fx + (sw - nw) * fz;
    return se + (sw - se) * (1 - fx) + (ne - se) * (1 - fz);
  }

  private edgeDistance(block: Block, x: number, z: number): number {
    const minX = block.cx - block.size / 2;
    const maxX = block.cx + block.size / 2;
    const minZ = block.cz - block.size / 2;
    const maxZ = block.cz + block.size / 2;
    return Math.min(x - minX, maxX - x, z - minZ, maxZ - z);
  }

  /** Rolling prairie fallback used before the first DEM arrives or offline. */
  fallbackHeight(x: number, z: number): number {
    const broad = fbm(x / 3600, z / 3600, 11) * 26;
    const medium = fbm(x / 900, z / 900, 23) * 8;
    const fine = fbm(x / 220, z / 220, 37) * 2.2;
    return this.baseHeight + broad + medium + fine;
  }
}

function resample(src: Float32Array, sw: number, sh: number, n: number): Float32Array {
  const out = new Float32Array(n * n);
  for (let z = 0; z < n; z++) {
    const v = (z / (n - 1)) * (sh - 1);
    const z0 = Math.floor(v);
    const z1 = Math.min(sh - 1, z0 + 1);
    const fz = v - z0;
    for (let x = 0; x < n; x++) {
      const u = (x / (n - 1)) * (sw - 1);
      const x0 = Math.floor(u);
      const x1 = Math.min(sw - 1, x0 + 1);
      const fx = u - x0;
      const a = src[z0 * sw + x0];
      const b = src[z0 * sw + x1];
      const c = src[z1 * sw + x0];
      const d = src[z1 * sw + x1];
      const top = a + (b - a) * fx;
      const bottom = c + (d - c) * fx;
      out[z * n + x] = top + (bottom - top) * fz;
    }
  }
  return out;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0 || 1));
  return t * t * (3 - 2 * t);
}

function hash(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(seed | 0, 2246822519);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function smoothNoise(x: number, y: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = hash(xi, yi, seed);
  const b = hash(xi + 1, yi, seed);
  const c = hash(xi, yi + 1, seed);
  const d = hash(xi + 1, yi + 1, seed);
  return (a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v) * 2 - 1;
}

function fbm(x: number, y: number, seed: number): number {
  let value = 0;
  let amp = 0.5;
  let freq = 1;
  for (let i = 0; i < 4; i++) {
    value += smoothNoise(x * freq, y * freq, seed + i * 101) * amp;
    freq *= 2.03;
    amp *= 0.5;
  }
  return value;
}
