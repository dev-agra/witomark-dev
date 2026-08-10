/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import React, { useRef, useState, useEffect, useCallback, use } from "react";
import { RefreshCw, Loader } from "lucide-react";
import { Coordinates, checkLocationPermission } from "@/utils/location";
import { useLocationManager } from "@/hooks/useLocationManager";
import { useDebug } from "@/lib/debug-context";
import { baseURL } from "@/utils/constants";
import PermissionStatus from "@/components/PermissionStatus";
import ActiveQRLandingPage from "@/components/ActiveQRLandingPage";
import InActiveQRLandingPage from "@/components/InActiveQRLandingPage";
import {
  selectBestCamera as selectBestCameraShared,
  CameraCapabilityResult,
  MIN_CAMERA_RESOLUTION,
} from "@/lib/camera";
import { drawGuideMessage } from "@/lib/scanner-ui";
import { encodeFrames } from "@/lib/frame-encoding";
import { cvTracker } from "@/lib/cv-utils";

declare global {
  interface Window { cv: any; }
}

const MARKER_SIZE_MAP: Record<string, { markerSize: number; borderWidth: number; whiteBorderWidth: number; smallBlackSquareSize: number; alignmentMultiple: number; alignmentSize: number }> = {
  a: { markerSize: 152, borderWidth: 13, whiteBorderWidth: 11, smallBlackSquareSize: 26, alignmentMultiple: 3, alignmentSize: 456 },
  b: { markerSize: 145, borderWidth: 13, whiteBorderWidth: 10, smallBlackSquareSize: 25, alignmentMultiple: 3, alignmentSize: 435 },
  c: { markerSize: 140, borderWidth: 12, whiteBorderWidth: 10, smallBlackSquareSize: 24, alignmentMultiple: 4, alignmentSize: 560 },
  d: { markerSize: 134, borderWidth: 12, whiteBorderWidth: 10, smallBlackSquareSize: 23, alignmentMultiple: 4, alignmentSize: 536 },
  e: { markerSize: 129, borderWidth: 11, whiteBorderWidth:  9, smallBlackSquareSize: 22, alignmentMultiple: 4, alignmentSize: 516 },
  f: { markerSize: 125, borderWidth: 11, whiteBorderWidth:  9, smallBlackSquareSize: 21, alignmentMultiple: 4, alignmentSize: 500 },
  g: { markerSize: 120, borderWidth: 10, whiteBorderWidth:  9, smallBlackSquareSize: 21, alignmentMultiple: 4, alignmentSize: 480 },
  h: { markerSize: 116, borderWidth: 10, whiteBorderWidth:  8, smallBlackSquareSize: 20, alignmentMultiple: 4, alignmentSize: 464 },
  i: { markerSize: 112, borderWidth: 10, whiteBorderWidth:  8, smallBlackSquareSize: 19, alignmentMultiple: 4, alignmentSize: 448 },
  j: { markerSize: 109, borderWidth:  9, whiteBorderWidth:  8, smallBlackSquareSize: 19, alignmentMultiple: 5, alignmentSize: 545 },
  k: { markerSize: 106, borderWidth:  9, whiteBorderWidth:  8, smallBlackSquareSize: 18, alignmentMultiple: 5, alignmentSize: 530 },
  l: { markerSize: 102, borderWidth:  9, whiteBorderWidth:  7, smallBlackSquareSize: 18, alignmentMultiple: 5, alignmentSize: 510 },
  m: { markerSize: 100, borderWidth:  9, whiteBorderWidth:  7, smallBlackSquareSize: 17, alignmentMultiple: 5, alignmentSize: 500 },
  n: { markerSize:  97, borderWidth:  8, whiteBorderWidth:  7, smallBlackSquareSize: 17, alignmentMultiple: 5, alignmentSize: 485 },
  o: { markerSize:  94, borderWidth:  8, whiteBorderWidth:  7, smallBlackSquareSize: 16, alignmentMultiple: 5, alignmentSize: 470 },
  p: { markerSize:  92, borderWidth:  8, whiteBorderWidth:  7, smallBlackSquareSize: 16, alignmentMultiple: 5, alignmentSize: 460 },
  q: { markerSize:  89, borderWidth:  8, whiteBorderWidth:  6, smallBlackSquareSize: 15, alignmentMultiple: 6, alignmentSize: 534 },
  r: { markerSize:  87, borderWidth:  8, whiteBorderWidth:  6, smallBlackSquareSize: 15, alignmentMultiple: 6, alignmentSize: 522 },
  s: { markerSize:  85, borderWidth:  7, whiteBorderWidth:  6, smallBlackSquareSize: 15, alignmentMultiple: 6, alignmentSize: 510 },
  t: { markerSize:  83, borderWidth:  7, whiteBorderWidth:  6, smallBlackSquareSize: 14, alignmentMultiple: 6, alignmentSize: 498 },
};

// ─── ECC helpers ─────────────────────────────────────────────────────────────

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

const DEFAULT_MIN_PX    = 500;
const DEFAULT_MAX_PX    = 700;
const DEFAULT_TARGET_PX = 600;
const MAX_FRAMES        = 20;
const CENTER_ZONE       = 1000;

