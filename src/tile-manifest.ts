/**
 * Shared-cell terrain contract: every client in a cellId must use the same
 * origin quantization, DEM/imagery schema, and strip rule so hills and the
 * grass field line up for dogfights.
 *
 * Bump TILE_MANIFEST_VERSION when elev grids, imagery footprints, or strip
 * placement rules change — IndexedDB keys include the version.
 */

/** Cache + sortie gate version. Bump when tile schema or strip rule changes. */
export const TILE_MANIFEST_VERSION = '1';

/** Decision for Phase 2: one shared strip per cell (meet over the field). */
export type StripRule = 'shared';

export const STRIP_RULE: StripRule = 'shared';

export interface TileManifest {
  version: typeof TILE_MANIFEST_VERSION;
  stripRule: StripRule;
  /** DEM nested footprints (metres / sample count) — keep in sync with elevation.ts. */
  elev: ReadonlyArray<{ size: number; n: number }>;
  /** Imagery overview / mid / detail sizes (metres) — keep in sync with terrain.ts. */
  imagerySizes: readonly [number, number, number];
  /** Soft LOD0 wait before sortie abort (GPS / streamed cells). */
  lod0TimeoutMs: number;
}

export const TILE_MANIFEST: TileManifest = {
  version: TILE_MANIFEST_VERSION,
  stripRule: STRIP_RULE,
  elev: [
    { size: 16384, n: 161 },
    { size: 4096, n: 257 },
    { size: 1024, n: 257 },
    { size: 512, n: 257 },
  ],
  imagerySizes: [16384, 4096, 1024],
  lod0TimeoutMs: 12_000,
};

/** IndexedDB key prefix scoped to cell + manifest version. */
export function tileCachePrefix(cellId: string): string {
  return `tm${TILE_MANIFEST_VERSION}:${cellId}`;
}

/**
 * Derive cache prefix from a quantized cell origin.
 * Uses the same lat/lon formatting as cellIdFromLatLon (no import cycle).
 */
export function tileCachePrefixForOrigin(lat: number, lon: number): string {
  const qLat = lat.toFixed(4);
  const qLon = lon.toFixed(4);
  return tileCachePrefix(`cell:${qLat}:${qLon}`);
}
