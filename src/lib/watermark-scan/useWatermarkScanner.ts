'use client';

/* eslint-disable @typescript-eslint/no-explicit-any */
// Camera + per-frame detection loop for watermarked QRs, shared by
// /qr-watermark-detect (internal POC, full diagnostics) and /dabur (client
// app, plain UI). Pages own only their UI; the pipeline lives here once.
//
// Per frame: zxing decode (gives text, corners, version, ECC level) -> size
// gate -> crop -> perspective correction (OpenCV) -> ECC-align against the
// clean reference for zxing's reported version/ECC -> resize to the
// watermark grid -> DCT bit extraction -> BER vs seed-derived bits.

import { useEffect, useRef, useState } from 'react';
import type { QRScannerResult } from '@/types/scanner';
import { applyPerspectiveCorrection } from '@/lib/qr-processing';
import { warpQuadToSquare } from './warp';
import { canvasToYChannel } from '@/lib/dct-fingerprint';
import { selectCameraForQR, type QRCameraTier, type QRFocusBand } from '@/lib/camera';
import { drawGuideMessage } from '@/lib/scanner-ui';
import { MIN_CAMERA_RESOLUTION, ZXING_DETECTION_SIZE } from '@/constants/scanner';
import {
  BLOCK_PX,
  DETECT_IDEAL_SIZE,
  DETECT_MAX_SIZE,
  DETECT_MIN_SIZE,
  ECC_LEVELS,
  VERSION_CANDIDATES,
  evalCandidate,
  extractBits,
  findBestVersion,
  readFormatInfo,
  seedToBits,
  type DetectAttempt,
  type SeedHash,
  type QRScanResult,
} from './core';
import { computeReferenceGrayNorm, eccAlignToReference } from '@/lib/ecc-align-js';
import { canvasToLuma, gridToMask, qrModules, readWatermark, renderQRGridAt, sampleQRGrid } from './core-wqr';
import {
  dmSymbolInfo,
  findCodeExtent,
  renderDMCanvas,
  renderDMGrid,
  sampleDMCanvasGrid,
  sampleDMGrid,
  type DMCanvasLayout,
  type DMCanvasVariant,
} from './core-dm';

declare global {
  interface Window {
    ZXingWASM: {
      setZXingModuleOverrides: (config: { locateFile: (path: string) => string }) => void;
      readBarcodesFromImageData: (
        imageData: ImageData,
        options: { tryHarder?: boolean; formats?: string[] },
      ) => Promise<
        Array<{
          text: string;
          position: {
            topLeft: { x: number; y: number };
            topRight: { x: number; y: number };
            bottomLeft: { x: number; y: number };
            bottomRight: { x: number; y: number };
          };
        }>
      >;
    };
  }
}

export interface ScanConfig {
  identifier: string;
  /** "Fresh" — genuine when BER (%) <= this. */
  thresholdPct: number;
  /** Watermark grid size; null = assume it equals the QR's module count. */
  gridSize: number | null;
  /** Seed hash for the expected bits. Default 'djb2' (generation tool); SQR backend uses 'crc32'. */
  seedHash?: SeedHash;
  /** Only analyse codes whose decoded text passes this check (e.g. the SQR ID in the URL). */
  acceptText?: (text: string) => boolean;
  /**
   * Like acceptText, but returns why a code is rejected (null = accept). The
   * reason is exposed as `textError` for the page to show; the frame is skipped.
   */
  checkText?: (text: string) => string | null;
  /**
   * Seed for the expected bits taken from each decoded code (e.g. the SDM ID
   * inside "SDM/<id>") instead of `identifier`. The first code scored locks
   * the scan: frames from a different code are skipped with `lockedMismatchText`.
   */
  identifierFromText?: (text: string) => string | null;
  lockedMismatchText?: string;
  /** Only score QR codes of this version (zxing-reported); others are skipped with `versionMismatchText`, so they don't use up frames. */
  onlyVersion?: number;
  versionMismatchText?: string;
  /**
   * WQR / WDM mode (WQR_API_Reference.md, WDM_API_Reference.md): the watermark
   * pattern lives on the server, so frames are not scored on the phone. Each
   * aligned frame is read into a bit string with the signature's grid size and
   * coefficient pairs and kept in FrameRecord.bits for the page to send. With
   * symbology 'dm' (WDM) the grid is the Data Matrix's own module count.
   */
  wqr?: { gridSizes: number[]; pairs: number[][][] };
  /**
   * SQR + Noise: after the watermark bits are read, the page scores the frame
   * (watermark BER without the noise block, noise, cyan). The returned `ber`
   * replaces the frame's BER for the scan's own pass/fail (early stop); the
   * raw measurements are kept on FrameRecord for the auth request.
   */
  hybrid?: { evaluate: (d: HybridFrame) => { ber: number; measures: HybridMeasures; note?: string; failed?: boolean } };
}

/** Raw per-frame measurements of an SQR code (what the backend judges). */
export interface HybridMeasures {
  /** Watermark BER (%) over the modules the page scores (SQR: the first 600 black modules). */
  wError: number;
  nError: number | null;
  nNCC: number | null;
  colorPresent: boolean | null;
  /** SQR: average signed coefficient difference over the scored modules (see sqr-black.ts). */
  avgDiff?: number;
}

/** Everything the page needs to score one frame of an SQR + Noise code. */
export interface HybridFrame {
  /** Decoded QR text and its seed identifier. */
  text: string;
  identifier: string;
  /** Watermark bits read / expected, one per module, row-major. */
  scanned: number[];
  expected: number[];
  /** Perspective-corrected colour code, and the ECC warp that aligned it (at modules*8 px). */
  cropped: HTMLCanvasElement;
  warp: number[] | undefined;
  modules: number;
  rho: number;
  /** Aligned luma the bits were read from (modules*8 px square, row-major). */
  yChannel: Float64Array;
}

/** One BER-scored frame — what the SQR auth request reports per frame. */
export interface FrameRecord {
  ber: number;
  version: number;
  modules: number;
  rho: number;
  timestamp: string;
  /** WQR mode only: the frame's watermark bit string ("0"/"1" x bit_count). `ber` is NaN there. */
  bits?: string;
  /** WQR (QR) only: black_mask for this frame, "1" = black module, same length as `bits`. */
  mask?: string;
  /** WQR (QR) only: mean |coefficient difference| over the black modules. */
  avgAbsDiff?: number;
  /** SQR + Noise: the raw checks (watermark/noise BER, NCC, cyan) behind `ber`. */
  measures?: HybridMeasures;
}

/** Handed to `onComplete` when a capped scan ends. */
export interface ScanSummary {
  /** Seed the frames were scored against (identifierFromText's result, else config.identifier). */
  identifier: string;
  passed: boolean;
  bestBer: number;
  frames: FrameRecord[];
}

export interface GenuineResult {
  ber: number;
  version: number;
  modules: number;
  gridSize: number;
}

export type ScanStatus = 'idle' | 'scanning' | 'genuine' | 'complete' | 'error';

export interface DebugLogEntry {
  time: string;
  msg: string;
  type: 'info' | 'warn' | 'error' | 'success';
}

export interface ScannerOptions {
  /** Give up after this many processed frames. Infinity = keep scanning (spec default for the client app). */
  maxAttempts?: number;
  /** Show internals (version, BER) on the camera overlay. Off for client-facing UI. */
  technicalOverlay?: boolean;
  /** Which marker carries the watermark. Default 'qr'. */
  symbology?: Symbology;
  /**
   * Stop after this many BER-scored frames even without a pass. Only used
   * together with `onComplete`. Default Infinity.
   */
  maxBerFrames?: number;
  /**
   * If given, a scan ends by calling this with every scored frame (status
   * 'complete') — on the first frame within threshold, or when
   * `maxBerFrames` is reached — instead of going to 'genuine'.
   */
  onComplete?: (summary: ScanSummary) => void;
  /**
   * WQR / WDM: called with each collected bit-string frame as it comes in, with the code's text, so the page
   * can send frames while the scan is still running (WQR grouped scan). The scan itself is unchanged.
   */
  onFrame?: (frame: FrameRecord, index: number, text: string) => void;
  /** Override the QR size gate (px of the code's side in the camera frame). Default 500/550/600. */
  sizeRange?: SizeRange;
  /**
   * Own camera band table (feed size, zoom, size range per focus-distance band)
   * instead of the QR default. A band's zoom/feed size are then mandatory: a
   * lens that can't give them is "Device not supported". Used by SQR.
   */
  cameraBands?: QRFocusBand[];
  /** Called with the selected band's size range, so a debug panel can show what is in force. */
  onTierSizeRange?: (range: SizeRange) => void;
  /**
   * Instead of asking the user to move the phone ("Move closer" / "Move back") when the code is outside the size gate,
   * change the camera zoom so the code lands on the band's ideal size. The phone stays at a distance where it focuses
   * well. Only within [0.6x, 2.5x] of the band's zoom and the lens's own range; outside that the guides show as before.
   */
  autoZoom?: boolean;
  /**
   * Require the code's centre to sit inside the middle `fraction` of the frame
   * (a square, as a fraction of the shorter side) before analysing — shows
   * "Center the QR code" otherwise. Off by default.
   */
  centerZoneFraction?: number;
  /** In onComplete mode, show "Scanning... N%" (scored frames / maxBerFrames) with a progress bar. */
  progressOverlay?: boolean;
  /**
   * More robust QR finding for noisy low-end cameras (SQR). The frame is never enlarged for zxing and is shrunk by
   * averaging; a frame where nothing is found is retried once on an averaged copy where the QR is ~300 px.
   * Detection only gives corners and text; the watermark is still read from the full-res frame.
   */
  robustDetect?: boolean;
  /**
   * Speed path (SQR): perspective correction in plain JS (no opencv.js download), zxing's WASM is started
   * when the page opens instead of on the first camera frame, and per-frame logs are only published when `technicalOverlay` or `onLog` is on. Detection, gates and
   * scoring rules are unchanged. The page turns on the matching maths with core's setFastPath().
   */
  fast?: boolean;
  /** Also forward every log line here (e.g. the app's shared debug panel). */
  onLog?: (msg: string) => void;
  /**
   * Expose the positioning guides ("Move closer", "Move back", "Center the QR
   * Code", "Scanning... N%") as `guide` state for the page to render, instead
   * of drawing on the camera canvas. Every other overlay message is dropped.
   */
  htmlGuide?: boolean;
  /**
   * Secure DM geometry: the printed code is the generator's cropped watermark
   * canvas, not the whole symbol. Bits are one per 8x8 block of that canvas
   * (88 px -> 11x11 = 121). DM symbology only.
   */
  dmLayout?: DMCanvasLayout;
}

