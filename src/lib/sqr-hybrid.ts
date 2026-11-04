// SQR + Noise hybrid scoring (SQR_productionising.md). A noise SQR is a v3-M
// code (29x29) whose 7x7-module block at (noise_block.row, .col) is a pure-black
// noise grid of 28 / 56 / 112 cells, plus an optional cyan mark. Each frame is
// scored on:
//   - watermark BER over the modules outside the noise block (792 of 841),
//   - noise BER and NCC of the extracted 112x112 px block (the 2x PNG size),
//   - the cyan mark (is it really printed in colour?).
// The raw numbers (wError, nError, nNCC, colorPresent) go to the backend, which
// applies its own thresholds. Locally, a frame that fails an enabled check is
// scored BER 100 only so the scan keeps going until a frame passes everything.
//
// Bits: seed = CRC-32(ID); the noise is the first grid^2 draws of the same
// mulberry32 stream as the watermark (bit 1 = black cell). Verified against the
// generator's own strings (witomark-testing /sqr-noise-test).
import { binarizeCanvas, extractBinaryArray, resizeToGridSize } from '@/lib/qr-processing';
import { eccWarpScaled } from '@/lib/ecc-align-js';
import { BLOCK_PX, seedToBits } from '@/lib/watermark-scan/core';
import type { HybridFrame, HybridMeasures } from '@/lib/watermark-scan/useWatermarkScanner';
import type { SqrDetails } from '@/lib/sqr-api';

const QR_MODULES = 29;
const CANONICAL = QR_MODULES * BLOCK_PX; // 232
const K = 2; // the noise is read at 2x (464 px)
const NOISE_MODULES = 7;
const REGION = NOISE_MODULES * BLOCK_PX * K; // 112
const SEARCH = 3; // local position refinement, ±px at 2x
const FLATTEN_R = 12; // box-blur radius (px at 2x) for the illumination-flattened copy used for NCC
const CYAN_HUE: [number, number] = [160, 220];
const CYAN_MIN_STRENGTH = 0.25;
const CYAN_MIN_VALUE = 0.3;
const CYAN_MATCH_FRACTION = 0.5;
export const FAILED_BER = 100;

/** Set NEXT_PUBLIC_SQR_HYBRID=off at build time to force the old watermark-only path. */
const DISABLED = process.env.NEXT_PUBLIC_SQR_HYBRID === 'off';

export interface HybridSetup {
  gridSize: 28 | 56 | 112;
  block: { row: number; col: number; modules: number };
  berThreshold: number | null;
  nccThreshold: number | null;
  cyan: { col: number; row: number; w: number; h: number } | null;
}

/** null = not a noise code (or the hybrid is switched off): scan exactly as before. */
export function hybridSetup(d: SqrDetails): HybridSetup | null {
  if (DISABLED || !d.noiseCheck) return null;
  const b = d.noiseBlock;
  const grid = d.noiseGridSize;
  if (!b || (grid !== 28 && grid !== 56 && grid !== 112) || b.modules !== NOISE_MODULES) return null;
  if (!Number.isInteger(b.row) || !Number.isInteger(b.col) || b.row < 0 || b.col < 0 || b.row + b.modules > QR_MODULES || b.col + b.modules > QR_MODULES) return null;
  const m = d.cyanCheck ? d.cyanMark : null;
  return {
    gridSize: grid,
    block: b,
    berThreshold: d.noiseBerThreshold,
    nccThreshold: d.noiseNccThreshold,
    cyan: m ? { col: m.col, row: m.row, w: m.modulesWide, h: m.modulesHigh } : null,
  };
}

const inBlock = (r: number, c: number, s: HybridSetup) => r >= s.block.row && r < s.block.row + s.block.modules && c >= s.block.col && c < s.block.col + s.block.modules;

const noiseBitsCache = new Map<string, number[]>();
function noiseBits(id: string, grid: number): number[] {
  const key = `${id}|${grid}`;
  let b = noiseBitsCache.get(key);
  if (!b) noiseBitsCache.set(key, (b = seedToBits(id, grid * grid, 'crc32')));
  return b;
}

/** Paint the expected noise (pure black cells) onto the clean-QR alignment reference, so ECC correlates against what is printed. */
export function noisePainter(s: HybridSetup, id: string) {
  return {
    key: `sqr-noise|${id}|${s.gridSize}|${s.block.row},${s.block.col}`,
    paint: (ref: HTMLCanvasElement) => {
      const bits = noiseBits(id, s.gridSize);
      const g = ref.getContext('2d')!;
      const px = ref.width / CANONICAL;
      const side = NOISE_MODULES * BLOCK_PX * px;
      const cell = side / s.gridSize;
      const x0 = s.block.col * BLOCK_PX * px, y0 = s.block.row * BLOCK_PX * px;
      g.fillStyle = '#ffffff';
      g.fillRect(x0, y0, side, side);
      g.fillStyle = '#000000';
      for (let i = 0; i < s.gridSize; i++) for (let j = 0; j < s.gridSize; j++) if (bits[i * s.gridSize + j]) g.fillRect(x0 + j * cell, y0 + i * cell, cell, cell);
    },
  };
}

