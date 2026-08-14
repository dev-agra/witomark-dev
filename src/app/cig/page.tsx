"use client";

// CIGARETTE-BUTT FINGERPRINT — DETECTION POC ONLY.
//
// Not a real product route: no backend call, no location, no capture/batch
// flow, no decode step. The proposed marker for this use case has NO encoded
// payload (unlike TS/CM's Reed-Solomon corner code) — it's a pure geometry
// fingerprint: a printed rectangle with LONG:SHORT side ratio 2:1, containing
// a smaller solid square whose side is ~1/3 of the rectangle's SHORT side.
// This page exists to answer one question: can a phone camera resolve and
// detect that shape at its real physical scale (3.6mm x 7.2mm) on a curved
// cigarette filter, at all — before any camera-tier calibration, false-
// positive tuning, or backend integration is worth investing in.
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
// connected-components pipeline (VanillaBuffers, ensureVanillaBuffers,
// otsuFromHistogram, the flood-fill + 4-corner extraction) — this is pure,
// marker-agnostic image processing, not TS-specific. What's DIFFERENT is the
// shape validation: TS looks for a near-square ring with a border-darkness
// probe and a 1/7–1/5 nested square; this looks for a 2:1 rectangle (no
// border-ring uniqueness probe yet — deferred until real samples show
// whether false-positives are even a problem at this scale) with a ~1/3
// nested square.
//
// All geometry constants below are FIRST-PASS GUESSES from the spec image
// alone — real sheet values and generation logic are still to come. They're
// written as named, generously-toleranced constants specifically so they're
// easy to retune once real printed samples exist.

import { useRef, useState, useEffect } from "react";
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

// Components smaller than this (in detection-canvas px) are ignored. NO real
// data behind this number yet — TS's equivalent (40px) was tuned for a marker
// that fills a much larger fraction of frame. This marker is ~20x smaller in
// AREA at the same physical framing, so this starts far lower and should be
// one of the first things retuned once real footage exists.
const MIN_COMPONENT_PX = 6;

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

