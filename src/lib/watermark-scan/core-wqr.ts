// Watermarked QR (WQR) helpers — WQR_API_Reference.md section 3.
//
// Unlike Secure QR, the phone does not know the expected bits (the pattern
// stays on the server): it reads the watermark bits out of each frame and
// sends the bit strings. readWatermarkBits is a port of the doc's reference
// implementation and must match it exactly — the server compares bit for bit.

import QRCode from 'qrcode';
import { BLOCK_PX, type EccLevel } from './core';

// Orthonormal DCT-II basis: T[u][x] = c(u) * cos((2x+1)uπ/16), c(0)=sqrt(1/8), else 1/2.
const T: number[][] = Array.from({ length: 8 }, (_, u) =>
  Array.from({ length: 8 }, (_, x) => (u === 0 ? Math.sqrt(1 / 8) : 0.5) * Math.cos(((2 * x + 1) * u * Math.PI) / 16)),
);

/** Bilinear resize, "align corners" convention: source = destination * (srcN - 1) / (dstN - 1). */
export function resizeAlignCorners(src: Float64Array, srcN: number, dstN: number): Float64Array {
  const dst = new Float64Array(dstN * dstN);
  const scale = srcN > 1 && dstN > 1 ? (srcN - 1) / (dstN - 1) : 0;
  for (let dy = 0; dy < dstN; dy++) {
    const sy = dy * scale, y0 = Math.floor(sy), y1 = Math.min(srcN - 1, y0 + 1), fy = sy - y0;
    for (let dx = 0; dx < dstN; dx++) {
      const sx = dx * scale, x0 = Math.floor(sx), x1 = Math.min(srcN - 1, x0 + 1), fx = sx - x0;
      const top = src[y0 * srcN + x0] * (1 - fx) + src[y0 * srcN + x1] * fx;
      const bottom = src[y1 * srcN + x0] * (1 - fx) + src[y1 * srcN + x1] * fx;
      dst[dy * dstN + dx] = top * (1 - fy) + bottom * fy;
    }
  }
  return dst;
}

/** One DCT coefficient F[u][v] of the 8x8 block at (row0, col0). u = row (vertical) frequency, v = column frequency. */
function coefficient(img: Float64Array, n: number, row0: number, col0: number, u: number, v: number): number {
  let sum = 0;
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) sum += T[u][r] * T[v][c] * img[(row0 + r) * n + col0 + c];
  return sum;
}

/**
 * Read the watermark bits of one frame.
 *   luma  : the QR symbol rectified to a square (symbol corners = image corners), grayscale 0..255, size*size, row-major
 *   grid  : grid_size from the signature details
 *   pairs : coeff_pairs from the signature details ([[u1,v1],[u2,v2]]; several are summed)
 * Returns grid*grid characters, "0" or "1" — one entry of bit_stream.
 */
export function readWatermarkBits(luma: Float64Array, size: number, grid: number, pairs: number[][][]): string {
  return readWatermark(luma, size, grid, pairs).bits;
}

/** Same read, also returning each module's summed coefficient difference (the bit is `score > 0`). */
export function readWatermark(luma: Float64Array, size: number, grid: number, pairs: number[][][]): { bits: string; scores: Float64Array } {
  const n = grid * 8; // canonical_size
  const img = size === n ? luma : resizeAlignCorners(luma, size, n);
  const scores = new Float64Array(grid * grid);
  let bits = '';
  for (let i = 0; i < grid * grid; i++) {
    const row0 = Math.floor(i / grid) * 8, col0 = (i % grid) * 8;
    let score = 0;
    for (const [[u1, v1], [u2, v2]] of pairs) score += coefficient(img, n, row0, col0, u1, v1) - coefficient(img, n, row0, col0, u2, v2);
    scores[i] = score;
    bits += score > 0 ? '1' : '0';
  }
  return { bits, scores };
}

/** The sampled module grid (true = dark) as a black_mask string: "1" = black module, row-major. */
export function gridToMask(grid: boolean[][]): string {
  return grid.map((row) => row.map((dark) => (dark ? '1' : '0')).join('')).join('');
}

