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

export function extractBits(yChannel: Float64Array, canonicalSize: number): number[] {
  return extractLevelBitsSized(yChannel, DEFAULT_COEFF_PAIR, canonicalSize);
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

/** Clean reference QR, one 8px cell per module. Uses `qrcode` — the same library generation uses; qrcodegen disagreed on 36.7% of modules for identical input. */
function buildReferenceQR(text: string, version: number, ecl: EccLevel, modules: number): HTMLCanvasElement | null {
  try {
    const qr = QRCode.create(text, { errorCorrectionLevel: ecl, version });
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

// The reference depends only on (text, version, ECC level) — build once per
// code, not every frame. `null` cached too so impossible candidates aren't
// retried.
const refNormCache = new Map<string, Float32Array | null>();
function getRefNorm(text: string, version: number, modules: number, eclIdx: number): Float32Array | null {
  const key = `${text}|${version}|${eclIdx}`;
  if (refNormCache.has(key)) return refNormCache.get(key)!;
  if (refNormCache.size > 64) refNormCache.clear();
  const ref = buildReferenceQR(text, version, ECC_LEVELS[eclIdx], modules);
  const norm = ref ? computeReferenceGrayNorm(ref, modules * BLOCK_PX) : null;
  refNormCache.set(key, norm);
  return norm;
}

/** One (version, ECC level) candidate: cached reference, resize capture to match, ECC-align. */
export function evalCandidate(croppedQR: HTMLCanvasElement, text: string, version: number, modules: number, eclIdx: number) {
  const canonicalSize = modules * BLOCK_PX;
  const refNorm = getRefNorm(text, version, modules, eclIdx);
  if (!refNorm) return null;
  const resized = document.createElement('canvas');
  resized.width = canonicalSize;
  resized.height = canonicalSize;
  resized.getContext('2d')!.drawImage(croppedQR, 0, 0, canonicalSize, canonicalSize);
  return eccAlignToReference(resized, refNorm, canonicalSize);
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
        return { version: candidate.version, modules: candidate.modules, ecl: preferred.eclIdx, rho: result.rho, canonical: result.canvas };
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
        best = { version, modules, ecl: eclIdx, rho: result.rho!, canonical: result.canvas };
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
