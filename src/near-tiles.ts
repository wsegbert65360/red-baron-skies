import * as THREE from 'three';
import type { Battlefield } from './terrain';
import { layerMask, setLayerMask, type LayerMask } from './layer-mask';
import { cacheGetBlob, cachePut } from './cache';
import {
  allowNetworkFetch,
  imageryGutterPixels,
  proxiedTileUrl,
  recordSessionBytes,
} from './tile-budget';
import { tileCachePrefixForOrigin } from './tile-manifest';

/**
 * The native game streams 500 m aerial squares around the aircraft and keeps the
 * coarse sheets for everything else. The browser does the same: the bundled
 * JPG/DM sheets are the light map, and these tiles arrive over the network while
 * you fly (IndexedDB keeps them for the next sortie), so the ground sharpens as
 * you get somewhere rather than costing the bundle anything up front.
 */
const TILE_SIZE = 500;
const TILE_SEGMENTS = 64;
/** Pull a block's tiles in when the aircraft is this close (m to its square). */
const LOAD_REACH = 1400;
/** Release them again once the aircraft is this far away. */
const KEEP_REACH = 4200;
/** Wait this long before retrying a block that failed to download. */
const RETRY_MS = 20_000;

interface TileSource {
  /** Cache namespace, so the two services never collide. */
  name: string;
  exportUrl: string;
  /** Requested edge in px for a 500 m square. */
  pixels: number;
}

/** Missouri 2023–24 six-inch, the layer the native build ships as state-tiles. */
const STATE: TileSource = {
  name: 'state',
  exportUrl:
    'https://stateimagery.msdis.missouri.edu/arcgis/rest/services/Missouri_6inch_Statewide_2023_2024_Dynamic/ImageServer/exportImage',
  pixels: 2048, // 0.24 m/px
};

/**
 * Public domain, national coverage: keeps the layer alive if the state is down.
 * The USGS ImageryOnly basemap export is open to CORS; the `USGSNAIPImagery`
 * ImageServer sends no CORS header, so a browser fallback through it could
 * never load a tile.
 */
const NAIP: TileSource = {
  name: 'naip',
  exportUrl: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/export',
  pixels: 1024, // 0.49 m/px, about 1:1 with the source
};

/**
 * Sharpest first. The state ImageServer answers CORS directly, so the good layer
 * needs no relay; NAIP covers the case where it is unreachable. Whichever source
 * delivered the last tile is tried first next time, and `VITE_TILE_PROXY` still
 * routes either one through a ToS-aware relay when a deployment needs that.
 */
const SOURCES: TileSource[] = [STATE, NAIP];

interface BlockSpec {
  /** Block rectangle centre and half sizes; only two contiguous blocks ship. */
  cx: number;
  cz: number;
  halfX: number;
  halfZ: number;
  tiles: Array<[number, number]>;
}

/**
 * Tile (i, j) covers [i·500, (i+1)·500] × [j·500, (j+1)·500], the same indices
 * and origin the native game uses in `crates/game/src/aerial.rs`. One block is
 * downtown, the other carries the grass strip at (1145, -1186).
 */
const BLOCKS: BlockSpec[] = [
  // Downtown: 2 × 2 tiles, x and z in [-500, 500].
  { cx: 0, cz: 0, halfX: 500, halfZ: 500, tiles: [[-1, -1], [0, -1], [-1, 0], [0, 0]] },
  // The grass strip block: 3 tiles east (x 500…2000) by 4 south (z -2500…-500).
  {
    cx: 1250,
    cz: -1500,
    halfX: 750,
    halfZ: 1000,
    tiles: [1, 2, 3].flatMap((i) => [-5, -4, -3, -2].map((j): [number, number] => [i, j])),
  },
];

interface Block {
  spec: BlockSpec;
  meshes: THREE.Mesh[];
  loading: boolean;
  /** Every tile of the block is on the GPU: the only thing that shows it. */
  ready: boolean;
  /** `performance.now()` before which a failed block is not retried. */
  retryAt: number;
}

/** Tile textures are uploaded straight from their decoded bitmap; free both. */
function disposeTileMap(map: THREE.Texture | null): void {
  if (!map) return;
  (map.image as ImageBitmap | undefined)?.close?.();
  map.dispose();
}

/** Drop a tile's texture and bitmap, ready for a reload. */
function clearTileMap(material: THREE.MeshStandardMaterial): void {
  disposeTileMap(material.map);
  material.map = null;
  material.needsUpdate = true;
}

export class NearTiles {
  readonly group = new THREE.Group();
  /** One mask per block, wired into every layer underneath (see `maskBelow`). */
  readonly masks: LayerMask[];
  private readonly blocks: Block[];
  private readonly battlefield: Battlefield;
  private readonly cachePrefix: string;
  private enabled = true;
  private disposed = false;
  /** Index into `SOURCES` of the last service that actually delivered a tile. */
  private sourceIndex = 0;

