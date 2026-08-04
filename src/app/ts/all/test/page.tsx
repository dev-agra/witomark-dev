/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

// TS FINGERPRINT — /ts/all/test — FIELD TEST of vanilla-JS detection
// (Otsu binarise + connected-components) inside the REAL end-to-end pipeline
// (capture → letter resolution → ECC align/extract → auth POST), not just the
// isolated /ts/lab benchmark. This is a copy of /ts/all with ONLY the
// `detectMarker` function (and the cvLoaded gate on startCamera, since
// detection no longer needs it — see both for the full reasoning) changed.
// /ts/all and /ts/[companyId] are UNTOUCHED — this route exists purely so the
// validated detector can be exercised against real backend responses (BER
// scoring, corner-code parity, etc.) without any risk to production traffic.
// Delete this route (or fold detectMarker + the cvLoaded fix back into
// /ts/all and /ts/[companyId], ideally via a shared src/lib/ts-detection.ts to
// kill the 3-way duplication) once the field test is done.
//
// TS FINGERPRINT — self-decoding marker family, distinct from CM/DM/QR.
//
// Self-decoding marker family, distinct from CM/DM/QR. Built directly from the
// proven cm/[fingerprintId]/[markerSizeLetter] page's camera bootstrap,
// detectMarker, rAF loop, and ECC pipeline (copied verbatim, unchanged). The
// marker-size letter isn't a route param here — it's read from the corner
// data-cells (src/lib/cm-corner-code.ts) as a BATCH step after capture:
//
//   1. Capture 20 RAW frames (detect + crop only — no letter-reading interleaved).
//   2. Warp all 20 to a fixed size and sample BOTH corner copies each → 40 reads.
//   3. Discard any read that fails the parity check outright.
//   4. Per-bit majority vote across the survivors → one consensus code → letter.
//   5. Re-warp the SAME 20 raw frames at the real per-letter alignmentSize, ECC
//      align (against a reference that now also renders the corner data-blocks,
//      not just the plain frame — a more faithful template for ECC to lock onto),
//      binarise, extract.
//   6. POST the raw per-frame grids to /fingerprints/ts-authentication/ (see
//      TS_FRONTEND_API.md + src/lib/ts-frame-api.ts). Per that spec, the client
//      sends NEITHER fingerprint_id NOR the setting letter — TS is self-decoding,
//      the backend recovers both from the frames and doesn't trust either from
//      the client. The letter resolved in steps 2-4 is used ONLY locally, to
//      know which grid size to binarise to before sending.
//
// Trusting a 40-sample majority instead of the first single successful read is far
// more robust against any one frame being blurred/misaligned.


import React, { useRef, useState, useEffect } from "react";
import Image from "next/image";
import { Loader } from "lucide-react";
import { getUserLocation, checkLocationPermission, Coordinates } from "@/utils/location";
import { selectCameraForTS, type TSCameraTier } from "@/lib/camera";
import { TS_BASE_URL } from "@/utils/constants";
import { MARKER_SIZE_MAP as CM_MARKER_SIZE_MAP } from "@/constants/cm";
import { sampleTwoCopies, lookupCode, passesParityGate, majorityVoteBinary, drawCornerBlocks, DEFAULT_GEOM, exactCornerCells, hasEvenParity } from "@/lib/cm-corner-code";
import { buildTSRequestBody, sendTSRequestBody, computeTSFrameMetadata, type TSAuthResponse } from "@/lib/ts-frame-api";
import { useDebug } from "@/lib/debug-context";
import { drawGuideMessage } from "@/lib/scanner-ui";

declare global {
  interface Window { cv: any; }
}

type SizeConfig = (typeof CM_MARKER_SIZE_MAP)[string];

// ─── ECC helpers (verbatim from the proven CM page) ──────────────────────────

function eccCanvasToGray(canvas: HTMLCanvasElement, W: number, H: number): Float32Array {
  const raw = canvas.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, W, H).data;
  const out = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++)
    out[i] = (0.2126 * raw[i * 4] + 0.7152 * raw[i * 4 + 1] + 0.0722 * raw[i * 4 + 2]) / 255;
  return out;
}

function eccVecNorm(v: Float32Array): { u: Float32Array; norm: number } {
  const n = v.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += v[i];
  mean /= n;
  const u = new Float32Array(n);
  let norm2 = 0;
  for (let i = 0; i < n; i++) { u[i] = v[i] - mean; norm2 += u[i] * u[i]; }
  const norm = Math.sqrt(norm2);
  if (norm < 1e-12) return { u, norm: 0 };
  const invNorm = 1 / norm;
  for (let i = 0; i < n; i++) u[i] *= invNorm;
  return { u, norm };
}

function eccDot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = a.length;
  const n4 = n & ~3;
  for (let i = 0; i < n4; i += 4)
    s += a[i]*b[i] + a[i+1]*b[i+1] + a[i+2]*b[i+2] + a[i+3]*b[i+3];
  for (let i = n4; i < n; i++) s += a[i] * b[i];
  return s;
}

function eccWarpAffine(test: Float32Array, W: number, H: number, p: number[]): Float32Array {
  const out = new Float32Array(W * H);
  const p0=p[0],p1=p[1],p2=p[2],p3=p[3],p4=p[4],p5=p[5];
  const Wm1 = W - 1, Hm1 = H - 1;
  for (let y = 0; y < H; y++) {
    const base = y * W;
    const ry = p1*y + p2;
    const sy_base = p4*y + p5;
    for (let x = 0; x < W; x++) {
      const sx = p0*x + ry;
      const sy = p3*x + sy_base;
      if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
      const x0 = sx | 0, y0 = sy | 0;
      const x1 = x0 < Wm1 ? x0+1 : Wm1;
      const y1 = y0 < Hm1 ? y0+1 : Hm1;
      const fx = sx - x0, fy = sy - y0;
      const ifx = 1 - fx, ify = 1 - fy;
      out[base+x] = test[y0*W+x0]*ifx*ify + test[y0*W+x1]*fx*ify
                  + test[y1*W+x0]*ifx*fy  + test[y1*W+x1]*fx*fy;
    }
  }
  return out;
}

function eccGradient(f: Float32Array, W: number, H: number): { gx: Float32Array; gy: Float32Array } {
  const gx = new Float32Array(W * H), gy = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const rowP = y < H-1 ? row+W : row;
    const rowM = y > 0   ? row-W : row;
    for (let x = 0; x < W; x++) {
      const xp = x < W-1 ? x+1 : x, xm = x > 0 ? x-1 : x;
      gx[row+x] = (f[row+xp] - f[row+xm]) * 0.5;
      gy[row+x] = (f[rowP+x] - f[rowM+x]) * 0.5;
    }
  }
  return { gx, gy };
}

function eccSolve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = new Float64Array(n * (n + 1));
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) M[r*(n+1)+c] = A[r][c];
    M[r*(n+1)+n] = b[r];
  }
  for (let col = 0; col < n; col++) {
    let pivRow = col, pivVal = Math.abs(M[col*(n+1)+col]);
    for (let row = col+1; row < n; row++) {
      const v = Math.abs(M[row*(n+1)+col]);
      if (v > pivVal) { pivVal = v; pivRow = row; }
    }
    if (pivRow !== col) {
      for (let j = col; j <= n; j++) {
        const tmp = M[col*(n+1)+j]; M[col*(n+1)+j] = M[pivRow*(n+1)+j]; M[pivRow*(n+1)+j] = tmp;
      }
    }
    if (Math.abs(M[col*(n+1)+col]) < 1e-14) return null;
    const inv = 1 / M[col*(n+1)+col];
    for (let j = col; j <= n; j++) M[col*(n+1)+j] *= inv;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const fac = M[row*(n+1)+col];
      if (fac === 0) continue;
      for (let j = col; j <= n; j++) M[row*(n+1)+j] -= fac * M[col*(n+1)+j];
    }
  }
  const sol: number[] = [];
  for (let r = 0; r < n; r++) sol.push(M[r*(n+1)+n]);
  return sol;
}

function eccIterate(
  T_n: Float32Array, test: Float32Array, W: number, H: number, p: number[]
): { p: number[]; rho: number; delta: number } | null {
  const n = W * H;
  const Iw = eccWarpAffine(test, W, H, p);
  const { u: I_n, norm: normI } = eccVecNorm(Iw);
  if (normI < 1e-10) return null;

  const { gx, gy } = eccGradient(Iw, W, H);
  const invNormI = 1 / normI;
  for (let i = 0; i < n; i++) { gx[i] *= invNormI; gy[i] *= invNormI; }

  const J0=new Float32Array(n),J1=new Float32Array(n),J2=new Float32Array(n);
  const J3=new Float32Array(n),J4=new Float32Array(n),J5=new Float32Array(n);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const i = row + x, gxi = gx[i], gyi = gy[i];
      J0[i]=gxi*x; J1[i]=gxi*y; J2[i]=gxi;
      J3[i]=gyi*x; J4[i]=gyi*y; J5[i]=gyi;
    }
  }
  const J = [J0,J1,J2,J3,J4,J5];

  const rho = eccDot(T_n, I_n);
  const JtT = J.map(col => eccDot(col, T_n));
  const JtI = J.map(col => eccDot(col, I_n));

  const Hmat: number[][] = [];
  for (let k = 0; k < 6; k++) {
    const row: number[] = [];
    for (let l = 0; l < 6; l++) {
      row.push(eccDot(J[k], J[l]) - JtI[k] * JtI[l]);
    }
    Hmat.push(row);
  }
  const rhs = JtT.map((v, k) => v - rho * JtI[k]);
  const dp = eccSolve(Hmat, rhs);
  if (!dp) return null;

  const newP = p.map((v, k) => v + dp[k]);
  let d2 = 0; for (let k = 0; k < 6; k++) d2 += dp[k]*dp[k];
  return { p: newP, rho, delta: Math.sqrt(d2) };
}

function eccGrayToCanvas(gray: Float32Array, W: number, H: number): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = W; out.height = H;
  const ctx = out.getContext('2d')!;
  const id = ctx.createImageData(W, H);
  const d = id.data;
  for (let i = 0; i < W * H; i++) {
    const v = (Math.max(0, Math.min(1, gray[i])) * 255 + 0.5) | 0;
    const p = i * 4;
    d[p] = v; d[p+1] = v; d[p+2] = v; d[p+3] = 255;
  }
  ctx.putImageData(id, 0, 0);
  return out;
}

// Requested camera capture resolution (square "ideal"; the browser picks the
// closest mode the hardware supports). Detection always downsamples to
// DETECTION_MAX below regardless of this, so this value does NOT change
// detection cost — what it controls is CAPTURE quality, i.e. how many real
// pixels the uploaded fingerprint grid is read from. Just the STARTING/
// fallback value now: startCamera() overwrites cameraIdealPxRef with
// whichever tier selectCameraForTS matches (1080 or 3000) before the real
// capture stream opens. Also still live-tunable from the debug panel's
// Camera feed card, which applies AFTER the tier already set it.
const CAMERA_IDEAL_PX = 1080;

// Expected marker size, in NATIVE camera pixels. These are STARTING VALUES —
// override them live from the debug panel's Detection range inputs.
//
// Heads-up: they're in native px, so they're coupled to CAMERA_IDEAL_PX above.
// These defaults were calibrated at 3000px capture; at a given scanning
// distance the marker occupies a roughly fixed FRACTION of the frame (~17-23%),
// so at 1080px capture the equivalent window is around 180-250px. Tune in the
// debug panel and read the "Median detected size" line to see where you land.
const DEFAULT_MIN_PX    = 460;
const DEFAULT_MAX_PX    = 540;
const DEFAULT_TARGET_PX = 500;
const GRID_FRAMES       = 20;
// Ignore captures for this long after the detection loop starts. The camera's
// autofocus/auto-exposure are still physically settling at that point:
// applyConstraints() resolves when the constraint is ACCEPTED, not when the
// lens has actually finished adjusting, so the first captures land soft or
// mis-exposed. That showed up as frame #1 consistently being the worst of the
// 20 (and the one frame whose bl/br corner decode disagreed with the rest).
// Only applies to a fresh camera start — a re-scan reuses the already-settled
// stream, so `loopStartRef` is deliberately NOT reset there.
const WARMUP_MS = 600;
// If nothing's been detected for this long while frames are already
// captured, discard progress and start over — covers "moved the camera away
// mid-scan, came back to a different marker (or nothing at all)". Not an
// identity check (TS can't do that client-side — see the corner-code-only
// discussion this session); this only catches a SUSTAINED, complete loss of
// tracking, not a smooth pan between two markers that never drops detection.
const LOST_TRACKING_MS = 2000;

// ─── Border-ring probe (uniqueness gate) ─────────────────────────────────────
// The nested 1:7 inner-square check ALONE cannot tell our marker apart from a
// QR code, and that's structural rather than bad luck: a QR of version V is
// (17 + 4V) modules across with 7-module finder patterns, so V=8 gives
// 7/49 = EXACTLY 1/7 — a dead-on match for our expected ratio, with roughly
// V6–V14 landing inside the ±50% tolerance. A QR's dark modules also
// flood-fill into one large ~square blob, so every other gate passes too, and
// its finder pattern is a genuine nested darker square. Hence: false positives
// on QR codes.
//
// What actually distinguishes our marker is that its border is a CONTINUOUS
// SOLID ring. A QR's perimeter is alternating light/dark modules, so sampling
// along it comes back ~half light. Probing the border is cheap (a few dozen
// pixel reads, no extra passes) and needs no per-letter knowledge, since
// borderWidth/markerSize is ~8.4-8.6% for every size letter a–t.
//
// Inset to the border's mid-thickness (~half of 8.6%).
const BORDER_PROBE_INSET = 0.043;
// Fraction of samples along ONE edge that must read dark for that edge to pass.
const BORDER_EDGE_DARK_MIN = 0.8;
// How many of the 4 edges must pass. Deliberately 3, not 4: glare or motion
// blur can wash out a single edge of a genuine marker, and demanding all four
// would turn that into a false NEGATIVE. A QR fails on all four, so 3-of-4
// still separates them cleanly.
const BORDER_EDGES_REQUIRED = 3;
const BORDER_SAMPLES_PER_EDGE = 12;

// ─── Inner alignment-square size gate ────────────────────────────────────────
// Size of the inner alignment square relative to the marker's OUTER side.
//
// The REAL value, computed from src/constants/cm.ts
// (smallBlackSquareSize / markerSize) across all 20 letters, is 0.168-0.177 —
// mean 0.1725, i.e. about 1:5.8. The old code used 14/98 = 0.1429 (1:7), which
// matches NO letter in the table; its origin is unknown and it was inherited
// verbatim from CM. Centring on 0.1429 left the genuine square sitting ~1.2×
// above the expected value, so the usable window was lopsided: only 1.25×
// headroom before rejection above, but 2.4× below.
//
// A band expressed as "1:6 to 1:8" would REJECT EVERY LETTER — the real square
// is larger than 1/6 (1:5.67 at the extreme), so 1/6 is already past the top of
// the real range. Any band must contain ~0.168-0.177.
// Accepted band, expressed directly as the ratio it represents: the square must
// be between 1/7 and 1/5 of the marker's outer side. Written as explicit bounds
// rather than centre±tolerance so the code reads as the intent ("1:5 to 1:7").
//
// Contains all 20 letters (0.168-0.177) with margin: ~15% shrink allowed at the
// small end, ~13% growth at the large end.
//
// Big tightening vs what came before: the old 14/98 ±50% accepted 0.071-0.214,
// which let QR versions 4 THROUGH 20 pass (17 of 40). This admits only V5-V7.
// It CANNOT exclude QR entirely — V6's finder/total is 0.171, essentially
// identical to our real 0.172, so no band that keeps real markers can reject
// V6. The border-ring probe above is what actually separates those.
//
// TUNING RISK: the ~13% upper margin is the tight side. Flood-fill merges the
// alignment square with any touching interior noise, which inflates its measured
// bbox — if that exceeds 1/5 the square is rejected, no inner match is found,
// and the whole frame is lost. Watch hit rate, and the `inner=` value logged per
// detection (it reports the ratio actually measured) before tightening further.
const INNER_RATIO_MIN = 1 / 7;   // 0.1429
const INNER_RATIO_MAX = 1 / 5;   // 0.2000

