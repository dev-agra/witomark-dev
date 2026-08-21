"use client";

// CIGARETTE-BUTT FINGERPRINT — DETECTION + EXTRACTION POC ONLY.
//
// Not a real product route: no backend call, no location. Flow mirrors TS
// Fingerprint's actual scanning UX: pick the grid setting first (camera not
// open yet), start scanning, auto-capture GRID_FRAMES full-res frames as the
// marker is detected, then process all of them and show per-frame BER
// against a pasted ground-truth bit stream.
//
// Deliberately kept SEPARATE from /ts, not folded into it — this format
// likely needs its own camera profile (probably the macro/ultra-wide lens,
// which TS's tiering deliberately AVOIDS for its own marker size — see
// selectCameraForTS's iOS "Back Camera" comment in src/lib/camera.ts), and
// bolting an unproven, much-smaller-scale detector onto the live TS route
// would risk the calibration work already done there. Same pattern as the
// earlier /cm-js experiment: clone the proven pieces, isolate the unproven
// change.
//
// Reused as-is from src/app/ts/all/page.tsx: the vanilla-JS grayscale/Otsu/
// connected-components pipeline, the 4-corner extraction, and the border-
// ring darkness probe (construction-aware: the real marker's outer border is
// a solid black FRAME, not a filled blob, so a fill-ratio gate would reject
// real markers too — the border probe is what actually distinguishes "a real
// printed frame" from "a random dark blob that happens to pass a loose
// aspect-ratio check", which is what was drawing outlines on background
// clutter before this rewrite). And the perspective-warp + Otsu-threshold +
// grid-read pipeline (getPerspectiveTransform/warpPerspective/resize/
// threshold via OpenCV.js), used here for extraction.
//
// Geometry (CIG_* constants, buildCigSetting) is ported from the backend
// team's verified generation notebook (cigarette_marker_pipeline(1).ipynb) —
// verified against its own printed tables for settings 'a' and 't' (the two
// extremes) before being wired in; every derived value matched exactly.

import { useRef, useState, useEffect } from "react";
import { Loader } from "lucide-react";
import { useDebug } from "@/lib/debug-context";
import { selectCameraForTS, type TSCameraTier } from "@/lib/camera";
import { drawGuideMessage } from "@/lib/scanner-ui";

declare global {
  interface Window { cv: any; } // eslint-disable-line @typescript-eslint/no-explicit-any -- OpenCV.js has no first-party types
}

// ─── Vanilla-JS detector core (ported verbatim from TS Fingerprint) ─────────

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

type Point = { x: number; y: number };

type Component = {
  size: number;
  minX: number; maxX: number; minY: number; maxY: number;
  // Corner extremes via (x+y)/(x-y) extrema — correctly recovers the 4 true
  // corners of a rotated rectangle of ANY aspect ratio for most in-frame
  // rotations (same technique TS uses for its square marker). Known weak
  // spot, not yet handled: a very elongated rectangle rotated close to 45°
  // can produce near-ties between adjacent corners — revisit if real testing
  // shows rotated candidates being missed.
  tl: Point; tr: Point; br: Point; bl: Point;
};

// Raised from an earlier 6px after real-device testing showed tiny noise
// specks (pointing the camera at a low-texture dark surface can produce
// hundreds of sub-10px components) satisfying the loose aspect-ratio check
// purely by chance. Still a guess, not calibrated against real footage of
// the actual marker — retune once real samples exist.
const MIN_COMPONENT_PX = 30;

// Max dimension for the downscaled detection canvas (perf only, same as TS).
const DETECTION_MAX = 600;

const DETECT_INTERVAL_MS = 120;

// ─── In-frame size gate + guide messaging — ported from TS's actual guide-box
// behavior (min/max/target px + "Move closer"/"Move back", src/app/ts/all/
// page.tsx), not just its visual reticle. TS measures its SQUARE marker's
// size as the average of two adjacent sides (qrW+qrH)/2, which only makes
// sense because both sides are expected to be roughly equal. This marker is
// a 2:1 rectangle, so the same average would blend the short and long sides
// into a number that isn't physically meaningful for "how far away is it" —
// the SHORT side alone (already computed as shortSideFullPx at match time,
// same metric used in the MATCH log line) is the correct analogue.
//
// TARGET_PX is set from the one real-device measurement so far (~305px
// short side, at the 1080px/zoom-tier band the earlier successful test used)
// — an estimate, not a calibration, pending a fresh test under the tier
// table now actually in use (selectCameraForTS). MIN/MAX use a wider ±20%
// band than TS's tight ±8%, deliberately, since this hasn't been validated.
const CIG_TARGET_PX = 305;
const CIG_MIN_PX = 245;
const CIG_MAX_PX = 365;
// Candidates whose bounding box strays outside this window (centered on the
// detection canvas, matching where the on-screen guide box is drawn) are
// rejected outright — same multiplier TS uses, so a monitor bezel or
// doorframe elsewhere in the shot can't register as a match just because it
// happens to pass the aspect/border/inner-square checks.
const CIG_GUIDE_WINDOW_HALF_PX = CIG_MAX_PX * 1.4;

// ─── Shape validation — the part that's actually different from TS ─────────

// Outer rectangle: long side ≈ 2× short side. Tolerance is generous on
// purpose for a first pass — better to over-accept and see real candidate
// stats in the log than to silently reject everything before we know what
// real photos even look like.
const OUTER_ASPECT_TARGET = 2.0;
const OUTER_ASPECT_MIN = 1.5;
const OUTER_ASPECT_MAX = 2.6;

// Inner square: side ≈ outer's SHORT side / 3 (per spec: "3.6mm x 7.2mm...
// square inside with a side of roughly x/3" — x is the short side).
const INNER_RATIO_TARGET = 1 / 3;
const INNER_RATIO_MIN = 0.22;
const INNER_RATIO_MAX = 0.45;

// ─── Border-ring probe (ported from TS — the actual fix for false positives
// on background clutter) ──────────────────────────────────────────────────
// The real marker's outer border is a solid BLACK FRAME (see
// generate_cig_marker: the whole canvas starts black, only the interior
// grid gets painted), not a filled blob — its own fill ratio is naturally
// LOW, so a "reject sparse shapes" gate would reject real markers too. What
// actually distinguishes a genuine frame from a random dark blob that
// happens to pass the aspect check is that a frame's EDGES are consistently
// dark at a small inset all the way around — exactly what this checks.
const BORDER_PROBE_INSET = 0.06; // slightly more generous than TS's 0.043 — untested at this marker's scale
const BORDER_EDGE_DARK_MIN = 0.75;
const BORDER_EDGES_REQUIRED = 3;
const BORDER_SAMPLES_PER_EDGE = 10;

function dist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// Diagnostics returned even when no full match is found — useful for tuning
// via the logs, even though the live overlay itself now only draws on a
// confirmed match (an earlier version also drew a "closest candidate"
// overlay, which is exactly what was drawing outlines on background
// clutter — removed for that reason).
type DetectionResult = {
  match: { outer: Component; inner: Component; outerAspect: number; innerRatio: number } | null;
  componentCount: number;
  bestOuterCandidate: { outer: Component; aspect: number } | null;
  bestInnerRatioTried: number | null;
};

