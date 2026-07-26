/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

// TS DETECTION LAB — /ts/lab
//
// A/B benchmark harness for MARKER DETECTION ONLY. This page deliberately does
// NOT do ECC alignment, grid extraction, or authentication — the question it
// exists to answer is narrow:
//
//   Is vanilla-JS detection (Otsu binarise + connected-components) faster and
//   at least as reliable as the current OpenCV detection (Canny + findContours
//   + nested outer/inner quad match)?
//
// Both detectors run on the SAME ImageData every frame, so the timings and hit
// rates are directly comparable rather than measured across separate sessions.
//
// PURELY ADDITIVE: this file does not import from or modify ts/all/page.tsx or
// ts/[companyId]/page.tsx. It carries its own COPY of the current OpenCV
// detector as the A/B baseline. That's a third copy of that function, which is
// normally a smell — it's deliberate here so the working app stays untouched.
// At rollout, detection should be extracted into src/lib/ts-detection.ts (which
// also kills the existing duplication between ts/all and ts/[companyId]).
//
// Why the marker is NOT being redesigned to a DataMatrix-style L + clock track:
// the existing closed solid ring is already near-ideal for connected-component
// detection (closed topology → the ring is one unambiguous component; the inner
// alignment square is a separate component inside it → orientation for free).
// Dashed clock tracks blur together under motion/low-res, an open L is more
// confusable with real-world dark L-shapes, and a redesign would invalidate
// printed markers + require backend reference/capacity changes. Revisit only if
// this page shows detection is still too slow/unreliable AFTER the swap.

import React, { useCallback, useEffect, useRef, useState } from "react";
import { MARKER_SIZE_MAP as CM_MARKER_SIZE_MAP } from "@/constants/cm";

declare global {
  interface Window { cv: any; }
}

const DEFAULT_MIN_PX = 500;
const DEFAULT_TARGET_PX = 600;
const DEFAULT_MAX_PX = 700;
const DETECTION_MAX = 600;
const GUIDE_WINDOW_HALF_PX = DEFAULT_MAX_PX * 1.4;

// Components smaller than this (in detection-canvas px) are ignored outright.
// The marker's ring and its inner alignment square are both far above this even
// at the smallest supported marker size, while interior noise specks are far
// below it — so this cheaply discards the overwhelming majority of components
// before any geometry work happens.
const MIN_COMPONENT_PX = 40;

type Detection = {
  corners: Array<{ x: number; y: number }>;
  size: number;
  orientation: number;
} | null;

// ─── Vanilla-JS detector ─────────────────────────────────────────────────────
// Otsu binarise + connected components. Buffers are allocated ONCE and reused
// across frames (the reference demo allocated per call, which would dominate at
// 30fps). The flood fill is destructive on `bin` — consuming a pixel marks it
// visited — which avoids needing a separate `visited` array and its per-frame
// clear.

type VanillaBuffers = {
  w: number; h: number;
  gray: Uint8Array;
  bin: Uint8Array;
  stack: Int32Array;
  hist: Int32Array;
};

