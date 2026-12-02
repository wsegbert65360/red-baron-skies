export const WINDSOR = { lat: 38.5322401, lon: -93.5221545 };

// The native game projects Windsor through Web Mercator and works in local
// metres. The browser uses the same projection so streamed imagery and
// elevation line up with the ground the physics flies over.

const EARTH_RADIUS = 6378137;
const DEG = Math.PI / 180;

function lonToMercatorX(lon: number): number {
  return EARTH_RADIUS * lon * DEG;
}

function latToMercatorY(lat: number): number {
  const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
  return EARTH_RADIUS * Math.log(Math.tan(Math.PI / 4 + (clamped * DEG) / 2));
}

/**
 * Local world frame: +x east, +z south, y up. The origin sits at the cell
 * centre. One world unit is one metre on the ground at the centre latitude.
 */
export class GeoOrigin {
  readonly lat: number;
  readonly lon: number;
  readonly mercX: number;
  readonly mercY: number;
  readonly scale: number;

  get isWindsor(): boolean {
    return this.lat === WINDSOR.lat && this.lon === WINDSOR.lon;
  }

  constructor(lat: number, lon: number) {
    this.lat = lat;
    this.lon = lon;
    this.mercX = lonToMercatorX(lon);
    this.mercY = latToMercatorY(lat);
    this.scale = Math.cos(lat * DEG);
  }

  /** Quantize to a playable cell so GPS jitter does not rebuild the world. */
  static cell(lat: number, lon: number, cellDeg = 0.02): { lat: number; lon: number } {
    const q = (v: number) => Math.round(v / cellDeg) * cellDeg;
    return { lat: q(lat), lon: q(lon) };
  }

  /** Mercator bounds for a square world-space rectangle. */
  mercatorBounds(cx: number, cz: number, size: number): { minX: number; minY: number; maxX: number; maxY: number } {
    const half = size / 2;
    return {
      minX: this.mercX + (cx - half) / this.scale,
      maxX: this.mercX + (cx + half) / this.scale,
      minY: this.mercY - (cz + half) / this.scale,
      maxY: this.mercY - (cz - half) / this.scale,
    };
  }
}