function detectMarker(imageData: ImageData, buffers: VanillaBuffers, guideHalfDet?: number): DetectionResult {
  const { width: w, height: h } = imageData;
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

  // 2. Otsu → binarise (1 = dark/foreground, matching a dark-ink marker on a
  // lighter filter — flip this if the real print is light-on-dark).
  const threshold = otsuFromHistogram(hist, n);
  for (let i = 0; i < n; i++) bin[i] = gray[i] < threshold ? 1 : 0;

  // 3. Connected components (4-connectivity), destructive flood fill.
  const comps: Component[] = [];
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

  // 4. Outer-rectangle search.
  comps.sort((a, b) => b.size - a.size);
  const outerCandidates = comps.slice(0, 20);

  let bestOuterCandidate: { outer: Component; aspect: number } | null = null;
  let bestInnerRatioTried: number | null = null;
  let match: DetectionResult["match"] = null;

  for (const outer of outerCandidates) {
    const bw = outer.maxX - outer.minX, bh = outer.maxY - outer.minY;
    if (bw <= 0 || bh <= 0) continue;
    // Reject a component that has merged with a large background object —
    // absolute sanity check only, not an aspect-ratio gate (a rotated
    // rectangle's bounding box aspect is NOT its true side ratio).
    if (bw > w * 0.95 || bh > h * 0.95) continue;
    // Positional gate — ported from TS: a candidate whose bounding box
    // strays outside a window centered on the frame (roughly matching the
    // on-screen guide box) is rejected outright, regardless of how well it
    // otherwise passes the aspect/border/inner-square checks. Without this,
    // any sufficiently rectangular dark object ANYWHERE in frame — not just
    // near where the user is actually aiming — is a plausible candidate.
    if (guideHalfDet !== undefined) {
      const cx = w / 2, cy = h / 2;
      if (outer.minX < cx - guideHalfDet || outer.maxX > cx + guideHalfDet ||
          outer.minY < cy - guideHalfDet || outer.maxY > cy + guideHalfDet) continue;
    }

    // True side lengths from the CORNERS, not the bounding box — correct
    // regardless of in-frame rotation.
    const sideA = dist(outer.tl, outer.tr);
    const sideB = dist(outer.tr, outer.br);
    const long = Math.max(sideA, sideB), short = Math.min(sideA, sideB);
    if (short <= 0) continue;
    const aspect = long / short;

    if (aspect < OUTER_ASPECT_MIN || aspect > OUTER_ASPECT_MAX) continue;
    if (!bestOuterCandidate || Math.abs(aspect - OUTER_ASPECT_TARGET) < Math.abs(bestOuterCandidate.aspect - OUTER_ASPECT_TARGET)) {
      bestOuterCandidate = { outer, aspect };
    }

    // Border-ring probe — bilinear-sample points along all 4 edges at a
    // small inset, require most of them to be dark. This is what actually
    // rejects "random dark blob that happens to have a ~2:1 bounding
    // aspect" — the ACTUAL fix for false positives on background clutter,
    // not a fill-ratio check (see the file-header comment for why fill
    // ratio would reject real markers too).
    const bq = [outer.tl, outer.tr, outer.br, outer.bl];
    const bqPoint = (u: number, v: number) => ({
      x: (1 - u) * (1 - v) * bq[0].x + u * (1 - v) * bq[1].x + u * v * bq[2].x + (1 - u) * v * bq[3].x,
      y: (1 - u) * (1 - v) * bq[0].y + u * (1 - v) * bq[1].y + u * v * bq[2].y + (1 - u) * v * bq[3].y,
    });
    const edgeDarkFrac = (edge: 0 | 1 | 2 | 3) => {
      let dark = 0, total = 0;
      for (let s = 0; s < BORDER_SAMPLES_PER_EDGE; s++) {
        const t = 0.1 + (0.8 * s) / (BORDER_SAMPLES_PER_EDGE - 1);
        const p =
          edge === 0 ? bqPoint(t, BORDER_PROBE_INSET) :
          edge === 1 ? bqPoint(1 - BORDER_PROBE_INSET, t) :
          edge === 2 ? bqPoint(t, 1 - BORDER_PROBE_INSET) :
                       bqPoint(BORDER_PROBE_INSET, t);
        const px = Math.round(p.x), py = Math.round(p.y);
        if (px < 0 || px >= w || py < 0 || py >= h) continue;
        total++;
        if (gray[py * w + px] < threshold) dark++;
      }
      return total ? dark / total : 0;
    };
    const edgesPassed = [0, 1, 2, 3].filter((e) => edgeDarkFrac(e as 0 | 1 | 2 | 3) >= BORDER_EDGE_DARK_MIN).length;
    if (edgesPassed < BORDER_EDGES_REQUIRED) continue;

    // Inner square — largest OTHER component centered inside this outer
    // candidate, with side ≈ short/3.
    for (const c of comps) {
      if (c === outer) continue;
      const cw = c.maxX - c.minX, ch = c.maxY - c.minY;
      const innerSide = (cw + ch) / 2;
      const iRatio = innerSide / short;
      if (bestInnerRatioTried === null || Math.abs(iRatio - INNER_RATIO_TARGET) < Math.abs(bestInnerRatioTried - INNER_RATIO_TARGET)) {
        bestInnerRatioTried = iRatio;
      }
      if (iRatio < INNER_RATIO_MIN || iRatio > INNER_RATIO_MAX) continue;
      const icx = (c.minX + c.maxX) / 2, icy = (c.minY + c.maxY) / 2;
      if (icx < outer.minX || icx > outer.maxX || icy < outer.minY || icy > outer.maxY) continue;
      match = { outer, inner: c, outerAspect: aspect, innerRatio: iRatio };
      break;
    }
    if (match) break;
  }

  return { match, componentCount: comps.length, bestOuterCandidate, bestInnerRatioTried };
}

// ─── Marker geometry (ported from the backend team's verified generation
// notebook — cigarette_marker_pipeline(1).ipynb) ────────────────────────────
//
// Physical size is FIXED across all 20 settings (letters a-t): 7.2mm tall,
// exactly 2:1 aspect (3.6mm wide) — confirms the OUTER_ASPECT_TARGET=2.0
// above is correct and doesn't need to vary per setting. Only per_px_mm
// (print resolution) varies, which changes PIXEL dimensions, not physical
// size. Verified against the notebook's own printed tables for settings 'a'
// and 't' (the two extremes) — every derived value matched exactly.
//
// Layout: the "anchor square" (this page's inner-square detection target)
// sits centered horizontally in a band flush at the TOP of the grid, full
// width. Everything below that band, full width, is the noise/data region.
const CIG_PREFERRED_HEIGHT_MM = 7.2;
const CIG_ASPECT = 2.0;
const CIG_OUTER_MM = 0.6;
const CIG_WHITE_MM = 0.5;
const CIG_ANCHOR_MM = 1.2;
// 8 data bytes + 12 parity bytes = 160 bits/copy — used only to compute how
// many repeats fit (informational, shown in the UI), NOT for decoding.
const CIG_Z_BITS = (8 + 12) * 8;

function roundHalfUp(x: number): number {
  return Math.floor(x + 0.5);
}

type CigSetting = {
  id: string;
  perPxMm: number;
  finalW: number; finalH: number;
  outerBorder: number; whiteBorder: number; anchorSquare: number; anchorRegion: number;
  noiseW: number; noiseH: number; cells: number; reps: number;
};

function buildCigSetting(id: string, perPxMm: number): CigSetting {
  const widthMm = CIG_PREFERRED_HEIGHT_MM / CIG_ASPECT;
  const widthPx = Math.floor(widthMm / perPxMm);
  const heightPx = CIG_ASPECT * widthPx; // exact integer since CIG_ASPECT is 2
  const outerBorder = roundHalfUp(CIG_OUTER_MM / perPxMm);
  const whiteBorder = roundHalfUp(CIG_WHITE_MM / perPxMm);
  const anchorSquare = roundHalfUp(CIG_ANCHOR_MM / perPxMm);
  const anchorRegion = anchorSquare + 2 * whiteBorder;
  const noiseW = widthPx - 2 * outerBorder;
  const noiseH = heightPx - 2 * outerBorder - anchorRegion;
  const cells = noiseW * noiseH;
  const reps = Math.floor(cells / CIG_Z_BITS);
  return { id, perPxMm, finalW: widthPx, finalH: heightPx, outerBorder, whiteBorder, anchorSquare, anchorRegion, noiseW, noiseH, cells, reps };
}

const CIG_LETTERS = "abcdefghijklmnopqrst".split("");
// per_px_mm steps 0.046..0.084mm in 0.002mm increments, one per letter —
// rounding to 3dp guards against float drift (0.046 + 0.002*13 etc.).
const CIG_SETTINGS: CigSetting[] = CIG_LETTERS.map((letter, i) =>
  buildCigSetting(letter, Math.round((0.046 + 0.002 * i) * 1000) / 1000),
);

// How many frames to auto-capture per scan, matching TS's GRID_FRAMES.
const GRID_FRAMES = 20;

// ─── Extraction — warp a captured frame to the setting's exact grid, Otsu-
// threshold it, resolve top/bottom orientation, ECC-align against a known-
// structure reference, read out the noise-region bits. Pure function (no
// React state) so it can run in a loop over 20 captured frames without
// touching component state each time. ─────────────────────────────────────
type ExtractResult = {
  ok: boolean; message: string; bits?: string; previewCanvas?: HTMLCanvasElement;
  referenceCanvas?: HTMLCanvasElement; eccDebug?: string;
  // Diagnostic-only alternate readings of the SAME thresholded grid, to tell
  // a genuine coordinate/winding bug (e.g. the perspective warp accidentally
  // producing a mirror instead of a true rotation for some in-frame angles —
  // something a 180°-flip-only orientation check can never fix) apart from
  // real noise/misalignment. Never used for the actual returned `bits` —
  // only scored against pasted ground truth as a data-driven check.
  bitsRowRev?: string; bitsColRev?: string; bitsBothRev?: string;
  // Variance of Laplacian on the full-scale aligned grayscale — a blur/focus
  // diagnostic, not a gate. Lower = blurrier.
  sharpness?: number;
};

// ─── ECC (Enhanced Correlation Coefficient) sub-pixel alignment — ported
// verbatim from TS Fingerprint's eccAlign (src/app/ts/all/page.tsx). Runs
// AFTER orientation is resolved: an affine warp can't fix a 180° flip, only
// residual scale/rotation/skew/translation error — same ordering TS uses,
// where orientation is decided before ECC ever runs. Aligns the captured,
// oriented grid against a synthetic reference of the marker's KNOWN
// structure (border + anchor square only — never the actual data bits,
// which aren't known ahead of encoding), correcting residual misalignment
// the perspective warp + cornerSubPix refinement leave behind.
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

// Scale factor between the warp canvas and the final grid — shared by the
// extractor and the reference builder so they can never drift apart.
//
// Per-setting, not flat, mirroring TS Fingerprint's own alignmentMultiple
// (src/constants/cm.ts — TS reuses CM's table): TS picks a multiplier so
// markerSize × alignmentMultiple lands near a constant ~500px working
// resolution for every letter (round(500 / markerSize) — 3x for the
// biggest grid, 6x for the smallest), rather than one fixed multiplier for
// every size. A flat multiplier means a finer setting (more grid cells,
// same physical size) gets a proportionally BIGGER working resolution for
// no real accuracy gain — the source photo has a fixed amount of actual
// detail, so scaling further past that just costs more ECC compute per
// frame without helping alignment. TARGET_PX=672 is chosen specifically so
// setting 't' (finalH=84) reproduces exactly the flat 8x this was
// calibrated against and validated with — this only changes behavior for
// the other 19, as-yet-untested settings, never for the one that's actually
// been tested on a real device.
const WARP_SCALE_TARGET_PX = 672;
function warpScaleForSetting(setting: CigSetting): number {
  return Math.max(1, Math.round(WARP_SCALE_TARGET_PX / setting.finalH));
}

// Reference canvas: white background + black outer border frame + black
// anchor square at its known position — nothing about the actual data bits,
// which aren't known ahead of the (still-pending) encoding scheme. Built
// once per setting at the warp scale, cached — same "known structure only"
// idea as TS's buildReferenceForConfig, minus the corner-code blocks TS has
// and this marker doesn't.
const eccReferenceCache = new Map<string, { smallNorm: Float32Array; fullCanvas: HTMLCanvasElement }>();

