// png-squeeze-01-run-20261127: squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Node 22, stdlib only. Deterministic: fixed candidate set, no clock,
// no randomness, no reads outside /bot /input /output /tmp.
//
// Strategy per image:
//  - decode the stored PNG to RGBA (own decoder, all accepted colour types);
//  - colour-type reduction: palette (<=256 unique RGBA colours, PLTE + trimmed
//    tRNS), grey (R=G=B, alpha all 255), grey+alpha (R=G=B), RGB (alpha all 255),
//    else RGBA. Grey images that are also palette-able try both forms, and
//    palette images are also tried with the palette sorted by colour value, so
//    neighbouring indices hold similar colours and the Sub filter compresses
//    better.
//  - filter search: per-row adaptive minsum, plus fixed Paeth / Sub / Up /
//    Average / None. Every (variant, filter) pair is screened once at zlib
//    level 9 with the filtered strategy; the best 3 are re-deflated at level 9
//    default, level 9 default with memLevel 9, and level 9 RLE.
//  - keep the smallest complete PNG file. Fixed candidate count, never a clock.
import { inflateSync, deflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC-32 (PNG) ----------
const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------- PNG chunk assembly ----------
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks: [string, Uint8Array][]): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------- PNG decoder (to RGBA) ----------
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) {
    throw new Error('not a PNG');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header: { width: number; height: number; colourType: number } | null = null;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('truncated chunk');
    const len = view.getUint32(at);
    if (at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) {
      throw new Error(type + ' CRC mismatch');
    }
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), colourType: data[9] };
      if (data[8] !== 8 || !(header.colourType in CHANNELS)) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unsupported chunk ' + type);
    }
  }
  if (!header || idat.length === 0) throw new Error('missing IHDR/IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), {
    maxOutputLength: expected + 1,
  });
  if (raw.length !== expected) throw new Error('inflated size mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
      }
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
      }
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] =
          raw[src + i] +
          (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] =
        ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------- Filters ----------
// Fixed filter `type` (0..4) over all rows.
function filterFixed(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  type: number,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const o = y * (stride + 1);
    raw[o] = type;
    const out = raw.subarray(o + 1, o + 1 + stride);
    if (type === 0) {
      out.set(cur);
    } else if (type === 1) {
      for (let i = 0; i < stride; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
    } else if (type === 2) {
      for (let i = 0; i < stride; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
    } else if (type === 3) {
      for (let i = 0; i < stride; i++) {
        out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
      }
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev === null ? 0 : prev[i];
        const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
        out[i] = cur[i] - paeth(a, b, c);
      }
    }
  }
  return raw;
}

// Per-row adaptive filter: each row takes the filter type whose filtered bytes
// have the least sum of absolute signed values; lowest type wins ties. The five
// filtered rows are computed in one fused pass per row.
function filterAdaptive(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const t0 = new Uint8Array(stride);
  const t1 = new Uint8Array(stride);
  const t2 = new Uint8Array(stride);
  const t3 = new Uint8Array(stride);
  const t4 = new Uint8Array(stride);
  const trials = [t0, t1, t2, t3, t4];
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let s4 = 0;
    for (let i = 0; i < stride; i++) {
      const c = cur[i];
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const cc = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      const v0 = c;
      const v1 = (c - a) & 0xff;
      const v2 = (c - b) & 0xff;
      const v3 = (c - ((a + b) >> 1)) & 0xff;
      const v4 = (c - paeth(a, b, cc)) & 0xff;
      t0[i] = v0;
      t1[i] = v1;
      t2[i] = v2;
      t3[i] = v3;
      t4[i] = v4;
      s0 += v0 < 128 ? v0 : 256 - v0;
      s1 += v1 < 128 ? v1 : 256 - v1;
      s2 += v2 < 128 ? v2 : 256 - v2;
      s3 += v3 < 128 ? v3 : 256 - v3;
      s4 += v4 < 128 ? v4 : 256 - v4;
    }
    let best = 0;
    let bestSum = s0;
    if (s1 < bestSum) {
      best = 1;
      bestSum = s1;
    }
    if (s2 < bestSum) {
      best = 2;
      bestSum = s2;
    }
    if (s3 < bestSum) {
      best = 3;
      bestSum = s3;
    }
    if (s4 < bestSum) {
      best = 4;
      bestSum = s4;
    }
    const o = y * (stride + 1);
    raw[o] = best;
    raw.set(trials[best], o + 1);
  }
  return raw;
}

