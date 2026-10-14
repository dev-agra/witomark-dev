// QR Fingerprint 2.0 — DCT-based noise decoding, per the "Requirement for QR
// Fingerprint 2.0" spec: after ECC alignment and noise-grid extraction
// (unchanged from the 1.0 pipeline in qr-processing.ts), do NOT binarize —
// instead run DCT decoding directly on the grayscale patch and compute BER
// per level (L1/L2/L3).
//
// The embedding/extraction primitive (dct8x8 + extractBitFromCoeffs) is
// ported from dev-agra/stega-poc, a DCT-steganography POC. That repo embeds
// an arbitrary BCH-coded secret across a 256x256 canonical grid of 1024
// 8x8-pixel DCT blocks (one bit per block) — the same 1024 figure the spec
// asks for ("random 1024 binary string"), so this reuses that canonical grid
// size directly.
import { dct8x8, extractBitFromCoeffs, makeBlock, type CoeffPos } from "./dct";

export const CANONICAL_SIZE = 256; // 32x32 grid of 8x8 DCT blocks
export const BLOCK_COUNT_PER_SIDE = CANONICAL_SIZE / 8;
export const TOTAL_BLOCKS = BLOCK_COUNT_PER_SIDE * BLOCK_COUNT_PER_SIDE; // 1024

export interface FingerprintLevel {
  name: string;
  coeff1: CoeffPos;
  coeff2: CoeffPos;
}

// All three levels confirmed against a real generated sample
// (ExampleSeed123.zip, 2026-08-31): decoding its TIFF with these pairs gives
// 0.00% BER on L1/L2/L3 against the generator's own bits file. L2 was the
// spec's ambiguous "Level 2(2,10/1,2)" — the generator's
// DEFAULT_COEFF_PAIRS confirms it is (2,1)/(1,2), i.e. "10" was a typo for
// "1", consistent with the transposed increasing-frequency pattern.
export const LEVEL_1: FingerprintLevel = { name: "L1", coeff1: { u: 1, v: 0 }, coeff2: { u: 0, v: 1 } };
export const LEVEL_2: FingerprintLevel = { name: "L2", coeff1: { u: 2, v: 1 }, coeff2: { u: 1, v: 2 } };
export const LEVEL_3: FingerprintLevel = { name: "L3", coeff1: { u: 3, v: 2 }, coeff2: { u: 2, v: 3 } };

export const LEVELS: FingerprintLevel[] = [LEVEL_1, LEVEL_2, LEVEL_3];

// Steps b-d of the detailed authentication logic: rescale the extracted
// noise grid (the grayscale patch straight out of extractNoise324 — no
// binarization) to size x size px, convert to YCbCr, and isolate the Y
// channel. Y = 0.299R + 0.587G + 0.114B is the standard (BT.601/JPEG) YCbCr
// luma formula, same as stega-poc's rgbToYCbCr — Cb/Cr are never used, so
// they're not computed.
export function canvasToYChannel(canvas: HTMLCanvasElement, size: number): Float64Array {
  const resized = document.createElement("canvas");
  resized.width = size;
  resized.height = size;
  resized.getContext("2d")!.drawImage(canvas, 0, 0, size, size);

  const { data } = resized.getContext("2d")!.getImageData(0, 0, size, size);
  const y = new Float64Array(size * size);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    y[p] = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
  }
  return y;
}

// Fixed-256 convenience wrapper — kept for QR Fingerprint 2.0 (qr-fingerprint-2/page.tsx),
// which always uses the 1024-bit canonical grid. Covert Code's configurable
// `e` uses canvasToYChannel(canvas, size) directly instead.
export function canvasToYChannel256(canvas: HTMLCanvasElement): Float64Array {
  return canvasToYChannel(canvas, CANONICAL_SIZE);
}

// Steps e-f: per-block DCT across the full size/8 x size/8 grid, then check
// the relationship between each block's coefficient pair to extract that
// level's binary string. extractBitFromCoeffs is a relative-order test
// (F(c1) > F(c2)), not an absolute-value threshold, so this never binarizes
// the source pixels.
export function extractLevelBitsSized(yChannel: Float64Array, level: FingerprintLevel, size: number): number[] {
  const blockCountPerSide = size / 8;
  const bits: number[] = [];
  for (let blockRow = 0; blockRow < blockCountPerSide; blockRow++) {
    for (let blockCol = 0; blockCol < blockCountPerSide; blockCol++) {
      const block = makeBlock();
      const by = blockRow * 8;
      const bx = blockCol * 8;
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          block[y][x] = yChannel[(by + y) * size + (bx + x)];
        }
      }
      const F = dct8x8(block);
      bits.push(extractBitFromCoeffs(F, level.coeff1, level.coeff2));
    }
  }
  return bits;
}

// Fixed-256 convenience wrapper — kept for QR Fingerprint 2.0.
export function extractLevelBits(yChannel: Float64Array, level: FingerprintLevel): number[] {
  return extractLevelBitsSized(yChannel, level, CANONICAL_SIZE);
}

// Covert Code's configurable grid size: `e` is a positive integer. Grid is
// (8e)x(8e)px, giving e*e 8x8 DCT blocks — e*e bits of capacity, matching
// the reference binary string length required.
export function alignSizeForE(e: number): number {
  return 8 * e;
}
export function capacityForE(e: number): number {
  return e * e;
}

// Step g: BER = fraction of mismatched bits between the known reference
// binary string (regenerated from the seed) and what got extracted from the
// scanned image.
export function computeBER(reference: number[], scanned: number[]): number {
  const len = Math.min(reference.length, scanned.length);
  if (len === 0) return 0;
  let mismatches = 0;
  for (let i = 0; i < len; i++) {
    if (reference[i] !== scanned[i]) mismatches++;
  }
  return mismatches / len;
}

// Render a bit array as a plain "0101..." string for display/copy — used by
// the decode-only path (no reference/BER available yet) to show raw output.
export function bitsToBinaryString(bits: number[]): string {
  return bits.join("");
}

// QR Fingerprint 4.0: BER restricted to a subset of bit positions.
// 4.0 watermarks the whole QR (37x37 blocks = 1369 bits), but some positions
// are not expected to carry a recoverable bit — the generator stamps the
// classic noise block over the finished watermark, destroying it there. `mask`
// is 1 for positions that count toward BER and 0 for positions to ignore.
// Returns null when the mask selects nothing.
export function computeMaskedBER(
  reference: number[],
  scanned: number[],
  mask: number[],
): number | null {
  const len = Math.min(reference.length, scanned.length, mask.length);
  let counted = 0;
  let mismatches = 0;
  for (let i = 0; i < len; i++) {
    if (!mask[i]) continue;
    counted++;
    if (reference[i] !== scanned[i]) mismatches++;
  }
  return counted === 0 ? null : mismatches / counted;
}