function buildCigReferenceCanvas(setting: CigSetting): HTMLCanvasElement {
  const scale = warpScaleForSetting(setting);
  const w = setting.finalW * scale, h = setting.finalH * scale;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = '#000000';
  const b = setting.outerBorder * scale;
  ctx.fillRect(0, 0, w, b);
  ctx.fillRect(0, h - b, w, b);
  ctx.fillRect(0, b, b, h - 2 * b);
  ctx.fillRect(w - b, b, b, h - 2 * b);
  const sq = setting.anchorSquare * scale, wb = setting.whiteBorder * scale;
  ctx.fillRect(Math.round((w - sq) / 2), b + wb, sq, sq);
  return c;
}

function getEccReference(setting: CigSetting): { smallNorm: Float32Array; fullCanvas: HTMLCanvasElement } {
  const cached = eccReferenceCache.get(setting.id);
  if (cached) return cached;
  const fullCanvas = buildCigReferenceCanvas(setting);
  const smallCanvas = document.createElement('canvas');
  smallCanvas.width = setting.finalW; smallCanvas.height = setting.finalH;
  smallCanvas.getContext('2d', { willReadFrequently: true })!.drawImage(fullCanvas, 0, 0, setting.finalW, setting.finalH);
  const smallGray = eccCanvasToGray(smallCanvas, setting.finalW, setting.finalH);
  const { u, norm } = eccVecNorm(smallGray);
  const smallNorm = norm < 1e-10 ? smallGray : u;
  const entry = { smallNorm, fullCanvas };
  eccReferenceCache.set(setting.id, entry);
  return entry;
}

type EccAlignResult = { canvas: HTMLCanvasElement; debug: string; rejected: boolean; referenceCanvas: HTMLCanvasElement };

// Aligns an already-warped, already-oriented full-scale grayscale canvas
// against the setting's reference. Iterates at the small (final grid) scale
// for speed, then scales the found translation up to apply one affine warp
// at the full warp scale — same two-tier approach as TS's eccAlign.
//
// Sanity-gated: unlike TS's marker (border + alignment square + per-letter
// corner-code blocks spread across the frame), this marker's reference is
// JUST a border ring and one small anchor square — most of the frame is
// intentionally blank (the data region isn't known ahead of encoding). With
// that little structure to correlate against, a 6-parameter affine solve can
// latch onto the anchor square alone and "converge" to a transform that's
// numerically stable but geometrically wrong for the rest of the grid — a
// real risk this marker's sparse reference has that TS's denser one doesn't.
// So the found transform is checked for plausibility before being trusted;
// an implausible one is discarded and the unaligned (but already
// corner-refined) image is used instead, on the theory that a wrong
// "correction" is worse than no correction.
const ECC_MAX_SCALE_ERROR = 0.3;   // p0/p4 must stay within ±30% of 1.0
const ECC_MAX_SHEAR = 0.3;         // |p1|/|p3| must stay under this
const ECC_MAX_SHIFT_FRAC = 0.25;   // |p2|/|p5| (small-scale px) capped to this fraction of finalW/finalH

function eccAlignCig(orientedFullGray: HTMLCanvasElement, setting: CigSetting, warpW: number, warpH: number, warpScale: number): EccAlignResult {
  const { smallNorm: T_n, fullCanvas: referenceCanvas } = getEccReference(setting);

  const testSmall = document.createElement('canvas');
  testSmall.width = setting.finalW; testSmall.height = setting.finalH;
  testSmall.getContext('2d', { willReadFrequently: true })!.drawImage(orientedFullGray, 0, 0, setting.finalW, setting.finalH);
  const testG = eccCanvasToGray(testSmall, setting.finalW, setting.finalH);

  let p = [1, 0, 0, 0, 1, 0];
  let lastRho = 0;
  let iterations = 0;
  const MAX_ITER = 50, EPS = 1e-3;
  for (let iter = 0; iter < MAX_ITER; iter++) {
    const res = eccIterate(T_n, testG, setting.finalW, setting.finalH, p);
    if (!res) break; // solver singular — proceed with whatever p was last found (identity if iter 0)
    p = res.p;
    lastRho = res.rho;
    iterations = iter + 1;
    if (res.delta < EPS && iter > 1) break;
  }

  const debugBase = `iters=${iterations} rho=${lastRho.toFixed(3)} p=[${p.map((v) => v.toFixed(3)).join(',')}]`;
  const scaleOk = Math.abs(p[0] - 1) <= ECC_MAX_SCALE_ERROR && Math.abs(p[4] - 1) <= ECC_MAX_SCALE_ERROR;
  const shearOk = Math.abs(p[1]) <= ECC_MAX_SHEAR && Math.abs(p[3]) <= ECC_MAX_SHEAR;
  const shiftOk = Math.abs(p[2]) <= setting.finalW * ECC_MAX_SHIFT_FRAC && Math.abs(p[5]) <= setting.finalH * ECC_MAX_SHIFT_FRAC;

  if (!scaleOk || !shearOk || !shiftOk) {
    return { canvas: orientedFullGray, debug: `${debugBase} — REJECTED (implausible transform), using unaligned`, rejected: true, referenceCanvas };
  }

  const pFull = [...p];
  pFull[2] *= warpScale;
  pFull[5] *= warpScale;

  const testFull = eccCanvasToGray(orientedFullGray, warpW, warpH);
  const aligned = eccWarpAffine(testFull, warpW, warpH, pFull);
  return { canvas: eccGrayToCanvas(aligned, warpW, warpH), debug: debugBase, rejected: false, referenceCanvas };
}

