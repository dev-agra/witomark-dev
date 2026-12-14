// Pure (non-React) pieces of the watermarked-QR detection pipeline, shared
// by /qr-watermark-detect (internal POC) and /dabur (client app). Moved out
// of the POC page so both pages run the exact same pipeline — a fix here
// lands in both instead of drifting.
//
// What each piece was verified against is noted inline; see git history of
// src/app/qr-watermark-detect/page.tsx for the full investigation.

import QRCode from 'qrcode';
import { computeReferenceGrayNorm, eccAlignToReference } from '@/lib/ecc-align-js';
import { extractLevelBitsSized, type FingerprintLevel } from '@/lib/dct-fingerprint';
import { dct8x8, makeBlock } from '@/lib/dct';

export type EccLevel = 'L' | 'M' | 'Q' | 'H';

export interface QRScanResult {
  data: string;
  cornerPoints: { x: number; y: number }[];
  /** zxing-wasm reports these on every QR decode (verified 2026-10-04). */
  version: number | null;
  eccLevel: EccLevel | null;
  /** zxing's isMirrored flag. */
  mirrored?: boolean;
}

export interface DetectAttempt {
  version: number;
  modules: number;
  ecl: number;
  rho: number;
  canonical: HTMLCanvasElement;
  /** The ECC affine that produced `canonical` (QR path only). */
  warp?: number[];
  /** WQR: the code's own module map sampled from the capture (verified by decoding it back), "1" = black, row-major. */
  blackMask?: string;
}

export type LogFn = (msg: string, type?: 'info' | 'warn' | 'error' | 'success') => void;

