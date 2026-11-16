// Live-scan guidance gates: marker SIZE and MOTION. Pure functions, no DOM,
// so they can be checked against real sample photos without a camera.
//
// These drive on-screen guidance and diagnostics only. They deliberately do
// NOT block decoding: a decode is RS-validated and costs ~20-60ms, so wrongly
// skipping a decodable frame is worse than decoding a hopeless one. They
// become hard gates later, for choosing which frames are worth collecting for
// multi-frame escalation.
//
// Every threshold below is PROVISIONAL — set from the real sample photos
// (see the size note) or marked as needing on-device calibration.

import { G, CELL_PX } from "./aztec-marker";
import { sampleBilinear } from "./aztec-detector";

export type SizeState = "unknown" | "too_small" | "ok" | "too_big";

/** Marker side in the same pixel space as `scale` (scale = px per native unit). */
export function markerSidePx(scale: number): number {
  return G * CELL_PX * scale;
}

/** Pixels per marker cell in the decode canvas. */
export function pxPerCell(scale: number): number {
  return CELL_PX * scale;
}

// Capture range, SQR-style: the marker's side in the camera frame, in native video pixels. Below SIZE_MIN_PX
// the user is told to move closer, above SIZE_MAX_PX to move back; SIZE_IDEAL_PX sets the green guide box.
// Guidance only: the camera zoom is never changed automatically.
export const SIZE_MIN_PX = 340;
export const SIZE_IDEAL_PX = 420;
export const SIZE_MAX_PX = 500;

export function evaluateSize(scale: number | null, _guideSidePx?: number): SizeState {
  void _guideSidePx;
  if (scale === null || !Number.isFinite(scale) || scale <= 0) return "unknown";
  const side = markerSidePx(scale);
  if (side < SIZE_MIN_PX) return "too_small";
  if (side > SIZE_MAX_PX) return "too_big";
  return "ok";
}

// ── Motion ──────────────────────────────────────────────────────────────
// Center/scale jitter between consecutive ticks, in marker-native units so
// the limit means the same thing at any distance. PROVISIONAL: no live video
// was available to calibrate these; read them off the ?debug overlay on a
// real device and tune.
export const MAX_JITTER_CELLS = 0.75;     // center movement per tick, in cells
export const MAX_SCALE_CHANGE = 0.06;     // |scale ratio - 1| per tick
export const STEADY_TICKS = 2;            // consecutive stable comparisons

export interface MotionSample { cx: number; cy: number; scale: number; thumb: Uint8Array | null }

export interface MotionReading {
  jitterCells: number | null;
  scaleChange: number | null;
  /** Mean absolute difference of mean-normalized thumbnails (0-255). Logged
   *  only — not used for decisions until calibrated on real video. */
  thumbDiff: number | null;
  stableTicks: number;
  /** The latest tick-to-tick comparison was within limits. */
  stableNow: boolean;
  /** Stable for STEADY_TICKS comparisons in a row (for later hard gating). */
  steady: boolean;
}

export class MotionTracker {
  private prev: MotionSample | null = null;
  private stableTicks = 0;

  reset() { this.prev = null; this.stableTicks = 0; }

  push(s: MotionSample): MotionReading {
    const p = this.prev;
    this.prev = s;
    if (!p) { this.stableTicks = 0; return { jitterCells: null, scaleChange: null, thumbDiff: null, stableTicks: 0, stableNow: true, steady: false }; }
    const jitterCells = Math.hypot(s.cx - p.cx, s.cy - p.cy) / pxPerCell(Math.min(s.scale, p.scale));
    const scaleChange = Math.abs(s.scale / p.scale - 1);
    const thumbDiff = s.thumb && p.thumb ? thumbnailDiff(s.thumb, p.thumb) : null;
    const stable = jitterCells <= MAX_JITTER_CELLS && scaleChange <= MAX_SCALE_CHANGE;
    this.stableTicks = stable ? this.stableTicks + 1 : 0;
    return { jitterCells, scaleChange, thumbDiff, stableTicks: this.stableTicks, stableNow: stable, steady: this.stableTicks >= STEADY_TICKS };
  }
}

const THUMB_N = 24;

/** N x N brightness thumbnail of a square region (the guide box). */
export function makeThumb(gray: Uint8Array | Uint8ClampedArray, width: number, cx: number, cy: number, halfSide: number): Uint8Array {
  const out = new Uint8Array(THUMB_N * THUMB_N);
  const step = (halfSide * 2) / THUMB_N;
  const x0 = cx - halfSide + step / 2, y0 = cy - halfSide + step / 2;
  for (let j = 0; j < THUMB_N; j++) {
    for (let i = 0; i < THUMB_N; i++) out[j * THUMB_N + i] = sampleBilinear(gray, width, x0 + i * step, y0 + j * step);
  }
  return out;
}

function thumbnailDiff(a: Uint8Array, b: Uint8Array): number {
  let ma = 0, mb = 0;
  for (let i = 0; i < a.length; i++) { ma += a[i]; mb += b[i]; }
  ma /= a.length; mb /= a.length;
  let d = 0;
  for (let i = 0; i < a.length; i++) d += Math.abs((a[i] - ma) - (b[i] - mb));
  return d / a.length;
}

// ── Blur ────────────────────────────────────────────────────────────────
// Thresholds on the outer ring's 20-80% edge rise, in cells (sharpness.ts).
// Measured by progressively blurring real decodable photos (m2, m3): the
// standard decode is lost at ~0.32, the registration fallback extends that to
// ~0.36 (m3 still decodes at 0.36), and beyond that the marker can no longer
// even be located. Sharp captures sit at 0.06-0.12. NOTE the real failing
// samples (m1, n1-n3) measure 0.11-0.16, i.e. sharp — their failure was
// misregistration, not blur, so this gate does not fire on them.
export type BlurState = "unknown" | "sharp" | "soft" | "blurry";
export const BLUR_SOFT_EDGE = 0.30;
export const BLUR_HOPELESS_EDGE = 0.37;

export function evaluateBlur(edgeWidthCells: number | null): BlurState {
  if (edgeWidthCells === null || !Number.isFinite(edgeWidthCells)) return "unknown";
  if (edgeWidthCells >= BLUR_HOPELESS_EDGE) return "blurry";
  if (edgeWidthCells >= BLUR_SOFT_EDGE) return "soft"; // decodes, but only via the fallback
  return "sharp";
}

// ── Guidance ────────────────────────────────────────────────────────────
export type Guidance = "move_closer" | "move_back" | "hold_steady" | "refocus" | null;

/** Priority: size first (nothing else matters if the marker is out of range),
 *  then motion. `null` = nothing to tell the user. */
export function chooseGuidance(size: SizeState, motion: MotionReading | null, blur: BlurState = "unknown"): Guidance {
  if (size === "too_small") return "move_closer";
  if (size === "too_big") return "move_back";
  // Keyed on the LATEST comparison, not on `steady`: requiring two stable
  // ticks first made "Hold steady" flash at the start of every scan.
  if (size === "ok" && motion && !motion.stableNow) return "hold_steady";
  if (size === "ok" && blur === "blurry") return "refocus";
  return null;
}

export const GUIDANCE_TEXT: Record<Exclude<Guidance, null>, string> = {
  move_closer: "Move closer",
  move_back: "Move back",
  hold_steady: "Hold steady",
  refocus: "Blurry — hold steady to focus",
};
