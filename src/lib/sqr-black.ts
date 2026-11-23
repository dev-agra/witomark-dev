// New SQR (v5-H, black modules only) frame scoring.
//
// The code is a version 5, ECC H QR (37x37 modules). Only its black modules carry
// the watermark: one bit per module, read by the scanner from the module's 8x8 DCT
// block at the 296 px alignment size ((3,1) vs (1,3)). Expected bits: mulberry32
// seeded with crc32(fingerprint ID), one per module, row-major — the black module at
// (row, col) carries bits[row*37 + col]. The scanner already supplies both strings;
// this file picks the black modules, scores the first 600 and checks the cyan box.
// Verified on the staging code 8EiQwHl8 (0.0% BER with crc32; djb2 reads ~50%). The earlier POC sample
// 1I4QL5YE used djb2 — production codes do not.
//
// Which modules are black: the decoded text re-encoded at v5/H with the code's own
// mask (read from its format bits) — the printed code, not a guess from the photo.
//
// Each frame reports wError (BER over the first 600 black modules) and, for cyan-check
// codes, colorPresent. A frame that misses the cyan check is scored BER 100 locally so
// the scan keeps going until one frame passes both checks; the real wError is still sent.
import QRCode from 'qrcode';
import { BLOCK_PX, coeffDiffs, downscaleHalving, readFormatInfo } from '@/lib/watermark-scan/core';
import type { HybridFrame, HybridMeasures } from '@/lib/watermark-scan/useWatermarkScanner';
import type { SqrCyanMark } from '@/lib/sqr-api';

export const SQR_VERSION = 5;
export const SQR_MODULES = 37;
export const SQR_BLACK_BITS = 600;
export const FAILED_BER = 100;

const CYAN_HUE: [number, number] = [160, 220];
const CYAN_MIN_STRENGTH = 0.25;
const CYAN_MIN_VALUE = 0.3;
const CYAN_MATCH_FRACTION = 0.5;
// Printed cyan reads as a light grey in luminance; the alignment reference paints the box this shade.
const CYAN_REF_GREY = '#aaaaaa';

// Row-major indices of the black modules, per decoded text (the mask comes from the code itself).
const blackCache = new Map<string, number[] | null>();

function blackModules(text: string, cropped: HTMLCanvasElement): number[] | null {
  if (blackCache.has(text)) return blackCache.get(text)!;
  const fmt = readFormatInfo(cropped, SQR_MODULES);
  if (!fmt) return null; // format bits unreadable on this frame: try the next one
  let out: number[] | null = null;
  try {
    // One byte-mode segment, like the backend's generator (the library's mixed-segment choice differs for some IDs).
    const qr = QRCode.create([{ data: new TextEncoder().encode(text), mode: 'byte' }], { version: SQR_VERSION, errorCorrectionLevel: fmt.ecl, maskPattern: fmt.mask as QRCode.QRCodeMaskPattern });
    if (qr.modules.size === SQR_MODULES) {
      out = [];
      qr.modules.data.forEach((dark, i) => {
        if (dark) out!.push(i);
      });
    }
  } catch {
    out = null; // text doesn't fit v5 at this ECC level
  }
  if (blackCache.size > 16) blackCache.clear();
  blackCache.set(text, out);
  return out;
}

function hsv(r: number, g: number, b: number) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s: mx ? d / mx : 0, v: mx / 255 };
}

/** Share of the cyan box's sample points that are really cyan (hue band, after dividing out the paper white). Any shade counts. */
function readCyan(cropped: HTMLCanvasElement, c: SqrCyanMark) {
  const W = cropped.width;
  const data = cropped.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, W, cropped.height).data;
  const mod = W / SQR_MODULES;
  const px = (x: number, y: number): [number, number, number] => {
    const i = (Math.min(W - 1, Math.max(0, Math.round(y))) * W + Math.min(W - 1, Math.max(0, Math.round(x)))) * 4;
    return [data[i], data[i + 1], data[i + 2]];
  };
  // Paper white = the brightest 15% of module centres (no quiet zone after rectification).
  const centres: [number, number, number][] = [];
  for (let r = 0; r < SQR_MODULES; r++) for (let q = 0; q < SQR_MODULES; q++) centres.push(px((q + 0.5) * mod, (r + 0.5) * mod));
  centres.sort((a, b) => b[0] + b[1] + b[2] - (a[0] + a[1] + a[2]));
  const top = centres.slice(0, Math.max(1, Math.round(centres.length * 0.15)));
  const white = [0, 1, 2].map((k) => top.reduce((sum, p) => sum + p[k], 0) / top.length);

  // 9x9 points over the inner 70% of the box (its edges blur into neighbouring modules).
  let hits = 0, n = 0;
  for (let i = 0; i < 9; i++)
    for (let j = 0; j < 9; j++) {
      const p = px((c.col + c.modulesWide * (0.15 + (0.7 * j) / 8)) * mod, (c.row + c.modulesHigh * (0.15 + (0.7 * i) / 8)) * mod);
      const t = hsv(...(p.map((x, k) => Math.min(1, x / Math.max(1, white[k])) * 255) as [number, number, number]));
      n++;
      if (t.s >= CYAN_MIN_STRENGTH && t.v >= CYAN_MIN_VALUE && t.h >= CYAN_HUE[0] && t.h <= CYAN_HUE[1]) hits++;
    }
  return hits / n;
}