// ---- Seed -> expected bits --------------------------------------------------
// djb2 -> mulberry32 -> `rand() < 0.5 ? 1 : 0`. Matches the generation tool's
// own source (qrWatermarkPoc.tts) and verified 0/256 mismatches against a
// real generated sample (identifier "witomark", grid size 16).
function djb2Hash(str: string): number {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
  }
  return hash >>> 0;
}
function mulberry32(a: number): () => number {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// Standard CRC-32 (IEEE 802.3, reflected, poly 0xEDB88320) over the UTF-8
// bytes — same as Python's zlib.crc32 / binascii.crc32. The SQR backend
// seeds mulberry32 with this instead of djb2 (sqr_api_docs_latest.md).
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(str: string): number {
  let c = 0xffffffff;
  for (const b of new TextEncoder().encode(str)) c = CRC32_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** How the seed string becomes mulberry32's 32-bit state. */
export type SeedHash = 'djb2' | 'crc32';

export function seedToBits(seed: string, bitCount: number, hash: SeedHash = 'djb2'): number[] {
  const rnd = mulberry32(hash === 'crc32' ? crc32(seed) : djb2Hash(seed));
  const bits: number[] = new Array(bitCount);
  for (let i = 0; i < bitCount; i++) bits[i] = rnd() < 0.5 ? 1 : 0;
  return bits;
}

// ---- DCT coefficient pair ---------------------------------------------------
// Single pair (3,1)/(1,3), confirmed from the generation tool's own UI.
const DEFAULT_COEFF_PAIR: FingerprintLevel = { name: 'watermark', coeff1: { u: 3, v: 1 }, coeff2: { u: 1, v: 3 } };

// Opt-in speed path (SQR turns it on): early-stopping alignment and only the two DCT coefficients that are used.
// Same scoring rules; the other flows keep the original code.
let fastPath = false;
export function setFastPath(on: boolean) {
  fastPath = on;
}

const COS1 = Array.from({ length: 8 }, (_, x) => Math.cos(((2 * x + 1) * 1 * Math.PI) / 16));
const COS3 = Array.from({ length: 8 }, (_, x) => Math.cos(((2 * x + 1) * 3 * Math.PI) / 16));

/** F(3,1) - F(1,3) per 8x8 block without the other 62 coefficients. Same order of operations as dct8x8, so the values are identical. */
export function coeffDiffsFast(yChannel: Float64Array, canonicalSize: number): number[] {
  const n = canonicalSize / 8;
  const out: number[] = new Array(n * n);
  for (let br = 0; br < n; br++) {
    for (let bc = 0; bc < n; bc++) {
      let f31 = 0, f13 = 0;
      for (let y = 0; y < 8; y++) {
        const row = (br * 8 + y) * canonicalSize + bc * 8;
        for (let x = 0; x < 8; x++) {
          const v = yChannel[row + x];
          f31 += v * COS3[y] * COS1[x];
          f13 += v * COS1[y] * COS3[x];
        }
      }
      out[br * n + bc] = 0.25 * f31 - 0.25 * f13;
    }
  }
  return out;
}

export function extractBits(yChannel: Float64Array, canonicalSize: number): number[] {
  if (fastPath) return coeffDiffsFast(yChannel, canonicalSize).map((d) => (d > 0 ? 1 : 0));
  return extractLevelBitsSized(yChannel, DEFAULT_COEFF_PAIR, canonicalSize);
}

/** F(3,1) - F(1,3) per 8x8 block (row-major), same DCT as extractBits; > 0 reads as bit 1. */
export function coeffDiffs(yChannel: Float64Array, canonicalSize: number): number[] {
  if (fastPath) return coeffDiffsFast(yChannel, canonicalSize);
  const n = canonicalSize / 8;
  const out: number[] = new Array(n * n);
  const block = makeBlock();
  for (let br = 0; br < n; br++) {
    for (let bc = 0; bc < n; bc++) {
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) block[y][x] = yChannel[(br * 8 + y) * canonicalSize + bc * 8 + x];
      const F = dct8x8(block);
      out[br * n + bc] = F[3][1] - F[1][3];
    }
  }
  return out;
}

// ---- Geometry -----------------------------------------------------------------
// modules = 21 + 4*(version-1); generation caps at version 5 (37x37).
export const VERSION_CANDIDATES = [1, 2, 3, 4, 5].map((v) => ({ version: v, modules: 21 + 4 * (v - 1) }));
export const ECC_LEVELS: EccLevel[] = ['L', 'M', 'Q', 'H'];
export const BLOCK_PX = 8;

// Spec: min/ideal/max QR size 500/550/600 px — separate from the shared
// SETTINGS constant other pages use.
export const DETECT_MIN_SIZE = 500;
export const DETECT_IDEAL_SIZE = 550;
export const DETECT_MAX_SIZE = 600;

// ---- Format information (ECC level + mask) read from the capture ----------
// Generators can pick a different mask pattern for the same text (the SQR
// backend chose mask 2 where `qrcode` picks mask 0 for the same v3/M code,
// 2026-10-14) — and a wrong mask makes the alignment reference ~35% wrong.
// zxing doesn't report the mask, so read the 15 format bits ourselves.
const FORMAT_ECL_BITS: Record<EccLevel, number> = { L: 0b01, M: 0b00, Q: 0b11, H: 0b10 };
const FORMAT_CODEWORDS: { word: number; ecl: EccLevel; mask: number }[] = (() => {
  const out: { word: number; ecl: EccLevel; mask: number }[] = [];
  for (const ecl of ECC_LEVELS) {
    for (let mask = 0; mask < 8; mask++) {
      const data = (FORMAT_ECL_BITS[ecl] << 3) | mask;
      let rem = data << 10;
      for (let i = 14; i >= 10; i--) if (rem & (1 << i)) rem ^= 0x537 << (i - 10);
      out.push({ word: ((data << 10) | rem) ^ 0x5412, ecl, mask });
    }
  }
  return out;
})();

/**
 * Read ECC level + mask from the format-info strip beside the top-left finder
 * of a perspective-corrected QR (corners on the symbol's outer edge). Returns
 * null if the bits are too damaged (>3 of 15 wrong vs every valid codeword).
 */
export function readFormatInfo(canvas: HTMLCanvasElement, modules: number): { ecl: EccLevel; mask: number } | null {
  const px = modules * BLOCK_PX;
  const c = document.createElement('canvas');
  c.width = px;
  c.height = px;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, 0, 0, px, px);
  const { data } = ctx.getImageData(0, 0, px, px);
  const lum = (row: number, col: number) => {
    let sum = 0;
    for (let y = row * BLOCK_PX + 2; y < row * BLOCK_PX + 6; y++) {
      for (let x = col * BLOCK_PX + 2; x < col * BLOCK_PX + 6; x++) {
        const i = (y * px + x) * 4;
        sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      }
    }
    return sum / 16;
  };
  // Threshold from the top-left finder: its outer ring is dark, the next ring light.
  let dark = 0, light = 0;
  for (let i = 0; i < 7; i++) dark += lum(0, i) + lum(6, i);
  for (let i = 1; i < 6; i++) light += lum(1, i) + lum(5, i);
  const threshold = (dark / 14 + light / 10) / 2;
  // Format bits 14..0 (MSB first): row 8 cols 0-5, 7, 8; then col 8 rows 7, 5-0.
  const cells: [number, number][] = [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]];
  let word = 0;
  for (const [r, col] of cells) word = (word << 1) | (lum(r, col) < threshold ? 1 : 0);
  let best: (typeof FORMAT_CODEWORDS)[number] | null = null;
  let bestDist = 99;
  for (const f of FORMAT_CODEWORDS) {
    let x = f.word ^ word, d = 0;
    while (x) {
      d += x & 1;
      x >>= 1;
    }
    if (d < bestDist) {
      bestDist = d;
      best = f;
    }
  }
  return best && bestDist <= 3 ? { ecl: best.ecl, mask: best.mask } : null;
}