function ensureBuffers(ref: React.MutableRefObject<VanillaBuffers | null>, w: number, h: number): VanillaBuffers {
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

type Component = {
  size: number;
  minX: number; maxX: number; minY: number; maxY: number;
  // Corner extremes — for a rotated square, TL/BR are the extremes of (x+y)
  // and TR/BL the extremes of (x-y). Works for a hollow ring too, since the
  // extremes still land on the outer boundary's corners.
  tl: { x: number; y: number }; tr: { x: number; y: number };
  br: { x: number; y: number }; bl: { x: number; y: number };
};

function detectVanilla(
  imageData: ImageData,
  buffers: VanillaBuffers,
  scaleToFull: number,
  minPx: number,
  maxPx: number,
): { detection: Detection; components: number; threshold: number } {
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

  // 2. Otsu → binarise (1 = black/foreground, matching the marker's dark border).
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

  // 4+5. Ring + mandatory nested inner-square match — ONE combined search, same
  //      shape as the OpenCV path's outer/inner double loop. A dark blob is only
  //      ever accepted as "the marker" if it ALSO has a nested component at the
  //      expected ~1/7 ratio (14/98 — the marker's own geometry). This is the
  //      whole reason the marker has that inner square: a plain dark square
  //      (phone case, picture frame, monitor bezel) should NOT be confused for
  //      it, and accepting size/shape/position alone — as an earlier version of
  //      this function did — throws that away. If a candidate has no valid
  //      inner match, it's REJECTED and the next-largest candidate is tried,
  //      rather than giving up — so a false-positive dark blob that's larger
  //      than the real marker doesn't block detection of the real one.
  const guideHalfDet = GUIDE_WINDOW_HALF_PX / scaleToFull;
  const guideCX = w / 2, guideCY = h / 2;
  const minSideDet = minPx / scaleToFull;
  const maxSideDet = maxPx / scaleToFull;

  comps.sort((a, b) => b.size - a.size);

  let ring: Component | null = null;
  let inner: Component | null = null;

  for (const outer of comps) {
    const bw = outer.maxX - outer.minX, bh = outer.maxY - outer.minY;
    if (bw <= 0 || bh <= 0) continue;
    const ar = bw / bh;
    if (ar < 0.6 || ar > 1.7) continue;
    if (outer.minX < guideCX - guideHalfDet || outer.maxX > guideCX + guideHalfDet ||
        outer.minY < guideCY - guideHalfDet || outer.maxY > guideCY + guideHalfDet) continue;
    // Reject a component that has merged with a large dark background object:
    // its bbox must not swallow most of the frame.
    if (bw > w * 0.95 || bh > h * 0.95) continue;
    // Gate on the SIDE MEASURED FROM THE CORNERS, not the bounding box — a
    // rotated square's bbox is up to √2× its true side, so bbox-gating would
    // silently apply a different size window than the OpenCV path (which gates
    // on sqrt(contourArea) ≈ true side). Keeping these comparable matters: the
    // A/B hit rates are only meaningful if both detectors accept the same
    // range of marker sizes.
    const sW = Math.hypot(outer.tr.x - outer.tl.x, outer.tr.y - outer.tl.y);
    const sH = Math.hypot(outer.bl.x - outer.tl.x, outer.bl.y - outer.tl.y);
    const outerSide = (sW + sH) / 2;
    if (outerSide < minSideDet || outerSide > maxSideDet * 3) continue;

    // Nested inner-square search — REQUIRED, not optional.
    const expInner = outerSide * (14 / 98);
    let bestErr = Infinity;
    let candidate: Component | null = null;
    for (const c of comps) {
      if (c === outer) continue;
      const cw = c.maxX - c.minX, ch = c.maxY - c.minY;
      const iSide = (cw + ch) / 2;
      if (iSide < expInner * 0.5 || iSide > expInner * 1.5) continue;
      const icx = (c.minX + c.maxX) / 2, icy = (c.minY + c.maxY) / 2;
      if (icx < outer.minX || icx > outer.maxX || icy < outer.minY || icy > outer.maxY) continue;
      const err = Math.abs(iSide - expInner);
      if (err < bestErr) { bestErr = err; candidate = c; }
    }

    if (candidate) { ring = outer; inner = candidate; break; }
    // else: this dark blob has no matching inner square — not our marker,
    // keep looking at the next-largest candidate.
  }

  if (!ring || !inner) return { detection: null, components: comps.length, threshold };

  const icx = (inner.minX + inner.maxX) / 2, icy = (inner.minY + inner.maxY) / 2;
  const relX = (icx - ring.minX) / (ring.maxX - ring.minX);
  const relY = (icy - ring.minY) / (ring.maxY - ring.minY);
  let orientation = 0;
  if (relX > 0.5 && relY < 0.5) orientation = 1;
  else if (relX > 0.5 && relY > 0.5) orientation = 2;
  else if (relX < 0.5 && relY > 0.5) orientation = 3;

  const ordered = [ring.tl, ring.tr, ring.br, ring.bl].map((p) => ({
    x: p.x * scaleToFull,
    y: p.y * scaleToFull,
  }));
  const qrW = Math.hypot(ordered[1].x - ordered[0].x, ordered[1].y - ordered[0].y);
  const qrH = Math.hypot(ordered[3].x - ordered[0].x, ordered[3].y - ordered[0].y);

  return {
    detection: { corners: ordered, size: (qrW + qrH) / 2, orientation },
    components: comps.length,
    threshold,
  };
}

// ─── OpenCV detector (A/B baseline) ──────────────────────────────────────────
// Copy of the CURRENT production detector from ts/all/page.tsx, unchanged, so
// the comparison is against what actually ships today.

function detectOpenCV(
  cv: any, imageData: ImageData, scaleToFull: number, minPx: number, maxPx: number,
): { detection: Detection; quads: number } {
  let src: any, gray: any, edges: any, contours: any, hierarchy: any;
  const matsToDelete: any[] = [];
  try {
    src = cv.matFromImageData(imageData);
    gray = new cv.Mat();
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    edges = new cv.Mat();
    cv.Canny(gray, edges, 50, 150);
    contours = new cv.MatVector(); hierarchy = new cv.Mat();
    cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

    const guideHalfDet = GUIDE_WINDOW_HALF_PX / scaleToFull;
    const guideCXDet = imageData.width / 2, guideCYDet = imageData.height / 2;

    const quads: any[] = [];
    for (let i = 0; i < contours.size(); i++) {
      const cnt = contours.get(i);
      const area = cv.contourArea(cnt);
      if (area < 100) continue;
      const peri = cv.arcLength(cnt, true);
      const approx = new cv.Mat();
      cv.approxPolyDP(cnt, approx, 0.02 * peri, true);
      matsToDelete.push(approx);
      if (approx.rows !== 4) continue;
      const pts = Array.from({ length: 4 }, (_, j) => ({
        x: approx.data32S[j * 2],
        y: approx.data32S[j * 2 + 1],
      }));
      const xs = pts.map((p: any) => p.x), ys = pts.map((p: any) => p.y);
      const minX = Math.min(...xs), maxX = Math.max(...xs);
      const minY = Math.min(...ys), maxY = Math.max(...ys);
      if (minX < guideCXDet - guideHalfDet || maxX > guideCXDet + guideHalfDet ||
          minY < guideCYDet - guideHalfDet || maxY > guideCYDet + guideHalfDet) continue;
      const bw = maxX - minX, bh = maxY - minY;
      if (bw / bh < 0.6 || bw / bh > 1.7) continue;
      const center = { x: pts.reduce((s: number, p: any) => s + p.x, 0) / 4, y: pts.reduce((s: number, p: any) => s + p.y, 0) / 4 };
      quads.push({ pts, area, center });
    }
    quads.sort((a, b) => b.area - a.area);

    const minPxScaled = minPx / scaleToFull;
    const maxPxScaled = maxPx / scaleToFull;
    for (let i = 0; i < Math.min(quads.length, 15); i++) {
      const outer = quads[i];
      const outerSide = Math.sqrt(outer.area);
      if (outerSide < minPxScaled || outerSide > maxPxScaled * 3) continue;
      const expInner = outerSide * (14 / 98);
      for (let j = i + 1; j < quads.length; j++) {
        const inner = quads[j];
        const innerSide = Math.sqrt(inner.area);
        if (innerSide < expInner * 0.5 || innerSide > expInner * 1.5) continue;
        const outerMinX = Math.min(...outer.pts.map((p: any) => p.x));
        const outerMaxX = Math.max(...outer.pts.map((p: any) => p.x));
        const outerMinY = Math.min(...outer.pts.map((p: any) => p.y));
        const outerMaxY = Math.max(...outer.pts.map((p: any) => p.y));
        if (inner.center.x < outerMinX || inner.center.x > outerMaxX || inner.center.y < outerMinY || inner.center.y > outerMaxY) continue;
        const iCX = Math.round(inner.center.x), iCY = Math.round(inner.center.y);
        if (iCX > 0 && iCX < gray.cols && iCY > 0 && iCY < gray.rows) { if (gray.ucharAt(iCY, iCX) > 120) continue; }
        const relX = (inner.center.x - outerMinX) / (outerMaxX - outerMinX);
        const relY = (inner.center.y - outerMinY) / (outerMaxY - outerMinY);
        let orientation = 0;
        if (relX > 0.5 && relY < 0.5) orientation = 1;
        else if (relX > 0.5 && relY > 0.5) orientation = 2;
        else if (relX < 0.5 && relY > 0.5) orientation = 3;
        const sorted = [...outer.pts].sort((a: any, b: any) => a.y - b.y);
        const top = sorted.slice(0, 2).sort((a: any, b: any) => a.x - b.x);
        const bottom = sorted.slice(2).sort((a: any, b: any) => a.x - b.x);
        const ordered = [top[0], top[1], bottom[1], bottom[0]].map((p: any) => ({
          x: p.x * scaleToFull,
          y: p.y * scaleToFull,
        }));
        const qrW = Math.hypot(ordered[1].x - ordered[0].x, ordered[1].y - ordered[0].y);
        const qrH = Math.hypot(ordered[3].x - ordered[0].x, ordered[3].y - ordered[0].y);
        return { detection: { corners: ordered, size: (qrW + qrH) / 2, orientation }, quads: quads.length };
      }
    }
    return { detection: null, quads: quads.length };
  } finally {
    matsToDelete.forEach((m) => { try { m.delete(); } catch { /* ignore */ } });
    [src, gray, edges, contours, hierarchy].forEach((m) => { try { m?.delete(); } catch { /* ignore */ } });
  }
}

// ─── Stats ───────────────────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round((p / 100) * (sorted.length - 1))));
  return sorted[idx];
}

