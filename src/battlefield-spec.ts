import { GeoOrigin, WINDSOR } from './geo';
import type { Mode } from './ui';

/** Locked session identity for a sortie (solo or shared GPS cell). */
export interface BattlefieldSpec {
  cellId: string;
  origin: { lat: number; lon: number };
  /** Playable radius in metres (approx). */
  radius: number;
  stripPose: { x: number; z: number; heading: number };
  seed: number;
  mode: Mode | 'shared';
  /** Human-readable place label for briefing. */
  placeLabel: string;
  /** How the cell was chosen. */
  source: 'windsor' | 'gps' | 'pin';
  /** GPS accuracy in metres when source is gps; otherwise null. */
  gpsAccuracy: number | null;
}

export const CELL_DEG = 0.02;

/** Stable cell id from quantized lat/lon (no raw GPS shared to peers). */
export function cellIdFromLatLon(lat: number, lon: number, cellDeg = CELL_DEG): string {
  const cell = GeoOrigin.cell(lat, lon, cellDeg);
  const qLat = cell.lat.toFixed(4);
  const qLon = cell.lon.toFixed(4);
  return `cell:${qLat}:${qLon}`;
}

export function placeLabelFor(
  lat: number,
  lon: number,
  source: BattlefieldSpec['source'],
): string {
  if (source === 'windsor' || (Math.abs(lat - WINDSOR.lat) < 1e-4 && Math.abs(lon - WINDSOR.lon) < 1e-4)) {
    return 'Windsor, Missouri';
  }
  if (source === 'gps') return `GPS cell ${lat.toFixed(3)}°, ${lon.toFixed(3)}°`;
  return `Pinned ${lat.toFixed(4)}, ${lon.toFixed(4)}`;
}

export function buildBattlefieldSpec(opts: {
  lat: number;
  lon: number;
  mode: Mode | 'shared';
  source: BattlefieldSpec['source'];
  gpsAccuracy?: number | null;
  stripPose?: { x: number; z: number; heading: number };
}): BattlefieldSpec {
  const windsor = Math.abs(opts.lat - WINDSOR.lat) < 1e-4
    && Math.abs(opts.lon - WINDSOR.lon) < 1e-4;
  const cell = windsor ? WINDSOR : GeoOrigin.cell(opts.lat, opts.lon, CELL_DEG);
  const source = windsor ? 'windsor' : opts.source;
  const seed = hashSeed(cell.lat, cell.lon);
  return {
    cellId: cellIdFromLatLon(cell.lat, cell.lon),
    origin: { lat: cell.lat, lon: cell.lon },
    radius: 8000,
    stripPose: opts.stripPose ?? { x: 0, z: 0, heading: 0 },
    seed,
    mode: opts.mode,
    placeLabel: placeLabelFor(cell.lat, cell.lon, source),
    source,
    gpsAccuracy: source === 'gps' ? (opts.gpsAccuracy ?? null) : null,
  };
}

function hashSeed(lat: number, lon: number): number {
  const s = `${lat.toFixed(4)}:${lon.toFixed(4)}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