/**
 * Clean reference QR, one 8px cell per module. Uses `qrcode` — the same library
 * the POC generation tool uses; qrcodegen disagreed on 36.7% of modules for
 * identical input. `mask` (from readFormatInfo) overrides the library's own
 * mask choice so the reference matches whatever generator made the code.
 */
// The SQR backend writes the whole text as ONE byte-mode segment. The `qrcode` library instead optimises into mixed
// segments (e.g. byte + alphanumeric for ".../sqr/674DERBP"), which gives a different module pattern for the same text
// (410 of 1369 modules for that code) and breaks alignment. Opt-in, so WQR/SDM keep the library's own choice.
let byteModeReference = false;
export function setByteModeReference(on: boolean) {
  byteModeReference = on;
  refNormCache.clear();
}

function buildReferenceQR(text: string, version: number, ecl: EccLevel, modules: number, mask: number | null): HTMLCanvasElement | null {
  try {
    const input = byteModeReference ? [{ data: new TextEncoder().encode(text), mode: 'byte' as const }] : text;
    const qr = QRCode.create(input, mask === null ? { errorCorrectionLevel: ecl, version } : { errorCorrectionLevel: ecl, version, maskPattern: mask as QRCode.QRCodeMaskPattern });
    const { size, data } = qr.modules;
    if (size !== modules) return null;
    const canonicalSize = modules * BLOCK_PX;
    const c = document.createElement('canvas');
    c.width = canonicalSize;
    c.height = canonicalSize;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canonicalSize, canonicalSize);
    ctx.fillStyle = '#000000';
    for (let row = 0; row < modules; row++) {
      for (let col = 0; col < modules; col++) {
        if (data[row * modules + col]) ctx.fillRect(col * BLOCK_PX, row * BLOCK_PX, BLOCK_PX, BLOCK_PX);
      }
    }
    return c;
  } catch {
    return null; // text too long for this version
  }
}

// The reference depends only on (text, version, ECC level, mask) — build
// once per code, not every frame. `null` cached too so impossible candidates
// aren't retried.
const refNormCache = new Map<string, Float32Array | null>();

/**
 * Optional: paint known non-module content (the SQR noise block) onto the clean
 * QR reference before alignment, so ECC correlates against what is printed.
 * `key` must identify everything the painting depends on (it joins the cache key).
 */
type RefPainter = { key: string; paint: (ref: HTMLCanvasElement, text: string, modules: number) => void };
let refPainter: RefPainter | null = null;
export function setReferencePainter(p: RefPainter | null) {
  refPainter = p;
  refNormCache.clear();
}

function getRefNorm(text: string, version: number, modules: number, eclIdx: number, mask: number | null): Float32Array | null {
  const key = `${text}|${version}|${eclIdx}|${mask ?? 'auto'}|${refPainter?.key ?? ''}|${byteModeReference ? 'byte' : 'opt'}`;
  if (refNormCache.has(key)) return refNormCache.get(key)!;
  if (refNormCache.size > 64) refNormCache.clear();
  const ref = buildReferenceQR(text, version, ECC_LEVELS[eclIdx], modules, mask);
  if (ref && refPainter) refPainter.paint(ref, text, modules);
  const norm = ref ? computeReferenceGrayNorm(ref, modules * BLOCK_PX) : null;
  refNormCache.set(key, norm);
  return norm;
}