  constructor(battlefield: Battlefield) {
    this.battlefield = battlefield;
    this.group.name = 'near-tiles';
    this.cachePrefix = tileCachePrefixForOrigin(
      battlefield.origin.lat,
      battlefield.origin.lon,
    );
    this.blocks = BLOCKS.map((spec) => {
      const meshes = spec.tiles.map(([i, j]) => this.buildTile(i, j));
      for (const mesh of meshes) this.group.add(mesh);
      return { spec, meshes, loading: false, ready: false, retryAt: 0 };
    });
    this.masks = this.blocks.map(() => layerMask());
  }

  /** Quality budget: low tiers leave the tiles out and keep the streamed sheets. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  update(fx: number, fz: number): void {
    if (this.disposed) return;
    const now = performance.now();
    for (let index = 0; index < this.blocks.length; index++) {
      const block = this.blocks[index];
      const { cx, cz, halfX, halfZ } = block.spec;
      const distance = Math.hypot(
        Math.max(0, Math.abs(fx - cx) - halfX),
        Math.max(0, Math.abs(fz - cz) - halfZ),
      );
      // A tier that hides the tiles must not spend bandwidth on them.
      const wanted = this.enabled && distance <= LOAD_REACH;
      if (wanted && !block.loading && !block.ready && now >= block.retryAt) {
        void this.loadBlock(block);
      } else if (distance > KEEP_REACH && block.ready) {
        this.release(block);
      }
      // This loop is the only place that shows a block or cuts its hole, and both
      // come from one value: the ground is either all tiles or all sheets below,
      // never a hidden tile mesh with the sheets punched out from under it.
      const on = this.enabled && block.ready;
      for (const mesh of block.meshes) mesh.visible = on;
      setLayerMask(this.masks[index], on, cx, cz, halfX, halfZ);
    }
  }

  dispose(): void {
    this.disposed = true;
    // A load in flight sees `disposed` after its next await and bails out.
    for (const block of this.blocks) this.release(block);
  }

  /**
   * Snap each block's outer perimeter onto the surface underneath it. Blocks are
   * cut out of the coarser layers, which sample the same field on a 12.8 m or
   * 15.6 m grid, so their edge can stand up to 1.4 m above the tiles: they would
   * hinge on a crease line wherever you cross the block. Borders meet the coarse
   * sheet exactly; the tile's first row blends from there back to the true
   * ground over one 7.8 m cell.
   */
  stitchPerimeter(parent: (x: number, z: number) => number): void {
    if (this.disposed) return;
    for (const block of this.blocks) {
      const { cx, cz, halfX, halfZ } = block.spec;
      for (const mesh of block.meshes) {
        const positions = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
        let changed = false;
        for (let index = 0; index < positions.count; index++) {
          const x = positions.getX(index);
          const z = positions.getZ(index);
          const outer = Math.abs(x - (cx - halfX)) < 0.05 || Math.abs(x - (cx + halfX)) < 0.05
            || Math.abs(z - (cz - halfZ)) < 0.05 || Math.abs(z - (cz + halfZ)) < 0.05;
          if (!outer) continue;
          const y = parent(x, z);
          if (y !== positions.getY(index)) {
            positions.setY(index, y);
            changed = true;
          }
        }
        if (!changed) continue;
        positions.needsUpdate = true;
        mesh.geometry.computeVertexNormals();
        mesh.geometry.computeBoundingSphere();
      }
    }
  }

  /**
   * Tiles arrive one at a time per block: a sortie should not burst the export
   * API. Only started for a block that is neither loading nor ready.
   */
  private async loadBlock(block: Block): Promise<void> {
    block.loading = true;
    let arrived = 0;
    try {
      for (let index = 0; index < block.meshes.length; index++) {
        // Aborted by a dispose or by the quality tier dropping the layer.
        if (this.disposed || !this.enabled) return;
        const [i, j] = block.spec.tiles[index];
        const mesh = block.meshes[index];
        const texture = await this.fetchTile(i, j);
        if (this.disposed) {
          disposeTileMap(texture);
          return;
        }
        if (!texture) continue;
        const material = mesh.material as THREE.MeshStandardMaterial;
        clearTileMap(material);
        material.map = texture;
        material.needsUpdate = true;
        arrived += 1;
      }
    } finally {
      block.loading = false;
      block.ready = arrived === block.meshes.length;
      // Only a real failure backs off; an aborted tier resumes when it is turned
      // back on.
      if (!block.ready) block.retryAt = this.enabled ? performance.now() + RETRY_MS : 0;
    }
  }

  /** Try the service that delivered last time first, then the other one. */
  private async fetchTile(i: number, j: number): Promise<THREE.Texture | null> {
    const first = this.sourceIndex;
    for (let step = 0; step < SOURCES.length; step++) {
      const index = (first + step) % SOURCES.length;
      const texture = await this.fetchFrom(i, j, SOURCES[index]);
      if (this.disposed) {
        disposeTileMap(texture);
        return null;
      }
      if (texture) {
        this.sourceIndex = index;
        return texture;
      }
    }
    return null;
  }

