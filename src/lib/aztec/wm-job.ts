// One unit of watermark work, shared by the worker and the main-thread fallback.
//
// "frame": a native-resolution crop of the marker plus the pose our detector found for it. The job aligns the
// crop to the clean marker at 320 x 320 (perspective-aware), then reads the watermark at 160 x 160 and returns the BER.
// "reread": re-read an already aligned 320 x 320 image with another coefficient pair (no new alignment).

import { computeOtsuThreshold, fitHomographyFromBoundary } from "./aztec-detector";
import { alignMarker, readWatermark, type Mat3, type WmGeometry } from "./wm-align";
import type { CoeffPair } from "./watermark";

export type WmJob =
  | { kind: "frame"; gray: Uint8ClampedArray; w: number; pose: WmGeometry; id: string; seed: string; pair: CoeffPair }
  | { kind: "reread"; aligned: Uint8ClampedArray; id: string; pair: CoeffPair };

export interface WmResult {
  ok: boolean;
  reason?: string;
  rho: number | null;
  ber: number | null;
  /** Aligned marker, 320 x 320 grayscale (frame jobs). */
  aligned: Uint8ClampedArray | null;
  /** Aligned-px -> crop-px matrix, to warp the colour crop the same way. */
  H: Mat3 | null;
  init?: "homography" | "similarity";
  iterations: number;
  ms: number;
}

export function processJob(job: WmJob): WmResult {
  if (job.kind === "reread") {
    const { ber } = readWatermark(job.aligned, job.id, job.pair);
    return { ok: true, rho: null, ber, aligned: job.aligned, H: null, iterations: 0, ms: 0 };
  }
  const { gray, w, pose, id, seed, pair } = job;
  const a = alignMarker(gray, w, pose, id, seed, () => {
    // the detector's homography from the outer ring's boundary (only computed when the plain pose is not enough)
    try { return fitHomographyFromBoundary(gray, w, pose.cx, pose.cy, pose.rotationRad, pose.scale, computeOtsuThreshold(gray)); } catch { return null; }
  });
  if (!a.ok || !a.aligned) return { ok: false, reason: a.reason, rho: a.rho, ber: null, aligned: null, H: null, init: a.init, iterations: a.iterations, ms: a.ms };
  const { ber } = readWatermark(a.aligned, id, pair);
  return { ok: true, rho: a.rho, ber, aligned: a.aligned, H: a.H, init: a.init, iterations: a.iterations, ms: a.ms };
}
