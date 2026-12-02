/**
 * Tile bandwidth + IndexedDB cache caps for USGS NAIP / 3DEP.
 * Works with quality / data-saver (#16). Heavy edge-proxy servers deferred;
 * optional VITE_TILE_PROXY covers CORS / ToS-aware relays when present.
 */

export interface TileBudgetLimits {
  /** Soft IndexedDB ceiling for cached NAIP/DEM blobs. */
  cacheBytes: number;
  /** Soft session network ceiling (cache hits do not count). */
  sessionBytes: number;
  /** When session usage exceeds this fraction, skip LOD > 0 fetches. */
  softFraction: number;
}

const NORMAL: TileBudgetLimits = {
  cacheBytes: 96 * 1024 * 1024,
  sessionBytes: 48 * 1024 * 1024,
  softFraction: 0.82,
};

const SAVER: TileBudgetLimits = {
  cacheBytes: 40 * 1024 * 1024,
  sessionBytes: 16 * 1024 * 1024,
  softFraction: 0.75,
};

let limits: TileBudgetLimits = { ...NORMAL };
let sessionUsed = 0;
let dataSaver = false;

export const MAP_ATTRIBUTION =
  'Imagery USDA NAIP via USGS · Elev USGS 3DEP · public domain';

export function configureTileBudget(opts: { dataSaver: boolean }): void {
  dataSaver = opts.dataSaver;
  limits = { ...(opts.dataSaver ? SAVER : NORMAL) };
}

export function tileBudgetLimits(): TileBudgetLimits {
  return { ...limits };
}

export function tileBudgetDataSaver(): boolean {
  return dataSaver;
}

export function sessionBytesUsed(): number {
  return sessionUsed;
}

/** Record a successful network tile download (not a cache hit). */
export function recordSessionBytes(bytes: number): void {
  if (!Number.isFinite(bytes) || bytes <= 0) return;
  sessionUsed += bytes;
}

/**
 * Whether a network fetch of this imagery/DEM level is allowed under the
 * session soft cap. Level 0 overview stays allowed so the strip never blanks.
 */
export function allowNetworkFetch(level: number, estimateBytes = 0): boolean {
  const soft = limits.sessionBytes * limits.softFraction;
  if (sessionUsed >= limits.sessionBytes) return level <= 0;
  if (sessionUsed + Math.max(0, estimateBytes) > soft && level > 0) return false;
  return true;
}

export function resetSessionBudget(): void {
  sessionUsed = 0;
}

/**
 * Optional free / self-hosted edge proxy. When unset, clients hit USGS
 * directly (CORS). MSDIS 15 cm still needs a ToS-aware proxy — deferred.
 */
export function proxiedTileUrl(absoluteUrl: string): string {
  const raw = (import.meta.env.VITE_TILE_PROXY as string | undefined)?.trim();
  if (!raw) return absoluteUrl;
  const base = raw.replace(/\/$/, '');
  return `${base}?u=${encodeURIComponent(absoluteUrl)}`;
}

/** Bevy-style pixel gutter (~16 on ~3k tiles) for cheap edge seams. */
export function imageryGutterPixels(interiorPx: number): number {
  const g = Math.round((interiorPx * 16) / 3328);
  return Math.max(8, Math.min(24, g || 8));
}