// ---------- Colour-type reduction ----------
interface Reduced {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
}

interface Analysis {
  grey: boolean;
  alphaAll255: boolean;
  colours: number[];
  index: Map<number, number>;
}

function analyse(rgba: Uint8Array, n: number): Analysis {
  let grey = true;
  let alphaAll255 = true;
  const index = new Map<number, number>();
  const colours: number[] = [];
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) alphaAll255 = false;
    if (colours.length <= 256) {
      const key = (r << 24) | (g << 16) | (b << 8) | a;
      if (!index.has(key)) {
        index.set(key, colours.length);
        colours.push(key);
      }
    }
  }
  return { grey, alphaAll255, colours, index };
}

// All reduced variants worth trying for this image. Palette-able images get
// both palette orderings; grey images also get the grey / grey+alpha form
// (same 1-2 bytes/px but no PLTE and smoother sample values).
function buildVariants(rgba: Uint8Array, width: number, height: number): Reduced[] {
  const n = width * height;
  const a = analyse(rgba, n);
  const variants: Reduced[] = [];
  const paletteable = a.colours.length <= 256;
  if (paletteable) {
    variants.push(buildPalette(rgba, n, a.colours, a.index, false));
    variants.push(buildPalette(rgba, n, a.colours, a.index, true));
  }
  if (a.grey && a.alphaAll255) {
    const samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) samples[i] = rgba[d];
    variants.push({ colourType: 0, bpp: 1, samples, plte: null, trns: null });
  } else if (a.grey) {
    const samples = new Uint8Array(n * 2);
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 3];
    }
    variants.push({ colourType: 4, bpp: 2, samples, plte: null, trns: null });
  }
  if (!paletteable && !a.grey) {
    if (a.alphaAll255) {
      const samples = new Uint8Array(n * 3);
      for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
        samples[s] = rgba[d];
        samples[s + 1] = rgba[d + 1];
        samples[s + 2] = rgba[d + 2];
      }
      variants.push({ colourType: 2, bpp: 3, samples, plte: null, trns: null });
    } else {
      variants.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null });
    }
  }
  return variants;
}

// Build a palette encoding. `sorted` orders the palette by RGBA value so that
// neighbouring indices hold similar colours (helps the Sub filter); otherwise
// first-occurrence order is used.
function buildPalette(
  rgba: Uint8Array,
  n: number,
  colours: number[],
  index: Map<number, number>,
  sorted: boolean,
): Reduced {
  let order = colours;
  let remap: Map<number, number> | null = null;
  if (sorted) {
    order = [...colours].sort((x, y) => (x >>> 0) - (y >>> 0));
    remap = new Map<number, number>();
    for (let e = 0; e < order.length; e++) remap.set(order[e], e);
  }
  const entries = order.length;
  const plte = new Uint8Array(entries * 3);
  const alpha = new Uint8Array(entries);
  for (let e = 0; e < entries; e++) {
    const key = order[e];
    plte[e * 3] = (key >>> 24) & 0xff;
    plte[e * 3 + 1] = (key >>> 16) & 0xff;
    plte[e * 3 + 2] = (key >>> 8) & 0xff;
    alpha[e] = key & 0xff;
  }
  // tRNS: trim trailing opaque entries (entries past it are opaque).
  let trnsLen = entries;
  while (trnsLen > 0 && alpha[trnsLen - 1] === 255) trnsLen--;
  const trns = trnsLen > 0 ? alpha.subarray(0, trnsLen) : null;
  const samples = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
    const e = remap !== null ? remap.get(key) : index.get(key);
    if (e === undefined) throw new Error('colour missing from palette');
    samples[i] = e;
  }
  return { colourType: 3, bpp: 1, samples, plte, trns };
}