// Binarisation methods available in the debug panel — see binarizeAndExtract.
type BinMode = 'cm' | 'adaptive-wide' | 'fixed128' | 'otsu';
const BIN_MODES: Array<{ id: BinMode; label: string }> = [
  { id: 'cm',            label: 'CM (adaptive 17)' },
  { id: 'adaptive-wide', label: 'Adaptive (wide block)' },
  { id: 'fixed128',      label: 'Fixed 128' },
  { id: 'otsu',          label: 'Otsu' },
];

// Binarization sweep — same 10×10 Adaptive Gaussian (blockSize, C) grid as the
// CM binarization experiment (fasiculus-cm/expt), reused here instead of
// reimplemented so results are comparable across marker families.
const BIN_SWEEP_BLOCK_SIZES = [3, 5, 7, 9, 11, 13, 15, 17, 19, 21];
const BIN_SWEEP_C_VALUES    = [-5, -3, -1, 0, 1, 2, 3, 5, 7, 10];
type BinSweepConfig = { blockSize: number; C: number; label: string };
const BIN_SWEEP_CONFIGS: BinSweepConfig[] = BIN_SWEEP_BLOCK_SIZES.flatMap(bs =>
  BIN_SWEEP_C_VALUES.map(c => ({ blockSize: bs, C: c, label: `gauss-${bs}-${c}` }))
);
// Longer side of the detection canvas the video is downscaled to before
// OpenCV contour-finding. Aspect-ratio-preserving (see loop()/detectMarker) —
// NOT a fixed 600x600 square, since real camera streams are essentially never
// actually square even when a square "ideal" is requested.
const DETECTION_MAX     = 600;
// Only candidate quads whose bounding box fits within this window (native
// video px, centered on the frame — roughly matching where the on-screen
// guide box is drawn, plus margin for imperfect aiming) are considered at
// all. Without this, ANY large rectangle in view — a monitor bezel, a
// doorframe, a laptop lid — is just another plausible 4-corner quad and can
// get mistaken for the marker's outer border, especially when testing against
// a marker displayed on a screen instead of printed.
const GUIDE_WINDOW_HALF_PX = DEFAULT_MAX_PX * 1.4;
// Fixed warp size for reading the corner letter — independent of the (not yet
// known) per-letter alignmentSize. Matches the geometry DEFAULT_GEOM was
// calibrated against (70×70 normalised space, scaled ×8).
const LETTER_OUT = 70 * 8;

// ─── Vanilla-JS detector — validated in /ts/lab against the OpenCV baseline ──
// Otsu binarise + connected-components, REPLACING Canny + findContours for live
// detection only (Stage 1/2 processing below still uses OpenCV for ECC align +
// grid extraction — this only changes how the marker is FOUND per frame).
//
// Across 4 field sessions in the lab (250+ both-detected frames): vanilla was
// ~1.4-1.5× faster on median per-frame cost, had a meaningfully higher hit
// rate, and — the important part — when the two disagreed on where the marker
// was, it was consistently OpenCV drifting onto a LARGER object (its median
// detected size was repeatedly outside the configured range; visually it was
// tracking past the marker's own border, e.g. onto a card edge). Root cause:
// Canny finds edges regardless of which side is dark, so a light card's
// silhouette against a darker background is just as valid an "outer quad" to
// it as the marker's own black ring. Thresholding only marks genuinely dark
// pixels as foreground, so a light card can't become a candidate at all.
//
// The nested inner-square match (see INNER_RATIO — the marker's real geometry,
// ~0.1725 / 1:5.8, NOT the 14/98 the OpenCV path assumed)
// is REQUIRED here, not optional, exactly like the OpenCV path always required
// it — an earlier version of this detector treated the inner match as
// orientation-only decoration and would accept any correctly-sized dark blob
// as "the marker", which defeats the whole point of the nested design (telling
// a real marker apart from a plain dark square — phone case, picture frame,
// monitor bezel). If a candidate has no matching inner square it's rejected
// and the next-largest dark candidate is tried, rather than giving up.
//
// KNOWN UNTESTED RISK: a marker against a background dark enough to fall on
// the same side of Otsu's threshold as the marker's own ring could flood-fill
// into one merged blob with no clean corners — Canny doesn't have this exact
// failure mode since it tracks edges, not absolute darkness. Not yet observed
// in testing; flagging because it's a real mechanism, not a hypothetical.

type VanillaBuffers = {
  w: number; h: number;
  gray: Uint8Array;
  bin: Uint8Array;
  stack: Int32Array;
  hist: Int32Array;
};

function ensureVanillaBuffers(ref: React.MutableRefObject<VanillaBuffers | null>, w: number, h: number): VanillaBuffers {
  const cur = ref.current;
  if (cur && cur.w === w && cur.h === h) return cur;
  const next: VanillaBuffers = {
    w, h,
    gray: new Uint8Array(w * h),
    bin: new Uint8Array(w * h),
    stack: new Int32Array(w * h),
    hist: new Int32Array(256),
  };
  ref.current = next;
  return next;
}

function otsuFromHistogram(hist: Int32Array, total: number): number {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, varMax = -1, threshold = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const varBetween = wB * wF * (mB - mF) * (mB - mF);
    if (varBetween > varMax) { varMax = varBetween; threshold = t; }
  }
  return threshold;
}

// Components smaller than this (in detection-canvas px) are ignored outright
// — the marker's ring and inner square are both far above this even at the
// smallest supported marker size, while interior noise specks are far below.
const MIN_COMPONENT_PX = 40;


type VanillaComponent = {
  size: number;
  minX: number; maxX: number; minY: number; maxY: number;
  // Corner extremes — for a rotated square, TL/BR are the extremes of (x+y)
  // and TR/BL the extremes of (x-y). Works for a hollow ring too, since the
  // extremes still land on the outer boundary's corners.
  tl: { x: number; y: number }; tr: { x: number; y: number };
  br: { x: number; y: number }; bl: { x: number; y: number };
};

// ─────────────────────────────────────────────────────────────────────────────