function zeroMeanNcc(a: Float32Array, b: Float32Array) {
  let ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) {
    ma += a[i];
    mb += b[i];
  }
  ma /= a.length;
  mb /= b.length;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

/**
 * Noise BER and NCC. The ECC warp (solved at 232 px) is re-applied at 464 px;
 * the position is refined by up to 3 px against the expected noise (NCC on an
 * illumination-flattened copy); the bits are then read like production QR does:
 * adaptive Gaussian threshold 11, 3 on the raw region -> resize to the grid -> > 128 = white.
 */
function readNoise(cropped: HTMLCanvasElement, warp: number[], s: HybridSetup, bits: number[]) {
  const S = CANONICAL * K;
  const img = eccWarpScaled(cropped, warp, CANONICAL, K);
  const grid = s.gridSize;

  const pad = SEARCH + FLATTEN_R;
  const x0 = s.block.col * BLOCK_PX * K - pad, y0 = s.block.row * BLOCK_PX * K - pad, W = REGION + 2 * pad;
  const at = (x: number, y: number) => img[Math.min(S - 1, Math.max(0, y)) * S + Math.min(S - 1, Math.max(0, x))];
  const integ = new Float64Array((W + 1) * (W + 1));
  for (let y = 0; y < W; y++) {
    let rowSum = 0;
    for (let x = 0; x < W; x++) {
      rowSum += at(x0 + x, y0 + y);
      integ[(y + 1) * (W + 1) + x + 1] = integ[y * (W + 1) + x + 1] + rowSum;
    }
  }
  const flat = (x: number, y: number) => {
    const xa = Math.max(0, x - FLATTEN_R), xb = Math.min(W, x + FLATTEN_R + 1), ya = Math.max(0, y - FLATTEN_R), yb = Math.min(W, y + FLATTEN_R + 1);
    const sum = integ[yb * (W + 1) + xb] - integ[ya * (W + 1) + xb] - integ[yb * (W + 1) + xa] + integ[ya * (W + 1) + xa];
    return at(x0 + x, y0 + y) - sum / ((xb - xa) * (yb - ya));
  };

  // Expected: black cell (bit 1) -> 0, white -> 1, at 112x112.
  const cell = REGION / grid;
  const ref = new Float32Array(REGION * REGION);
  for (let y = 0; y < REGION; y++) for (let x = 0; x < REGION; x++) ref[y * REGION + x] = bits[Math.floor(y / cell) * grid + Math.floor(x / cell)] ? 0 : 1;

  const cut = (dx: number, dy: number) => {
    const r = new Float32Array(REGION * REGION);
    for (let y = 0; y < REGION; y++) for (let x = 0; x < REGION; x++) r[y * REGION + x] = flat(pad + dx + x, pad + dy + y);
    return r;
  };
  let best = { ncc: -Infinity, dx: 0, dy: 0 };
  for (let dy = -SEARCH; dy <= SEARCH; dy++)
    for (let dx = -SEARCH; dx <= SEARCH; dx++) {
      const v = zeroMeanNcc(cut(dx, dy), ref);
      if (v > best.ncc) best = { ncc: v, dx, dy };
    }

  // Production QR's order: binarise the raw region, then shrink to the grid (112 = no resize).
  const raw = document.createElement('canvas');
  raw.width = raw.height = REGION;
  const rawCtx = raw.getContext('2d')!;
  const rawImg = rawCtx.createImageData(REGION, REGION);
  for (let y = 0; y < REGION; y++)
    for (let x = 0; x < REGION; x++) {
      const v = Math.max(0, Math.min(255, Math.round(at(x0 + pad + best.dx + x, y0 + pad + best.dy + y) * 255)));
      rawImg.data.set([v, v, v, 255], (y * REGION + x) * 4);
    }
  rawCtx.putImageData(rawImg, 0, 0);
  const white = extractBinaryArray(resizeToGridSize(binarizeCanvas(raw, 11, 3), grid));
  let wrong = 0;
  for (let i = 0; i < white.length; i++) if ((white[i] ? 0 : 1) !== bits[i]) wrong++;
  return { ber: (100 * wrong) / white.length, ncc: best.ncc, shift: [best.dx, best.dy] };
}

