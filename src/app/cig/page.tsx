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

function detectMarker(imageData: ImageData, buffers: VanillaBuffers): DetectionResult {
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
// threshold it, resolve top/bottom orientation, read out the noise-region
// bits. Pure function (no React state) so it can run in a loop over 20
// captured frames without touching component state each time. ─────────────
type ExtractResult = { ok: boolean; message: string; bits?: string; previewCanvas?: HTMLCanvasElement };

function extractGridFromCapture(
  cv: any, // eslint-disable-line @typescript-eslint/no-explicit-any -- OpenCV.js Mat/etc have no first-party types
  frameCanvas: HTMLCanvasElement,
  corners: { tl: Point; tr: Point; br: Point; bl: Point },
  setting: CigSetting,
): ExtractResult {
  const { tl, tr, br, bl } = corners;
  // Which quad edge is the SHORT (width) side vs the LONG (height) side —
  // the 2:1 aspect itself disambiguates this regardless of how the marker
  // happened to be rotated on screen. tl/tr/br/bl already trace the quad's
  // perimeter in a fixed winding order, so this can only ever produce a
  // correctly-handed warp or its 180° rotation — never a mirror image. The
  // 180° case is resolved separately below via the anchor-band contrast test.
  const tlTrIsWidth = dist(tl, tr) < dist(tl, bl);
  // Warp to an integer multiple of the true grid size (not directly to
  // final_w x final_h) so cv.resize's AREA interpolation downsamples
  // properly — same reasoning as TS's applyPerspective + resize pattern.
  const SCALE = 8;
  const warpW = setting.finalW * SCALE, warpH = setting.finalH * SCALE;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let srcMat: any, srcPts: any, dstPts: any, M: any, warped: any, gray: any, small: any, bin: any;
  try {
    const imgData = frameCanvas.getContext('2d')!.getImageData(0, 0, frameCanvas.width, frameCanvas.height);
    srcMat = cv.matFromImageData(imgData);
    srcPts = cv.matFromArray(4, 1, cv.CV_32FC2, new Float32Array([tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y]));
    const dst = tlTrIsWidth
      ? [0, 0, warpW, 0, warpW, warpH, 0, warpH]
      : [0, 0, 0, warpH, warpW, warpH, warpW, 0];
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

    // Read the noise region, row-major, white=1/black=0 (the notebook's own
    // convention). trueRow/trueCol are canonical coordinates (anchor always
    // "at the top"); rawRow/rawCol map back into the actual warp, mirrored
    // if the anchor turned out to be at the bottom.
    const bits: string[] = [];
    for (let ry = 0; ry < setting.noiseH; ry++) {
      for (let rx = 0; rx < setting.noiseW; rx++) {
        const trueRow = setting.outerBorder + setting.anchorRegion + ry;
        const trueCol = setting.outerBorder + rx;
        const rawRow = flip ? setting.finalH - 1 - trueRow : trueRow;
        const rawCol = flip ? setting.finalW - 1 - trueCol : trueCol;
        bits.push(bin.ucharAt(rawRow, rawCol) > 128 ? '1' : '0');
      }
    }
    return { ok: true, message: 'extracted', bits: bits.join(''), previewCanvas };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  } finally {
    [srcMat, srcPts, dstPts, M, warped, gray, small, bin].forEach((m) => { try { m?.delete(); } catch { /* already freed */ } });
  }
}

// ─────────────────────────────────────────────────────────────────────────────

type Status = "setup" | "capturing" | "processing" | "done" | "error";

type FrameResult = { ok: boolean; ber?: number; mismatches?: number; compared?: number; message: string; previewUrl?: string };

export default function CigarettePocPage() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const detectionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const detectionCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const vanillaBuffersRef = useRef<VanillaBuffers | null>(null);
  const animationFrameId = useRef<number | null>(null);
  const isRunning = useRef(false);
  const lastDetectAtRef = useRef(0);
  const activeTrackRef = useRef<MediaStreamTrack | null>(null);
  // Full-video-resolution snapshots + corners, captured as matches are found
  // during 'capturing'. Processed all at once once GRID_FRAMES is reached.
  const capturedFramesRef = useRef<Array<{ canvas: HTMLCanvasElement; corners: { tl: Point; tr: Point; br: Point; bl: Point } }>>([]);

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
  const [selectedLetter, setSelectedLetter] = useState("t"); // only 't' is actually in use right now
  const [pastedBits, setPastedBits] = useState("");
  const [frameResults, setFrameResults] = useState<FrameResult[]>([]);
  const [avgBer, setAvgBer] = useState<number | null>(null);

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

  const startCamera = async () => {
    setErrorMsg(null);
    setCameraInitialising(true);
    // Release any previous stream before opening a new one — matters for
    // repeated Start/Scan-Again presses, otherwise the old stream never lets
    // go of the hardware and the next getUserMedia can fail outright.
    activeTrackRef.current?.stop();
    try {
      addLog('[CIG] requesting camera (1080x1080 ideal)…');
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1080 }, height: { ideal: 1080 } },
      });
      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;
      video.onloadedmetadata = () => {
        video.play().catch(() => {});
        const track = stream.getVideoTracks()[0];
        activeTrackRef.current = track;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- vendor extensions
        const caps = track.getCapabilities() as any;
        if (caps?.zoom) {
          setZoomRange({ min: caps.zoom.min ?? 1, max: caps.zoom.max ?? 8 });
          setZoomLevel(caps.zoom.min ?? 1);
        }
        addLog(`[CIG] video ready (${video.videoWidth}x${video.videoHeight}), zoom cap=${JSON.stringify(caps?.zoom)}`);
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
    // Set immediately (not left to startCamera's own later setStatus call)
    // so the camera box — and its "Initialising camera..." overlay — is
    // visible right away, instead of showing nothing during the negotiation
    // window while getUserMedia resolves.
    setStatus('capturing');
    startCamera();
  };

  const handleZoomChange = (val: number) => {
    setZoomLevel(val);
    const track = activeTrackRef.current;
    if (!track) return;
    track.applyConstraints({ advanced: [{ zoom: val } as unknown as Record<string, unknown>] }).catch(() => {});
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

    for (let i = 0; i < capturedFramesRef.current.length; i++) {
      const { canvas, corners } = capturedFramesRef.current[i];
      const r = extractGridFromCapture(cv, canvas, corners, setting);
      const previewUrlForFrame = r.previewCanvas?.toDataURL();

      if (!r.ok || !r.bits) {
        results.push({ ok: false, message: r.message, previewUrl: previewUrlForFrame });
        addLog(`[CIG] frame ${i + 1}: FAILED — ${r.message}`);
        continue;
      }
      if (!ground) {
        results.push({ ok: true, message: `extracted ${r.bits.length} bits (no ground truth pasted)`, previewUrl: previewUrlForFrame });
        continue;
      }
      const compared = Math.min(r.bits.length, ground.length);
      let mismatches = 0;
      for (let b = 0; b < compared; b++) if (r.bits[b] !== ground[b]) mismatches++;
      const ber = (mismatches / compared) * 100;
      berSum += ber; berCount++;
      const lengthNote = r.bits.length !== ground.length ? ` (length mismatch: extracted ${r.bits.length}, pasted ${ground.length})` : '';
      results.push({ ok: true, ber, mismatches, compared, message: `BER ${ber.toFixed(2)}%${lengthNote}`, previewUrl: previewUrlForFrame });
      addLog(`[CIG] frame ${i + 1}: BER=${ber.toFixed(2)}% (${mismatches}/${compared})${lengthNote}`);
    }

    setFrameResults(results);
    setAvgBer(berCount > 0 ? berSum / berCount : null);
    setStatus('done');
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
    const result = detectMarker(imageData, buffers);

    if (overlayCanvas.width !== video.videoWidth || overlayCanvas.height !== video.videoHeight) {
      overlayCanvas.width = video.videoWidth;
      overlayCanvas.height = video.videoHeight;
    }
    const octx = overlayCanvas.getContext('2d')!;
    octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    const scaleUp = 1 / detScale;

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
      const matchedOuter = result.match.outer;
      const shortSideDetPx = Math.min(dist(matchedOuter.tl, matchedOuter.tr), dist(matchedOuter.tr, matchedOuter.br));
      const shortSideFullPx = shortSideDetPx * scaleUp;
      const gridW = CIG_SETTINGS.find((s) => s.id === selectedLetter)?.finalW || 1;
      addLog(`[CIG] MATCH — outer aspect=${result.match.outerAspect.toFixed(2)} inner ratio=${result.match.innerRatio.toFixed(2)} shortSide=${shortSideFullPx.toFixed(0)}px(full-res) → ${(shortSideFullPx / gridW).toFixed(2)}px/cell (grid is ${gridW} cells wide)`);

      if (capturedFramesRef.current.length < GRID_FRAMES) {
        // Snapshot the FULL video frame now — the pixel content has to be
        // captured at this exact tick, not re-derived from a later frame.
        const snap = document.createElement('canvas');
        snap.width = video.videoWidth; snap.height = video.videoHeight;
        snap.getContext('2d')!.drawImage(video, 0, 0);
        const o = matchedOuter;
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
                    {s.id} — {s.finalW}×{s.finalH}px, {s.reps} copies, {s.cells} bits{s.id === 't' ? ' (in use now)' : ''}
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
                  <p key={i} className="text-xs font-mono text-black">
                    Frame {i + 1}: {r.ok ? r.message : `FAILED — ${r.message}`}
                  </p>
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
