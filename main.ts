// png-squeeze: re-encode each input screenshot as the smallest lossless PNG.
//
// Reads /input/<id>/image.png (RGBA, 8 bits a channel) and writes
// /output/<id>/image.png holding exactly the same pixels. Three ideas do the
// work. First, drop to a cheaper colour type whenever the pixels allow it:
// palette when the image holds at most 256 colours, grey (with a tRNS key or
// an alpha channel) when every pixel is grey, RGB when nothing is
// transparent. Second, filter each row well: several row-filtering
// strategies are tried — a minimum-sum-of-absolute-differences choice, a
// per-row entropy choice, fixed Paeth, fixed Up, and (for one-byte pixels) a
// greedy choice scored by really deflating the rows around it — and the
// winner is picked by the size of its actual deflated stream, not by the
// heuristic that produced it. Third, zlib at level 9 finishes the job.
// Every decision is a pure function of the pixel data, so two runs write
// identical bytes.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync, constants as Z } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------------------
// CRC-32 (PNG flavour) and chunk assembly
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// ---------------------------------------------------------------------------
// PNG decoding: enough of the format to read the stored input files (and any
// ordinary 8-bit non-interlaced PNG) into a flat RGBA buffer.
// ---------------------------------------------------------------------------

const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  let pos = 8; // signature
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette = null;
  let trns = null;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colourType = data[9];
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }
  const channels = CHANNELS[colourType];
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const recon = new Uint8Array(height * stride);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++];
      const left = x >= channels ? recon[rowOff + x - channels] : 0;
      const up = y > 0 ? recon[upOff + x] : 0;
      const upLeft = y > 0 && x >= channels ? recon[upOff + x - channels] : 0;
      let out;
      if (filter === 0) out = v;
      else if (filter === 1) out = v + left;
      else if (filter === 2) out = v + up;
      else if (filter === 3) out = v + ((left + up) >> 1);
      else out = v + paeth(left, up, upLeft);
      recon[rowOff + x] = out & 0xff;
    }
  }
  // Expand whatever we got to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(recon);
  } else if (colourType === 2) {
    for (let s = 0, d = 0; d < rgba.length; s += 3, d += 4) {
      rgba[d] = recon[s];
      rgba[d + 1] = recon[s + 1];
      rgba[d + 2] = recon[s + 2];
      rgba[d + 3] = 255;
    }
    if (trns && trns.length >= 6) {
      const tr = trns.readUInt16BE(0);
      const tg = trns.readUInt16BE(2);
      const tb = trns.readUInt16BE(4);
      for (let d = 0; d < rgba.length; d += 4) {
        if (rgba[d] === tr && rgba[d + 1] === tg && rgba[d + 2] === tb) rgba[d + 3] = 0;
      }
    }
  } else if (colourType === 0) {
    const key = trns && trns.length >= 2 ? trns.readUInt16BE(0) : -1;
    for (let s = 0, d = 0; d < rgba.length; s++, d += 4) {
      const g = recon[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let s = 0, d = 0; d < rgba.length; s += 2, d += 4) {
      const g = recon[s];
      rgba[d] = g;
      rgba[d + 1] = g;
      rgba[d + 2] = g;
      rgba[d + 3] = recon[s + 1];
    }
  } else if (colourType === 3) {
    for (let s = 0, d = 0; d < rgba.length; s++, d += 4) {
      const idx = recon[s] * 3;
      rgba[d] = palette[idx];
      rgba[d + 1] = palette[idx + 1];
      rgba[d + 2] = palette[idx + 2];
      rgba[d + 3] = trns && recon[s] < trns.length ? trns[recon[s]] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------------------
// Analysis: what reductions does this image allow?
// ---------------------------------------------------------------------------

function analyse(rgba) {
  const counts = new Map();
  const firstSeen = [];
  let paletteOk = true;
  let allOpaque = true;
  let allGrey = true;
  let anySemi = false; // an alpha strictly between 0 and 255
  const transparentGreys = new Set();
  const opaqueGreys = new Set();
  for (let i = 0; i < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    const a = rgba[i + 3];
    if (a !== 255) allOpaque = false;
    if (a > 0 && a < 255) anySemi = true;
    if (r !== g || g !== b) allGrey = false;
    if (allGrey) {
      if (a === 0) transparentGreys.add(r);
      else if (a === 255) opaqueGreys.add(r);
    }
    if (paletteOk) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const prev = counts.get(key);
      if (prev === undefined) {
        if (counts.size >= 256) paletteOk = false;
        else {
          counts.set(key, 1);
          firstSeen.push(key);
        }
      } else {
        counts.set(key, prev + 1);
      }
    }
  }
  // A single-colour tRNS key works for grey when every transparent pixel
  // shares one grey that no opaque pixel uses, and no alpha is partial.
  let greyKey = -1;
  if (allGrey && !anySemi && transparentGreys.size === 1) {
    const only = [...transparentGreys][0];
    if (!opaqueGreys.has(only)) greyKey = only;
  }
  return { counts, firstSeen, paletteOk, allOpaque, allGrey, anySemi, greyKey };
}

// ---------------------------------------------------------------------------
// Candidate encodings ("forms"): each turns the RGBA buffer into packed rows
// of samples in some colour type, plus the extra chunks that type needs.
// ---------------------------------------------------------------------------

function paletteForm(width, height, rgba, info, order) {
  // Two index assignments are worth trying: most-used colours first (small
  // indices for the commonest bytes) and first-appearance order (the
  // background, met first, lands on index 0). Ties break on the packed
  // colour so either order is stable.
  const entries =
    order === 'freq'
      ? [...info.counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]).map((e) => e[0])
      : info.firstSeen;
  const indexOf = new Map();
  entries.forEach((key, i) => indexOf.set(key, i));
  const rows = new Uint8Array(width * height);
  for (let s = 0, d = 0; d < rows.length; s += 4, d++) {
    const key = ((rgba[s] << 24) | (rgba[s + 1] << 16) | (rgba[s + 2] << 8) | rgba[s + 3]) >>> 0;
    rows[d] = indexOf.get(key);
  }
  const plte = Buffer.alloc(entries.length * 3);
  entries.forEach((key, i) => {
    plte[i * 3] = key >>> 24;
    plte[i * 3 + 1] = (key >>> 16) & 0xff;
    plte[i * 3 + 2] = (key >>> 8) & 0xff;
  });
  let trns = null;
  let lastAlpha = -1;
  entries.forEach((key, i) => {
    if ((key & 0xff) !== 255) lastAlpha = i;
  });
  if (lastAlpha >= 0) {
    trns = Buffer.alloc(lastAlpha + 1);
    entries.forEach((key, i) => {
      if (i <= lastAlpha) trns[i] = key & 0xff;
    });
  }
  return { colourType: 3, bpp: 1, rows, plte, trns };
}

function buildForms(width, height, rgba, info) {
  if (info.allGrey) {
    if (info.allOpaque || info.greyKey >= 0) {
      const rows = new Uint8Array(width * height);
      for (let s = 0, d = 0; d < rows.length; s += 4, d++) rows[d] = rgba[s];
      let trns = null;
      if (info.greyKey >= 0) {
        trns = Buffer.alloc(2);
        trns.writeUInt16BE(info.greyKey, 0);
      }
      return [{ colourType: 0, bpp: 1, rows, plte: null, trns }];
    }
    const rows = new Uint8Array(width * height * 2);
    for (let s = 0, d = 0; d < rows.length; s += 4, d += 2) {
      rows[d] = rgba[s];
      rows[d + 1] = rgba[s + 3];
    }
    return [{ colourType: 4, bpp: 2, rows, plte: null, trns: null }];
  }
  if (info.paletteOk) {
    return [
      paletteForm(width, height, rgba, info, 'freq'),
      paletteForm(width, height, rgba, info, 'appear'),
    ];
  }
  if (info.allOpaque) {
    const rows = new Uint8Array(width * height * 3);
    for (let s = 0, d = 0; d < rows.length; s += 4, d += 3) {
      rows[d] = rgba[s];
      rows[d + 1] = rgba[s + 1];
      rows[d + 2] = rgba[s + 2];
    }
    return [{ colourType: 2, bpp: 3, rows, plte: null, trns: null }];
  }
  return [{ colourType: 6, bpp: 4, rows: rgba, plte: null, trns: null }];
}

// ---------------------------------------------------------------------------
// Filtering. One filtered byte, given the row geometry:
// ---------------------------------------------------------------------------

function filteredByte(rows, rowOff, upOff, y, x, bpp, f) {
  const v = rows[rowOff + x];
  const left = x >= bpp ? rows[rowOff + x - bpp] : 0;
  const up = y > 0 ? rows[upOff + x] : 0;
  const upLeft = y > 0 && x >= bpp ? rows[upOff + x - bpp] : 0;
  let d;
  if (f === 0) d = v;
  else if (f === 1) d = v - left;
  else if (f === 2) d = v - up;
  else if (f === 3) d = v - ((left + up) >> 1);
  else d = v - paeth(left, up, upLeft);
  return d & 0xff;
}

// Per-row choice by a cost model: 'msad' sums the absolute values of the
// filtered bytes read as signed; 'entropy' sums c*log2(c) over the row's
// byte histogram (its order-0 entropy, up to a constant).
function filterByCost(rows, width, height, bpp, mode) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const scratch = new Uint8Array(stride);
  const hist = new Int32Array(256);
  const clog2 = new Float64Array(stride + 1);
  if (mode === 'entropy') for (let c = 2; c <= stride; c++) clog2[c] = c * Math.log2(c);
  let op = 0;
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    let bestFilter = 0;
    let bestCost = Infinity;
    let bestBytes = null;
    for (let f = 0; f < 5; f++) {
      let cost = 0;
      if (mode === 'entropy') hist.fill(0);
      for (let x = 0; x < stride; x++) {
        const d = filteredByte(rows, rowOff, upOff, y, x, bpp, f);
        scratch[x] = d;
        if (mode === 'entropy') hist[d]++;
        else cost += d < 128 ? d : 256 - d;
      }
      if (mode === 'entropy') {
        cost = 0;
        for (let b = 0; b < 256; b++) cost += clog2[hist[b]];
      }
      if (cost < bestCost) {
        bestCost = cost;
        bestFilter = f;
        bestBytes = Uint8Array.from(scratch);
      }
    }
    out[op++] = bestFilter;
    out.set(bestBytes, op);
    op += stride;
  }
  return out;
}

