// USGS 3DEP's exportImage endpoint returns an uncompressed, tiled GeoTIFF.
// This decodes the subset of TIFF needed for single-band elevation rasters:
// little/big endian, strips or tiles, 8/16/32-bit integer or 32-bit float.

export interface DecodedRaster {
  width: number;
  height: number;
  data: Float32Array;
}

interface TagValue {
  type: number;
  count: number;
  values: number[];
}

export function decodeTiff(buffer: ArrayBuffer): DecodedRaster {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 8) throw new Error('TIFF too short');
  const little = bytes[0] === 0x49 && bytes[1] === 0x49;
  const big = bytes[0] === 0x4d && bytes[1] === 0x4d;
  if (!little && !big) throw new Error('Not a TIFF');
  const u16 = (o: number) => (little ? view.getUint16(o, true) : view.getUint16(o, false));
  const u32 = (o: number) => (little ? view.getUint32(o, true) : view.getUint32(o, false));
  const i32 = (o: number) => (little ? view.getInt32(o, true) : view.getInt32(o, false));
  const f32 = (o: number) => (little ? view.getFloat32(o, true) : view.getFloat32(o, false));

  if (u16(2) !== 42) throw new Error('Unsupported TIFF version');
  const ifdOffset = u32(4);
  const count = u16(ifdOffset);
  const tags = new Map<number, TagValue>();

  for (let i = 0; i < count; i++) {
    const entry = ifdOffset + 2 + i * 12;
    const tag = u16(entry);
    const type = u16(entry + 2);
    const n = u32(entry + 4);
    const valueOffset = u32(entry + 8);
    const size = typeSize(type);
    const total = size * n;
    const values: number[] = [];
    const readAt = total <= 4 ? entry + 8 : valueOffset;
    for (let k = 0; k < n; k++) {
      const o = readAt + k * size;
      if (o + size > bytes.length) break;
      switch (type) {
        case 1: values.push(bytes[o]); break;
        case 2: values.push(bytes[o]); break;
        case 3: values.push(u16(o)); break;
        case 4: values.push(u32(o)); break;
        case 5: values.push(u32(o)); break;
        case 6: values.push(i32(o)); break;
        case 7: values.push(bytes[o]); break;
        case 8: values.push(u16(o)); break;
        case 9: values.push(i32(o)); break;
        case 11: values.push(f32(o)); break;
        case 12: values.push(f32(o)); break;
        default: values.push(0); break;
      }
    }
    tags.set(tag, { type, count: n, values });
  }

  const get = (tag: number, fallback = 0) => tags.get(tag)?.values[0] ?? fallback;
  const width = get(256);
  const height = get(257);
  if (!width || !height) throw new Error('TIFF missing dimensions');
  const bits = get(258, 8);
  const compression = get(259, 1);
  const samples = get(277, 1);
  const sampleFormat = get(339, 1);
  const planar = get(284, 1);
  if (planar !== 1) throw new Error('Planar TIFF not supported');
  if (compression !== 1 && compression !== 32773) throw new Error(`TIFF compression ${compression} not supported`);

  const out = new Float32Array(width * height);
  const sampleBytes = Math.max(1, Math.round(bits / 8));

  const tileWidth = get(322);
  const tileLength = get(323);
  const tileOffsets = tags.get(324)?.values;
  const tileCounts = tags.get(325)?.values;
  const stripOffsets = tags.get(273)?.values;
  const stripCounts = tags.get(279)?.values;
  const rowsPerStrip = get(278, height);

  const copyBlock = (offset: number, byteCount: number, bx: number, by: number, bw: number, bh: number) => {
    const raw = bytes.subarray(offset, offset + byteCount);
    let data: Uint8Array = raw;
    if (compression === 32773) data = decodePackBits(raw);
    const rowBytes = bw * samples * sampleBytes;
    const usableRows = Math.min(bh, height - by);
    const usableCols = Math.min(bw, width - bx);
    for (let y = 0; y < usableRows; y++) {
      const row = y * rowBytes;
      if (row + rowBytes > data.length) break;
      for (let x = 0; x < usableCols; x++) {
        const sampleIndex = row + x * samples * sampleBytes;
        if (sampleIndex + sampleBytes > data.length) break;
        out[(by + y) * width + (bx + x)] = readSampleFrom(data, sampleIndex);
      }
    }
  };

  const readSampleFrom = (data: Uint8Array, o: number): number => {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (bits === 8) return sampleFormat === 2 ? dv.getInt8(o) : data[o];
    if (bits === 16) return sampleFormat === 2 ? dv.getInt16(o, little) : dv.getUint16(o, little);
    if (bits === 32) return sampleFormat === 3 ? dv.getFloat32(o, little) : sampleFormat === 2 ? dv.getInt32(o, little) : dv.getUint32(o, little);
    return 0;
  };

  if (tileOffsets && tileWidth && tileLength) {
    const across = Math.ceil(width / tileWidth);
    const down = Math.ceil(height / tileLength);
    for (let ty = 0; ty < down; ty++) {
      for (let tx = 0; tx < across; tx++) {
        const i = ty * across + tx;
        const offset = tileOffsets[i];
        const byteCount = tileCounts?.[i] ?? tileWidth * tileLength * samples * sampleBytes;
        if (offset === undefined) continue;
        copyBlock(offset, byteCount, tx * tileWidth, ty * tileLength, tileWidth, tileLength);
      }
    }
  } else if (stripOffsets) {
    let row = 0;
    for (let i = 0; i < stripOffsets.length; i++) {
      const offset = stripOffsets[i];
      const byteCount = stripCounts?.[i] ?? width * rowsPerStrip * samples * sampleBytes;
      const rows = Math.min(rowsPerStrip, height - row);
      copyBlock(offset, byteCount, 0, row, width, rows);
      row += rows;
    }
  } else {
    throw new Error('TIFF has no strips or tiles');
  }

  // 3DEP's U16 export is already in metres.
  return { width, height, data: out };
}

function typeSize(type: number): number {
  switch (type) {
    case 1: case 2: case 6: case 7: return 1;
    case 3: case 8: return 2;
    case 4: case 9: case 11: case 12: return 4;
    case 5: case 10: return 8;
    default: return 1;
  }
}

function decodePackBits(src: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < src.length) {
    const n = src[i++] << 24 >> 24;
    if (n >= 0) {
      for (let k = 0; k <= n && i < src.length; k++) out.push(src[i++]);
    } else if (n !== -128) {
      const b = src[i++];
      for (let k = 0; k < -n + 1; k++) out.push(b);
    }
  }
  return new Uint8Array(out);
}