interface Product {
  productName?: string;
  productDetails?: string;
  productImages?: string[];
  status: string;
  companyName?: string;
  companyLogo?: string;
  cobranding?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────────

const CMCompanyPage = ({ params }: { params: Promise<{ company_code: string; markerSizeLetter: string }> }) => {
  const { company_code: companyId, markerSizeLetter } = use(params);
  const sizeConfig = MARKER_SIZE_MAP[markerSizeLetter];
  const isValidLetter = Boolean(sizeConfig);

  const videoRef    = useRef<HTMLVideoElement>(null);
  const canvasRef   = useRef<HTMLCanvasElement>(null);
  const overlayRef  = useRef<HTMLCanvasElement>(null);

  const [showScanner, setShowScanner] = useState<boolean>(false);
  const [product, setProduct] = useState<Product | null>(null);

  const [status, setStatus] = useState<"init"|"capturing"|"processing"|"done"|"error">("init");
  // Capture count is read from capturedFramesRef.current.length so the rAF loop
  // closure stays fresh; no React state needed.
  const [videoDimensions, setVideoDimensions] = useState<{width:number;height:number}|null>(null);
  const [zoomLevel, setZoomLevel]   = useState(1);
  const [zoomRange, setZoomRange]   = useState({ min: 1, max: 8 });
  const activeTrackRef = useRef<MediaStreamTrack | null>(null);

  type AuthVerdict = 'genuine' | 'counterfeit' | 'genuine_test' | 'counterfeit_test' | 'recorded' | null;
  const [authResult, setAuthResult] = useState<AuthVerdict>(null);
  const [referenceId, setReferenceId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const location = useLocationManager();
  const { isDebug, addLog, logs } = useDebug();

  const [backCameraDevices, setBackCameraDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [uiSelectedDeviceId, setUiSelectedDeviceId] = useState<string | null>(null);
  const [bestCameraId, setBestCameraId] = useState<string | null>(null);
  const [locationPermissionDenied, setLocationPermissionDenied] = useState<boolean>(false);
  const [cameraPermissionDenied, setCameraPermissionDenied] = useState<boolean>(false);
  const [isFlashOn, setIsFlashOn] = useState<boolean>(false);
  const [slowNetworkWarning, setSlowNetworkWarning] = useState<boolean>(false);

  const idealResolutionRef = useRef<number>(3000);

  const [showDebug, setShowDebug] = useState(false);
  const [referenceUrl, setReferenceUrl] = useState<string | null>(null);
  const [debugPipeline, setDebugPipeline] = useState<{
    capturedUrl: string; perspectiveUrl: string; orientedUrl: string; eccAlignedUrl: string;
  } | null>(null);
  const lastTapRef = useRef<number>(0);
  const handleDoubleTap = useCallback(() => {
    const now = Date.now();
    if (now - lastTapRef.current < 350) setShowDebug(v => !v);
    lastTapRef.current = now;
  }, []);

  const isRunning          = useRef(false);
  const cvReady            = useRef(false);
  const consecutiveRef     = useRef(0);
  const animationFrameId   = useRef<number|null>(null);
  const referenceCanvasRef = useRef<HTMLCanvasElement|null>(null);
  const refGrayNormRef     = useRef<Float32Array|null>(null);
  const zoomPendingRef     = useRef(false);
  const zoomLatestRef      = useRef(1);
  // Debounces track.onmute — see applyDesiredConstraints's comment for why
  // mute alone must not be treated as a hard failure.
  const muteGraceTimerRef  = useRef<ReturnType<typeof setTimeout> | null>(null);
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

  // ─── Helpers ──────────────────────────────────────────────────────────────

  const handleError = (msg: string, code: string) => {
    console.error(`[CM Error] ${code}: ${msg}`);
    addLog(`[ERROR] ${code}: ${msg}`);
    setErrorMsg(msg);
  };

  // ─── Product fetch ────────────────────────────────────────────────────────

  // Company (qrcompany-style): GET /company/cm-company-details/{code} → generic
  // company landing (hero/logo). Mapped to a synthetic "Active" product so the
  // shared landing renders the company hero (no per-product name/details).
  useEffect(() => {
    if (!isValidLetter) return;
    (async () => {
      try {
        const response = await fetch(
          `${baseURL}/company/cm-company-details/${companyId}`,
        );
        const data = await response.json();
        setProduct({
          status: "Active",
          productImages: data.generic_landing_page_image
            ? [data.generic_landing_page_image]
            : [],
          companyName: data.name,
          companyLogo: data.company_logo,
          cobranding: data.cobranding ?? true,
        });
      } catch (error) {
        console.error("Error fetching company:", error);
        setProduct({ status: "Invalid" });
      }
    })();
  }, [companyId, isValidLetter]);

  // ─── Reference canvas (marker template) ──────────────────────────────────

  useEffect(() => {
    if (!isValidLetter || !sizeConfig) return;
    const { alignmentSize, alignmentMultiple, borderWidth, whiteBorderWidth, smallBlackSquareSize } = sizeConfig;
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
    referenceCanvasRef.current = c;
    refGrayNormRef.current = null;
    setReferenceUrl(c.toDataURL());
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isValidLetter]);

  // ─── OpenCV load with slow-network warning ───────────────────────────────

  useEffect(() => {
    if (!showScanner) return;
    if (window.cv?.Mat) { cvReady.current = true; setStatus('capturing'); return; }

    let warningTimer: ReturnType<typeof setTimeout> | null = null;
    let failTimer: ReturnType<typeof setTimeout> | null = null;
    let check: ReturnType<typeof setInterval> | null = null;

    const cleanup = () => {
      if (warningTimer) clearTimeout(warningTimer);
      if (failTimer) clearTimeout(failTimer);
      if (check) clearInterval(check);
    };

    const script = document.createElement('script');
    script.src = 'https://docs.opencv.org/4.8.0/opencv.js';
    script.async = true;
    script.onload = () => {
      check = setInterval(() => {
        if (window.cv?.Mat) {
          cvReady.current = true;
          cleanup();
          setSlowNetworkWarning(false);
          setStatus('capturing');
        }
      }, 100);
    };

    warningTimer = setTimeout(() => {
      if (!cvReady.current) setSlowNetworkWarning(true);
    }, 30_000);

    failTimer = setTimeout(() => {
      if (!cvReady.current) {
        cleanup();
        setSlowNetworkWarning(false);
        handleError(
          "OpenCV failed to load. Please check your connection and try refreshing the page.",
          "opencv_load_failed",
        );
        setStatus('error');
      }
    }, 90_000);

    document.body.appendChild(script);
    return () => {
      cleanup();
      if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
    };
  }, [showScanner]);

  // ─── Permission + camera bootstrap when scanner starts ───────────────────

  useEffect(() => {
    if (!showScanner) return;
    (async () => {
      const hasLocation = await checkLocationPermission();
      if (!hasLocation) {
        setLocationPermissionDenied(true);
        handleError(
          "Location access is needed to verify this product. Please enable it in your settings.",
          "location_permission_error",
        );
        return;
      }
      setLocationPermissionDenied(false);
      setTimeout(() => location.prefetch(addLog), 300);
    })();
  }, [showScanner]);

  useEffect(() => {
    if (status === 'capturing' && cvReady.current && showScanner) startCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, showScanner]);

  useEffect(() => {
    if (selectedDeviceId) changeStream(selectedDeviceId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDeviceId]);

  // ─── Camera ──────────────────────────────────────────────────────────────

  const selectBestCamera = async (
    devices: MediaDeviceInfo[],
  ): Promise<{ deviceId: string; zoomOverride: number | null }> => {
    const result = await selectBestCameraShared(
      devices,
      (_results: CameraCapabilityResult[]) => { /* capabilities logged by helper */ },
      (message, reason) => handleError(message, reason),
    );
    if (result.deviceId) {
      if (result.maxResolution !== null) {
        idealResolutionRef.current = result.maxResolution;
      }
      setBestCameraId(result.deviceId);
    }
    return { deviceId: result.deviceId, zoomOverride: result.zoomOverride };
  };

  // THE fix for zoom not surviving a screen lock (same root cause found and
  // fixed on TS Fingerprint — see src/app/ts/all/page.tsx for the full
  // writeup this is ported from).
  //
  // applyConstraints() REPLACES the track's whole constraint set, it doesn't
  // merge into it. applyTrackTuning applied zoom, then focusMode, then torch
  // as THREE separate calls (below), which left the track's stored set as
  // {torch: false} alone — zoom and focusMode were gone from it. The
  // hardware stayed correctly configured for the moment (nothing actively
  // drags it back), which is why this looked fine right up until the camera
  // session restarted.
  //
  // And it does restart: browsers are spec-permitted to reset zoom/focus to
  // default whenever the capture session restarts internally, which is
  // exactly what happens when the OS reclaims the camera on screen lock and
  // the browser quietly recreates the session on unlock. On that restart the
  // browser re-applies the track's STORED constraint set — which no longer
  // mentions zoom or focusMode — so both land back on their defaults.
  //
  // So: every applyConstraints call sends the FULL desired set (zoom,
  // focusMode, and torch together), keeping zoom permanently in the stored
  // set. Then the browser's own restore puts it back for us, with no timing
  // games needed. This is a pure "talk to the browser" primitive — no state
  // updates — so the mute/resume reassert logic below can call it without
  // visibly flickering the zoom slider between a nudge value and the target.
  const applyDesiredConstraints = (track: MediaStreamTrack, zoomOverride?: number) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- vendor extensions (zoom/focusMode/torch) aren't in the standard MediaTrackCapabilities type
    const caps = track.getCapabilities() as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const set: any = {};
    if (caps?.zoom) {
      const target = zoomOverride ?? zoomLatestRef.current;
      set.zoom = Math.min(target, caps.zoom.max ?? target);
    }
    const modes: string[] = caps?.focusMode ?? [];
    const mode = modes.includes('continuous') ? 'continuous' : modes.includes('auto') ? 'auto' : null;
    if (mode) set.focusMode = mode;
    if (caps?.torch) set.torch = false;
    if (Object.keys(set).length === 0) return Promise.resolve();
    return track.applyConstraints({ advanced: [set] });
  };

  // Belt-and-braces on top of the constraint-set fix above, for devices whose
  // restore doesn't reinstate zoom/focus even with them in the stored set.
  // Two-step apply: a plain re-apply of the SAME value the browser already
  // believes is set can be silently treated as a no-op, so this nudges to a
  // different value first to force the pipeline to actually re-program the
  // hardware, then applies the real target. Retries a couple of times since
  // the camera pipeline's internal restart can land AFTER the first attempt
  // and clobber it.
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
        // SecurityError if the page wasn't "fully visible" yet by the browser's own check — the retry covers it
        addLog(`[RESUME] attempt ${attempt} threw: ${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}`);
      }
      if (attempt < MAX_ATTEMPTS) setTimeout(tryApply, RETRY_MS);
    };
    tryApply();
  };