function dist(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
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

// Diagnostics returned even when no full match is found — this is a tuning
// tool first, a detector second. The "closest miss" tells you whether you're
// near a match (fix the tolerance) or nowhere close (fix the camera/lighting).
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

  // 4. Outer-rectangle search — no absolute size/position gate (no guide
  // window, no min/max px range) since we don't have calibrated values yet.
  // No border-ring uniqueness probe either — that's TS's defence against
  // "this is actually a QR finder pattern", which may or may not even apply
  // here; deferred until real photos show whether false positives are a
  // problem at all.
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

// ─────────────────────────────────────────────────────────────────────────────

export default function CigarettePocPage() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayRef = useRef<HTMLCanvasElement>(null);
  const detectionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const detectionCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const vanillaBuffersRef = useRef<VanillaBuffers | null>(null);
  const animationFrameId = useRef<number | null>(null);
  const isRunning = useRef(false);
  const lastDetectAtRef = useRef(0);
  const detectTickRef = useRef(0);
  const activeTrackRef = useRef<MediaStreamTrack | null>(null);
  // Full-VIDEO-resolution (not detection-canvas-scaled) corners of the most
  // recent live match — captureAndExtract warps the CURRENT frame using
  // whatever was found on the last tick that had a match, since "Capture &
  // Extract" is a manual, user-timed action, not tied to a specific tick.
  const lastMatchCornersRef = useRef<{ tl: Point; tr: Point; br: Point; bl: Point } | null>(null);

  const { addLog, logs } = useDebug();

  const [status, setStatus] = useState<"idle" | "capturing" | "error">("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [zoomRange, setZoomRange] = useState({ min: 1, max: 8 });
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [liveStats, setLiveStats] = useState<string>("waiting for first frame…");
  // Same pattern as TS: true from the moment startCamera() is called until
  // onloadedmetadata resolves — guards the guide reticle from showing over a
  // black box during permission-prompt/negotiation.
  const [cameraInitialising, setCameraInitialising] = useState(true);
  const [hasLiveMatch, setHasLiveMatch] = useState(false);

  // ─── Extraction (grid read + BER against a pasted ground-truth stream) ────
  const [cvReady, setCvReady] = useState(false);
  const [selectedLetter, setSelectedLetter] = useState("t"); // only 't' is actually in use right now
  const [pastedBits, setPastedBits] = useState("");
  const [extracting, setExtracting] = useState(false);
  const [extractionResult, setExtractionResult] = useState<{
    ok: boolean; message: string; extractedBits?: string; ber?: number;
    mismatches?: number; comparedLength?: number; previewUrl?: string;
  } | null>(null);
  const extractionPreviewRef = useRef<HTMLCanvasElement>(null);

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
        setTorchSupported(!!caps?.torch);
        addLog(`[CIG] video ready (${video.videoWidth}x${video.videoHeight}), zoom cap=${JSON.stringify(caps?.zoom)}, torch=${!!caps?.torch}`);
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

  // Camera always on, per TS's pattern — no "Start Camera" gate. This page
  // exists purely to test detection, so get straight to it on load.
  useEffect(() => {
    startCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleZoomChange = (val: number) => {
    setZoomLevel(val);
    const track = activeTrackRef.current;
    if (!track) return;
    track.applyConstraints({ advanced: [{ zoom: val } as unknown as Record<string, unknown>] }).catch(() => {});
  };

  const handleTorchToggle = () => {
    const track = activeTrackRef.current;
    if (!track) return;
    const next = !torchOn;
    track.applyConstraints({ advanced: [{ torch: next } as unknown as Record<string, unknown>] })
      .then(() => setTorchOn(next))
      .catch((e) => addLog(`[CIG] torch toggle failed: ${e instanceof Error ? e.message : String(e)}`));
  };

  // Manual, one-shot: warp the CURRENT frame using the last live match's
  // corners, extract the noise-region bit grid, compare against the pasted
  // ground truth. Deliberately not automatic-on-first-match — grabbing
  // whatever frame happened to be live the instant a match first appears
  // risks capturing a transiently blurry frame; letting the user time the
  // press (once the green overlay looks stable) gives them control over
  // focus/lighting/hold-steadiness instead.
  const captureAndExtract = () => {
    const video = videoRef.current;
    const corners = lastMatchCornersRef.current;
    const cv = window.cv;
    if (!video || !corners || !cv?.Mat) {
      setExtractionResult({ ok: false, message: 'No live match to capture, or OpenCV not ready yet.' });
      return;
    }
    const setting = CIG_SETTINGS.find((s) => s.id === selectedLetter);
    if (!setting) return;
    setExtracting(true);
    addLog(`[CIG] extracting setting ${setting.id}: final=${setting.finalW}x${setting.finalH}, anchorRegion=${setting.anchorRegion}, noise=${setting.noiseW}x${setting.noiseH}, expected bits=${setting.cells}`);

    const frameCanvas = document.createElement('canvas');
    frameCanvas.width = video.videoWidth;
    frameCanvas.height = video.videoHeight;
    frameCanvas.getContext('2d')!.drawImage(video, 0, 0);

    const { tl, tr, br, bl } = corners;
    // Which quad edge is the SHORT (width) side vs the LONG (height) side —
    // the 2:1 aspect itself disambiguates this regardless of how the marker
    // happened to be rotated on screen. tl/tr/br/bl already trace the quad's
    // perimeter in a fixed winding order (see the Component corner-extraction
    // comment above), so this can only ever produce a correctly-handed warp
    // or its 180° rotation — never a mirror image. The 180° case is resolved
    // separately below via the anchor-band contrast test.
    const tlTrIsWidth = dist(tl, tr) < dist(tl, bl);
    // Warp to an integer multiple of the true grid size (not directly to
    // final_w x final_h) so cv.resize's AREA interpolation downsamples
    // properly — same reasoning as TS's applyPerspective + resize pattern.
    const SCALE = 8;
    const warpW = setting.finalW * SCALE, warpH = setting.finalH * SCALE;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- OpenCV.js Mat objects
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

      if (extractionPreviewRef.current) {
        extractionPreviewRef.current.width = setting.finalW;
        extractionPreviewRef.current.height = setting.finalH;
        cv.imshow(extractionPreviewRef.current, bin);
      }

      // Orientation: does the anchor square look like it's at the TOP or the
      // BOTTOM of this (still ambiguous) warp? Hard-gated per the advisor's
      // recommendation — a wrong 180° guess would shred every extracted bit
      // and look exactly like "bad print quality" instead of an orientation
      // bug, so an ambiguous read fails loudly instead of silently picking.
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

      const CONTRAST_MIN = 40;      // out of 255 — must look genuinely square-like
      const CONTRAST_RATIO_MIN = 1.5; // winner must clearly beat the loser
      const winnerIsTop = topContrast >= bottomContrast;
      const winner = winnerIsTop ? topContrast : bottomContrast;
      const loser = winnerIsTop ? bottomContrast : topContrast;
      if (winner < CONTRAST_MIN || winner / Math.max(loser, 1) < CONTRAST_RATIO_MIN) {
        addLog(`[CIG] extraction FAILED: orientation ambiguous (top=${topContrast.toFixed(1)}, bottom=${bottomContrast.toFixed(1)})`);
        setExtractionResult({ ok: false, message: `Orientation ambiguous (top contrast=${topContrast.toFixed(0)}, bottom contrast=${bottomContrast.toFixed(0)}). Recapture with the marker more clearly in frame.` });
        return;
      }
      const flip = !winnerIsTop;
      addLog(`[CIG] orientation: top=${topContrast.toFixed(1)} bottom=${bottomContrast.toFixed(1)} → ${flip ? 'flipping 180°' : 'no flip needed'}`);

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
          const v = bin.ucharAt(rawRow, rawCol);
          bits.push(v > 128 ? '1' : '0');
        }
      }
      const extractedBits = bits.join('');

      const ground = pastedBits.replace(/[^01]/g, '');
      if (!ground) {
        addLog(`[CIG] extracted ${extractedBits.length} bits, no ground-truth stream pasted — showing extraction only`);
        setExtractionResult({ ok: true, message: 'Extracted (no ground-truth pasted, so no BER).', extractedBits });
        return;
      }
      const comparedLength = Math.min(extractedBits.length, ground.length);
      let mismatches = 0;
      for (let i = 0; i < comparedLength; i++) if (extractedBits[i] !== ground[i]) mismatches++;
      const ber = (mismatches / comparedLength) * 100;
      const lengthWarning = extractedBits.length !== ground.length
        ? ` (LENGTH MISMATCH: extracted ${extractedBits.length}, pasted ${ground.length} — check the selected letter)`
        : '';
      addLog(`[CIG] BER=${ber.toFixed(2)}% (${mismatches}/${comparedLength} mismatched)${lengthWarning}`);
      setExtractionResult({
        ok: true,
        message: `BER ${ber.toFixed(2)}% (${mismatches}/${comparedLength} bits mismatched)${lengthWarning}`,
        extractedBits, ber, mismatches, comparedLength,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      addLog(`[CIG] extraction threw: ${msg}`);
      setExtractionResult({ ok: false, message: `Extraction failed: ${msg}` });
    } finally {
      [srcMat, srcPts, dstPts, M, warped, gray, small, bin].forEach((m) => { try { m?.delete(); } catch { /* already freed */ } });
      setExtracting(false);
    }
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

    // Overlay: full match in green, best outer-aspect candidate (no inner
    // match yet) in yellow — the yellow case is what tells you "getting
    // close, tune the inner-ratio tolerance" vs "nowhere close at all".
    if (overlayCanvas.width !== video.videoWidth || overlayCanvas.height !== video.videoHeight) {
      overlayCanvas.width = video.videoWidth;
      overlayCanvas.height = video.videoHeight;
    }
    const octx = overlayCanvas.getContext('2d')!;
    octx.clearRect(0, 0, overlayCanvas.width, overlayCanvas.height);
    const scaleUp = 1 / detScale;
    const drawQuad = (c: Component, color: string) => {
      octx.strokeStyle = color;
      octx.lineWidth = 3;
      octx.beginPath();
      octx.moveTo(c.tl.x * scaleUp, c.tl.y * scaleUp);
      octx.lineTo(c.tr.x * scaleUp, c.tr.y * scaleUp);
      octx.lineTo(c.br.x * scaleUp, c.br.y * scaleUp);
      octx.lineTo(c.bl.x * scaleUp, c.bl.y * scaleUp);
      octx.closePath();
      octx.stroke();
    };
    if (result.match) {
      drawQuad(result.match.outer, '#1CE882');
      drawQuad(result.match.inner, '#1CE882');
      // Stored in FULL VIDEO-resolution space (scaleUp, not detection-canvas
      // space) — captureAndExtract works against a fresh full-res capture of
      // the CURRENT frame, not the (smaller) detection canvas.
      const o = result.match.outer;
      lastMatchCornersRef.current = {
        tl: { x: o.tl.x * scaleUp, y: o.tl.y * scaleUp },
        tr: { x: o.tr.x * scaleUp, y: o.tr.y * scaleUp },
        br: { x: o.br.x * scaleUp, y: o.br.y * scaleUp },
        bl: { x: o.bl.x * scaleUp, y: o.bl.y * scaleUp },
      };
      setHasLiveMatch(true);
    } else if (result.bestOuterCandidate) {
      drawQuad(result.bestOuterCandidate.outer, '#FFD400');
      setHasLiveMatch(false);
    } else {
      setHasLiveMatch(false);
    }

    detectTickRef.current++;
    const statsLine = result.match
      ? `MATCH — outer aspect=${result.match.outerAspect.toFixed(2)} inner ratio=${result.match.innerRatio.toFixed(2)}`
      : `no match — components=${result.componentCount}, best outer aspect=${result.bestOuterCandidate?.aspect.toFixed(2) ?? '—'} (target ${OUTER_ASPECT_TARGET}), best inner ratio tried=${result.bestInnerRatioTried?.toFixed(2) ?? '—'} (target ${INNER_RATIO_TARGET.toFixed(2)})`;
    setLiveStats(statsLine);
    if (result.match || detectTickRef.current % 25 === 0) {
      addLog(`[CIG] ${statsLine}`);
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

        <div className="text-center mb-6 mt-4">
          <p className="text-body text-black px-4">
            Fit the marker in the green frame<br />and keep it in focus
          </p>
        </div>

        {/* video/canvas are ALWAYS mounted (not conditional on status) —
            startCamera needs videoRef.current to exist the moment it's
            called, before status has changed to 'capturing'. Conditionally
            rendering this on status was a real chicken-and-egg bug: the
            element didn't exist yet, so startCamera's `if (!video) return;`
            guard silently no-opped with no error and no log. Visibility is
            controlled with CSS instead — same reasoning as TS. */}
        <div className="relative w-fit mx-auto z-50 rounded-2xl overflow-hidden bg-black shadow-lg">
          <video ref={videoRef} className="w-96 h-96 object-cover" autoPlay playsInline muted />
          <canvas ref={overlayRef} className="absolute top-0 left-0 w-full h-full pointer-events-none z-20" />

          {status === 'error' && (
            <div className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-3 px-5 py-6 text-center bg-[#f2f2f2]">
              <p className="text-h2 font-bold text-black">Camera Not Accessible</p>
              <p className="text-body text-black">{errorMsg}</p>
              <button onClick={startCamera} className="mt-2 px-6 py-2 bg-black text-white rounded-full text-btn font-medium">Retry</button>
            </div>
          )}
          {status !== 'error' && cameraInitialising && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#f2f2f2]">
              <p className="text-gray-400 text-body">Initialising camera...</p>
            </div>
          )}
          {status === 'capturing' && !cameraInitialising && (
            <div className="absolute top-1/2 left-1/2 pointer-events-none z-10"
              style={{ width: `${guideWidthPx}px`, height: `${guideHeightPx}px`, transform: 'translate(-50%,-50%)' }}>
              <div className="absolute top-0 left-0 w-6 h-6 border-t-4 border-l-4 border-[#1CE882] rounded-tl-md" />
              <div className="absolute top-0 right-0 w-6 h-6 border-t-4 border-r-4 border-[#1CE882] rounded-tr-md" />
              <div className="absolute bottom-0 left-0 w-6 h-6 border-b-4 border-l-4 border-[#1CE882] rounded-bl-md" />
              <div className="absolute bottom-0 right-0 w-6 h-6 border-b-4 border-r-4 border-[#1CE882] rounded-br-md" />
            </div>
          )}
        </div>

        {status === 'capturing' && (
          <p className="text-ref font-mono text-black bg-gray-100 rounded-lg px-3 py-2 mt-3 text-center">
            {liveStats}
          </p>
        )}

        {zoomRange.max > zoomRange.min && status !== 'error' && (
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
            {torchSupported && (
              <button onClick={handleTorchToggle} className="mt-2 px-4 py-2 bg-gray-800 text-white rounded-full text-ref font-medium block mx-auto">
                {torchOn ? 'Torch: ON' : 'Torch: OFF'}
              </button>
            )}
          </div>
        )}

        {/* Debug panel — no isDebug gate; this whole page IS the debug tool,
            so hiding it behind TS's usual 5-tap+password unlock would just
            be friction for zero benefit here. */}
        <div className="mt-6 space-y-4 border-t-2 border-dashed border-gray-400 pt-4">
          <p className="text-xs font-bold text-black uppercase tracking-widest text-center">
            Debug panel
          </p>

          <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200 space-y-1">
            <p className="text-xs font-medium text-black">Status: <span className="font-mono">{status}</span></p>
            <p className="text-xs font-medium text-black">Target shape: {OUTER_ASPECT_TARGET}:1 rectangle, inner square ≈ {INNER_RATIO_TARGET.toFixed(2)}× short side</p>
            <p className="text-xs font-medium text-black">OpenCV: <span className="font-mono">{cvReady ? 'ready' : 'loading…'}</span></p>
            {status === 'error' && errorMsg && (
              <p className="text-xs font-medium text-red-600">Error detail: {errorMsg}</p>
            )}
          </div>

          {/* Extraction — letter selector + pasted ground-truth stream +
              manual capture, per the colleague's request: select the grid
              size letter, paste the binary stream the backend's generation
              app exposes (via its new copy button) for that letter, then
              extract the actual grid from a captured frame and compare
              against it to get a real BER number on printed material. */}
          <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200 space-y-2">
            <p className="text-xs font-bold text-black">Extraction (BER against pasted ground truth)</p>
            <label className="flex items-center gap-2">
              <span className="text-[10px] text-gray-500 w-16 shrink-0">Setting</span>
              <select
                value={selectedLetter}
                onChange={(e) => setSelectedLetter(e.target.value)}
                className="flex-1 text-xs border border-gray-300 rounded px-2 py-1 text-black"
              >
                {CIG_SETTINGS.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.id} — {s.finalW}×{s.finalH}px, {s.reps} copies, {s.cells} bits{s.id === 't' ? ' (in use now)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-[10px] text-gray-500 block mb-0.5">
                Ground-truth binary stream (paste from the generation app&apos;s copy button)
              </span>
              <textarea
                value={pastedBits}
                onChange={(e) => setPastedBits(e.target.value)}
                placeholder="0110101..."
                className="w-full h-16 text-[10px] font-mono border border-gray-300 rounded px-2 py-1 text-black resize-none"
              />
            </label>
            <button
              onClick={captureAndExtract}
              disabled={!hasLiveMatch || !cvReady || extracting}
              className="w-full px-4 py-2 bg-black text-white rounded-full text-xs font-medium disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {extracting ? 'Extracting…' : !cvReady ? 'Waiting for OpenCV…' : !hasLiveMatch ? 'Waiting for a live match…' : 'Capture & Extract'}
            </button>
            {extractionResult && (
              <div className={`rounded-lg p-2 text-xs font-medium ${
                !extractionResult.ok ? 'bg-red-50 text-red-700'
                  : extractionResult.ber !== undefined ? 'bg-green-50 text-green-800'
                  : 'bg-blue-50 text-blue-800'
              }`}>
                {extractionResult.message}
              </div>
            )}
            <div>
              <span className="text-[10px] text-gray-500 block mb-1">
                Extracted grid preview (thresholded, full frame incl. border + anchor)
              </span>
              <canvas ref={extractionPreviewRef} className="w-full border border-gray-200 rounded" style={{ imageRendering: 'pixelated' }} />
            </div>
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
