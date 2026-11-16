"use client";
// AZTEC-STYLE SQUARE BULLSEYE MARKER — decoder UI.
//
// Two capture paths: upload an image file, or scan live with the camera.
//
// Live scan (SQR-style):
//   1. keep scanning for the marker (our bullseye detector, with the registration fallback);
//   2. check the marker's pixel size and show a guide message (move closer / move back / centre it);
//   3. capture a native-resolution crop of the marker when it is 340-500 px;
//   4. align the crop to the clean marker at 320 px (perspective-aware), read the watermark at 160 px;
//   5. stop at the first frame whose BER is at or below the threshold, otherwise after 20 scored frames.
// Frames are processed by a pool of workers while the next ones are being captured, and their results are
// consumed in capture order, so the scan is as fast as the device allows. See README.md for the full spec.

import React, { useRef, useState, useCallback, useEffect } from "react";
import Link from "next/link";
import { RotateCcw, Upload, Camera, Download } from "lucide-react";
import { type DecodeDebugInfo, type AlignedGeometry, type Roi } from "@/lib/aztec/aztec-detector";
import { decodeWithFallbacks, type DecodeOptions } from "@/lib/aztec/decode";
import { S as MARKER_S } from "@/lib/aztec/aztec-marker";
import { planHiresCrop, planFrameCrop, HIRES_EVERY_N_TICKS, type CropPlan } from "@/lib/aztec/hires-crop";
import { ALIGN_PX, warpChannels } from "@/lib/aztec/wm-align";
import { WmPool } from "@/lib/aztec/wm-pool";
import { SHEET_PAIRS, formatPair, parseVariantId } from "@/lib/aztec/wm-variant";
import { buildFramesZip, framesZipName, downloadBlob } from "@/lib/aztec/frame-zip";
import { buildSessionWorkbook, downloadXlsx, sessionFilename, type SessionRecord } from "@/lib/aztec/scan-session";
import { DEFAULT_WM_PAIR, samePair, type CoeffPair } from "@/lib/aztec/watermark";
import { WM_BER_THRESHOLD, WM_MAX_FRAMES, WM_SCAN_TIMEOUT_MS, firstBelow, bestBer, type ScoredFrame } from "@/lib/aztec/wm-scoring";
import { WmDebugPanel } from "./WmDebugPanel";
import { selectCamera, zoomReachable, feedReached, DeviceUnsupportedError, FEED_PX, type CameraTier } from "@/lib/aztec/camera-tiers";
import { evaluateSize, markerSidePx, SIZE_MIN_PX, SIZE_IDEAL_PX, SIZE_MAX_PX, type SizeState } from "@/lib/aztec/scan-gates";

/**
 * Production mode (the /aztec flow). With `hooks` the component is just the camera scan: it starts the camera on
 * mount, hands the first decoded ID to `resolveMarker` (the Details API call) before any frame is scored, scores
 * frames with the pair and threshold that call returns, and reports the end of the scan. The page owns every
 * screen around it. Without `hooks` it is the engineering decoder (upload, debug panel, sessions).
 */
export interface AztecScanHooks {
  /** Called once per scan with the first marker read. Null = the page already showed why the marker is refused. */
  resolveMarker: (id: string) => Promise<{ pair: CoeffPair; threshold: number } | null>;
  /** The scan ended with at least one scored frame (best frame within threshold, or all frames read). */
  onComplete: (r: { id: string; frames: ScoredFrame[] }) => void;
  /** The scan ended with nothing to send: no frame scored in time, camera failure, or the user cancelled. */
  onAbort: (reason: "no_frames" | "camera" | "cancel", detail?: string) => void;
}

function grayscaleFromImageData(data: ImageData): Uint8ClampedArray {
  const { data: d, width, height } = data;
  const g = new Uint8ClampedArray(width * height);
  for (let i = 0, o = 0; i < g.length; i++, o += 4) {
    g[i] = (d[o] * 77 + d[o + 1] * 150 + d[o + 2] * 29) >> 8;
  }
  return g;
}