/** Grayscale (0..255) of a square canvas, at its own size, row-major. */
export function canvasToLuma(canvas: HTMLCanvasElement): { luma: Float64Array; size: number } {
  const size = canvas.width;
  const { data } = canvas.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, size, size);
  const luma = new Float64Array(size * size);
  for (let i = 0; i < size * size; i++) luma[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
  return { luma, size };
}

// ---- Alignment reference sampled from the capture --------------------------------
// The WQR text is arbitrary, and a different QR encoder can segment/encode the
// same text into different modules, so a regenerated reference could disagree
// with the printed code. Instead the module grid is read off the (perspective-
// corrected) capture itself: function modules (finders, timing, alignment,
// format, version info) are forced to their exact values — they depend only on
// version + ECC level + mask — and data modules are thresholded at the centre
// of their cell. The caller verifies the result by decoding it back to the
// same text, so a bad sample is rejected instead of used.

export function qrModules(version: number): number {
  return 17 + 4 * version;
}

export function sampleQRGrid(canvas: HTMLCanvasElement, version: number, ecl: EccLevel, mask: number): { grid: boolean[][]; contrast: number } | null {
  const n = qrModules(version);
  const px = n * BLOCK_PX;
  // Function-module template: version + ECC + mask fully determine these.
  let template: ReturnType<typeof QRCode.create>;
  try {
    template = QRCode.create('0', { version, errorCorrectionLevel: ecl, maskPattern: mask as QRCode.QRCodeMaskPattern });
  } catch {
    return null;
  }
  if (template.modules.size !== n) return null;

  const c = document.createElement('canvas');
  c.width = px;
  c.height = px;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, 0, 0, px, px);
  const { data } = ctx.getImageData(0, 0, px, px);

  const lum = new Float64Array(n * n);
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      let sum = 0;
      for (let y = row * BLOCK_PX + 2; y < row * BLOCK_PX + 6; y++) {
        for (let x = col * BLOCK_PX + 2; x < col * BLOCK_PX + 6; x++) {
          const i = (y * px + x) * 4;
          sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        }
      }
      lum[row * n + col] = sum / 16;
    }
  }

  let darkSum = 0, darkN = 0, lightSum = 0, lightN = 0;
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      if (!template.modules.isReserved(row, col)) continue;
      if (template.modules.get(row, col)) {
        darkSum += lum[row * n + col];
        darkN++;
      } else {
        lightSum += lum[row * n + col];
        lightN++;
      }
    }
  }
  if (!darkN || !lightN) return null;
  const contrast = lightSum / lightN - darkSum / darkN;
  if (!(contrast > 20)) return null; // corners off the symbol, or no contrast
  const threshold = (darkSum / darkN + lightSum / lightN) / 2;

  const grid: boolean[][] = [];
  for (let row = 0; row < n; row++) {
    const r: boolean[] = [];
    for (let col = 0; col < n; col++) r.push(template.modules.isReserved(row, col) ? !!template.modules.get(row, col) : lum[row * n + col] < threshold);
    grid.push(r);
  }
  return { grid, contrast };
}

/**
 * Clean render of a sampled module grid at exactly `px` x `px` (module edges at
 * round(i * px / n), so it works when px is not a multiple of the module count).
 * Used as the alignment reference at the signature's canonical size, so the
 * aligned frame needs no further resampling before the bits are read.
 */
export function renderQRGridAt(grid: boolean[][], px: number): HTMLCanvasElement {
  const n = grid.length;
  const c = document.createElement('canvas');
  c.width = px;
  c.height = px;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, px, px);
  ctx.fillStyle = '#000000';
  for (let row = 0; row < n; row++) {
    const y0 = Math.round((row * px) / n), y1 = Math.round(((row + 1) * px) / n);
    for (let col = 0; col < n; col++) {
      if (!grid[row][col]) continue;
      const x0 = Math.round((col * px) / n), x1 = Math.round(((col + 1) * px) / n);
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    }
  }
  return c;
}