function hsv(r: number, g: number, b: number) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s: mx ? d / mx : 0, v: mx / 255 };
}

/** Share of the cyan mark's pixels that are really cyan (hue band, after dividing out the paper white). Any shade counts. */
function readCyan(cropped: HTMLCanvasElement, c: NonNullable<HybridSetup['cyan']>) {
  const W = cropped.width;
  const data = cropped.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, W, cropped.height).data;
  const mod = W / QR_MODULES;
  const px = (x: number, y: number): [number, number, number] => {
    const i = (Math.min(W - 1, Math.max(0, Math.round(y))) * W + Math.min(W - 1, Math.max(0, Math.round(x)))) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
  // Paper white = the brightest 15% of module centres (no quiet zone after rectification).
  const centres: [number, number, number][] = [];
  for (let r = 0; r < QR_MODULES; r++) for (let q = 0; q < QR_MODULES; q++) centres.push(px((q + 0.5) * mod, (r + 0.5) * mod));
  centres.sort((a, b) => b[0] + b[1] + b[2] - (a[0] + a[1] + a[2]));
  const top = centres.slice(0, Math.max(1, Math.round(centres.length * 0.15)));
  const white = [0, 1, 2].map((k) => top.reduce((sum, p) => sum + p[k], 0) / top.length);

  // 9x9 points over the inner 70% of the mark (its edges blur into neighbouring modules).
  let hits = 0, n = 0, hueSum = 0, strSum = 0;
  for (let i = 0; i < 9; i++)
    for (let j = 0; j < 9; j++) {
      const p = px((c.col + c.w * (0.15 + (0.7 * j) / 8)) * mod, (c.row + c.h * (0.15 + (0.7 * i) / 8)) * mod);
      const t = hsv(...(p.map((x, k) => Math.min(1, x / Math.max(1, white[k])) * 255) as [number, number, number]));
      n++;
      hueSum += t.h;
      strSum += t.s;
      if (t.s >= CYAN_MIN_STRENGTH && t.v >= CYAN_MIN_VALUE && t.h >= CYAN_HUE[0] && t.h <= CYAN_HUE[1]) hits++;
    }
  return { fraction: hits / n, meanHue: hueSum / n, meanStrength: strSum / n };
}

/** The scanner hook: scores one frame. `ber` drives the local early stop; `measures` is what the backend gets. */
export function makeHybridEvaluator(s: HybridSetup) {
  return (d: HybridFrame): { ber: number; measures: HybridMeasures; note?: string; failed?: boolean } => {
    if (d.modules !== QR_MODULES || !d.warp) {
      // The block position assumes a 29-module code; anything else is a bad read, never a guess.
      const why = d.modules !== QR_MODULES ? `modules ${d.modules}` : 'no alignment';
      return { ber: FAILED_BER, measures: { wError: FAILED_BER, nError: FAILED_BER, nNCC: 0, colorPresent: s.cyan ? false : null }, note: `hybrid: unusable frame (${why})`, failed: true };
    }

    let n = 0, wrong = 0;
    for (let e = 0; e < QR_MODULES * QR_MODULES; e++) {
      if (inBlock(Math.floor(e / QR_MODULES), e % QR_MODULES, s)) continue;
      n++;
      if (d.scanned[e] !== d.expected[e]) wrong++;
    }
    const wmBer = (100 * wrong) / n;

    const noise = readNoise(d.cropped, d.warp, s, noiseBits(d.identifier, s.gridSize));
    const failed: string[] = [];
    if (s.berThreshold !== null && noise.ber > s.berThreshold) failed.push('noiseBer');
    if (s.nccThreshold !== null && noise.ncc < s.nccThreshold) failed.push('noiseNcc');

    let colorPresent: boolean | null = null;
    let cyanFraction = 0;
    if (s.cyan) {
      cyanFraction = readCyan(d.cropped, s.cyan).fraction;
      colorPresent = cyanFraction >= CYAN_MATCH_FRACTION;
      if (!colorPresent) failed.push('cyan');
    }

    const measures: HybridMeasures = { wError: Number(wmBer.toFixed(2)), nError: Number(noise.ber.toFixed(2)), nNCC: Number(noise.ncc.toFixed(3)), colorPresent };
    const note = `hybrid: wm ${wmBer.toFixed(2)}% noise ${noise.ber.toFixed(2)}% ncc ${noise.ncc.toFixed(3)}${s.cyan ? ` cyan ${cyanFraction.toFixed(2)}` : ''}${failed.length ? ` -> FAIL (${failed.join(', ')})` : ''}`;
    return { ber: failed.length ? FAILED_BER : wmBer, measures, note, failed: failed.length > 0 };
  };
}