  // Debounces track.onmute. `mute` fires on ANY capture suspend — including a
  // one-second app-switcher glance or a notification peek, not just a real
  // screen lock — and this is a short scan flow (point phone at a marker for
  // a few seconds), not a long-running session with state worth protecting.
  // So: brief interruptions recover silently (reassert constraints, keep
  // scanning, no error shown); only an interruption that outlasts the grace
  // window falls through to the existing hard "tap Retry" flow, which does a
  // full clean camera reopen — reliably correct since it's the exact same
  // path as the very first scan, so no separate verify-and-fallback UI is
  // needed the way TS's silent-recovery approach required.
  const MUTE_GRACE_MS = 2500;
  const attachInterruptionHandlers = (track: MediaStreamTrack, onHardFail: () => void) => {
    track.onmute = () => {
      addLog(`[TRACK] onmute fired (muted=${track.muted}) — grace timer ${muteGraceTimerRef.current ? 'already running' : `starting (${MUTE_GRACE_MS}ms)`}`);
      if (muteGraceTimerRef.current) return; // already waiting on a prior mute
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

  // Second, independent "we're back" signal, mirroring TS Fingerprint's
  // fix — track.onunmute above is the spec-intended signal, but per the W3C
  // mediacapture-image PTZ explainer's own caveat, mute/unmute firing is
  // empirically unreliable across browsers. document.visibilitychange is
  // universally supported and catches a resume even when onunmute never
  // fires at all — without this, an unfired onunmute would leave the
  // mute-grace-timer running until it expires and shows the hard "Camera
  // unavailable" error for what was actually just a brief interruption.
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      const track = activeTrackRef.current;
      if (!track) return;
      addLog(`[VISIBILITY] page visible again (track.muted=${track.muted}, readyState=${track.readyState}) — clearing any pending grace timer and reasserting`);
      if (muteGraceTimerRef.current) { clearTimeout(muteGraceTimerRef.current); muteGraceTimerRef.current = null; }
      reassertConstraintsAfterResume(track);
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads refs/addLog only, mount-once by design
  }, []);

  const applyTrackTuning = async (
    track: MediaStreamTrack,
    zoomTarget: number,
  ) => {
    const capabilities = track.getCapabilities();
    if ("zoom" in capabilities) {
      zoomLatestRef.current = zoomTarget;
      addLog(`[INIT] zoomLatestRef set to ${zoomTarget}x`);
    }
    // ONE call carrying zoom, focusMode, AND torch together — never separate
    // calls, which would leave whichever went last as the track's entire
    // stored constraint set.
    try {
      await applyDesiredConstraints(track, zoomTarget);
      const settledZoom = (track.getSettings() as unknown as { zoom?: number }).zoom;
      addLog(`[INIT] constraints applied — track.getSettings().zoom now reports ${settledZoom}`);
    } catch (e) {
      addLog(`[INIT] applyDesiredConstraints threw: ${e instanceof Error ? e.message : String(e)}`);
    }
    if ("zoom" in capabilities) setZoomLevel(zoomTarget);
    if ((capabilities as any).torch) setIsFlashOn(false);
    const zoomCap = (capabilities as any).zoom;
    if (zoomCap) {
      setZoomRange({ min: zoomCap.min ?? 1, max: zoomCap.max ?? 8 });
    }
  };

  const enforceMinResolution = (track: MediaStreamTrack, stream: MediaStream): boolean => {
    const settings = track.getSettings();
    const w = settings.width, h = settings.height;
    if (w !== undefined && h !== undefined && Math.min(w, h) < MIN_CAMERA_RESOLUTION) {
      stream.getTracks().forEach(t => t.stop());
      if (videoRef.current) videoRef.current.srcObject = null;
      handleError(
        `Your camera's resolution (${w}×${h}px) is too low for accurate scanning. Please use a device with a higher-resolution camera.`,
        "camera_resolution_unsupported",
      );
      setStatus('error');
      return false;
    }
    if (w !== undefined && h !== undefined) {
      setVideoDimensions({ width: w, height: h });
    }
    return true;
  };