// One fixed filter for every row.
function filterFixed(rows, width, height, bpp, f) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  let op = 0;
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    out[op++] = f;
    for (let x = 0; x < stride; x++) out[op + x] = filteredByte(rows, rowOff, upOff, y, x, bpp, f);
    op += stride;
  }
  return out;
}

// Greedy per-row choice for one-byte pixels: a row's filter is scored by
// really deflating it together with the two filtered rows before it, which
// credits filters that set up long matches, not just small bytes.
function filterGreedy(rows, width, height, bpp) {
  const stride = width * bpp;
  const out = Buffer.alloc(height * (stride + 1));
  const cand = new Uint8Array(stride);
  let op = 0;
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    const upOff = rowOff - stride;
    const ctxStart = Math.max(0, op - 2 * (stride + 1));
    const ctxLen = op - ctxStart;
    let bestFilter = 0;
    let bestCost = Infinity;
    let bestBytes = null;
    for (let f = 0; f < 5; f++) {
      for (let x = 0; x < stride; x++) cand[x] = filteredByte(rows, rowOff, upOff, y, x, bpp, f);
      const buf = Buffer.alloc(ctxLen + 1 + stride);
      if (ctxLen) out.copy(buf, 0, ctxStart, op);
      buf[ctxLen] = f;
      buf.set(cand, ctxLen + 1);
      const cost = deflateSync(buf, { level: 6, memLevel: 8, strategy: Z.Z_DEFAULT_STRATEGY }).length;
      if (cost < bestCost) {
        bestCost = cost;
        bestFilter = f;
        bestBytes = Uint8Array.from(cand);
      }
    }
    out[op++] = bestFilter;
    out.set(bestBytes, op);
    op += stride;
  }
  return out;
}