/**
 * Shrink a square canvas to `size` px without skipping source pixels: one resize to size * 2^k
 * (k = floor(log2(src / size))), then k exact 2x halvings (each a 2x2 box average). A crop at or
 * under twice the target (k = 0) gets the plain single resize.
 */
export function downscaleHalving(src: HTMLCanvasElement, size: number): HTMLCanvasElement {
  const k = Math.max(0, Math.floor(Math.log2(src.width / size)));
  let cur = document.createElement('canvas');
  cur.width = cur.height = size * 2 ** k;
  cur.getContext('2d')!.drawImage(src, 0, 0, cur.width, cur.height);
  for (let i = 0; i < k; i++) {
    const next = document.createElement('canvas');
    next.width = next.height = cur.width / 2;
    next.getContext('2d')!.drawImage(cur, 0, 0, next.width, next.height);
    cur = next;
  }
  return cur;
}

// SQR's 8x camera bands give a ~1500 px crop for a 296 px alignment; one 5x resize there skips most pixels,
// so noise aliases in. Opt-in (the SQR page turns it on) so the other flows keep their validated single resize.
let stepDownscale = false;
export function setStepDownscale(on: boolean) {
  stepDownscale = on;
}

/** One (version, ECC level[, mask]) candidate: cached reference, resize capture to match, ECC-align. */
export function evalCandidate(croppedQR: HTMLCanvasElement, text: string, version: number, modules: number, eclIdx: number, mask: number | null = null) {
  const canonicalSize = modules * BLOCK_PX;
  const refNorm = getRefNorm(text, version, modules, eclIdx, mask);
  if (!refNorm) return null;
  let resized: HTMLCanvasElement;
  if (stepDownscale) {
    resized = downscaleHalving(croppedQR, canonicalSize);
  } else {
    resized = document.createElement('canvas');
    resized.width = canonicalSize;
    resized.height = canonicalSize;
    resized.getContext('2d')!.drawImage(croppedQR, 0, 0, canonicalSize, canonicalSize);
  }
  return eccAlignToReference(resized, refNorm, canonicalSize, fastPath);
}

/**
 * Fallback only: try all 20 (version, ECC level) combinations and keep the
 * best-correlating one. Normally unused — zxing reports version + ECC
 * directly. If `preferred` is given, try it first.
 */
export function findBestVersion(
  croppedQR: HTMLCanvasElement,
  text: string,
  log: LogFn,
  preferred: { version: number; eclIdx: number } | null = null,
): DetectAttempt | null {
  if (preferred) {
    const candidate = VERSION_CANDIDATES.find((v) => v.version === preferred.version);
    if (candidate) {
      const result = evalCandidate(croppedQR, text, candidate.version, candidate.modules, preferred.eclIdx);
      if (result && !result.usedFallback && result.rho !== null) {
        return { version: candidate.version, modules: candidate.modules, ecl: preferred.eclIdx, rho: result.rho, canonical: result.canvas, warp: result.p };
      }
      log(`fast-path candidate v${candidate.version} ecl=${preferred.eclIdx} missed (rho=${result?.rho?.toFixed(3) ?? 'n/a'}) — full search`, 'warn');
    }
  }

  let best: DetectAttempt | null = null;
  // Track the best rejected attempt too, so a total failure says how close it got.
  let closestRho = -Infinity;
  let closestLabel = '';
  for (const { version, modules } of VERSION_CANDIDATES) {
    for (let eclIdx = 0; eclIdx < ECC_LEVELS.length; eclIdx++) {
      const result = evalCandidate(croppedQR, text, version, modules, eclIdx);
      if (!result) continue;
      if (result.rho !== null && result.rho > closestRho) {
        closestRho = result.rho;
        closestLabel = `v${version} (${modules}x${modules}) ecl=${eclIdx} det=${result.det > 0 ? '+' : '-'}`;
      }
      if (result.usedFallback) continue;
      if (!best || result.rho! > best.rho) {
        best = { version, modules, ecl: eclIdx, rho: result.rho!, canonical: result.canvas, warp: result.p };
      }
    }
  }
  if (best) {
    log(`best candidate: v${best.version} (${best.modules}x${best.modules}) ecl=${best.ecl} rho=${best.rho.toFixed(3)}`);
  } else if (closestLabel) {
    log(`no candidate cleared the 0.6 rho threshold — closest: ${closestLabel} rho=${closestRho.toFixed(3)}`, 'warn');
  }
  return best;
}
