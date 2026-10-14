"use client";

// Secure QR (SQR) — landing + Scan & Verify. Spec: "Secure QR Code Product
// Outline" + sqr_api_docs_latest.md; UI: SQR-Auth-App-UI.jpg.jpeg.
//
//   /sqr/<8-char-SQR-ID> -> Details API -> landing -> "Scan Secure QR"
//   -> camera + location -> per-frame BER against the watermark bits from
//   mulberry32(CRC32(SQR ID)), one bit per QR module (v3 = 29x29 = 841),
//   until a frame is within threshold or 30 frames are scored -> Auth API
//   with the BER stream -> result card.
//
// The detection pipeline is lib/watermark-scan (shared with the
// witomark-testing POC apps, where this flow was proven first).
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Loader, LoaderCircle } from "lucide-react";
import { useParams } from "next/navigation";
import CameraView from "@/components/CameraView";
import DebugPanel from "@/components/DebugPanel";
import { useDebug } from "@/lib/debug-context";
import { useLocationManager } from "@/hooks/useLocationManager";
import { checkLocationPermission } from "@/utils/location";
import { DETECT_IDEAL_SIZE, DETECT_MAX_SIZE, DETECT_MIN_SIZE } from "@/lib/watermark-scan/core";
import { useWatermarkScanner, type ScanGuide, type ScanSummary } from "@/lib/watermark-scan/useWatermarkScanner";
import {
  getSqrDetails,
  postSqrAuth,
  sqrIdFromText,
  SqrApiError,
  type SqrAuthResult,
  type SqrCompany,
  type SqrDetails,
} from "@/lib/sqr-api";

const MAX_FRAMES = 30;
const SLOW_NETWORK_MS = 4000; // same as the QR Fingerprint flow
// QR Fingerprint requires the code's centre in the middle 1000px of a ~3000px
// feed; the same one-third zone, scaled to whatever feed the camera gives.
const CENTER_ZONE_FRACTION = 1 / 3;

type Verdict = SqrAuthResult | "error" | "network_error";
type Load =
  | { kind: "loading" }
  | { kind: "ready"; details: SqrDetails; logoOk: boolean }
  | { kind: "not_found" }
  | { kind: "failed" };
type Screen = "landing" | "scan" | "result";

const RESULT_UI: Record<Verdict, { icon: string; title: string; body: string }> = {
  genuine: { icon: "/Result Genuine.png", title: "Genuine Product", body: "Product verification successful" },
  counterfeit: { icon: "/Result Counterfeit.png", title: "Counterfeit Suspected", body: "This product might not be genuine" },
  blurred: { icon: "/Result Blur.png", title: "Blurry Scan Detected", body: "Hold still and scan again" },
  error: { icon: "/Result Error.png", title: "Something went wrong", body: "Please scan again" },
  network_error: { icon: "/Result Error.png", title: "Unstable Internet", body: "Please scan with better connection" },
};

const STATUS_BANNER: Record<string, { title: string; body: string }> = {
  Expired: { title: "Secure QR Expired", body: "The QR code you scanned is no longer valid and cannot be processed." },
  Inactive: { title: "Secure QR Inactive", body: "The QR code you scanned is not active and cannot be processed." },
  NotFound: { title: "Secure QR Not Found", body: "We didn't find any Secure QR for this link. Please check the URL again." },
};

const LOGO_PRELOAD_TIMEOUT_MS = 3000;

/** Resolve once the image has loaded (true) or failed / timed out (false), so the header never swaps after first paint. */
function preloadImage(url: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    const timer = setTimeout(() => resolve(false), timeoutMs);
    img.onload = () => {
      clearTimeout(timer);
      resolve(true);
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(false);
    };
    img.src = url;
  });
}

/**
 * Company logo, or its name if there's no logo / it didn't load (logos
 * usually include the name, so never both). With neither — e.g. no company
 * linked and no backend default — fall back to Witomark's own logo.
 * The logo is preloaded before the page shows (`logoOk`), so the header is
 * final on first paint. Plain <img> (not next/image) so a logo on any host
 * can't crash the page.
 */
