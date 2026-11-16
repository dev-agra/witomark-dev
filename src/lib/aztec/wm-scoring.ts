// Constants and types for the per-frame watermark scores (SQR-style scan).
//
// Scan rule: each frame is aligned at 320 px and read at 160 px; the scan stops at the first frame whose BER is
// at or below the threshold, otherwise after WM_MAX_FRAMES scored frames. A frame that does not align
// (correlation below 0.5) is skipped and does not count as scored.

/** BER (%) at or below which a frame passes. Fixed for now; SQR reads it per code from its backend. */
export const WM_BER_THRESHOLD = 32;
/** Scored frames after which the scan gives up. */
export const WM_MAX_FRAMES = 20;
/** Scan time limit with no result, ms. */
export const WM_SCAN_TIMEOUT_MS = 30000;

export interface ScoredFrame {
  index: number;
  rho: number | null;
  ber: number;
  ms: number;
  init: string;
}

/** Index of the first frame at or below the threshold, or null. */
export function firstBelow(frames: ScoredFrame[], threshold: number): number | null {
  const f = frames.find((x) => x.ber <= threshold);
  return f ? f.index : null;
}

export function bestBer(frames: ScoredFrame[]): { ber: number; index: number } | null {
  let best: { ber: number; index: number } | null = null;
  for (const f of frames) if (!best || f.ber < best.ber) best = { ber: f.ber, index: f.index };
  return best;
}
