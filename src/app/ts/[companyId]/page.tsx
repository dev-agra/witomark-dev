/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

// TS FINGERPRINT — /ts/[companyId] — the company-scoped scan flow: branded to
// one company (logo fetched from the company-details endpoint below) and
// constrained to that company's markers by sending `company_id` on the
// ts-authentication call (backend 404s if the decoded marker belongs to a
// different company, or if no company matches this id — per
// TS_FRONTEND_API.md's `company_id` field). For the generic cross-company
// flow, see src/app/ts/all/page.tsx — same pipeline, no company_id sent.
//
// NOTE: the `/company/ts-company-details/{company_code}/` endpoint below is a
// NAMING-CONVENTION GUESS, matching the existing `qr-company-details` /
// `cm-company-details` endpoints — it has not been confirmed with the backend
// team as of this writing. If it doesn't exist yet, this fetch will fail and
// the page falls back to companyLoadError (see render below).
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
import { useParams } from "next/navigation";
import { getUserLocation, checkLocationPermission, Coordinates } from "@/utils/location";
import { baseURL } from "@/utils/constants";
import { MARKER_SIZE_MAP as CM_MARKER_SIZE_MAP } from "@/constants/cm";
import { sampleTwoCopies, lookupCode, passesParityGate, majorityVoteBinary, drawCornerBlocks, DEFAULT_GEOM, exactCornerCells, hasEvenParity } from "@/lib/cm-corner-code";
import { buildTSRequestBody, sendTSRequestBody, computeTSFrameMetadata, TSAuthApiError, type TSAuthResponse } from "@/lib/ts-frame-api";
import { useDebug } from "@/lib/debug-context";
import { drawGuideMessage } from "@/lib/scanner-ui";
import { selectCameraForTS, type TSCameraTier } from "@/lib/camera";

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

// Per the colleague-supplied camera spec — identical across all three tiers
// (only feed resolution and zoom vary by tier, not this range).
const DEFAULT_MIN_PX    = 460;
const DEFAULT_MAX_PX    = 540;
const DEFAULT_TARGET_PX = 500;
const GRID_FRAMES       = 20;
// If nothing's been detected for this long while frames are already
// captured, discard progress and start over — covers "moved the camera away
// mid-scan, came back to a different marker (or nothing at all)". Not an
// identity check (TS can't do that client-side — the corner code only
// encodes size class, not identity); this only catches a SUSTAINED, complete
// loss of tracking, not a smooth pan between two markers that never drops
// detection.
const LOST_TRACKING_MS = 2000;

// ─── Border-ring probe (uniqueness gate) ─────────────────────────────────────
// The nested 1:7 inner-square check ALONE cannot tell our marker apart from a
// QR code (QR V8's finder/total is exactly 1/7). What actually distinguishes
// our marker is that its border is a CONTINUOUS SOLID ring — a QR's perimeter
// is alternating light/dark modules, so sampling along it comes back ~half
// light. Inset to the border's mid-thickness (~half of 8.6%).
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
// Size of the inner alignment square relative to the marker's OUTER side. Real
// value across all 20 letters (src/constants/cm.ts) is 0.168-0.177 (~1:5.8) —
// NOT the old 14/98=0.1429 (1:7) this replaced, which matched no letter and
// let QR versions 4-20 through. Compared as a ratio (scale-invariant), not an
// absolute pixel size. Cannot exclude QR entirely (V6's finder/total is 0.171,
// essentially identical to our real 0.172) — the border-ring probe above is
// what actually separates those; this gate just narrows the field.
const INNER_RATIO_MIN = 1 / 7;   // 0.1429
const INNER_RATIO_MAX = 1 / 5;   // 0.2000

// Longer side of the detection canvas the video is downscaled to before
// detection. Aspect-ratio-preserving (see loop()/detectMarker) —
// NOT a fixed 600x600 square, since real camera streams are essentially never
// actually square even when a square "ideal" is requested.
const DETECTION_MAX     = 600;
// Only candidate components whose bounding box fits within this window (native
// video px, centered on the frame — roughly matching where the on-screen
// guide box is drawn, plus margin for imperfect aiming) are considered at
// all. Without this, ANY large rectangle in view — a monitor bezel, a
// doorframe, a laptop lid — is just another plausible dark blob and can
// get mistaken for the marker's outer border, especially when testing against
// a marker displayed on a screen instead of printed.
const GUIDE_WINDOW_HALF_PX = DEFAULT_MAX_PX * 1.4;
// Fixed warp size for reading the corner letter — independent of the (not yet
// known) per-letter alignmentSize. Matches the geometry DEFAULT_GEOM was
// calibrated against (70×70 normalised space, scaled ×8).
const LETTER_OUT = 70 * 8;

// ─── Vanilla-JS detector — replaces Canny+findContours for live detection ────
// Otsu binarise + connected-components (Stage 1/2 processing below still uses
// OpenCV for ECC align + grid extraction — this only changes how the marker
// is FOUND per frame). Validated in /ts/lab against the OpenCV baseline: ~1.4-
// 1.5× faster median per-frame cost, meaningfully higher hit rate, and when
// the two disagreed on where the marker was, OpenCV was consistently the one
// drifting onto a LARGER object (Canny finds edges regardless of which side
// is dark, so a light card's silhouette is as valid an "outer quad" to it as
// the marker's own black ring — thresholding can't make that mistake).
//
// The nested inner-square match is REQUIRED, not optional, exactly like the
// OpenCV path always required it: a candidate with no matching inner square is
// rejected and the next-largest dark candidate is tried, rather than treating
// any correctly-sized dark blob as "the marker".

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