function extractGridFromCapture(
  cv: any, // eslint-disable-line @typescript-eslint/no-explicit-any -- OpenCV.js Mat/etc have no first-party types
  frameCanvas: HTMLCanvasElement,
  corners: { tl: Point; tr: Point; br: Point; bl: Point },
  setting: CigSetting,
): ExtractResult {
  // Which quad edge is the SHORT (width) side vs the LONG (height) side —
  // the 2:1 aspect itself disambiguates this regardless of how the marker
  // happened to be rotated on screen. tl/tr/br/bl already trace the quad's
  // perimeter in a fixed winding order, so this can only ever produce a
  // correctly-handed warp or its 180° rotation — never a mirror image. The
  // 180° case is resolved separately below via the anchor-band contrast test.
  const { tl: rawTl, tr: rawTr, br: rawBr, bl: rawBl } = corners;
  const tlTrIsWidth = dist(rawTl, rawTr) < dist(rawTl, rawBl);
  // Warp to an integer multiple of the true grid size (not directly to
  // final_w x final_h) so cv.resize's AREA interpolation downsamples
  // properly — same reasoning as TS's applyPerspective + resize pattern.
  // warpScaleForSetting is shared with the ECC reference builder so the two
  // can never drift apart.
  const warpScale = warpScaleForSetting(setting);
  const warpW = setting.finalW * warpScale, warpH = setting.finalH * warpScale;
  // Sub-pixel corner refinement max shift, in full-video-res pixels — the
  // detector's corners come from binary-component extrema, which land within
  // a few pixels of the true edge but not sub-pixel-accurate. cornerSubPix
  // nudges each one toward the actual gradient corner in the ORIGINAL
  // (unthresholded) image, the same "fix residual corner-detection
  // imprecision before warping" idea as TS's ECC alignment step, at a
  // fraction of the cost — no reference canvas or per-frame solver needed.
  // Clamped defensively: cornerSubPix has no inherent bound and can
  // occasionally lock onto the wrong nearby feature on a noisy/blurry
  // capture, so a per-corner shift past this is rejected, not trusted.
  const CORNER_REFINE_MAX_SHIFT_PX = 6;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let srcMat: any, srcGray: any, srcPts: any, dstPts: any, M: any, warped: any, gray: any, small: any, bin: any, alignedMat: any, alignedGray: any, alignedSmall: any, alignedBin: any;
  try {
    const imgData = frameCanvas.getContext('2d')!.getImageData(0, 0, frameCanvas.width, frameCanvas.height);
    srcMat = cv.matFromImageData(imgData);

    srcGray = new cv.Mat();
    cv.cvtColor(srcMat, srcGray, cv.COLOR_RGBA2GRAY);
    const refinable = cv.matFromArray(4, 1, cv.CV_32FC2, new Float32Array([
      rawTl.x, rawTl.y, rawTr.x, rawTr.y, rawBr.x, rawBr.y, rawBl.x, rawBl.y,
    ]));
    try {
      cv.cornerSubPix(
        srcGray, refinable,
        new cv.Size(5, 5), new cv.Size(-1, -1),
        new cv.TermCriteria(cv.TermCriteria_EPS + cv.TermCriteria_COUNT, 30, 0.01),
      );
    } catch { /* refinement is best-effort — fall through with raw corners on failure */ }
    const raw = [rawTl, rawTr, rawBr, rawBl];
    const refined: Point[] = raw.map((p, i) => {
      const rx = refinable.data32F[i * 2], ry = refinable.data32F[i * 2 + 1];
      return dist(p, { x: rx, y: ry }) <= CORNER_REFINE_MAX_SHIFT_PX ? { x: rx, y: ry } : p;
    });
    refinable.delete();
    const [tl, tr, br, bl] = refined;

    srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, new Float32Array([tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]));
    // tl/tr/br/bl always trace the source quad's perimeter in a FIXED
    // winding direction (a topological property of the x+y/x-y extrema
    // method, invariant to the marker's actual rotation) — so the
    // destination point sequence must trace the SAME winding direction, or
    // the resulting homography is a MIRROR, not a rotation. The
    // tlTrIsWidth branch [0,0, warpW,0, warpW,warpH, 0,warpH] winds
    // clockwise; a mirror was confirmed on a real device — a 90°-rotated
    // capture (tl-tr the long edge) BER-matched the ground truth only when
    // the noise columns were read in reverse, the signature of exactly one
    // axis being flipped. The else branch below is the SAME clockwise
    // winding, just phase-shifted by one corner (equivalent to relabeling
    // which detected corner plays which role, not inventing a new,
    // oppositely-wound rectangle) — verified by hand against a concrete
    // 90°-rotation trace: this produces a 180° rotation of the canonical
    // layout (which the existing orientation check already corrects for),
    // never a left-right mirror.
    const dst = tlTrIsWidth
      ? [0, 0, warpW, 0, warpW, warpH, 0, warpH]
      : [0, warpH, 0, 0, warpW, 0, warpW, warpH];
    dstPts = cv.matFromArray(4, 1, cv.CV_32FC2, new Float32Array(dst));
    M = cv.getPerspectiveTransform(srcPts, dstPts);
    warped = new cv.Mat();
    cv.warpPerspective(srcMat, warped, M, new cv.Size(warpW, warpH));

    gray = new cv.Mat();
    cv.cvtColor(warped, gray, cv.COLOR_RGBA2GRAY);
    small = new cv.Mat();
    cv.resize(gray, small, new cv.Size(setting.finalW, setting.finalH), 0, 0, cv.INTER_AREA);
    bin = new cv.Mat();
    // Plain global Otsu, matching the notebook's own decode (no adaptive
    // thresholding) — see TS's binarizeAndExtract comment for why adaptive
    // thresholding specifically hollows out solid squares like the anchor.
    cv.threshold(small, bin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);

    let previewCanvas: HTMLCanvasElement | undefined;
    try {
      const pc = document.createElement('canvas');
      pc.width = setting.finalW; pc.height = setting.finalH;
      cv.imshow(pc, bin);
      previewCanvas = pc;
    } catch { /* preview is best-effort, never blocks extraction */ }

    // Orientation: does the anchor square look like it's at the TOP or the
    // BOTTOM of this (still ambiguous) warp? Hard-gated — a wrong 180° guess
    // would shred every extracted bit and look identical to bad print
    // quality, so an ambiguous read fails loudly instead of silently picking.
    const sampleContrast = (bandStartRow: number) => {
      const sq = setting.anchorSquare, wb = setting.whiteBorder;
      const cx0 = Math.round((setting.finalW - sq) / 2), cx1 = cx0 + sq;
      const cy0 = bandStartRow + wb, cy1 = cy0 + sq;
      let centerSum = 0, centerN = 0;
      for (let y = cy0; y < cy1; y++) for (let x = cx0; x < cx1; x++) { centerSum += bin.ucharAt(y, x); centerN++; }
      const mx0 = Math.max(0, cx0 - wb), mx1 = Math.min(setting.finalW, cx1 + wb);
      const my0 = Math.max(0, cy0 - wb), my1 = Math.min(setting.finalH, cy1 + wb);
      let marginSum = 0, marginN = 0;
      for (let y = my0; y < my1; y++) for (let x = mx0; x < mx1; x++) {
        if (y >= cy0 && y < cy1 && x >= cx0 && x < cx1) continue;
        marginSum += bin.ucharAt(y, x); marginN++;
      }
      const centerMean = centerN ? centerSum / centerN : 0;
      const marginMean = marginN ? marginSum / marginN : 0;
      // Large positive = dark center inside a light margin = looks like the anchor square.
      return marginMean - centerMean;
    };
    const topContrast = sampleContrast(setting.outerBorder);
    const bottomContrast = sampleContrast(setting.finalH - setting.outerBorder - setting.anchorRegion);

    const CONTRAST_MIN = 40;        // out of 255 — must look genuinely square-like
    const CONTRAST_RATIO_MIN = 1.5; // winner must clearly beat the loser
    const winnerIsTop = topContrast >= bottomContrast;
    const winner = winnerIsTop ? topContrast : bottomContrast;
    const loser = winnerIsTop ? bottomContrast : topContrast;
    if (winner < CONTRAST_MIN || winner / Math.max(loser, 1) < CONTRAST_RATIO_MIN) {
      return { ok: false, message: `orientation ambiguous (top=${topContrast.toFixed(0)}, bottom=${bottomContrast.toFixed(0)})`, previewCanvas };
    }
    const flip = !winnerIsTop;

    // ECC alignment runs AFTER orientation is resolved (an affine warp can't
    // fix a 180° flip, only residual scale/rotation/skew/translation error)
    // — same ordering TS uses. Physically rotate the full-scale grayscale
    // warp into canonical orientation (anchor always "at the top") first,
    // so it lines up with the reference, which is only ever built in that
    // one canonical orientation.
    const grayAsCanvas = document.createElement('canvas');
    grayAsCanvas.width = warpW; grayAsCanvas.height = warpH;
    cv.imshow(grayAsCanvas, gray);
    let orientedFullGray = grayAsCanvas;
    if (flip) {
      const rotated = document.createElement('canvas');
      rotated.width = warpW; rotated.height = warpH;
      const rctx = rotated.getContext('2d')!;
      rctx.translate(warpW / 2, warpH / 2);
      rctx.rotate(Math.PI);
      rctx.drawImage(grayAsCanvas, -warpW / 2, -warpH / 2);
      orientedFullGray = rotated;
    }

    const eccResult = eccAlignCig(orientedFullGray, setting, warpW, warpH, warpScale);

    // Re-resize and re-threshold from the ALIGNED (or, if the found
    // transform was rejected as implausible, unaligned-but-oriented) image —
    // the earlier `bin` was only ever a first pass to resolve orientation
    // cheaply before spending ECC's per-frame solve on a frame that might
    // have failed anyway.
    const alignedImgData = eccResult.canvas.getContext('2d')!.getImageData(0, 0, warpW, warpH);
    alignedMat = cv.matFromImageData(alignedImgData);
    alignedGray = new cv.Mat();
    cv.cvtColor(alignedMat, alignedGray, cv.COLOR_RGBA2GRAY);
    alignedSmall = new cv.Mat();
    cv.resize(alignedGray, alignedSmall, new cv.Size(setting.finalW, setting.finalH), 0, 0, cv.INTER_AREA);
    alignedBin = new cv.Mat();
    cv.threshold(alignedSmall, alignedBin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);

    // Blur/sharpness diagnostic — variance of the Laplacian, the same
    // classic metric the marker-scanner reference app's client capture uses
    // to skip blurry frames before ever sending them. Measured on the FULL
    // warp-scale grayscale (alignedGray), not the already-shrunk small
    // grid — AREA-downsampling would average away most of the blur signal
    // before this could see it. Diagnostic only, doesn't gate anything yet:
    // this exists to test whether "some frames read badly" correlates with
    // "some frames are genuinely blurry", rather than assuming it.
    let sharpness: number | undefined;
    try {
      const lap = new cv.Mat(), meanMat = new cv.Mat(), stddevMat = new cv.Mat();
      cv.Laplacian(alignedGray, lap, cv.CV_64F);
      cv.meanStdDev(lap, meanMat, stddevMat);
      const sd = stddevMat.data64F[0];
      sharpness = sd * sd;
      lap.delete(); meanMat.delete(); stddevMat.delete();
    } catch { /* diagnostic only, never blocks extraction */ }

    let finalPreview: HTMLCanvasElement | undefined = previewCanvas;
    try {
      const pc = document.createElement('canvas');
      pc.width = setting.finalW; pc.height = setting.finalH;
      cv.imshow(pc, alignedBin);
      finalPreview = pc;
    } catch { /* fall back to the pre-ECC preview if this fails */ }

    // Read the noise region, row-major, white=1/black=0 (the notebook's own
    // convention — verified byte-for-byte against generate_cig_marker's own
    // canvas[avail_2d] assignment, which numpy also walks row-major over the
    // same tall(rows) x narrow(cols) shape). Orientation is already
    // physically corrected above, so no flip remapping is needed here —
    // trueRow/trueCol read straight through.
    const bits: string[] = [];
    const bitsRowRev: string[] = [];  // rows read bottom-to-top
    const bitsColRev: string[] = [];  // each row read right-to-left
    const bitsBothRev: string[] = []; // both — 180° rotation of just the noise sub-grid
    for (let ry = 0; ry < setting.noiseH; ry++) {
      for (let rx = 0; rx < setting.noiseW; rx++) {
        const trueRow = setting.outerBorder + setting.anchorRegion + ry;
        const trueCol = setting.outerBorder + rx;
        bits.push(alignedBin.ucharAt(trueRow, trueCol) > 128 ? '1' : '0');
      }
    }
    for (let ry = setting.noiseH - 1; ry >= 0; ry--) {
      for (let rx = 0; rx < setting.noiseW; rx++) {
        bitsRowRev.push(alignedBin.ucharAt(setting.outerBorder + setting.anchorRegion + ry, setting.outerBorder + rx) > 128 ? '1' : '0');
      }
    }
    for (let ry = 0; ry < setting.noiseH; ry++) {
      for (let rx = setting.noiseW - 1; rx >= 0; rx--) {
        bitsColRev.push(alignedBin.ucharAt(setting.outerBorder + setting.anchorRegion + ry, setting.outerBorder + rx) > 128 ? '1' : '0');
      }
    }
    for (let ry = setting.noiseH - 1; ry >= 0; ry--) {
      for (let rx = setting.noiseW - 1; rx >= 0; rx--) {
        bitsBothRev.push(alignedBin.ucharAt(setting.outerBorder + setting.anchorRegion + ry, setting.outerBorder + rx) > 128 ? '1' : '0');
      }
    }
    return {
      ok: true,
      message: 'extracted',
      bits: bits.join(''),
      bitsRowRev: bitsRowRev.join(''),
      bitsColRev: bitsColRev.join(''),
      bitsBothRev: bitsBothRev.join(''),
      previewCanvas: finalPreview,
      referenceCanvas: eccResult.referenceCanvas,
      eccDebug: eccResult.debug,
      sharpness,
    };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  } finally {
    [srcMat, srcGray, srcPts, dstPts, M, warped, gray, small, bin, alignedMat, alignedGray, alignedSmall, alignedBin]
      .forEach((m) => { try { m?.delete(); } catch { /* already freed */ } });
  }
}