function BrandHeader({ company, logoOk }: { company: SqrCompany | null; logoOk: boolean }) {
  const [logoFailed, setLogoFailed] = useState(false);
  const logo = logoOk && company?.logo && !logoFailed ? company.logo : null;
  const name = company?.name?.trim();
  return (
    <div className="flex items-center justify-center px-4 py-3 border-b border-gray-200 min-h-[52px]">
      {logo ? (
        // eslint-disable-next-line @next/next/no-img-element -- remote logo, any host
        <img src={logo} alt={name ?? ""} className="h-7 w-auto max-w-[70%] object-contain" onError={() => setLogoFailed(true)} />
      ) : name ? (
        <span className="text-h2 font-bold text-black">{name}</span>
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- bundled fallback logo
        <img src="/witomark-logo.png" alt="Witomark" className="h-7 w-auto object-contain" />
      )}
    </div>
  );
}

/** Landing-card icon — the same image the QR Fingerprint landing page uses. */
function SecureQrIcon() {
  // eslint-disable-next-line @next/next/no-img-element -- small static icon
  return <img src="/Landing-Page-Mock-Fingerprint.png" alt="" width={56} height={56} className="w-14 h-14 object-contain" />;
}

/**
 * Positioning guide over the camera — larger and bolder than the canvas pill,
 * per the SQR design. Progress variant shows a bar under the text.
 */