const TSCompanyScanPage = () => {
  const companyId = (useParams().companyId as string) ?? "";

  // Company branding — fetched once on mount, same pattern as QR/CM's company
  // routes (qrcompany/[company_code], cmcompany/[company_code]/...). `company`
  // stays null while loading; `companyLoadError` covers both "endpoint doesn't
  // exist yet" and "no company with this id" until the backend team confirms
  // the real endpoint/shape (see file-header note above).
  const [company, setCompany] = useState<{ companyName: string | null; companyLogo: string | null; cobranding: boolean } | null>(null);
  const [companyLoadError, setCompanyLoadError] = useState(false);

  useEffect(() => {
    const fetchCompany = async () => {
      try {
        const response = await fetch(`${baseURL}/company/ts-company-details/${companyId}/`);
        if (!response.ok) { setCompanyLoadError(true); return; }
        const data = await response.json();
        setCompany({
          companyName: data.name ?? null,
          companyLogo: data.company_logo ?? null,
          // Same default-true fallback QR/CM/DM's company routes use — an
          // older backend response without this field shouldn't silently
          // hide the footer for every existing company.
          cobranding: data.cobranding ?? true,
        });
      } catch (err) {
        console.error("Error fetching TS company details:", err);
        setCompanyLoadError(true);
      }
    };
    fetchCompany();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- companyId is stable for the lifetime of this page
  }, []);

  // Resolved once the batch letter-resolution step runs — replaces the
  // route-param sizeConfig. Null until all 20 frames have been processed.
  const cfgRef = useRef<SizeConfig | null>(null);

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
  // Feed resolution — starts at 3000 (this route's historical default) but is
  // overwritten by startCamera() with whichever tier selectCameraForTS
  // matches (1080 or 3000) before the real capture stream opens.
  const cameraIdealPxRef = useRef(3000);
  // Set once per startCamera() call, from the tiered selection. Read by
  // onVideoReady to hard-enforce the tier's resolution/zoom. NOT consulted by
  // switchCamera's manual debug override, which deliberately bypasses the
  // tier system entirely (see onVideoReady's enforceTier param).
  const tsCameraTierRef = useRef<TSCameraTier | null>(null);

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

  // Classifies the current status==='error' card into one of the branded
  // error variants (Invalid Dense Code / Unstable Internet / Something went
  // wrong / ...) — set alongside each setErrorMsg call.
  const [errorKind, setErrorKind] = useState<"invalid" | "network" | "generic" | "device_unsupported" | "company_mismatch" | "company_not_found" | "camera_unavailable" | "zoom_unavailable">("generic");

  // Shown as a sub-banner under the "Verifying…" card when stage 3
  // (authenticating) is taking unusually long.
  const [slowNetwork, setSlowNetwork] = useState(false);
  const slowNetworkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Covers a distinct failure mode from getUserMedia throwing: the browser
  // can resolve getUserMedia successfully (permission granted, MediaStream
  // handed back) while another tab/app holds the actual hardware, and the
  // video element's loadedmetadata simply never fires — no error anywhere,
  // onVideoReady never runs, cameraInitialising never clears. See startCamera.
  const STREAM_START_TIMEOUT_MS = 3000;
  const streamStartTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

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

  // The EXACT JSON body sent to /fingerprints/ts-authentication/ on the last
  // scan — captured for the debug panel so a real request can be exported and
  // handed to the backend team for reproduction, instead of only describing
  // its shape from memory.
  const [lastRequestJson, setLastRequestJson] = useState<string | null>(null);

  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  // True from the moment startCamera() is called until onVideoReady's checks
  // pass (or fail) — guards the guide reticle from showing over a black box
  // during permission-prompt/enumeration/tier-selection, which can take a
  // couple seconds. Mirrors the same pattern in src/app/[slug]/page.tsx.
  const [cameraInitialising, setCameraInitialising] = useState(true);
  // Permission denials get an in-frame treatment rather than the error card,
  // mirroring QR (see components/CameraView.tsx): the user hasn't hit a dead
  // end, they just need to grant access and retry, so the camera box stays on
  // screen with the instruction inside it. Deliberately NOT folded into
  // errorKind — that union is for terminal states that end the scan.
  const [cameraPermissionDenied, setCameraPermissionDenied] = useState(false);
  const [locationPermissionDenied, setLocationPermissionDenied] = useState(false);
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
  // about presence, not range). See LOST_TRACKING_MS / loop().
  const lastDetectionFoundAtRef = useRef(0);
  // Reused across frames for the vanilla detector — allocating fresh
  // Uint8Arrays every rAF tick would dominate at 30fps.
  const vanillaBuffersRef = useRef<VanillaBuffers | null>(null);
  // Diagnostics from the last detection — logged periodically, not gates.
  const lastComponentCountRef = useRef(0);
  const lastBorderRef = useRef<{ fracs: number[]; passed: number } | null>(null);
  const lastFillRatioRef = useRef<number | null>(null);
  const lastInnerRatioRef = useRef<number | null>(null);
  const detectTickRef = useRef(0);
  // Detection-interval throttle, ms-based — rAF fires at display refresh
  // rate, unrelated to how often detection actually needs to run.
  const DETECT_INTERVAL_MS = 120;
  const lastDetectAtRef = useRef(0);
  const animationFrameId   = useRef<number|null>(null);
  const referenceCanvasRef = useRef<HTMLCanvasElement|null>(null);
  const refGrayNormRef     = useRef<Float32Array|null>(null);
  const zoomPendingRef     = useRef(false);
  const zoomLatestRef      = useRef(1);
  // The focusMode we want held for the lifetime of the stream. Kept in a ref
  // (not a local in onVideoReady) because EVERY applyConstraints call has to
  // re-send it — see applyDesiredConstraints.
  const desiredFocusModeRef = useRef<string | null>(null);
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
  const bitsToDataURL = (bits: number[], side: number): string => {
    const c = document.createElement('canvas');
    c.width = side; c.height = side;
    const ctx = c.getContext('2d')!;
    const img = ctx.createImageData(side, side);
    for (let i = 0; i < bits.length; i++) {
      const v = bits[i] ? 0 : 255;
      const p = i * 4;
      img.data[p] = img.data[p + 1] = img.data[p + 2] = v;
      img.data[p + 3] = 255;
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
  // this page only requested location 300ms AFTER the camera stream was
  // already live (sequential: camera time + location time, no head start).
  useEffect(() => {
    (async () => {
      // Sets the denied flags too, but nothing renders them until the camera
      // box exists (capturing/processing) — and ensureLocationPermission
      // clears them again if access is granted before then, so an early
      // check can't leave a stale warning on screen.
      const hasAccess = await ensureLocationPermission();
      if (hasAccess) initLocation();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Camera starts as soon as the user taps Scan (status → 'capturing') — NOT
  // gated on cvLoaded any more. Live detection has no OpenCV dependency (the
  // vanilla detector), so there's no reason to make the user wait for an
  // ~8MB WASM load before the camera even opens. OpenCV keeps loading in the
  // background (the effect above, unconditional on mount) — it only needs to
  // be ready by the time processAllFrames reaches applyPerspective, several
  // seconds into a scan (20 captured frames), plenty of time in practice;
  // applyPerspective already no-ops safely if cv isn't ready.
  //
  // !activeTrackRef.current guards against a real bug: reset() (Scan Again)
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
  // startCamera() on the FIRST scan and after a genuine camera-open failure
  // (activeTrackRef stays null in both those cases), while skipping it on
  // every subsequent rescan.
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
      // Locking the screen (or otherwise backgrounding the tab) can make the
      // browser silently release and re-establish the camera hardware
      // session for this SAME track object while resuming — resetting zoom
      // back to 1x even though nothing here ever stopped the track. Normal
      // "Scan Again" (no backgrounding in between) never needs this, since
      // the hardware session never actually dropped. Cheap to always re-
      // assert; a no-op if the zoom was never actually lost.
      if (zoomRange.max > zoomRange.min) handleZoomChange(zoomLevel);
    }
    // Location fires in PARALLEL with camera start (matching QR), not 300ms
    // after — the mount-time prefetch below already covers the common case,
    // this re-fires so a scan started well after mount still gets a fresh fix,
    // and re-checks permission in case it changed since mount (granted in
    // settings, or revoked) now that there's a camera box to show it in.
    (async () => { if (await ensureLocationPermission()) initLocation(); })();
  }, [status]);

  // THE fix for zoom not surviving a screen lock — everything else here is
  // belt-and-braces on top of it.
  //
  // applyConstraints() REPLACES the track's whole constraint set, it doesn't
  // merge into it. So doing `applyConstraints({zoom})` and then
  // `applyConstraints({focusMode})` as two calls leaves the track's stored
  // set as {focusMode} ALONE — zoom is gone from it. The hardware stays
  // zoomed for the moment (nothing actively drags it back), which is why
  // this looked fine right up until the camera session restarted.
  //
  // And it does restart: per the W3C mediacapture-image PTZ explainer,
  // browsers are spec-permitted to reset pan/tilt/zoom to default whenever
  // the capture session restarts internally, which is exactly what Android
  // does when it reclaims the camera on lock and Chrome quietly recreates
  // the session on unlock. On that restart the browser re-applies the
  // track's STORED constraint set — which no longer mentions zoom — so zoom
  // lands on its default 1x. Re-applying zoom after the fact was always
  // going to be a losing race against that.
  //
  // So: every applyConstraints call sends the FULL desired set (zoom AND
  // focusMode together), keeping zoom permanently in the stored set. Then
  // the browser's own restore puts zoom back for us, with no timing games.
  const applyDesiredConstraints = (track: MediaStreamTrack, zoomOverride?: number) => {
    const caps = track.getCapabilities?.() as any;
    const set: any = {};
    if (caps?.zoom && caps.zoom.max > caps.zoom.min) {
      set.zoom = zoomOverride ?? zoomLatestRef.current;
    }
    if (desiredFocusModeRef.current) set.focusMode = desiredFocusModeRef.current;
    if (Object.keys(set).length === 0) return Promise.resolve();
    return track.applyConstraints({ advanced: [set] });
  };

  // Belt-and-braces on top of the constraint-set fix above, for devices
  // whose restore doesn't reinstate zoom even with it in the stored set.
  // applyConstraints() for zoom can also reject with SecurityError if called
  // before the page is FULLY visible by the browser's own internal check,
  // which can lag our `document.visibilityState === 'visible'` read — hence
  // the retries rather than a single fire-and-forget call.
  const reassertZoomAfterResume = () => {
    const track = activeTrackRef.current;
    if (!track) return;
    const caps = track.getCapabilities?.() as any;
    if (!caps?.zoom || caps.zoom.max <= caps.zoom.min) return;
    const target = zoomLatestRef.current;
    const capMin = caps.zoom.min ?? 1;
    const capMax = caps.zoom.max ?? target;
    // The nudge value — any in-range value GUARANTEED different from target.
    const step = typeof caps.zoom.step === 'number' && caps.zoom.step > 0 ? caps.zoom.step : 0.1;
    const nudge = target - step >= capMin ? target - step : Math.min(target + step, capMax);

    let attempt = 0;
    let anySucceeded = false;
    let lastError: string | null = null;
    const MAX_ATTEMPTS = 3;
    const RETRY_MS = 500;

    // Last line of defence. Scanning at 1x when the device needs its tier
    // zoom simply never resolves a marker — the user would sit there
    // scanning forever with no idea why, which is far worse than an honest
    // "please refresh". Only fires on POSITIVE evidence of failure (every
    // apply threw, or settings report a zoom clearly off target) so a device
    // that just doesn't report zoom in getSettings() is never false-alarmed.
    const verifyOrPromptRefresh = () => {
      const current = (track.getSettings() as unknown as { zoom?: number }).zoom;
      const tolerance = Math.max(step, 0.2);
      const clearlyWrong = current !== undefined && Math.abs(current - target) > tolerance;
      if (anySucceeded && !clearlyWrong) return;
      // isRunning is the "actively scanning" gate — if the scan already
      // finished or errored while these retries were in flight, there's
      // nothing to interrupt and no reason to hijack that screen. Checked
      // via ref, not state: this closure was captured on an early render.
      if (!isRunning.current) return;
      log(`zoom could NOT be restored to ${target}x (settings report ${current ?? 'unknown'}${lastError ? `; last error: ${lastError}` : ''}) — prompting refresh`);
      isRunning.current = false;
      if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
      setErrorKind('zoom_unavailable');
      setErrorMsg(`Camera zoom could not be restored to ${target}x. Please refresh the page.`);
      setStatus('error');
    };

    const tryApply = async () => {
      attempt++;
      try {
        // Two-step apply, and NO getSettings() gate. Both matter:
        //
        // getSettings().zoom reports the browser's own bookkeeping of the
        // last constraint it accepted — it can still say 5 after a resume
        // even though the hardware physically reset to 1x. Gating on it meant
        // the first attempt saw "already 5, confirmed" and returned having
        // done nothing, which is why an earlier version silently no-opped.
        //
        // For the same reason, applyConstraints({zoom: target}) alone can be
        // dropped as a no-op ("already 5, nothing to do"). Applying a
        // DIFFERENT value first forces the pipeline to actually re-program
        // the hardware, so the follow-up to target genuinely takes effect.
        if (nudge !== target) {
          await applyDesiredConstraints(track, nudge);
        }
        await applyDesiredConstraints(track, target);
        anySucceeded = true;
        log(`zoom re-assert: applied ${nudge}x → ${target}x (attempt ${attempt})`);
      } catch (e) {
        // SecurityError here means the page wasn't "fully visible" yet by the
        // browser's own check — the retry below is what covers that.
        lastError = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
        log(`zoom re-assert attempt ${attempt} failed: ${lastError}`);
      }
      // Retry a couple more times regardless: the camera pipeline's internal
      // restart can land AFTER our first reapply and clobber it.
      if (attempt < MAX_ATTEMPTS) { setTimeout(tryApply, RETRY_MS); return; }
      verifyOrPromptRefresh();
    };
    tryApply();
  };

  // This only needs to run on RESUME (not the rescan-effect path above),
  // since the reset can happen while just sitting on the live camera view,
  // with no "Scan Again" click involved at all.
  useEffect(() => {
    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      log('page visible again — re-asserting zoom in case the camera session was silently reset');
      reassertZoomAfterResume();
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => document.removeEventListener('visibilitychange', handleVisibility);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- refs only, mount-once by design
  }, []);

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

  // Mirrors QR's ensureLocationPermission ([slug]/page.tsx). On a location
  // denial it ALSO probes the camera permission, so both instructions can be
  // shown at once instead of the user granting one, retrying, and only then
  // discovering the other was missing too.
  //
  // Worth checking up front rather than at submit time: TS cannot
  // authenticate without a location, so a scan that only discovers this after
  // capturing 20 frames throws away the whole capture.
  const ensureLocationPermission = async (): Promise<boolean> => {
    const hasAccess = await checkLocationPermission();
    if (hasAccess) { setLocationPermissionDenied(false); return true; }
    log('location permission denied');
    setLocationPermissionDenied(true);
    try {
      const camPerm = await navigator.permissions.query({ name: 'camera' as PermissionName });
      if (camPerm.state === 'denied') { log('camera permission also denied'); setCameraPermissionDenied(true); }
    } catch { /* permissions API unavailable (Safari) — startCamera's catch covers it */ }
    return false;
  };

  // ─── Camera ──────────────────────────────────────────────────────────────

  // Shared setup once a stream's video metadata is ready — used by both the
  // initial startCamera() bootstrap and the debug-only manual switchCamera().
  // enforceTier defaults to true (the automatic startCamera path). switchCamera
  // passes false — a debug user manually switching cameras is deliberately
  // overriding the tier system, not subject to it; it should never hard-fail.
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
    // Set true here, not after the checks below — the onended handler
    // registered next relies on isRunning.current to tell "unexpected end"
    // from "we stopped it ourselves" apart, and the resolution/zoom checks
    // below both await track.applyConstraints(); a track that dies during
    // that window must still be caught, not silently ignored because the
    // flag hadn't flipped yet. fail() flips it back to false on a hard
    // check failure, same as before.
    isRunning.current = true;
    // Fires when the OS/browser force-stops the track — most commonly
    // another app taking exclusive hold of the camera mid-session. Ignore it
    // if we're not actively running: we call stream.getTracks().forEach(t =>
    // t.stop()) ourselves on camera switch/scan completion, which triggers
    // this same event as an expected side effect, not a failure.
    track.onended = () => {
      if (!isRunning.current) return;
      log('camera track ended unexpectedly — likely lost to another app');
      isRunning.current = false;
      if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
      video.srcObject = null;
      activeTrackRef.current = null; // see fail()'s comment — forces a real reopen on "Scan Again"
      setCameraInitialising(false);
      setErrorKind('camera_unavailable');
      setErrorMsg('Your camera may be open in another tab or app. Please close it and refresh.');
      setStatus('error');
    };
    // Supplementary signal alongside the visibilitychange listener above —
    // onunmute is the spec-intended low-level event for "the camera hardware
    // just became available again after being suspended" (see
    // reassertZoomAfterResume's comment), though empirically it isn't
    // guaranteed to fire for every getUserMedia suspend/resume on every
    // browser. Cheap and harmless to also listen for it; whichever of the
    // two fires first (or both) just re-runs the same idempotent retry.
    track.onunmute = () => {
      log('camera track unmuted — re-asserting zoom in case the camera session was silently reset');
      reassertZoomAfterResume();
    };
    const tier = enforceTier ? tsCameraTierRef.current : null;

    const fail = () => {
      isRunning.current = false;
      stream.getTracks().forEach(t => t.stop());
      video.srcObject = null;
      // Must null this out — the rescan effect (see its comment above) treats
      // a non-null activeTrackRef as "stream still good, just reuse it",
      // which would silently reattach a dead track on "Scan Again" instead
      // of reopening the camera.
      activeTrackRef.current = null;
      setCameraInitialising(false);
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
    // Resolved BEFORE the zoom block so both can go out in the single
    // applyConstraints call below — see applyDesiredConstraints for why
    // splitting them into two calls is what broke zoom across screen locks.
    if (caps?.focusMode) {
      const modes: string[] = caps.focusMode;
      desiredFocusModeRef.current = modes.includes('continuous') ? 'continuous' : modes.includes('auto') ? 'auto' : null;
    } else {
      desiredFocusModeRef.current = null;
    }
    if (caps?.zoom) {
      const min = caps.zoom.min??1, max = caps.zoom.max??8;
      setZoomRange({ min, max });
      // Hard zoom check for the automatic path: the spec wants the EXACT
      // tier zoom applied, or a hard fail — not silently capped to whatever
      // the camera's max happens to be (the old Math.min(4.8,max) did this,
      // and it's exactly the "silently degrade" behavior being replaced).
      if (tier && max < tier.zoom) {
        log(`zoom check failed: camera max ${max}x < required ${tier.zoom}x`);
        fail();
        return;
      }
      const init = tier ? tier.zoom : Math.min(4.8, max);
      setZoomLevel(init);
      // zoomLatestRef is the single source of truth for "what zoom SHOULD be
      // applied right now" — it must be updated here too, not just by the
      // slider's handleZoomChange. Missing this meant it stayed at its
      // useRef(1) initial value for every user who never touched the slider
      // (which is everyone, now that the slider is debug-gated), so
      // reassertZoomAfterResume would "restore" zoom to 1x after every
      // background/resume — causing the exact zoom-reset bug it exists to fix.
      zoomLatestRef.current = init;
    }
    // ONE call carrying zoom AND focusMode together — never two, which would
    // leave whichever went second as the track's entire stored constraint
    // set. See applyDesiredConstraints.
    await applyDesiredConstraints(track).catch(()=>{});
    // isRunning.current already true — set above, right after the onended
    // handler was registered.
    setCameraInitialising(false);
    if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
    animationFrameId.current = requestAnimationFrame(loop);
  };

  const startCamera = async () => {
    setCameraInitialising(true);
    try {
      log('requesting camera permission…');
      const initial = await navigator.mediaDevices.getUserMedia({ video: { facingMode:'environment', width:{ideal:cameraIdealPxRef.current}, height:{ideal:cameraIdealPxRef.current} } });
      log('initial stream granted — enumerating devices');
      const allDevices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = allDevices.filter(d => d.kind==='videoinput');
      const backCameras = videoInputs.filter(d => d.label.toLowerCase().includes('back'));
      const candidates = backCameras.length > 0 ? backCameras : videoInputs;
      log(`${candidates.length} candidate camera(s) found`);

      // Always run the tiered selection (not just when candidates.length > 1)
      // — per the colleague's spec, even a SINGLE camera must be checked
      // against the minFocusDistance bands to know which tier (resolution +
      // zoom) applies, and to hard-fail if it's in none.
      initial.getTracks().forEach(t => t.stop());
      const result = await selectCameraForTS(
        candidates,
        (message) => { log(`camera selection failed: ${message}`); },
        (message) => { log(message); },
      );
      if (!result.deviceId || !result.tier) {
        setCameraInitialising(false);
        setErrorKind('device_unsupported');
        setErrorMsg("This device's camera is not compatible with scanning. Please try a different device.");
        setStatus('error');
        return;
      }
      const chosenId = result.deviceId;
      tsCameraTierRef.current = result.tier;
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
      if (streamStartTimeoutRef.current) clearTimeout(streamStartTimeoutRef.current);
      streamStartTimeoutRef.current = setTimeout(() => {
        streamStartTimeoutRef.current = null;
        log(`no video metadata within ${STREAM_START_TIMEOUT_MS}ms of stream attach — treating camera as inaccessible (likely open in another tab)`);
        stream.getTracks().forEach(t => t.stop());
        video.onloadedmetadata = null;
        video.srcObject = null;
        activeTrackRef.current = null;
        setCameraInitialising(false);
        setErrorKind('camera_unavailable');
        setErrorMsg('Your camera may be open in another tab or app. Please close it and refresh.');
        setStatus('error');
      }, STREAM_START_TIMEOUT_MS);
      video.onloadedmetadata = () => {
        if (streamStartTimeoutRef.current) { clearTimeout(streamStartTimeoutRef.current); streamStartTimeoutRef.current = null; }
        onVideoReady(video, stream);
      };
    } catch(e) {
      const msg = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
      log(`startCamera threw: ${msg}`);
      console.error('Camera error:', e);
      // Defensive — activeTrackRef could still hold a stale non-null value
      // from an earlier successful call if this retry's negotiation failed;
      // must be null so the rescan effect reopens the camera instead of
      // reusing whatever it pointed at before.
      activeTrackRef.current = null;
      const name = e instanceof Error ? e.name : '';
      // NotAllowedError = permission denied (prompt dismissed, or blocked in
      // site settings). This is NOT a terminal error and must not go to the
      // error card — it previously showed "your camera may be open in another
      // tab", which is simply the wrong instruction for a denied permission.
      // It stays in 'capturing' so the camera box remains on screen with the
      // grant-access message inside it, exactly as QR does.
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        log('camera permission denied');
        setCameraPermissionDenied(true);
        setCameraInitialising(false);
        return;
      }
      // NotReadableError / TrackStartError: permission was granted but the
      // hardware wouldn't start — almost always another app or tab holding it.
      if (name === 'NotReadableError' || name === 'TrackStartError') {
        setErrorKind('camera_unavailable');
        setErrorMsg('Your camera may be open in another tab or app. Please close it and refresh.');
      } else {
        setErrorKind('generic');
        setErrorMsg('Unable to start the camera. Please try again.');
      }
      setCameraInitialising(false);
      setStatus('error');
    }
  };

  // Debug-only manual override of the auto-selected camera.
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

  const handleZoomChange = (val: number) => {
    setZoomLevel(val);
    zoomLatestRef.current = val;
    if (zoomPendingRef.current) return;
    const applyZoom = (v: number) => {
      const track = activeTrackRef.current;
      if (!track) { zoomPendingRef.current = false; return; }
      zoomPendingRef.current = true;
      // Full set, not zoom alone — see applyDesiredConstraints.
      applyDesiredConstraints(track, v).catch(()=>{}).finally(() => {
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
    let mat: any, gray: any, small: any, bin: any;
    try {
      const imgData = aligned.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, A, A);
      mat = cv.matFromImageData(imgData);
      gray = new cv.Mat();
      cv.cvtColor(mat, gray, cv.COLOR_RGBA2GRAY);
      // Global Otsu threshold, NOT adaptiveThreshold. adaptiveThreshold with
      // THRESH_BINARY + C>0 sets a pixel white whenever it exceeds its local
      // neighborhood mean minus C — inside any large UNIFORM region (the
      // alignment square, the 3x3 corner-code blocks), the local mean equals
      // the pixel's own value, so the condition (value > value - C) is always
      // true: solid black interiors get hollowed out to white, edges survive.
      // Root-caused from the backend team's read of a real capture (hollow
      // alignment square, single-bit flips in both corners, elevated overall
      // white-ratio) — confirmed here by inspecting the actual call. The
      // reference notebook uses a plain global cutoff (`grid >= 128`), no
      // adaptive thresholding, which this now matches.
      small = new cv.Mat();
      cv.resize(gray, small, new cv.Size(S, S), 0, 0, cv.INTER_AREA);
      bin = new cv.Mat();
      cv.threshold(small, bin, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
      const result: number[] = [];
      for (let row = BW; row < S - BW; row++)
        for (let col = BW; col < S - BW; col++)
          result.push(bin.ucharAt(row, col) > 128 ? 1 : 0);
      return result;
    } catch(e) { console.error('[Extract]', e); return null; }
    finally { [mat,gray,small,bin].forEach(m => { try { m?.delete(); } catch(_){} }); }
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

  // ─── Detection (verbatim) ─────────────────────────────────────────────────

  const detectMarker = (imageData: ImageData): any => {
    // Must match the SAME scale used to build the detection canvas in loop()
    // below (aspect-ratio-preserving) — a naive Math.min(w,h)/600 assumes a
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

    // 3. Connected components (4-connectivity), destructive flood fill.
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

    // 4+5. Ring + MANDATORY nested inner-square match, one combined search.
    const minPxScaled = minPxRef.current / scaleToFull;
    const maxPxScaled = maxPxRef.current / scaleToFull;
    comps.sort((a, b) => b.size - a.size);

    let ring: VanillaComponent | null = null;
    let inner: VanillaComponent | null = null;

    // Cap the OUTER candidate search to the 15 largest components — bounds the
    // search to O(15 × comps) regardless of scene complexity.
    const outerCandidates = comps.slice(0, 15);

    for (const outer of outerCandidates) {
      const bw = outer.maxX - outer.minX, bh = outer.maxY - outer.minY;
      if (bw <= 0 || bh <= 0) continue;
      const ar = bw / bh;
      if (ar < 0.6 || ar > 1.7) continue;
      if (outer.minX < guideCXDet - guideHalfDet || outer.maxX > guideCXDet + guideHalfDet ||
          outer.minY < guideCYDet - guideHalfDet || outer.maxY > guideCYDet + guideHalfDet) continue;
      // Reject a component that has merged with a large dark background object.
      if (bw > w * 0.95 || bh > h * 0.95) continue;
      // Gate on the SIDE MEASURED FROM THE CORNERS, not the bounding box — a
      // rotated square's bbox is up to √2× its true side.
      const sW = Math.hypot(outer.tr.x - outer.tl.x, outer.tr.y - outer.tl.y);
      const sH = Math.hypot(outer.bl.x - outer.tl.x, outer.bl.y - outer.tl.y);
      const outerSide = (sW + sH) / 2;
      // Asymmetric on purpose: 0.3 on the low end (not a hard cutoff) so a
      // too-far marker still returns a detection the "Move closer" guidance
      // can flag, matching the 3x allowance already given on the high end.
      if (outerSide < minPxScaled * 0.3 || outerSide > maxPxScaled * 3) continue;

      // ── Border-ring probe: the actual uniqueness gate ──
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
      const edgeFracs = [0, 1, 2, 3].map((e) => edgeDarkFrac(e as 0 | 1 | 2 | 3));
      const edgesPassed = edgeFracs.filter((f) => f >= BORDER_EDGE_DARK_MIN).length;
      lastBorderRef.current = { fracs: edgeFracs, passed: edgesPassed };
      if (edgesPassed < BORDER_EDGES_REQUIRED) continue;

      // Diagnostic only — NOT a gate.
      lastFillRatioRef.current = outer.size / (outerSide * outerSide);

      // INNER alignment square — largest component matching the real ratio
      // nested inside the outer. Compared as square-side:outer-side
      // (scale-invariant), not an absolute pixel size.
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

    // Orientation + corner ordering — identical to the OpenCV path this
    // replaced, deliberately kept in the SAME frame (the ring's axis-aligned
    // bounding box) as each other so they can't disagree.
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
    // `canvas` (full native resolution) is ONLY ever read at the moment of an
    // actual capture, as the crop source below — it's `hidden`, never shown,
    // and detection reads from the separate downscaled `dc`/`dctx` instead.
    // Drawing it here unconditionally, every tick, is full-res GPU work
    // thrown away on ~29 of every 30 frames; deferred to just-in-time.
    // No cv/cvReady gate on detection any more — the vanilla detector has no
    // OpenCV dependency, so it can run the instant the camera stream is
    // live. OpenCV is still loaded in the background because Stage 1/2 below
    // (ECC align + grid extraction) still need it.

    const dc = detectionCanvasRef.current, dctx = detectionCtxRef.current;
    if (!dc || !dctx) { animationFrameId.current = requestAnimationFrame(loop); return; }

    // Detection-interval throttle — rAF fires at display refresh rate, which
    // is unrelated to how often detection actually needs to run.
    const nowMs = performance.now();
    if (nowMs - lastDetectAtRef.current < DETECT_INTERVAL_MS) {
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

      // Discard progress on a sustained tracking loss (see LOST_TRACKING_MS)
      // — covers "moved the camera away mid-scan". Checked BEFORE the
      // overlay draw below so the reset takes effect the same frame.
      const nowTick = detectT0;
      if (detection) {
        lastDetectionFoundAtRef.current = nowTick;
      } else if (capturedFramesRef.current.length > 0 && nowTick - lastDetectionFoundAtRef.current > LOST_TRACKING_MS) {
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
        log(`detect: components=${lastComponentCountRef.current} · inner=${innerTxt} · fillRatio=${fr !== null ? fr.toFixed(2) : '—'} · border=${border} · detW×H=${dc.width}×${dc.height}`);
      }

      if (overlayCtx) {
        overlayCtx.clearRect(0, 0, overlayRef.current!.width, overlayRef.current!.height);
        // Progress pill — same shared drawGuideMessage(..., progress) call QR
        // uses for its "Scanning... X%" overlay, just keyed off frames captured
        // so far instead of a decode-attempt counter.
        //
        // Priority order matters and is deliberate: Move closer/back checked
        // FIRST, Capturing progress only as the fallback. Two bugs otherwise:
        // (1) as two independent `if`s (not if/else-if), both could draw in
        // the same frame and visually collide. (2) gating Capturing on
        // `captured > 0` and ONLY showing guidance in an unconditional else
        // branch (tried in a sibling file) suppresses Move closer/back
        // entirely once a single frame has been captured — so if the marker
        // drifts out of range mid-capture (frame 6 of 20, say), the progress
        // pill just freezes at "30%" with zero indication of why, instead of
        // telling the user to move. Checking detection's range FIRST fixes
        // both: guidance always shows when something's actually wrong (even
        // mid-capture), and only falls through to the progress pill when the
        // marker is fine (or detection is momentarily null/settling).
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
        if (consecutiveRef.current >= 2) {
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
    log(`stage 2: extracting ${cfg.markerSize - 2*cfg.borderWidth}×${cfg.markerSize - 2*cfg.borderWidth} grid from ${frames.length} frames…`);
    const allBinaryArrays: number[][] = [];
    const side = cfg.markerSize - 2 * cfg.borderWidth;
    let cornerAgreeCount = 0;
    const cornerExamples: string[] = [];
    // Per-bit-position stats (not just whole-code match) — pinpoints exactly
    // which of the 12 cells (6 bits × 2 corners) is unstable across frames,
    // rather than only knowing the two 6-bit codes disagreed overall.
    const bitFracSum = { bl: new Array(6).fill(0), br: new Array(6).fill(0) };
    let bitFracCount = 0;
    let debugCaptured = false;
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const captureDebug = isDebug && !debugCaptured;
      const capturedUrl = captureDebug ? f.canvas.toDataURL() : null;

      const corrected = applyPerspective(f.canvas, f.corners, f.cropRect, cfg.alignmentSize);
      try { f.canvas.width = 0; f.canvas.height = 0; } catch(_) {}
      if (!corrected) continue;

      const oriented = correctOrientation(corrected, f.orientation, cfg.alignmentSize);
      const aligned = eccAlign(oriented);

      const bits = binarizeAndExtract(aligned);

      if (captureDebug && capturedUrl && bits) {
        setExtractionImages({
          captured: capturedUrl,
          reference: referenceCanvasRef.current?.toDataURL() ?? undefined,
          aligned: aligned.toDataURL(),
          extracted: oriented.toDataURL(),
          binarised: bitsToDataURL(bits, side),
        });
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
    log(`stage 3: POSTing to ${baseURL}/fingerprints/ts-authentication/ — ${allBinaryArrays.length} frames × ${n} bits`);
    // Shows the "Slow internet connection" sub-banner if this stage runs long.
    setSlowNetwork(false);
    slowNetworkTimerRef.current = setTimeout(() => setSlowNetwork(true), 4000);
    try {
      const deviceName = typeof navigator !== 'undefined' ? navigator.userAgent.slice(0, 200) : undefined;
      // info.letter (not the `letter` state) — same synchronous function that
      // resolved it in stage 1, avoids any risk of the React state update not
      // having landed yet by the time this stage runs.
      const requestBody = buildTSRequestBody(allBinaryArrays, locationRef.current, info.letter, {
        deviceName,
        frameMetadata: computeTSFrameMetadata(allBinaryArrays),
        companyId,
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
      log(`stage 3: FAILED — ${msg}${isNetworkLevelFailure ? ' (network-level failure — request never completed; check CORS/DNS/reachability of ' + baseURL + ', not an HTTP error status)' : ''}`);
      console.error('[TS auth]', e);
      // company_id validation failures (403 company_mismatch, 404 company not
      // found) get their own branded copy instead of the generic fallback —
      // both only ever happen on this route, since it's the only one that
      // sends company_id.
      if (e instanceof TSAuthApiError && e.reason === 'company_mismatch') {
        setErrorKind('company_mismatch');
      } else if (e instanceof TSAuthApiError && e.status === 404) {
        setErrorKind('company_not_found');
      } else {
        setErrorKind(isNetworkLevelFailure ? 'network' : 'generic');
      }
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
    referenceCanvasRef.current = null;
    refGrayNormRef.current = null;
    setLetter(null); setSetting(null); setGridInfo(null);
    setLetterDiag(null);
    setAuthResponse(null);
    setProcessingStage('resolving');
    setErrorMsg(null);
    setExtractionImages({});
    setCornerCheck(null);
    setCornerDebugUrl(null);
    setLastRequestJson(null);
    setErrorKind('generic');
    setProductExpanded(false);
    // Cleared so a rescan re-checks rather than showing a stale warning: the
    // capturing effect re-runs ensureLocationPermission and startCamera can
    // re-set these if access is still missing.
    setCameraPermissionDenied(false);
    setLocationPermissionDenied(false);
    if (slowNetworkTimerRef.current) { clearTimeout(slowNetworkTimerRef.current); slowNetworkTimerRef.current = null; }
    setSlowNetwork(false);
    setStatus('capturing');
    isRunning.current = true;
    loop();
  };

  // ─── Render ──────────────────────────────────────────────────────────────

  // Company load states — same pattern as QR/CM's company routes: a spinner
  // while fetching, a plain not-found message if the company_id doesn't
  // resolve (or the endpoint doesn't exist yet — see file-header note).
  if (companyLoadError) {
    return (
      <div className="flex flex-col items-center justify-center h-screen bg-white gap-2 px-6 text-center">
        <p className="text-h2 font-bold text-black">Company not found</p>
        <p className="text-body text-black">Check the URL and try again.</p>
      </div>
    );
  }
  if (!company) {
    return (
      <div className="flex items-center justify-center h-screen bg-white">
        <Loader className="w-8 h-8 animate-spin text-gray-400" />
      </div>
    );
  }

  const guideDimen  = videoDimensions ? Math.min(videoDimensions.width, videoDimensions.height) : 3000;
  const guideSizePx = (idealPxOverride / guideDimen) * 384;

  // Recoverable permission denial — takes over the camera box while the scan
  // is still live, instead of ending it with an error card.
  const permissionDenied = cameraPermissionDenied || locationPermissionDenied;

  // Failures where the camera never became usable — shown in-frame (see the
  // render below) rather than as a post-scan result card.
  const isCameraErrorKind = errorKind === 'camera_unavailable' || errorKind === 'device_unsupported' || errorKind === 'zoom_unavailable';
  // ...and of those, the ones a page reload can actually recover from.
  // device_unsupported deliberately isn't one: reloading won't change what
  // the hardware is capable of, so offering "Refresh" there would just loop
  // the user through the same failure.
  const needsPageRefresh = status === 'error' && (errorKind === 'camera_unavailable' || errorKind === 'zoom_unavailable');

  return (
    <div className="relative w-full min-h-screen overflow-hidden bg-white">
      {/* Landing page — branded to this company (fetched above); matches QR's
          ActiveQRLandingPage exactly (h-7 logo, border-b) except the logo
          itself is the company's, not Witomark's. No fallback logo if the
          company has none set — same "empty header if absent" behavior as
          ActiveQRLandingPage. */}
      {!showScanner && (
        <div className="h-screen bg-white flex flex-col text-black overflow-hidden">
          <div className="flex items-center justify-center px-4 py-3 border-b border-gray-100">
            {company.companyLogo && (
              <Image
                src={company.companyLogo}
                alt={company.companyName ?? "Brand"}
                width={200}
                height={48}
                className="h-7 w-auto object-contain"
              />
            )}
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
              Scan Dense Code
            </button>
          </div>

          {company.cobranding && (
            <div className="fixed bottom-0 left-0 right-0 bg-[#02BC5F] py-3 text-center z-10">
              <p className="text-white text-ref font-medium">Authentication powered by Witomark</p>
            </div>
          )}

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
            {company.companyLogo && (
              <Image
                src={company.companyLogo}
                alt={company.companyName ?? "Brand"}
                width={200}
                height={48}
                className="h-7 w-auto object-contain"
              />
            )}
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
              {/* Permission prompt — outranks both the initialising message
                  and the guide reticle, since neither means anything until
                  access is granted. Copy and icons match QR's CameraView
                  verbatim so the two products read identically. */}
              {status === 'capturing' && permissionDenied && (
                <div className="absolute inset-0 z-40 flex flex-col items-center justify-center gap-6 px-5 py-6 bg-[#f2f2f2]">
                  {cameraPermissionDenied && (
                    <div className="flex items-start gap-4">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src="/Camera_Black.png" alt="Camera" width={40} height={40} className="shrink-0 w-10 h-10 object-contain" />
                      <p className="text-body text-black leading-snug">
                        Camera access required. Please allow camera access in your browser or device settings, then tap &apos;Retry&apos;
                      </p>
                    </div>
                  )}
                  {locationPermissionDenied && (
                    <div className="flex items-start gap-4">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src="/location.png" alt="Location" width={40} height={40} className="shrink-0 w-10 h-10 object-contain" />
                      <p className="text-body text-black leading-snug">
                        Location access required. Please allow location access in your browser or device settings, then tap &apos;Retry&apos;
                      </p>
                    </div>
                  )}
                </div>
              )}
              {status === 'capturing' && cameraInitialising && !permissionDenied && (
                <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#f2f2f2]">
                  <p className="text-gray-400 text-body">Initialising camera...</p>
                </div>
              )}
              {status === 'capturing' && !cameraInitialising && !permissionDenied && (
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

          {/* Retry — a full reload, matching QR's handleRetry. A soft retry
              wouldn't help: once a permission is denied the browser won't
              re-prompt for it in the same page context, so the user has to
              change it in settings and have the page ask again from scratch. */}
          {status === 'capturing' && permissionDenied && (
            <div className="mt-4 text-center">
              <button
                onClick={() => window.location.reload()}
                className="px-8 py-3 bg-black text-white rounded-full text-btn font-medium"
              >
                Retry
              </button>
            </div>
          )}

          {isDebug && zoomRange.max > zoomRange.min && status !== 'done' && status !== 'error' && (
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

          {/* Camera-related failures (never got a working feed at all) render
              INSIDE a frame matching the camera box's size/position — same
              treatment as "Initialising camera...", not the white result card
              below, which is reserved for failures that happen AFTER a scan
              actually ran (bad decode, network, company mismatch, etc). */}
          {status === 'error' && isCameraErrorKind && (() => {
            const copy = {
              device_unsupported: {
                heading: 'Device not supported',
                subtext: "This device's camera is not compatible with scanning. Please try a different device.",
                showIcon: true,
              },
              camera_unavailable: {
                heading: 'Camera In Use',
                subtext: 'Your camera may be open in another tab or app. Please close it and refresh.',
                showIcon: false,
              },
              zoom_unavailable: {
                heading: 'Refresh Needed',
                subtext: 'Please refresh the page to continue scanning.',
                showIcon: false,
              },
            }[errorKind as 'device_unsupported' | 'camera_unavailable' | 'zoom_unavailable'];
            return (
              <div className="relative w-96 h-96 mx-auto rounded-2xl overflow-hidden bg-[#f2f2f2] shadow-lg flex flex-col items-center justify-center gap-3 p-6 text-center">
                {copy.showIcon && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src="/Result Error.png" alt="" className="w-12 h-12" />
                )}
                <div>
                  <h4 className="text-h2 font-bold text-black">{copy.heading}</h4>
                  <p className="text-body text-black mt-1">{copy.subtext}</p>
                </div>
              </div>
            );
          })()}

          {status === 'error' && !isCameraErrorKind && (
            <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4">
              {(() => {
                let heading = 'Something went wrong', subtext = 'Please scan again';
                if (errorKind === 'invalid') { heading = 'Invalid Dense Code'; subtext = 'Please scan a valid Dense Code'; }
                else if (errorKind === 'network') { heading = 'Unstable Internet'; subtext = 'Please scan with better connection'; }
                else if (errorKind === 'company_mismatch') { heading = 'Wrong Company'; subtext = 'This Dense Code is not registered to this company.'; }
                else if (errorKind === 'company_not_found') { heading = 'Company Not Found'; subtext = 'This company code is not recognized.'; }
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
            // For the refresh-recoverable camera failures this does a REAL
            // page reload, not reset() — reset() only restarts the scan loop
            // and would leave the same broken camera session in place, so a
            // button labelled "Refresh" that called it would be a lie.
            <button onClick={needsPageRefresh ? () => window.location.reload() : reset}
              className="mt-4 px-12 mx-auto py-4 flex justify-center items-center gap-2 text-btn font-medium bg-black text-white rounded-full hover:bg-gray-900 transition-colors">
              {needsPageRefresh ? 'Refresh' : 'Scan Again'}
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
                  TS API: <span className="font-mono">{baseURL}/fingerprints/ts-authentication/</span>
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
                  <p className="text-xs font-bold text-black mb-2">TS extraction details (last frame)</p>
                  <div className="grid grid-cols-2 gap-2">
                    {(
                      [
                        ["Captured", extractionImages.captured],
                        ["Reference", extractionImages.reference],
                        ["Aligned", extractionImages.aligned],
                        ["Extracted", extractionImages.extracted],
                        ["Binarised", extractionImages.binarised],
                      ] as [string, string | undefined][]
                    ).map(([label, src]) => (
                      <div key={label}>
                        <p className="text-[10px] text-gray-500 mb-1">{label}</p>
                        {src ? (
                          /* eslint-disable-next-line @next/next/no-img-element */
                          <img src={src} alt={label} className="w-full rounded border border-gray-100" style={{ imageRendering: 'pixelated' }} />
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

              {cornerDebugUrl && (
                <div className="bg-white rounded-xl p-3 shadow-sm border border-gray-200">
                  <p className="text-xs font-bold text-black mb-2">Corner-code sample boxes (red) · frame 1, ECC-aligned</p>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={cornerDebugUrl} alt="Corner boxes" className="w-full rounded border border-gray-100" style={{ imageRendering: 'pixelated' }} />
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

export default TSCompanyScanPage;