  const startCamera = async () => {
    try {
      const initial = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: idealResolutionRef.current }, height: { ideal: idealResolutionRef.current } },
      });

      const allDevices = await navigator.mediaDevices.enumerateDevices();
      const backCameras = allDevices.filter(
        d => d.kind === 'videoinput' && d.label.toLowerCase().includes('back'),
      );
      setBackCameraDevices(backCameras);

      let chosenId: string | null = null;
      let zoomTarget = 4.8;

      if (backCameras.length > 0) {
        initial.getTracks().forEach(t => t.stop());
        const { deviceId, zoomOverride } = await selectBestCamera(backCameras);
        if (!deviceId) return;
        chosenId = deviceId;
        if (zoomOverride !== null) zoomTarget = zoomOverride;
      }

      const stream = chosenId
        ? await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: chosenId }, width: { ideal: idealResolutionRef.current }, height: { ideal: idealResolutionRef.current } },
          })
        : initial;

      const video = videoRef.current;
      if (!video) return;
      video.srcObject = stream;

      const track = stream.getVideoTracks()[0];
      activeTrackRef.current = track;
      if (!enforceMinResolution(track, stream)) return;

      const onTrackInterrupted = () => {
        if (!isRunning.current) return;
        isRunning.current = false;
        handleError(
          "Camera was interrupted — it may be in use in another tab or app. Tap Retry.",
          "camera_interrupted",
        );
        setStatus('error');
      };
      attachInterruptionHandlers(track, onTrackInterrupted);

      if (chosenId) setUiSelectedDeviceId(chosenId);

      video.onloadedmetadata = async () => {
        video.play();
        canvasRef.current!.width  = video.videoWidth;
        canvasRef.current!.height = video.videoHeight;
        overlayRef.current!.width  = video.videoWidth;
        overlayRef.current!.height = video.videoHeight;

        minPxRef.current = DEFAULT_MIN_PX;
        maxPxRef.current = DEFAULT_MAX_PX;

        const dc = document.createElement('canvas');
        dc.width = dc.height = 600;
        detectionCanvasRef.current = dc;
        detectionCtxRef.current = dc.getContext('2d', { willReadFrequently: true })!;

        const maxZoom = (track.getCapabilities() as any).zoom?.max ?? 8;
        await applyTrackTuning(track, Math.min(zoomTarget, maxZoom));

        isRunning.current = true;
        if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
        animationFrameId.current = requestAnimationFrame(loop);
      };
    } catch (e) {
      if (e instanceof Error && e.name === "NotAllowedError") {
        setCameraPermissionDenied(true);
      } else if (e instanceof Error && e.name === "NotReadableError") {
        handleError(
          "Camera is in use in another tab or app. Close it and tap Retry.",
          "camera_in_use",
        );
        setStatus('error');
      } else {
        handleError(
          "Unable to start the camera. Make sure no other app is using it, then try again.",
          "camera_access_error",
        );
        setStatus('error');
      }
    }
  };

  const changeStream = async (deviceId: string) => {
    try {
      if (isFlashOn && videoRef.current?.srcObject) {
        const oldStream = videoRef.current.srcObject as MediaStream;
        const oldTrack = oldStream.getVideoTracks()[0];
        if (oldTrack) await oldTrack.applyConstraints({ advanced: [{ torch: false } as any] }).catch(() => {});
        setIsFlashOn(false);
      }

      if (videoRef.current?.srcObject) {
        const oldStream = videoRef.current.srcObject as MediaStream;
        oldStream.getTracks().forEach(t => t.stop());
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: deviceId }, width: { ideal: idealResolutionRef.current }, height: { ideal: idealResolutionRef.current } },
        audio: false,
      });

      if (!videoRef.current) return;
      videoRef.current.srcObject = stream;
      const track = stream.getVideoTracks()[0];
      activeTrackRef.current = track;
      if (!enforceMinResolution(track, stream)) return;

      const onTrackInterrupted = () => {
        if (!isRunning.current) return;
        isRunning.current = false;
        handleError(
          "Camera was interrupted — it may be in use in another tab or app. Tap Retry.",
          "camera_interrupted",
        );
        setStatus('error');
      };
      attachInterruptionHandlers(track, onTrackInterrupted);

      await applyTrackTuning(track, zoomLatestRef.current || 4.8);

      try { localStorage.setItem("cm_deviceId", deviceId); } catch {}
    } catch (err) {
      console.error("Failed to start video stream:", err);
    }
  };

  const handleDeviceChange = (deviceId: string) => {
    setSelectedDeviceId(deviceId);
    setUiSelectedDeviceId(deviceId);
  };

  const handleZoomChange = (val: number) => {
    setZoomLevel(val);
    zoomLatestRef.current = val;
    if (zoomPendingRef.current) return;
    const applyZoom = (v: number) => {
      const track = activeTrackRef.current;
      if (!track) { zoomPendingRef.current = false; return; }
      zoomPendingRef.current = true;
      // Full set, not zoom alone — see applyDesiredConstraints.
      applyDesiredConstraints(track, v).catch(() => {}).finally(() => {
        zoomPendingRef.current = false;
        if (zoomLatestRef.current !== v) applyZoom(zoomLatestRef.current);
      });
    };
    applyZoom(val);
  };

  // ─── CV Pipeline (unchanged) ─────────────────────────────────────────────

  const applyPerspective = (
    sourceCanvas: HTMLCanvasElement, corners: any, cropRect: any,
  ): HTMLCanvasElement | null => {
    if (!window.cv || !sizeConfig) return null;
    const cv = window.cv;
    const T = sizeConfig.alignmentSize;
    const { track, cleanup } = cvTracker();
    try {
      const imgData = sourceCanvas.getContext('2d')!.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
      const srcMat = track(cv.matFromImageData(imgData));
      const [tl,tr,br,bl] = corners;
      const srcPts = track(cv.matFromArray(4,1,cv.CV_32FC2, new Float32Array([tl.x,tl.y,tr.x,tr.y,br.x,br.y,bl.x,bl.y])));
      const dstPts = track(cv.matFromArray(4,1,cv.CV_32FC2, new Float32Array([0,0,T,0,T,T,0,T])));
      const M = track(cv.getPerspectiveTransform(srcPts, dstPts));
      const dst = track(new cv.Mat());
      cv.warpPerspective(srcMat, dst, M, track(new cv.Size(T, T)));
      const out = document.createElement('canvas');
      out.width = out.height = T;
      cv.imshow(out, dst);
      return out;
    } catch(e) { console.error('[Persp]', e); return null; }
    finally { cleanup(); }
  };

  const correctOrientation = (canvas: HTMLCanvasElement, orientation: number): HTMLCanvasElement => {
    if (!sizeConfig) return canvas;
    const T = sizeConfig.alignmentSize;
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
      if (res.delta < EPS && iter > 1) {
        console.log(`[ECC-JS] converged iter=${iter+1} rho=${res.rho.toFixed(4)}`);
        break;
      }
    }

    const pFull = [...p];
    pFull[2] *= ECC_SCALE;
    pFull[5] *= ECC_SCALE;

    const testFull = eccCanvasToGray(oriented, W, W);
    const aligned  = eccWarpAffine(testFull, W, W, pFull);
    return eccGrayToCanvas(aligned, W, W);
  };

  const binarizeAndExtract = (aligned: HTMLCanvasElement): number[] | null => {
    if (!sizeConfig) return null;
    const cv = window.cv;
    const A  = sizeConfig.alignmentSize;
    const S  = sizeConfig.markerSize;
    const BW = sizeConfig.borderWidth;
    const { track, cleanup } = cvTracker();
    try {
      const imgData = aligned.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, A, A);
      const mat = track(cv.matFromImageData(imgData));
      const gray = track(new cv.Mat());
      cv.cvtColor(mat, gray, cv.COLOR_RGBA2GRAY);
      const binFull = track(new cv.Mat());
      cv.adaptiveThreshold(gray, binFull, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, 17, 1);
      const small = track(new cv.Mat());
      cv.resize(binFull, small, track(new cv.Size(S, S)), 0, 0, cv.INTER_AREA);
      const bin = track(new cv.Mat());
      cv.threshold(small, bin, 128, 255, cv.THRESH_BINARY);
      const result: number[] = [];
      for (let row = BW; row < S - BW; row++)
        for (let col = BW; col < S - BW; col++)
          result.push(bin.ucharAt(row, col) > 128 ? 1 : 0);
      return result;
    } catch(e) { console.error('[Extract]', e); return null; }
    finally { cleanup(); }
  };

  // ─── API ─────────────────────────────────────────────────────────────────

  const computeFrameMetadata = (frames: number[][]): { fft_magnitude: number; ecc_score: number; std_dev: number; snr: number; entropy: number }[] => {
    if (frames.length === 0) return [];
    const n = frames[0].length;
    const meanFrame = new Float32Array(n);
    for (const frame of frames)
      for (let i = 0; i < n; i++) meanFrame[i] += frame[i] / frames.length;
    let meanNorm = 0;
    for (let i = 0; i < n; i++) meanNorm += meanFrame[i] * meanFrame[i];
    meanNorm = Math.sqrt(meanNorm);

    return frames.map(frame => {
      const sum = frame.reduce((a, b) => a + b, 0);
      const mean = sum / n;
      const p1 = mean, p0 = 1 - mean;
      const entropy = p0 > 0 && p1 > 0 ? -(p0 * Math.log2(p0) + p1 * Math.log2(p1)) : 0;
      const std_dev = Math.sqrt(mean * (1 - mean)) * 100;
      const snr = std_dev > 0 ? Math.min((mean * 100) / std_dev, 1000) : 0;

      let fft_magnitude = 0;
      for (let i = 1; i < n; i++) fft_magnitude += Math.abs(frame[i] - frame[i - 1]);

      let dot = 0, frameNorm = 0;
      for (let i = 0; i < n; i++) {
        dot += frame[i] * meanFrame[i];
        frameNorm += frame[i] * frame[i];
      }
      const ecc_score = (meanNorm > 0 && frameNorm > 0) ? dot / (meanNorm * Math.sqrt(frameNorm)) : 0;

      return { fft_magnitude, ecc_score, std_dev, snr, entropy };
    });
  };

  // Company (1:N) mode: send company_id only — backend matches the extracted
  // marker against the company's fingerprints. No fingerprint_id (markers embed none).
  const sendBatch = async (companyId: string, frames: number[][], coords: Coordinates): Promise<any> => {
    const body: Record<string, any> = {
      company_id: companyId,
      total_frames: frames.length,
      frame_metadata: computeFrameMetadata(frames),
      ...encodeFrames(frames),
      latitude: coords.latitude,
      longitude: coords.longitude,
    };
    const res = await fetch(`${baseURL}/fingerprints/cm-authentication/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok && !res.headers.get('content-type')?.includes('application/json'))
      throw new Error(`HTTP ${res.status}`);
    return res.json();
  };

  // ─── Detection ───────────────────────────────────────────────────────────

  const detectMarker = (cv: any, imageData: ImageData): any => {
    let src: any, small: any, gray: any, edges: any, contours: any, hierarchy: any;
    const matsToDelete: any[] = [];
    try {
      src = cv.matFromImageData(imageData);
      gray = new cv.Mat();
      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      edges = new cv.Mat();
      cv.Canny(gray, edges, 50, 150);
      contours = new cv.MatVector(); hierarchy = new cv.Mat();
      cv.findContours(edges, contours, hierarchy, cv.RETR_LIST, cv.CHAIN_APPROX_SIMPLE);

      const quads: any[] = [];
      for (let i = 0; i < contours.size(); i++) {
        const cnt = contours.get(i);
        const area = cv.contourArea(cnt);
        if (area < 100) continue;
        const peri = cv.arcLength(cnt, true);
        const approx = new cv.Mat();
        cv.approxPolyDP(cnt, approx, 0.02*peri, true);
        matsToDelete.push(approx);
        if (approx.rows !== 4) continue;
        const pts = Array.from({length:4}, (_,j) => ({
          x: approx.data32S[j*2],
          y: approx.data32S[j*2+1],
        }));
        const xs = pts.map((p:any)=>p.x), ys = pts.map((p:any)=>p.y);
        const w = Math.max(...xs)-Math.min(...xs), h = Math.max(...ys)-Math.min(...ys);
        if (w/h < 0.6 || w/h > 1.7) continue;
        const center = { x: pts.reduce((s:number,p:any)=>s+p.x,0)/4, y: pts.reduce((s:number,p:any)=>s+p.y,0)/4 };
        quads.push({ pts, area, center });
      }
      quads.sort((a,b) => b.area-a.area);

      const scaleToFull = Math.min(videoRef.current!.videoWidth, videoRef.current!.videoHeight) / 600;

      for (let i = 0; i < Math.min(quads.length, 15); i++) {
        const outer = quads[i];
        const outerSide = Math.sqrt(outer.area);
        const minPxScaled = minPxRef.current / scaleToFull;
        const maxPxScaled = maxPxRef.current / scaleToFull;
        if (outerSide < minPxScaled || outerSide > maxPxScaled * 3) continue;
        const expInner = outerSide * (14/98);
        for (let j = i+1; j < quads.length; j++) {
          const inner = quads[j];
          const innerSide = Math.sqrt(inner.area);
          if (innerSide < expInner*0.5 || innerSide > expInner*1.5) continue;
          const outerMinX = Math.min(...outer.pts.map((p:any)=>p.x));
          const outerMaxX = Math.max(...outer.pts.map((p:any)=>p.x));
          const outerMinY = Math.min(...outer.pts.map((p:any)=>p.y));
          const outerMaxY = Math.max(...outer.pts.map((p:any)=>p.y));
          if (inner.center.x<outerMinX||inner.center.x>outerMaxX||inner.center.y<outerMinY||inner.center.y>outerMaxY) continue;
          const iCX = Math.round(inner.center.x), iCY = Math.round(inner.center.y);
          if (iCX>0&&iCX<gray.cols&&iCY>0&&iCY<gray.rows) { if (gray.ucharAt(iCY, iCX) > 120) continue; }
          const relX = (inner.center.x-outerMinX)/(outerMaxX-outerMinX);
          const relY = (inner.center.y-outerMinY)/(outerMaxY-outerMinY);
          let orientation = 0;
          if (relX>0.5&&relY<0.5) orientation=1;
          else if (relX>0.5&&relY>0.5) orientation=2;
          else if (relX<0.5&&relY>0.5) orientation=3;
          const sorted = [...outer.pts].sort((a:any,b:any)=>a.y-b.y);
          const top = sorted.slice(0,2).sort((a:any,b:any)=>a.x-b.x);
          const bottom = sorted.slice(2).sort((a:any,b:any)=>a.x-b.x);
          const ordered = [top[0],top[1],bottom[1],bottom[0]].map((p:any) => ({
            x: p.x * scaleToFull,
            y: p.y * scaleToFull,
          }));
          const qrW = Math.hypot(ordered[1].x-ordered[0].x, ordered[1].y-ordered[0].y);
          const qrH = Math.hypot(ordered[3].x-ordered[0].x, ordered[3].y-ordered[0].y);
          return { corners: ordered, size: (qrW+qrH)/2, orientation };
        }
      }
      return null;
    } finally {
      matsToDelete.forEach(m => { try { m.delete(); } catch(_){} });
      [src,small,gray,edges,contours,hierarchy].forEach(m => { try { m?.delete(); } catch(_){} });
    }
  };

  // ─── rAF loop ─────────────────────────────────────────────────────────────

  const loop = () => {
    if (!isRunning.current) return;
    const video = videoRef.current, canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    const overlayCtx = overlayRef.current?.getContext('2d');
    if (!video||!canvas||!ctx||video.readyState<2) {
      animationFrameId.current = requestAnimationFrame(loop); return;
    }
    ctx.drawImage(video, 0, 0);
    if (!window.cv || !cvReady.current) {
      animationFrameId.current = requestAnimationFrame(loop); return;
    }

    const dc = detectionCanvasRef.current, dctx = detectionCtxRef.current;
    if (!dc || !dctx) { animationFrameId.current = requestAnimationFrame(loop); return; }
    dctx.drawImage(video, 0, 0, 600, 600);
    const imageData = dctx.getImageData(0, 0, 600, 600);

    try {
      const detection = detectMarker(window.cv, imageData);
      const capturedSoFar = capturedFramesRef.current.length;

      if (overlayCtx) {
        overlayCtx.clearRect(0, 0, overlayRef.current!.width, overlayRef.current!.height);
        // Once capture has started, prefer the progress message over guides so the
        // bar doesn't blink in/out as detection drops between frames.
        if (capturedSoFar > 0 && capturedSoFar < MAX_FRAMES) {
          const pct = Math.round((capturedSoFar / MAX_FRAMES) * 100);
          drawGuideMessage(overlayCtx, `Scanning... ${pct}%`, video.videoWidth, video.videoHeight, '#1CE882', pct);
        } else if (detection) {
          if (detection.size < minPxRef.current) {
            drawGuideMessage(overlayCtx, 'Move closer', video.videoWidth, video.videoHeight, '#FF9500');
          } else if (detection.size > maxPxRef.current) {
            drawGuideMessage(overlayCtx, 'Move back', video.videoWidth, video.videoHeight, '#9747FF');
          } else {
            const cx = (detection.corners[0].x + detection.corners[1].x + detection.corners[2].x + detection.corners[3].x) / 4;
            const cy = (detection.corners[0].y + detection.corners[1].y + detection.corners[2].y + detection.corners[3].y) / 4;
            const left = (video.videoWidth - CENTER_ZONE) / 2;
            const top = (video.videoHeight - CENTER_ZONE) / 2;
            const centered = cx >= left && cx <= left + CENTER_ZONE && cy >= top && cy <= top + CENTER_ZONE;
            if (!centered) {
              drawGuideMessage(overlayCtx, 'Center the marker', video.videoWidth, video.videoHeight, '#FF9500');
            }
          }
        }
      }

      if (detection && detection.size >= minPxRef.current && detection.size <= maxPxRef.current) {
        // Center check gates capture too
        const cx = (detection.corners[0].x + detection.corners[1].x + detection.corners[2].x + detection.corners[3].x) / 4;
        const cy = (detection.corners[0].y + detection.corners[1].y + detection.corners[2].y + detection.corners[3].y) / 4;
        const left = (video.videoWidth - CENTER_ZONE) / 2;
        const top = (video.videoHeight - CENTER_ZONE) / 2;
        const centered = cx >= left && cx <= left + CENTER_ZONE && cy >= top && cy <= top + CENTER_ZONE;
        if (!centered) {
          consecutiveRef.current = 0;
          animationFrameId.current = requestAnimationFrame(loop);
          return;
        }

        consecutiveRef.current++;
        if (consecutiveRef.current >= 2) {
          consecutiveRef.current = 0;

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

          const n = capturedFramesRef.current.length;
          if (n >= MAX_FRAMES) {
            isRunning.current = false;
            // Clear the overlay so the "Scanning... 100%" pill doesn't linger.
            const oc = overlayRef.current?.getContext('2d');
            if (oc && overlayRef.current) {
              oc.clearRect(0, 0, overlayRef.current.width, overlayRef.current.height);
            }
            // Stop the camera — no longer needed once all frames are captured.
            if (videoRef.current?.srcObject) {
              (videoRef.current.srcObject as MediaStream).getTracks().forEach(t => t.stop());
              videoRef.current.srcObject = null;
            }
            activeTrackRef.current = null;
            addLog(`[CAPTURE] complete — ${capturedFramesRef.current.length} frames captured`);
            setStatus('processing');
            return;
          }
        }
      } else {
        consecutiveRef.current = 0;
      }
    } catch(e) { console.error('Loop error:', e); }
    animationFrameId.current = requestAnimationFrame(loop);
  };

  // ─── Processing ──────────────────────────────────────────────────────────

  const processAndSendAllFrames = async () => {
    const frames = capturedFramesRef.current;
    const allBinaryArrays: number[][] = [];

    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const captureDebug = (showDebug || isDebug) && i === 0;
      const capturedUrl = captureDebug ? f.canvas.toDataURL() : null;

      const corrected = applyPerspective(f.canvas, f.corners, f.cropRect);
      try { f.canvas.width = 0; f.canvas.height = 0; } catch(_) {}
      if (!corrected) continue;

      const perspectiveUrl = captureDebug ? corrected.toDataURL() : null;
      const oriented = correctOrientation(corrected, f.orientation);
      const orientedUrl = captureDebug ? oriented.toDataURL() : null;

      // eccAlign is a pure-JS gradient-descent loop (up to 50 iterations) — the
      // heaviest step per frame, and slower than WASM on low-end phones. Yield
      // on either side so the spinner gets a paint tick instead of freezing.
      await new Promise((r) => requestAnimationFrame(r));
      const aligned = eccAlign(oriented);
      await new Promise((r) => requestAnimationFrame(r));
      const eccAlignedUrl = captureDebug ? aligned.toDataURL() : null;

      if (captureDebug && capturedUrl && perspectiveUrl && orientedUrl && eccAlignedUrl)
        setDebugPipeline({ capturedUrl, perspectiveUrl, orientedUrl, eccAlignedUrl });

      const bits = binarizeAndExtract(aligned);
      if (bits) allBinaryArrays.push(bits);
    }

    addLog(`[PROC] frames collected=${frames.length} passed=${allBinaryArrays.length} dropped=${frames.length - allBinaryArrays.length}`);

    if (allBinaryArrays.length === 0) {
      handleError('Processing failed — no frames could be analyzed', 'cm_process_error');
      setStatus('error');
      return;
    }

    // Guarantee a location before sending — the backend rejects requests without
    // one ("latitude is required"). Wait for the prefetch, try a fresh fix, fall
    // back to cached; only error out if it is genuinely unavailable.
    const coords = await location.ensure(addLog);
    if (!coords) {
      setLocationPermissionDenied(true);
      handleError(
        "Location access is needed to verify this product. Please enable it in your settings.",
        "location_permission_error",
      );
      setStatus('error');
      return;
    }

    try {
      addLog(`[API] sending batch frames=${allBinaryArrays.length}`);
      const data = await sendBatch(companyId, allBinaryArrays, coords);
      addLog(`[API] response: result=${data?.final_auth_result ?? "none"} ref=${data?.reference_id ?? "none"}${data?.error ? ` error=${data.error}` : ""}`);
      if (data?.error || !data?.final_auth_result) {
        handleError(
          typeof data?.error === 'string' ? data.error : 'Verification failed — please try again',
          'cm_api_error',
        );
        setStatus('error');
        return;
      }
      if (data.reference_id) setReferenceId(data.reference_id);
      switch (data.final_auth_result) {
        case 'genuine':          setAuthResult('genuine');          setStatus('done'); break;
        case 'counterfeit':      setAuthResult('counterfeit');      setStatus('done'); break;
        case 'genuine_test':     setAuthResult('genuine_test');     setStatus('done'); break;
        case 'counterfeit_test': setAuthResult('counterfeit_test'); setStatus('done'); break;
        case 'recorded':         setAuthResult('recorded');         setStatus('done'); break;
        case 'blurred':
          handleError('Blurred scan — try again with better lighting or focus', 'cm_blurry');
          setStatus('error');
          break;
        default:
          handleError('Unknown result — please try again', 'cm_unknown_verdict');
          setStatus('error');
      }
    } catch(e) {
      console.error('[API]', e);
      handleError('Network error — check your connection and try again', 'cm_api_error');
      setStatus('error');
    }
  };

  useEffect(() => {
    if (status === 'processing') processAndSendAllFrames();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const reset = () => {
    capturedFramesRef.current.forEach(f => { try { f.canvas.width=0; f.canvas.height=0; } catch(_){} });
    capturedFramesRef.current = [];
    setAuthResult(null);
    setReferenceId(null);
    setErrorMsg(null);
    setDebugPipeline(null);
    setStatus('capturing');
    isRunning.current = true;
    loop();
  };

  // ─── Render ──────────────────────────────────────────────────────────────

  // Invalid-URL gate: marker-size letter must be in MARKER_SIZE_MAP (a-t).
  if (!isValidLetter) {
    return (
      <div className="relative w-full min-h-screen overflow-hidden bg-white">
        <div className="bg-gray-100 min-h-screen">
          <InActiveQRLandingPage status="Invalid" />
        </div>
      </div>
    );
  }

  // Pre-scan landing pages (before showScanner flips true)
  if (!showScanner) {
    if (!product) {
      return (
        <div className="flex items-center justify-center min-h-screen bg-gray-100">
          <Loader className="w-8 h-8 animate-spin text-gray-600" />
        </div>
      );
    }
    if (['Active', 'Compromised', 'Calibration', 'Active_Test'].includes(product.status)) {
      return (
        <div className="relative w-full min-h-screen overflow-hidden bg-white">
          <div className="bg-gray-100 min-h-screen">
            <ActiveQRLandingPage
              status={product.status}
              productName={product.productName}
              productDetails={product.productDetails}
              productImages={product.productImages}
              onScan={() => setShowScanner(true)}
              brandName={product.companyName}
              brandLogo={product.companyLogo}
              cobranding={product.cobranding}
            />
          </div>
        </div>
      );
    }
    return (
      <div className="relative w-full min-h-screen overflow-hidden bg-white">
        <div className="bg-gray-100 min-h-screen">
          <InActiveQRLandingPage
            status={product.status}
            brandName={product.companyName}
            brandLogo={product.companyLogo}
            cobranding={product.cobranding}
          />
        </div>
      </div>
    );
  }

  const guideDimen = videoDimensions ? Math.min(videoDimensions.width, videoDimensions.height) : 3000;
  const guideSizePx = (DEFAULT_TARGET_PX / guideDimen) * 384;

  return (
    <div className="relative w-full min-h-screen overflow-hidden bg-white" onClick={handleDoubleTap}>
      <div className="min-h-screen bg-gray-50">
        <div className="max-w-md mx-auto p-4">
          <div className="text-center mb-6">
            <h1 className="text-2xl font-bold text-gray-800">Scan and verify</h1>
            <p className="text-[1rem] text-gray-600 mt-1">Fit the marker perfectly in the square guide</p>
          </div>

          <div className="relative w-fit mx-auto z-50 rounded-2xl overflow-hidden bg-black shadow-lg">
            <video ref={videoRef} className="w-96 h-96 object-cover" autoPlay playsInline muted />
            <canvas ref={overlayRef} className="absolute top-0 left-0 w-full h-full pointer-events-none z-20" />
            <canvas ref={canvasRef} className="hidden" />
            {status !== 'done' && status !== 'error' && (
              <>
                <div className="absolute top-1/2 left-1/2 pointer-events-none z-10"
                  style={{ width:`${guideSizePx}px`, height:`${guideSizePx}px`, transform:'translate(-50%,-50%)' }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/Guide.png" alt="Scanning guide" className="w-full h-full" style={{opacity:0.8}} />
                </div>
                <div className="absolute top-4 left-1/2 -translate-x-1/2 pointer-events-none z-30">
                  <div className="bg-black/70 text-white px-4 py-2 rounded-full text-sm font-medium whitespace-nowrap">
                    Fit the marker perfectly in the frame
                  </div>
                </div>
              </>
            )}

            <PermissionStatus />

            {locationPermissionDenied && (
              <div className="absolute inset-0 z-50 bg-[#edeefe] text-gray-900 flex flex-col items-center justify-center p-10 rounded-xl">
                <div className="flex gap-3">
                  <div className="flex items-start">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/location.png" alt="location" width={60} height={30} />
                  </div>
                  <div className="flex flex-col items-start">
                    <p className="font-semibold text-sm mb-1">Location access required</p>
                    <p className="text-sm">
                      To verify products, we need your location. On iPhone, location must be enabled in <strong>two places</strong>:
                      Settings → Privacy → Location Services (master switch), and then for your browser under Settings → [Browser] → Location.
                    </p>
                    <a
                      href={/Safari/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent)
                        ? "https://support.apple.com/guide/iphone/control-the-location-information-you-share-iph3dd5f9be/ios"
                        : "https://support.google.com/chrome/answer/142065?hl=en"}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-blue-600 text-sm mt-2"
                    >
                      How do I enable location?
                    </a>
                    <button onClick={() => window.location.reload()} className="mt-4 px-4 py-2 bg-[#4553ED] text-white rounded-lg hover:bg-blue-700">
                      Retry
                    </button>
                  </div>
                </div>
              </div>
            )}

            {cameraPermissionDenied && (
              <div className="absolute inset-0 z-50 bg-[#edeefe] text-gray-900 flex flex-col items-center justify-center p-10 rounded-xl">
                <div className="flex gap-3">
                  <div className="flex items-start">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/no-camera.png" alt="camera blocked" width={60} height={60} />
                  </div>
                  <div className="flex flex-col items-start">
                    <p className="font-semibold text-sm mb-1">Camera access required</p>
                    <p className="text-sm">
                      {/CriOS/.test(navigator.userAgent)
                        ? "Chrome needs camera permission on your iPhone. Go to iOS Settings → Chrome → Camera and enable it — or open this page in Safari instead (Safari has camera access by default)."
                        : /iPhone|iPad|iPod/.test(navigator.userAgent)
                          ? "Your browser needs camera access. Go to iOS Settings → [your browser] → Camera and enable it, then tap Retry."
                          : "Camera access was denied. Please allow camera access in your browser or device settings, then tap Retry."}
                    </p>
                    <button onClick={() => window.location.reload()} className="mt-4 px-4 py-2 bg-[#4553ED] text-white rounded-lg hover:bg-blue-700">
                      Retry
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Camera picker */}
          {backCameraDevices.length > 1 && (
            <div className="mt-1">
              <p className="text-center text-md text-gray-700">
                Auto-selected best camera. Switch if needed.
              </p>
              <div className="grid grid-cols-3 gap-4 mt-4 px-10 w-full">
                {backCameraDevices.map((device, index) => {
                  const isActive = uiSelectedDeviceId === device.deviceId;
                  const isBest = bestCameraId === device.deviceId;
                  return (
                    <button
                      key={device.deviceId}
                      onClick={() => handleDeviceChange(device.deviceId)}
                      className={`relative py-2 rounded-full border transition ${
                        isActive
                          ? "border-[#4553ED] border-2 text-[#4553ED] bg-gray-200"
                          : "border-transparent text-gray-500 bg-gray-200 hover:bg-gray-300"
                      }`}
                    >
                      Cam {index + 1}
                      {isBest && (
                        <span className="absolute -top-2 -right-2 bg-green-500 text-white text-xs px-2 py-0.5 rounded-full font-semibold">
                          Best
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {status === 'processing' && (
            <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex items-center gap-4">
              <div className="w-12 h-12 flex items-center justify-center">
                <Loader className="w-8 h-8 animate-spin text-blue-500" />
              </div>
              <div>
                <h4 className="text-[#000000] font-bold text-[1.2rem]">Analyzing Marker Fingerprint</h4>
                {slowNetworkWarning && (
                  <p className="text-gray-500 text-xs mt-1">Taking longer due to poor network connection</p>
                )}
              </div>
            </div>
          )}

          {status === 'capturing' && slowNetworkWarning && (
            <div className="bg-amber-50 mt-5 border border-amber-200 rounded-2xl p-4">
              <p className="text-amber-700 text-sm">Taking longer than expected to load — check your connection.</p>
            </div>
          )}

          {status === 'done' && authResult !== null && (
            <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex flex-col">
              {authResult === 'genuine' && (
                <div className="flex items-center gap-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/genuine.svg" alt="Genuine" className="w-12 h-12 shrink-0" />
                  <div>
                    <h4 className="text-black font-bold text-[1.2rem]">Genuine Product</h4>
                    <p className="text-black text-sm">This is a genuine product</p>
                  </div>
                </div>
              )}
              {authResult === 'counterfeit' && (
                <div className="flex items-center gap-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/counterfeit.svg" alt="Counterfeit" className="w-12 h-12 shrink-0" />
                  <div>
                    <h4 className="text-black font-bold text-[1.2rem]">Tampering Detected</h4>
                    <p className="text-black text-sm">This product could not be verified</p>
                  </div>
                </div>
              )}
              {authResult === 'genuine_test' && (
                <div className="flex items-center gap-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/genuine.svg" alt="Genuine" className="w-12 h-12 shrink-0" />
                  <div>
                    <div className="flex items-center gap-2 mb-0.5">
                      <h4 className="text-black font-bold text-[1.2rem]">Genuine Product</h4>
                      <span className="text-[0.6rem] font-bold uppercase tracking-wide bg-orange-100 text-orange-600 px-1.5 py-0.5 rounded-full">Demo</span>
                    </div>
                    <p className="text-black text-sm">This is a genuine product</p>
                  </div>
                </div>
              )}
              {authResult === 'counterfeit_test' && (
                <div className="flex items-center gap-4">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src="/counterfeit.svg" alt="Counterfeit" className="w-12 h-12 shrink-0" />
                  <div>
                    <div className="flex items-center gap-2 mb-0.5">
                      <h4 className="text-black font-bold text-[1.2rem]">Tampering Detected</h4>
                      <span className="text-[0.6rem] font-bold uppercase tracking-wide bg-orange-100 text-orange-600 px-1.5 py-0.5 rounded-full">Demo</span>
                    </div>
                    <p className="text-black text-sm">This product could not be verified</p>
                  </div>
                </div>
              )}
              {authResult === 'recorded' && (
                <div className="flex items-center gap-4">
                  <div className="w-12 h-12 shrink-0 flex items-center justify-center rounded-full bg-blue-100">
                    <svg className="w-7 h-7 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                    </svg>
                  </div>
                  <div>
                    <h4 className="text-black font-bold text-[1.2rem]">Values Recorded</h4>
                    <p className="text-black text-sm">Scan values have been recorded, thank you.</p>
                  </div>
                </div>
              )}
            </div>
          )}

          {status === 'error' && (
            <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4">
              <div className="flex items-center gap-4">
                <div className="w-12 h-12 shrink-0 flex items-center justify-center rounded-full bg-amber-100">
                  <RefreshCw className="w-7 h-7 text-amber-600" />
                </div>
                <div>
                  <h4 className="text-black font-bold text-[1.2rem]">Scan Failed</h4>
                  <p className="text-black text-sm">{errorMsg ?? 'Please try again'}</p>
                </div>
              </div>
            </div>
          )}

          {(status === 'done' || status === 'error') && (
            <div className="w-full flex justify-center items-center">
              <button onClick={reset}
                className="mt-4 px-[3rem] mx-auto py-[1rem] flex justify-center items-center gap-2 text-[1rem] bg-[#02bc5f] text-white rounded-full hover:bg-green-600 transition-colors">
                Scan Again
              </button>
            </div>
          )}

          {referenceId && (status === 'done' || status === 'error') && (
            <div className="my-4 text-xs text-gray-500 flex items-center justify-center gap-2">
              <span className="tracking-wide">Ref ID:</span>
              <span className="select-all">{referenceId}</span>
            </div>
          )}

          {(showDebug || isDebug) && (
            <div className="mt-6 space-y-4 border-t-2 border-dashed border-gray-400 pt-4">
              <p className="text-xs font-bold text-black uppercase tracking-widest text-center">
                Debug panel · double-tap to hide
              </p>

              {zoomRange.max > zoomRange.min && (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                  <p className="text-xs font-bold text-black mb-2">Zoom</p>
                  <div className="flex items-center gap-3">
                    <input type="range" min={zoomRange.min} max={zoomRange.max} step={0.1} value={zoomLevel}
                      onChange={e => handleZoomChange(Number(e.target.value))} className="flex-1 accent-blue-600" />
                    <span className="text-xs font-mono text-gray-700 w-10 text-right">{zoomLevel.toFixed(1)}×</span>
                  </div>
                </div>
              )}

              <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200 space-y-1">
                <p className="text-xs font-medium text-black">Company: <span className="font-mono">{companyId}</span></p>
                <p className="text-xs font-medium text-black">
                  Size: <span className="font-mono">{markerSizeLetter}</span> → {sizeConfig.markerSize}px, border={sizeConfig.borderWidth}, align={sizeConfig.alignmentSize}px (×{sizeConfig.alignmentMultiple})
                </p>
                <p className="text-xs font-medium text-black">
                  Grid: {sizeConfig.markerSize - 2 * sizeConfig.borderWidth}×{sizeConfig.markerSize - 2 * sizeConfig.borderWidth} = {(sizeConfig.markerSize - 2 * sizeConfig.borderWidth) ** 2} bits
                </p>
                {referenceId && <p className="text-xs font-medium text-black">Ref ID: <span className="font-mono">{referenceId}</span></p>}
                <p className="text-xs font-medium text-black">
                  Location: {location.current() ? `${location.current()!.latitude.toFixed(4)}, ${location.current()!.longitude.toFixed(4)}` : 'pending'}
                </p>
              </div>

              {referenceUrl && (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                  <p className="text-xs font-bold text-black mb-2">Reference marker ({sizeConfig.alignmentSize}×{sizeConfig.alignmentSize})</p>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={referenceUrl} alt="Reference" className="w-full rounded border border-gray-100" style={{ imageRendering: 'pixelated' }} />
                </div>
              )}

              {debugPipeline ? (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                  <p className="text-xs font-bold text-black mb-2">Pipeline · frame 1</p>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <p className="text-[10px] text-gray-500 mb-1">Captured (cropped)</p>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={debugPipeline.capturedUrl} alt="Captured" className="w-full rounded border border-gray-100" style={{ imageRendering: 'pixelated' }} />
                    </div>
                    <div>
                      <p className="text-[10px] text-gray-500 mb-1">Perspective ({sizeConfig.alignmentSize}px)</p>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={debugPipeline.perspectiveUrl} alt="Perspective" className="w-full rounded border border-gray-100" style={{ imageRendering: 'pixelated' }} />
                    </div>
                    <div>
                      <p className="text-[10px] text-gray-500 mb-1">Oriented</p>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={debugPipeline.orientedUrl} alt="Oriented" className="w-full rounded border border-gray-100" style={{ imageRendering: 'pixelated' }} />
                    </div>
                    <div>
                      <p className="text-[10px] text-gray-500 mb-1">ECC aligned</p>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={debugPipeline.eccAlignedUrl} alt="ECC aligned" className="w-full rounded border border-gray-100" style={{ imageRendering: 'pixelated' }} />
                    </div>
                  </div>
                </div>
              ) : (status === 'done' || status === 'error') && (
                <p className="text-xs text-gray-400 text-center">Enable debug before scanning to capture pipeline images</p>
              )}

              {/* Live log console — same addLog stream as the QR debug console */}
              <div className="bg-gray-900 rounded-xl p-3 shadow-sm border border-gray-200">
                <p className="text-xs font-bold text-yellow-400 mb-2">Logs</p>
                <textarea
                  readOnly
                  value={logs.join("\n")}
                  className="w-full h-40 bg-gray-800 text-green-400 p-2 rounded font-mono text-[9px] resize-none"
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default CMCompanyPage;