function filteringsFor(form) {
  const list = [
    (rows, w, h) => filterByCost(rows, w, h, form.bpp, 'msad'),
    (rows, w, h) => filterByCost(rows, w, h, form.bpp, 'entropy'),
    (rows, w, h) => filterFixed(rows, w, h, form.bpp, 4),
    (rows, w, h) => filterFixed(rows, w, h, form.bpp, 2),
  ];
  if (form.bpp === 1) list.push((rows, w, h) => filterGreedy(rows, w, h, form.bpp));
  return list;
}

// ---------------------------------------------------------------------------
// PNG writing and the per-image driver.
// ---------------------------------------------------------------------------

function encodePng(width, height, form, idat) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = form.colourType;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function squeeze(width, height, rgba) {
  const info = analyse(rgba);
  const forms = buildForms(width, height, rgba, info);
  let best = null;
  let bestStream = null;
  let bestForm = null;
  for (const form of forms) {
    for (const makeFiltered of filteringsFor(form)) {
      const filtered = makeFiltered(form.rows, width, height);
      for (const strategy of [Z.Z_DEFAULT_STRATEGY, Z.Z_FILTERED]) {
        const idat = deflateSync(filtered, { level: 9, memLevel: 8, strategy });
        const png = encodePng(width, height, form, idat);
        if (!best || png.length < best.length) {
          best = png;
          bestStream = filtered;
          bestForm = form;
        }
      }
    }
  }
  // One more strategy on the winning stream: fixed Huffman tables sometimes
  // beat dynamic ones on the smaller images.
  const idat = deflateSync(bestStream, { level: 9, memLevel: 8, strategy: Z.Z_FIXED });
  const png = encodePng(width, height, bestForm, idat);
  if (png.length < best.length) best = png;
  return best;
}

for (const id of readdirSync(INPUT_DIR).sort()) {
  const { width, height, rgba } = decodePng(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const png = squeeze(width, height, rgba);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), png);
}