/** Paints the cyan box onto the clean-QR alignment reference, so ECC correlates against what is printed. */
export function cyanPainter(c: SqrCyanMark) {
  return {
    key: `sqr-cyan|${c.col},${c.row},${c.modulesWide},${c.modulesHigh}`,
    paint: (ref: HTMLCanvasElement, _text: string, modules: number) => {
      const m = ref.width / modules;
      const g = ref.getContext('2d')!;
      g.fillStyle = CYAN_REF_GREY;
      g.fillRect(c.col * m, c.row * m, c.modulesWide * m, c.modulesHigh * m);
    },
  };
}

/**
 * Scores one frame for the scanner. `cyan` = the box to check (null: no cyan check);
 * `cyanUnreadable` = the code has the cyan check but no usable box position.
 * `ber` drives the local early stop; `measures` is what the backend gets.
 */
export function makeSqrEvaluator(cyan: SqrCyanMark | null, cyanUnreadable = false) {
  return (d: HybridFrame): { ber: number; measures: HybridMeasures; note?: string; failed?: boolean } => {
    const fail = (why: string) => ({
      ber: FAILED_BER,
      measures: { wError: FAILED_BER, nError: null, nNCC: null, colorPresent: cyan || cyanUnreadable ? false : null },
      note: `sqr: unusable frame (${why})`,
      failed: true,
    });
    if (d.modules !== SQR_MODULES) return fail(`modules ${d.modules}`);
    // The 8x bands give a ~1500 px crop; format bits and cyan are read from a 592 px copy (2 px per DCT pixel).
    const small = d.cropped.width > SQR_MODULES * BLOCK_PX * 2 ? downscaleHalving(d.cropped, SQR_MODULES * BLOCK_PX * 2) : d.cropped;
    const black = blackModules(d.text, small);
    if (!black) return fail('format bits unreadable');

    const used = black.slice(0, SQR_BLACK_BITS);
    let wrong = 0;
    for (const e of used) if (d.scanned[e] !== d.expected[e]) wrong++;
    const wError = used.length ? (100 * wrong) / used.length : FAILED_BER;
    // Average difference: per module A - B when the expected bit is 1, B - A when 0 (A = F(3,1), B = F(1,3)),
    // so a module degraded onto the wrong side counts negative. Same scale as the generator's strength.
    const diffs = coeffDiffs(d.yChannel, SQR_MODULES * BLOCK_PX);
    let sum = 0;
    for (const e of used) sum += d.expected[e] ? diffs[e] : -diffs[e];
    const avgDiff = used.length ? sum / used.length : 0;

    // Cyan check on but no box position from the details API: it can't pass here.
    let colorPresent: boolean | null = cyanUnreadable ? false : null;
    let cyanFraction = 0;
    if (cyan) {
      cyanFraction = readCyan(small, cyan);
      colorPresent = cyanFraction >= CYAN_MATCH_FRACTION;
    }
    const failed = colorPresent === false;
    const note =
      `sqr: wm ${wError.toFixed(2)}% avg diff ${avgDiff.toFixed(1)} over ${used.length} of ${black.length} black modules` +
      (used.length < SQR_BLACK_BITS ? ' (fewer than 600!)' : '') +
      (cyan ? ` · cyan ${cyanFraction.toFixed(2)}${failed ? ' -> FAIL (cyan)' : ''}` : '');
    return { ber: failed ? FAILED_BER : wError, measures: { wError: Number(wError.toFixed(2)), nError: null, nNCC: null, colorPresent, avgDiff: Number(avgDiff.toFixed(2)) }, note, failed };
  };
}