// ─────────────────────────────────────────────────────────────────────────────

type Status = "setup" | "capturing" | "processing" | "done" | "error";

type FrameResult = { ok: boolean; ber?: number; mismatches?: number; compared?: number; message: string; previewUrl?: string; eccDebug?: string; sharpness?: number };

export default function CigarettePocPage() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const detectionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const detectionCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const vanillaBuffersRef = useRef<VanillaBuffers | null>(null);
  const animationFrameId = useRef<number | null>(null);
  const isRunning = useRef(false);
  const lastDetectAtRef = useRef(0);
  // Requires 2 consecutive in-range-size detections before capturing a
  // frame — same debounce TS uses, so a single lucky/noisy tick at the
  // right size doesn't count as "the user has it framed correctly."
  const consecutiveRef = useRef(0);
  const activeTrackRef = useRef<MediaStreamTrack | null>(null);
  // Full-video-resolution snapshots + corners, captured as matches are found
  // during 'capturing'. Processed all at once once GRID_FRAMES is reached.
  const capturedFramesRef = useRef<Array<{ canvas: HTMLCanvasElement; corners: { tl: Point; tr: Point; br: Point; bl: Point } }>>([]);

  // ─── Ported from TS/QR's zoom-persistence-across-screen-lock fix ──────────
  // Single source of truth for "what zoom SHOULD be applied right now" — read
  // by applyDesiredConstraints and the mute/resume reassert logic, kept in a
  // ref (not just zoomLevel state) so a timer callback registered well before
  // a resume always reads the CURRENT desired value.
  const zoomLatestRef = useRef(1);
  const desiredFocusModeRef = useRef<string | null>(null);
  // Debounces track.onmute — see applyDesiredConstraints's comment for why
  // mute alone must not be treated as a hard failure.
  const muteGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Guards against a stream that opens successfully but never fires
  // onloadedmetadata (e.g. genuinely open in another tab/app). Visibility-
  // aware — only counts down while the tab is actually visible, since a
  // backgrounded tab's video legitimately never decodes until foregrounded.
  const streamStartTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const STREAM_START_TIMEOUT_MS = 3000;
  // Camera diagnostics from this session's startCamera() — carried through
  // to processCapturedFrames' final summary log, so one log line ties
  // together device capability + negotiated resolution + zoom + resulting
  // BER. That's the data a future camera-tiering spec for this marker would
  // actually get authored from (no colleague spec exists yet, unlike TS/QR).
  const cameraDiagRef = useRef<{ minFocusDistance?: number; negotiatedW?: number; negotiatedH?: number }>({});

  const { addLog, logs } = useDebug();

  const [status, setStatus] = useState<Status>("setup");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [zoomRange, setZoomRange] = useState({ min: 1, max: 8 });
  // Same pattern as TS: true from the moment startCamera() is called until
  // onloadedmetadata resolves — guards the guide reticle from showing over a
  // black box during permission-prompt/negotiation.
  const [cameraInitialising, setCameraInitialising] = useState(true);
  const [capturedCount, setCapturedCount] = useState(0);

  const [cvReady, setCvReady] = useState(false);
  const [selectedLetter, setSelectedLetter] = useState("t"); // just the default — all 20 settings are being validated
  const [pastedBits, setPastedBits] = useState("");
  const [frameResults, setFrameResults] = useState<FrameResult[]>([]);
  const [avgBer, setAvgBer] = useState<number | null>(null);
  const [referenceUrl, setReferenceUrl] = useState<string | null>(null);

  // OpenCV loads once, unconditionally, in the background — same pattern as
  // TS — so it's ready by the time the first capture batch finishes, without
  // making the user wait for an ~8MB WASM load before the camera even opens.
  useEffect(() => {
    if (window.cv?.Mat) { setCvReady(true); addLog('[CIG] OpenCV already loaded'); return; }
    addLog('[CIG] loading OpenCV…');
    const script = document.createElement('script');
    script.src = 'https://docs.opencv.org/4.8.0/opencv.js';
    script.async = true;
    script.onload = () => {
      const check = setInterval(() => {
        if (window.cv?.Mat) { clearInterval(check); setCvReady(true); addLog('[CIG] OpenCV ready'); }
      }, 100);
    };
    script.onerror = () => addLog('[CIG] OpenCV FAILED to load');
    document.body.appendChild(script);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // THE fix for zoom not surviving a screen lock — ported verbatim from TS/QR
  // (see src/app/ts/all/page.tsx for the full writeup). applyConstraints()
  // REPLACES the track's whole constraint set, it doesn't merge into it —
  // sending zoom, then focusMode, then torch as three separate calls leaves
  // the track's stored set as whichever went last, silently dropping the
  // others. So every call sends the FULL desired set together, keeping zoom
  // permanently in the stored set the browser restores after a camera-session
  // restart (screen lock/unlock reliably triggers one).
  const applyDesiredConstraints = (track: MediaStreamTrack, zoomOverride?: number) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- vendor extensions
    const caps = track.getCapabilities() as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const set: any = {};
    if (caps?.zoom) {
      const target = zoomOverride ?? zoomLatestRef.current;
      set.zoom = Math.min(target, caps.zoom.max ?? target);
    }
    if (desiredFocusModeRef.current) set.focusMode = desiredFocusModeRef.current;
    if (caps?.torch) set.torch = false;
    if (Object.keys(set).length === 0) return Promise.resolve();
    return track.applyConstraints({ advanced: [set] });
  };

  // Belt-and-braces on top of the constraint-set fix above — a plain re-apply
  // of the SAME value the browser already believes is set can be silently
  // treated as a no-op, so this nudges to a different value first to force
  // the pipeline to actually re-program the hardware, then applies the real
  // target. Retries a couple of times since the camera pipeline's internal
  // restart can land after the first attempt and clobber it.
  const reassertConstraintsAfterResume = (track: MediaStreamTrack) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const caps = track.getCapabilities() as any;
    if (!caps?.zoom || caps.zoom.max <= caps.zoom.min) {
      addLog(`[RESUME] no usable zoom range (caps.zoom=${JSON.stringify(caps?.zoom)}) — applying focusMode/torch only`);
      applyDesiredConstraints(track).catch((e) => addLog(`[RESUME] applyDesiredConstraints (no-zoom path) failed: ${e instanceof Error ? e.message : String(e)}`));
      return;
    }
    const target = Math.min(zoomLatestRef.current, caps.zoom.max ?? zoomLatestRef.current);
    const capMin = caps.zoom.min ?? 1;
    const step = typeof caps.zoom.step === 'number' && caps.zoom.step > 0 ? caps.zoom.step : 0.1;
    const nudge = target - step >= capMin ? target - step : Math.min(target + step, caps.zoom.max ?? target);
    addLog(`[RESUME] reasserting zoom: target=${target}x nudge=${nudge}x (zoomLatestRef=${zoomLatestRef.current}, caps.zoom=${JSON.stringify(caps.zoom)})`);

    let attempt = 0;
    const MAX_ATTEMPTS = 3;
    const RETRY_MS = 500;
    const tryApply = async () => {
      attempt++;
      try {
        if (nudge !== target) await applyDesiredConstraints(track, nudge);
        await applyDesiredConstraints(track, target);
        const settled = (track.getSettings() as unknown as { zoom?: number }).zoom;
        addLog(`[RESUME] attempt ${attempt}: applied ${nudge}x → ${target}x, track.getSettings().zoom now reports ${settled}`);
      } catch (e) {
        addLog(`[RESUME] attempt ${attempt} threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
      }
      if (attempt < MAX_ATTEMPTS) setTimeout(tryApply, RETRY_MS);
    };
    tryApply();
  };

  // Debounces track.onmute — mute fires on ANY capture suspend, not just a
  // real screen lock, so a brief interruption recovers silently; only one
  // that outlasts the grace window falls through to a hard failure.
  const MUTE_GRACE_MS = 2500;
  const attachInterruptionHandlers = (track: MediaStreamTrack, onHardFail: () => void) => {
    track.onmute = () => {
      addLog(`[TRACK] onmute fired (muted=${track.muted}) — grace timer ${muteGraceTimerRef.current ? 'already running' : `starting (${MUTE_GRACE_MS}ms)`}`);
      if (muteGraceTimerRef.current) return;
      muteGraceTimerRef.current = setTimeout(() => {
        addLog(`[TRACK] grace period expired without unmute — treating as real interruption`);
        muteGraceTimerRef.current = null;
        onHardFail();
      }, MUTE_GRACE_MS);
    };
    track.onunmute = () => {
      addLog(`[TRACK] onunmute fired (muted=${track.muted}) — reasserting constraints`);
      if (muteGraceTimerRef.current) { clearTimeout(muteGraceTimerRef.current); muteGraceTimerRef.current = null; }
      reassertConstraintsAfterResume(track);
    };
    track.onended = () => {
      addLog(`[TRACK] onended fired (readyState=${track.readyState})`);
      if (muteGraceTimerRef.current) { clearTimeout(muteGraceTimerRef.current); muteGraceTimerRef.current = null; }
      onHardFail();
    };
  };

  // Second, independent "we're back" signal — onunmute firing is empirically
  // unreliable across browsers (per the W3C mediacapture-image explainer's
  // own caveat); document.visibilitychange catches a resume even when
  // onunmute never fires at all.
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const stream = videoRef.current?.srcObject as MediaStream | null;
      const track = stream?.getVideoTracks()[0];
      if (!track) return;
      addLog(`[VISIBILITY] page visible again (track.muted=${track.muted}, readyState=${track.readyState}) — clearing any pending grace timer and reasserting`);
      if (muteGraceTimerRef.current) { clearTimeout(muteGraceTimerRef.current); muteGraceTimerRef.current = null; }
      reassertConstraintsAfterResume(track);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads refs/addLog only, mount-once by design
  }, []);

  const startCamera = async () => {
    const t0 = performance.now();
    const ms = () => `+${Math.round(performance.now() - t0)}ms`;
    setErrorMsg(null);
    setCameraInitialising(true);
    // Release any previous stream before opening a new one — matters for
    // repeated Start/Scan-Again presses, otherwise the old stream never lets
    // go of the hardware and the next getUserMedia can fail outright.
    activeTrackRef.current?.stop();
    try {
      addLog('[CIG] requesting camera permission…');
      const probeStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      probeStream.getTracks().forEach((t) => t.stop());

      const mediaDevices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = mediaDevices.filter((d) => d.kind === 'videoinput');
      const backCameras = videoInputs.filter((d) => d.label.toLowerCase().includes('back'));
      const candidates = backCameras.length > 0 ? backCameras : videoInputs;
      addLog(`[CIG] enumerate ${ms()} → ${candidates.length} candidate cam(s)`);

      // Reusing TS Fingerprint's exact camera-tiering table (selectCameraForTS,
      // src/lib/camera.ts) as a placeholder — no colleague-supplied spec exists
      // yet for THIS marker's own focus-distance/zoom/resolution bands, and
      // TS's numbers were tuned for a physically larger marker, so treat this
      // as unvalidated until tested for real against this marker's own scale.
      const result = await selectCameraForTS(
        candidates,
        (message) => addLog(`[CIG/CAM] camera selection failed: ${message}`),
        (message) => addLog(message),
      );
      if (!result.deviceId || !result.tier) {
        setCameraInitialising(false);
        setErrorMsg("This device's camera is not compatible with scanning. Please try a different device.");
        setStatus('error');
        return;
      }
      const chosenId = result.deviceId;
      const tier: TSCameraTier = result.tier;
      addLog(`[CIG/CAM] selected ${chosenId.slice(0, 8)}… → tier ${tier.cameraIdealPx}px/${tier.zoom}x ${ms()}`);

      const stream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: chosenId }, width: { ideal: tier.cameraIdealPx }, height: { ideal: tier.cameraIdealPx } },
      });
      addLog(`[CIG] final stream open ${ms()}`);

      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;

      // Only ever fails after a full, UNINTERRUPTED 3s of the tab being
      // genuinely visible with no onloadedmetadata — never counts time spent
      // backgrounded. See the QR pages' identical pattern for the full
      // reasoning (a stale timer must not fire on time spent hidden, or it'd
      // break the ordinary "minimize and reopen → camera just works" case).
      let metadataSettled = false;
      const clearStreamStartTimeout = () => {
        if (streamStartTimeoutRef.current) { clearTimeout(streamStartTimeoutRef.current); streamStartTimeoutRef.current = null; }
      };
      const onVisibilityChangeForStreamStart = () => {
        if (metadataSettled) return;
        if (document.visibilityState !== 'visible') { clearStreamStartTimeout(); return; }
        clearStreamStartTimeout();
        addLog(`[INIT] tab visible, arming ${STREAM_START_TIMEOUT_MS}ms stream-start timeout`);
        streamStartTimeoutRef.current = setTimeout(() => {
          streamStartTimeoutRef.current = null;
          addLog(`[INIT] no video metadata within ${STREAM_START_TIMEOUT_MS}ms of continuous visible time — treating camera as inaccessible`);
          document.removeEventListener('visibilitychange', onVisibilityChangeForStreamStart);
          stream.getTracks().forEach((t) => t.stop());
          video.onloadedmetadata = null;
          video.srcObject = null;
          setCameraInitialising(false);
          setErrorMsg('Camera unavailable. Please close other apps using the camera and try again.');
          setStatus('error');
        }, STREAM_START_TIMEOUT_MS);
      };
      document.addEventListener('visibilitychange', onVisibilityChangeForStreamStart);
      onVisibilityChangeForStreamStart();

      video.onloadedmetadata = () => {
        metadataSettled = true;
        clearStreamStartTimeout();
        document.removeEventListener('visibilitychange', onVisibilityChangeForStreamStart);
        video.play().catch(() => {});
        const track = stream.getVideoTracks()[0];
        activeTrackRef.current = track;

        const onTrackInterrupted = () => {
          addLog('[CIG] camera interrupted (onended) — please retry');
          setErrorMsg('Camera unavailable. Please close other apps using the camera and try again.');
          setStatus('error');
        };
        attachInterruptionHandlers(track, onTrackInterrupted);

        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- vendor extensions
        const caps = track.getCapabilities() as any;
        const camSettings = track.getSettings();
        cameraDiagRef.current = { minFocusDistance: caps?.focusDistance?.min, negotiatedW: camSettings.width, negotiatedH: camSettings.height };
        addLog(`[CIG/CAM] requested=${tier.cameraIdealPx} actual=${camSettings.width}x${camSettings.height} tier=${tier.cameraIdealPx}px/${tier.zoom}x zoom cap=${JSON.stringify(caps?.zoom)}`);

        // Hard checks, same as TS — the spec's "if X not available, show
        // Device not supported", not a silent best-effort cap.
        const negotiated = Math.min(camSettings.width ?? 0, camSettings.height ?? 0);
        if (negotiated < tier.cameraIdealPx * 0.9) {
          addLog(`[CIG/CAM] resolution check failed: negotiated ${negotiated}px < required ${(tier.cameraIdealPx * 0.9).toFixed(0)}px`);
          stream.getTracks().forEach((t) => t.stop());
          video.srcObject = null;
          setCameraInitialising(false);
          setErrorMsg("This device's camera is not compatible with scanning. Please try a different device.");
          setStatus('error');
          return;
        }
        if (caps?.zoom) {
          const min = caps.zoom.min ?? 1, max = caps.zoom.max ?? 8;
          if (max < tier.zoom) {
            addLog(`[CIG/CAM] zoom check failed: camera max ${max}x < required ${tier.zoom}x`);
            stream.getTracks().forEach((t) => t.stop());
            video.srcObject = null;
            setCameraInitialising(false);
            setErrorMsg("This device's camera is not compatible with scanning. Please try a different device.");
            setStatus('error');
            return;
          }
          setZoomRange({ min, max });
          zoomLatestRef.current = tier.zoom;
          setZoomLevel(tier.zoom);
        }
        if (caps?.focusMode) {
          const modes: string[] = caps.focusMode;
          desiredFocusModeRef.current = modes.includes('continuous') ? 'continuous' : modes.includes('single-shot') ? 'single-shot' : null;
        } else {
          desiredFocusModeRef.current = null;
        }
        applyDesiredConstraints(track).catch((e) => addLog(`[CIG] applyDesiredConstraints failed: ${e instanceof Error ? e.message : String(e)}`));

        if (!detectionCanvasRef.current) {
          const dc = document.createElement('canvas');
          detectionCanvasRef.current = dc;
          detectionCtxRef.current = dc.getContext('2d', { willReadFrequently: true })!;
        }
        isRunning.current = true;
        setStatus('capturing');
        setCameraInitialising(false);
        animationFrameId.current = requestAnimationFrame(loop);
      };
    } catch (e) {
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      addLog(`[CIG] startCamera failed: ${msg}`);
      setErrorMsg('Could not open the camera. ' + msg);
      setCameraInitialising(false);
      setStatus('error');
    }
  };

  const handleStartScanning = () => {
    capturedFramesRef.current = [];
    setCapturedCount(0);
    setFrameResults([]);
    setAvgBer(null);
    setReferenceUrl(null);
    // Set immediately (not left to startCamera's own later setStatus call)
    // so the camera box — and its "Initialising camera..." overlay — is
    // visible right away, instead of showing nothing during the negotiation
    // window while getUserMedia resolves.
    setStatus('capturing');
    startCamera();
  };

  const handleZoomChange = (val: number) => {
    setZoomLevel(val);
    zoomLatestRef.current = val;
    const track = activeTrackRef.current;
    if (!track) return;
    // Full desired set, not zoom alone — see applyDesiredConstraints.
    applyDesiredConstraints(track, val).catch(() => {});
  };

  // Runs once all GRID_FRAMES have been captured — warps + extracts each one
  // independently and compares against the pasted ground truth, so per-frame
  // variance (not just a single lucky/unlucky shot) is visible in the result.
  const processCapturedFrames = async () => {
    const cv = window.cv;
    const setting = CIG_SETTINGS.find((s) => s.id === selectedLetter);
    const ground = pastedBits.replace(/[^01]/g, '');
    if (!setting || !cv?.Mat) {
      addLog('[CIG] cannot process — OpenCV not ready or setting missing');
      setStatus('done');
      return;
    }
    addLog(`[CIG] processing ${capturedFramesRef.current.length} captured frames, setting=${setting.id}, ground-truth length=${ground.length || '(none pasted)'}`);

    const results: FrameResult[] = [];
    let berSum = 0, berCount = 0;
    let capturedReferenceUrl: string | null = null;
    const variantBerSums = { normal: 0, rowRev: 0, colRev: 0, bothRev: 0 };
    let variantBerCount = 0;

    for (let i = 0; i < capturedFramesRef.current.length; i++) {
      const { canvas, corners } = capturedFramesRef.current[i];
      const r = extractGridFromCapture(cv, canvas, corners, setting);
      const previewUrlForFrame = r.previewCanvas?.toDataURL();
      if (!capturedReferenceUrl && r.referenceCanvas) capturedReferenceUrl = r.referenceCanvas.toDataURL();

      if (!r.ok || !r.bits) {
        results.push({ ok: false, message: r.message, previewUrl: previewUrlForFrame, eccDebug: r.eccDebug, sharpness: r.sharpness });
        addLog(`[CIG] frame ${i + 1}: FAILED — ${r.message}`);
        continue;
      }
      if (r.eccDebug) addLog(`[CIG/ECC] frame ${i + 1}: ${r.eccDebug} sharpness=${r.sharpness?.toFixed(1) ?? 'n/a'}`);
      if (!ground) {
        results.push({ ok: true, message: `extracted ${r.bits.length} bits (no ground truth pasted)`, previewUrl: previewUrlForFrame, eccDebug: r.eccDebug, sharpness: r.sharpness });
        continue;
      }
      const compared = Math.min(r.bits.length, ground.length);
      let mismatches = 0;
      for (let b = 0; b < compared; b++) if (r.bits[b] !== ground[b]) mismatches++;
      const ber = (mismatches / compared) * 100;
      berSum += ber; berCount++;
      const lengthNote = r.bits.length !== ground.length ? ` (length mismatch: extracted ${r.bits.length}, pasted ${ground.length})` : '';
      results.push({ ok: true, ber, mismatches, compared, message: `BER ${ber.toFixed(2)}%${lengthNote}`, previewUrl: previewUrlForFrame, eccDebug: r.eccDebug, sharpness: r.sharpness });
      addLog(`[CIG] frame ${i + 1}: BER=${ber.toFixed(2)}% (${mismatches}/${compared})${lengthNote} sharpness=${r.sharpness?.toFixed(1) ?? 'n/a'}`);

      // Diagnostic-only: is this actually a coordinate/winding bug (the warp
      // producing a mirror instead of a true rotation for some in-frame
      // angles — something the 180°-flip-only orientation check can never
      // fix) rather than real noise? Score the same thresholded grid read in
      // 3 other simple orders and see if any of them fits the pasted ground
      // truth dramatically better. Never affects the actual returned bits —
      // purely informational, judged by your own pasted ground truth.
      const berOf = (candidate?: string) => {
        if (!candidate) return null;
        const n = Math.min(candidate.length, ground.length);
        let mm = 0;
        for (let b = 0; b < n; b++) if (candidate[b] !== ground[b]) mm++;
        return (mm / n) * 100;
      };
      const variants = {
        normal: ber,
        rowRev: berOf(r.bitsRowRev),
        colRev: berOf(r.bitsColRev),
        bothRev: berOf(r.bitsBothRev),
      };
      addLog(`[CIG/DIAG] frame ${i + 1} BER by read-order — normal=${variants.normal.toFixed(1)}% rowRev=${variants.rowRev?.toFixed(1)}% colRev=${variants.colRev?.toFixed(1)}% bothRev=${variants.bothRev?.toFixed(1)}%`);
      variantBerSums.normal += variants.normal;
      variantBerSums.rowRev += variants.rowRev ?? variants.normal;
      variantBerSums.colRev += variants.colRev ?? variants.normal;
      variantBerSums.bothRev += variants.bothRev ?? variants.normal;
      variantBerCount++;
    }

    if (variantBerCount > 0) {
      const avgOf = (sum: number) => (sum / variantBerCount).toFixed(2);
      addLog(
        `[CIG/DIAG] AVERAGE BER by read-order across ${variantBerCount} frames — ` +
        `normal=${avgOf(variantBerSums.normal)}% rowRev=${avgOf(variantBerSums.rowRev)}% ` +
        `colRev=${avgOf(variantBerSums.colRev)}% bothRev=${avgOf(variantBerSums.bothRev)}% ` +
        `— if one of these is dramatically lower than the others, that's the actual bit-read order to use.`,
      );
    }

    setFrameResults(results);
    setReferenceUrl(capturedReferenceUrl);
    const finalAvgBer = berCount > 0 ? berSum / berCount : null;
    setAvgBer(finalAvgBer);
    setStatus('done');

    // One line tying device capability + negotiated resolution + zoom +
    // resulting BER together — the data point a future camera-tiering spec
    // for this marker would get authored from.
    const diag = cameraDiagRef.current;
    addLog(
      `[CIG/RUN] setting=${setting.id} minFocusDistance=${diag.minFocusDistance ?? 'unknown'} ` +
      `negotiatedRes=${diag.negotiatedW ?? '?'}x${diag.negotiatedH ?? '?'} zoom=${zoomLatestRef.current}x ` +
      `avgBER=${finalAvgBer !== null ? finalAvgBer.toFixed(2) + '%' : 'n/a (no ground truth)'} ` +
      `frames=${berCount}/${capturedFramesRef.current.length} scored`,
    );
  };

  const loop = () => {
    if (!isRunning.current) return;
    const video = videoRef.current;
    const overlayCanvas = overlayRef.current;
    const dc = detectionCanvasRef.current, dctx = detectionCtxRef.current;
    if (!video || !overlayCanvas || !dc || !dctx || video.readyState < 2) {
      animationFrameId.current = requestAnimationFrame(loop);
      return;
    }

    const nowMs = performance.now();
    if (nowMs - lastDetectAtRef.current < DETECT_INTERVAL_MS) {
      animationFrameId.current = requestAnimationFrame(loop);
      return;
    }
    lastDetectAtRef.current = nowMs;

    const detScale = Math.min(DETECTION_MAX / video.videoWidth, DETECTION_MAX / video.videoHeight);
    const detW = Math.round(video.videoWidth * detScale), detH = Math.round(video.videoHeight * detScale);
    if (dc.width !== detW || dc.height !== detH) { dc.width = detW; dc.height = detH; }
    dctx.drawImage(video, 0, 0, detW, detH);
    const imageData = dctx.getImageData(0, 0, detW, detH);

    const buffers = ensureVanillaBuffers(vanillaBuffersRef, detW, detH);
    const guideHalfDet = CIG_GUIDE_WINDOW_HALF_PX * detScale;
    const result = detectMarker(imageData, buffers, guideHalfDet);

    if (overlayCanvas.width !== video.videoWidth || overlayCanvas.height !== video.videoHeight) {
      overlayCanvas.width = video.videoWidth;
      overlayCanvas.height = video.videoHeight;
    }
    const octx = overlayCanvas.getContext('2d')!;
    octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    const scaleUp = 1 / detScale;

    let shortSideFullPx: number | null = null;
    if (result.match) {
      const matchedOuter = result.match.outer;
      const shortSideDetPx = Math.min(dist(matchedOuter.tl, matchedOuter.tr), dist(matchedOuter.tr, matchedOuter.br));
      shortSideFullPx = shortSideDetPx * scaleUp;
    }

    // Only a confirmed match ever draws an outline now — the earlier
    // "closest candidate" overlay (yellow, shown even with no full match)
    // was exactly what was drawing outlines on background clutter, since it
    // had no border-ring gate at all.
    if (result.match) {
      const drawQuad = (c: Component) => {
        octx.strokeStyle = '#1CE882';
        octx.lineWidth = 3;
        octx.beginPath();
        octx.moveTo(c.tl.x * scaleUp, c.tl.y * scaleUp);
        octx.lineTo(c.tr.x * scaleUp, c.tr.y * scaleUp);
        octx.lineTo(c.br.x * scaleUp, c.br.y * scaleUp);
        octx.lineTo(c.bl.x * scaleUp, c.bl.y * scaleUp);
        octx.closePath();
        octx.stroke();
      };
      drawQuad(result.match.outer);
      drawQuad(result.match.inner);
      const gridW = CIG_SETTINGS.find((s) => s.id === selectedLetter)?.finalW || 1;
      addLog(`[CIG] MATCH — outer aspect=${result.match.outerAspect.toFixed(2)} inner ratio=${result.match.innerRatio.toFixed(2)} shortSide=${shortSideFullPx!.toFixed(0)}px(full-res) → ${(shortSideFullPx! / gridW).toFixed(2)}px/cell (grid is ${gridW} cells wide)`);
    }

    // Guide messaging + size gate — same priority order and reasoning as
    // TS: Move closer/back checked FIRST (so guidance always shows when the
    // marker is out of range, even mid-capture — an unconditional "else"
    // would freeze the progress pill with no explanation the moment the
    // marker drifts), Capturing progress only as the fallback once size is
    // fine. Sized on the SHORT side (see CIG_TARGET_PX's comment) — this
    // marker is a 2:1 rectangle, not a square, so averaging both sides
    // (TS's own metric) wouldn't be physically meaningful here.
    const captured = capturedFramesRef.current.length;
    if (shortSideFullPx !== null && shortSideFullPx < CIG_MIN_PX) {
      drawGuideMessage(octx, 'Move closer', overlayCanvas.width, overlayCanvas.height, '#FF9500');
    } else if (shortSideFullPx !== null && shortSideFullPx > CIG_MAX_PX) {
      drawGuideMessage(octx, 'Move back', overlayCanvas.width, overlayCanvas.height, '#9747FF');
    } else if (captured > 0 && captured < GRID_FRAMES) {
      const pct = Math.round((captured / GRID_FRAMES) * 100);
      drawGuideMessage(octx, `Capturing... ${pct}%`, overlayCanvas.width, overlayCanvas.height, '#037a3f', pct);
    }

    if (shortSideFullPx !== null && shortSideFullPx >= CIG_MIN_PX && shortSideFullPx <= CIG_MAX_PX) {
      consecutiveRef.current++;
    } else {
      consecutiveRef.current = 0;
    }

    if (result.match && consecutiveRef.current >= 2 && capturedFramesRef.current.length < GRID_FRAMES) {
      consecutiveRef.current = 0;
      // Snapshot the FULL video frame now — the pixel content has to be
      // captured at this exact tick, not re-derived from a later frame.
      const snap = document.createElement('canvas');
      snap.width = video.videoWidth; snap.height = video.videoHeight;
      snap.getContext('2d')!.drawImage(video, 0, 0);
      const o = result.match.outer;
      capturedFramesRef.current.push({
        canvas: snap,
        corners: {
          tl: { x: o.tl.x * scaleUp, y: o.tl.y * scaleUp },
          tr: { x: o.tr.x * scaleUp, y: o.tr.y * scaleUp },
          br: { x: o.br.x * scaleUp, y: o.br.y * scaleUp },
          bl: { x: o.bl.x * scaleUp, y: o.bl.y * scaleUp },
        },
      });
      setCapturedCount(capturedFramesRef.current.length);
      addLog(`[CIG] captured frame ${capturedFramesRef.current.length}/${GRID_FRAMES}`);

      if (capturedFramesRef.current.length >= GRID_FRAMES) {
        isRunning.current = false;
        setStatus('processing');
        processCapturedFrames();
        return;
      }
    }

    animationFrameId.current = requestAnimationFrame(loop);
  };

  useEffect(() => {
    return () => {
      isRunning.current = false;
      if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
      activeTrackRef.current?.stop();
    };
  }, []);

  // Guide reticle: a 2:1 rectangle (not TS's square), so the on-screen guide
  // actually matches the target shape's real proportions.
  const guideHeightPx = 200;
  const guideWidthPx = guideHeightPx * OUTER_ASPECT_TARGET;

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="max-w-md mx-auto p-4">
        <div className="flex items-center justify-center px-4 py-3 border-b border-gray-100 -mx-4 -mt-4">
          <p className="text-h1 font-bold text-black">Cigarette Marker POC</p>
        </div>

        {status === 'setup' && (
          <div className="mt-6 space-y-4">
            <div>
              <p className="text-body font-semibold text-black mb-2">Grid setting</p>
              <select
                value={selectedLetter}
                onChange={(e) => setSelectedLetter(e.target.value)}
                className="w-full appearance-none bg-white border border-gray-300 rounded-2xl px-4 py-4 text-black text-body"
              >
                {CIG_SETTINGS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id} — {s.finalW}×{s.finalH}px, {s.reps} copies, {s.cells} bits
                  </option>
                ))}
              </select>
            </div>
            <div>
              <p className="text-body font-semibold text-black mb-2">Ground-truth binary stream</p>
              <textarea
                value={pastedBits}
                onChange={(e) => setPastedBits(e.target.value)}
                placeholder="Paste from the generation app's copy button (optional — leave blank to test detection only)"
                className="w-full h-24 border border-gray-300 rounded-2xl px-4 py-3 text-black text-ref font-mono resize-none"
              />
            </div>
            <button
              onClick={handleStartScanning}
              className="w-full py-4 bg-black text-white rounded-full font-medium text-btn"
            >
              Start Scanning
            </button>
          </div>
        )}

        {/* video/canvas are ALWAYS mounted (never conditionally rendered) —
            startCamera() needs videoRef.current to exist the instant "Start
            Scanning" is clicked, before status has changed away from
            'setup'. Conditionally rendering this on status was a real
            chicken-and-egg bug hit once already on this exact page: the
            element didn't exist yet, so startCamera's `if (!video) return;`
            guard silently no-opped with no error and no log. CSS `hidden`
            (display:none) keeps the DOM node — and videoRef.current — alive
            the whole time; only visibility toggles, never mounting. */}
        <div className={status === 'capturing' || status === 'processing' ? '' : 'hidden'}>
          <div className="text-center mb-6 mt-4">
            <p className="text-body text-black px-4">
              Fit the marker in the green frame<br />and keep it in focus
            </p>
          </div>

          <div className="relative w-fit mx-auto z-50 rounded-2xl overflow-hidden bg-black shadow-lg">
            <video ref={videoRef} className="w-96 h-96 object-cover" autoPlay playsInline muted />
            <canvas ref={overlayRef} className="absolute top-0 left-0 w-full h-full pointer-events-none z-20" />

            {cameraInitialising && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#f2f2f2]">
                <p className="text-gray-400 text-body">Initialising camera...</p>
              </div>
            )}
            {!cameraInitialising && status === 'capturing' && (
              <div className="absolute top-1/2 left-1/2 pointer-events-none z-10"
                style={{ width: `${guideWidthPx}px`, height: `${guideHeightPx}px`, transform: 'translate(-50%,-50%)' }}>
                <div className="absolute top-0 left-0 w-6 h-6 border-t-4 border-l-4 border-[#1CE882] rounded-tl-md" />
                <div className="absolute top-0 right-0 w-6 h-6 border-t-4 border-r-4 border-[#1CE882] rounded-tr-md" />
                <div className="absolute bottom-0 left-0 w-6 h-6 border-b-4 border-l-4 border-[#1CE882] rounded-bl-md" />
                <div className="absolute bottom-0 right-0 w-6 h-6 border-b-4 border-r-4 border-[#1CE882] rounded-br-md" />
              </div>
            )}
            {status === 'processing' && (
              <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-[#f2f2f2] gap-3">
                <Loader className="w-10 h-10 animate-spin text-gray-400" />
                <p className="text-body font-medium text-black text-center">Processing {GRID_FRAMES} frames…</p>
              </div>
            )}
          </div>

          {status === 'capturing' && (
            <p className="text-body font-medium text-black bg-gray-100 rounded-lg px-3 py-2 mt-3 text-center">
              Captured {capturedCount}/{GRID_FRAMES}
            </p>
          )}

          {zoomRange.max > zoomRange.min && (
            <div className="mt-3 px-1">
              <div className="flex items-center gap-3">
                <span className="text-xs text-gray-500 w-10">Zoom</span>
                <input
                  type="range"
                  min={zoomRange.min} max={zoomRange.max} step={0.1}
                  value={zoomLevel}
                  onChange={(e) => handleZoomChange(Number(e.target.value))}
                  className="flex-1 accent-blue-600"
                />
                <span className="text-xs font-mono text-gray-700 w-10 text-right">{zoomLevel.toFixed(1)}×</span>
              </div>
            </div>
          )}
        </div>

        {status === 'error' && (
          <div className="mt-6 text-center">
            <p className="text-h2 font-bold text-black mb-2">Camera Not Accessible</p>
            <p className="text-body text-black">{errorMsg}</p>
            <button onClick={startCamera} className="mt-4 px-6 py-2 bg-black text-white rounded-full text-btn font-medium">Retry</button>
          </div>
        )}

        {status === 'done' && (
          <div className="mt-4 space-y-4">
            <div className="bg-white rounded-2xl p-4 shadow-sm border border-gray-200 text-center">
              {avgBer !== null ? (
                <>
                  <p className="text-ref text-gray-500 mb-1">
                    Average BER across {frameResults.filter((r) => r.ber !== undefined).length} of {GRID_FRAMES} frames
                  </p>
                  <p className="text-3xl font-bold text-black">{avgBer.toFixed(2)}%</p>
                </>
              ) : (
                <p className="text-body text-black">No ground truth pasted — extraction-only results below</p>
              )}
            </div>

            {referenceUrl && (
              <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                <p className="text-xs font-bold text-gray-500 mb-2">
                  ECC reference (what each frame gets aligned against — border + anchor square only)
                </p>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={referenceUrl}
                  alt="ECC reference"
                  className="mx-auto border border-gray-200 rounded"
                  style={{ imageRendering: 'pixelated', maxHeight: '220px' }}
                />
              </div>
            )}

            <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
              <p className="text-xs font-bold text-gray-500 mb-2">Extracted grid previews (all {frameResults.length} frames)</p>
              <div className="grid grid-cols-4 gap-2">
                {frameResults.map((r, i) => (
                  <div key={i} className="space-y-1">
                    {r.previewUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={r.previewUrl}
                        alt={`extracted grid frame ${i + 1}`}
                        className={`w-full border rounded ${r.ok ? 'border-gray-200' : 'border-red-400'}`}
                        style={{ imageRendering: 'pixelated' }}
                      />
                    ) : (
                      <div className="w-full aspect-[1/2] bg-gray-100 border border-gray-200 rounded flex items-center justify-center">
                        <span className="text-[8px] text-gray-400">no preview</span>
                      </div>
                    )}
                    <p className="text-[9px] text-center text-gray-500">#{i + 1}</p>
                  </div>
                ))}
              </div>
            </div>

            <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
              <p className="text-xs font-bold text-gray-500 mb-2">Per-frame results</p>
              <div className="space-y-1">
                {frameResults.map((r, i) => (
                  <div key={i}>
                    <p className="text-xs font-mono text-black">
                      Frame {i + 1}: {r.ok ? r.message : `FAILED — ${r.message}`}
                    </p>
                    {r.eccDebug && (
                      <p className={`text-[10px] font-mono ml-2 ${r.eccDebug.includes('REJECTED') ? 'text-red-500' : 'text-gray-400'}`}>
                        {r.eccDebug}
                        {r.sharpness !== undefined && ` · sharpness=${r.sharpness.toFixed(1)}`}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>

            <button onClick={handleStartScanning} className="w-full py-4 bg-black text-white rounded-full font-medium text-btn">
              Scan Again
            </button>
          </div>
        )}

        {/* Debug panel — no isDebug gate; this whole page IS the debug tool.
            Trimmed to just status + logs now that letter/ground-truth live
            on the setup screen and results have their own screen. */}
        <div className="mt-6 space-y-4 border-t-2 border-dashed border-gray-400 pt-4">
          <p className="text-xs font-bold text-black uppercase tracking-widest text-center">
            Debug panel
          </p>

          <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200 space-y-1">
            <p className="text-xs font-medium text-black">Status: <span className="font-mono">{status}</span></p>
            <p className="text-xs font-medium text-black">OpenCV: <span className="font-mono">{cvReady ? 'ready' : 'loading…'}</span></p>
            <p className="text-xs font-medium text-black">
              Size gate (short side, full-res px): <span className="font-mono">min={CIG_MIN_PX} target={CIG_TARGET_PX} max={CIG_MAX_PX}</span>
            </p>
            {status === 'error' && errorMsg && (
              <p className="text-xs font-medium text-red-600">Error detail: {errorMsg}</p>
            )}
          </div>

          <div className="bg-gray-900 rounded-xl p-3 shadow-sm border border-gray-200">
            <p className="text-xs font-bold text-yellow-400 mb-2">Logs</p>
            <textarea
              readOnly
              value={logs.join('\n')}
              className="w-full h-52 bg-gray-800 text-green-400 p-2 rounded font-mono text-[9px] resize-none"
            />
          </div>
        </div>
      </div>
    </div>
  );
}
