import * as THREE from 'three';
import { cacheGetBlob, cachePut } from './cache';
import { Backoff } from './retry';
import type { GeoOrigin } from './geo';
import {
  allowNetworkFetch,
  imageryGutterPixels,
  proxiedTileUrl,
  recordSessionBytes,
} from './tile-budget';
import { tileCachePrefixForOrigin } from './tile-manifest';

/**
 * USGS "Imagery Only" basemap export: public-domain NAIP orthoimagery that
 * answers with `Access-Control-Allow-Origin: *`. The ImageServer endpoints
 * (imagery.nationalmap.gov, gis.apfo.usda.gov) send no CORS header at all — a
 * browser could not read a single pixel from them, so every overlay silently
 * kept its procedural fallback.
 */
const AERIAL_URL = 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/export';

export interface ImageryRect {
  cx: number;
  cz: number;
  size: number;
}

/**
 * One progressive aerial-imagery layer. It starts with a procedural field
 * texture so the ground is never a flat colour, then swaps in the USGS aerial
 * export as soon as the request lands. A failed request keeps the fallback and
 * backs off.
 */
export class ImageryLayer {
  readonly level: number;
  readonly size: number;
  /** Nominal high-quality request edge (px). */
  readonly pixels: number;
  texture: THREE.Texture;
  rect: ImageryRect;
  loading = false;

  private fallback: THREE.Texture;
  private origin: GeoOrigin;
  private backoff = new Backoff();
  private retryTimer = 0;
  private disposed = false;
  /** Effective NAIP size after quality / data-saver scale. */
  private fetchPixels: number;
  private allowFetch = true;
  private anisotropy = 8;
  /** Versioned per-cell IndexedDB prefix (tm{ver}:cellId). */
  private readonly cachePrefix: string;

  constructor(origin: GeoOrigin, level: number, size: number, pixels: number) {
    this.origin = origin;
    this.level = level;
    this.size = size;
    this.pixels = pixels;
    this.fetchPixels = pixels;
    this.rect = { cx: 0, cz: 0, size };
    this.fallback = proceduralTexture(level * 31 + 7);
    this.texture = this.fallback;
    this.cachePrefix = tileCachePrefixForOrigin(origin.lat, origin.lon);
  }

  /**
   * Bandwidth / quality budget. Disabling skips network; scale shrinks the
   * USGS exportImage size (cache key includes pixels).
   */
  setBudget(opts: { scale: number; enabled: boolean; anisotropy?: number }): void {
    const scaled = Math.max(256, Math.round(this.pixels * THREE.MathUtils.clamp(opts.scale, 0.35, 1)));
    this.fetchPixels = Math.max(256, Math.round(scaled / 64) * 64);
    this.allowFetch = opts.enabled;
    if (opts.anisotropy != null) {
      this.anisotropy = opts.anisotropy;
      this.texture.anisotropy = opts.anisotropy;
    }
  }

  /** Move the layer centre, snapped so panning reuses requests. */
  setCentre(cx: number, cz: number): void {
    const snap = this.size / 4;
    this.rect = {
      cx: Math.round(cx / snap) * snap,
      cz: Math.round(cz / snap) * snap,
      size: this.size,
    };
  }