function GuideBox({ guide }: { guide: ScanGuide }) {
  const isProgress = guide.progress !== undefined;
  return (
    <div className="absolute inset-x-0 bottom-[12%] z-20 flex justify-center pointer-events-none px-4">
      <div
        className={`rounded-md text-white font-semibold text-center shadow ${isProgress ? "w-[78%] px-4 pt-2 pb-2.5" : "px-5 py-2"}`}
        style={{ backgroundColor: guide.color }}
      >
        <p className="text-[1.15rem] leading-tight">{guide.text}</p>
        {isProgress && (
          <div className="mt-2 h-1 rounded-full bg-white/30 overflow-hidden">
            <div className="h-full bg-white rounded-full" style={{ width: `${guide.progress}%` }} />
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Debug unlock — same gesture and password as the QR Fingerprint landing page
 * (ActiveQRLandingPage): tap the icon 5 times, then enter the password.
 */
const DEBUG_TAPS = 5;
const DEBUG_PASSWORD = "witoadmin@123";
function DebugUnlockModal({ onClose }: { onClose: () => void }) {
  const { enableDebug } = useDebug();
  const [value, setValue] = useState("");
  const [wrong, setWrong] = useState(false);
  const submit = () => {
    if (value === DEBUG_PASSWORD) {
      enableDebug();
      onClose();
    } else {
      setWrong(true);
    }
  };
  return (
    <div className="fixed inset-0 z-[9998] flex items-center justify-center bg-black/60">
      <div className="bg-white rounded-2xl p-6 mx-6 shadow-xl w-full max-w-xs">
        <h3 className="text-h2 font-bold mb-3 text-black">Debug Mode</h3>
        <input
          type="password"
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setWrong(false);
          }}
          onKeyDown={(e) => e.key === "Enter" && submit()}
          placeholder="Enter password"
          className="w-full border border-gray-300 rounded-lg px-3 py-2 text-body text-black mb-2 outline-none focus:border-gray-500"
          autoFocus
        />
        {wrong && <p className="text-red-500 text-ref mb-2">Incorrect password</p>}
        <div className="flex gap-2 mt-1">
          <button onClick={onClose} className="flex-1 py-2 text-btn border border-gray-200 rounded-full text-gray-700">
            Cancel
          </button>
          <button onClick={submit} className="flex-1 py-2 text-btn bg-black text-white rounded-full">
            Enter
          </button>
        </div>
      </div>
    </div>
  );
}

function ResultCard({ verdict, details }: { verdict: Verdict; details: SqrDetails | null }) {
  const ui = RESULT_UI[verdict];
  const product = verdict === "genuine" ? details?.product : null;
  const [expanded, setExpanded] = useState(false);
  const [imageFailed, setImageFailed] = useState(false);
  const description = product?.description?.trim();
  // READ MORE only when the 3-line clamp actually cuts text off — measured,
  // not guessed from character count (fonts and screen widths vary).
  const descRef = useRef<HTMLParagraphElement>(null);
  const [truncated, setTruncated] = useState(false);
  useLayoutEffect(() => {
    const el = descRef.current;
    if (!el || expanded) return;
    const check = () => setTruncated(el.scrollHeight > el.clientHeight + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [description, expanded]);
  return (
    <div className="border border-gray-200 rounded-xl overflow-hidden bg-white">
      <div className="flex items-center gap-3 p-3">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={ui.icon} alt="" className="w-11 h-11 object-contain shrink-0" />
        <div>
          <p className="text-h2 font-bold text-black leading-tight">{ui.title}</p>
          <p className="text-ref text-black">{ui.body}</p>
        </div>
      </div>
      {product && (product.image || product.name || description) && (
        <div className="border-t border-gray-200">
          {product.image && !imageFailed && (
            // eslint-disable-next-line @next/next/no-img-element -- remote product image, any host
            <img src={product.image} alt={product.name ?? "Product"} className="w-full aspect-[4/3] object-cover" onError={() => setImageFailed(true)} />
          )}
          {(product.name || description) && (
            <div className="px-4 py-3">
              {product.name && <p className="text-body font-bold text-black">{product.name}</p>}
              {description && (
                <p ref={descRef} className={`text-ref text-black mt-1 ${expanded ? "" : "line-clamp-3"}`}>
                  {description}
                </p>
              )}
              {(truncated || expanded) && (
                <button onClick={() => setExpanded((v) => !v)} className="text-ref font-medium text-[#02BC5F] mt-1">
                  {expanded ? "READ LESS" : "READ MORE"}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function SqrPage() {
  const params = useParams();
  const sqrId = String(params.id ?? "");
  const { isDebug, addLog, qrSizeRange, setQRSizeRange } = useDebug();
  const location = useLocationManager();

  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [screen, setScreen] = useState<Screen>("landing");
  const [verifying, setVerifying] = useState(false);
  const [slowNetwork, setSlowNetwork] = useState(false);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [referenceId, setReferenceId] = useState<string | null>(null);
  const [locationDenied, setLocationDenied] = useState(false);
  const [debugTaps, setDebugTaps] = useState(0);
  const [showDebugUnlock, setShowDebugUnlock] = useState(false);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const details = load.kind === "ready" ? load.details : null;

  const onComplete = async (summary: ScanSummary) => {
    setVerifying(true);
    setSlowNetwork(false);
    slowTimer.current = setTimeout(() => setSlowNetwork(true), SLOW_NETWORK_MS);
    try {
      const loc = await location.ensure(addLog);
      const res = await postSqrAuth({
        sqr_id: sqrId,
        error_stream: summary.frames.map((f) => Number(f.ber.toFixed(2))),
        latitude: loc?.latitude ?? null,
        longitude: loc?.longitude ?? null,
        frame_details: summary.frames,
      });
      setVerdict(res.result);
      setReferenceId(res.referenceId);
    } catch (e) {
      addLog(`[SQR] auth failed: ${e instanceof Error ? e.message : String(e)}`);
      setVerdict(e instanceof SqrApiError && e.status === null ? "network_error" : "error");
      setReferenceId(null);
    } finally {
      if (slowTimer.current) clearTimeout(slowTimer.current);
      setVerifying(false);
      setSlowNetwork(false);
      setScreen("result");
    }
  };

  const scanner = useWatermarkScanner({
    maxAttempts: Infinity,
    technicalOverlay: isDebug,
    maxBerFrames: MAX_FRAMES,
    onComplete: (s) => void onComplete(s),
    sizeRange: isDebug ? qrSizeRange : undefined,
    centerZoneFraction: CENTER_ZONE_FRACTION,
    progressOverlay: true,
    htmlGuide: true,
    onLog: isDebug ? (msg) => addLog(`[SQR] ${msg}`) : undefined,
  });

  useEffect(() => {
    if (!/^[A-Za-z0-9_-]{8}$/.test(sqrId)) {
      setLoad({ kind: "not_found" });
      return;
    }
    let cancelled = false;
    getSqrDetails(sqrId)
      .then(async (d) => {
        // Keep the spinner until the logo is ready (or known broken), so the
        // header never changes after it first appears.
        const logoOk = d.company?.logo ? await preloadImage(d.company.logo, LOGO_PRELOAD_TIMEOUT_MS) : false;
        if (!cancelled) setLoad({ kind: "ready", details: d, logoOk });
      })
      .catch((e) => {
        if (!cancelled) setLoad(e instanceof SqrApiError && e.status === 404 ? { kind: "not_found" } : { kind: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, [sqrId]);

  useEffect(() => () => {
    if (slowTimer.current) clearTimeout(slowTimer.current);
  }, []);

  const startScan = () => {
    if (!details) return;
    setVerdict(null);
    setReferenceId(null);
    setLocationDenied(false);
    setScreen("scan");
    // The debug panel's size range is shared app-wide; seed it with SQR's own
    // defaults each time (as the QR Fingerprint scanner does with its own).
    setQRSizeRange({ min: DETECT_MIN_SIZE, ideal: DETECT_IDEAL_SIZE, max: DETECT_MAX_SIZE });
    // Camera starts immediately; location is fetched in parallel and only
    // awaited when the auth request is sent (same as the QR Fingerprint flow).
    location.prefetch(addLog);
    scanner.start({
      identifier: sqrId,
      thresholdPct: details.threshold,
      gridSize: null, // one bit per module: v3 = 29x29 = 841 bits
      seedHash: "crc32",
      checkText: (text) => {
        const id = sqrIdFromText(text);
        if (!id) return "Not a valid Secure QR";
        if (id !== sqrId) return "URL and Secure QR don't match";
        return null;
      },
    });
    checkLocationPermission().then((ok) => {
      if (!ok) {
        scanner.stop();
        setLocationDenied(true);
      }
    });
  };

  const company = details?.company ?? null;
  const logoOk = load.kind === "ready" && load.logoOk;

  // ---- Loading / not found / failed / inactive ----
  if (load.kind === "loading") {
    return (
      <div className="min-h-screen bg-white flex items-center justify-center">
        <Loader className="w-8 h-8 animate-spin text-gray-400" />
      </div>
    );
  }
  if (load.kind === "failed") {
    return (
      <div className="min-h-screen bg-white flex flex-col items-center justify-center gap-4 px-8 text-center">
        <p className="text-body text-black">Unable to load product information. Please check your connection and refresh the page.</p>
        <button onClick={() => window.location.reload()} className="px-8 py-3 bg-black text-white rounded-full text-btn font-medium">
          Refresh
        </button>
      </div>
    );
  }
  const banner = load.kind === "not_found" ? STATUS_BANNER.NotFound : details && details.status !== "Active" ? STATUS_BANNER[details.status] ?? STATUS_BANNER.Inactive : null;
  if (banner) {
    return (
      <div className="min-h-screen bg-white">
        <div className="max-w-md mx-auto">
          <BrandHeader company={company} logoOk={logoOk} />
          <div className="bg-[#FFFBBD] border-b border-[#efe9a0] px-4 py-4">
            <p className="text-h2 font-bold text-black">{banner.title}</p>
            <p className="text-body text-black mt-1">{banner.body}</p>
          </div>
        </div>
      </div>
    );
  }

  // ---- Landing ----
  if (screen === "landing") {
    return (
      <div className="min-h-screen bg-white">
        <div className="max-w-md mx-auto">
          <BrandHeader company={company} logoOk={logoOk} />
          <div className="p-4 flex flex-col gap-4">
            <div className="flex items-center gap-3">
              <button
                type="button"
                aria-label="Secure QR"
                className="shrink-0"
                onClick={() => {
                  if (isDebug) return;
                  const next = debugTaps + 1;
                  setDebugTaps(next >= DEBUG_TAPS ? 0 : next);
                  if (next >= DEBUG_TAPS) setShowDebugUnlock(true);
                }}
              >
                <SecureQrIcon />
              </button>
              <div>
                <p className="text-h2 font-bold text-black">Verify authenticity</p>
                <p className="text-body text-black">Scan the Secure QR Code and verify product authenticity in seconds</p>
              </div>
            </div>
            <div className="bg-[#EAFBEA] border border-[#BFE8C0] rounded-md py-2.5 text-center">
              <p className="text-body text-black">Camera and Location permission required</p>
            </div>
            <div className="flex justify-center">
              <button
                onClick={startScan}
                className="py-3 px-8 bg-black text-white text-btn font-medium rounded-full flex items-center justify-center gap-2 min-w-[200px]"
              >
                {/* eslint-disable-next-line @next/next/no-img-element -- small icon */}
                <img src="/camera.png" alt="" width={20} height={20} />
                Scan Secure QR
              </button>
            </div>
          </div>
        </div>
        {showDebugUnlock && <DebugUnlockModal onClose={() => setShowDebugUnlock(false)} />}
      </div>
    );
  }

  // ---- Result ----
  if (screen === "result" && verdict) {
    return (
      <div className="min-h-screen bg-white">
        <div className="max-w-md mx-auto">
          <BrandHeader company={company} logoOk={logoOk} />
          <div className="p-4 flex flex-col gap-4">
            <ResultCard verdict={verdict} details={details} />
            <button onClick={startScan} className="mx-auto px-[3rem] py-[0.9rem] bg-black text-white rounded-full text-btn font-medium">
              Scan Again
            </button>
            {referenceId && (
              <p className="text-ref text-gray-500 text-center">
                Ref ID: <span className="select-all">{referenceId}</span>
              </p>
            )}
          </div>
        </div>
      </div>
    );
  }

  // ---- Scan & Verify ----
  const blocked = scanner.cameraPermissionDenied || locationDenied || scanner.cameraResolutionTooLow;
  const showGuide = scanner.status === "scanning" && !blocked && !scanner.cameraInitialising && !verifying;
  return (
    <div className="min-h-screen bg-white">
      <div className="max-w-md mx-auto">
        <BrandHeader company={company} logoOk={logoOk} />
        <div className="p-4">
          <p className="text-body text-black text-center mb-4">
            Fit the QR Code in the green square frame <br /> and hold steady to verify authenticity
          </p>

          <CameraView
            videoRef={scanner.videoRef}
            overlayCanvasRef={scanner.overlayCanvasRef}
            showGuide={false}
            cameraPermissionDenied={scanner.cameraPermissionDenied}
            locationPermissionDenied={locationDenied}
            cameraResolutionTooLow={scanner.cameraResolutionTooLow}
          >
            {showGuide && (
              <div
                className="absolute top-1/2 left-1/2 pointer-events-none z-10"
                style={{ width: `${scanner.guidePx}px`, height: `${scanner.guidePx}px`, transform: "translate(-50%, -50%)" }}
              >
                <div className="absolute top-0 left-0 w-6 h-6 border-t-4 border-l-4 border-[#1CE882]" />
                <div className="absolute top-0 right-0 w-6 h-6 border-t-4 border-r-4 border-[#1CE882]" />
                <div className="absolute bottom-0 left-0 w-6 h-6 border-b-4 border-l-4 border-[#1CE882]" />
                <div className="absolute bottom-0 right-0 w-6 h-6 border-b-4 border-r-4 border-[#1CE882]" />
              </div>
            )}

            {showGuide && scanner.guide && <GuideBox guide={scanner.guide} />}

            {scanner.cameraInitialising && !blocked && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#f2f2f2]">
                <p className="text-body text-black">Initialising camera...</p>
              </div>
            )}

            {verifying && (
              <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-[#f2f2f2] gap-3 p-4">
                <LoaderCircle className="w-10 h-10 animate-spin text-black" strokeWidth={1.5} />
                <p className="text-h2 font-bold text-black text-center leading-tight">
                  Verifying <br /> Fingerprint...
                </p>
                {slowNetwork && (
                  <span className="px-3 py-1 rounded bg-[#f9e4e4] border border-[#f1c4c4] text-ref font-medium text-[#7a1f1f]">
                    Slow internet connection
                  </span>
                )}
              </div>
            )}
          </CameraView>

          {scanner.textError && !verifying && (
            <div className="mt-4 bg-[#f9e4e4] border border-[#f1c4c4] rounded-lg px-4 py-3">
              <p className="text-body text-[#d15946]">{scanner.textError}</p>
            </div>
          )}

          {scanner.status === "error" && (
            <div className="mt-4 bg-[#f9e4e4] border border-[#f1c4c4] rounded-lg px-4 py-3">
              <p className="text-body text-[#d15946]">{scanner.errorMessage}</p>
            </div>
          )}

          {(scanner.cameraPermissionDenied || locationDenied || scanner.status === "error") && (
            <div className="mt-4 text-center">
              <button onClick={startScan} className="px-8 py-3 bg-black text-white rounded-full text-btn font-medium">
                Retry
              </button>
            </div>
          )}

          {isDebug && (
            <DebugPanel
              zoomLevel={scanner.zoomLevel}
              onZoomChange={scanner.handleZoomChange}
              backCameraDevices={scanner.backCameras}
              selectedDeviceId={scanner.selectedDeviceId}
              onDeviceChange={scanner.switchCamera}
            />
          )}
        </div>
      </div>
    </div>
  );
}