/** A positioning guide for the page to render (htmlGuide mode). */
export interface ScanGuide {
  text: string;
  color: string;
  /** 0-100 when this is the "Scanning... N%" progress guide. */
  progress?: number;
}

export interface SizeRange {
  min: number;
  ideal: number;
  max: number;
}

export type Symbology = 'qr' | 'dm';

/** Result of checking one still image (upload test path). */
export interface ImageCheckResult {
  ok: boolean;
  message: string;
  ber?: number;
  genuine?: boolean;
}

const FRAME_INTERVAL_MS = 200;
// Secure DM quad growth: ~1 module (of 18) beyond zxing's corners on each side.
const SDM_QUAD_GROW = 1.12;
const CAMERA_DISPLAY_PX = 384;
const DEFAULT_GUIDE_PX = 220;

export function useWatermarkScanner(options: ScannerOptions = {}) {
  const optsRef = useRef<ScannerOptions & Required<Pick<ScannerOptions, 'maxAttempts' | 'technicalOverlay' | 'symbology' | 'maxBerFrames'>>>({
    maxAttempts: 300,
    technicalOverlay: true,
    symbology: 'qr',
    maxBerFrames: Infinity,
  });
  optsRef.current = {
    maxAttempts: options.maxAttempts ?? 300,
    technicalOverlay: options.technicalOverlay ?? true,
    symbology: options.symbology ?? 'qr',
    maxBerFrames: options.maxBerFrames ?? Infinity,
    onComplete: options.onComplete,
    onFrame: options.onFrame,
    sizeRange: options.sizeRange,
    cameraBands: options.cameraBands,
    onTierSizeRange: options.onTierSizeRange,
    centerZoneFraction: options.centerZoneFraction,
    progressOverlay: options.progressOverlay,
    onLog: options.onLog,
    htmlGuide: options.htmlGuide,
    dmLayout: options.dmLayout,
    robustDetect: options.robustDetect,
    fast: options.fast,
    autoZoom: options.autoZoom,
  };
  const tierSizeRef = useRef<SizeRange | null>(null);
  const sizeRange = (): SizeRange =>
    optsRef.current.sizeRange ?? tierSizeRef.current ?? { min: DETECT_MIN_SIZE, ideal: DETECT_IDEAL_SIZE, max: DETECT_MAX_SIZE };
  const markerName = optsRef.current.symbology === 'dm' ? 'Data Matrix' : 'QR';

  const [status, setStatus] = useState<ScanStatus>('idle');
  const [errorMessage, setErrorMessage] = useState('');
  const [genuineResult, setGenuineResult] = useState<GenuineResult | null>(null);
  const [cameraPermissionDenied, setCameraPermissionDenied] = useState(false);
  const [cameraResolutionTooLow, setCameraResolutionTooLow] = useState(false);
  const [guidePx, setGuidePx] = useState(DEFAULT_GUIDE_PX);
  const [attemptCount, setAttemptCount] = useState(0);
  const [bestSoFar, setBestSoFar] = useState<{ ber: number; version: number } | null>(null);
  const [zoomLevel, setZoomLevel] = useState(2);
  const [zoomRange, setZoomRange] = useState({ min: 1, max: 1 });
  const [debugLogs, setDebugLogs] = useState<DebugLogEntry[]>([]);
  const [textError, setTextError] = useState<string | null>(null);
  /** WQR mode: number of bit-string frames collected so far. */
  const [collectedFrames, setCollectedFrames] = useState(0);
  const [guide, setGuide] = useState<ScanGuide | null>(null);
  const guideKeyRef = useRef('');
  const missedFramesRef = useRef(0);
  /** robustDetect stats: frames found on the first pass, on the shrunk retry, and not found. */
  const detectStatsRef = useRef({ first: 0, retry: 0, missed: 0 });
  const [cameraInitialising, setCameraInitialising] = useState(false);
  const [backCameras, setBackCameras] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const captureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const captureContextRef = useRef<CanvasRenderingContext2D | null>(null);
  const detectionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const detectionContextRef = useRef<CanvasRenderingContext2D | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const zoomNowRef = useRef(0);
  const zoomLimitsRef = useRef({ min: 1, max: 1 });
  const lastZoomAtRef = useRef(0);
  const zoomBaseRef = useRef(0);
  const sizeVoteRef = useRef({ side: 0, n: 0 });
  const animationFrameId = useRef<number | null>(null);
  const processingRef = useRef(false);
  const shouldContinueRef = useRef(false);
  const lastProcessedTime = useRef(0);

  const configRef = useRef<ScanConfig>({ identifier: 'witomark', thresholdPct: 1, gridSize: null });
  const lockedCandidateRef = useRef<{ version: number; eclIdx: number } | null>(null);
  const attemptCountRef = useRef(0);
  const frameRecordsRef = useRef<FrameRecord[]>([]);
  const idealResolutionRef = useRef(MIN_CAMERA_RESOLUTION);
  const openCVLoadedRef = useRef(false);
  const zxingWasmLib = useRef<typeof window.ZXingWASM | null>(null);
  const zxingLoadingRef = useRef(false);
  const expectedBitsCache = useRef<Map<string, number[]>>(new Map());
  // identifierFromText mode: the code this scan is locked to.
  const lockedIdentifierRef = useRef<string | null>(null);
  // DM alignment reference per decoded text — sampled from the capture once,
  // verified by decoding it back, then reused for every later frame.
  const dmRefCache = useRef<Map<string, { modules: number; refNorm: Float32Array }>>(new Map());
  // Secure DM: references for both generator layouts per code, and which one matched.
  const sdmRefCache = useRef<Map<string, { refs: Record<DMCanvasVariant, Float32Array>; variant: DMCanvasVariant | null }>>(new Map());
  const debugLogRef = useRef<DebugLogEntry[]>([]);
  const forcedDeviceIdRef = useRef<string | null>(null);
  // Bumped by every stop/start: a startCamera() still awaiting getUserMedia
  // when the scan is stopped must not resume it afterwards.
  const cameraSessionRef = useRef(0);
  const nativeMinRef = useRef(0);

  const addDebugLog = (msg: string, type: DebugLogEntry['type'] = 'info') => {
    const time = new Date().toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    debugLogRef.current = [...debugLogRef.current.slice(-49), { time, msg, type }];
    // fast: every log re-renders the page and writes to the console; on a slow phone that is time taken from scanning.
    if (optsRef.current.fast && !optsRef.current.technicalOverlay && !optsRef.current.onLog && type !== 'error') return;
    setDebugLogs([...debugLogRef.current]);
    optsRef.current.onLog?.(msg);
    if (type === 'error') console.error(msg);
    else console.log(msg);
  };
  const clearDebugLogs = () => {
    debugLogRef.current = [];
    setDebugLogs([]);
  };

  const getExpectedBits = (identifier: string, bitCount: number): number[] => {
    const key = `${identifier}|${bitCount}`;
    const cached = expectedBitsCache.current.get(key);
    if (cached) return cached;
    const bits = seedToBits(identifier, bitCount, configRef.current.seedHash);
    expectedBitsCache.current.set(key, bits);
    return bits;
  };

  const openCVInit = () => {
    if (optsRef.current.fast) return; // warpQuadToSquare does its job
    if (openCVLoadedRef.current) return;
    openCVLoadedRef.current = true;
    // Only perspective correction needs OpenCV; ECC alignment is pure JS.
    if ((window as any).cv && (window as any).cv.onRuntimeInitialized) return;
    const script = document.createElement('script');
    script.src = 'https://docs.opencv.org/4.8.0/opencv.js';
    script.async = true;
    document.body.appendChild(script);
  };

  const zxingWasmInit = () => {
    if (zxingWasmLib.current) return;
    if (window.ZXingWASM) {
      zxingWasmLib.current = window.ZXingWASM;
      return;
    }
    // Already loading since the page opened: a second copy would start a second WASM instance.
    if (optsRef.current.fast && zxingLoadingRef.current) return;
    zxingLoadingRef.current = true;
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/zxing-wasm@1.2.11/dist/iife/full/index.js';
    script.async = true;
    script.onload = () => {
      zxingLoadingRef.current = false;
      if (window.ZXingWASM) {
        window.ZXingWASM.setZXingModuleOverrides({
          locateFile: (path: string) => `https://cdn.jsdelivr.net/npm/zxing-wasm@1.2.11/dist/full/${path}`,
        });
        zxingWasmLib.current = window.ZXingWASM;
        // The WASM itself is only fetched and compiled on the first decode: do that now, not on the first camera frame.
        if (optsRef.current.fast) void scanWithZxingWasm(new ImageData(64, 64));
      }
    };
    script.onerror = () => {
      zxingLoadingRef.current = false; // the next start() tries again
      addDebugLog('Failed to load zxing-wasm from CDN', 'error');
    };
    document.body.appendChild(script);
  };

  const stopCamera = () => {
    cameraSessionRef.current++;
    shouldContinueRef.current = false;
    if (animationFrameId.current !== null) {
      cancelAnimationFrame(animationFrameId.current);
      animationFrameId.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    setGuideIfChanged(null);
    const overlay = overlayCanvasRef.current;
    overlay?.getContext('2d')?.clearRect(0, 0, overlay.width, overlay.height);
  };
  function setGuideIfChanged(g: ScanGuide | null) {
    const key = g ? `${g.text}|${g.color}|${g.progress ?? ''}` : '';
    if (key === guideKeyRef.current) return;
    guideKeyRef.current = key;
    setGuide(g);
  }

  useEffect(() => {
    // Preload as soon as the page opens — OpenCV.js alone is ~9MB.
    openCVInit();
    zxingWasmInit();
    return () => stopCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleZoomChange = async (zoom: number) => {
    setZoomLevel(zoom);
    const track = trackRef.current;
    if (!track) return;
    try {
      await track.applyConstraints({ advanced: [{ zoom }] } as any);
    } catch (e) {
      console.error('zoom change failed:', e);
    }
  };

  const fail = (message: string) => {
    stopCamera();
    setErrorMessage(message);
    setStatus('error');
  };

  const startCamera = async () => {
    const session = cameraSessionRef.current;
    const stale = () => session !== cameraSessionRef.current;
    setCameraPermissionDenied(false);
    setCameraResolutionTooLow(false);
    setCameraInitialising(true);
    try {
      const backOf = (all: MediaDeviceInfo[]) => all.filter((d) => d.kind === 'videoinput' && d.label.toLowerCase().includes('back'));
      // Camera labels are readable only once the site has camera permission. When they already are (repeat scans), skip the
      // extra open-and-close of the camera that exists just to get permission.
      let backCameras = backOf(await navigator.mediaDevices.enumerateDevices());
      if (backCameras.length === 0) {
        const initial = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: 'environment', width: { ideal: idealResolutionRef.current }, height: { ideal: idealResolutionRef.current } },
        });
        backCameras = backOf(await navigator.mediaDevices.enumerateDevices());
        initial.getTracks().forEach((t) => t.stop());
      }
      setBackCameras(backCameras);

      const result = await selectCameraForQR(
        backCameras,
        (message) => addDebugLog(`camera selection failed: ${message}`, 'warn'),
        (message) => addDebugLog(message),
        optsRef.current.cameraBands,
      );
      // Debug-panel camera override: keep the selected tier, swap the lens.
      if (forcedDeviceIdRef.current && result.tier) {
        addDebugLog(`camera override: ${forcedDeviceIdRef.current.slice(0, 8)}...`);
        result.deviceId = forcedDeviceIdRef.current;
      }
      if (!result.deviceId || !result.tier) {
        setCameraInitialising(false);
        fail("This device's camera is not compatible with scanning. Please try a different device.");
        return;
      }
      const tier: QRCameraTier = result.tier;
      idealResolutionRef.current = tier.feedPx;
      tierSizeRef.current = tier.sizeRange ?? null;
      if (tier.sizeRange) optsRef.current.onTierSizeRange?.(tier.sizeRange);

      if (stale()) {
        setCameraInitialising(false);
        return;
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: result.deviceId }, width: { ideal: tier.feedPx }, height: { ideal: tier.feedPx } },
      });
      if (stale()) {
        // Scan was stopped (e.g. location denied) while the camera was opening.
        stream.getTracks().forEach((t) => t.stop());
        setCameraInitialising(false);
        return;
      }
      streamRef.current = stream;
      setSelectedDeviceId(result.deviceId);
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      }

      const track = stream.getVideoTracks()[0];
      trackRef.current = track;
      const capabilities = track.getCapabilities() as any;

      if (optsRef.current.cameraBands && !(capabilities.zoom && capabilities.zoom.max >= tier.zoom)) {
        // Mandatory zoom (SQR spec): the band's zoom must be reachable, else this lens can't be used.
        addDebugLog(`zoom ${tier.zoom}x not available (max ${capabilities.zoom?.max ?? 'none'})`, 'warn');
        fail("This device's camera is not compatible with scanning. Please try a different device.");
        setCameraInitialising(false);
        return;
      }

      if ('zoom' in capabilities) {
        const maxZoom = capabilities.zoom?.max ?? tier.zoom;
        const applied = Math.min(tier.zoom, maxZoom);
        try {
          await track.applyConstraints({ advanced: [{ zoom: applied }] } as any);
        } catch (e) {
          console.error('Failed to set zoom:', e);
        }
        setZoomLevel(applied);
        setZoomRange({ min: capabilities.zoom?.min ?? 1, max: maxZoom });
        zoomNowRef.current = applied;
        zoomBaseRef.current = applied;
        sizeVoteRef.current = { side: 0, n: 0 };
        zoomLimitsRef.current = { min: Math.max(capabilities.zoom?.min ?? 1, tier.zoom * 0.6), max: Math.min(maxZoom, tier.zoom * 2.5) };
        lastZoomAtRef.current = 0;
      }

      const focusModes: string[] = capabilities.focusMode || [];
      const mode = focusModes.includes('continuous') ? 'continuous' : focusModes.includes('single-shot') ? 'single-shot' : null;
      if (mode) {
        try {
          await track.applyConstraints({ advanced: [{ focusMode: mode }] } as any);
        } catch (e) {
          console.error('Failed to set focus mode:', e);
        }
      }

      const settings = track.getSettings();
      const nativeMin = Math.min(settings.width ?? 0, settings.height ?? 0);
      if (nativeMin < tier.feedPx * 0.9) {
        stream.getTracks().forEach((t) => t.stop());
        if (videoRef.current) videoRef.current.srcObject = null;
        streamRef.current = null;
        setCameraResolutionTooLow(true);
        setCameraInitialising(false);
        return;
      }
      nativeMinRef.current = nativeMin;
      if (nativeMin > 0) setGuidePx(sizeRange().ideal * (CAMERA_DISPLAY_PX / nativeMin));

      if (!captureCanvasRef.current) {
        captureCanvasRef.current = document.createElement('canvas');
        captureContextRef.current = captureCanvasRef.current.getContext('2d');
      }

      if (stale()) {
        stream.getTracks().forEach((t) => t.stop());
        if (videoRef.current) videoRef.current.srcObject = null;
        setCameraInitialising(false);
        return;
      }
      addDebugLog(`camera started: tier feedPx=${tier.feedPx} zoom=${tier.zoom}`, 'success');
      setCameraInitialising(false);
      shouldContinueRef.current = true;
      lastProcessedTime.current = 0;
      animationFrameId.current = requestAnimationFrame(processFrame);
    } catch (err: any) {
      setCameraInitialising(false);
      if (err?.name === 'NotAllowedError') {
        setCameraPermissionDenied(true);
      } else {
        addDebugLog(`camera start error: ${err?.message ?? err}`, 'error');
        fail('Unable to start the camera. Make sure no other app is using it, then try again.');
      }
    }
  };

  const scanWithZxingWasm = async (imageData: ImageData): Promise<QRScanResult | null> => {
    if (!zxingWasmLib.current) return null;
    try {
      const formats = [optsRef.current.symbology === 'dm' ? 'DataMatrix' : 'QRCode'];
      const results = await zxingWasmLib.current.readBarcodesFromImageData(imageData, { tryHarder: true, formats });
      if (!results || results.length === 0) return null;
      const qr = results[0];
      if (!qr.position) return null;
      const raw = qr as any;
      const v = parseInt(raw.version, 10);
      const ecc = typeof raw.eccLevel === 'string' && ['L', 'M', 'Q', 'H'].includes(raw.eccLevel) ? raw.eccLevel : null;
      return {
        data: qr.text,
        cornerPoints: [
          { x: qr.position.topLeft.x, y: qr.position.topLeft.y },
          { x: qr.position.topRight.x, y: qr.position.topRight.y },
          { x: qr.position.bottomRight.x, y: qr.position.bottomRight.y },
          { x: qr.position.bottomLeft.x, y: qr.position.bottomLeft.y },
        ],
        version: Number.isFinite(v) ? v : null,
        eccLevel: ecc,
        mirrored: raw.isMirrored === true,
      };
    } catch (e) {
      console.error('zxing-wasm scan error:', e);
      return null;
    }
  };

  /** `technical` shown in the POC; `client` (if given) replaces it in client-facing mode. */
  const drawOverlay = (technical: string, bg: string, client?: string, progress?: number) => {
    // htmlGuide mode shows only the positioning guides; other messages (and
    // one-off misses) leave the last guide up so it doesn't flicker.
    if (optsRef.current.htmlGuide) return;
    const overlay = overlayCanvasRef.current;
    const video = videoRef.current;
    if (!overlay || !video || !video.videoWidth) return;
    if (overlay.width !== video.videoWidth || overlay.height !== video.videoHeight) {
      overlay.width = video.videoWidth;
      overlay.height = video.videoHeight;
    }
    const ctx = overlay.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, overlay.width, overlay.height);
    const message = optsRef.current.technicalOverlay || client === undefined ? technical : client;
    drawGuideMessage(ctx, message, video.videoWidth, video.videoHeight, bg, progress);
  };
  const clearOverlay = () => {
    setGuideIfChanged(null);
    const overlay = overlayCanvasRef.current;
    overlay?.getContext('2d')?.clearRect(0, 0, overlay.width, overlay.height);
  };
  /** One of the positioning guides — page-rendered in htmlGuide mode, canvas otherwise. */
  const showPositionGuide = (text: string, color: string, progress?: number, client?: string) => {
    if (optsRef.current.htmlGuide) {
      setGuideIfChanged({ text, color, progress });
      return;
    }
    drawOverlay(text, color, client, progress);
  };

  const countAttempt = () => {
    attemptCountRef.current++;
    setAttemptCount(attemptCountRef.current);
    if (attemptCountRef.current >= optsRef.current.maxAttempts) {
      fail("Couldn't get a clear enough read within the attempt limit. Try again with better lighting/focus.");
      return true;
    }
    return false;
  };

  /** QR: align against the regenerated reference for zxing's version/ECC (brute force if missing). */
  const alignQR = (croppedQR: HTMLCanvasElement, result: QRScanResult): DetectAttempt | null => {
    const zxCandidate = result.version !== null ? VERSION_CANDIDATES.find((v) => v.version === result.version) : undefined;
    const zxEclIdx = result.eccLevel ? ECC_LEVELS.indexOf(result.eccLevel) : -1;
    if (zxCandidate && zxEclIdx >= 0) {
      // Mask from the code's own format bits — generators differ in mask choice.
      const fmt = readFormatInfo(croppedQR, zxCandidate.modules);
      const mask = fmt && fmt.ecl === result.eccLevel ? fmt.mask : null;
      if (mask === null) addDebugLog(`format bits unreadable or disagree with zxing (${fmt ? fmt.ecl : 'none'}) — using library mask`, 'warn');
      const r = evalCandidate(croppedQR, result.data, zxCandidate.version, zxCandidate.modules, zxEclIdx, mask);
      if (r && !r.usedFallback && r.rho !== null) {
        return { version: zxCandidate.version, modules: zxCandidate.modules, ecl: zxEclIdx, rho: r.rho, canonical: r.canvas, warp: r.p };
      }
      addDebugLog(`align miss on zxing-reported v${zxCandidate.version}/${result.eccLevel} mask=${mask ?? 'auto'} (rho=${r?.rho?.toFixed(3) ?? 'n/a'}) — next frame`, 'warn');
      return null;
    }
    addDebugLog(`zxing gave no usable version/ECC (v=${result.version} ecc=${result.eccLevel}) — brute-force search`, 'warn');
    return findBestVersion(croppedQR, result.data, addDebugLog, lockedCandidateRef.current);
  };

  /**
   * DM: module count from zxing's version (ECC200 size index). Reference is
   * the capture's own sampled module grid (encoder-independent, see
   * core-dm.ts), accepted only if zxing decodes it back to the same text.
   */
  const alignDM = async (croppedDM: HTMLCanvasElement, result: QRScanResult): Promise<DetectAttempt | null> => {
    const info = result.version !== null ? dmSymbolInfo(result.version) : null;
    if (!info) {
      addDebugLog(`DM version ${result.version} is not a square ECC200 symbol — rectangular DMs not supported`, 'warn');
      return null;
    }
    const { modules } = info;
    const canonicalSize = modules * BLOCK_PX;

    let ref = dmRefCache.current.get(result.data);
    if (!ref || ref.modules !== modules) {
      const sampled = sampleDMGrid(croppedDM, info);
      if (!sampled) {
        addDebugLog('DM grid sampling failed (low contrast between finder and timing modules)', 'warn');
        return null;
      }
      const check = renderDMGrid(sampled.grid, 8, 2);
      const checkData = check.getContext('2d')!.getImageData(0, 0, check.width, check.height);
      const decoded = await scanWithZxingWasm(checkData);
      if (decoded?.data !== result.data) {
        addDebugLog(`sampled DM grid decodes to ${decoded ? `"${decoded.data}"` : 'nothing'}, expected "${result.data}" — resampling next frame`, 'warn');
        return null;
      }
      const refNorm = computeReferenceGrayNorm(renderDMGrid(sampled.grid, BLOCK_PX), canonicalSize);
      if (!refNorm) return null;
      ref = { modules, refNorm };
      dmRefCache.current.set(result.data, ref);
      addDebugLog(`DM reference locked: ${modules}x${modules} modules (v${info.version}), contrast ${sampled.contrast.toFixed(0)}`, 'success');
    }

    const resized = document.createElement('canvas');
    resized.width = canonicalSize;
    resized.height = canonicalSize;
    resized.getContext('2d')!.drawImage(croppedDM, 0, 0, canonicalSize, canonicalSize);
    const r = eccAlignToReference(resized, ref.refNorm, canonicalSize);
    if (r.usedFallback || r.rho === null) {
      addDebugLog(`DM align miss (rho=${r.rho?.toFixed(3) ?? 'n/a'}) — next frame`, 'warn');
      return null;
    }
    return { version: info.version, modules, ecl: -1, rho: r.rho, canonical: r.canvas };
  };

  /**
   * Secure DM: the capture comes in with a white margin (analyze() widens
   * zxing's quad); crop it to the code's real edges, then align against a
   * clean render of the code's own sampled module grid at 2x the generator's
   * px. Both generator layouts are rendered; the better-matching one is kept
   * for the code. `modules` in the result is the bit grid (canvasPx / 8), so
   * the extraction below reads one bit per 8x8 block of the canvas.
   */
  const alignDMCanvas = async (croppedDM: HTMLCanvasElement, result: QRScanResult, layout: DMCanvasLayout): Promise<DetectAttempt | null> => {
    const info = result.version !== null ? dmSymbolInfo(result.version) : null;
    if (!info || info.modules !== layout.modules) {
      addDebugLog(`DM is v${result.version} (${info?.modules ?? '?'} modules), expected ${layout.modules}x${layout.modules} — skipping`, 'warn');
      return null;
    }
    const extent = findCodeExtent(croppedDM);
    if (!extent) {
      addDebugLog('could not find the code edges inside the crop — next frame', 'warn');
      return null;
    }
    const code = document.createElement('canvas');
    code.width = extent.w;
    code.height = extent.h;
    code.getContext('2d')!.drawImage(croppedDM, extent.x, extent.y, extent.w, extent.h, 0, 0, extent.w, extent.h);

    const scale = 2;
    const alignPx = layout.canvasPx * scale;
    const key = result.data;
    let ref = sdmRefCache.current.get(key);
    if (!ref) {
      const sampled = sampleDMCanvasGrid(code, layout, info.regionBlock);
      if (!sampled) {
        addDebugLog('DM grid sampling failed (low contrast between finder and timing modules)', 'warn');
        return null;
      }
      const check = renderDMGrid(sampled.grid, 8, 2);
      const decoded = await scanWithZxingWasm(check.getContext('2d')!.getImageData(0, 0, check.width, check.height));
      if (decoded?.data !== result.data) {
        addDebugLog(`sampled DM grid decodes to ${decoded ? `"${decoded.data}"` : 'nothing'}, expected "${result.data}" — resampling next frame`, 'warn');
        return null;
      }
      const uniform = computeReferenceGrayNorm(renderDMCanvas(sampled.grid, layout, scale, 'uniform'), alignPx);
      const cut = layout.cutModulePx ? computeReferenceGrayNorm(renderDMCanvas(sampled.grid, layout, scale, 'cut'), alignPx) : uniform;
      if (!uniform || !cut) return null;
      // Without a 'cut' layout there is nothing to choose between.
      ref = { refs: { uniform, cut }, variant: layout.cutModulePx ? null : 'uniform' };
      sdmRefCache.current.set(key, ref);
      addDebugLog(`DM reference ready: ${layout.modules}x${layout.modules} modules, code ${extent.w}x${extent.h}px in crop, contrast ${sampled.contrast.toFixed(0)}`, 'success');
    }

    const resized = document.createElement('canvas');
    resized.width = alignPx;
    resized.height = alignPx;
    resized.getContext('2d')!.drawImage(code, 0, 0, alignPx, alignPx);
    const tryVariant = (v: DMCanvasVariant) => ({ v, r: eccAlignToReference(resized, ref!.refs[v], alignPx) });
    let pick = ref.variant ? tryVariant(ref.variant) : null;
    if (!pick) {
      const a = tryVariant('uniform');
      const b = tryVariant('cut');
      const ok = (x: typeof a) => !x.r.usedFallback && x.r.rho !== null;
      pick = ok(a) && (!ok(b) || a.r.rho! >= b.r.rho!) ? a : b;
      if (ok(pick)) {
        ref.variant = pick.v;
        addDebugLog(`SDM layout: ${pick.v} (rho uniform=${a.r.rho?.toFixed(3) ?? 'n/a'} cut=${b.r.rho?.toFixed(3) ?? 'n/a'})`);
      }
    }
    const r = pick.r;
    if (r.usedFallback || r.rho === null) {
      addDebugLog(`DM align miss (rho=${r.rho?.toFixed(3) ?? 'n/a'}) — next frame`, 'warn');
      return null;
    }
    return { version: info.version, modules: layout.canvasPx / BLOCK_PX, ecl: -1, rho: r.rho, canonical: r.canvas };
  };

  /**
   * WQR: arbitrary QR text, so the alignment reference is sampled from the
   * capture instead of regenerated (a different encoder could segment the same
   * text into different modules): function modules forced from version + ECC +
   * mask, data modules thresholded at their cell centre, and accepted only if
   * zxing decodes the rendered grid back to the same text. Cached per code.
   */
  const wqrRefCache = useRef<Map<string, { norm: Float32Array; mask: string }>>(new Map());
  /**
   * WDM: a Data Matrix with arbitrary text. The grid is the symbol's own module
   * count, taken from zxing's ECC200 size index (exact; the spec's clock-track
   * estimate exists for decoders that report no size), and must be one of the
   * signature's grid_sizes. Alignment is alignDM's: the reference is sampled
   * from the capture and accepted only if zxing decodes it back to the same text.
   */
  const alignWDM = async (croppedDM: HTMLCanvasElement, result: QRScanResult): Promise<DetectAttempt | null> => {
    const info = result.version !== null ? dmSymbolInfo(result.version) : null;
    const allowed = configRef.current.wqr?.gridSizes;
    if (!info || (allowed && !allowed.includes(info.modules))) {
      addDebugLog(`DM v${result.version}${info ? ` (${info.modules}x${info.modules})` : ''} is not a supported watermark grid${allowed ? ` (${allowed.join('/')})` : ''}`, 'warn');
      return null;
    }
    return alignDM(croppedDM, result);
  };

  const alignWQR = async (croppedQR: HTMLCanvasElement, result: QRScanResult): Promise<DetectAttempt | null> => {
    if (result.mirrored) {
      // A mirrored QR would need its warp reflected back; that orientation is untested for QR, so skip rather than send scrambled bits.
      addDebugLog('mirrored QR in view — skipping frame (mirrored QR is not supported)', 'warn');
      return null;
    }
    const v = result.version;
    const ecl = result.eccLevel;
    if (v === null || v < 1 || v > 40 || !ecl) {
      addDebugLog(`zxing gave no usable version/ECC (v=${result.version} ecc=${result.eccLevel})`, 'warn');
      return null;
    }
    const modules = qrModules(v);
    const fmt = readFormatInfo(croppedQR, modules);
    if (!fmt || fmt.ecl !== ecl) {
      addDebugLog(`format bits unreadable or disagree with zxing (${fmt ? fmt.ecl : 'none'} vs ${ecl}) — next frame`, 'warn');
      return null;
    }
    // The watermark grid is the code's own module count (4v+17), and the server only knows v1-v5.
    const allowed = configRef.current.wqr?.gridSizes;
    if (allowed && !allowed.includes(modules)) {
      addDebugLog(`QR v${v} (${modules}x${modules}) is not a supported watermark grid (${allowed.join('/')})`, 'warn');
      return null;
    }
    // Align at grid * 8 so the aligned frame is read as-is — no second resample between alignment and the DCT blocks.
    const canonicalSize = modules * BLOCK_PX;
    const key = `${result.data}|${v}|${ecl}|${fmt.mask}|${canonicalSize}`;
    let cached = wqrRefCache.current.get(key);
    if (!cached) {
      const sampled = sampleQRGrid(croppedQR, v, ecl, fmt.mask);
      if (!sampled) {
        addDebugLog('QR grid sampling failed (low contrast between finder and background)', 'warn');
        return null;
      }
      const check = renderDMGrid(sampled.grid, BLOCK_PX, 4);
      const decoded = await scanWithZxingWasm(check.getContext('2d')!.getImageData(0, 0, check.width, check.height));
      if (decoded?.data !== result.data) {
        addDebugLog(`sampled QR grid decodes to ${decoded ? `"${decoded.data.slice(0, 40)}"` : 'nothing'}, not the scanned text — resampling next frame`, 'warn');
        return null;
      }
      const norm = computeReferenceGrayNorm(renderQRGridAt(sampled.grid, canonicalSize), canonicalSize);
      if (!norm) return null;
      // The same verified grid is the code's black-module map (black_mask): exact, not a per-frame luma guess.
      cached = { norm, mask: gridToMask(sampled.grid) };
      wqrRefCache.current.set(key, cached);
      addDebugLog(`WQR reference ready: v${v}/${ecl} mask ${fmt.mask}, ${modules}x${modules} modules at ${canonicalSize}px, contrast ${sampled.contrast.toFixed(0)}`, 'success');
    }
    const resized = document.createElement('canvas');
    resized.width = canonicalSize;
    resized.height = canonicalSize;
    resized.getContext('2d')!.drawImage(croppedQR, 0, 0, canonicalSize, canonicalSize);
    const r = eccAlignToReference(resized, cached.norm, canonicalSize);
    if (r.usedFallback || r.rho === null) {
      addDebugLog(`align miss on v${v}/${ecl} (rho=${r.rho?.toFixed(3) ?? 'n/a'}) — next frame`, 'warn');
      return null;
    }
    return { version: v, modules, ecl: ECC_LEVELS.indexOf(ecl), rho: r.rho, canonical: r.canvas, blackMask: cached.mask };
  };

  type Analysis =
    | { kind: 'fail'; reason: string; overlay?: [string, string, string?] }
    | { kind: 'ber'; ber: number; best: DetectAttempt; gridSize: number; scanned: number[]; expected: number[]; cropped: HTMLCanvasElement; yChannel: Float64Array }
    | { kind: 'bits'; bits: string; best: DetectAttempt; mask?: string; avgAbsDiff?: number };

  /** Crop -> perspective -> align -> BER, given a decode in `source`'s coordinates. Shared by camera frames and uploads. */
  const analyze = async (source: HTMLCanvasElement, result: QRScanResult, zxingMs: number, identifier: string): Promise<Analysis> => {
    const { fast } = optsRef.current;
    if (!fast && (!(window as any).cv || !(window as any).cv.getPerspectiveTransform)) {
      return { kind: 'fail', reason: 'OpenCV still loading', overlay: ['Loading image processing…', '#037a3f', 'Getting ready…'] };
    }
    let pts = result.cornerPoints;
    if (optsRef.current.dmLayout) {
      // Secure DM: zxing's corners can miss the real edge by ~half a module
      // either way, so warp a slightly larger quad (white label margin
      // around the code) and let alignDMCanvas find the real edges.
      const cx = pts.reduce((a, p) => a + p.x, 0) / 4;
      const cy = pts.reduce((a, p) => a + p.y, 0) / 4;
      pts = pts.map((p) => ({ x: cx + (p.x - cx) * SDM_QUAD_GROW, y: cy + (p.y - cy) * SDM_QUAD_GROW }));
    }
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    const pad = 80;
    const cropX = Math.max(0, Math.floor(Math.min(...xs)) - pad);
    const cropY = Math.max(0, Math.floor(Math.min(...ys)) - pad);
    const cropW = Math.min(source.width - cropX, Math.ceil(Math.max(...xs)) - cropX + pad * 2);
    const cropH = Math.min(source.height - cropY, Math.ceil(Math.max(...ys)) - cropY + pad * 2);
    const cropCanvas = document.createElement('canvas');
    cropCanvas.width = cropW;
    cropCanvas.height = cropH;
    cropCanvas.getContext('2d')!.drawImage(source, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);

    const scannerResult: QRScannerResult = { data: result.data, cornerPoints: pts.map((p) => ({ x: p.x - cropX, y: p.y - cropY })) };
    const tPerspStart = performance.now();
    let croppedQR = fast ? warpQuadToSquare(cropCanvas, scannerResult.cornerPoints) : applyPerspectiveCorrection(cropCanvas, scannerResult);
    const perspMs = performance.now() - tPerspStart;
    cropCanvas.remove();
    if (fast) cropCanvas.width = 0; // free the pixels now; iOS is slow to reclaim canvas memory
    if (!croppedQR) {
      addDebugLog(`perspective correction failed (${perspMs.toFixed(0)}ms, zxing ${zxingMs.toFixed(0)}ms)`, 'warn');
      return { kind: 'fail', reason: 'perspective correction failed', overlay: ['Hold steady…', '#037a3f'] };
    }
    if (result.mirrored && optsRef.current.symbology === 'dm') {
      // Mirrored DM: zxing's corners still put the L finder pattern in its
      // usual place, so the warp comes out reflected across the anti-diagonal
      // (TR-BL) of the upright symbol — that reflection keeps the finder fixed,
      // so module alignment doesn't notice, but the watermark blocks are
      // scrambled. Reflect back. Tested 2026-10-06 on synthetic mirrored DMs
      // (18/24/32 modules: ~50% BER without, 0% with). QR untouched — its
      // finders would need the other diagonal and that hasn't been tested.
      const transposed = document.createElement('canvas');
      transposed.width = croppedQR.height;
      transposed.height = croppedQR.width;
      const tctx = transposed.getContext('2d')!;
      tctx.setTransform(0, -1, -1, 0, transposed.width, transposed.height);
      tctx.drawImage(croppedQR, 0, 0);
      croppedQR = transposed;
    }

    const tFindStart = performance.now();
    const { dmLayout } = optsRef.current;
    const wqr = configRef.current.wqr;
    const best = wqr
      ? optsRef.current.symbology === 'dm'
        ? await alignWDM(croppedQR, result)
        : await alignWQR(croppedQR, result)
      : optsRef.current.symbology === 'dm'
        ? dmLayout
          ? await alignDMCanvas(croppedQR, result, dmLayout)
          : await alignDM(croppedQR, result)
        : alignQR(croppedQR, result);
    const findMs = performance.now() - tFindStart;
    addDebugLog(`frame timing: zxing=${zxingMs.toFixed(0)}ms persp=${perspMs.toFixed(0)}ms align=${findMs.toFixed(0)}ms`);
    if (!best) return { kind: 'fail', reason: 'alignment failed', overlay: ['Aligning…', '#037a3f', 'Hold steady…'] };
    if (best.ecl >= 0) lockedCandidateRef.current = { version: best.version, eclIdx: best.ecl };

    if (wqr) {
      // Read the bits exactly as the API doc describes; the server scores them.
      const { luma, size } = canvasToLuma(best.canonical);
      const { bits, scores } = readWatermark(luma, size, best.modules, wqr.pairs);
      const mask = best.blackMask && best.blackMask.length === bits.length ? best.blackMask : undefined;
      // Mean |coefficient difference| over the black modules: how strongly the watermark reads (the signed
      // avgDiff needs the reference bits, which stay on the server).
      let avgAbsDiff: number | undefined;
      if (mask) {
        let sum = 0, n = 0;
        for (let i = 0; i < mask.length; i++) if (mask[i] === '1') { sum += Math.abs(scores[i]); n++; }
        avgAbsDiff = n ? Number((sum / n).toFixed(2)) : undefined;
      }
      return { kind: 'bits', bits, best, mask, avgAbsDiff };
    }

    // Watermark grid is independent of module count (generation's
    // resize-then-delta architecture): resize the aligned symbol to
    // gridSize*8 before extracting.
    // Secure DM: best.modules is already the block grid and the canonical is
    // the whole canvas (at 2x) — canvasToYChannel below scales it to canvasPx.
    const gridSize = dmLayout ? best.modules : configRef.current.gridSize ?? best.modules;
    const canonicalPx = gridSize * BLOCK_PX;
    let extractionCanvas = best.canonical;
    if (gridSize !== best.modules) {
      const resized = document.createElement('canvas');
      resized.width = canonicalPx;
      resized.height = canonicalPx;
      resized.getContext('2d')!.drawImage(best.canonical, 0, 0, canonicalPx, canonicalPx);
      extractionCanvas = resized;
    }

    const yChannel = canvasToYChannel(extractionCanvas, canonicalPx);
    const scannedBits = extractBits(yChannel, canonicalPx);
    const expectedBits = getExpectedBits(identifier, gridSize * gridSize);
    let mismatches = 0;
    const len = Math.min(scannedBits.length, expectedBits.length);
    for (let i = 0; i < len; i++) if (scannedBits[i] !== expectedBits[i]) mismatches++;
    return { kind: 'ber', ber: (mismatches / len) * 100, best, gridSize, scanned: scannedBits, expected: expectedBits, cropped: croppedQR, yChannel };
  };

  /** Shrink by averaging: exact 2x halvings (each a 2x2 box average) while still 2x+ too big, then one final resize. */
  const shrinkAveraged = (src: HTMLCanvasElement, w: number, h: number): HTMLCanvasElement => {
    let cur = src;
    while (cur.width >= w * 2 && cur.height >= h * 2) {
      const next = document.createElement('canvas');
      next.width = Math.round(cur.width / 2);
      next.height = Math.round(cur.height / 2);
      next.getContext('2d')!.drawImage(cur, 0, 0, next.width, next.height);
      cur = next;
    }
    if (cur.width === w && cur.height === h && cur !== src) return cur;
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const c = out.getContext('2d', { willReadFrequently: true })!;
    c.imageSmoothingEnabled = true;
    c.imageSmoothingQuality = 'high';
    c.drawImage(cur, 0, 0, w, h);
    return out;
  };

  const describe = (best: DetectAttempt) => (optsRef.current.symbology === 'dm' ? `DM v${best.version}` : `v${best.version}`);

  const processFrame = async () => {
    if (!shouldContinueRef.current || processingRef.current || !videoRef.current || !captureContextRef.current) return;
    const now = Date.now();
    if (now - lastProcessedTime.current < FRAME_INTERVAL_MS) {
      animationFrameId.current = requestAnimationFrame(processFrame);
      return;
    }
    processingRef.current = true;
    lastProcessedTime.current = now;

    try {
      const video = videoRef.current;
      const canvas = captureCanvasRef.current!;
      const ctx = captureContextRef.current;
      if (!video.videoWidth || !video.videoHeight) return;
      if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
      }
      ctx.drawImage(video, 0, 0);

      // robustDetect: never enlarge the frame for zxing (a square 1080 feed was being scaled UP to 1200, pushing the
      // QR to ~670 px), and shrink by averaging instead of sampling (sampling keeps all the sensor noise).
      const fitScale = Math.min(ZXING_DETECTION_SIZE / video.videoWidth, ZXING_DETECTION_SIZE / video.videoHeight);
      const robust = !!optsRef.current.robustDetect;
      const detScale = robust ? Math.min(1, fitScale) : fitScale;
      const detW = Math.round(video.videoWidth * detScale);
      const detH = Math.round(video.videoHeight * detScale);
      if (!detectionCanvasRef.current) detectionCanvasRef.current = document.createElement('canvas');
      const detCanvas = detectionCanvasRef.current;
      if (detCanvas.width !== detW || detCanvas.height !== detH) {
        detCanvas.width = detW;
        detCanvas.height = detH;
        detectionContextRef.current = detCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (!detectionContextRef.current) detectionContextRef.current = detCanvas.getContext('2d', { willReadFrequently: true });
      if (robust) detectionContextRef.current!.drawImage(shrinkAveraged(canvas, detW, detH), 0, 0);
      else detectionContextRef.current!.drawImage(video, 0, 0, detW, detH);
      const smallImageData = detectionContextRef.current!.getImageData(0, 0, detW, detH);

      const tZxingStart = performance.now();
      let detResult = await scanWithZxingWasm(smallImageData);
      // robustDetect retry: an averaged (smoothed) copy where the QR is ~300 px, the size zxing finds noisy codes at.
      // Bench, 160 low-end-style frames: before 107/160 found, with this 156/160 (~250 px was too small: 86/160).
      let usedScale = detScale;
      if (!detResult && robust && optsRef.current.symbology !== 'dm') {
        const retryScale = Math.min(detScale, 310 / sizeRange().ideal);
        if (retryScale < detScale * 0.9) {
          const rw = Math.max(1, Math.round(video.videoWidth * retryScale)), rh = Math.max(1, Math.round(video.videoHeight * retryScale));
          const rc = shrinkAveraged(canvas, rw, rh);
          detResult = await scanWithZxingWasm(rc.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, rw, rh));
          if (detResult) usedScale = retryScale;
        }
      }
      if (robust) {
        const st = detectStatsRef.current;
        if (!detResult) st.missed++;
        else if (usedScale === detScale) st.first++;
        else st.retry++;
        const total = st.first + st.retry + st.missed;
        if (total % 25 === 0) addDebugLog(`detection: ${st.first + st.retry}/${total} frames found (${st.first} first pass, ${st.retry} on the shrunk retry, ${st.missed} not found)`);
      }
      const zxingMs = performance.now() - tZxingStart;
      if (!shouldContinueRef.current) return;
      if (!detResult) {
        // Code gone for ~0.6s (3 frames at 200ms) — drop the stale guide.
        missedFramesRef.current++;
        if (optsRef.current.autoZoom && missedFramesRef.current >= 10 && zoomBaseRef.current > 0 && Math.abs(zoomNowRef.current - zoomBaseRef.current) > 0.01 && trackRef.current) {
          // Code lost for ~2 s after an auto-zoom step: go back to the band's own zoom and start over.
          try {
            await trackRef.current.applyConstraints({ advanced: [{ zoom: zoomBaseRef.current }] } as any);
            zoomNowRef.current = zoomBaseRef.current;
            lastZoomAtRef.current = Date.now();
            sizeVoteRef.current = { side: 0, n: 0 };
            setZoomLevel(zoomBaseRef.current);
            addDebugLog(`auto-zoom: code lost, back to ${zoomBaseRef.current.toFixed(2)}x`, 'warn');
          } catch (e) {
            console.error('auto-zoom reset failed:', e);
          }
          missedFramesRef.current = 0;
        }
        if (optsRef.current.htmlGuide && missedFramesRef.current >= 3) setGuideIfChanged(null);
        if (zxingMs > 150) addDebugLog(`zxing decode took ${zxingMs.toFixed(0)}ms (no ${markerName} found)`, 'warn');
        drawOverlay('Searching…', '#037a3f', 'Scanning…');
        return;
      }

      missedFramesRef.current = 0;
      const result: QRScanResult = { ...detResult, cornerPoints: detResult.cornerPoints.map((p) => ({ x: p.x / usedScale, y: p.y / usedScale })) };
      const { acceptText, checkText } = configRef.current;
      if (acceptText && !acceptText(result.data)) {
        drawOverlay(`Different ${markerName} code — scan the one for this page`, '#ad3b00');
        return;
      }
      let frameIdentifier = configRef.current.identifier;
      const { identifierFromText, lockedMismatchText } = configRef.current;
      const { onlyVersion, versionMismatchText } = configRef.current;
      let reason = checkText ? checkText(result.data) : null;
      if (!reason && onlyVersion && result.version !== onlyVersion) reason = versionMismatchText ?? `Version ${result.version ?? '?'} code — only version ${onlyVersion} is read`;
      if (!reason && identifierFromText) {
        const id = identifierFromText(result.data);
        if (!id) reason = lockedMismatchText ?? 'Unreadable code';
        else if (lockedIdentifierRef.current && id !== lockedIdentifierRef.current) reason = lockedMismatchText ?? 'Different code in view';
        else frameIdentifier = id;
      }
      if (checkText || identifierFromText || onlyVersion) {
        setTextError(reason);
        if (reason) {
          clearOverlay();
          return;
        }
      }

      const pts = result.cornerPoints;
      const avgSide =
        (Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y) +
          Math.hypot(pts[2].x - pts[1].x, pts[2].y - pts[1].y) +
          Math.hypot(pts[3].x - pts[2].x, pts[3].y - pts[2].y) +
          Math.hypot(pts[0].x - pts[3].x, pts[0].y - pts[3].y)) /
        4;
      const gate = sizeRange();
      if (optsRef.current.autoZoom && (avgSide < gate.min || avgSide > gate.max) && zoomNowRef.current > 0 && trackRef.current) {
        // Let the previous zoom step settle (the next frames still show the old zoom) before judging the size again.
        if (Date.now() - lastZoomAtRef.current < 450) return;
        // A size is trusted only when two frames in a row agree, and a reading that would need a huge zoom jump (a partial
        // or false detection) is ignored, so one bad frame can't throw the code out of view.
        const vote = sizeVoteRef.current;
        if (vote.side > 0 && Math.abs(avgSide - vote.side) / vote.side < 0.06) vote.n++;
        else { vote.side = avgSide; vote.n = 1; }
        const factor = gate.ideal / avgSide;
        // A small correction (within 30%) is acted on at once; a bigger one needs two agreeing frames first.
        const plausible = factor > 0.7 && factor < 1.3;
        if ((plausible || vote.n >= 2) && factor > 0.6 && factor < 1.7) {
          const { min: zMin, max: zMax } = zoomLimitsRef.current;
          const target = Math.min(zMax, Math.max(zMin, zoomNowRef.current * factor));
          if (Math.abs(target - zoomNowRef.current) / zoomNowRef.current > 0.02) {
            try {
              await trackRef.current.applyConstraints({ advanced: [{ zoom: target }] } as any);
              zoomNowRef.current = target;
              lastZoomAtRef.current = Date.now();
              vote.n = 0;
              setZoomLevel(target);
              addDebugLog(`auto-zoom: code ${Math.round(avgSide)}px, wanted ~${gate.ideal}px -> zoom ${target.toFixed(2)}x`);
              return;
            } catch (e) {
              console.error('auto-zoom failed:', e);
            }
          }
        } else if (vote.n < 2) {
          return;
        }
      }
      if (avgSide < gate.min) {
        showPositionGuide('Move closer', '#3b14b8');
        return;
      }
      if (avgSide > gate.max) {
        showPositionGuide('Move back', '#ad3b00');
        return;
      }
      const { centerZoneFraction } = optsRef.current;
      if (centerZoneFraction) {
        // Same rule as the QR Fingerprint scanner (centre inside the middle
        // square), with the zone scaled to this feed instead of a fixed 1000px.
        const zone = Math.min(video.videoWidth, video.videoHeight) * centerZoneFraction;
        const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4;
        const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4;
        if (Math.abs(cx - video.videoWidth / 2) > zone / 2 || Math.abs(cy - video.videoHeight / 2) > zone / 2) {
          showPositionGuide(`Center the ${optsRef.current.symbology === 'dm' ? 'DM' : 'QR'} Code`, '#800e83');
          return;
        }
      }

      const a = await analyze(canvas, result, zxingMs, frameIdentifier);
      if (!shouldContinueRef.current) return;
      if (a.kind === 'fail') {
        if (a.overlay) drawOverlay(...a.overlay);
        if (a.reason === 'alignment failed') countAttempt();
        return;
      }

      if (a.kind === 'bits') {
        // WQR / WDM: collect the bit string, no scoring here. Lock to the first code seen.
        const { onComplete, maxBerFrames } = optsRef.current;
        const firstBits = frameRecordsRef.current[0]?.bits;
        if (firstBits && a.bits.length !== firstBits.length) {
          // The server wants one grid*grid length per request: never mix sizes (a bad read of the grid would 400 the whole scan).
          addDebugLog(`frame skipped: ${a.bits.length} bits, this scan is on ${firstBits.length}`, 'warn');
          return;
        }
        if (configRef.current.identifierFromText && !lockedIdentifierRef.current) {
          lockedIdentifierRef.current = frameIdentifier;
          addDebugLog(`scan locked to code ${frameIdentifier.slice(0, 60)}`);
        }
        frameRecordsRef.current.push({ ber: NaN, version: a.best.version, modules: a.best.modules, rho: a.best.rho, timestamp: new Date().toISOString(), bits: a.bits, ...(a.mask ? { mask: a.mask } : {}), ...(a.avgAbsDiff !== undefined ? { avgAbsDiff: a.avgAbsDiff } : {}) });
        const frames = frameRecordsRef.current;
        setCollectedFrames(frames.length);
        optsRef.current.onFrame?.(frames[frames.length - 1], frames.length - 1, frameIdentifier);
        addDebugLog(`WQR frame ${frames.length}/${maxBerFrames}: v${a.best.version} rho=${a.best.rho.toFixed(3)} ${a.bits.length} bits (${a.bits.split('1').length - 1} ones)`);
        if (frames.length >= maxBerFrames && onComplete) {
          addDebugLog(`scan complete after ${frames.length} frame(s)`, 'success');
          stopCamera();
          setStatus('complete');
          onComplete({ identifier: frameIdentifier, passed: false, bestBer: NaN, frames: [...frames] });
          return;
        }
        if (Number.isFinite(maxBerFrames)) {
          const pct = Math.round((frames.length / maxBerFrames) * 100);
          showPositionGuide(optsRef.current.technicalOverlay ? `Scanning... ${pct}% (rho ${a.best.rho.toFixed(2)})` : `Scanning... ${pct}%`, '#037a3f', pct);
        }
        return;
      }

      const { best, gridSize } = a;
      let ber = a.ber;
      let measures: HybridMeasures | undefined;
      const { hybrid } = configRef.current;
      if (hybrid) {
        const r = hybrid.evaluate({ text: result.data, identifier: frameIdentifier, scanned: a.scanned, expected: a.expected, cropped: a.cropped, warp: best.warp, modules: best.modules, rho: best.rho, yChannel: a.yChannel });
        ber = r.ber;
        measures = r.measures;
        if (r.note) addDebugLog(r.note, r.failed ? 'warn' : 'info');
      }
      const { thresholdPct } = configRef.current;
      addDebugLog(`${describe(best)} (${best.modules}x${best.modules} modules) grid=${gridSize}x${gridSize} BER=${ber.toFixed(2)}% threshold=${thresholdPct}%`);
      setBestSoFar((prev) => (!prev || ber < prev.ber ? { ber, version: best.version } : prev));

      const { onComplete, maxBerFrames } = optsRef.current;
      if (onComplete) {
        if (configRef.current.identifierFromText && !lockedIdentifierRef.current) {
          lockedIdentifierRef.current = frameIdentifier;
          addDebugLog(`scan locked to code ${frameIdentifier}`);
        }
        frameRecordsRef.current.push({ ber, version: best.version, modules: best.modules, rho: best.rho, timestamp: new Date().toISOString(), ...(measures ? { measures } : {}) });
        const frames = frameRecordsRef.current;
        const passed = ber <= thresholdPct;
        if (passed || frames.length >= maxBerFrames) {
          addDebugLog(`scan complete after ${frames.length} scored frame(s): ${passed ? 'within' : 'never within'} threshold ${thresholdPct}%`, passed ? 'success' : 'warn');
          stopCamera();
          setStatus('complete');
          onComplete({ identifier: frameIdentifier, passed, bestBer: Math.min(...frames.map((f) => f.ber)), frames: [...frames] });
          return;
        }
        if (optsRef.current.progressOverlay && Number.isFinite(maxBerFrames)) {
          const pct = Math.round((frames.length / maxBerFrames) * 100);
          showPositionGuide(
            optsRef.current.technicalOverlay ? `Scanning... ${pct}% (BER ${ber.toFixed(1)}%)` : `Scanning... ${pct}%`,
            '#037a3f',
            pct,
          );
        } else {
          drawOverlay(`Checking… frame ${frames.length}/${maxBerFrames} BER ${ber.toFixed(1)}%`, '#037a3f', 'Scanning…');
        }
        return;
      }

      if (ber <= thresholdPct) {
        addDebugLog(`GENUINE — BER ${ber.toFixed(2)}% <= ${thresholdPct}%`, 'success');
        stopCamera();
        setGenuineResult({ ber, version: best.version, modules: best.modules, gridSize });
        setStatus('genuine');
        return;
      }

      drawOverlay(`Checking… ${describe(best)} BER ${ber.toFixed(1)}%`, '#037a3f', 'Scanning…');
      countAttempt();
    } catch (err) {
      addDebugLog(`processFrame error: ${err instanceof Error ? err.message : String(err)}`, 'error');
    } finally {
      processingRef.current = false;
      if (shouldContinueRef.current) animationFrameId.current = requestAnimationFrame(processFrame);
    }
  };

  /**
   * Test path without a camera: same pipeline on a still image (size gate
   * skipped). A digital PNG straight from generation has no quiet zone and
   * may be small, so pad and upscale it (nearest-neighbour) first.
   */
  const checkImage = async (file: File, config: ScanConfig): Promise<ImageCheckResult> => {
    configRef.current = config;
    expectedBitsCache.current.clear();
    dmRefCache.current.clear();
    addDebugLog(`=== checking uploaded image: ${file.name} (identifier="${config.identifier}" grid=${config.gridSize ?? 'auto'}) ===`);
    openCVInit();
    zxingWasmInit();

    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const scale = Math.max(1, Math.floor(DETECT_IDEAL_SIZE / Math.max(img.width, img.height)));
      const pad = Math.round(Math.max(img.width, img.height) * scale * 0.15);
      const canvas = document.createElement('canvas');
      canvas.width = img.width * scale + pad * 2;
      canvas.height = img.height * scale + pad * 2;
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, pad, pad, img.width * scale, img.height * scale);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);

      // zxing-wasm / OpenCV may still be downloading on first use.
      let detResult: QRScanResult | null = null;
      let zxingMs = 0;
      for (let i = 0; i < 40 && !detResult; i++) {
        if (zxingWasmLib.current && (optsRef.current.fast || (window as any).cv?.getPerspectiveTransform)) {
          const t0 = performance.now();
          detResult = await scanWithZxingWasm(imageData);
          zxingMs = performance.now() - t0;
          if (detResult || i >= 30) break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!detResult) return { ok: false, message: `No ${markerName} found in the image.` };
      addDebugLog(`decoded "${detResult.data}" version=${detResult.version}${detResult.mirrored ? ' (mirrored)' : ''}`);
      if (config.onlyVersion && detResult.version !== config.onlyVersion) return { ok: false, message: `Decoded "${detResult.data}" but it is a version ${detResult.version ?? '?'} QR — only version ${config.onlyVersion} is read.` };

      const a = await analyze(canvas, detResult, zxingMs, config.identifierFromText?.(detResult.data) ?? config.identifier);
      if (a.kind === 'fail') return { ok: false, message: `Decoded "${detResult.data}" but ${a.reason}.` };
      if (a.kind === 'bits') return { ok: true, message: `WQR read ${a.bits.length} bits (rho ${a.best.rho.toFixed(3)}); the server scores them.` };
      const genuine = a.ber <= config.thresholdPct;
      const msg = `${describe(a.best)} (${a.best.modules}x${a.best.modules}) grid=${a.gridSize}x${a.gridSize} rho=${a.best.rho.toFixed(3)} BER=${a.ber.toFixed(2)}% → ${genuine ? 'GENUINE' : 'not genuine'} (threshold ${config.thresholdPct}%)`;
      addDebugLog(msg, genuine ? 'success' : 'warn');
      return { ok: true, message: msg, ber: a.ber, genuine };
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      addDebugLog(`image check error: ${message}`, 'error');
      return { ok: false, message };
    } finally {
      URL.revokeObjectURL(url);
    }
  };

  const start = (config: ScanConfig) => {
    stopCamera();
    configRef.current = config;
    expectedBitsCache.current.clear();
    dmRefCache.current.clear();
    sdmRefCache.current.clear();
    wqrRefCache.current.clear();
    lockedCandidateRef.current = null;
    lockedIdentifierRef.current = null;
    attemptCountRef.current = 0;
    frameRecordsRef.current = [];
    setCollectedFrames(0);
    setAttemptCount(0);
    setBestSoFar(null);
    setGenuineResult(null);
    setErrorMessage('');
    setTextError(null);
    idealResolutionRef.current = MIN_CAMERA_RESOLUTION;
    setStatus('scanning');
    detectStatsRef.current = { first: 0, retry: 0, missed: 0 };
    addDebugLog(`=== starting scan (identifier="${config.identifier}" threshold=${config.thresholdPct}% grid=${config.gridSize ?? 'auto'}) ===`);
    openCVInit();
    zxingWasmInit();
    void startCamera();
  };

  const stop = () => {
    stopCamera();
    setStatus('idle');
  };

  /**
   * Complete the scan now with the frames collected so far (WQR wall-clock cap:
   * the server accepts 1-100 frames). Returns false if there is nothing to send yet.
   */
  const finishNow = (): boolean => {
    const frames = frameRecordsRef.current;
    const { onComplete } = optsRef.current;
    if (!frames.length || !onComplete || !shouldContinueRef.current) return false;
    addDebugLog(`scan cut short after ${frames.length} frame(s) (time cap)`, 'warn');
    stopCamera();
    setStatus('complete');
    onComplete({ identifier: lockedIdentifierRef.current ?? '', passed: false, bestBer: NaN, frames: [...frames] });
    return true;
  };

  /** Debug panel: restart the camera on a specific back lens (same scan, counters kept). */
  const switchCamera = (deviceId: string) => {
    forcedDeviceIdRef.current = deviceId;
    if (!shouldContinueRef.current) return;
    stopCamera();
    void startCamera();
  };

  // Keep the on-screen guide in step with a debug-edited size range.
  const idealPx = options.sizeRange?.ideal;
  useEffect(() => {
    if (idealPx && nativeMinRef.current > 0) setGuidePx(idealPx * (CAMERA_DISPLAY_PX / nativeMinRef.current));
  }, [idealPx]);

  return {
    videoRef,
    overlayCanvasRef,
    status,
    errorMessage,
    genuineResult,
    cameraPermissionDenied,
    cameraResolutionTooLow,
    guidePx,
    zoomLevel,
    zoomRange,
    handleZoomChange,
    attemptCount,
    bestSoFar,
    debugLogs,
    clearDebugLogs,
    start,
    stop,
    finishNow,
    collectedFrames,
    checkImage,
    textError,
    guide,
    cameraInitialising,
    backCameras,
    selectedDeviceId,
    switchCamera,
  };
}