type Stats = {
  frames: number;
  cvMedian: number; cvP95: number; cvHits: number;
  vjMedian: number; vjP95: number; vjHits: number;
  // Agreement between the two detectors on WHERE the marker is. Reported as
  // median/p95 rather than mean: a handful of frames where one detector locks
  // onto something else entirely drags a mean into the hundreds of px and hides
  // the fact that the other 90% agreed to within a few px.
  agreeCount: number; agreeMedianPx: number; agreeP95Px: number; agreeWithin20Pct: number;
  // Outcome breakdown — which detector found the marker on each frame.
  bothHit: number; onlyCv: number; onlyVj: number; neither: number;
  // Median detected marker size (native px) per detector. If this sits outside
  // the configured min/max range, the range is mis-set for the test distance
  // and the hit rates say more about the gate than about the detectors.
  cvSizeMedian: number; vjSizeMedian: number;
  lastQuads: number; lastComponents: number; lastThreshold: number;
  detW: number; detH: number;
};

const TSDetectionLab = () => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const detCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const detCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const buffersRef = useRef<VanillaBuffers | null>(null);

  const isRunning = useRef(false);
  const rafRef = useRef<number | null>(null);
  const cvReady = useRef(false);
  const [cvLoaded, setCvLoaded] = useState(false);
  const [running, setRunning] = useState(false);
  const [status, setStatus] = useState("idle");

  // Which detector's result drives nothing here — both are measured. This only
  // controls which one's quad is drawn on top when both hit.
  const [minPx, setMinPx] = useState(DEFAULT_MIN_PX);
  const [idealPx, setIdealPx] = useState(DEFAULT_TARGET_PX);
  const [maxPx, setMaxPx] = useState(DEFAULT_MAX_PX);
  const minPxRef = useRef(DEFAULT_MIN_PX);
  const maxPxRef = useRef(DEFAULT_MAX_PX);
  useEffect(() => { minPxRef.current = minPx; }, [minPx]);
  useEffect(() => { maxPxRef.current = maxPx; }, [maxPx]);

  // Needed to size the guide box exactly like ts/all does — the marker is
  // physically 7mm, so at a real scanning distance it occupies a SMALL patch
  // of the frame; without a guide box there's no way to tell "too close" from
  // "correctly framed", which is almost certainly why the first run showed the
  // marker filling ~75% of a 3000×3000 stream (way past DEFAULT_MAX_PX=700).
  const [videoDimensions, setVideoDimensions] = useState<{ width: number; height: number } | null>(null);

  type Samples = {
    cv: number[]; vj: number[];
    cvHits: number; vjHits: number; frames: number;
    agree: number[];
    bothHit: number; onlyCv: number; onlyVj: number; neither: number;
    cvSizes: number[]; vjSizes: number[];
    lastQuads: number; lastComps: number; lastThr: number; detW: number; detH: number;
  };
  const emptySamples = (): Samples => ({
    cv: [], vj: [], cvHits: 0, vjHits: 0, frames: 0, agree: [],
    bothHit: 0, onlyCv: 0, onlyVj: 0, neither: 0,
    cvSizes: [], vjSizes: [],
    lastQuads: 0, lastComps: 0, lastThr: 0, detW: 0, detH: 0,
  });
  const samplesRef = useRef<Samples>(emptySamples());
  const [stats, setStats] = useState<Stats | null>(null);

  const [logs, setLogs] = useState<string[]>([]);
  const log = useCallback((m: string) => {
    setLogs((prev) => [...prev.slice(-80), `${new Date().toISOString().slice(11, 23)} ${m}`]);
  }, []);

  const resetStats = () => {
    samplesRef.current = emptySamples();
    setStats(null);
  };

  // ── OpenCV load (needed for the baseline detector only) ──
  useEffect(() => {
    if (window.cv?.Mat) { cvReady.current = true; setCvLoaded(true); log("OpenCV already loaded"); return; }
    log("loading OpenCV (baseline detector only)…");
    const script = document.createElement("script");
    script.src = "https://docs.opencv.org/4.8.0/opencv.js";
    script.async = true;
    script.onload = () => {
      const check = setInterval(() => {
        if (window.cv?.Mat) { cvReady.current = true; clearInterval(check); setCvLoaded(true); log("OpenCV ready"); }
      }, 100);
    };
    script.onerror = () => log("OpenCV FAILED to load — vanilla-only measurements");
    document.body.appendChild(script);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ── Stats publisher — recompute at 2Hz, not per frame (avoids re-render churn) ──
  useEffect(() => {
    const id = setInterval(() => {
      const s = samplesRef.current;
      if (s.frames === 0) return;
      const cvSorted = [...s.cv].sort((a, b) => a - b);
      const vjSorted = [...s.vj].sort((a, b) => a - b);
      const agreeSorted = [...s.agree].sort((a, b) => a - b);
      const cvSizeSorted = [...s.cvSizes].sort((a, b) => a - b);
      const vjSizeSorted = [...s.vjSizes].sort((a, b) => a - b);
      const within20 = s.agree.filter((d) => d < 20).length;
      setStats({
        frames: s.frames,
        cvMedian: percentile(cvSorted, 50), cvP95: percentile(cvSorted, 95), cvHits: s.cvHits,
        vjMedian: percentile(vjSorted, 50), vjP95: percentile(vjSorted, 95), vjHits: s.vjHits,
        agreeCount: s.agree.length,
        agreeMedianPx: percentile(agreeSorted, 50),
        agreeP95Px: percentile(agreeSorted, 95),
        agreeWithin20Pct: s.agree.length ? (within20 / s.agree.length) * 100 : 0,
        bothHit: s.bothHit, onlyCv: s.onlyCv, onlyVj: s.onlyVj, neither: s.neither,
        cvSizeMedian: percentile(cvSizeSorted, 50), vjSizeMedian: percentile(vjSizeSorted, 50),
        lastQuads: s.lastQuads, lastComponents: s.lastComps, lastThreshold: s.lastThr,
        detW: s.detW, detH: s.detH,
      });
    }, 500);
    return () => clearInterval(id);
  }, []);

  const loop = useCallback(() => {
    if (!isRunning.current) return;
    const video = videoRef.current;
    if (!video || video.readyState < 2) { rafRef.current = requestAnimationFrame(loop); return; }

    if (!detCanvasRef.current) {
      const c = document.createElement("canvas");
      detCanvasRef.current = c;
      detCtxRef.current = c.getContext("2d", { willReadFrequently: true });
    }
    const dc = detCanvasRef.current!, dctx = detCtxRef.current!;
    const detScale = Math.min(DETECTION_MAX / video.videoWidth, DETECTION_MAX / video.videoHeight);
    const detW = Math.round(video.videoWidth * detScale);
    const detH = Math.round(video.videoHeight * detScale);
    if (dc.width !== detW || dc.height !== detH) { dc.width = detW; dc.height = detH; }
    dctx.drawImage(video, 0, 0, detW, detH);
    const imageData = dctx.getImageData(0, 0, detW, detH);
    const scaleToFull = 1 / detScale;

    const s = samplesRef.current;
    s.detW = detW; s.detH = detH;

    // Detector A — OpenCV (current production path)
    let cvDet: Detection = null;
    if (window.cv && cvReady.current) {
      const t0 = performance.now();
      try {
        const r = detectOpenCV(window.cv, imageData, scaleToFull, minPxRef.current, maxPxRef.current);
        cvDet = r.detection;
        s.lastQuads = r.quads;
      } catch (e) {
        console.error("[lab] opencv detector threw", e);
      }
      s.cv.push(performance.now() - t0);
      if (s.cv.length > 600) s.cv.shift();
    }

    // Detector B — vanilla JS (Otsu + connected components).
    // NOTE: getImageData is deliberately NOT re-run — both detectors see the
    // exact same pixels, so the comparison isolates detection cost only.
    const buffers = ensureBuffers(buffersRef, detW, detH);
    const t1 = performance.now();
    let vjDet: Detection = null;
    try {
      const r = detectVanilla(imageData, buffers, scaleToFull, minPxRef.current, maxPxRef.current);
      vjDet = r.detection;
      s.lastComps = r.components;
      s.lastThr = r.threshold;
    } catch (e) {
      console.error("[lab] vanilla detector threw", e);
    }
    s.vj.push(performance.now() - t1);
    if (s.vj.length > 600) s.vj.shift();

    s.frames++;
    if (cvDet) { s.cvHits++; s.cvSizes.push(cvDet.size); if (s.cvSizes.length > 600) s.cvSizes.shift(); }
    if (vjDet) { s.vjHits++; s.vjSizes.push(vjDet.size); if (s.vjSizes.length > 600) s.vjSizes.shift(); }

    // Outcome breakdown — turns two independent hit rates into the actually
    // useful question: when one detector fails, does the other succeed?
    if (cvDet && vjDet) s.bothHit++;
    else if (cvDet) s.onlyCv++;
    else if (vjDet) s.onlyVj++;
    else s.neither++;

    if (cvDet && vjDet) {
      // Mean corner distance between the two detections (native px) — tells us
      // whether "both hit" also means "both agree on where the marker is".
      let d = 0;
      for (let i = 0; i < 4; i++) {
        d += Math.hypot(cvDet.corners[i].x - vjDet.corners[i].x, cvDet.corners[i].y - vjDet.corners[i].y);
      }
      s.agree.push(d / 4);
      if (s.agree.length > 600) s.agree.shift();
    }

    // Overlay: OpenCV in red, vanilla in cyan.
    const ov = overlayRef.current;
    if (ov) {
      if (ov.width !== video.videoWidth || ov.height !== video.videoHeight) {
        ov.width = video.videoWidth; ov.height = video.videoHeight;
      }
      const octx = ov.getContext("2d")!;
      octx.clearRect(0, 0, ov.width, ov.height);
      const drawQuad = (det: Detection, color: string, lw: number) => {
        if (!det) return;
        octx.strokeStyle = color;
        octx.lineWidth = lw;
        octx.beginPath();
        det.corners.forEach((p, i) => (i === 0 ? octx.moveTo(p.x, p.y) : octx.lineTo(p.x, p.y)));
        octx.closePath();
        octx.stroke();
      };
      drawQuad(cvDet, "#ff3b30", 10);
      drawQuad(vjDet, "#00e5ff", 4);
    }

    rafRef.current = requestAnimationFrame(loop);
  }, []);

  const start = async () => {
    try {
      setStatus("requesting camera…");
      // Probe at 640×480 — capabilities are reported identically regardless of
      // stream resolution, and a low-res probe negotiates far faster on low-end
      // Android (this is the fix src/lib/camera.ts already applies and the ts
      // pages have not yet adopted — see rankCamera there requesting 4096×4096).
      const probe = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 640 }, height: { ideal: 480 } },
      });
      const devices = await navigator.mediaDevices.enumerateDevices();
      const backs = devices.filter((d) => d.kind === "videoinput" && d.label.toLowerCase().includes("back"));
      probe.getTracks().forEach((t) => t.stop());

      const chosen = backs[0]?.deviceId;
      const stream = await navigator.mediaDevices.getUserMedia({
        video: chosen
          ? { deviceId: { exact: chosen }, width: { ideal: 3000 }, height: { ideal: 3000 } }
          : { facingMode: "environment", width: { ideal: 3000 }, height: { ideal: 3000 } },
      });

      const video = videoRef.current!;
      video.srcObject = stream;
      video.onloadedmetadata = async () => {
        await video.play().catch(() => {});
        const track = stream.getVideoTracks()[0];
        const caps = track.getCapabilities?.() as any;
        if (caps?.zoom) {
          const init = Math.min(4.8, caps.zoom.max ?? 1);
          await track.applyConstraints({ advanced: [{ zoom: init } as any] }).catch(() => {});
        }
        if (caps?.focusMode) {
          const modes: string[] = caps.focusMode;
          const mode = modes.includes("continuous") ? "continuous" : modes.includes("auto") ? "auto" : null;
          if (mode) await track.applyConstraints({ advanced: [{ focusMode: mode } as any] }).catch(() => {});
        }
        setVideoDimensions({ width: video.videoWidth, height: video.videoHeight });
        log(`camera ready ${video.videoWidth}×${video.videoHeight}`);
        setStatus(`running (${video.videoWidth}×${video.videoHeight})`);
        isRunning.current = true;
        setRunning(true);
        rafRef.current = requestAnimationFrame(loop);
      };
    } catch (e) {
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      log(`camera failed: ${msg}`);
      setStatus(`camera failed: ${msg}`);
    }
  };

  const stop = () => {
    isRunning.current = false;
    setRunning(false);
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    (videoRef.current?.srcObject as MediaStream | null)?.getTracks().forEach((t) => t.stop());
    setStatus("stopped");
  };

  useEffect(() => () => {
    isRunning.current = false;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
  }, []);

  const pct = (hits: number, frames: number) => (frames ? ((hits / frames) * 100).toFixed(1) : "—");
  const ms = (v: number) => (v ? v.toFixed(1) : "—");
  const speedup = stats && stats.vjMedian > 0 ? (stats.cvMedian / stats.vjMedian) : null;

  // Guide box — SAME formula as ts/all/page.tsx: guideDimen is the shorter
  // native-px side of the stream, guideSizePx maps idealPx into the 384px
  // on-screen video box (w-96 h-96 below). This is what actually shows how
  // small a 7mm marker is at a real scanning distance — without it there's no
  // visual reference and it's easy to end up holding the marker too close
  // (which is what filled ~75% of the frame in the first run).
  const guideDimen = videoDimensions ? Math.min(videoDimensions.width, videoDimensions.height) : 3000;
  const guideSizePx = (idealPx / guideDimen) * 384;

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="max-w-md mx-auto p-4">
        <div className="text-center mb-4">
          <h1 className="text-h1 font-bold text-black">TS Detection Lab</h1>
          <p className="text-body text-black mt-1">
            Both detectors run on the same frame. <span className="text-[#ff3b30] font-bold">Red</span> = OpenCV (current),{" "}
            <span className="text-[#00b8d4] font-bold">Cyan</span> = vanilla JS.
          </p>
        </div>

        <div className="relative w-fit mx-auto rounded-2xl overflow-hidden bg-black shadow-lg">
          <video ref={videoRef} className="w-96 h-96 object-cover" autoPlay playsInline muted />
          <canvas ref={overlayRef} className="absolute top-0 left-0 w-full h-full pointer-events-none" />
          {running && (
            <div className="absolute top-1/2 left-1/2 pointer-events-none z-10"
              style={{ width: `${guideSizePx}px`, height: `${guideSizePx}px`, transform: "translate(-50%,-50%)" }}>
              <div className="absolute top-0 left-0 w-6 h-6 border-t-4 border-l-4 border-[#1CE882] rounded-tl-md" />
              <div className="absolute top-0 right-0 w-6 h-6 border-t-4 border-r-4 border-[#1CE882] rounded-tr-md" />
              <div className="absolute bottom-0 left-0 w-6 h-6 border-b-4 border-l-4 border-[#1CE882] rounded-bl-md" />
              <div className="absolute bottom-0 right-0 w-6 h-6 border-b-4 border-r-4 border-[#1CE882] rounded-br-md" />
            </div>
          )}
        </div>

        <div className="flex gap-2 justify-center mt-4">
          {!running ? (
            <button onClick={start} disabled={!cvLoaded}
              className="px-8 py-3 bg-black text-white rounded-full text-btn font-medium disabled:opacity-40">
              {cvLoaded ? "Start" : "Loading OpenCV…"}
            </button>
          ) : (
            <button onClick={stop} className="px-8 py-3 bg-gray-700 text-white rounded-full text-btn font-medium">Stop</button>
          )}
          <button onClick={resetStats} className="px-6 py-3 border border-gray-400 text-black rounded-full text-btn font-medium">
            Reset stats
          </button>
        </div>

        <p className="text-ref text-gray-500 text-center mt-2">{status}</p>

        {/* Results */}
        <div className="bg-white rounded-2xl border border-gray-300 p-4 mt-4">
          <p className="text-body font-bold text-black mb-3">Detection benchmark</p>
          {!stats ? (
            <p className="text-ref text-gray-500">No samples yet — tap Start and aim at a marker.</p>
          ) : (
            <>
              <table className="w-full text-ref text-black">
                <thead>
                  <tr className="text-gray-500 text-left">
                    <th className="pb-1">Detector</th>
                    <th className="pb-1 text-right">median</th>
                    <th className="pb-1 text-right">p95</th>
                    <th className="pb-1 text-right">hit rate</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  <tr>
                    <td className="text-[#ff3b30] font-bold">OpenCV</td>
                    <td className="text-right">{ms(stats.cvMedian)}ms</td>
                    <td className="text-right">{ms(stats.cvP95)}ms</td>
                    <td className="text-right">{pct(stats.cvHits, stats.frames)}%</td>
                  </tr>
                  <tr>
                    <td className="text-[#00b8d4] font-bold">Vanilla</td>
                    <td className="text-right">{ms(stats.vjMedian)}ms</td>
                    <td className="text-right">{ms(stats.vjP95)}ms</td>
                    <td className="text-right">{pct(stats.vjHits, stats.frames)}%</td>
                  </tr>
                </tbody>
              </table>

              {speedup && (
                <p className="text-body font-bold text-black mt-3">
                  Vanilla is {speedup >= 1 ? `${speedup.toFixed(1)}× faster` : `${(1 / speedup).toFixed(1)}× slower`}
                  <span className="text-ref font-normal text-gray-500"> (median)</span>
                </p>
              )}

              {/* Agreement — the number that actually decides rollout. */}
              <div className="mt-3 pt-3 border-t border-gray-100">
                <p className="text-ref font-bold text-black mb-1">Agreement (of {stats.agreeCount} both-hit frames)</p>
                <div className="text-ref text-gray-600 font-mono space-y-0.5">
                  <p>median delta: {stats.agreeMedianPx.toFixed(1)}px · p95: {stats.agreeP95Px.toFixed(1)}px</p>
                  <p className={stats.agreeWithin20Pct >= 90 ? "text-green-700 font-bold" : "text-orange-600 font-bold"}>
                    within 20px: {stats.agreeWithin20Pct.toFixed(1)}%
                  </p>
                </div>
              </div>

              {/* Detected size — if this sits outside the min/max above, the
                  range is wrong for the test distance and the hit rates are
                  measuring the gate, not the detectors. */}
              <div className="mt-3 pt-3 border-t border-gray-100">
                <p className="text-ref font-bold text-black mb-1">Median detected size (native px)</p>
                <div className="text-ref text-gray-600 font-mono space-y-0.5">
                  {(() => {
                    const cvOut = stats.cvSizeMedian > 0 && (stats.cvSizeMedian < minPx || stats.cvSizeMedian > maxPx);
                    const vjOut = stats.vjSizeMedian > 0 && (stats.vjSizeMedian < minPx || stats.vjSizeMedian > maxPx);
                    return (
                      <>
                        <p>
                          <span className={cvOut ? "text-orange-600 font-bold" : ""}>opencv: {stats.cvSizeMedian ? stats.cvSizeMedian.toFixed(0) : "—"}{cvOut ? " ← out of range" : ""}</span>
                          {" · "}
                          <span className={vjOut ? "text-orange-600 font-bold" : ""}>vanilla: {stats.vjSizeMedian ? stats.vjSizeMedian.toFixed(0) : "—"}{vjOut ? " ← out of range" : ""}</span>
                        </p>
                        <p className="text-gray-600">
                          configured range: {minPx}–{maxPx}
                          {!cvOut && !vjOut && stats.cvSizeMedian > 0 && stats.vjSizeMedian > 0 ? " ✓ both in range" : ""}
                        </p>
                        {cvOut && !vjOut && (
                          <p className="text-orange-600">
                            opencv is sizing something larger than the marker — likely locking onto a different
                            object (a card edge, background boundary) rather than the marker&apos;s own border.
                          </p>
                        )}
                      </>
                    );
                  })()}
                </div>
              </div>

              {/* Outcome breakdown */}
              <div className="mt-3 pt-3 border-t border-gray-100">
                <p className="text-ref font-bold text-black mb-1">Per-frame outcome</p>
                <div className="text-ref text-gray-600 font-mono space-y-0.5">
                  <p>both hit: {stats.bothHit} · neither: {stats.neither}</p>
                  <p>only opencv: {stats.onlyCv} · only vanilla: {stats.onlyVj}</p>
                </div>
              </div>

              <div className="mt-3 pt-3 border-t border-gray-100 space-y-0.5 text-ref text-gray-600 font-mono">
                <p>frames sampled: {stats.frames}</p>
                <p>detection canvas: {stats.detW}×{stats.detH}</p>
                <p>last frame — opencv quads: {stats.lastQuads} · vanilla components: {stats.lastComponents} · otsu: {stats.lastThreshold}</p>
              </div>
              <p className="text-ref text-gray-500 mt-2">
                &ldquo;within 20px&rdquo; is the rollout gate: it should be ≥90%. Median/p95 are used instead of a
                mean because a few frames where one detector locks onto something else would otherwise hide
                the fact that the rest agreed closely.
              </p>
            </>
          )}
        </div>

        {/* Detection size range */}
        <div className="bg-white rounded-2xl border border-gray-300 p-4 mt-4">
          <p className="text-body font-bold text-black mb-2">Detection size range (native px)</p>
          <div className="flex gap-3">
            <label className="flex-1">
              <span className="text-ref text-gray-500 block mb-0.5">Min</span>
              <input type="number" value={minPx} onChange={(e) => setMinPx(Number(e.target.value) || 0)}
                className="w-full text-ref border border-gray-300 rounded px-2 py-1 text-black" />
            </label>
            <label className="flex-1">
              <span className="text-ref text-gray-500 block mb-0.5">Ideal (guide box)</span>
              <input type="number" value={idealPx} onChange={(e) => setIdealPx(Number(e.target.value) || 0)}
                className="w-full text-ref border border-gray-300 rounded px-2 py-1 text-black" />
            </label>
            <label className="flex-1">
              <span className="text-ref text-gray-500 block mb-0.5">Max</span>
              <input type="number" value={maxPx} onChange={(e) => setMaxPx(Number(e.target.value) || 0)}
                className="w-full text-ref border border-gray-300 rounded px-2 py-1 text-black" />
            </label>
          </div>
          <p className="text-ref text-gray-500 mt-2">
            The green guide box on the video is sized from &ldquo;Ideal&rdquo; — same formula ts/all uses. The
            marker is physically 7mm; at a real scanning distance it should look about that size in the box, not
            fill the frame.
          </p>
          <p className="text-ref text-gray-500 mt-2">
            Marker geometry source: {Object.keys(CM_MARKER_SIZE_MAP).length} letters (a–t) from constants/cm.
          </p>
        </div>

        {/* Failure-mode checklist — the cases where binarise+components differs
            from Canny, per the pre-implementation review. */}
        <div className="bg-white rounded-2xl border border-gray-300 p-4 mt-4">
          <p className="text-body font-bold text-black mb-2">Test these before rollout</p>
          <ul className="text-ref text-gray-700 space-y-1 list-disc pl-4">
            <li>Strong glare / side-lighting (global Otsu can pick a bad cutoff where Canny coped)</li>
            <li>Marker touching the frame edge (component truncated → wrong corners)</li>
            <li>Marker on a dark background (ring may merge into one giant component)</li>
            <li>Deliberate motion blur (ring can fragment into several components)</li>
            <li>Low-end Android specifically — sustained fps is the real open question</li>
          </ul>
        </div>

        <div className="bg-gray-900 rounded-2xl p-3 mt-4">
          <p className="text-ref font-bold text-yellow-400 mb-2">Logs</p>
          <textarea readOnly value={logs.join("\n")}
            className="w-full h-32 bg-gray-800 text-green-400 p-2 rounded font-mono text-[9px] resize-none" />
        </div>
      </div>
    </div>
  );
};

export default TSDetectionLab;