  private async fetchFrom(i: number, j: number, source: TileSource): Promise<THREE.Texture | null> {
    const px = source.pixels;
    const gutter = imageryGutterPixels(px);
    const total = px + gutter * 2;
    const key = `${this.cachePrefix}:near:${source.name}:${i}:${j}:${px}`;
    try {
      let blob = await cacheGetBlob(key);
      if (!blob) {
        // Treat near tiles like the finest streamed LOD for the session budget.
        if (!allowNetworkFetch(3, total * total * 0.35)) return null;
        const origin = this.battlefield.origin;
        const expand = TILE_SIZE * (gutter / px);
        const bounds = origin.mercatorBounds((i + 0.5) * TILE_SIZE, (j + 0.5) * TILE_SIZE,
          TILE_SIZE + expand * 2);
        const raw = `${source.exportUrl}?bbox=${bounds.minX},${bounds.minY},${bounds.maxX},${bounds.maxY}`
          + `&bboxSR=3857&imageSR=3857&size=${total},${total}`
          + `&format=jpg&interpolation=RSP_BilinearInterpolation&f=image`;
        // A hung request must not keep this block loading forever.
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 22000);
        let response: Response;
        try {
          response = await fetch(proxiedTileUrl(raw), { signal: controller.signal, mode: 'cors' });
        } finally {
          window.clearTimeout(timer);
        }
        if (!response.ok) throw new Error(`tile ${response.status}`);
        const type = response.headers.get('content-type') ?? '';
        if (!type.includes('image')) throw new Error('tile returned no image');
        blob = await response.blob();
        if (blob.size < 1200) throw new Error('tile image too small');
        recordSessionBytes(blob.size);
        await cachePut(key, blob);
      }
      const bitmap = await createImageBitmap(blob);
      if (this.disposed) {
        bitmap.close();
        return null;
      }
      const texture = new THREE.Texture(bitmap);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.flipY = false; // v = 0 is north, as in the static Windsor sheets
      texture.wrapS = THREE.ClampToEdgeWrapping;
      texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.magFilter = THREE.LinearFilter;
      // Grazing angles are the whole point of this layer: fly-by wire the mip
      // chain like the native sampler's anisotropy_clamp 8.
      texture.anisotropy = 8;
      // Crop the gutter so the mesh's 0…1 UVs map to the tile footprint.
      const edge = gutter / total;
      texture.offset.set(edge, edge);
      texture.repeat.set(px / total, px / total);
      texture.needsUpdate = true;
      return texture;
    } catch {
      return null;
    }
  }

  /** Free a block's textures so it can stream again; `update` hides it this frame. */
  private release(block: Block): void {
    block.ready = false;
    block.retryAt = 0;
    for (const mesh of block.meshes) {
      clearTileMap(mesh.material as THREE.MeshStandardMaterial);
    }
  }

  /** One mesh per 500 m square, sampled from the shared height field. */
  private buildTile(i: number, j: number): THREE.Mesh {
    const cx = (i + 0.5) * TILE_SIZE;
    const cz = (j + 0.5) * TILE_SIZE;
    const step = TILE_SIZE / TILE_SEGMENTS;
    const count = (TILE_SEGMENTS + 1) ** 2;
    const positions = new Float32Array(count * 3);
    const uvs = new Float32Array(count * 2);
    const indices: number[] = [];
    let p = 0;
    for (let row = 0; row <= TILE_SEGMENTS; row++) {
      for (let col = 0; col <= TILE_SEGMENTS; col++) {
        const x = cx - TILE_SIZE / 2 + col * step;
        const z = cz - TILE_SIZE / 2 + row * step;
        positions[p * 3] = x;
        positions[p * 3 + 1] = this.battlefield.heightAt(x, z);
        positions[p * 3 + 2] = z;
        uvs[p * 2] = col / TILE_SEGMENTS;
        uvs[p * 2 + 1] = row / TILE_SEGMENTS;
        p += 1;
      }
    }
    const row = TILE_SEGMENTS + 1;
    for (let j2 = 0; j2 < TILE_SEGMENTS; j2++) {
      for (let i2 = 0; i2 < TILE_SEGMENTS; i2++) {
        const a = j2 * row + i2;
        const c = a + row;
        indices.push(a, c, a + 1, a + 1, c, c + 1);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    const material = new THREE.MeshStandardMaterial({
      roughness: 0.92,
      metalness: 0,
      envMapIntensity: 0.35,
      polygonOffset: true,
      polygonOffsetFactor: -10,
      polygonOffsetUnits: -10,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `near-tile-${i}_${j}`;
    mesh.receiveShadow = true;
    mesh.visible = false;
    return mesh;
  }
}