const TSVanillaDetectionTestPage = () => {
  // Resolved once the batch letter-resolution step runs — replaces the
  // route-param sizeConfig. Null until all 20 frames have been processed.
  const cfgRef = useRef<SizeConfig | null>(null);
  // Aligned canvases from the LAST completed scan's Stage 2, kept around
  // (rather than discarded per-frame as before) so the binarization sweep
  // debug action can re-binarize the SAME frames at 100 different configs
  // without redoing detection/perspective/ECC-align. Cleared in reset().
  const alignedFramesRef = useRef<HTMLCanvasElement[]>([]);

  const videoRef    = useRef<HTMLVideoElement>(null);
  const canvasRef   = useRef<HTMLCanvasElement>(null);
  const overlayRef  = useRef<HTMLCanvasElement>(null);

  const [status, setStatus] = useState<"init"|"capturing"|"processing"|"done"|"error">("init");
  // Sub-label shown during "processing" — three stages now happen there:
  // resolving the marker size, extracting the grid, then authenticating with
  // the real TS backend.
  const [processingStage, setProcessingStage] = useState<"resolving" | "extracting" | "authenticating">("resolving");
  const [authResponse, setAuthResponse] = useState<TSAuthResponse | null>(null);
  const [showScanner, setShowScanner] = useState(false);
  const [cvLoaded, setCvLoaded] = useState(false);
  const [videoDimensions, setVideoDimensions] = useState<{width:number;height:number}|null>(null);
  const [zoomLevel, setZoomLevel]   = useState(1);
  const [zoomRange, setZoomRange]   = useState({ min: 1, max: 8 });
  const activeTrackRef = useRef<MediaStreamTrack | null>(null);

  // Camera device selection — debug-only manual override of the auto-ranked
  // camera choice (see rankCamera). Populated once startCamera enumerates.
  const [availableCameras, setAvailableCameras] = useState<MediaDeviceInfo[]>([]);
  const [selectedCameraId, setSelectedCameraId] = useState<string | null>(null);
  const [bestCameraId, setBestCameraId] = useState<string | null>(null);

  // Detection range — debug-only live override of the DEFAULT_MIN_PX /
  // DEFAULT_TARGET_PX / DEFAULT_MAX_PX constants. Min/max feed minPxRef /
  // maxPxRef directly (read every detection frame); ideal only affects the
  // on-screen guide box's size.
  const [minPxOverride, setMinPxOverride] = useState(DEFAULT_MIN_PX);
  const [idealPxOverride, setIdealPxOverride] = useState(DEFAULT_TARGET_PX);
  const [maxPxOverride, setMaxPxOverride] = useState(DEFAULT_MAX_PX);

  // Minimum gap, in ms, between actual detection runs (the dctx draw +
  // getImageData + detectMarker work in loop()). NOT previously a real
  // setting — the loop runs on requestAnimationFrame and detected on every
  // single tick, uncapped. This throttle is new: it lets detection cadence be
  // tested independently of display refresh rate. 120ms is the starting
  // default to test around, not a prior measured value.
  const DETECT_INTERVAL_DEFAULT_MS = 120;
  const [detectIntervalMs, setDetectIntervalMs] = useState(DETECT_INTERVAL_DEFAULT_MS);
  const detectIntervalRef = useRef(DETECT_INTERVAL_DEFAULT_MS);
  const lastDetectAtRef = useRef(0);

  // Requested camera capture resolution — read by startCamera/switchCamera at
  // getUserMedia time, so changing it mid-session needs the stream restarted
  // (applyCameraFeedSize below does that, reusing switchCamera on the
  // currently selected device).
  const [cameraIdealPxOverride, setCameraIdealPxOverride] = useState(CAMERA_IDEAL_PX);
  const cameraIdealPxRef = useRef(CAMERA_IDEAL_PX);
  const cameraFeedPxInputRef = useRef<HTMLInputElement>(null);

  // Classifies the current status==='error' card into one of the 3 branded
  // error variants (Invalid Dense Code / Unstable Internet / Something went
  // wrong) — set alongside each setErrorMsg call.
  const [errorKind, setErrorKind] = useState<"invalid" | "network" | "generic" | "device_unsupported">("generic");
  // Set once per startCamera() call, from the tiered selection in
  // selectCameraForTS — read by onVideoReady to hard-enforce the tier's
  // resolution/zoom. NOT consulted by switchCamera's manual debug override,
  // which deliberately bypasses the tier system entirely (see onVideoReady's
  // enforceTier param).
  const tsCameraTierRef = useRef<TSCameraTier | null>(null);

  // Shown as a sub-banner under the "Verifying…" card when stage 3
  // (authenticating) is taking unusually long.
  const [slowNetwork, setSlowNetwork] = useState(false);
  const slowNetworkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // "READ MORE" toggle for the real product description card on a genuine result.
  const [productExpanded, setProductExpanded] = useState(false);

  const [letter, setLetter] = useState<string | null>(null);
  const [setting, setSetting] = useState<number | null>(null);
  const [gridInfo, setGridInfo] = useState<{ side: number; frames: number; agreement: number } | null>(null);

  // Letter-resolution diagnostics (stage 1 of processing) — how many of the
  // 40 corner-copy reads passed parity, and what the majority-vote consensus
  // code was. Surfaced so a genuinely unresolvable batch (e.g. a demo pattern
  // that maps to no letter) is explained, not just "Scan Failed".
  const [letterDiag, setLetterDiag] = useState<{ total: number; passedParity: number; consensus: string | null } | null>(null);

  // Cross-check: independently decode the corner code from the EXACT per-frame
  // grids we actually upload (using the exact per-letter formula, not stage 1's
  // approximate DEFAULT_GEOM read) — added to chase a backend `corner_mismatch`
  // result despite stage 1 resolving cleanly (40/40 parity). Tells us whether
  // OUR OWN exact-geometry read of the uploaded data is self-consistent: if even
  // this disagrees, the bug is in extraction/orientation, not a client/backend
  // geometry convention mismatch (ruled out separately — exactCornerCells was
  // verified bit-for-bit against the reference notebook's corner formula).
  const [cornerCheck, setCornerCheck] = useState<{
    frames: number; bothAgree: number; examples: string[]; bitStats: string[];
  } | null>(null);
  const [cornerDebugUrl, setCornerDebugUrl] = useState<string | null>(null);
  // ALL 20 frames' captured+aligned thumbnails (not just frame 1) — added
  // specifically to check extraction consistency across the whole batch, not
  // just spot-check one frame. Populated only while debug is on (same gate as
  // the single-frame extractionImages above) since toDataURL() on 20 canvases
  // isn't free.
  const [allFramesDebug, setAllFramesDebug] = useState<Array<{ captured: string; aligned: string; orientation: number }>>([]);
  // The perspective-warp output, BEFORE orientation correction. The shared
  // ExtractionImages shape (debug-context) has five fixed slots and no room for
  // it, and that type is shared with QR/DM — so this one stage is held locally
  // rather than widening a shared type for a single consumer. Gives us the same
  // four pipeline stages CM shows: captured → perspective → oriented → ECC.
  const [perspectiveUrl, setPerspectiveUrl] = useState<string | null>(null);

  // The EXACT JSON body sent to /fingerprints/ts-authentication/ on the last
  // scan — captured for the debug panel so a real request can be exported and
  // handed to the backend team for reproduction, instead of only describing
  // its shape from memory.
  const [lastRequestJson, setLastRequestJson] = useState<string | null>(null);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const locationRef = useRef<Coordinates | null>(null);

  // Shared logging/debug plumbing (same context QR/DM/CM use) — logging is
  // ALWAYS on (addLog) so a failure that happens before anyone unlocks the
  // panel still has its history available afterward; only the PANEL's
  // visibility is gated by isDebug.
  const { isDebug, enableDebug, addLog: log, logs, extractionImages, setExtractionImages } = useDebug();

  // Debug unlock — 5 taps on the landing page's fingerprint icon + password,
  // matching QR's ActiveQRLandingPage exactly (same password, same flow).
  // Previously this page instead had a free double-tap-anywhere toggle with
  // no password at all (any tap on the whole page, twice within 350ms) —
  // genuinely no gate, unlike every other scanner route.
  const [tapCount, setTapCount] = useState(0);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordError, setPasswordError] = useState(false);
  const handleFingerprintTap = () => {
    const next = tapCount + 1;
    if (next >= 5) { setTapCount(0); setShowPasswordModal(true); }
    else setTapCount(next);
  };
  const handlePasswordSubmit = () => {
    if (passwordInput === "witoadmin@123") {
      enableDebug();
      setShowPasswordModal(false);
      setPasswordInput("");
      setPasswordError(false);
    } else {
      setPasswordError(true);
    }
  };

  const isRunning          = useRef(false);
  const cvReady            = useRef(false);
  const consecutiveRef     = useRef(0);
  // Last time detectMarker actually found a candidate (any size — this is
  // about presence, not range). If nothing's been detected for
  // LOST_TRACKING_MS while frames are already captured, we discard progress
  // — see the loop() check. Initialized fresh each time the camera opens
  // (alongside loopStartRef) so the timer doesn't fire before the camera's
  // even had a first frame to look at.
  const lastDetectionFoundAtRef = useRef(0);
  const animationFrameId   = useRef<number|null>(null);
  const referenceCanvasRef = useRef<HTMLCanvasElement|null>(null);
  const refGrayNormRef     = useRef<Float32Array|null>(null);
  const zoomPendingRef     = useRef(false);
  const zoomLatestRef      = useRef(1);
  const minPxRef           = useRef(0);
  const maxPxRef           = useRef(0);

  const capturedFramesRef = useRef<Array<{
    canvas: HTMLCanvasElement;
    corners: any;
    cropRect: any;
    orientation: number;
  }>>([]);

  const detectionCanvasRef = useRef<HTMLCanvasElement|null>(null);
  const detectionCtxRef    = useRef<CanvasRenderingContext2D|null>(null);
  // Reused across frames for the vanilla detector (see detectMarker below) —
  // allocating fresh Uint8Arrays every rAF tick would dominate at 30fps.
  const vanillaBuffersRef  = useRef<VanillaBuffers|null>(null);
  // Periodic detection-cost logging (every 30 ticks, ~1x/sec) — so if scan
  // speed regresses again there's real per-frame timing + component-count
  // data in the debug log instead of having to guess at the cause again.
  const detectTickRef = useRef(0);
  const lastComponentCountRef = useRef(0);
  // When the current camera stream's detection loop started — drives the
  // AF/AE warm-up gate (see WARMUP_MS).
  const loopStartRef = useRef(0);
  // Per-edge dark fractions from the last border-ring probe. Logged rather
  // than only gated on, so the 3-of-4 threshold can be tuned against real
  // field data instead of guessed — watch for a genuine marker that keeps
  // failing one specific edge (glare) vs a QR failing all four.
  const lastBorderRef = useRef<{ fracs: number[]; passed: number } | null>(null);
  // Measured square:marker ratio of the accepted inner square. Logged so the
  // INNER_RATIO_MIN/MAX band can be calibrated against where real markers
  // actually land, rather than guessed at — the geometry says 0.168-0.177, but
  // what matters is the value after blur/thresholding/partial merging.
  const lastInnerRatioRef = useRef<number | null>(null);

  // Binarisation method — switchable so it can be A/B'd against real backend
  // BER in one session instead of guessed at. See binarizeAndExtract for what
  // each mode does and how each one fails. Default 'cm' = CM's exact pipeline.
  const [binMode, setBinMode] = useState<BinMode>('cm');
  const binModeRef = useRef<BinMode>('cm');
  useEffect(() => { binModeRef.current = binMode; }, [binMode]);

  // ── Binarization sweep (debug-only) ──────────────────────────────────────
  // Brute-forces every (blockSize, C) combo from BIN_SWEEP_CONFIGS against the
  // SAME alignedFramesRef canvases a completed scan already produced, POSTing
  // each combo as its own ts-authentication batch so BER can be compared by
  // reference_id on the backend afterward — same idea as the CM equivalent
  // (fasiculus-cm/expt), reusing THIS file's real pipeline (border-ring probe,
  // corrected 1/7-1/5 tolerance, etc.) instead of a separate reimplementation.
  const [sweepStatus, setSweepStatus] = useState<'idle'|'running'|'done'>('idle');
  const [sweepResults, setSweepResults] = useState<Array<{ label: string; status: 'pending'|'running'|'done'|'error'; refId?: string }>>([]);
  const [sweepDoneCount, setSweepDoneCount] = useState(0);
  // Fill ratio of whatever ring got accepted, if any — direct confirmation of
  // the ring-completeness theory: a genuinely complete ring should log ~0.2-0.4
  // consistently; if a scan keeps producing bad extractions with this value
  // near the 0.18 floor, that's real evidence of partial/broken rings, not
  // just a plausible story.
  const lastFillRatioRef = useRef<number | null>(null);

  // ─── Reference canvas (marker template) — built once the letter resolves ──
  // Same draw as the proven page's mount-time effect, PLUS the corner data
  // blocks for the resolved letter — the real printed marker has those blocks,
  // and a reference that omits them gives ECC's gradient descent less genuine
  // structure to lock onto than the actual marker provides.
  const buildReferenceForConfig = (cfg: SizeConfig, resolvedLetter: string) => {
    const { alignmentSize, alignmentMultiple, borderWidth, whiteBorderWidth, smallBlackSquareSize } = cfg;
    const bw  = borderWidth       * alignmentMultiple;
    const wbw = whiteBorderWidth  * alignmentMultiple;
    const sq  = smallBlackSquareSize * alignmentMultiple;
    const c = document.createElement('canvas');
    c.width = c.height = alignmentSize;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, alignmentSize, alignmentSize);
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, alignmentSize, bw);
    ctx.fillRect(0, alignmentSize - bw, alignmentSize, bw);
    ctx.fillRect(0, bw, bw, alignmentSize - 2 * bw);
    ctx.fillRect(alignmentSize - bw, bw, bw, alignmentSize - 2 * bw);
    ctx.fillRect(bw + wbw, bw + wbw, sq, sq);
    drawCornerBlocks(ctx, resolvedLetter, cfg);
    referenceCanvasRef.current = c;
    refGrayNormRef.current = null;
  };

  // Flat 0/1 grid → a black/white preview image (for the debug extraction grid).
  // Renders the extracted bits at an INTEGER scale factor. Rendering 1 bit = 1
  // pixel (as this used to) produces a ~96×96 image that the browser then
  // upscales by a FRACTIONAL ratio to fill its grid cell — with
  // `imageRendering: pixelated` that's nearest-neighbour, so some cells get 1
  // screen pixel and others 2, which on a high-frequency noise field reads as
  // stripes/dashes. That moiré is a display artifact and was being mistaken for
  // bad binarisation. At an integer scale every cell is exactly SCALE×SCALE px,
  // so the pattern is faithful.
  const BITS_PREVIEW_SCALE = 4;
  const bitsToDataURL = (bits: number[], side: number): string => {
    const k = BITS_PREVIEW_SCALE;
    const dim = side * k;
    const c = document.createElement('canvas');
    c.width = dim; c.height = dim;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(dim, dim);
    for (let y = 0; y < dim; y++) {
      const sy = (y / k) | 0;
      for (let x = 0; x < dim; x++) {
        const sx = (x / k) | 0;
        // bits are 1 = WHITE, 0 = BLACK (TS_FRONTEND_API.md, and what
        // binarizeAndExtract produces: THRESH_BINARY maps bright→255→1).
        const v = bits[sy * side + sx] ? 255 : 0;
        const p = (y * dim + x) * 4;
        img.data[p] = img.data[p + 1] = img.data[p + 2] = v;
        img.data[p + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    return c.toDataURL();
  };

  useEffect(() => {
    if (window.cv?.Mat) { cvReady.current = true; setCvLoaded(true); log('OpenCV already loaded'); return; }
    log('loading OpenCV script…');
    const script = document.createElement('script');
    script.src = 'https://docs.opencv.org/4.8.0/opencv.js';
    script.async = true;
    script.onload = () => {
      log('OpenCV script tag loaded — waiting for cv.Mat');
      const check = setInterval(() => {
        if (window.cv?.Mat) { cvReady.current = true; clearInterval(check); setCvLoaded(true); log('OpenCV ready'); }
      }, 100);
    };
    script.onerror = () => { log('OpenCV script FAILED to load'); setErrorKind('network'); setErrorMsg("Failed to load OpenCV — check your connection and refresh."); };
    document.body.appendChild(script);
    return () => { if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Location prefetch on MOUNT — matches QR's [slug]/page.tsx pattern
  // (location.prefetch() at mount, before Scan is even tapped). Previously
  // TS only requested location 300ms AFTER the camera stream was already
  // live (inside onVideoReady), i.e. sequential (camera time + location
  // time), and gave the GPS fix zero head start. Warming it here means by
  // the time a scan actually needs it, it's often already resolved.
  useEffect(() => {
    (async () => {
      const hasAccess = await checkLocationPermission();
      if (hasAccess) initLocation();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Camera starts as soon as the user taps Scan (status → 'capturing') — NOT
  // gated on cvLoaded any more. Live detection has no OpenCV dependency (see
  // detectMarker above), so there's no reason to make the user wait for an
  // ~8MB WASM load before the camera even opens. OpenCV keeps loading in the
  // background (the effect above, unconditional on mount) — it only needs to
  // be ready by the time processAllFrames reaches Stage 1's applyPerspective
  // call, which is several seconds into a scan (20 captured frames), plenty of
  // time in practice; applyPerspective already no-ops safely if cv isn't ready.
  // Location fires in PARALLEL with camera start (matching QR), not 300ms
  // after — the mount-time prefetch above already covers the common case,
  // this re-fires so a scan started well after mount still gets a fresh fix.
  //
  // startCamera() is guarded on !activeTrackRef.current: reset() (Scan Again)
  // also sets status back to 'capturing' to reuse the SAME still-live stream
  // (see WARMUP_MS comment — deliberately not reopening the camera on rescan
  // for speed) — but this effect doesn't know that, and without the guard it
  // called startCamera() a SECOND time on every rescan while the first
  // stream's tracks were still active. Chrome on Samsung devices in
  // particular refuses the second getUserMedia outright ("Unable to start
  // the camera — make sure no other app is using it"), since the previous
  // stream never released its exclusive hold on the hardware. activeTrackRef
  // is never cleared once a stream opens successfully (only switchCamera()
  // stops it, for an explicit device change), so this correctly still allows
  // startCamera() on the FIRST scan and after a genuine camera-open failure.
  // initLocation() has no such issue — refetching on every rescan is fine.
  //
  // ELSE branch fixes a second bug the guard above introduced: the <video>
  // element is conditionally rendered (only while status is
  // 'capturing'/'processing' — see the JSX below), so it's unmounted on
  // done/error and a BRAND NEW <video> DOM node mounts on the next rescan.
  // Skipping startCamera() means nothing ever attaches the still-live track
  // to that new node — it silently sits with no srcObject at all: no error,
  // just a permanently black/frozen preview ("no error, but cam doesn't
  // start"). Rebuilding a MediaStream from the already-open track and
  // attaching it here (no new getUserMedia call, no permission prompt, no
  // hardware renegotiation) is what QR avoids needing entirely — QR's
  // CameraView stays mounted at all times and is hidden with CSS instead of
  // being removed from the tree, so its <video> node never goes away. This
  // is the more surgical fix for now; switching to CSS-hide is the more
  // thorough one if this keeps causing trouble.
  useEffect(() => {
    if (status !== 'capturing') return;
    if (!activeTrackRef.current) {
      startCamera();
    } else if (videoRef.current && !videoRef.current.srcObject) {
      videoRef.current.srcObject = new MediaStream([activeTrackRef.current]);
      videoRef.current.play().catch(() => {});
      // canvasRef/overlayRef are inside the SAME conditionally-rendered box,
      // so they're freshly-mounted <canvas> elements too — defaulting to
      // 300×150 (the HTML canvas default) until sized. onVideoReady normally
      // does this sizing, but it's skipped here on purpose (no startCamera()
      // call on rescan) — read the size straight off the already-live track
      // instead of waiting on this new <video> element's own loadedmetadata,
      // which the reused track won't necessarily refire promptly.
      const settings = activeTrackRef.current.getSettings();
      if (settings.width && settings.height) {
        if (canvasRef.current)  { canvasRef.current.width  = settings.width; canvasRef.current.height  = settings.height; }
        if (overlayRef.current) { overlayRef.current.width = settings.width; overlayRef.current.height = settings.height; }
      }
    }
    initLocation();
  }, [status]);

  const handleScanClick = () => {
    log('Scan tapped');
    setShowScanner(true);
    setStatus('capturing');
  };

  // ─── Location ────────────────────────────────────────────────────────────

  const initLocation = async () => {
    log('requesting location…');
    const loc = await getUserLocation();
    if (loc) { locationRef.current = loc; log(`location acquired: ${loc.latitude.toFixed(4)}, ${loc.longitude.toFixed(4)}`); }
    else log('location NOT acquired (denied or unavailable)');
  };

  // ─── Camera ──────────────────────────────────────────────────────────────

  // Camera selection was previously a homegrown label-keyword heuristic
  // (score += 20 for "macro" in the label!) that broke on Samsung devices —
  // Samsung phones commonly expose a dedicated macro lens as its own "back"
  // device, and boosting it above the main camera picks a close-focus
  // specialty lens with poor resolution for normal-distance scanning. Now
  // uses the SAME hardened selector QR/CM already use (src/lib/camera.ts):
  // filters by min resolution, then prefers the camera with the WIDEST
  // focus-distance RANGE (real capability data, not label guessing) — a
  // macro lens's range is inherently tiny, so it naturally loses to the main
  // camera instead of being preferred.

  // Shared setup once a stream's video metadata is ready — used by both the
  // initial startCamera() bootstrap and the debug-only manual switchCamera().
  // enforceTier defaults to true (the automatic startCamera path). The
  // debug-only manual switchCamera override passes false — a debug user
  // switching cameras by hand is deliberately overriding the tier system,
  // not subject to it; it should never hard-fail, just apply what it can.
  const onVideoReady = async (video: HTMLVideoElement, stream: MediaStream, enforceTier = true) => {
    log(`video ready (${video.videoWidth}x${video.videoHeight}) — starting detection loop`);
    video.play();
    canvasRef.current!.width  = video.videoWidth;
    canvasRef.current!.height = video.videoHeight;
    overlayRef.current!.width  = video.videoWidth;
    overlayRef.current!.height = video.videoHeight;
    setVideoDimensions({ width: video.videoWidth, height: video.videoHeight });

    minPxRef.current = minPxOverride;
    maxPxRef.current = maxPxOverride;

    // Sized per-frame in loop() to match the video's actual aspect ratio
    // (see DETECTION_MAX note there) — not fixed here.
    if (!detectionCanvasRef.current) {
      const dc = document.createElement('canvas');
      detectionCanvasRef.current = dc;
      detectionCtxRef.current = dc.getContext('2d', { willReadFrequently: true })!;
    }

    const track = stream.getVideoTracks()[0];
    activeTrackRef.current = track;
    const tier = enforceTier ? tsCameraTierRef.current : null;

    const fail = () => {
      isRunning.current = false;
      stream.getTracks().forEach(t => t.stop());
      video.srcObject = null;
      setErrorKind('device_unsupported');
      setErrorMsg("This device's camera is not compatible with scanning. Please try a different device.");
      setStatus('error');
    };

    // Hard resolution check — the spec's "if X camera feed not available,
    // show Device not supported error", not the best-effort `ideal` request
    // the getUserMedia call already made. 90% slack since browsers rarely
    // negotiate the EXACT requested pixel count even when fully capable.
    if (tier) {
      const settings = track.getSettings();
      const negotiated = Math.min(settings.width ?? 0, settings.height ?? 0);
      if (negotiated < tier.cameraIdealPx * 0.9) {
        log(`resolution check failed: negotiated ${negotiated}px < required ${tier.cameraIdealPx}px`);
        fail();
        return;
      }
    }

    const caps = track.getCapabilities?.() as any;
    if (caps?.zoom) {
      const min = caps.zoom.min??1, max = caps.zoom.max??8;
      setZoomRange({ min, max });
      // Hard zoom check for the automatic path: the spec wants the EXACT
      // tier zoom applied, or a hard fail — not silently capped to whatever
      // the camera's max happens to be (that's what the old Math.min(5,max)
      // did, and it's exactly the "silently degrade" behavior being replaced).
      if (tier && max < tier.zoom) {
        log(`zoom check failed: camera max ${max}x < required ${tier.zoom}x`);
        fail();
        return;
      }
      const init = tier ? tier.zoom : Math.min(5, max);
      setZoomLevel(init);
      await track.applyConstraints({ advanced:[{zoom:init} as any] }).catch(()=>{});
    }
    if (caps?.focusMode) {
      const modes: string[] = caps.focusMode;
      const mode = modes.includes('continuous')?'continuous':modes.includes('auto')?'auto':null;
      if (mode) await track.applyConstraints({ advanced:[{focusMode:mode} as any] }).catch(()=>{});
    }
    isRunning.current = true;
    // Start the AF/AE warm-up clock (see WARMUP_MS). Set here, on a fresh
    // camera start, so a re-scan — which reuses the already-settled stream —
    // sees a long-elapsed value and captures immediately with no extra delay.
    loopStartRef.current = performance.now();
    if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
    animationFrameId.current = requestAnimationFrame(loop);
  };

  const startCamera = async () => {
    try {
      log('requesting camera permission…');
      const initial = await navigator.mediaDevices.getUserMedia({ video: { facingMode:'environment', width:{ideal:cameraIdealPxRef.current}, height:{ideal:cameraIdealPxRef.current} } });
      log('initial stream granted — enumerating devices');
      const allDevices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = allDevices.filter(d => d.kind==='videoinput');
      const backCameras = videoInputs.filter(d => d.label.toLowerCase().includes('back'));
      const candidates = backCameras.length > 0 ? backCameras : videoInputs;
      log(`${candidates.length} candidate camera(s) found`);

      // Always run the tiered selection now (not just when candidates.length
      // > 1 like before) — per the colleague's spec, even a SINGLE camera
      // must be checked against the minFocusDistance bands to know which
      // tier (resolution+zoom) applies, and to hard-fail if it's in none.
      initial.getTracks().forEach(t => t.stop());
      const result = await selectCameraForTS(
        candidates,
        (message) => { log(`camera selection failed: ${message}`); },
        (message) => { log(message); },
      );
      if (!result.deviceId || !result.tier) {
        setErrorKind('device_unsupported');
        setErrorMsg("This device's camera is not compatible with scanning. Please try a different device.");
        setStatus('error');
        return;
      }
      const chosenId = result.deviceId;
      tsCameraTierRef.current = result.tier;
      // Feed resolution now comes from the matched tier (1080 or 3000), not a
      // flat default — this is what selectCameraForTS's whole tier system is
      // for. cameraIdealPxRef stays a ref (not switched to reading the tier
      // directly) so the debug panel's manual "Camera feed size" override
      // still works exactly as before.
      cameraIdealPxRef.current = result.tier.cameraIdealPx;
      log(`selected camera ${chosenId.slice(0,8)}… → tier ${result.tier.cameraIdealPx}px/${result.tier.zoom}x`);

      setAvailableCameras(candidates);
      setSelectedCameraId(chosenId);
      setBestCameraId(chosenId);
      const stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId:{exact:chosenId}, width:{ideal:cameraIdealPxRef.current}, height:{ideal:cameraIdealPxRef.current} } });
      log('camera stream attached — waiting for video metadata');
      const video = videoRef.current!;
      video.srcObject = stream;
      // Location no longer fetched here — it's already firing in parallel
      // with startCamera() (see the status==='capturing' effect above), so
      // waiting for video-ready would only make it slower, not more reliable.
      video.onloadedmetadata = () => { onVideoReady(video, stream); };
    } catch(e) {
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      log(`startCamera threw: ${msg}`);
      console.error('Camera error:', e);
      setErrorKind('generic');
      setErrorMsg('Unable to start the camera. Make sure no other app is using it.');
      setStatus('error');
    }
  };

  // Debug-only manual override of the auto-ranked camera choice.
  const switchCamera = async (deviceId: string) => {
    log(`manual camera switch → ${deviceId.slice(0,8)}…`);
    try {
      isRunning.current = false;
      if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
      activeTrackRef.current?.stop();
      (videoRef.current?.srcObject as MediaStream | null)?.getTracks().forEach(t => t.stop());
      const stream = await navigator.mediaDevices.getUserMedia({ video: { deviceId:{exact:deviceId}, width:{ideal:cameraIdealPxRef.current}, height:{ideal:cameraIdealPxRef.current} } });
      setSelectedCameraId(deviceId);
      const video = videoRef.current!;
      video.srcObject = stream;
      video.onloadedmetadata = () => onVideoReady(video, stream, false);
    } catch (e) {
      log(`switchCamera failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  // Debug-panel Camera feed size control. The value is read at getUserMedia
  // time (see cameraIdealPxRef in startCamera/switchCamera), so a live change
  // needs the stream actually restarted — switchCamera already does exactly
  // that restart dance for the currently selected device, so reuse it rather
  // than duplicating stop/reacquire/reattach logic a third time.
  const applyCameraFeedSize = (px: number) => {
    setCameraIdealPxOverride(px);
    cameraIdealPxRef.current = px;
    const deviceId = selectedCameraId ?? bestCameraId;
    if (deviceId) switchCamera(deviceId);
  };

  const handleZoomChange = (val: number) => {
    setZoomLevel(val);
    zoomLatestRef.current = val;
    if (zoomPendingRef.current) return;
    const applyZoom = (v: number) => {
      const track = activeTrackRef.current;
      if (!track) { zoomPendingRef.current = false; return; }
      zoomPendingRef.current = true;
      track.applyConstraints({ advanced:[{zoom:v} as any] }).catch(()=>{}).finally(() => {
        zoomPendingRef.current = false;
        if (zoomLatestRef.current !== v) applyZoom(zoomLatestRef.current);
      });
    };
    applyZoom(val);
  };

  // ─── CV Pipeline (verbatim, T now an explicit param instead of a closed-over
  //     route-derived constant — needed since sizeConfig isn't known until the
  //     corner letter resolves; the letter-locating warp uses T=LETTER_OUT) ──

  const applyPerspective = (
    sourceCanvas: HTMLCanvasElement, corners: any, cropRect: any, T: number,
  ): HTMLCanvasElement | null => {
    if (!window.cv) return null;
    const cv = window.cv;
    let srcMat: any, srcPts: any, dstPts: any, M: any, dst: any;
    try {
      const imgData = sourceCanvas.getContext('2d')!.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
      srcMat = cv.matFromImageData(imgData);
      const [tl,tr,br,bl] = corners;
      srcPts = cv.matFromArray(4,1,cv.CV_32FC2, new Float32Array([tl.x,tl.y,tr.x,tr.y,br.x,br.y,bl.x,bl.y]));
      dstPts = cv.matFromArray(4,1,cv.CV_32FC2, new Float32Array([0,0,T,0,T,T,0,T]));
      M = cv.getPerspectiveTransform(srcPts, dstPts);
      dst = new cv.Mat();
      cv.warpPerspective(srcMat, dst, M, new cv.Size(T, T));
      const out = document.createElement('canvas');
      out.width = out.height = T;
      cv.imshow(out, dst);
      return out;
    } catch(e) { console.error('[Persp]', e); return null; }
    finally { [srcMat,srcPts,dstPts,M,dst].forEach(m => { try { m?.delete(); } catch(_){} }); }
  };

  const correctOrientation = (canvas: HTMLCanvasElement, orientation: number, T: number): HTMLCanvasElement => {
    if (orientation === 0) return canvas;
    const out = document.createElement('canvas');
    out.width = out.height = T;
    const ctx = out.getContext('2d')!;
    ctx.translate(T/2, T/2);
    if (orientation===1) ctx.rotate(-Math.PI/2);
    else if (orientation===2) ctx.rotate(Math.PI);
    else ctx.rotate(Math.PI/2);
    ctx.drawImage(canvas, -T/2, -T/2);
    return out;
  };

  const eccAlign = (oriented: HTMLCanvasElement): HTMLCanvasElement => {
    const sizeConfig = cfgRef.current;
    if (!referenceCanvasRef.current || !sizeConfig) return oriented;
    const W      = sizeConfig.alignmentSize;
    const ECC_S  = sizeConfig.markerSize;
    const ECC_SCALE = sizeConfig.alignmentMultiple;

    if (!refGrayNormRef.current) {
      const refSmall = document.createElement('canvas');
      refSmall.width = refSmall.height = ECC_S;
      refSmall.getContext('2d', { willReadFrequently: true })!
        .drawImage(referenceCanvasRef.current, 0, 0, ECC_S, ECC_S);
      const refG = eccCanvasToGray(refSmall, ECC_S, ECC_S);
      const { u, norm } = eccVecNorm(refG);
      if (norm < 1e-10) return oriented;
      refGrayNormRef.current = u;
    }
    const T_n = refGrayNormRef.current;

    const testSmall = document.createElement('canvas');
    testSmall.width = testSmall.height = ECC_S;
    testSmall.getContext('2d', { willReadFrequently: true })!
      .drawImage(oriented, 0, 0, ECC_S, ECC_S);
    const testG = eccCanvasToGray(testSmall, ECC_S, ECC_S);

    let p = [1, 0, 0, 0, 1, 0];
    const MAX_ITER = 50, EPS = 1e-3;

    for (let iter = 0; iter < MAX_ITER; iter++) {
      const res = eccIterate(T_n, testG, ECC_S, ECC_S, p);
      if (!res) { console.warn('[ECC-JS] solver singular at iter', iter); break; }
      p = res.p;
      if (res.delta < EPS && iter > 1) break;
    }

    const pFull = [...p];
    pFull[2] *= ECC_SCALE;
    pFull[5] *= ECC_SCALE;

    const testFull = eccCanvasToGray(oriented, W, W);
    const aligned  = eccWarpAffine(testFull, W, W, pFull);
    return eccGrayToCanvas(aligned, W, W);
  };

  const binarizeAndExtract = (aligned: HTMLCanvasElement): number[] | null => {
    const sizeConfig = cfgRef.current;
    if (!sizeConfig) return null;
    const cv = window.cv;
    const A  = sizeConfig.alignmentSize;
    const S  = sizeConfig.markerSize;
    const BW = sizeConfig.borderWidth;
    let mat: any, gray: any, binFull: any, small: any, bin: any;
    try {
      const imgData = aligned.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, A, A);
      mat = cv.matFromImageData(imgData);
      gray = new cv.Mat();
      cv.cvtColor(mat, gray, cv.COLOR_RGBA2GRAY);
      // Binarisation is SWITCHABLE here (debug panel) because three plausible
      // methods each fail differently on this marker and picking one blind has
      // already cost several test cycles. Notes per mode:
      //
      // 'cm'      — CM's exact pipeline: adaptiveThreshold(block 17, C=1) on the
      //             FULL-res gray, then INTER_AREA downsample of the BINARY
      //             image, then a 128 re-threshold. The downsample-of-binary
      //             step is the clever part: it makes the final cut a per-cell
      //             MAJORITY VOTE of locally-decided pixels, which is far more
      //             robust to uneven illumination than thresholding a blurred
      //             gray. Its weakness is large UNIFORM regions: any pixel more
      //             than ~blockSize/2 inside one sees a uniform neighbourhood,
      //             so mean == pixel, (pixel > mean - 1) is always true, and the
      //             region's interior flips white leaving only a rim. The
      //             alignment square (smallBlackSquareSize × alignmentMultiple
      //             ≈ 80px) and corner blocks (≈40px) both exceed 17 and hollow.
      // 'adaptive-wide' — same as 'cm' but blockSize scaled ABOVE the largest
      //             uniform feature, so no pixel ever sees a fully-uniform
      //             neighbourhood and the hollowing cannot occur, while keeping
      //             the local-decision + majority-vote behaviour. Costs some
      //             adaptivity (bigger window = closer to global).
      // 'fixed128'— reference notebook's plain `grid >= 128` on the downsampled
      //             gray. Reproducible frame-to-frame, but has no defence
      //             against a DC brightness shift: if the post-ECC noise field
      //             sits mostly above 128 the whole grid reads white.
      // 'otsu'    — per-frame Otsu on the downsampled gray. Adapts to overall
      //             brightness, but derives its cutoff from THIS frame's
      //             histogram — and the aligned canvas includes the marker's
      //             thick black border, whose frame-share varies — so the same
      //             physical cell can binarise differently between frames.
      //
      // NOTE: none of this affects which LETTER is resolved. That happens in
      // Stage 1 via sampleTwoCopies() on the perspective-warped image with its
      // own threshold; decodeCornerFromGrid() reads these bits only for the
      // diagnostic cross-check.
      const mode = binModeRef.current;
      small = new cv.Mat();
      bin = new cv.Mat();
      if (mode === 'cm' || mode === 'adaptive-wide') {
        let blockSize = 17;
        if (mode === 'adaptive-wide') {
          // Must exceed the largest solid feature (the alignment square) so it
          // can never fill the window. OpenCV requires an odd blockSize.
          const sq = sizeConfig.smallBlackSquareSize * sizeConfig.alignmentMultiple;
          blockSize = Math.max(3, Math.round(sq * 1.5) | 1);
        }
        binFull = new cv.Mat();
        cv.adaptiveThreshold(gray, binFull, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, blockSize, 1);
        cv.resize(binFull, small, new cv.Size(S, S), 0, 0, cv.INTER_AREA);
        cv.threshold(small, bin, 128, 255, cv.THRESH_BINARY);
      } else {
        cv.resize(gray, small, new cv.Size(S, S), 0, 0, cv.INTER_AREA);
        if (mode === 'otsu') cv.threshold(small, bin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
        else cv.threshold(small, bin, 128, 255, cv.THRESH_BINARY);
      }
      const result: number[] = [];
      for (let row = BW; row < S - BW; row++)
        for (let col = BW; col < S - BW; col++)
          result.push(bin.ucharAt(row, col) > 128 ? 1 : 0);
      return result;
    } catch(e) { console.error('[Extract]', e); return null; }
    finally { [mat,gray,binFull,small,bin].forEach(m => { try { m?.delete(); } catch(_){} }); }
  };

  // Parametrized twin of the 'cm'/'adaptive-wide' branch above — same
  // structure (adaptiveThreshold on full-res gray → INTER_AREA downsample of
  // the BINARY image as a per-cell majority vote → re-threshold at 128), but
  // blockSize/C are swept instead of fixed at (17, 1). Used ONLY by the
  // binarization sweep debug action below; the normal scan flow is untouched.
  const binarizeWithBlockSizeC = (aligned: HTMLCanvasElement, blockSize: number, C: number): number[] | null => {
    const sizeConfig = cfgRef.current;
    if (!sizeConfig) return null;
    const cv = window.cv;
    const A  = sizeConfig.alignmentSize;
    const S  = sizeConfig.markerSize;
    const BW = sizeConfig.borderWidth;
    let mat: any, gray: any, binFull: any, small: any, bin: any;
    try {
      const imgData = aligned.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, A, A);
      mat = cv.matFromImageData(imgData);
      gray = new cv.Mat();
      cv.cvtColor(mat, gray, cv.COLOR_RGBA2GRAY);
      binFull = new cv.Mat();
      cv.adaptiveThreshold(gray, binFull, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, blockSize, C);
      small = new cv.Mat();
      cv.resize(binFull, small, new cv.Size(S, S), 0, 0, cv.INTER_AREA);
      bin = new cv.Mat();
      cv.threshold(small, bin, 128, 255, cv.THRESH_BINARY);
      const result: number[] = [];
      for (let row = BW; row < S - BW; row++)
        for (let col = BW; col < S - BW; col++)
          result.push(bin.ucharAt(row, col) > 128 ? 1 : 0);
      return result;
    } catch(e) { console.error('[BinSweep]', blockSize, C, e); return null; }
    finally { [mat,gray,binFull,small,bin].forEach(m => { try { m?.delete(); } catch(_){} }); }
  };

  // Runs BIN_SWEEP_CONFIGS against the LAST completed scan's aligned frames
  // (alignedFramesRef, cached in Stage 2 above) — no re-detection or
  // re-alignment, just re-binarizing the same 20 canvases 100 different ways
  // and POSTing each as its own batch. Requires a completed scan (letter +
  // location already resolved).
  const runBinarizationSweep = async () => {
    if (!letter || alignedFramesRef.current.length === 0) {
      log('binarization sweep: no resolved letter / aligned frames — run a normal scan first');
      return;
    }
    const coords = locationRef.current;
    if (!coords) {
      log('binarization sweep: no location available — aborting');
      return;
    }
    setSweepStatus('running');
    setSweepResults(BIN_SWEEP_CONFIGS.map(c => ({ label: c.label, status: 'pending' })));
    setSweepDoneCount(0);
    log(`binarization sweep: starting ${BIN_SWEEP_CONFIGS.length} configs against ${alignedFramesRef.current.length} cached aligned frames (setting ${letter})`);

    for (let ci = 0; ci < BIN_SWEEP_CONFIGS.length; ci++) {
      const cfg = BIN_SWEEP_CONFIGS[ci];
      setSweepResults(prev => prev.map(r => r.label === cfg.label ? { ...r, status: 'running' } : r));

      const bits: number[][] = [];
      for (const aligned of alignedFramesRef.current) {
        const b = binarizeWithBlockSizeC(aligned, cfg.blockSize, cfg.C);
        if (b) bits.push(b);
      }

      if (bits.length === 0) {
        setSweepResults(prev => prev.map(r => r.label === cfg.label ? { ...r, status: 'error', refId: 'no bits' } : r));
        setSweepDoneCount(ci + 1);
        continue;
      }

      try {
        const body = buildTSRequestBody(bits, coords, letter, { frameMetadata: computeTSFrameMetadata(bits) });
        const resp = await sendTSRequestBody(body);
        setSweepResults(prev => prev.map(r => r.label === cfg.label ? { ...r, status: 'done', refId: resp.reference_id } : r));
      } catch {
        setSweepResults(prev => prev.map(r => r.label === cfg.label ? { ...r, status: 'error', refId: 'api error' } : r));
      }
      setSweepDoneCount(ci + 1);
      if (ci % 2 === 1) await new Promise(r => setTimeout(r, 0));
    }
    setSweepStatus('done');
    log('binarization sweep: done');
  };

  // Independently decode a corner's 6-bit code from the EXACT grid array we're
  // about to upload (`bits`, the inner-grid-only result of binarizeAndExtract —
  // row-major, 0=black/1=white per TS_FRONTEND_API.md, same convention the
  // corner code itself uses per ts_fingerprint_pipeline.ipynb's
  // paint_corner_code/read_corner_code — no inversion needed, both are white=1).
  // Uses exactCornerCells' native (row,col) — derived by inverting its
  // alignment-space scaling back to inner-grid coordinates, which is exactly
  // the coordinate space `bits` is indexed in (0..side-1), no further offset needed.
  const decodeCornerFromGrid = (bits: number[], side: number, cfg: SizeConfig, corner: "bl" | "br"): { code: string; fracs: number[] } => {
    const { markerSize: S, borderWidth: BW, alignmentMultiple: AM } = cfg;
    const cells = exactCornerCells(S, BW, AM, corner);
    const out = new Array(6).fill(0);
    const fracs = new Array(6).fill(1);
    for (const c of cells) {
      const rowN = Math.round(c.y / AM - BW);
      const colN = Math.round(c.x / AM - BW);
      let sum = 0, n = 0;
      for (let r = rowN; r < rowN + BW; r++) {
        if (r < 0 || r >= side) continue;
        for (let cc = colN; cc < colN + BW; cc++) {
          if (cc < 0 || cc >= side) continue;
          sum += bits[r * side + cc]; n++;
        }
      }
      const whiteFrac = n ? sum / n : 1;
      fracs[c.bit] = whiteFrac;
      out[c.bit] = whiteFrac >= 0.5 ? 1 : 0;
    }
    return { code: out.join(""), fracs };
  };

  // Visual aid for the debug panel: draws both corners' exactCornerCells boxes
  // (red outlines) on top of the actual ECC-aligned canvas fed to
  // binarizeAndExtract, so a geometry/orientation mismatch is visible directly
  // rather than only inferred from bit mismatches.
  const drawCornerDebugOverlay = (aligned: HTMLCanvasElement, cfg: SizeConfig): string => {
    const dbg = document.createElement("canvas");
    dbg.width = aligned.width; dbg.height = aligned.height;
    const ctx = dbg.getContext("2d")!;
    ctx.drawImage(aligned, 0, 0);
    ctx.strokeStyle = "#ff0000"; ctx.lineWidth = 2;
    for (const corner of ["bl", "br"] as const) {
      for (const cell of exactCornerCells(cfg.markerSize, cfg.borderWidth, cfg.alignmentMultiple, corner)) {
        ctx.strokeRect(cell.x, cell.y, cell.w, cell.h);
      }
    }
    return dbg.toDataURL();
  };

  // ─── Detection — vanilla JS (Otsu binarise + connected components) ────────
  // See the module-level comment above for why this replaced Canny+contours.
  // No `cv` dependency at all — this can run before OpenCV has even loaded
  // (OpenCV is still needed later, for Stage 1/2 ECC align + extraction).

  const detectMarker = (imageData: ImageData): any => {
    // Must match the SAME scale used to build the detection canvas in loop()
    // below (aspect-ratio-preserving) — see the original comment this carries
    // forward from the OpenCV version: a naive Math.min(w,h)/600 assumes a
    // square capture, which real camera streams essentially never are.
    const detScale = Math.min(DETECTION_MAX / videoRef.current!.videoWidth, DETECTION_MAX / videoRef.current!.videoHeight);
    const scaleToFull = 1 / detScale;
    const guideHalfDet = GUIDE_WINDOW_HALF_PX * detScale;
    const guideCXDet = imageData.width / 2, guideCYDet = imageData.height / 2;

    const { width: w, height: h } = imageData;
    const buffers = ensureVanillaBuffers(vanillaBuffersRef, w, h);
    const { gray, bin, stack, hist } = buffers;
    const data = imageData.data;
    const n = w * h;

    // 1. Grayscale + histogram in one pass.
    hist.fill(0);
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const g = (data[p] * 299 + data[p + 1] * 587 + data[p + 2] * 114) / 1000 | 0;
      gray[i] = g;
      hist[g]++;
    }

    // 2. Otsu → binarise (1 = black/foreground, matching the marker's dark border).
    const threshold = otsuFromHistogram(hist, n);
    for (let i = 0; i < n; i++) bin[i] = gray[i] < threshold ? 1 : 0;

    // 3. Connected components (4-connectivity), destructive flood fill — a
    //    consumed pixel is marked visited by zeroing it, so no separate
    //    `visited` array (or its per-frame clear) is needed.
    const comps: VanillaComponent[] = [];
    for (let seed = 0; seed < n; seed++) {
      if (bin[seed] !== 1) continue;
      let sp = 0;
      stack[sp++] = seed;
      bin[seed] = 0;

      let size = 0;
      let minX = w, maxX = -1, minY = h, maxY = -1;
      let sumMin = Infinity, sumMax = -Infinity, diffMin = Infinity, diffMax = -Infinity;
      let tl = { x: 0, y: 0 }, br = { x: 0, y: 0 }, bl = { x: 0, y: 0 }, tr = { x: 0, y: 0 };

      while (sp > 0) {
        const idx = stack[--sp];
        size++;
        const x = idx % w;
        const y = (idx / w) | 0;

        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;

        const s = x + y, d = x - y;
        if (s < sumMin) { sumMin = s; tl = { x, y }; }
        if (s > sumMax) { sumMax = s; br = { x, y }; }
        if (d < diffMin) { diffMin = d; bl = { x, y }; }
        if (d > diffMax) { diffMax = d; tr = { x, y }; }

        if (x > 0)     { const nb = idx - 1; if (bin[nb] === 1) { bin[nb] = 0; stack[sp++] = nb; } }
        if (x < w - 1) { const nb = idx + 1; if (bin[nb] === 1) { bin[nb] = 0; stack[sp++] = nb; } }
        if (y > 0)     { const nb = idx - w; if (bin[nb] === 1) { bin[nb] = 0; stack[sp++] = nb; } }
        if (y < h - 1) { const nb = idx + w; if (bin[nb] === 1) { bin[nb] = 0; stack[sp++] = nb; } }
      }

      if (size >= MIN_COMPONENT_PX) {
        comps.push({ size, minX, maxX, minY, maxY, tl, tr, br, bl });
      }
    }
    lastComponentCountRef.current = comps.length;

    // 4+5. Ring + MANDATORY nested inner-square match, one combined search —
    //      same shape as the OpenCV path's outer/inner double loop. A dark
    //      blob is only accepted as "the marker" if it also has a nested
    //      component at the ~1/7 ratio; otherwise it's rejected and the next-
    //      largest candidate is tried, rather than giving up on the frame.
    const minPxScaled = minPxRef.current / scaleToFull;
    const maxPxScaled = maxPxRef.current / scaleToFull;
    comps.sort((a, b) => b.size - a.size);

    let ring: VanillaComponent | null = null;
    let inner: VanillaComponent | null = null;

    // Cap the OUTER candidate search to the 15 largest components — same bound
    // the OpenCV version always had (Math.min(quads.length, 15)), which this
    // vanilla version was missing. Without it, a visually busy frame (e.g. a
    // monitor showing a page of text — MIN_COMPONENT_PX=40 is easily cleared by
    // a single bold character) can produce hundreds of qualifying dark blobs,
    // and the inner match search below reruns fully for every one of them that
    // passes the cheap outer gates: effectively O(comps²) with no cap. That's
    // "detection cost scales with how busy the shot is", not a leak — capping
    // the outer side bounds it to O(15 × comps) regardless of scene complexity,
    // and doesn't risk missing genuine small inner-square candidates since the
    // inner search itself still scans every component, just fewer times.
    const outerCandidates = comps.slice(0, 15);

    for (const outer of outerCandidates) {
      const bw = outer.maxX - outer.minX, bh = outer.maxY - outer.minY;
      if (bw <= 0 || bh <= 0) continue;
      const ar = bw / bh;
      if (ar < 0.6 || ar > 1.7) continue;
      if (outer.minX < guideCXDet - guideHalfDet || outer.maxX > guideCXDet + guideHalfDet ||
          outer.minY < guideCYDet - guideHalfDet || outer.maxY > guideCYDet + guideHalfDet) continue;
      // Reject a component that has merged with a large dark background
      // object: its bbox must not swallow most of the frame.
      if (bw > w * 0.95 || bh > h * 0.95) continue;
      // Gate on the SIDE MEASURED FROM THE CORNERS, not the bounding box — a
      // rotated square's bbox is up to √2× its true side.
      const sW = Math.hypot(outer.tr.x - outer.tl.x, outer.tr.y - outer.tl.y);
      const sH = Math.hypot(outer.bl.x - outer.tl.x, outer.bl.y - outer.tl.y);
      const outerSide = (sW + sH) / 2;
      // Asymmetric on purpose, but the min side used to be a HARD cutoff (no
      // allowance at all) while the max side already allows up to 3×. That
      // meant a marker that was too FAR away got silently dropped in this
      // loop — `detection` came back null, so the outer "Move closer" check
      // in loop() (which compares detection.size, and only runs if detection
      // is non-null) never had anything to compare and never fired. "Move
      // back" worked fine because oversized candidates DO make it through.
      // 0.3 gives the same kind of generous margin on the low end so a
      // too-far marker still returns a detection the outer code can flag.
      if (outerSide < minPxScaled * 0.3 || outerSide > maxPxScaled * 3) continue;

      // ── Border-ring probe: the actual uniqueness gate (see the constants
      //    above for why the 1:7 nested check can't do this job alone).
      //    Walks each of the four edges at the border's mid-thickness and
      //    requires them to read as a continuous solid dark frame.
      const bq = [outer.tl, outer.tr, outer.br, outer.bl];
      const bqPoint = (u: number, v: number) => ({
        x: (1 - u) * (1 - v) * bq[0].x + u * (1 - v) * bq[1].x + u * v * bq[2].x + (1 - u) * v * bq[3].x,
        y: (1 - u) * (1 - v) * bq[0].y + u * (1 - v) * bq[1].y + u * v * bq[2].y + (1 - u) * v * bq[3].y,
      });
      const edgeDarkFrac = (edge: 0 | 1 | 2 | 3) => {
        let dark = 0, total = 0;
        for (let s = 0; s < BORDER_SAMPLES_PER_EDGE; s++) {
          // Span 0.1..0.9 rather than 0..1 — the extreme ends are the corners
          // themselves, where a slightly-off corner estimate would sample
          // outside the marker and produce spurious "light" readings.
          const t = 0.1 + (0.8 * s) / (BORDER_SAMPLES_PER_EDGE - 1);
          const p =
            edge === 0 ? bqPoint(t, BORDER_PROBE_INSET) :            // top
            edge === 1 ? bqPoint(1 - BORDER_PROBE_INSET, t) :        // right
            edge === 2 ? bqPoint(t, 1 - BORDER_PROBE_INSET) :        // bottom
                         bqPoint(BORDER_PROBE_INSET, t);             // left
          const px = Math.round(p.x), py = Math.round(p.y);
          if (px < 0 || px >= w || py < 0 || py >= h) continue;
          total++;
          if (gray[py * w + px] < threshold) dark++;
        }
        return total ? dark / total : 0;
      };
      const edgeFracs = [0, 1, 2, 3].map((e) => edgeDarkFrac(e as 0 | 1 | 2 | 3));
      const edgesPassed = edgeFracs.filter((f) => f >= BORDER_EDGE_DARK_MIN).length;
      lastBorderRef.current = { fracs: edgeFracs, passed: edgesPassed };
      if (edgesPassed < BORDER_EDGES_REQUIRED) continue;

      // Diagnostic only — NOT a gate. A complete ring fills ~31% of its own
      // bounding box (borderWidth/markerSize is ~8.4-8.6% for every letter),
      // so a much lower value hints the ring flood-filled incomplete (a side
      // washed out by glare) and a much higher one hints it merged with
      // interior noise. Logged, not enforced, so it can't cause misses.
      lastFillRatioRef.current = outer.size / (outerSide * outerSide);

      // INNER alignment square — largest component matching the real
      // ~0.1725 (1:5.8) size ratio that's nested inside the outer.
      // `comps` is sorted by size descending, so the FIRST match is the
      // largest — the same selection rule as the OpenCV path (which iterated
      // area-sorted quads and took the first fit). Note the OpenCV version's
      // extra "inner centre pixel must be dark" check is satisfied here by
      // construction: every component IS dark (bin[i]=1 means gray < Otsu).
      // The gate is on square-side : marker-outer-side — see
      // INNER_RATIO_MIN/MAX. Compared as a RATIO rather than an absolute pixel
      // size so it is scale-invariant: the marker appears at different pixel
      // sizes with camera distance, and only a length:length ratio holds across
      // that. (A perimeter:area comparison would not — it carries units of
      // 1/length and drifts with marker size.)
      let candidate: VanillaComponent | null = null;
      let candidateRatio = 0;
      for (const c of comps) {
        if (c === outer) continue;
        const cw = c.maxX - c.minX, ch = c.maxY - c.minY;
        const iRatio = ((cw + ch) / 2) / outerSide;
        if (iRatio < INNER_RATIO_MIN || iRatio > INNER_RATIO_MAX) continue;
        const icx = (c.minX + c.maxX) / 2, icy = (c.minY + c.maxY) / 2;
        if (icx < outer.minX || icx > outer.maxX || icy < outer.minY || icy > outer.maxY) continue;
        candidate = c;
        candidateRatio = iRatio;
        break;
      }

      if (candidate) {
        ring = outer; inner = candidate;
        lastInnerRatioRef.current = candidateRatio;
        break;
      }
      // else: this dark blob has no matching inner square — not our marker,
      // keep looking at the next-largest candidate.
    }

    if (!ring || !inner) return null;

    // ─── Everything below is the ORIGINAL logic from ts/all + the proven CM
    //     page, UNCHANGED. Only how `ring`/`inner` are FOUND above differs
    //     (connected components instead of Canny contours) — the orientation
    //     rule and the corner ordering are deliberately identical, and both
    //     read the same screen-space frame (the ring's axis-aligned bounding
    //     box), so they cannot disagree with each other. An earlier revision
    //     replaced the ordering with an angular sort while leaving orientation
    //     on the bbox frame; those two frames only agree for an axis-aligned
    //     marker, so a tilted one got rotated by the wrong amount and ECC then
    //     diverged into large translations. Keep these two in the same frame.
    const icx = (inner.minX + inner.maxX) / 2, icy = (inner.minY + inner.maxY) / 2;
    const relX = (icx - ring.minX) / (ring.maxX - ring.minX);
    const relY = (icy - ring.minY) / (ring.maxY - ring.minY);
    let orientation = 0;
    if (relX > 0.5 && relY < 0.5) orientation = 1;
    else if (relX > 0.5 && relY > 0.5) orientation = 2;
    else if (relX < 0.5 && relY > 0.5) orientation = 3;

    const pts = [ring.tl, ring.tr, ring.br, ring.bl];
    const sorted = [...pts].sort((a, b) => a.y - b.y);
    const top = sorted.slice(0, 2).sort((a, b) => a.x - b.x);
    const bottom = sorted.slice(2).sort((a, b) => a.x - b.x);
    const ordered = [top[0], top[1], bottom[1], bottom[0]].map((p) => ({
      x: p.x * scaleToFull,
      y: p.y * scaleToFull,
    }));
    const qrW = Math.hypot(ordered[1].x - ordered[0].x, ordered[1].y - ordered[0].y);
    const qrH = Math.hypot(ordered[3].x - ordered[0].x, ordered[3].y - ordered[0].y);
    return { corners: ordered, size: (qrW + qrH) / 2, orientation };
  };

  // ─── rAF loop ─────────────────────────────────────────────────────────────
  // Same structure as the proven CM page's loop — detect → gate on size →
  // require 2 consecutive in-range frames → crop → push to capturedFramesRef —
  // EXCEPT the detection canvas is now aspect-ratio-preserving (matching the
  // QR page's detScale pattern), not a fixed 600x600 square: forcing a real
  // (near-never-square) camera stream into a square canvas silently distorts
  // one axis, which was causing persistent false "Move back" prompts even with
  // the marker correctly framed.
  // No letter-reading here at all: capture is now a single, letter-agnostic
  // batch step, and everything derived from the letter happens afterward in
  // processAllFrames on these SAME 20 raw captures.

  const loop = () => {
    if (!isRunning.current) return;
    const video = videoRef.current, canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    const overlayCtx = overlayRef.current?.getContext('2d');
    if (!video||!canvas||!ctx||video.readyState<2) {
      animationFrameId.current = requestAnimationFrame(loop); return;
    }
    // `canvas` (full native resolution, e.g. 3000×3000) is ONLY ever read at
    // the moment of an actual capture, as the crop source a few lines below —
    // it's `hidden`, never shown, and detection reads from the separate
    // downscaled `dc`/`dctx` instead. Drawing it here unconditionally, every
    // tick, was full-res GPU work thrown away on ~29 of every 30 frames; it's
    // now drawn just-in-time, only on the tick a capture actually fires.
    // NOTE: unlike the OpenCV version this replaced, detection has NO cv
    // dependency, so there's no "wait for cvReady" gate here — the vanilla
    // detector can run the instant the camera stream is live. OpenCV is still
    // loaded in the background (see the mount effect below) because Stage 1/2
    // in processAllFrames still need it for ECC align + grid extraction; it
    // just no longer blocks live detection/capture from happening.

    const dc = detectionCanvasRef.current, dctx = detectionCtxRef.current;
    if (!dc || !dctx) { animationFrameId.current = requestAnimationFrame(loop); return; }

    // Detection-interval throttle (debug-panel tunable). rAF fires at display
    // refresh rate, which is unrelated to how often we actually need to run
    // detection — skip the draw+getImageData+detectMarker work entirely on
    // ticks that arrive before the interval has elapsed, just re-schedule.
    const nowMs = performance.now();
    if (nowMs - lastDetectAtRef.current < detectIntervalRef.current) {
      animationFrameId.current = requestAnimationFrame(loop); return;
    }
    lastDetectAtRef.current = nowMs;

    const detScale = Math.min(DETECTION_MAX / video.videoWidth, DETECTION_MAX / video.videoHeight);
    const detW = Math.round(video.videoWidth * detScale), detH = Math.round(video.videoHeight * detScale);
    if (dc.width !== detW || dc.height !== detH) { dc.width = detW; dc.height = detH; }
    dctx.drawImage(video, 0, 0, detW, detH);
    const imageData = dctx.getImageData(0, 0, detW, detH);

    try {
      const detectT0 = performance.now();
      const detection = detectMarker(imageData);
      const detectMs = performance.now() - detectT0;

      // Discard progress on a sustained tracking loss (see LOST_TRACKING_MS)
      // — covers "moved the camera away mid-scan". Checked BEFORE the
      // overlay draw below so the reset takes effect the same frame (the
      // progress pill disappears immediately, not one tick late).
      if (detection) {
        lastDetectionFoundAtRef.current = detectT0;
      } else if (capturedFramesRef.current.length > 0 && detectT0 - lastDetectionFoundAtRef.current > LOST_TRACKING_MS) {
        log(`tracking lost for >${LOST_TRACKING_MS}ms — discarding ${capturedFramesRef.current.length} captured frame(s)`);
        capturedFramesRef.current.forEach(f => { try { f.canvas.width = 0; f.canvas.height = 0; } catch(_) {} });
        capturedFramesRef.current = [];
        consecutiveRef.current = 0;
      }

      detectTickRef.current++;
      if (detectTickRef.current % 30 === 0) {
        const fr = lastFillRatioRef.current;
        const bd = lastBorderRef.current;
        const border = bd ? `${bd.passed}/4 [${bd.fracs.map((f) => f.toFixed(2)).join(' ')}]` : '—';
        const ir = lastInnerRatioRef.current;
        const innerTxt = ir !== null ? `${ir.toFixed(3)} (1:${(1 / ir).toFixed(2)})` : '—';
        log(`detect: ${detectMs.toFixed(1)}ms · components=${lastComponentCountRef.current} · inner=${innerTxt} · fillRatio=${fr !== null ? fr.toFixed(2) : '—'} · border=${border} · detW×H=${dc.width}×${dc.height}`);
      }
      if (overlayCtx) {
        overlayCtx.clearRect(0, 0, overlayRef.current!.width, overlayRef.current!.height);
        // Progress pill — same shared drawGuideMessage(..., progress) call QR
        // uses for its "Scanning... X%" overlay, just keyed off frames captured
        // so far instead of a decode-attempt counter.
        //
        // Priority order matters and is deliberate: Move closer/back checked
        // FIRST, Capturing progress only as the fallback. The previous
        // version gated Capturing on `captured > 0` and only fell to
        // guidance in the else branch — that avoided the overlap (both used
        // to be independent `if`s and could draw in the same frame) but
        // overcorrected: once a single frame had been captured, Move
        // closer/back was suppressed FOR THE REST OF THE SCAN. If the marker
        // then drifted out of range mid-capture (frame 6 of 20, say), the
        // progress pill just froze at "30%" with zero indication of why,
        // instead of telling the user to move — reported directly as a bug.
        // Checking detection's range FIRST fixes both: guidance always shows
        // when something's actually wrong (even mid-capture), and only falls
        // through to the progress pill when the marker is fine (or detection
        // is momentarily null/settling).
        const captured = capturedFramesRef.current.length;
        if (detection && detection.size < minPxRef.current) {
          drawGuideMessage(overlayCtx, 'Move closer', video.videoWidth, video.videoHeight, '#FF9500');
        } else if (detection && detection.size > maxPxRef.current) {
          drawGuideMessage(overlayCtx, 'Move back', video.videoWidth, video.videoHeight, '#9747FF');
        } else if (captured > 0 && captured < GRID_FRAMES) {
          const pct = Math.round((captured / GRID_FRAMES) * 100);
          drawGuideMessage(overlayCtx, `Capturing... ${pct}%`, video.videoWidth, video.videoHeight, '#037a3f', pct);
        }
      }
      if (detection && detection.size >= minPxRef.current && detection.size <= maxPxRef.current) {
        consecutiveRef.current++;
        if (consecutiveRef.current >= 2 && performance.now() - loopStartRef.current >= WARMUP_MS) {
          consecutiveRef.current = 0;

          // Draw the full-res frame NOW — this is the one tick that actually
          // needs it (see the comment at the top of loop()).
          ctx.drawImage(video, 0, 0);

          const pad = 40;
          const xs = detection.corners.map((p:any)=>p.x), ys = detection.corners.map((p:any)=>p.y);
          const cropX = Math.max(0, Math.min(...xs) - pad);
          const cropY = Math.max(0, Math.min(...ys) - pad);
          const cropW = Math.min(canvas.width,  Math.max(...xs) + pad) - cropX;
          const cropH = Math.min(canvas.height, Math.max(...ys) + pad) - cropY;

          const snap = document.createElement('canvas');
          snap.width = cropW; snap.height = cropH;
          snap.getContext('2d')!.drawImage(canvas, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

          const adjCorners = detection.corners.map((p:any) => ({ x: p.x - cropX, y: p.y - cropY }));

          capturedFramesRef.current.push({
            canvas: snap,
            corners: adjCorners,
            cropRect: { x: 0, y: 0, w: cropW, h: cropH },
            orientation: detection.orientation,
          });

          if (capturedFramesRef.current.length >= GRID_FRAMES) { isRunning.current = false; setStatus('processing'); return; }
        }
      } else {
        consecutiveRef.current = 0;
      }
    } catch(e) { console.error('Loop error:', e); }
    animationFrameId.current = requestAnimationFrame(loop);
  };

  // ─── Processing (two batch stages over the SAME 20 raw captures) ─────────
  // Stage 1 — resolve the marker-size letter: warp every captured frame to the
  // fixed LETTER_OUT size and sample BOTH corner copies → up to 40 reads.
  // Discard any that fail the parity check outright, then take a per-bit
  // majority vote across the survivors for one consensus code. A 40-sample
  // majority is far more robust than trusting whichever single frame happened
  // to read first.
  //
  // Stage 2 — now that the real alignmentSize/letter is known, re-warp the
  // SAME frames at that size, ECC align (against a reference that now also
  // renders the corner data-blocks — see buildReferenceForConfig), binarise,
  // extract, aggregate. Fingerprint id is deferred, so this displays the
  // extracted grid instead of calling /fingerprints/cm-authentication/ — that
  // call is the natural next step exactly where setGridInfo/setStatus('done')
  // are below.

  const processAllFrames = async () => {
    const frames = capturedFramesRef.current;
    log(`processAllFrames: ${frames.length} raw frames captured`);
    if (frames.length === 0) { setErrorKind('generic'); setErrorMsg('No frames captured — please rescan.'); setStatus('error'); return; }

    // ── Stage 1: resolve the letter ──
    setProcessingStage('resolving');
    log('stage 1: resolving marker-size letter…');
    const allCopies: string[] = [];
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const letterWarped = applyPerspective(f.canvas, f.corners, f.cropRect, LETTER_OUT);
      if (letterWarped) {
        const letterOriented = correctOrientation(letterWarped, f.orientation, LETTER_OUT);
        const gray = eccCanvasToGray(letterOriented, LETTER_OUT, LETTER_OUT);
        const read = sampleTwoCopies(gray, LETTER_OUT, LETTER_OUT, undefined, DEFAULT_GEOM);
        allCopies.push(read.binaryA, read.binaryB);
      }
      if (i % 4 === 3) await new Promise(r => setTimeout(r, 0));
    }

    const validParity = allCopies.filter(passesParityGate);
    log(`stage 1: ${validParity.length}/${allCopies.length} copies passed parity`);
    if (validParity.length === 0) {
      setLetterDiag({ total: allCopies.length, passedParity: 0, consensus: null });
      setErrorKind('invalid');
      setErrorMsg(`No corner-code copy passed the parity check across ${allCopies.length} reads — please rescan.`);
      setStatus('error');
      return;
    }
    const consensus = majorityVoteBinary(validParity);
    const info = lookupCode(consensus);
    setLetterDiag({ total: allCopies.length, passedParity: validParity.length, consensus });
    if (!info) {
      log(`stage 1: consensus "${consensus}" is not a registered letter — REJECTED`);
      setErrorKind('invalid');
      setErrorMsg(`Consensus code "${consensus}" (from ${validParity.length}/${allCopies.length} valid copies) isn't a registered letter — please rescan.`);
      setStatus('error');
      return;
    }
    log(`stage 1: resolved letter "${info.letter}" (consensus ${consensus})`);

    const cfg = info.sizeConfig as SizeConfig;
    cfgRef.current = cfg;
    buildReferenceForConfig(cfg, info.letter);
    setLetter(info.letter);
    setSetting(info.setting);

    // ── Stage 2: ECC align + binarise + extract, reusing the same captures ──
    setProcessingStage('extracting');
    log(`stage 2: extracting ${cfg.markerSize - 2*cfg.borderWidth}×${cfg.markerSize - 2*cfg.borderWidth} grid from ${frames.length} frames… binarisation=${binModeRef.current}`);
    const allBinaryArrays: number[][] = [];
    alignedFramesRef.current = [];
    const side = cfg.markerSize - 2 * cfg.borderWidth;
    let cornerAgreeCount = 0;
    const cornerExamples: string[] = [];
    // Per-bit-position stats (not just whole-code match) — pinpoints exactly
    // which of the 12 cells (6 bits × 2 corners) is unstable across frames,
    // rather than only knowing the two 6-bit codes disagreed overall.
    const bitFracSum = { bl: new Array(6).fill(0), br: new Array(6).fill(0) };
    let bitFracCount = 0;
    let debugCaptured = false;
    const debugAll = isDebug;
    const allFrames: Array<{ captured: string; aligned: string; orientation: number }> = [];
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const captureDebug = debugAll && !debugCaptured;
      const capturedUrl = captureDebug || debugAll ? f.canvas.toDataURL() : null;

      const corrected = applyPerspective(f.canvas, f.corners, f.cropRect, cfg.alignmentSize);
      try { f.canvas.width = 0; f.canvas.height = 0; } catch(_) {}
      if (!corrected) continue;

      const oriented = correctOrientation(corrected, f.orientation, cfg.alignmentSize);
      const aligned = eccAlign(oriented);
      alignedFramesRef.current.push(aligned);

      const bits = binarizeAndExtract(aligned);

      if (debugAll && capturedUrl) {
        allFrames.push({ captured: capturedUrl, aligned: aligned.toDataURL(), orientation: f.orientation });
      }

      if (captureDebug && capturedUrl && bits) {
        setExtractionImages({
          captured: capturedUrl,
          reference: referenceCanvasRef.current?.toDataURL() ?? undefined,
          aligned: aligned.toDataURL(),
          // NOTE: this shared slot is named `extracted` (QR's naming), but for
          // TS it holds the ORIENTED stage — labelled correctly in the render.
          extracted: oriented.toDataURL(),
          binarised: bitsToDataURL(bits, side),
        });
        setPerspectiveUrl(corrected.toDataURL());
        setCornerDebugUrl(drawCornerDebugOverlay(aligned, cfg));
        debugCaptured = true;
      }

      if (bits) {
        allBinaryArrays.push(bits);
        // Cross-check: does OUR OWN exact-formula decode of this exact uploaded
        // grid see the two corners agreeing? (chasing backend's corner_mismatch)
        const left = decodeCornerFromGrid(bits, side, cfg, "bl");
        const right = decodeCornerFromGrid(bits, side, cfg, "br");
        const leftOk = hasEvenParity(left.code), rightOk = hasEvenParity(right.code);
        const agree = left.code === right.code;
        if (agree) cornerAgreeCount++;
        for (let b = 0; b < 6; b++) { bitFracSum.bl[b] += left.fracs[b]; bitFracSum.br[b] += right.fracs[b]; }
        bitFracCount++;
        if (cornerExamples.length < 5)
          cornerExamples.push(`frame ${i}: bl=${left.code}(parity ${leftOk ? "ok" : "FAIL"}) br=${right.code}(parity ${rightOk ? "ok" : "FAIL"}) ${agree ? "AGREE" : "MISMATCH"}`);
      }

      if (i % 2 === 1) await new Promise(r => setTimeout(r, 0));
    }
    if (debugAll) setAllFramesDebug(allFrames);

    if (allBinaryArrays.length === 0) {
      setErrorKind('generic');
      setErrorMsg('Processing failed — no frames could be analyzed');
      setStatus('error');
      return;
    }

    // Average white-fraction per bit per corner across all frames — reveals
    // whether a mismatching bit is a clean flip (near 0 or 1, just the wrong
    // way) or genuinely marginal/borderline (~0.5, print/threshold issue at
    // that one physical cell) rather than random noise scattered everywhere.
    const expected = info.binary.split("").map(Number);
    const bitStats: string[] = [];
    for (let b = 0; b < 6; b++) {
      const blAvg = bitFracCount ? bitFracSum.bl[b] / bitFracCount : 0;
      const brAvg = bitFracCount ? bitFracSum.br[b] / bitFracCount : 0;
      bitStats.push(`bit${b} (expect ${expected[b]}): bl white-frac=${blAvg.toFixed(2)} · br white-frac=${brAvg.toFixed(2)}`);
    }

    setCornerCheck({ frames: allBinaryArrays.length, bothAgree: cornerAgreeCount, examples: cornerExamples, bitStats });
    log(`stage 2: corner cross-check — ${cornerAgreeCount}/${allBinaryArrays.length} frames' bl/br decode AGREE (exact formula, on the actual uploaded grid)`);
    for (const ex of cornerExamples) log(`  ${ex}`);
    for (const bs of bitStats) log(`  ${bs}`);

    const n = side * side;
    const sum = new Float32Array(n);
    for (const frame of allBinaryArrays) for (let i = 0; i < n; i++) sum[i] += frame[i];
    let agreeSum = 0;
    for (let i = 0; i < n; i++) {
      const frac = sum[i] / allBinaryArrays.length;
      agreeSum += Math.max(frac, 1 - frac);
    }
    const agreement = agreeSum / n;

    setGridInfo({ side, frames: allBinaryArrays.length, agreement });
    log(`stage 2: extracted ${allBinaryArrays.length} usable frames, ${(agreement*100).toFixed(1)}% cell agreement`);

    // ── Stage 3: authenticate with the real TS backend ──
    // Per TS_FRONTEND_API.md — send raw frames only, NEVER fingerprint_id or
    // setting_letter (self-decoding; the server doesn't trust either from the
    // client). Minimum 6 frames; we captured GRID_FRAMES(20) raw but some may
    // have failed to process, so re-check the floor here.
    if (allBinaryArrays.length < 6) {
      log(`stage 3: only ${allBinaryArrays.length} usable frames, need >=6 — aborting`);
      setErrorKind('generic');
      setErrorMsg(`Only ${allBinaryArrays.length} frame(s) processed successfully — need at least 6 to authenticate. Please rescan.`);
      setStatus('error');
      return;
    }
    if (!locationRef.current) {
      log('stage 3: no location available — aborting');
      setErrorKind('generic');
      setErrorMsg('Location is required to authenticate — please enable location access and rescan.');
      setStatus('error');
      return;
    }

    setProcessingStage('authenticating');
    log(`stage 3: POSTing to ${TS_BASE_URL}/fingerprints/ts-authentication/ — ${allBinaryArrays.length} frames × ${n} bits`);
    // Shows the "Slow internet connection" sub-banner if this stage runs long.
    setSlowNetwork(false);
    slowNetworkTimerRef.current = setTimeout(() => setSlowNetwork(true), 4000);
    try {
      const deviceName = typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 200) : undefined;
      // info.letter (not the `letter` state) — this is the same synchronous
      // function that resolved it in stage 1, so reading the local closure
      // variable avoids any risk of the React state update not having landed
      // yet by the time stage 3 runs.
      const requestBody = buildTSRequestBody(allBinaryArrays, locationRef.current, info.letter, {
        deviceName,
        frameMetadata: computeTSFrameMetadata(allBinaryArrays),
      });
      setLastRequestJson(JSON.stringify(requestBody, null, 2));
      const response = await sendTSRequestBody(requestBody);
      log(`stage 3: response OK — final_auth_result=${response.final_auth_result}, decode_status=${response.decode_status}, fingerprint_id=${response.fingerprint_id ?? 'null'}, setting_letter=${response.setting_letter ?? 'null'}`);
      setAuthResponse(response);
      setStatus('done');
    } catch (e) {
      // "Load failed" (Safari) / "Failed to fetch" (Chrome) is the browser's
      // generic TypeError for a request that never got a response at all —
      // CORS rejection, DNS failure, offline, mixed-content block, or the
      // server being unreachable. It is NOT an HTTP error status (those throw
      // a different, more specific message from sendTSBatch's !resp.ok branch).
      const isNetworkLevelFailure = e instanceof TypeError;
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      log(`stage 3: FAILED — ${msg}${isNetworkLevelFailure ? ' (network-level failure — request never completed; check CORS/DNS/reachability of ' + TS_BASE_URL + ', not an HTTP error status)' : ''}`);
      console.error('[TS auth]', e);
      setErrorKind(isNetworkLevelFailure ? 'network' : 'generic');
      setErrorMsg(e instanceof Error ? e.message : 'Network error — check your connection and try again');
      setStatus('error');
    } finally {
      if (slowNetworkTimerRef.current) { clearTimeout(slowNetworkTimerRef.current); slowNetworkTimerRef.current = null; }
      setSlowNetwork(false);
    }
  };

  useEffect(() => { if (status === 'processing') processAllFrames(); }, [status]);

  const reset = () => {
    capturedFramesRef.current.forEach(f => { try { f.canvas.width=0; f.canvas.height=0; } catch(_){} });
    capturedFramesRef.current = [];
    cfgRef.current = null;
    alignedFramesRef.current.forEach(c => { try { c.width=0; c.height=0; } catch(_){} });
    alignedFramesRef.current = [];
    referenceCanvasRef.current = null;
    refGrayNormRef.current = null;
    setSweepStatus('idle'); setSweepResults([]); setSweepDoneCount(0);
    setLetter(null); setSetting(null); setGridInfo(null);
    setLetterDiag(null);
    setAuthResponse(null);
    setProcessingStage('resolving');
    setErrorMsg(null);
    setExtractionImages({});
    setPerspectiveUrl(null);
    setAllFramesDebug([]);
    setCornerCheck(null);
    setCornerDebugUrl(null);
    setLastRequestJson(null);
    setErrorKind('generic');
    setProductExpanded(false);
    if (slowNetworkTimerRef.current) { clearTimeout(slowNetworkTimerRef.current); slowNetworkTimerRef.current = null; }
    setSlowNetwork(false);
    setStatus('capturing');
    isRunning.current = true;
    loop();
  };

  // ─── Render ──────────────────────────────────────────────────────────────

  const guideDimen  = videoDimensions ? Math.min(videoDimensions.width, videoDimensions.height) : 3000;
  const guideSizePx = (idealPxOverride / guideDimen) * 384;

  return (
    <div className="relative w-full min-h-screen overflow-hidden bg-white">
      {/* Landing page — Witomark logo is a placeholder; the real per-company
          backend integration is out of scope here (UI only). */}
      {!showScanner && (
        <div className="h-screen bg-white flex flex-col text-black overflow-hidden">
          {/* Brand header — matches QR's ActiveQRLandingPage exactly (h-7 logo,
              border-b). Real per-company branding is out of scope here (UI
              only); using the Witomark logo as the placeholder. */}
          <div className="flex items-center justify-center px-4 py-3 border-b border-gray-100">
            <Image
              src="/witomark-logo.png"
              alt="Witomark"
              width={200}
              height={48}
              className="h-7 w-auto object-contain"
            />
          </div>

          <div className="flex items-center gap-3 px-4 py-4">
            <div onClick={handleFingerprintTap} className="shrink-0 cursor-pointer select-none">
              <Image src="/TS-Fingerprint.png" alt="Dense Code" width={56} height={56} />
            </div>
            <div className="flex flex-col">
              <h2 className="text-h2 font-bold text-black">Verify authenticity</h2>
              <p className="text-body text-black leading-snug">
                Scan the Dense Code and verify product authenticity in seconds
              </p>
            </div>
          </div>

          <div className="flex justify-center px-4">
            <button
              onClick={handleScanClick}
              className="py-3 px-8 bg-black text-white text-btn font-medium rounded-full flex items-center justify-center gap-2 min-w-[220px]"
            >
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/camera.png" alt="" width={20} height={20} />
              Scan Witomark
            </button>
          </div>

          <div className="fixed bottom-0 left-0 right-0 bg-[#02BC5F] py-3 text-center z-10">
            <p className="text-white text-ref font-medium">Authentication powered by Witomark</p>
          </div>

          {/* Debug password modal — 5 taps on the fingerprint icon above,
              same password/flow as QR's ActiveQRLandingPage. */}
          {showPasswordModal && (
            <div className="fixed inset-0 z-[9998] flex items-center justify-center bg-black/60">
              <div className="bg-white rounded-2xl p-6 mx-6 shadow-xl w-full max-w-xs">
                <h3 className="text-h2 font-bold mb-3 text-black">Debug Mode</h3>
                <input
                  type="password"
                  value={passwordInput}
                  onChange={(e) => { setPasswordInput(e.target.value); setPasswordError(false); }}
                  onKeyDown={(e) => e.key === "Enter" && handlePasswordSubmit()}
                  placeholder="Enter password"
                  className="w-full border border-gray-300 rounded-lg px-3 py-2 text-body text-black mb-2 outline-none focus:border-gray-500"
                  autoFocus
                />
                {passwordError && (
                  <p className="text-red-500 text-ref mb-2">Incorrect password</p>
                )}
                <div className="flex gap-2 mt-1">
                  <button
                    onClick={() => { setShowPasswordModal(false); setPasswordInput(""); setPasswordError(false); }}
                    className="flex-1 py-2 text-btn border border-gray-200 rounded-full text-gray-700"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={handlePasswordSubmit}
                    className="flex-1 py-2 text-btn bg-black text-white rounded-full"
                  >
                    Enter
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Scanner — shown after the user taps Scan */}
      {showScanner && (
      <div className="min-h-screen bg-gray-50">
        <div className="max-w-md mx-auto p-4">
          {/* Brand header — same logo size + bottom border as the landing page
              (and QR's ActiveQRLandingPage), not a smaller in-scanner variant.
              -mt-4/-mx-4 cancel the parent p-4 so the header sits flush at the
              top and its border spans edge-to-edge, like the landing page. */}
          <div className="flex items-center justify-center px-4 py-3 border-b border-gray-100 -mx-4 -mt-4">
            <Image
              src="/witomark-logo.png"
              alt="Witomark"
              width={200}
              height={48}
              className="h-7 w-auto object-contain"
            />
          </div>

          {/* Subtitle only shown while actively scanning — hidden once a result
              lands (done/error), matching the mockup's boxless result cards. */}
          {(status === 'capturing' || status === 'processing') && (
            <div className="text-center mb-6 mt-4">
              <p className="text-body text-black px-4">
                Fit the Dense Code in the green square frame<br />and keep it in focus
              </p>
            </div>
          )}

          {/* Camera box — only exists while capturing/processing; once the scan
              lands on a result (done/error) it disappears entirely and the
              result/error card below renders on its own, matching the mockup. */}
          {(status === 'capturing' || status === 'processing') && (
            <div className="relative w-fit mx-auto z-50 rounded-2xl overflow-hidden bg-black shadow-lg">
              <video ref={videoRef} className="w-96 h-96 object-cover" autoPlay playsInline muted />
              <canvas ref={overlayRef} className="absolute top-0 left-0 w-full h-full pointer-events-none z-20" />
              <canvas ref={canvasRef} className="hidden" />
              {status === 'capturing' && (
                <div className="absolute top-1/2 left-1/2 pointer-events-none z-10"
                  style={{ width:`${guideSizePx}px`, height:`${guideSizePx}px`, transform:'translate(-50%,-50%)' }}>
                  {/* Green corner-bracket reticle */}
                  <div className="absolute top-0 left-0 w-6 h-6 border-t-4 border-l-4 border-[#1CE882] rounded-tl-md" />
                  <div className="absolute top-0 right-0 w-6 h-6 border-t-4 border-r-4 border-[#1CE882] rounded-tr-md" />
                  <div className="absolute bottom-0 left-0 w-6 h-6 border-b-4 border-l-4 border-[#1CE882] rounded-bl-md" />
                  <div className="absolute bottom-0 right-0 w-6 h-6 border-b-4 border-r-4 border-[#1CE882] rounded-br-md" />
                </div>
              )}
              {status === 'processing' && (
                <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-[#f2f2f2] gap-3 p-4">
                  <Loader className="w-10 h-10 animate-spin text-gray-400" />
                  <p className="text-body font-medium text-black text-center leading-tight">
                    Verifying<br />Dense Code…
                  </p>
                  {slowNetwork && (
                    <span className="px-4 py-1.5 rounded-full bg-red-50 text-red-600 text-ref font-medium">
                      Slow internet connection
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {zoomRange.max > zoomRange.min && status !== 'done' && status !== 'error' && (
            <div className="mt-3 px-1">
              <div className="flex items-center gap-3">
                <span className="text-xs text-gray-500 w-10">Zoom</span>
                <input type="range" min={zoomRange.min} max={zoomRange.max} step={0.1} value={zoomLevel}
                  onChange={e => handleZoomChange(Number(e.target.value))} className="flex-1 accent-blue-600" />
                <span className="text-xs font-mono text-gray-700 w-10 text-right">{zoomLevel.toFixed(1)}×</span>
              </div>
            </div>
          )}

          {status === 'done' && authResponse && (
            <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex flex-col">
              {(() => {
                const r = authResponse.final_auth_result;
                const isTest = r === 'genuine_test' || r === 'counterfeit_test';
                let icon = '/Result Error.png', heading = 'Something went wrong', subtext = 'Please scan again';
                if (r === 'genuine' || r === 'genuine_test') { icon = '/Result Genuine.png'; heading = 'Genuine Product'; subtext = 'Product verification successful'; }
                else if (r === 'counterfeit' || r === 'counterfeit_test') { icon = '/Result Counterfeit.png'; heading = 'Tampering detected'; subtext = 'This product might not be genuine'; }
                else if (r === 'recorded') { icon = '/Result Recorded.png'; heading = 'Values Recorded'; subtext = 'Calibration values recorded'; }
                else if (r === 'not_registered') { icon = '/Result Error.png'; heading = 'Invalid Dense Code'; subtext = 'Please scan a valid Dense Code'; }
                else if (r === 'blurred') { icon = '/Result Blur.png'; heading = 'Blurry Scan Detected'; subtext = 'Hold still and scan again'; }
                return (
                  <div className="flex items-center gap-4">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={icon} alt={heading} className="w-12 h-12 shrink-0" />
                    <div>
                      <div className="flex items-center gap-2 mb-0.5">
                        <h4 className="text-h2 font-bold text-black">{heading}</h4>
                        {isTest && <span className="text-[0.6rem] font-bold uppercase tracking-wide bg-orange-100 text-orange-600 px-1.5 py-0.5 rounded-full">Demo</span>}
                      </div>
                      <p className="text-body text-black">{subtext}</p>
                    </div>
                  </div>
                );
              })()}

              {/* Product card — ONLY renders when the backend actually returned
                  real product data (matches QR's hasProductContent gate at
                  src/app/[slug]/page.tsx:1725). No placeholder/dummy content:
                  a prior version of this card hardcoded a fake product name,
                  a stock image, and an entirely made-up description that
                  displayed regardless of what the backend returned — neither
                  QR nor CM do this, and it was a mistake to add it here. */}
              {(authResponse.final_auth_result === 'genuine' || authResponse.final_auth_result === 'genuine_test') &&
               !!(authResponse.product_images?.length || authResponse.product_name || authResponse.product_description) && (
                <div className="mt-3 pt-3 border-t border-gray-100">
                  {!!authResponse.product_images?.length && (
                    <div className="w-full rounded-lg overflow-hidden mb-2" style={{ aspectRatio: '4/3' }}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={authResponse.product_images[0]}
                        alt={authResponse.product_name ?? ''}
                        className="w-full h-full object-cover"
                      />
                    </div>
                  )}
                  {authResponse.product_name && (
                    <h5 className="font-bold text-black text-body mb-1">{authResponse.product_name}</h5>
                  )}
                  {authResponse.product_description && (
                    <p className="text-ref text-gray-600 leading-snug">
                      {(() => {
                        const desc = authResponse.product_description;
                        const limit = 120;
                        const isLong = desc.length > limit;
                        const shown = productExpanded || !isLong ? desc : desc.slice(0, limit);
                        return (
                          <>
                            {shown}
                            {isLong && (
                              <>
                                {productExpanded ? ' ' : '... '}
                                <button onClick={() => setProductExpanded(v => !v)} className="text-[#02BC5F] font-semibold">
                                  {productExpanded ? 'READ LESS' : 'READ MORE'}
                                </button>
                              </>
                            )}
                          </>
                        );
                      })()}
                    </p>
                  )}
                </div>
              )}

            </div>
          )}

          {status === 'error' && (
            <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4">
              {(() => {
                let heading = 'Something went wrong', subtext = 'Please scan again';
                if (errorKind === 'invalid') { heading = 'Invalid Dense Code'; subtext = 'Please scan a valid Dense Code'; }
                else if (errorKind === 'network') { heading = 'Unstable Internet'; subtext = 'Please scan with better connection'; }
                else if (errorKind === 'device_unsupported') { heading = 'Device not supported'; subtext = "This device's camera is not compatible with scanning. Please try a different device."; }
                return (
                  <div className="flex items-center gap-4">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/Result Error.png" alt={heading} className="w-12 h-12 shrink-0" />
                    <div>
                      <h4 className="text-h2 font-bold text-black">{heading}</h4>
                      <p className="text-body text-black">{subtext}</p>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}

          {(status === 'done' || status === 'error') && (
            <button onClick={reset}
              className="mt-4 px-12 mx-auto py-4 flex justify-center items-center gap-2 text-btn font-medium bg-black text-white rounded-full hover:bg-gray-900 transition-colors">
              Scan Again
            </button>
          )}

          {/* Ref ID — below the Scan Again button, outside the card, matching
              the mockup. Only present for a real backend result (done); the
              client-side/network error states have no reference_id to show. */}
          {status === 'done' && authResponse && (
            <div className="mt-4 text-ref text-gray-500 flex items-center justify-center gap-2">
              <span className="tracking-wide">Ref ID:</span>
              <span className="font-mono select-all">{authResponse.reference_id}</span>
            </div>
          )}

          {isDebug && (
            <div className="mt-6 space-y-4 border-t-2 border-dashed border-gray-400 pt-4">
              <p className="text-xs font-bold text-black uppercase tracking-widest text-center">
                Debug panel
              </p>

              <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200 space-y-1">
                <p className="text-xs font-medium text-black">Status: <span className="font-mono">{status}</span>{status === 'processing' && ` (${processingStage})`}</p>
                <p className="text-xs font-medium text-black">Letter: <span className="font-mono">{letter ?? '(unresolved)'}</span>{setting != null && ` · setting ${setting}`}</p>
                {letterDiag && (
                  <p className="text-xs font-medium text-black">
                    Corner-code copies: {letterDiag.passedParity}/{letterDiag.total} passed parity
                    {letterDiag.consensus && <> · consensus <span className="font-mono">{letterDiag.consensus}</span></>}
                  </p>
                )}
                {cfgRef.current && (
                  <>
                    <p className="text-xs font-medium text-black">
                      Size: {cfgRef.current.markerSize}px, border={cfgRef.current.borderWidth}, align={cfgRef.current.alignmentSize}px (×{cfgRef.current.alignmentMultiple})
                    </p>
                    <p className="text-xs font-medium text-black">
                      Grid: {cfgRef.current.markerSize - 2 * cfgRef.current.borderWidth}×{cfgRef.current.markerSize - 2 * cfgRef.current.borderWidth} = {(cfgRef.current.markerSize - 2 * cfgRef.current.borderWidth) ** 2} bits
                    </p>
                  </>
                )}
                <p className="text-xs font-medium text-black">
                  Location: {locationRef.current ? `${locationRef.current.latitude.toFixed(4)}, ${locationRef.current.longitude.toFixed(4)}` : 'pending'}
                </p>
                <p className="text-xs font-medium text-black">
                  TS API: <span className="font-mono">{TS_BASE_URL}/fingerprints/ts-authentication/</span>
                </p>
                {status === 'error' && errorMsg && (
                  <p className="text-xs font-medium text-red-600">Error detail: {errorMsg}</p>
                )}
              </div>

              {availableCameras.length > 0 && (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                  <label className="flex items-center gap-3">
                    <span className="text-xs font-bold text-black w-14 shrink-0">Camera</span>
                    <select
                      value={selectedCameraId ?? ''}
                      onChange={(e) => switchCamera(e.target.value)}
                      className="flex-1 text-xs border border-gray-300 rounded px-2 py-1.5 text-black"
                    >
                      {availableCameras.map((d, i) => (
                        <option key={d.deviceId} value={d.deviceId}>
                          Cam {i + 1}{d.deviceId === bestCameraId ? ' (Best)' : ''}: {d.label || `camera ${i + 1}`}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              {/* Binarisation A/B — change, then Scan Again, and compare the
                  Binarised thumbnail + the BER in the auth response above.
                  Each mode fails differently on this marker; see
                  binarizeAndExtract for the per-mode reasoning. */}
              <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                <p className="text-xs font-bold text-black mb-2">Binarisation method</p>
                <div className="grid grid-cols-2 gap-1.5">
                  {BIN_MODES.map((m) => (
                    <button
                      key={m.id}
                      onClick={() => setBinMode(m.id)}
                      className={`text-[11px] py-1.5 px-2 rounded border ${
                        binMode === m.id
                          ? 'bg-black text-white border-black font-bold'
                          : 'bg-white text-black border-gray-300'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                <p className="text-[10px] text-gray-500 mt-2">
                  Applies on the next scan. Compare the Binarised image and BER between modes —
                  lower BER wins. Does not affect letter resolution (that uses its own threshold).
                </p>
              </div>

              {/* Binarization sweep — brute-forces 100 Adaptive Gaussian
                  (blockSize, C) combos against THIS scan's already-aligned
                  frames (no re-detection), one ts-authentication POST per
                  combo. Same idea as the CM version (fasiculus-cm/expt), but
                  reuses this file's real pipeline instead of a separate copy.
                  Requires a completed scan first (needs a resolved letter). */}
              <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                <p className="text-xs font-bold text-black mb-2">Binarization sweep ({BIN_SWEEP_CONFIGS.length} configs)</p>
                <button
                  onClick={runBinarizationSweep}
                  disabled={!letter || alignedFramesRef.current.length === 0 || sweepStatus === 'running'}
                  className="w-full text-xs font-medium bg-black text-white rounded px-3 py-2 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {sweepStatus === 'running'
                    ? `Running… ${sweepDoneCount}/${BIN_SWEEP_CONFIGS.length}`
                    : letter ? `Run sweep (setting ${letter})` : 'Run a scan first'}
                </button>
                <p className="text-[10px] text-gray-500 mt-2">
                  Re-binarizes THIS scan&apos;s 20 aligned frames at every (blockSize, C) combo and posts each as its
                  own batch — check BER by ref ID on the backend to find the best config. Does not affect the
                  scan above; uses cached frames, no rescan needed.
                </p>
                {sweepResults.length > 0 && (
                  <div className="mt-3 space-y-0.5 max-h-64 overflow-y-auto border-t border-gray-100 pt-2">
                    {sweepResults.map(r => (
                      <div key={r.label} className="flex items-center gap-2 text-[11px] font-mono py-0.5">
                        <span className="w-24 text-gray-600 shrink-0">{r.label}</span>
                        <span className="text-gray-300">→</span>
                        <span className={
                          r.status === 'done'    ? 'text-green-700' :
                          r.status === 'running' ? 'text-amber-500' :
                          r.status === 'error'   ? 'text-red-400'   : 'text-gray-300'
                        }>
                          {r.status === 'done'    ? r.refId :
                           r.status === 'running' ? 'running…' :
                           r.status === 'error'   ? r.refId : '—'}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                <p className="text-xs font-bold text-black mb-2">Detection range</p>
                <div className="flex items-center gap-3">
                  <label className="flex-1">
                    <span className="text-[10px] text-gray-500 block mb-0.5">Min(px)</span>
                    <input type="number" value={minPxOverride}
                      onChange={(e) => { const v = Number(e.target.value) || 0; setMinPxOverride(v); minPxRef.current = v; }}
                      className="w-full text-xs border border-gray-300 rounded px-2 py-1 text-black" />
                  </label>
                  <label className="flex-1">
                    <span className="text-[10px] text-gray-500 block mb-0.5">Ideal(px)</span>
                    <input type="number" value={idealPxOverride}
                      onChange={(e) => setIdealPxOverride(Number(e.target.value) || 0)}
                      className="w-full text-xs border border-gray-300 rounded px-2 py-1 text-black" />
                  </label>
                  <label className="flex-1">
                    <span className="text-[10px] text-gray-500 block mb-0.5">Max(px)</span>
                    <input type="number" value={maxPxOverride}
                      onChange={(e) => { const v = Number(e.target.value) || 0; setMaxPxOverride(v); maxPxRef.current = v; }}
                      className="w-full text-xs border border-gray-300 rounded px-2 py-1 text-black" />
                  </label>
                </div>
              </div>

              <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                <p className="text-xs font-bold text-black mb-2">Detection interval</p>
                <label className="block">
                  <span className="text-[10px] text-gray-500 block mb-0.5">Min gap between detection runs</span>
                  <select value={detectIntervalMs}
                    onChange={(e) => { const v = Number(e.target.value); setDetectIntervalMs(v); detectIntervalRef.current = v; }}
                    className="w-full text-xs border border-gray-300 rounded px-2 py-1.5 text-black">
                    {Array.from({ length: 17 }, (_, i) => 20 + i * 10).map((ms) => (
                      <option key={ms} value={ms}>{ms}ms</option>
                    ))}
                  </select>
                </label>
                <p className="text-[10px] text-gray-500 mt-2">
                  Applies immediately, mid-scan. Not tied to display refresh rate — rAF still fires every tick, but
                  the draw+detect work is skipped until this many ms have passed since the last run. Lower = more
                  attempts/sec (higher CPU); higher = fewer attempts/sec (lower CPU, slower to react to framing).
                </p>
              </div>

              <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                <p className="text-xs font-bold text-black mb-2">Camera feed size</p>
                <div className="flex items-center gap-2">
                  <input type="number" step={10} defaultValue={cameraIdealPxOverride} ref={cameraFeedPxInputRef}
                    className="flex-1 text-xs border border-gray-300 rounded px-2 py-1.5 text-black" />
                  <button type="button"
                    onClick={() => applyCameraFeedSize(Number(cameraFeedPxInputRef.current?.value) || CAMERA_IDEAL_PX)}
                    className="text-xs font-medium bg-black text-white rounded px-3 py-1.5">
                    Apply
                  </button>
                </div>
                <p className="text-[10px] text-gray-500 mt-2">
                  Requested square capture resolution (ideal — the hardware picks its closest supported mode).
                  Applying restarts the camera stream on the current device, so it interrupts an in-progress scan.
                  Current: {cameraIdealPxOverride}px.
                </p>
              </div>

              {authResponse && (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200 space-y-1">
                  <p className="text-xs font-bold text-black mb-1">Last auth response</p>
                  <p className="text-xs font-medium text-black">reference_id: <span className="font-mono">{authResponse.reference_id}</span></p>
                  <p className="text-xs font-medium text-black">fingerprint_id (decoded by backend): <span className="font-mono">{authResponse.fingerprint_id ?? 'null'}</span></p>
                  <p className="text-xs font-medium text-black">setting_letter (decoded by backend): <span className="font-mono">{authResponse.setting_letter ?? 'null'}</span> {letter && `(client resolved: ${letter})`}</p>
                  {authResponse.best_ber_score != null && <p className="text-xs font-medium text-black">BER: {authResponse.best_ber_score.toFixed(2)}% (v2: {authResponse.best_ber_v2_score?.toFixed(2)}%)</p>}
                  {authResponse.product_name && <p className="text-xs font-medium text-black">product: {authResponse.product_name}</p>}
                </div>
              )}

              {Object.values(extractionImages).some(Boolean) && (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                  <p className="text-xs font-bold text-black mb-2">
                    Pipeline · frame 1
                    <span className="block font-normal text-gray-500">
                      Stages 1-4 are each step&apos;s output in order, so a break shows up at the stage that
                      caused it. One frame, not a summary: all {GRID_FRAMES} are extracted and majority-voted
                      before upload, so a single weak frame is outvoted rather than decisive.
                    </span>
                  </p>
                  <div className="grid grid-cols-2 gap-2">
                    {(
                      [
                        // Pipeline order, matching CM's debug panel:
                        // raw crop → perspective warp → orientation → ECC align.
                        ["1 · Captured (cropped)", extractionImages.captured],
                        [`2 · Perspective${cfgRef.current ? ` (${cfgRef.current.alignmentSize}px)` : ''}`, perspectiveUrl ?? undefined],
                        ["3 · Oriented", extractionImages.extracted],
                        ["4 · ECC aligned", extractionImages.aligned],
                        ["Reference (ECC target)", extractionImages.reference],
                        ["Binarised grid (uploaded)", extractionImages.binarised],
                      ] as [string, string | undefined][]
                    ).map(([label, src]) => (
                      <div key={label}>
                        <p className="text-[10px] text-gray-500 mb-1">{label}</p>
                        {src ? (
                          /* eslint-disable-next-line @next/next/no-img-element */
                          <img src={src} alt={label} className="w-full rounded border border-gray-100" />
                        ) : <div className="w-full aspect-square rounded bg-gray-100" />}
                      </div>
                    ))}
                  </div>
                  {gridInfo && (
                    <p className="text-[11px] text-gray-400 mt-2">
                      Grid: {gridInfo.side}×{gridInfo.side}, {gridInfo.frames} frames sent, {(gridInfo.agreement * 100).toFixed(1)}% cell agreement across frames.
                    </p>
                  )}
                </div>
              )}
              {!Object.values(extractionImages).some(Boolean) && (status === 'done' || status === 'error') && (
                <p className="text-xs text-gray-400 text-center">Enable debug before scanning to capture pipeline images</p>
              )}

              {/* ALL 20 frames — not just frame 1 — so a fold/twist/alignment
                  problem can be checked for consistency across the whole
                  batch (is every frame broken the same way, or just some?)
                  rather than judged off a single spot-checked frame. */}
              {allFramesDebug.length > 0 && (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                  <p className="text-xs font-bold text-black mb-2">
                    All {allFramesDebug.length} captured frames — Captured (raw crop) / Aligned (post-ECC)
                  </p>
                  <div className="grid grid-cols-4 gap-1.5">
                    {allFramesDebug.map((f, i) => (
                      <div key={i} className="space-y-1">
                        <p className="text-[9px] text-gray-500 text-center">#{i + 1} · rot{f.orientation}</p>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={f.captured} alt={`Frame ${i + 1} captured`} className="w-full rounded border border-gray-100" />
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img src={f.aligned} alt={`Frame ${i + 1} aligned`} className="w-full rounded border border-gray-100" />
                      </div>
                    ))}
                  </div>
                  <p className="text-[10px] text-gray-400 mt-2">
                    <b>rot</b> is the rotation applied (0/1/2/3 = 0°/90°/180°/270°). Every frame of one scan
                    shows the same physical marker, so <b>rot should be identical across all 20</b> — if it
                    varies, orientation detection is unstable and the ECC align will fight itself. A twisted
                    or heavily shifted &ldquo;Aligned&rdquo; thumbnail means that frame&apos;s corners were
                    ordered or rotated wrong before the perspective warp.
                  </p>
                </div>
              )}

              {cornerDebugUrl && (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                  <p className="text-xs font-bold text-black mb-2">Corner-code sample boxes (red) · frame 1, ECC-aligned</p>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={cornerDebugUrl} alt="Corner boxes" className="w-full rounded border border-gray-100" />
                </div>
              )}

              {cornerCheck && (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                  <p className="text-xs font-bold text-black mb-1">Corner cross-check (exact formula, actual uploaded grids)</p>
                  <p className="text-xs font-medium text-black mb-2">
                    {cornerCheck.bothAgree}/{cornerCheck.frames} frames: bl/br decode AGREE
                  </p>
                  <div className="space-y-0.5">
                    {cornerCheck.examples.map((ex, idx) => (
                      <p key={idx} className="text-[10px] font-mono text-gray-600">{ex}</p>
                    ))}
                  </div>
                  <p className="text-xs font-bold text-black mt-3 mb-1">Per-bit white-fraction (avg across all frames)</p>
                  <div className="space-y-0.5">
                    {cornerCheck.bitStats.map((bs, idx) => (
                      <p key={idx} className="text-[10px] font-mono text-gray-600">{bs}</p>
                    ))}
                  </div>
                </div>
              )}

              {lastRequestJson && (
                <div className="bg-gray-900 rounded-xl p-3 shadow-sm border border-gray-200">
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-xs font-bold text-yellow-400">Last request body (POSTed to ts-authentication)</p>
                    <button
                      onClick={() => { navigator.clipboard?.writeText(lastRequestJson); log('copied last request body to clipboard'); }}
                      className="text-[10px] font-bold text-black bg-yellow-400 px-2 py-1 rounded"
                    >
                      Copy
                    </button>
                  </div>
                  <textarea
                    readOnly
                    value={lastRequestJson}
                    className="w-full h-40 bg-gray-800 text-green-400 p-2 rounded font-mono text-[9px] resize-none"
                  />
                </div>
              )}

              <div className="bg-gray-900 rounded-xl p-3 shadow-sm border border-gray-200">
                <p className="text-xs font-bold text-yellow-400 mb-2">Logs</p>
                <textarea
                  readOnly
                  value={logs.join('\n')}
                  className="w-full h-52 bg-gray-800 text-green-400 p-2 rounded font-mono text-[9px] resize-none"
                />
              </div>
            </div>
          )}
        </div>
      </div>
      )}
    </div>
  );
};

export default TSVanillaDetectionTestPage;