// ---------- Encode one image, keep the smallest of a fixed candidate set ----------
// Stage 1: every (variant, filter) pair deflated once at level 9 / filtered
// strategy; the best 3 go to stage 2. Stage 2: those 3 re-deflated at level 9
// default strategy, level 9 default with memLevel 9, and level 9 RLE strategy.
// Fixed candidate count, never a clock.
type FilterSpec = 'adaptive' | 0 | 1 | 2 | 3 | 4;
const FILTER_SPECS: FilterSpec[] = ['adaptive', 4, 1, 2, 3, 0];
const STAGE2_ZLIB: { level: number; strategy: number; memLevel?: number }[] = [
  { level: 9, strategy: 0 },
  { level: 9, strategy: 0, memLevel: 9 },
  { level: 9, strategy: 3 },
];

function filterSamples(
  samples: Uint8Array,
  width: number,
  height: number,
  bpp: number,
  spec: FilterSpec,
): Uint8Array {
  return spec === 'adaptive'
    ? filterAdaptive(samples, width, height, bpp)
    : filterFixed(samples, width, height, bpp, spec);
}

function assemble(v: Reduced, width: number, height: number, comp: Uint8Array): Uint8Array {
  const chunks: [string, Uint8Array][] = [['IHDR', ihdrOf(width, height, v.colourType)]];
  if (v.plte !== null) chunks.push(['PLTE', v.plte]);
  if (v.trns !== null) chunks.push(['tRNS', v.trns]);
  chunks.push(['IDAT', comp]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function encodePng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const variants = buildVariants(rgba, width, height);
  // Overhead bytes of the complete file beyond the IDAT payload.
  const overhead = (v: Reduced): number =>
    57 +
    (v.plte !== null ? 12 + v.plte.length : 0) +
    (v.trns !== null ? 12 + v.trns.length : 0);
  // Stage 1.
  const ranked: { variant: Reduced; raw: Uint8Array; size: number }[] = [];
  for (const v of variants) {
    for (const spec of FILTER_SPECS) {
      const raw = filterSamples(v.samples, width, height, v.bpp, spec);
      const comp = new Uint8Array(deflateSync(raw, { level: 9, strategy: 1 }));
      ranked.push({ variant: v, raw, size: overhead(v) + comp.length });
    }
  }
  ranked.sort((x, y) => x.size - y.size);
  // Stage 2: best 3 (stage-1 result included via its own size).
  let best: Uint8Array | null = null;
  let bestSize = Infinity;
  const top = ranked.slice(0, 3);
  for (const cand of top) {
    const stage1 = new Uint8Array(deflateSync(cand.raw, { level: 9, strategy: 1 }));
    if (overhead(cand.variant) + stage1.length < bestSize) {
      bestSize = overhead(cand.variant) + stage1.length;
      best = assemble(cand.variant, width, height, stage1);
    }
    for (const z of STAGE2_ZLIB) {
      const comp = new Uint8Array(
        deflateSync(cand.raw, {
          level: z.level,
          strategy: z.strategy,
          ...(z.memLevel !== undefined ? { memLevel: z.memLevel } : {}),
        }),
      );
      if (overhead(cand.variant) + comp.length < bestSize) {
        bestSize = overhead(cand.variant) + comp.length;
        best = assemble(cand.variant, width, height, comp);
      }
    }
  }
  if (best === null) throw new Error('no candidate encoded');
  return best;
}

function processImage(id: string): void {
  const { width, height, rgba } = decodePng(
    new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png'))),
  );
  const png = encodePng(rgba, width, height);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  processImage(id);
}
