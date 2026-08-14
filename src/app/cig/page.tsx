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

  const { addLog, logs } = useDebug();

  const [status, setStatus] = useState<"idle" | "capturing" | "error">("idle");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [zoomLevel, setZoomLevel] = useState(1);
  const [zoomRange, setZoomRange] = useState({ min: 1, max: 8 });
  const [torchOn, setTorchOn] = useState(false);
  const [torchSupported, setTorchSupported] = useState(false);
  const [liveStats, setLiveStats] = useState<string>("waiting for first frame…");

  const startCamera = async () => {
    setErrorMsg(null);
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
        animationFrameId.current = requestAnimationFrame(loop);
      };
    } catch (e) {
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      addLog(`[CIG] startCamera failed: ${msg}`);
      setErrorMsg('Could not open the camera. ' + msg);
      setStatus('error');
    }
  };

  const stopCamera = () => {
    isRunning.current = false;
    if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
    const stream = videoRef.current?.srcObject as MediaStream | null;
    stream?.getTracks().forEach((t) => t.stop());
    if (videoRef.current) videoRef.current.srcObject = null;
    activeTrackRef.current = null;
    setStatus('idle');
  };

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
    } else if (result.bestOuterCandidate) {
      drawQuad(result.bestOuterCandidate.outer, '#FFD400');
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
    return () => { if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current); };
  }, []);

  return (
    <div className="min-h-screen bg-white flex flex-col items-center gap-4 p-4">
      <h1 className="text-xl font-bold text-black">Cigarette Fingerprint — Detection POC</h1>
      <p className="text-sm text-gray-600 text-center max-w-md">
        Experimental only. Looking for a {OUTER_ASPECT_TARGET}:1 rectangle containing a nested square at ~{INNER_RATIO_TARGET.toFixed(2)}x the short side. No decode, no backend — this only tests whether the shape is detectable at all.
      </p>

      {/* video/canvas are ALWAYS mounted (not conditional on status) — startCamera
          needs videoRef.current to exist the moment it's called, before status
          has changed to 'capturing'. Conditionally rendering this on status was
          a real chicken-and-egg bug: the element didn't exist yet, so
          startCamera's `if (!video) return;` guard silently no-opped with no
          error and no log. Visibility is controlled with CSS instead. */}
      <div className="relative w-full max-w-sm mx-auto rounded-xl overflow-hidden bg-black shadow-lg">
        <video ref={videoRef} className="w-full aspect-square object-cover" autoPlay playsInline muted />
        <canvas ref={overlayRef} className="absolute top-0 left-0 w-full h-full pointer-events-none" />

        {status === 'idle' && (
          <div className="absolute inset-0 flex items-center justify-center">
            <button onClick={startCamera} className="px-8 py-3 bg-black text-white rounded-full font-medium">
              Start Camera
            </button>
          </div>
        )}

        {status === 'error' && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-center p-4 bg-black/80">
            <p className="text-red-400">{errorMsg}</p>
            <button onClick={startCamera} className="mt-2 px-6 py-2 bg-white text-black rounded-full">Retry</button>
          </div>
        )}
      </div>

      {status === 'capturing' && (
        <>
          <p className="text-sm font-mono text-black bg-gray-100 rounded-lg px-3 py-2 w-full max-w-sm text-center">
            {liveStats}
          </p>

          <div className="w-full max-w-sm flex flex-col gap-2">
            <div className="flex items-center gap-3">
              <span className="text-xs text-gray-500 w-10">Zoom</span>
              <input
                type="range"
                min={zoomRange.min} max={zoomRange.max} step={0.1}
                value={zoomLevel}
                onChange={(e) => handleZoomChange(Number(e.target.value))}
                className="flex-1 accent-blue-600"
              />
              <span className="text-xs font-mono text-gray-700 w-10 text-right">{zoomLevel.toFixed(1)}x</span>
            </div>
            {torchSupported && (
              <button onClick={handleTorchToggle} className="px-4 py-2 bg-gray-800 text-white rounded-full text-sm w-fit mx-auto">
                {torchOn ? 'Torch: ON' : 'Torch: OFF'}
              </button>
            )}
          </div>

          <button onClick={stopCamera} className="px-6 py-2 border border-gray-300 rounded-full text-black">
            Stop
          </button>
        </>
      )}

      <div className="w-full max-w-sm mt-4">
        <p className="text-xs font-bold text-gray-500 mb-1">Debug log</p>
        <div className="h-48 overflow-y-auto bg-black text-green-400 text-[10px] font-mono rounded-lg p-2 space-y-0.5">
          {logs.slice(-60).map((l, i) => <div key={i}>{l}</div>)}
        </div>
      </div>
    </div>
  );
}