  /** Load (or reload) the layer at its current centre. */
  async load(): Promise<void> {
    if (this.disposed || this.loading || !this.allowFetch || !this.backoff.ready) return;
    const { cx, cz, size } = this.rect;
    const px = this.fetchPixels;
    const gutter = imageryGutterPixels(px);
    const totalPx = px + gutter * 2;
    const key = `${this.cachePrefix}:naip:${this.level}:${cx.toFixed(1)}:${cz.toFixed(1)}:${px}:g${gutter}`;
    this.loading = true;
    try {
      let blob = await cacheGetBlob(key);
      if (!blob) {
        // Soft session cap: keep overview; skip finer LODs when over budget.
        if (!allowNetworkFetch(this.level, px * px * 0.35)) {
          if (!this.retryTimer) {
            this.retryTimer = window.setTimeout(() => {
              this.retryTimer = 0;
              void this.load();
            }, 12_000);
          }
          return;
        }
        // Expand mercator bbox by the same gutter fraction as Bevy aerial tiles
        // so JPEG edge artefacts sit outside the mesh UV interior.
        const expand = size * (gutter / px);
        const b = this.origin.mercatorBounds(cx, cz, size + expand * 2);
        const raw = `${AERIAL_URL}?bbox=${b.minX},${b.minY},${b.maxX},${b.maxY}` +
          `&bboxSR=3857&imageSR=3857&size=${totalPx},${totalPx}` +
          `&format=jpg&interpolation=RSP_BilinearInterpolation&f=image`;
        const url = proxiedTileUrl(raw);
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 22000);
        let response: Response;
        try {
          response = await fetch(url, { signal: controller.signal, mode: 'cors' });
        } finally {
          window.clearTimeout(timer);
        }
        if (!response.ok) throw new Error(`aerial ${response.status}`);
        const type = response.headers.get('content-type') ?? '';
        if (!type.includes('image')) throw new Error('aerial returned no image');
        blob = await response.blob();
        if (blob.size < 1200) throw new Error('aerial image too small');
        recordSessionBytes(blob.size);
        await cachePut(key, blob);
      }
      const bitmap = await createImageBitmap(blob);
      if (this.disposed || cx !== this.rect.cx || cz !== this.rect.cz) {
        bitmap.close();
        if (!this.disposed) queueMicrotask(() => void this.load());
        return;
      }
      const texture = new THREE.Texture(bitmap);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.flipY = false;
      texture.wrapS = THREE.ClampToEdgeWrapping;
      texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.magFilter = THREE.LinearFilter;
      texture.anisotropy = this.anisotropy;
      // Crop gutter so mesh UVs 0…1 map to the interior footprint.
      const u = gutter / totalPx;
      const s = px / totalPx;
      texture.offset.set(u, u);
      texture.repeat.set(s, s);
      texture.generateMipmaps = true;
      texture.needsUpdate = true;
      const old = this.texture;
      this.texture = texture;
      if (old !== this.fallback) {
        old.dispose();
        (old.image as ImageBitmap).close();
      }
      this.backoff.reset();
    } catch {
      if (this.disposed) return;
      const wait = this.backoff.fail();
      if (!this.retryTimer) {
        this.retryTimer = window.setTimeout(() => {
          this.retryTimer = 0;
          void this.load();
        }, wait);
      }
    } finally {
      this.loading = false;
    }
  }
  dispose(): void {
    this.disposed = true;
    window.clearTimeout(this.retryTimer);
    if (this.texture !== this.fallback) {
      this.texture.dispose();
      (this.texture.image as ImageBitmap).close();
    }
    this.fallback.dispose();
  }

}

function proceduralTexture(seed: number): THREE.Texture {
  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const rand = mulberry32(seed);
  const palette = [
    '#6f7a4a', '#7d8552', '#8a8f5b', '#59683f', '#9a9560',
    '#6a7345', '#848b55', '#7f7c4e', '#616b40', '#a09a68',
  ];
  ctx.fillStyle = palette[0];
  ctx.fillRect(0, 0, size, size);
  // Patchwork fields with hedgerows and a few darker woodlots.
  for (let i = 0; i < 130; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const w = 18 + rand() * 90;
    const h = 14 + rand() * 70;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate((rand() - 0.5) * 0.55);
    ctx.fillStyle = palette[Math.floor(rand() * palette.length)];
    ctx.fillRect(-w / 2, -h / 2, w, h);
    ctx.strokeStyle = 'rgba(42, 54, 32, 0.55)';
    ctx.lineWidth = 1 + rand() * 2;
    ctx.strokeRect(-w / 2, -h / 2, w, h);
    ctx.restore();
  }
  for (let i = 0; i < 26; i++) {
    const x = rand() * size;
    const y = rand() * size;
    const r = 8 + rand() * 30;
    ctx.fillStyle = 'rgba(40, 62, 34, 0.55)';
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  // A faint road grid.
  ctx.strokeStyle = 'rgba(180, 172, 132, 0.28)';
  ctx.lineWidth = 2;
  for (let i = 0; i < 4; i++) {
    ctx.beginPath();
    ctx.moveTo(rand() * size, 0);
    ctx.lineTo(rand() * size, size);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(0, rand() * size);
    ctx.lineTo(size, rand() * size);
    ctx.stroke();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.flipY = false;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