function grayscaleToCanvas(gray: Uint8ClampedArray, w: number, h: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext("2d")!;
  const imgData = ctx.createImageData(w, h);
  for (let i = 0, o = 0; i < gray.length; i++, o += 4) {
    imgData.data[o] = imgData.data[o + 1] = imgData.data[o + 2] = gray[i];
    imgData.data[o + 3] = 255;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

// Coverage: exactly the marker's own native width — a tight crop with no
// surrounding context. Any padding that still shows up is the visible symptom
// of the geometry estimate (scale/center) being imprecise for that capture.
const ALIGN_COVERAGE = MARKER_S;

// Draws SOURCE (the full captured frame, as a canvas) de-rotated, scaled,
// and centered on the marker into DEST at OUT x OUT — a geometric alignment
// (undoing the detected rotation+scale+position), not a naive axis-aligned
// bounding-box crop. extractGrid maps a native marker-space offset (ddx,ddy)
// to a source pixel via (x,y) = (cx,cy) + scale*Rot(rotation)*(ddx,ddy);
// this is that mapping inverted and expressed as a canvas transform.
function drawAligned(
  dest: CanvasRenderingContext2D,
  source: HTMLCanvasElement,
  outSize: number,
  geo: AlignedGeometry
) {
  dest.save();
  dest.fillStyle = "#ffffff";
  dest.fillRect(0, 0, outSize, outSize);
  const A = outSize / (ALIGN_COVERAGE * geo.scale);
  const cosNeg = Math.cos(-geo.rotationRad), sinNeg = Math.sin(-geo.rotationRad);
  const rcx = cosNeg * geo.cx - sinNeg * geo.cy;
  const rcy = sinNeg * geo.cx + cosNeg * geo.cy;
  const Bx = outSize / 2 - A * rcx, By = outSize / 2 - A * rcy;
  dest.translate(Bx, By);
  dest.rotate(-geo.rotationRad);
  dest.scale(A, A);
  dest.drawImage(source, 0, 0);
  dest.restore();
}

// The two ALIGNED debug images (de-rotated + cropped) for the "Analyse" panel shown after a decode attempt —
// uses successGeometry when a decode succeeded, falling back to bestGeometry on failure.
function buildAlignedCrops(
  sourceCanvas: HTMLCanvasElement,
  gray: Uint8ClampedArray,
  geo: AlignedGeometry
): { originalUrl: string; grayUrl: string } {
  const OUT = 220;
  const grayCanvasFull = grayscaleToCanvas(gray, sourceCanvas.width, sourceCanvas.height);

  const origOut = document.createElement("canvas");
  origOut.width = OUT; origOut.height = OUT;
  drawAligned(origOut.getContext("2d")!, sourceCanvas, OUT, geo);

  const grayOut = document.createElement("canvas");
  grayOut.width = OUT; grayOut.height = OUT;
  drawAligned(grayOut.getContext("2d")!, grayCanvasFull, OUT, geo);

  return { originalUrl: origOut.toDataURL(), grayUrl: grayOut.toDataURL() };
}

type Mode = "idle" | "upload" | "camera";
type Crops = { originalUrl: string; grayUrl: string };

const DISPLAY_BOX = 320; // the camera view is 320 CSS px square (object-cover)
const ZONE_FRACTION = 1 / 3; // the marker's centre must be inside the middle third of the frame (SQR)

export function AztecDecoder({ hooks }: { hooks?: AztecScanHooks }) {
  const hooksRef = useRef(hooks);
  hooksRef.current = hooks;
  const markerGateRef = useRef<"idle" | "pending" | "ok" | "rejected">("idle"); // production: the Details call for the locked ID
  const startSeqRef = useRef(0); // a start that is no longer current (stopped, or restarted) must not touch the camera
  const [seed, setSeed] = useState("aztec-seed-v1");
  const [mode, setMode] = useState<Mode>("idle");
  const [result, setResult] = useState<DecodeDebugInfo | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  // Zoom — range comes from the track's own capabilities, so the slider only appears on devices that
  // support optical/digital zoom. Manual only: the camera never zooms by itself.
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number; step: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [debugCrops, setDebugCrops] = useState<Crops | null>(null);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  // green guide box: the on-screen footprint of a marker at the ideal size (SIZE_IDEAL_PX), in CSS px
  const [guidePx, setGuidePx] = useState<number | null>(null);
  const guidePxRef = useRef<number | null>(null);
  const [sizeReadout, setSizeReadout] = useState<{ text: string; ok: boolean } | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const workCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement | null>(null); // hi-res decode crop (kept intact until its debug crops are drawn)
  const frameCanvasRef = useRef<HTMLCanvasElement | null>(null); // native crop sent to the workers
  const streamRef = useRef<MediaStream | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const rafRef = useRef<number | null>(null);
  const livePreviewCanvasRef = useRef<HTMLCanvasElement>(null);
  const [hasLivePreview, setHasLivePreview] = useState(false);
  const zoomLimitsRef = useRef<{ min: number; max: number; step: number } | null>(null);
  const cameraNoteRef = useRef("");
  const hiresEligibleTicksRef = useRef(0);
  const regTickRef = useRef(0);
  const showDebugRef = useRef(false);
  const desiredFocusModeRef = useRef<string | null>(null);
  const zoomLatestRef = useRef<number | null>(null);

  // ── watermark scan state ──
  const [wmFrames, setWmFrames] = useState<ScoredFrame[]>([]);
  const [wmScanning, setWmScanning] = useState(false);
  const [wmPair, setWmPair] = useState<CoeffPair>(DEFAULT_WM_PAIR);
  const [wmThreshold, setWmThreshold] = useState(WM_BER_THRESHOLD);
  const [wmNote, setWmNote] = useState<string | null>(null);
  const wmPairRef = useRef<CoeffPair>(DEFAULT_WM_PAIR);
  const pairOverrideRef = useRef(false); // the user picked a pair in the dropdown: it wins over the marker ID's own pair
  /** The pair to read a marker with: the one named in a test-sheet ID (S200P2112-B -> (2,1)/(1,2)), unless the user
   *  picked one; any other ID uses the dropdown's pair. */
  const pairForId = useCallback((id: string): CoeffPair => {
    if (!pairOverrideRef.current) {
      const v = parseVariantId(id);
      if (v && !samePair(v.pair, wmPairRef.current)) { wmPairRef.current = v.pair; setWmPair(v.pair); }
    }
    return wmPairRef.current;
  }, []);
  const wmThresholdRef = useRef(WM_BER_THRESHOLD);
  const poolRef = useRef<WmPool | null>(null);
  const scoredRef = useRef<ScoredFrame[]>([]);
  const alignedRef = useRef(new Map<number, Uint8ClampedArray>()); // 320 x 320 gray per scored frame, for re-reading with another pair
  const colorRef = useRef(new Map<number, { rgba: Uint8ClampedArray; w: number; h: number }>()); // aligned colour, for the zip
  const pendingCropRef = useRef(new Map<number, { rgba: Uint8ClampedArray; w: number; h: number }>());
  const readyRef = useRef(new Map<number, import("@/lib/aztec/wm-job").WmResult>());
  const seqRef = useRef(0);
  const nextSeqRef = useRef(0);
  const inflightRef = useRef(0);
  const skippedRef = useRef(0);
  const stoppedRef = useRef(true);
  const lockedIdRef = useRef<string | null>(null);
  const firstResultRef = useRef(false);
  const lastVideoTimeRef = useRef(-1);
  const scanGenRef = useRef(0);
  const stopReasonRef = useRef("");
  const [downloading, setDownloading] = useState(false);

  // "Decode in Session": decoded markers + their BERs are collected here and exported to .xlsx on End session.
  // A session always reads all WM_MAX_FRAMES frames (study mode) and records where the threshold was first met.
  const [sessionOn, setSessionOn] = useState(false);
  const sessionOnRef = useRef(false);
  const [sessionRecords, setSessionRecords] = useState<SessionRecord[]>([]);
  const [encStrength, setEncStrength] = useState("");
  const [encPair, setEncPair] = useState("unknown");
  const [encNotes, setEncNotes] = useState("");
  const [sessionMsg, setSessionMsg] = useState<string | null>(null);
  useEffect(() => { sessionOnRef.current = sessionOn; }, [sessionOn]);
  useEffect(() => { wmThresholdRef.current = wmThreshold; }, [wmThreshold]);
  useEffect(() => {
    try {
      const raw = localStorage.getItem("wm-session-v1");
      if (raw) { const o = JSON.parse(raw) as { on: boolean; records: SessionRecord[] }; setSessionOn(!!o.on); setSessionRecords(o.records ?? []); }
    } catch { /* no storage: the session lives in memory only */ }
  }, []);
  useEffect(() => {
    try { localStorage.setItem("wm-session-v1", JSON.stringify({ on: sessionOn, records: sessionRecords })); } catch { /* ignore */ }
  }, [sessionOn, sessionRecords]);
  // a marker from the test sheet names its own strength and pair; anything else starts blank
  useEffect(() => {
    const v = result?.status === "DECODE_OK" && result.id ? parseVariantId(result.id) : null;
    setEncStrength(v ? String(v.strength) : "");
    setEncPair(v ? formatPair(v.pair) : "unknown");
    setEncNotes("");
    if (result) setSessionMsg(null);
  }, [result]);

  const applyDesiredConstraints = useCallback((track: MediaStreamTrack, zoomOverride?: number) => {
    // zoom and focusMode must always travel in ONE applyConstraints call: `advanced` replaces the track's stored
    // constraint set, so sending one alone leaves the other out and a camera session reset restores to 1x.
    const set: Record<string, unknown> = {};
    const z = zoomOverride ?? zoomLatestRef.current;
    if (z !== null && z !== undefined) set.zoom = z;
    if (desiredFocusModeRef.current) set.focusMode = desiredFocusModeRef.current;
    if (Object.keys(set).length === 0) return Promise.resolve();
    return track.applyConstraints({ advanced: [set as never] });
  }, []);

  // After a suspend/resume the browser can keep reporting the old zoom while the hardware is back at 1x, and
  // re-sending the SAME value can be dropped as a no-op. Nudge to a different value first, then apply the
  // target; retry because the pipeline's own restart can land after our first attempt and clobber it.
  const reassertZoom = useCallback(() => {
    const track = trackRef.current;
    const target = zoomLatestRef.current;
    if (!track || target === null) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const zc = (track.getCapabilities?.() as any)?.zoom;
    if (!zc || !(zc.max > zc.min)) return;
    const step = typeof zc.step === "number" && zc.step > 0 ? zc.step : 0.1;
    const nudge = target - step >= zc.min ? target - step : Math.min(target + step, zc.max);
    let attempt = 0;
    const tryApply = async () => {
      attempt++;
      try {
        if (nudge !== target) await applyDesiredConstraints(track, nudge);
        await applyDesiredConstraints(track, target);
      } catch { /* retried below */ }
      if (attempt < 3 && trackRef.current === track) setTimeout(tryApply, 500);
    };
    tryApply();
  }, [applyDesiredConstraints]);

  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") reassertZoom(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [reassertZoom]);

  const applyZoom = useCallback((value: number) => {
    zoomLatestRef.current = value;
    setZoom(value);
    const track = trackRef.current;
    if (track) applyDesiredConstraints(track, value).catch(() => {});
  }, [applyDesiredConstraints]);

  // Uploads always get the registration fallback; the live loop passes a throttled, time-boxed variant.
  const runDecodeOnCanvas = useCallback((canvas: HTMLCanvasElement, roi: Roi | null = null, buildCrops = true, decodeOpts: DecodeOptions = { registration: true }) => {
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const gray = grayscaleFromImageData(imgData);
    const res = decodeWithFallbacks(gray, canvas.width, seed, roi, decodeOpts);
    // Prefer the geometry actually used for a successful decode; fall back to the best candidate's own
    // best-effort geometry on failure, so there's still something to show.
    const geo = res.successGeometry ?? res.bestGeometry;
    const crops = geo && buildCrops ? buildAlignedCrops(canvas, gray, geo) : null;
    return { result: res, crops, geo, canvas, gray };
  }, [seed]);

  const newPool = () => new WmPool(Math.min(3, Math.max(2, (navigator.hardwareConcurrency || 4) - 1)));

  const clearScan = useCallback(() => {
    scanGenRef.current++;
    stoppedRef.current = true;
    pairOverrideRef.current = false;
    poolRef.current?.terminate();
    poolRef.current = null;
    scoredRef.current = [];
    alignedRef.current.clear();
    colorRef.current.clear();
    pendingCropRef.current.clear();
    readyRef.current.clear();
    seqRef.current = 0; nextSeqRef.current = 0; inflightRef.current = 0; skippedRef.current = 0;
    lockedIdRef.current = null;
    markerGateRef.current = "idle";
    firstResultRef.current = false;
    lastVideoTimeRef.current = -1;
    stopReasonRef.current = "";
    setWmFrames([]);
    setWmScanning(false);
    setWmNote(null);
  }, []);

  // ── Upload path ──
  const handleFile = useCallback((file: File) => {
    clearScan();
    setMode("upload");
    setResult(null);
    setDebugCrops(null);
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      // Decode at a reasonable working resolution — large uploaded photos are downscaled for speed.
      const maxSide = 900;
      const k = Math.min(1, maxSide / Math.max(img.width, img.height));
      canvas.width = Math.round(img.width * k);
      canvas.height = Math.round(img.height * k);
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const out = runDecodeOnCanvas(canvas);
      setResult(out?.result ?? null);
      setDebugCrops(out?.crops ?? null);
      const r = out?.result;
      const geo = r?.successGeometry;
      if (!out || !r || r.status !== "DECODE_OK" || !geo || !r.id) return;
      // The watermark needs the photo's own pixels, not the 900 px detection copy; a still image has no size band
      // (the marker only needs to be at least 160 px), and one frame is scored.
      const gen = scanGenRef.current;
      setWmScanning(true);
      setTimeout(() => {
        const kf = Math.min(1, 4000 / Math.max(img.width, img.height));
        const fc = document.createElement("canvas");
        fc.width = Math.round(img.width * kf); fc.height = Math.round(img.height * kf);
        const fctx = fc.getContext("2d", { willReadFrequently: true })!;
        fctx.drawImage(img, 0, 0, fc.width, fc.height);
        const sc = fc.width / canvas.width;
        const side = markerSidePx(geo.scale * sc);
        if (side < 160) {
          setWmScanning(false);
          setWmNote(`The marker is only ${Math.round(side)} px wide in this image; at least 160 px is needed to read the watermark.`);
          return;
        }
        const plan = planFrameCrop(geo.cx * sc, geo.cy * sc, geo.scale * sc, fc.width, fc.height);
        if (!plan) { setWmScanning(false); setWmNote("The marker is too close to the image edge to read."); return; }
        const shot = fctx.getImageData(plan.sx, plan.sy, plan.sw, plan.sh);
        const pose = { cx: geo.cx * sc - plan.sx, cy: geo.cy * sc - plan.sy, scale: geo.scale * sc, rotationRad: geo.rotationRad };
        const pool = newPool();
        poolRef.current = pool;
        pool.run({ kind: "frame", gray: grayscaleFromImageData(shot), w: plan.sw, pose, id: r.id!, seed, pair: pairForId(r.id!) }).then((res) => {
          pool.terminate();
          if (gen !== scanGenRef.current) return;
          setWmScanning(false);
          if (!res.ok || res.ber === null || !res.aligned) { setWmNote(`The marker could not be aligned (${res.reason ?? "no result"}).`); return; }
          scoredRef.current = [{ index: 0, rho: res.rho, ber: res.ber, ms: res.ms, init: res.init ?? "" }];
          alignedRef.current.set(0, res.aligned);
          if (res.H) colorRef.current.set(0, { rgba: warpChannels(shot.data, plan.sw, plan.sh, 4, res.H, ALIGN_PX), w: ALIGN_PX, h: ALIGN_PX });
          setWmFrames([...scoredRef.current]);
          stopReasonRef.current = "single image";
          setWmNote(`Image read once: BER ${res.ber.toFixed(1)}%.`);
        });
      }, 30);
    };
    img.src = url;
  }, [runDecodeOnCanvas, seed, clearScan, pairForId]);

  // Re-read every stored frame with a new coefficient pair (no new alignment).
  const rescore = useCallback((pair: CoeffPair) => {
    pairOverrideRef.current = true;
    wmPairRef.current = pair;
    setWmPair(pair);
    const id = result?.id;
    if (!id) return;
    const pool = newPool();
    const jobs = [...alignedRef.current.entries()].map(([idx, aligned]) =>
      pool.run({ kind: "reread", aligned, id, pair }).then((r) => {
        if (r.ber === null) return;
        setWmFrames((fs) => fs.map((f) => (f.index === idx ? { ...f, ber: r.ber as number } : f)));
      }));
    void Promise.all(jobs).then(() => pool.terminate());
  }, [result]);

  const onFileInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) handleFile(file);
  };

  // ── Camera path ──
  const stopCamera = useCallback(() => {
    startSeqRef.current++;
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    trackRef.current = null;
    setZoomRange(null);
    setScanning(false);
    setHasLivePreview(false);
    setLiveStatus(null);
    setSizeReadout(null);
  }, []);

  /** End the scan: stop the camera and the workers, and say why. */
  const finishScan = useCallback((reason: string, note: string, notify = true) => {
    if (stoppedRef.current) return;
    stoppedRef.current = true;
    stopReasonRef.current = reason;
    poolRef.current?.terminate();
    poolRef.current = null;
    stopCamera();
    setWmScanning(false);
    setWmNote(note);
    const h = hooksRef.current;
    if (h && notify) {
      const id = lockedIdRef.current;
      if (id && scoredRef.current.length > 0) h.onComplete({ id, frames: scoredRef.current });
      else h.onAbort("no_frames");
    }
  }, [stopCamera]);

  const startCamera = useCallback(async () => {
    clearScan();
    const startId = ++startSeqRef.current;
    const stale = () => startId !== startSeqRef.current;
    setMode("camera");
    setResult(null);
    setDebugCrops(null);
    setCameraError(null);
    try {
      const openStream = (deviceId?: string, feedPx = FEED_PX) => navigator.mediaDevices.getUserMedia({
        video: deviceId
          ? { deviceId: { exact: deviceId }, width: { ideal: feedPx }, height: { ideal: feedPx } }
          : { facingMode: "environment", width: { ideal: feedPx }, height: { ideal: feedPx } },
      });
      // Permission first (labels are only available after it), then the camera tier from the focus-distance bands.
      // No band, or a feed/zoom the camera can't reach, is a hard "Device not supported" (DeviceUnsupportedError).
      let stream = await openStream();
      if (stale()) { stream.getTracks().forEach((t) => t.stop()); return; }
      cameraNoteRef.current = "";
      const all = await navigator.mediaDevices.enumerateDevices();
      // Back-facing cameras only (a label containing "back"); none means the device is not supported.
      const candidates = all.filter((d) => d.kind === "videoinput" && d.label.toLowerCase().includes("back"));
      stream.getTracks().forEach((t) => t.stop());
      const sel = candidates.length > 0 ? await selectCamera(candidates, (m) => console.log(m)) : null;
      if (stale()) return;
      if (!sel) throw new DeviceUnsupportedError(candidates.length > 0 ? "no camera with a usable focus distance" : "no back camera");
      const tier: CameraTier = sel.tier;
      cameraNoteRef.current = `${sel.cap.label || "cam"} f${sel.cap.focusMin} band${sel.tier.band}`;
      stream = await openStream(sel.cap.deviceId, tier.feedPx);
      if (stale()) { stream.getTracks().forEach((t) => t.stop()); return; }
      streamRef.current = stream;
      const video = videoRef.current!;
      video.srcObject = stream;
      await video.play();
      if (stale()) return;
      // the guide box is the on-screen footprint of a marker at the ideal size: size it from the real video, before it is shown
      const gp0 = video.videoWidth && video.videoHeight ? (SIZE_IDEAL_PX * DISPLAY_BOX) / Math.min(video.videoWidth, video.videoHeight) : null;
      guidePxRef.current = gp0;
      setGuidePx(gp0);
      setScanning(true);

      const track = stream.getVideoTracks()[0];
      trackRef.current = track;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const caps = track.getCapabilities?.() as any;
      const tierZoom = tier.zoom;
      const settings = track.getSettings();
      const negotiated = Math.min(settings.width ?? 0, settings.height ?? 0);
      if (!feedReached(negotiated, tier.feedPx)) throw new DeviceUnsupportedError(`camera feed ${negotiated}px, need ${tier.feedPx}px`);
      if (!zoomReachable(tierZoom, typeof caps?.zoom?.max === "number" ? caps.zoom.max : null)) {
        throw new DeviceUnsupportedError(`zoom ${tierZoom}x not available`);
      }
      let initialZoom: number | null = null;
      if (caps?.zoom) {
        const min = typeof caps.zoom.min === "number" ? caps.zoom.min : 1;
        const max = typeof caps.zoom.max === "number" ? caps.zoom.max : 1;
        const step = typeof caps.zoom.step === "number" && caps.zoom.step > 0 ? caps.zoom.step : 0.1;
        setZoomRange(max > min ? { min, max, step } : null);
        zoomLimitsRef.current = max > min ? { min, max, step } : null;
        initialZoom = tierZoom;
        setZoom(initialZoom ?? min);
      } else {
        setZoomRange(null);
        zoomLimitsRef.current = null;
      }
      // Continuous/auto focus: a phone camera's default focus can sit anywhere until something asks it to refocus.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const focusModes: string[] = (caps as any)?.focusMode ?? [];
      desiredFocusModeRef.current = focusModes.includes("continuous") ? "continuous" : focusModes.includes("auto") ? "auto" : null;
      zoomLatestRef.current = initialZoom; // tier starting zoom; null = leave the camera at its default
      await applyDesiredConstraints(track).catch(() => {});
      track.onunmute = () => reassertZoom();

      if (!workCanvasRef.current) workCanvasRef.current = document.createElement("canvas");
      if (!cropCanvasRef.current) cropCanvasRef.current = document.createElement("canvas");
      if (!frameCanvasRef.current) frameCanvasRef.current = document.createElement("canvas");
      hiresEligibleTicksRef.current = 0;
      regTickRef.current = 0;
      showDebugRef.current = new URLSearchParams(window.location.search).has("debug");
      const gen = ++scanGenRef.current;
      stoppedRef.current = false;
      const pool = newPool();
      poolRef.current = pool;
      setWmScanning(true);
      const scanStart = performance.now();
      const maxInflight = pool.size * 2;

      // Results can come back out of order from the pool; they are consumed in capture order, like SQR's one-at-a-time scan.
      const consume = (res: import("@/lib/aztec/wm-job").WmResult, crop: { rgba: Uint8ClampedArray; w: number; h: number } | undefined) => {
        if (stoppedRef.current || gen !== scanGenRef.current) return;
        if (!res.ok || res.ber === null || !res.aligned) { skippedRef.current++; return; } // did not align (rho < 0.5): not scored
        const idx = scoredRef.current.length;
        const frame: ScoredFrame = { index: idx, rho: res.rho, ber: res.ber, ms: res.ms, init: res.init ?? "" };
        scoredRef.current = [...scoredRef.current, frame];
        alignedRef.current.set(idx, res.aligned);
        if (crop && res.H) colorRef.current.set(idx, { rgba: warpChannels(crop.rgba, crop.w, crop.h, 4, res.H, ALIGN_PX), w: ALIGN_PX, h: ALIGN_PX });
        setWmFrames(scoredRef.current);
        const thr = wmThresholdRef.current;
        const studyAll = !hooksRef.current && sessionOnRef.current;
        const n = scoredRef.current.length;
        if (!studyAll && frame.ber <= thr) {
          finishScan(`threshold met at frame ${n}`, `Stopped at frame ${n}: BER ${frame.ber.toFixed(1)}% is at or below ${thr}%.`);
        } else if (n >= WM_MAX_FRAMES) {
          const best = bestBer(scoredRef.current)!;
          const first = firstBelow(scoredRef.current, thr);
          finishScan(first !== null ? `read all ${n} frames` : `no frame within threshold after ${n}`,
            first !== null ? `Read all ${n} frames. First at or below ${thr}%: frame ${first + 1}. Best BER ${best.ber.toFixed(1)}%.`
              : `Read ${n} frames; none at or below ${thr}%. Best BER ${best.ber.toFixed(1)}%.`);
        }
      };
      const drain = () => {
        while (readyRef.current.has(nextSeqRef.current)) {
          const seq = nextSeqRef.current++;
          const res = readyRef.current.get(seq)!;
          readyRef.current.delete(seq);
          const crop = pendingCropRef.current.get(seq);
          pendingCropRef.current.delete(seq);
          consume(res, crop);
        }
      };

      const loop = () => {
        rafRef.current = requestAnimationFrame(loop);
        if (stoppedRef.current) return;
        const now = performance.now();
        const v = videoRef.current;
        if (!v || v.readyState < 2) return;
        const vw = v.videoWidth, vh = v.videoHeight;
        if (!vw || !vh) return;
        // one new camera frame at a time (currentTime 0 = a source that doesn't report it), and not while the workers are backed up
        if (v.currentTime !== 0 && v.currentTime === lastVideoTimeRef.current) return;
        if (inflightRef.current >= maxInflight) return;
        lastVideoTimeRef.current = v.currentTime;

        const nativeMin = Math.min(vw, vh);
        const gp = (SIZE_IDEAL_PX * DISPLAY_BOX) / nativeMin;
        if (guidePxRef.current === null || Math.abs(gp - guidePxRef.current) > 1) { guidePxRef.current = gp; setGuidePx(gp); }

        if (now - scanStart > WM_SCAN_TIMEOUT_MS) {
          finishScan("timed out", scoredRef.current.length
            ? `Scan timed out after ${scoredRef.current.length} scored frame(s).`
            : "Scan timed out: no frame could be scored. Keep the marker steady, inside the green box and between ${SIZE_MIN_PX} and ${SIZE_MAX_PX} px.");
          return;
        }

        const canvas = workCanvasRef.current!;
        const maxSide = 700;
        const k = maxSide / Math.max(vw, vh);
        canvas.width = Math.round(vw * k);
        canvas.height = Math.round(vh * k);
        const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height);

        // Detection searches the guide area; the video is shown object-cover in a 320 CSS px square, so in video pixels
        // the 200 px guide square is a centred square of (200/320) * the shorter side.
        const roiSide = (200 / DISPLAY_BOX) * nativeMin * k;
        const roi = { cx: canvas.width / 2, cy: canvas.height / 2, halfSize: roiSide / 2 };
        // The registration fallback is the expensive part of a failing tick: every 3rd tick, at most 3 climbs, 600 ms.
        const out = runDecodeOnCanvas(canvas, roi, false, { registration: regTickRef.current++ % 3 === 0, registrationStarts: 3, registrationBudgetMs: 600 });
        if (!out) return;

        // live aligned-marker preview as soon as ANY geometry exists
        const liveCanvas = livePreviewCanvasRef.current;
        if (liveCanvas && out.geo) {
          drawAligned(liveCanvas.getContext("2d")!, out.canvas, liveCanvas.width, out.geo);
          setHasLivePreview(true);
        } else {
          setHasLivePreview(false);
        }

        // High-resolution fallback: the canvas decode failed but a marker is clearly there and in range - re-read it
        // from a crop of the video's native pixels (see hires-crop.ts).
        const est = out.result.markerEstimate;
        let finalOut = out;
        let finalPlan: CropPlan | null = null;
        if (out.result.status !== "DECODE_OK" && est && evaluateSize(est.scale / k) === "ok") {
          const plan = hiresEligibleTicksRef.current++ % HIRES_EVERY_N_TICKS === 0 ? planHiresCrop(est, k, vw, vh) : null;
          if (plan) {
            const cc = cropCanvasRef.current!;
            cc.width = plan.outW; cc.height = plan.outH;
            cc.getContext("2d", { willReadFrequently: true })!.drawImage(v, plan.sx, plan.sy, plan.sw, plan.sh, 0, 0, plan.outW, plan.outH);
            const hi = runDecodeOnCanvas(cc, null, false);
            if (hi && hi.result.status === "DECODE_OK") { finalOut = hi; finalPlan = plan; }
          }
        }

        // Marker pose in native video pixels, whichever canvas the decode ran on
        const dec = finalOut.result;
        const decoded = dec.status === "DECODE_OK" && !!dec.successGeometry && !!dec.id;
        let nat: { cx: number; cy: number; scale: number; rotationRad: number } | null = null;
        if (decoded) {
          const g = dec.successGeometry!;
          nat = finalPlan
            ? { cx: g.cx / finalPlan.factor + finalPlan.sx, cy: g.cy / finalPlan.factor + finalPlan.sy, scale: g.scale / finalPlan.factor, rotationRad: g.rotationRad }
            : { cx: g.cx / k, cy: g.cy / k, scale: g.scale / k, rotationRad: g.rotationRad };
        } else if (est) {
          nat = { cx: est.cx / k, cy: est.cy / k, scale: est.scale / k, rotationRad: est.rotationRad };
        }

        // 2. pixel size + position -> guide message
        const sizeState: SizeState = nat ? evaluateSize(nat.scale) : "unknown";
        const zone = nativeMin * ZONE_FRACTION;
        const centred = !!nat && Math.abs(nat.cx - vw / 2) <= zone / 2 && Math.abs(nat.cy - vh / 2) <= zone / 2;
        const side = nat ? markerSidePx(nat.scale) : 0;
        let readout: { text: string; ok: boolean };
        if (!nat) readout = { text: `Put the marker inside the green box (${SIZE_MIN_PX}–${SIZE_MAX_PX} px, ideal ${SIZE_IDEAL_PX})`, ok: false };
        else if (sizeState === "too_small") readout = { text: `Marker ${Math.round(side)} px — too small (need ${SIZE_MIN_PX}–${SIZE_MAX_PX}). Move closer`, ok: false };
        else if (sizeState === "too_big") readout = { text: `Marker ${Math.round(side)} px — too big (need ${SIZE_MIN_PX}–${SIZE_MAX_PX}). Move back`, ok: false };
        else if (!centred) readout = { text: "Center the marker in the green box", ok: false };
        else readout = { text: `Marker ${Math.round(side)} × ${Math.round(side)} px — right size`, ok: true };
        setSizeReadout(readout);
        let status = readout.ok
          ? (scoredRef.current.length ? `Scoring frame ${scoredRef.current.length + 1}/${WM_MAX_FRAMES}…` : "Reading…")
          : (dec.status === "BULLSEYE_NOT_FOUND" ? "No marker in view" : readout.text);
        if (showDebugRef.current && nat) status += ` | ${Math.round(side)}px cam ${cameraNoteRef.current} zoom ${(zoomLatestRef.current ?? 1).toFixed(1)}x skipped ${skippedRef.current}`;
        setLiveStatus(status);

        // 3. capture a native crop of the marker and send it to the workers
        if (!decoded || !nat || sizeState !== "ok" || !centred) return;
        const id = dec.id!;
        if (lockedIdRef.current && lockedIdRef.current !== id) { setLiveStatus("A different marker is in view"); return; }
        lockedIdRef.current = id;
        const hk = hooksRef.current;
        if (hk) {
          // Production: the Details call decides the pair and threshold, so no frame is scored before it returns.
          if (markerGateRef.current === "idle") {
            markerGateRef.current = "pending";
            const refuse = () => { markerGateRef.current = "rejected"; finishScan("marker refused", "Marker refused.", false); };
            hk.resolveMarker(id).then((rule) => {
              if (stoppedRef.current || gen !== scanGenRef.current) return;
              if (!rule) { refuse(); return; }
              pairOverrideRef.current = true;
              wmPairRef.current = rule.pair; setWmPair(rule.pair);
              wmThresholdRef.current = rule.threshold; setWmThreshold(rule.threshold);
              markerGateRef.current = "ok";
            }).catch(() => { if (!stoppedRef.current && gen === scanGenRef.current) refuse(); });
          }
          if (markerGateRef.current !== "ok") { setLiveStatus("Checking marker…"); return; }
        }
        const plan = planFrameCrop(nat.cx, nat.cy, nat.scale, vw, vh);
        if (!plan) return;
        const cc = frameCanvasRef.current!;
        cc.width = plan.sw; cc.height = plan.sh;
        const cctx = cc.getContext("2d", { willReadFrequently: true })!;
        cctx.drawImage(v, plan.sx, plan.sy, plan.sw, plan.sh, 0, 0, plan.sw, plan.sh);
        const shot = cctx.getImageData(0, 0, plan.sw, plan.sh);
        if (!firstResultRef.current) {
          firstResultRef.current = true;
          setResult(dec);
          setDebugCrops(finalOut.geo ? buildAlignedCrops(finalOut.canvas, finalOut.gray, finalOut.geo) : null);
        }
        const seq = seqRef.current++;
        inflightRef.current++;
        pendingCropRef.current.set(seq, { rgba: shot.data, w: plan.sw, h: plan.sh });
        const pose = { cx: nat.cx - plan.sx, cy: nat.cy - plan.sy, scale: nat.scale, rotationRad: nat.rotationRad };
        pool.run({ kind: "frame", gray: grayscaleFromImageData(shot), w: plan.sw, pose, id, seed, pair: pairForId(id) })
          .then((res) => { inflightRef.current--; readyRef.current.set(seq, res); drain(); })
          .catch(() => { inflightRef.current--; readyRef.current.set(seq, { ok: false, reason: "worker error", rho: null, ber: null, aligned: null, H: null, iterations: 0, ms: 0 }); drain(); });
      };
      rafRef.current = requestAnimationFrame(loop);
    } catch (e) {
      if (stale()) return;
      stopCamera();
      setScanning(false);
      const h = hooksRef.current;
      if (h) {
        h.onAbort("camera", e instanceof DeviceUnsupportedError ? "unsupported" : e instanceof Error ? `${e.name}: ${e.message}` : String(e));
        return;
      }
      if (e instanceof DeviceUnsupportedError) {
        console.log("[camera]", e.message);
        setCameraError("Device not supported");
      } else {
        const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        setCameraError(`Unable to start the camera (${msg}).`);
      }
    }
  }, [runDecodeOnCanvas, applyDesiredConstraints, reassertZoom, clearScan, finishScan, stopCamera, pairForId, seed]);

  useEffect(() => {
    return () => { stoppedRef.current = true; poolRef.current?.terminate(); stopCamera(); };
  }, [stopCamera]);

  // Production: the camera starts as soon as the scan screen mounts.
  useEffect(() => {
    if (hooksRef.current) void startCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const downloadImages = async () => {
    if (!result?.id) return;
    const frames = [...colorRef.current.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => {
      const f = scoredRef.current.find((x) => x.index === i);
      return { rgba: c.rgba, w: c.w, h: c.h, ber: f?.ber ?? null, rho: f?.rho ?? null };
    });
    if (frames.length === 0) return;
    setDownloading(true);
    try {
      downloadBlob(await buildFramesZip(result.id, frames), framesZipName(result.id), "application/zip");
    } finally {
      setDownloading(false);
    }
  };

  const handleReset = useCallback(() => {
    clearScan();
    stopCamera();
    setMode("idle");
    setResult(null);
    setDebugCrops(null);
    setPreviewUrl(null);
    setCameraError(null);
  }, [clearScan, stopCamera]);

  const addToSession = () => {
    if (!result || result.status !== "DECODE_OK" || !result.id) return;
    const strength = Number(encStrength);
    const first = firstBelow(wmFrames, wmThreshold);
    const rec: SessionRecord = {
      n: sessionRecords.length + 1,
      time: new Date().toISOString().replace("T", " ").slice(0, 19),
      id: result.id,
      method: result.method ?? "standard",
      strength: encStrength.trim() !== "" && Number.isFinite(strength) ? strength : null,
      pairEncoded: encPair === "unknown" ? "" : encPair,
      pairRead: formatPair(wmPair),
      seed,
      notes: encNotes,
      frames: wmFrames.map((f) => ({ frame: f.index + 1, rho: f.rho, ber: f.ber, note: f.init })),
      threshold: wmThreshold,
      firstBelowFrame: first === null ? null : first + 1,
      stopReason: stopReasonRef.current,
    };
    setSessionRecords((rs) => [...rs, rec]);
    handleReset();
    setSessionMsg(`added #${rec.n} (${rec.id})`);
  };

  const discardFromSession = () => {
    handleReset();
    setSessionMsg("discarded");
  };

  const endSession = () => {
    if (sessionRecords.length > 0) downloadXlsx(buildSessionWorkbook(sessionRecords), sessionFilename());
    setSessionRecords([]);
    setSessionOn(false);
    setSessionMsg(null);
    handleReset();
  };

  const cameraBox = (
    <div className="relative mx-auto w-fit overflow-hidden rounded-2xl bg-black shadow-lg">
      <video ref={videoRef} className="h-80 w-80 object-cover" autoPlay playsInline muted />
      {/* Corner-bracket guide, sized to the on-screen footprint of a marker at the ideal size (420 px in the
          camera frame). Green when the marker is the right size and centred, amber otherwise. */}
      {scanning && guidePx !== null && (
        <div
          className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2"
          style={{ width: `${guidePx}px`, height: `${guidePx}px` }}
        >
          <div className={`absolute left-0 top-0 h-6 w-6 rounded-tl-md border-l-4 border-t-4 ${sizeReadout?.ok ? "border-[#1CE882]" : "border-amber-400"}`} />
          <div className={`absolute right-0 top-0 h-6 w-6 rounded-tr-md border-r-4 border-t-4 ${sizeReadout?.ok ? "border-[#1CE882]" : "border-amber-400"}`} />
          <div className={`absolute bottom-0 left-0 h-6 w-6 rounded-bl-md border-b-4 border-l-4 ${sizeReadout?.ok ? "border-[#1CE882]" : "border-amber-400"}`} />
          <div className={`absolute bottom-0 right-0 h-6 w-6 rounded-br-md border-b-4 border-r-4 ${sizeReadout?.ok ? "border-[#1CE882]" : "border-amber-400"}`} />
        </div>
      )}
      {scanning && sizeReadout && (
        <div className={`absolute left-1/2 top-3 w-[88%] -translate-x-1/2 rounded-lg px-2.5 py-1.5 text-center text-[12px] font-medium leading-tight ${sizeReadout.ok ? "bg-[#1CE882]/90 text-black" : "bg-amber-400/95 text-black"}`}>
          {sizeReadout.text}
        </div>
      )}
      {scanning && (
        <div className="absolute bottom-3 left-1/2 max-w-[90%] -translate-x-1/2 whitespace-nowrap rounded-full bg-black/60 px-3 py-1 font-mono text-[11px] text-[#1CE882]">
          {liveStatus ?? "Scanning…"}
        </div>
      )}
      {/* Live aligned-marker preview of whichever candidate is being examined. */}
      <canvas
        ref={livePreviewCanvasRef}
        width={72}
        height={72}
        className={`absolute right-3 top-3 rounded-lg border-2 border-[#1CE882] bg-white shadow-lg transition-opacity ${hasLivePreview ? "opacity-100" : "opacity-0"}`}
      />
      {!scanning && !cameraError && (
      <div className="absolute inset-0 flex items-center justify-center bg-[#f2f2f2]">
        <p className="text-body text-black">Initialising camera...</p>
      </div>
    )}
</div>
  );

  if (hooks) {
    return (
      <div className="p-4">
        <p className="mb-4 whitespace-pre-line text-center text-body text-black">{"Fit the marker in the green square frame\nand hold steady to verify authenticity"}</p>
        <div className="flex flex-col items-center gap-3">
          {cameraBox}
          {cameraError && <p className="text-ref text-red-600">{cameraError}</p>}
          {zoomRange && showDebugRef.current && (
            <div className="flex w-full items-center gap-3">
              <span className="text-ref text-gray-400">Zoom</span>
              <input type="range" min={zoomRange.min} max={zoomRange.max} step={zoomRange.step} value={zoom} onChange={(e) => applyZoom(Number(e.target.value))} className="flex-1" />
              <span className="w-12 text-right font-mono text-ref text-black">{zoom.toFixed(1)}×</span>
            </div>
          )}
          <button
            onClick={() => { finishScan("cancelled", "Cancelled.", false); hooks.onAbort("cancel"); }}
            className="flex w-full items-center justify-center gap-2 rounded-full border border-gray-300 py-2.5 text-btn text-black"
          >
            <RotateCcw className="h-3.5 w-3.5" /> Cancel
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white">
      <div className="mx-auto max-w-md p-4">
        <div className="-mx-4 -mt-4 flex items-center justify-center border-b border-gray-100 px-4 py-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/witomark-logo.png" alt="Witomark" width={200} height={48} className="h-7 w-auto object-contain" />
        </div>

        <div className="mt-2 flex items-center justify-between">
          <h1 className="text-h2 font-bold text-black">Decode Aztec marker</h1>
          <Link href="/aztec/generate" className="text-ref text-gray-400 underline">
            Generate a marker →
          </Link>
        </div>
        <p className="mt-1 text-body text-gray-500">
          Upload a photo/screenshot of a marker, or scan live with the camera.
        </p>

        <div className="mt-3 flex items-center gap-2">
          <label className="text-ref text-gray-400">Seed (must match generation):</label>
          <input
            value={seed}
            onChange={(e) => setSeed(e.target.value)}
            className="flex-1 rounded-lg border border-gray-300 px-2 py-1 font-mono text-ref text-black"
          />
        </div>

        {sessionOn && (
          <div className="mt-3 flex items-center justify-between rounded-xl border border-amber-300 bg-amber-50 px-3 py-2">
            <div className="text-ref text-amber-800">
              <div className="font-semibold">Decode in Session</div>
              <div>{sessionRecords.length} record{sessionRecords.length === 1 ? "" : "s"}{sessionMsg ? ` — ${sessionMsg}` : ""}</div>
              <div className="text-[10px]">reads all {WM_MAX_FRAMES} frames per marker</div>
            </div>
            <button onClick={endSession} className="rounded-full bg-black px-3 py-1.5 text-ref font-medium text-white">
              End session{sessionRecords.length ? " & download" : ""}
            </button>
          </div>
        )}

        {mode === "idle" && (
          <div className="mt-5 flex flex-col gap-3">
            <button
              onClick={() => fileInputRef.current?.click()}
              className="flex items-center justify-center gap-2 rounded-full bg-black py-3 text-btn font-medium text-white"
            >
              <Upload className="h-4 w-4" /> Upload image
            </button>
            <input ref={fileInputRef} type="file" accept="image/*" className="hidden" onChange={onFileInputChange} />
            <button
              onClick={startCamera}
              className="flex items-center justify-center gap-2 rounded-full border border-black py-3 text-btn font-medium text-black"
            >
              <Camera className="h-4 w-4" /> Scan with camera
            </button>
            {!sessionOn && (
              <button
                onClick={() => { setSessionOn(true); setSessionRecords([]); }}
                className="flex items-center justify-center gap-2 rounded-full border border-amber-400 py-3 text-btn font-medium text-amber-800"
              >
                Decode in Session
              </button>
            )}
          </div>
        )}

        {mode === "camera" && (
          <div className="mt-5 flex flex-col items-center gap-3">
            {cameraBox}
            {cameraError && <p className="text-ref text-red-600">{cameraError}</p>}

            {/* Only rendered when the track actually reports a zoom capability range. */}
            {zoomRange && (
              <div className="flex w-full items-center gap-3">
                <span className="text-ref text-gray-400">Zoom</span>
                <input
                  type="range"
                  min={zoomRange.min}
                  max={zoomRange.max}
                  step={zoomRange.step}
                  value={zoom}
                  onChange={(e) => applyZoom(Number(e.target.value))}
                  className="flex-1"
                />
                <span className="w-12 text-right font-mono text-ref text-black">{zoom.toFixed(1)}×</span>
              </div>
            )}

            <button
              onClick={handleReset}
              className="flex w-full items-center justify-center gap-2 rounded-full border border-gray-300 py-2.5 text-btn text-black"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Cancel
            </button>
          </div>
        )}

        {mode === "upload" && previewUrl && (
          <div className="mt-5 flex flex-col items-center gap-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={previewUrl} alt="Uploaded" className="max-h-80 rounded-xl border border-gray-200 object-contain" />
          </div>
        )}

        {result && (
          <div className="mt-5 flex flex-col rounded-2xl border border-gray-300 bg-white p-4">
            {result.status === "DECODE_OK" ? (
              <>
                <h3 className="text-h2 font-bold text-green-600">Decoded</h3>
                <p className="mt-2 font-mono text-lg text-black">{result.id}</p>
                {wmScanning && <p className="mt-1 text-body text-gray-500">Scoring frames {wmFrames.length}/{WM_MAX_FRAMES}…</p>}
                {!wmScanning && wmNote && <p className="mt-1 text-ref text-gray-500">{wmNote}</p>}
              </>
            ) : (
              <>
                <h3 className="text-h2 font-bold text-red-600">Decode failed</h3>
                <p className="mt-1 text-body text-gray-500">
                  {result.status === "BULLSEYE_NOT_FOUND" && "No bullseye-like candidate found in the image."}
                  {result.status === "ALL_CANDIDATES_RS_FAILED" &&
                    `Found ${result.candidatesTried} candidate(s), but none decoded. Check lighting/focus, or that the seed matches generation.`}
                </p>
              </>
            )}

            {debugCrops && (
              <div className="mt-3 rounded-xl border border-gray-200 p-3">
                <div className="mb-2 text-[10px] uppercase tracking-wide text-gray-400">
                  Analyse — region the detector actually looked at
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div className="flex flex-col items-center gap-1">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={debugCrops.originalUrl} alt="Original crop" className="w-full rounded border border-gray-300" style={{ imageRendering: "pixelated" }} />
                    <span className="text-[10px] text-gray-400">Original (color)</span>
                  </div>
                  <div className="flex flex-col items-center gap-1">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={debugCrops.grayUrl} alt="Grayscale crop" className="w-full rounded border border-gray-300" style={{ imageRendering: "pixelated" }} />
                    <span className="text-[10px] text-gray-400">Grayscale (what the detector sees)</span>
                  </div>
                </div>
              </div>
            )}

            <details open className="mt-3 text-left">
              <summary className="cursor-pointer text-ref text-gray-400">Debug details</summary>
              <div className="mt-2 flex flex-col gap-1.5 text-ref text-gray-600">
                <Row k="Status" v={result.status} />
                <Row k="Candidates tried" v={String(result.candidatesTried)} />
                <Row
                  k="Center"
                  v={result.detectedCenter ? `(${result.detectedCenter[0].toFixed(1)}, ${result.detectedCenter[1].toFixed(1)})` : "—"}
                />
                <Row k="Coarse scale" v={result.coarseScale?.toFixed(3) ?? "—"} />
                <Row k="Refined scale" v={result.refinedScale?.toFixed(3) ?? "—"} />
                <Row k="Rotation" v={result.rotationDeg !== null ? `${result.rotationDeg.toFixed(1)}°` : "—"} />
                <Row k="Method" v={result.method ?? "standard"} />
                <Row k="Calibration rays OK" v={result.okRays !== null ? `${result.okRays}/32` : "—"} />
              </div>
              {(wmFrames.length > 0 || wmScanning) && (
                <WmDebugPanel
                  frames={wmFrames} pair={wmPair} onPair={rescore}
                  threshold={wmThreshold} onThreshold={setWmThreshold} scanning={wmScanning}
                />
              )}
            </details>

            {sessionOn && result.status === "DECODE_OK" && (
              <div className="mt-4 rounded-xl border border-amber-300 bg-amber-50 p-3">
                <div className="mb-2 text-[10px] uppercase tracking-wide text-amber-800">Record for the session</div>
                {wmScanning ? (
                  <p className="text-ref text-amber-800">Waiting for the BER scores…</p>
                ) : wmFrames.length === 0 ? (
                  <>
                    <p className="text-ref text-amber-800">
                      {wmNote ?? "No BER scores were produced for this scan. Discard it and scan again."}
                    </p>
                    <button onClick={discardFromSession} className="mt-3 w-full rounded-full border border-gray-400 py-2.5 text-btn text-black">Discard</button>
                  </>
                ) : (
                  <>
                    <div className="grid grid-cols-2 gap-2 text-ref text-gray-600">
                      <label className="flex flex-col gap-0.5">Strength encoded
                        <input value={encStrength} onChange={(e) => setEncStrength(e.target.value)} inputMode="numeric" placeholder="unknown"
                          className="rounded border border-gray-300 px-1.5 py-1 font-mono text-black" />
                      </label>
                      <label className="flex flex-col gap-0.5">Pair encoded
                        <select value={encPair} onChange={(e) => setEncPair(e.target.value)} className="rounded border border-gray-300 px-1 py-1 text-black">
                          <option value="unknown">unknown / none</option>
                          {SHEET_PAIRS.map((p) => <option key={formatPair(p)} value={formatPair(p)}>{formatPair(p)}</option>)}
                        </select>
                      </label>
                    </div>
                    <input value={encNotes} onChange={(e) => setEncNotes(e.target.value)} placeholder="Notes (optional)"
                      className="mt-2 w-full rounded border border-gray-300 px-1.5 py-1 text-ref text-black" />
                    <div className="mt-3 flex gap-2">
                      <button onClick={addToSession} className="flex-1 rounded-full bg-black py-2.5 text-btn font-medium text-white">Add to session</button>
                      <button onClick={discardFromSession} className="flex-1 rounded-full border border-gray-400 py-2.5 text-btn text-black">Discard</button>
                    </div>
                  </>
                )}
              </div>
            )}

            {result.status === "DECODE_OK" && wmFrames.length > 0 && !wmScanning && (
              <button
                onClick={downloadImages}
                disabled={downloading}
                className="mt-4 flex items-center justify-center gap-2 rounded-full border border-black py-3 text-btn font-medium text-black disabled:opacity-50"
              >
                <Download className="h-4 w-4" /> {downloading ? "Preparing zip…" : `Download images (zip: ${wmFrames.length} aligned frame${wmFrames.length === 1 ? "" : "s"})`}
              </button>
            )}

            <button
              onClick={handleReset}
              className="mt-4 flex items-center justify-center gap-2 rounded-full bg-black py-3 text-btn font-medium text-white"
            >
              <RotateCcw className="h-3.5 w-3.5" /> Scan again
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between">
      <span className="text-gray-400">{k}</span>
      <span className="font-mono text-black">{v}</span>
    </div>
  );
}
