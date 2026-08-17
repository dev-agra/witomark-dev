"use client";

import React, { useRef, useState, useEffect } from "react";
import { Loader } from "lucide-react";

import { checkLocationPermission } from "../../utils/location";
import { useLocationManager } from "@/hooks/useLocationManager";
import CameraView from "@/components/CameraView";
import { baseURL } from "@/utils/constants";
import { useParams } from "next/navigation";
import ActiveQRLandingPage from "@/components/ActiveQRLandingPage";
import InActiveQRLandingPage from "@/components/InActiveQRLandingPage";
import {
  selectBestCamera as selectBestCameraShared,
  zoomForFocusDistance,
  type CameraCapabilityResult,
} from "@/lib/camera";
import { drawGuideMessage as drawGuideMessageShared } from "@/lib/scanner-ui";
import type { QRScannerResult, CameraDimensions, Product, AuthVerdict } from "@/types/scanner";
import { SETTINGS, MIN_CAMERA_RESOLUTION, MAX_BER_FRAMES, ZXING_DETECTION_SIZE } from "@/constants/scanner";
import {
  extractSlug,
  extractGridSizeFromUrl,
  VALID_QR_LETTERS,
} from "@/lib/qr-validation";
import {
  generateReferenceQRCanvas,
  applyPerspectiveCorrection,
  eccAlignFullQR,
  extractNoise324,
  binarizeCanvas,
  resizeToGridSize,
  extractBinaryArray,
} from "@/lib/qr-processing";
import { authenticateWithBatches, pollUntilMaintenanceOver } from "@/lib/frame-api";
import { useDebug } from "@/lib/debug-context";
import DebugPanel from "@/components/DebugPanel";

// OpenCV is loaded at runtime via a CDN script tag; its API has no bundled types.
// TODO (security): serve opencv.js from public/ and verify with a static SRI hash
//   instead of relying on the CDN. Same applies to the zxing-wasm CDN script below.
declare global {
  interface Window {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    cv: any;
    ZXingWASM: {
      setZXingModuleOverrides: (config: {
        locateFile: (path: string) => string;
      }) => void;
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

const QRScanner = () => {
  const [error, setError] = useState<string | null>(null);
  const [dimen, setDimen] = useState<CameraDimensions | null>(null);
  const idealResolutionRef = useRef<number>(3000);
  const [showScanner, setShowScanner] = useState<boolean>(false);
  const [product, setProduct] = useState<Product | null>(null);
  const [productLoadError, setProductLoadError] = useState<boolean>(false);

  const [zoomLevel, setZoomLevel] = useState(() => SETTINGS.INITIAL_ZOOM_LEVEL);
  const savedZoomLevel = zoomLevel;
  // Single source of truth for "what zoom/focusMode SHOULD be applied right
  // now" — read by applyDesiredConstraints and by the mute/resume reassert
  // logic below. Kept in a ref (not just zoomLevel state) so a timer callback
  // registered well before a resume always reads the CURRENT desired value,
  // not whatever was captured in its closure when it was scheduled.
  const zoomLatestRef = useRef(SETTINGS.INITIAL_ZOOM_LEVEL);
  const desiredFocusModeRef = useRef<string | null>(null);
  // Debounces track.onmute — see applyDesiredConstraints's comment for why
  // mute alone must not be treated as a hard failure.
  const muteGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const zxingWasmLib = useRef<typeof window.ZXingWASM | null>(null);
  const openCVLoadedRef = useRef(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const processingRef = useRef(false);
  const animationFrameId = useRef<number | null>(null);
  const shouldContinueProcessing = useRef(true);
  const canvasContext = useRef<CanvasRenderingContext2D | null>(null);
  const lastProcessedTime = useRef<number>(0);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayContextRef = useRef<CanvasRenderingContext2D | null>(null);

  // Detection canvas: downscaled copy fed to ZXing for fast corner-point detection only.
  // The full-res canvasRef is still used for the actual QR crop — no quality impact.
  const detectionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const detectionContextRef = useRef<CanvasRenderingContext2D | null>(null);

  const consecutiveNoQRDetections = useRef<number>(0);

  // BER refs
  const referenceQRRef = useRef<HTMLCanvasElement | null>(null);
  const gridSizeRef = useRef<number>(90); // driven by API response grid_size

  // Hybrid refs
  const frameCount = useRef<number>(0);
  const storedFramesRef = useRef<
    { canvas: HTMLCanvasElement; cornerPoints: { x: number; y: number }[]; qrData: string }[]
  >([]);
  const scannedQRDataRef = useRef<string>("");
  const pendingQRDataRef = useRef<string>("");
  const pendingFramesRef = useRef<
    { canvas: HTMLCanvasElement; cornerPoints: { x: number; y: number }[]; qrData: string }[]
  >([]);

  // Config state
  const referenceLoadPromiseRef = useRef<Promise<void> | null>(null);
  const validQrRulesRef = useRef<string[]>([]);

  const location = useLocationManager();

  const [postScanStatus, setPostScanStatus] = useState({
    stage: "",
    progress: 0,
    isProcessing: false,
  });

  const [authResult, setAuthResult] = useState<AuthVerdict>(null);
  const [referenceId, setReferenceId] = useState<string | null>(null);

  const [showScanAgain, setShowScanAgain] = useState(false);
  const [backCameraDevices, setBackCameraDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [uiSelectedDeviceId, setUiSelectedDeviceId] = useState<string | null>(null);
  const [cameraCapabilities, setCameraCapabilities] = useState<
    Array<{
      deviceId: string;
      label: string;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- MediaTrackCapabilities doesn't cover vendor extensions (zoom, torch, focusMode)
      capabilities: any;
      score: number;
      error?: string;
    }>
  >([]);
  const [locationPermissionDenied, setLocationPermissionDenied] = useState<boolean>(false);
  const [cameraPermissionDenied, setCameraPermissionDenied] = useState<boolean>(false);
  const capabilitiesRetryAttempted = useRef<boolean>(false);
  const [isFlashOn, setIsFlashOn] = useState<boolean>(false);
  const [slowNetworkWarning, setSlowNetworkWarning] = useState<boolean>(false);
  const [showMaintenance, setShowMaintenance] = useState<boolean>(false);
  const [cameraInitialising, setCameraInitialising] = useState<boolean>(true);
  const [cameraResolutionTooLow, setCameraResolutionTooLow] = useState<boolean>(false);
  const [deviceNotSupported, setDeviceNotSupported] = useState<boolean>(false);
  const [showRetryButton, setShowRetryButton] = useState<boolean>(false);

  const { isDebug, setExtractionImages, setBinaryFrames, qrSizeRangeRef, addLog, qaSettings } = useDebug();

  const params = useParams();

  // ---- Product fetch ----

  useEffect(() => {
    const fetchProduct = async () => {
      try {
        const slug = encodeURIComponent(params.slug as string);
        const response = await fetch(`${baseURL}/fingerprints/qr-fingerprint-details/${slug}/`);
        const data = await response.json();
        if ((response.status === 502 || response.status === 503 || response.status === 504) && data?.maintenance === true) {
          setShowMaintenance(true);
          await pollUntilMaintenanceOver();
          setShowMaintenance(false);
          return fetchProduct();
        }
        if (!response.ok || !data.status) {
          if (data?.error === "Fingerprint is expired") {
            setProduct({ status: "Expired" });
          } else if (data?.error === "Fingerprint is archived") {
            setProduct({ status: "Archived" });
          } else {
            setProduct({ status: "NotFound" });
          }
          return;
        }
        validQrRulesRef.current = Array.isArray(data.valid_qr_check_rules)
          ? data.valid_qr_check_rules
          : [];
        setProduct({
          productName: data.product_name,
          productDetails: data.product_description,
          status: data.status,
          productImages: Array.isArray(data.product_images) ? data.product_images : [],
          companyGenericImage: data.company_generic_image ?? undefined,
          companyName: data.company_name,
          companyLogo: data.company_logo,
          isLaminated: data.is_laminated,
          cobranding: data.cobranding,
        });
      } catch (err) {
        console.error("Error fetching product:", err);
        setProductLoadError(true);
      }
    };
    fetchProduct();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- params.slug is stable for the lifetime of this page

  // Best-effort cache seed on landing page load — no UI blocking. If location is
  // already granted, we pre-cache coordinates so the fallback chain at send time
  // always has a value even if the scan-time fetch is slow.
  useEffect(() => {
    location.prefetch(addLog);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- addLog/location are stable

  const handleScanClick = () => {
    setShowScanner(true);
  };

  const handleRetry = () => {
    window.location.reload();
  };

  // ---- Initialization ----

  const openCVInit = () => {
    if (openCVLoadedRef.current) return;
    openCVLoadedRef.current = true;

    if (window.cv && window.cv.onRuntimeInitialized) {
      return;
    }

    const script = document.createElement("script");
    // TODO (security §1.1): move opencv.js to public/ and add an integrity= SRI hash
    script.src = "https://docs.opencv.org/4.8.0/opencv.js";
    script.async = true;
    script.onload = () => {
      if (window.cv) {
        window.cv.onRuntimeInitialized = () => {};
      }
    };

    document.body.appendChild(script);

    return () => {
      document.body.removeChild(script);
    };
  };

  const zxingWasmInit = () => {
    if (zxingWasmLib.current) return;

    const script = document.createElement("script");
    // TODO (security §1.1): move zxing-wasm to public/ and add an integrity= SRI hash
    script.src =
      "https://cdn.jsdelivr.net/npm/zxing-wasm@1.2.11/dist/iife/full/index.js";
    script.async = true;
    script.onload = () => {
      if (window.ZXingWASM) {
        window.ZXingWASM.setZXingModuleOverrides({
          locateFile: (path: string) =>
            `https://cdn.jsdelivr.net/npm/zxing-wasm@1.2.11/dist/full/${path}`,
        });
        zxingWasmLib.current = window.ZXingWASM;
      }
    };
    script.onerror = () => {
      console.error("Failed to load zxing-wasm from CDN");
      handleError(
        "Scanner could not start. Please check your connection and refresh the page.",
        "zxing_load_failed",
      );
    };
    document.body.appendChild(script);
  };

  // ---- Effects ----

  useEffect(() => {
    const ensureLocationPermission = async () => {
      const hasAccess = await checkLocationPermission();
      if (!hasAccess) {
        setLocationPermissionDenied(true);
        // Also check camera so both can be shown together if both are denied
        try {
          const camPerm = await navigator.permissions.query({ name: "camera" as PermissionName });
          if (camPerm.state === "denied") setCameraPermissionDenied(true);
        } catch { /* permissions API unavailable — setupCamera catch handles it */ }
      } else {
        setLocationPermissionDenied(false);
      }
      return hasAccess;
    };

    if (showScanner) {
      // Start loading OpenCV and ZXing immediately — don't wait for location
      // permission. On slow devices (e.g. S24 Ultra), WASM compilation can take
      // 10–20s; starting early ensures it's ready by the time frames are processed.
      openCVInit();
      zxingWasmInit();

      // Start camera immediately — location permission only blocks at send time,
      // not at camera open time. Running them in parallel hides the GPS timeout
      // (up to 5s on cold start) from the user entirely.
      setupCamera();
      location.prefetch(addLog);
      if (canvasRef.current) canvasContext.current = canvasRef.current.getContext("2d");
      if (overlayCanvasRef.current) overlayContextRef.current = overlayCanvasRef.current.getContext("2d");

      // Parallel permission check — if location is denied, tear down the camera
      // that just started; the denied overlay will render from state.
      ensureLocationPermission().then((hasLocation) => {
        if (!hasLocation) cleanup();
      });
    } else {
      cleanup();
    }
  }, [showScanner]); // eslint-disable-line react-hooks/exhaustive-deps -- intentional: setupCamera/cleanup use refs, not state

  useEffect(() => {
    if (!showScanner) return;

    const video = videoRef.current;
    if (!video) return;

    const handleVideoReady = () => {
      // HAVE_FUTURE_DATA (3) = canplay level — camera is already showing frames
      // at this point. Waiting for HAVE_ENOUGH_DATA (4) causes a visible stagger
      // on repeat scans because the guide is blocked while the camera is already live.
      if (video.readyState >= video.HAVE_FUTURE_DATA) {
        setCameraInitialising(false);
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          setDimen({
            width: video.videoWidth,
            height: video.videoHeight,
          });
        }

        shouldContinueProcessing.current = true;
        processFrame();

        if (
          cameraCapabilities.length === 0 &&
          !capabilitiesRetryAttempted.current
        ) {
          capabilitiesRetryAttempted.current = true;
          setTimeout(async () => {
            if (
              cameraCapabilities.length === 0 &&
              videoRef.current?.srcObject
            ) {
              const stream = videoRef.current.srcObject as MediaStream;
              const track = stream.getVideoTracks()[0];
              const capabilities = track.getCapabilities();
              const settings = track.getSettings();

              const mediaDevices = await navigator.mediaDevices.enumerateDevices();
              const currentDevice = mediaDevices.find(
                (d) => d.deviceId === settings.deviceId,
              );

              if (currentDevice) {
                setCameraCapabilities([
                  {
                    deviceId: currentDevice.deviceId,
                    label: currentDevice.label,
                    capabilities: capabilities,
                    score: 0,
                    error: undefined,
                  },
                ]);
              }
            }
          }, 1000);
        }
      }
    };

    video.addEventListener("loadedmetadata", handleVideoReady);
    video.addEventListener("loadeddata", handleVideoReady);
    video.addEventListener("play", handleVideoReady);
    video.addEventListener("canplay", handleVideoReady);

    if (video.readyState >= video.HAVE_FUTURE_DATA) {
      setCameraInitialising(false);
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        setDimen({
          width: video.videoWidth,
          height: video.videoHeight,
        });
      }
      shouldContinueProcessing.current = true;
      processFrame();
    }

    return () => {
      video.removeEventListener("loadedmetadata", handleVideoReady);
      video.removeEventListener("loadeddata", handleVideoReady);
      video.removeEventListener("play", handleVideoReady);
      video.removeEventListener("canplay", handleVideoReady);
      cleanup();
    };
  }, [showScanner]); // eslint-disable-line react-hooks/exhaustive-deps -- processFrame/cleanup read refs only; cameraCapabilities read via closure is intentional

  useEffect(() => {
    if (selectedDeviceId) {
      changeStream(selectedDeviceId);
    }
  }, [selectedDeviceId]); // eslint-disable-line react-hooks/exhaustive-deps -- changeStream uses refs only

  useEffect(() => {
    if (canvasRef.current) {
      canvasContext.current = canvasRef.current.getContext("2d");
    }
  }, []);

  useEffect(() => {
    if (overlayCanvasRef.current) {
      overlayContextRef.current = overlayCanvasRef.current.getContext("2d");
    }
  }, []);

  useEffect(() => {
    return () => {
      cleanup();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- cleanup-on-unmount; intentionally empty deps

  // ---- Camera Functions ----

  const selectBestCamera = async (
    devices: MediaDeviceInfo[],
  ): Promise<{ deviceId: string; zoomOverride: number | null }> => {
    const result = await selectBestCameraShared(
      devices,
      (results: CameraCapabilityResult[]) => {
        setCameraCapabilities(
          results.map((r) => ({
            deviceId: r.deviceId,
            label: r.label,
            capabilities: r.capabilities,
            score: 0,
            error: r.error,
          })),
        );
      },
      (message, reason) => {
        if (reason === "camera_focus_unsupported") setDeviceNotSupported(true);
        handleError(message, reason);
      },
    );
    if (result.deviceId) {
      if (result.maxResolution !== null) {
        idealResolutionRef.current = result.maxResolution;
      }
    }
    return { deviceId: result.deviceId, zoomOverride: result.zoomOverride };
  };

  // THE fix for zoom not surviving a screen lock (same root cause found and
  // fixed on TS Fingerprint — see src/app/ts/all/page.tsx for the full
  // writeup this is ported from).
  //
  // applyConstraints() REPLACES the track's whole constraint set, it doesn't
  // merge into it. Applying zoom, then focusMode, then torch as THREE
  // separate calls (as this file did before) leaves the track's stored set
  // as {torch: false} alone — zoom and focusMode are gone from it. The
  // hardware stays correctly configured for the moment (nothing actively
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
  // games needed.
  const applyDesiredConstraints = (track: MediaStreamTrack, zoomOverride?: number) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- vendor extensions (zoom/focusMode/torch) aren't in the standard MediaTrackCapabilities type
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

  const setupCamera = async () => {
    const t0 = performance.now();
    const ms = () => `+${Math.round(performance.now() - t0)}ms`;
    addLog(`[INIT] setupCamera start`);
    setCameraInitialising(true);
    try {
      const initialConstraints = {
        video: {
          facingMode: "environment",
          width: { ideal: idealResolutionRef.current },
          height: { ideal: idealResolutionRef.current },
        },
      };

      const mediaStream = await navigator.mediaDevices.getUserMedia(initialConstraints);
      addLog(`[INIT] getUserMedia ${ms()}`);

      const mediaDevices = await navigator.mediaDevices.enumerateDevices();
      const filteredDevices = mediaDevices.filter(
        (device) =>
          device.kind === "videoinput" &&
          device.label.toLowerCase().includes("back"),
      );
      addLog(`[INIT] enumerate ${ms()} → ${filteredDevices.length} back cam(s)`);

      setBackCameraDevices(filteredDevices);

      let deviceId: string | null = null;
      let zoomToApply = savedZoomLevel;

      if (filteredDevices.length > 0) {
        if (filteredDevices.length === 1) {
          // Single back camera — reuse the initial stream directly instead of
          // closing it and opening a new one. Saves one full getUserMedia
          // round-trip (~300-800 ms on low-end Android).
          addLog(`[INIT] single-cam fast path ${ms()}`);
          const initTrack = mediaStream.getVideoTracks()[0];
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const initCaps = initTrack.getCapabilities() as any;
          const minFocus = initCaps.focusDistance?.min ?? 0;

          if (minFocus > 0.25) {
            mediaStream.getTracks().forEach((t) => t.stop());
            setDeviceNotSupported(true);
            return;
          }

          const initSettings = initTrack.getSettings();
          const initW = initSettings.width;
          const initH = initSettings.height;
          const meetsMin = (w?: number, h?: number) =>
            w !== undefined && h !== undefined && Math.min(w, h) >= MIN_CAMERA_RESOLUTION;

          deviceId = filteredDevices[0].deviceId;
          zoomToApply = zoomForFocusDistance(minFocus, initCaps.zoom?.max);
          let streamToUse = mediaStream;

          if (!qaSettings.forceResolutionTooLow && !meetsMin(initW, initH)) {
            // The generic facingMode-negotiated stream came up short. This is
            // NOT fixed by re-asking via exact deviceId with the same ideal —
            // confirmed on a real device, re-asking for the same ideal:3000
            // landed on the byte-identical 2448x3000 both times. The actual
            // cause: idealResolutionRef.current stays at its flat default
            // (3000) for this path, because only the multi-camera branch's
            // selectBestCamera() ever reads the camera's OWN declared max
            // capability and bumps idealResolutionRef.current up to it before
            // asking again (src/lib/camera.ts maxResolution, consumed above at
            // "if (result.maxResolution !== null)"). A camera capable of e.g.
            // 4000x3000 asked for an ideal of exactly 3000 may land on a
            // discrete capture mode with a short side well under 3000 —
            // Chrome/Android's mode picker isn't guaranteed to round up. So:
            // read this camera's own capability ceiling and ask for THAT,
            // exactly mirroring what selectBestCamera does for multi-camera
            // devices, before deciding whether a retry can even help.
            const capMaxW = initCaps.width?.max;
            const capMaxH = initCaps.height?.max;
            const capMaxRes = capMaxW !== undefined && capMaxH !== undefined ? Math.min(capMaxW, capMaxH) : undefined;

            if (capMaxRes === undefined || capMaxRes < MIN_CAMERA_RESOLUTION) {
              // The camera itself can't do it, no matter how we ask — same
              // elimination selectBestCamera already applies to multi-camera
              // devices. Retrying would just waste a round-trip.
              addLog(`[INIT] single-cam capability max=${capMaxRes ?? 'unknown'} below min — no retry possible ${ms()}`);
              mediaStream.getTracks().forEach((t) => t.stop());
              setCameraResolutionTooLow(true);
              return;
            }

            addLog(`[INIT] single-cam initial ${initW}x${initH} below min, capability max=${capMaxRes} — retrying at that ideal ${ms()}`);
            mediaStream.getTracks().forEach((t) => t.stop());
            idealResolutionRef.current = capMaxRes;
            try {
              streamToUse = await navigator.mediaDevices.getUserMedia({
                video: {
                  deviceId: { exact: deviceId },
                  width: { ideal: idealResolutionRef.current },
                  height: { ideal: idealResolutionRef.current },
                },
              });
              const retrySettings = streamToUse.getVideoTracks()[0].getSettings();
              addLog(`[INIT] retry negotiated ${retrySettings.width}x${retrySettings.height} ${ms()}`);
            } catch (retryError) {
              console.error("Targeted resolution retry failed:", retryError);
              setCameraResolutionTooLow(true);
              return;
            }
          }

          const finalSettings = streamToUse.getVideoTracks()[0].getSettings();
          if (qaSettings.forceResolutionTooLow || !meetsMin(finalSettings.width, finalSettings.height)) {
            streamToUse.getTracks().forEach((t) => t.stop());
            setCameraResolutionTooLow(true);
            return;
          }

          if (videoRef.current) videoRef.current.srcObject = streamToUse;
          addLog(`[INIT] stream assigned ${ms()} minFocus=${minFocus} zoom=${zoomToApply}x`);
        } else {
          // Multiple back cameras — probe each to select the best one, then
          // open a new stream on the winner.
          addLog(`[INIT] probing ${filteredDevices.length} cameras ${ms()}`);
          mediaStream.getTracks().forEach((track) => track.stop());

          try {
            const { deviceId: bestId, zoomOverride } = await selectBestCamera(filteredDevices);
            addLog(`[INIT] selectBestCamera ${ms()} → ${bestId?.slice(0, 8)}`);
            if (!bestId) return;
            deviceId = bestId;
            if (zoomOverride !== null) {
              zoomToApply = zoomOverride;
            }
          } catch (capabilityError) {
            console.error("Error fetching camera capabilities:", capabilityError);
            deviceId = filteredDevices[0].deviceId;
          }

          const newStream = await navigator.mediaDevices.getUserMedia({
            video: {
              deviceId: { exact: deviceId as string },
              width: { ideal: idealResolutionRef.current },
              height: { ideal: idealResolutionRef.current },
            },
          });
          addLog(`[INIT] final stream open ${ms()} zoom=${zoomToApply}x`);

          if (videoRef.current) {
            videoRef.current.srcObject = newStream;
          }
        }
      } else {
        if (videoRef.current) {
          videoRef.current.srcObject = mediaStream;
        }
      }

      const video = videoRef.current;
      if (!video) return;

      // Defer capability reads until the video is playing — on iOS/Safari,
      // getCapabilities() returns empty until the track is active.
      video.onloadedmetadata = async () => {
        addLog(`[INIT] onloadedmetadata — camera live ${ms()}`);
        video.play().catch(() => {});

        const activeStream = video.srcObject as MediaStream;
        if (!activeStream) return;

        const track = activeStream.getVideoTracks()[0];

        const onTrackInterrupted = () => {
          if (!shouldContinueProcessing.current) return;
          shouldContinueProcessing.current = false;
          setShowRetryButton(true);
          handleError("Camera unavailable. Please close other apps using the camera and tap Retry.", "camera_interrupted");
        };
        attachInterruptionHandlers(track, onTrackInterrupted);

        const capabilities = track.getCapabilities();

        // Instrumentation only (no behaviour change): log the resolution the device
        // ACTUALLY negotiated vs what we requested. On low-end Android a 3000px
        // request often silently falls back or returns upscaled pixels — this tells
        // us whether soft captures are a resolution/interpolation issue or focus.
        const camSettings = track.getSettings();
        addLog(`[CAM] requested=${idealResolutionRef.current} actual=${camSettings.width}x${camSettings.height} fps=${Math.round(camSettings.frameRate ?? 0)}`);

        if (cameraCapabilities.length === 0 && filteredDevices.length > 0) {
          const currentDeviceId = track.getSettings().deviceId;
          const currentDevice = filteredDevices.find(
            (d) => d.deviceId === currentDeviceId,
          );
          if (currentDevice) {
            setCameraCapabilities([
              {
                deviceId: currentDevice.deviceId,
                label: currentDevice.label,
                capabilities: capabilities,
                score: 0,
                error: undefined,
              },
            ]);
          }
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- zoom is a vendor extension not in the standard MediaTrackCapabilities type
        const maxZoom = (capabilities as any).zoom?.max ?? zoomToApply;
        if ("zoom" in capabilities) {
          zoomLatestRef.current = Math.min(zoomToApply, maxZoom);
          setZoomLevel(Math.min(zoomToApply, maxZoom));
          addLog(`[INIT] zoomLatestRef set to ${zoomLatestRef.current}x (zoomToApply=${zoomToApply}, maxZoom=${maxZoom})`);
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- focusMode is a vendor extension
        if ((capabilities as any).focusMode) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const focusModes: string[] = (capabilities as any).focusMode;
          desiredFocusModeRef.current = focusModes.includes("continuous")
            ? "continuous"
            : focusModes.includes("single-shot") ? "single-shot" : null;
        } else {
          desiredFocusModeRef.current = null;
        }
        // ONE call carrying zoom, focusMode, AND torch together — never
        // separate calls, which would leave whichever went last as the
        // track's entire stored constraint set. See applyDesiredConstraints.
        try {
          await applyDesiredConstraints(track);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- torch is a vendor extension
          if ((capabilities as any).torch) setIsFlashOn(false);
          const settledZoom = (track.getSettings() as unknown as { zoom?: number }).zoom;
          addLog(`[INIT] constraints applied — track.getSettings().zoom now reports ${settledZoom}, focusMode desired=${desiredFocusModeRef.current}`);
        } catch (err) {
          console.error("Failed to apply camera constraints:", err);
          addLog(`[INIT] applyDesiredConstraints threw: ${err instanceof Error ? err.message : String(err)}`);
        }

        const settings = track.getSettings();
        const w = settings.width;
        const h = settings.height;

        if (
          w !== undefined &&
          h !== undefined &&
          Math.min(w, h) < (qaSettings.forceResolutionTooLow ? 999999 : MIN_CAMERA_RESOLUTION)
        ) {
          activeStream.getTracks().forEach((t) => t.stop());
          video.srcObject = null;
          setCameraResolutionTooLow(true);
          return;
        }

        setDimen({ width: w ?? 0, height: h ?? 0 });

        if (deviceId) {
          setUiSelectedDeviceId(deviceId);
        }
      };
    } catch (err) {
      if (err instanceof Error && err.name === "NotAllowedError") {
        setCameraPermissionDenied(true);
      } else if (err instanceof Error && err.name === "NotReadableError") {
        setShowRetryButton(true);
        handleError("Camera unavailable. Please close other apps using the camera and tap Retry.", "camera_in_use");
      } else {
        setShowRetryButton(true);
        handleError("Camera unavailable. Please close other apps using the camera and tap Retry.", "camera-access-error");
      }
    }
  };

  const changeStream = async (deviceId: string) => {
    try {
      if (isFlashOn && videoRef.current?.srcObject) {
        try {
          const oldStream = videoRef.current.srcObject as MediaStream;
          const oldVideoTrack = oldStream.getVideoTracks()[0];
          if (oldVideoTrack) {
            await oldVideoTrack.applyConstraints({
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              advanced: [{ torch: false } as any],
            });
          }
        } catch (err) {
          console.error("Failed to turn off flash during stream change:", err);
        }
        setIsFlashOn(false);
      }

      const videoConstraints: MediaTrackConstraints = {
        deviceId: { exact: deviceId },
        width: { ideal: idealResolutionRef.current },
        height: { ideal: idealResolutionRef.current },
      };

      if (videoRef.current?.srcObject) {
        const oldStream = videoRef.current.srcObject as MediaStream;
        oldStream.getTracks().forEach((track) => track.stop());
      }

      const mediaStream = await navigator.mediaDevices.getUserMedia({
        video: videoConstraints,
        audio: false,
      });

      const video = videoRef.current;
      if (!video) return;
      video.srcObject = mediaStream;

      video.onloadedmetadata = async () => {
        video.play().catch(() => {});

        const track = mediaStream.getVideoTracks()[0];
        attachInterruptionHandlers(track, () => {
          if (!shouldContinueProcessing.current) return;
          shouldContinueProcessing.current = false;
          setShowRetryButton(true);
          handleError("Camera unavailable. Please close other apps using the camera and tap Retry.", "camera_interrupted");
        });
        const capabilities = track.getCapabilities();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const maxZoom = (capabilities as any).zoom?.max ?? savedZoomLevel;

        if ("zoom" in capabilities) {
          zoomLatestRef.current = Math.min(savedZoomLevel, maxZoom);
          setZoomLevel(Math.min(savedZoomLevel, maxZoom));
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if ((capabilities as any).focusMode) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const focusModes: string[] = (capabilities as any).focusMode;
          desiredFocusModeRef.current = focusModes.includes("continuous")
            ? "continuous"
            : focusModes.includes("single-shot") ? "single-shot" : null;
        } else {
          desiredFocusModeRef.current = null;
        }
        // ONE call carrying zoom, focusMode, AND torch together — see
        // applyDesiredConstraints.
        try {
          await applyDesiredConstraints(track);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          if ((capabilities as any).torch) setIsFlashOn(false);
        } catch (err) {
          console.error("[Camera Switch] Failed to apply camera constraints:", err);
        }

        const settings = track.getSettings();
        const w = settings.width;
        const h = settings.height;

        if (
          w !== undefined &&
          h !== undefined &&
          Math.min(w, h) < (qaSettings.forceResolutionTooLow ? 999999 : MIN_CAMERA_RESOLUTION)
        ) {
          mediaStream.getTracks().forEach((t) => t.stop());
          video.srcObject = null;
          setCameraResolutionTooLow(true);
          return;
        }

        setDimen({ width: w ?? 0, height: h ?? 0 });
      };
    } catch (err) {
      setCameraInitialising(false);
      console.error("Failed to start video stream:", err);
      const name = (err as Error).name;
      if (name === "NotAllowedError" || name === "PermissionDeniedError") {
        setCameraPermissionDenied(true);
      }
    }
  };

  const stopCamera = async () => {
    try {
      await cleanup();
    } finally {
      setShowScanAgain(true);
    }
  };

  const startNewScan = async () => {
    try {
      setShowScanAgain(false);
      resetState();

      requestAnimationFrame(() => {
        if (videoRef.current) {
          setupCamera();
        } else {
          setTimeout(startNewScan, 100);
        }
      });
    } catch {
      handleError("Something went wrong. Please try again.", "processing_error");
    }
  };

  const handleScanAgain = async () => {
    await startNewScan();
  };

  const cleanup = async () => {
    shouldContinueProcessing.current = false;
    processingRef.current = false;

    if (animationFrameId.current) {
      cancelAnimationFrame(animationFrameId.current);
      animationFrameId.current = null;
    }
    if (muteGraceTimerRef.current) {
      clearTimeout(muteGraceTimerRef.current);
      muteGraceTimerRef.current = null;
    }

    if (isFlashOn && videoRef.current?.srcObject) {
      try {
        const stream = videoRef.current.srcObject as MediaStream;
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack) {
          await videoTrack.applyConstraints({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            advanced: [{ torch: false } as any],
          });
        }
      } catch (err) {
        console.error("Failed to turn off flash during cleanup:", err);
      }
      setIsFlashOn(false);
    }

    if (videoRef.current?.srcObject) {
      const stream = videoRef.current.srcObject as MediaStream;
      stream.getTracks().forEach((track) => track.stop());
      videoRef.current.srcObject = null;
    }

    if (overlayCanvasRef.current && overlayContextRef.current) {
      overlayContextRef.current.clearRect(
        0,
        0,
        overlayCanvasRef.current.width,
        overlayCanvasRef.current.height,
      );
    }

    if (canvasRef.current) {
      const context = canvasRef.current.getContext("2d");
      context?.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
    }

    if (detectionCanvasRef.current) {
      const context = detectionCanvasRef.current.getContext("2d");
      context?.clearRect(0, 0, detectionCanvasRef.current.width, detectionCanvasRef.current.height);
    }
  };

  const resetState = () => {
    shouldContinueProcessing.current = true;
    // Kill any pending frame from the previous scan so re-scan starts one clean loop.
    if (animationFrameId.current) {
      cancelAnimationFrame(animationFrameId.current);
      animationFrameId.current = null;
    }
    lastProcessedTime.current = 0;
    consecutiveNoQRDetections.current = 0;
    capabilitiesRetryAttempted.current = false;
    setError(null);
    setDimen(null);

    setIsFlashOn(false);
    setSlowNetworkWarning(false);
    setCameraInitialising(true);
    setShowRetryButton(false);
    setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
    setAuthResult(null);
    setReferenceId(null);
    frameCount.current = 0;
    // Aggressively release canvas GPU memory — set dimensions to 0 before removing
    storedFramesRef.current.forEach((f) => {
      try {
        f.canvas.width = 0;
        f.canvas.height = 0;
        f.canvas.remove();
      } catch {
        /* ignore */
      }
    });
    storedFramesRef.current = [];
    scannedQRDataRef.current = "";
    pendingQRDataRef.current = "";
    pendingFramesRef.current.forEach((f) => {
      try {
        f.canvas.width = 0;
        f.canvas.height = 0;
        f.canvas.remove();
      } catch {
        /* ignore */
      }
    });
    pendingFramesRef.current = [];
    if (referenceQRRef.current) {
      try {
        referenceQRRef.current.width = 0;
        referenceQRRef.current.height = 0;
        referenceQRRef.current.remove();
      } catch {
        /* ignore */
      }
    }
    referenceQRRef.current = null;
    referenceLoadPromiseRef.current = null;
  };

  // ---- QR Scanning ----

  const scanWithZxingWasm = async (
    imageData: ImageData,
  ): Promise<QRScannerResult | null> => {
    if (!zxingWasmLib.current) {
      return null;
    }

    try {
      const results = await zxingWasmLib.current.readBarcodesFromImageData(
        imageData,
        {
          tryHarder: true,
          formats: ["QRCode"],
        },
      );

      if (!results || results.length === 0) {
        return null;
      }

      const qr = results[0];
      if (!qr.position) {
        return null;
      }

      return {
        data: qr.text,
        cornerPoints: [
          { x: qr.position.topLeft.x, y: qr.position.topLeft.y },
          { x: qr.position.topRight.x, y: qr.position.topRight.y },
          { x: qr.position.bottomRight.x, y: qr.position.bottomRight.y },
          { x: qr.position.bottomLeft.x, y: qr.position.bottomLeft.y },
        ],
      };
    } catch (err) {
      console.error("zxing-wasm scan error:", err);
      return null;
    }
  };

  // Schedules the next frame, guaranteeing only ONE rAF loop is ever pending.
  // The video fires several ready events (loadedmetadata/loadeddata/play/canplay)
  // and each — plus every re-scan — used to start its own self-rescheduling chain,
  // so frameCount advanced multiple times per tick (progress jumped 30/60/90 on
  // re-scan). Cancelling the prior pending frame collapses them into one loop.
  const scheduleNextFrame = () => {
    if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current);
    animationFrameId.current = requestAnimationFrame(processFrame);
  };

  const processFrame = async () => {
    if (
      !shouldContinueProcessing.current ||
      processingRef.current ||
      !videoRef.current ||
      !canvasRef.current
    ) {
      return;
    }

    const currentTime = Date.now();
    if (
      currentTime - lastProcessedTime.current <
      SETTINGS.FRAME_PROCESSING_INTERVAL
    ) {
      scheduleNextFrame();
      return;
    }

    processingRef.current = true;
    lastProcessedTime.current = currentTime;

    if (!canvasContext.current) {
      processingRef.current = false;
      scheduleNextFrame();
      return;
    }

    try {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      if (
        canvas.width !== video.videoWidth ||
        canvas.height !== video.videoHeight
      ) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
      }
      canvasContext.current.drawImage(video, 0, 0);

      // Downscale to detection canvas for ZXing — faster scan, same corner-point accuracy.
      // The full-res canvasRef is preserved for the crop below; no noise quality impact.
      const detScale = Math.min(
        ZXING_DETECTION_SIZE / video.videoWidth,
        ZXING_DETECTION_SIZE / video.videoHeight,
      );
      const detW = Math.round(video.videoWidth * detScale);
      const detH = Math.round(video.videoHeight * detScale);
      if (!detectionCanvasRef.current) {
        detectionCanvasRef.current = document.createElement("canvas");
      }
      const detCanvas = detectionCanvasRef.current;
      if (detCanvas.width !== detW || detCanvas.height !== detH) {
        detCanvas.width = detW;
        detCanvas.height = detH;
        detectionContextRef.current = detCanvas.getContext("2d");
      }
      if (!detectionContextRef.current) {
        detectionContextRef.current = detCanvas.getContext("2d");
      }
      detectionContextRef.current!.drawImage(video, 0, 0, detW, detH);
      const smallImageData = detectionContextRef.current!.getImageData(0, 0, detW, detH);

      if (!shouldContinueProcessing.current) {
        return;
      }

      const detResult = await scanWithZxingWasm(smallImageData);
      if (!detResult) {
        throw new Error("No QR code found");
      }
      // Scale corner points back to full-res coordinates for cropping and size checks.
      const result: QRScannerResult = {
        data: detResult.data,
        cornerPoints: detResult.cornerPoints.map((p) => ({
          x: p.x / detScale,
          y: p.y / detScale,
        })),
      };

      if (overlayCanvasRef.current && overlayContextRef.current) {
        const overlay = overlayCanvasRef.current;
        if (
          overlay.width !== video.videoWidth ||
          overlay.height !== video.videoHeight
        ) {
          overlay.width = video.videoWidth;
          overlay.height = video.videoHeight;
        }
        overlayContextRef.current.clearRect(0, 0, overlay.width, overlay.height);
        if (frameCount.current > 0 && frameCount.current < MAX_BER_FRAMES) {
          const prog = Math.round((frameCount.current / MAX_BER_FRAMES) * 100);
          drawGuideMessage(overlayContextRef.current, `Scanning... ${prog}%`, video.videoWidth, video.videoHeight, "#037a3f", prog);
        }
      }

      if (
        (result.data === "" && result.cornerPoints?.length === 4) ||
        !result?.data
      ) {
        handleError(
          "Unable to read the QR code. Please try scanning again.",
          "qr_detection_error",
        );
      } else {
        setError((prev) => (prev ? "" : prev));

        const sizeStatus = checkQRSizeFromCornerPoints(result.cornerPoints);

        if (overlayContextRef.current) {
          const avgSide = sizeStatus.width;
          const guideMin = isDebug ? qrSizeRangeRef.current.min : SETTINGS.MIN_QR_SIZE;
          const guideMax = isDebug ? qrSizeRangeRef.current.max : SETTINGS.MAX_QR_SIZE;

          if (avgSide < guideMin) {
            drawGuideMessage(
              overlayContextRef.current,
              "Move closer",
              video.videoWidth,
              video.videoHeight,
              "#3b14b8",
            );
          } else if (avgSide > guideMax) {
            drawGuideMessage(
              overlayContextRef.current,
              "Move back",
              video.videoWidth,
              video.videoHeight,
              "#ad3b00",
            );
          }
        }

        if (sizeStatus.valid) {
          // Only scan if QR is in the center 1000×1000 px of the video frame
          const pts = result.cornerPoints;
          const qrCenterX = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) / 4;
          const qrCenterY = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) / 4;
          const vw = video.videoWidth,
            vh = video.videoHeight;
          const centerZone = 1000;
          const left = (vw - centerZone) / 2,
            top = (vh - centerZone) / 2;
          if (
            qrCenterX < left ||
            qrCenterX > left + centerZone ||
            qrCenterY < top ||
            qrCenterY > top + centerZone
          ) {
            if (overlayContextRef.current) {
              drawGuideMessage(
                overlayContextRef.current,
                "Center the QR code",
                vw,
                vh,
                "#800e83",
              );
            }
            return;
          }

          consecutiveNoQRDetections.current = 0;

          // Fingerprint flow: the backend sends the full QR URL(s) as rules, so
          // the scanned QR must match one of them exactly — no partial/suffix match.
          if (
            validQrRulesRef.current.length > 0 &&
            !validQrRulesRef.current.includes(result.data.trim())
          ) {
            handleError("Please scan correct QR Fingerprint", "invalid_qr");
            return;
          }

          // Hard cap
          if (frameCount.current >= MAX_BER_FRAMES) return;

          // Crop QR region from video using drawImage (GPU-accelerated, fast) —
          // avoids storing full-res ImageData in the JS heap
          const framePts = result.cornerPoints;
          const xs = framePts.map((p) => p.x);
          const ys = framePts.map((p) => p.y);
          const pad = 80;
          const cropX = Math.max(0, Math.floor(Math.min(...xs)) - pad);
          const cropY = Math.max(0, Math.floor(Math.min(...ys)) - pad);
          const cropW = Math.min(
            video.videoWidth - cropX,
            Math.ceil(Math.max(...xs)) - cropX + pad * 2,
          );
          const cropH = Math.min(
            video.videoHeight - cropY,
            Math.ceil(Math.max(...ys)) - cropY + pad * 2,
          );
          const cropCanvas = document.createElement("canvas");
          cropCanvas.width = cropW;
          cropCanvas.height = cropH;
          cropCanvas
            .getContext("2d")!
            .drawImage(
              canvasRef.current!,
              cropX,
              cropY,
              cropW,
              cropH,
              0,
              0,
              cropW,
              cropH,
            );
          const croppedCorners = framePts.map((p) => ({
            x: p.x - cropX,
            y: p.y - cropY,
          }));
          const frameData = {
            canvas: cropCanvas,
            cornerPoints: croppedCorners,
            qrData: result.data,
          };

          // ---- QR identity guard ----
          if (!scannedQRDataRef.current) {
            // First QR ever — commit immediately
            scannedQRDataRef.current = result.data;
            pendingQRDataRef.current = "";
            pendingFramesRef.current = [];
            // Preload reference data in background while frames are still being captured
            const slug = extractSlug(result.data);
            loadReferenceData(slug, result.data);
          } else if (result.data === scannedQRDataRef.current) {
            // Same as committed QR — clear any pending challenge
            if (pendingFramesRef.current.length > 0) {
              pendingFramesRef.current = [];
              pendingQRDataRef.current = "";
            }
          } else {
            // Different QR — accumulate into pending
            if (result.data !== pendingQRDataRef.current) {
              // New pending QR — release old pending canvases before replacing
              pendingFramesRef.current.forEach((f) => {
                try {
                  f.canvas.remove();
                } catch {
                  /* ignore */
                }
              });
              pendingQRDataRef.current = result.data;
              pendingFramesRef.current = [frameData];
            } else {
              pendingFramesRef.current.push(frameData);
            }
            // Promote to committed after 5 consistent pending frames
            if (pendingFramesRef.current.length >= 5) {
              console.log(
                `[Capture] New QR confirmed after 5 frames: ${extractSlug(scannedQRDataRef.current)} → ${extractSlug(result.data)}`,
              );
              storedFramesRef.current.forEach((f) => {
                try {
                  f.canvas.remove();
                } catch {
                  /* ignore */
                }
              });
              storedFramesRef.current = [...pendingFramesRef.current];
              frameCount.current = storedFramesRef.current.length;
              scannedQRDataRef.current = result.data;
              pendingQRDataRef.current = "";
              pendingFramesRef.current = [];
              if (referenceQRRef.current) {
                try {
                  referenceQRRef.current.width = 0;
                  referenceQRRef.current.height = 0;
                } catch {
                  /* ignore */
                }
              }
              referenceQRRef.current = null;
              const newSlug = extractSlug(result.data);
              loadReferenceData(newSlug, result.data);
            }
            if (overlayContextRef.current && videoRef.current) {
              const captureProgress = Math.round(
                (frameCount.current / MAX_BER_FRAMES) * 100,
              );
              drawGuideMessage(
                overlayContextRef.current,
                `Scanning... ${captureProgress}%`,
                videoRef.current.videoWidth,
                videoRef.current.videoHeight,
                "#037a3f",
                captureProgress,
              );
            }
            return; // pending frame handled — don't add to storedFrames below
          }

          storedFramesRef.current.push(frameData);
          frameCount.current++;

          if (overlayContextRef.current && videoRef.current) {
            const captureProgress = Math.round(
              (frameCount.current / MAX_BER_FRAMES) * 100,
            );
            drawGuideMessage(
              overlayContextRef.current,
              `Scanning... ${captureProgress}%`,
              videoRef.current.videoWidth,
              videoRef.current.videoHeight,
              "#037a3f",
              captureProgress,
            );
          }

          if (frameCount.current >= MAX_BER_FRAMES) {
            shouldContinueProcessing.current = false;
            stopCamera();
            processAndSendAllFrames();
          }
        } else {
          consecutiveNoQRDetections.current++;
          if (consecutiveNoQRDetections.current >= 5) {
            setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
          }
        }
      }
    } catch (err) {
      if (overlayContextRef.current && overlayCanvasRef.current) {
        overlayContextRef.current.clearRect(
          0,
          0,
          overlayCanvasRef.current.width,
          overlayCanvasRef.current.height,
        );
        if (frameCount.current > 0 && frameCount.current < MAX_BER_FRAMES && videoRef.current) {
          const prog = Math.round((frameCount.current / MAX_BER_FRAMES) * 100);
          drawGuideMessage(overlayContextRef.current, `Scanning... ${prog}%`, videoRef.current.videoWidth, videoRef.current.videoHeight, "#037a3f", prog);
        }
      }
      if (
        (err as Error).message !== "No QR code found" &&
        shouldContinueProcessing.current
      ) {
        console.error("QR scan error:", err);
      }
    } finally {
      processingRef.current = false;
      if (shouldContinueProcessing.current) {
        scheduleNextFrame();
      }
    }
  };

  // ---- Reference Data ----

  // Called once per scan session (triggered by first QR detection).
  // Generates reference QR canvas (noise area left blank) and reads grid_size from URL.
  const loadReferenceData = (slug: string, qrUrl: string): Promise<void> => {
    const promise = (async () => {
      try {
        const embeddedGridSize = extractGridSizeFromUrl(qrUrl);
        if (embeddedGridSize !== null) {
          gridSizeRef.current = embeddedGridSize;
          console.log(`[Hybrid] Grid size from URL: ${embeddedGridSize}`);
        }
        if (qrUrl) {
          referenceQRRef.current = generateReferenceQRCanvas(qrUrl);
        }
        console.log(
          `[Hybrid] References loaded: slug=${slug} grid_size=${gridSizeRef.current}`,
        );
      } catch (e) {
        console.error("[BER] Failed to load reference data:", e);
      }
    })();
    referenceLoadPromiseRef.current = promise;
    return promise;
  };

  // ---- Main Processing Pipeline ----

  const processAndSendAllFrames = async (): Promise<void> => {
    try {
      setPostScanStatus({
        stage: "Analysing QR Fingerprint...",
        progress: 42,
        isProcessing: true,
      });
      const slug = extractSlug(scannedQRDataRef.current);
      if (referenceLoadPromiseRef.current) {
        await referenceLoadPromiseRef.current;
      } else {
        await loadReferenceData(slug, scannedQRDataRef.current);
      }

      // Wait for OpenCV WASM to be fully functional.
      // Up to 90s total: after 30s, surface a "slow network" sub-message;
      // at 90s, fail with a retry prompt.
      // QA overrides: forceOpencvTimeout skips straight to failure;
      // forceOpencvSlowWarning shows the 30s message immediately then continues.
      if (qaSettings.forceOpencvTimeout) {
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        handleError(
          "Verification could not start. Please move to a stronger network area and try again.",
          "opencv_load_failed",
        );
        setShowScanAgain(true);
        return;
      }
      {
        if (qaSettings.forceOpencvSlowWarning) {
          setSlowNetworkWarning(true);
          await new Promise((r) => setTimeout(r, 3000));
          setSlowNetworkWarning(false);
        }
        let cvWaits = 0;
        let cvReady = false;
        while (cvWaits < 900) {
          if (window.cv && window.cv.findTransformECC) {
            try {
              const t = new window.cv.Mat(1, 1, window.cv.CV_8UC1);
              t.delete();
              cvReady = true;
              break;
            } catch {
              /* still initialising */
            }
          }
          if (cvWaits === 300) {
            setSlowNetworkWarning(true);
          }
          await new Promise((r) => setTimeout(r, 100));
          cvWaits++;
        }
        setSlowNetworkWarning(false);
        if (!cvReady) {
          setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
          handleError(
            "Verification could not start. Please move to a stronger network area and try again.",
            "opencv_load_failed",
          );
          setShowScanAgain(true);
          return;
        }
      }

      if (!referenceQRRef.current) {
        referenceQRRef.current = generateReferenceQRCanvas(scannedQRDataRef.current);
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      if (!(window as any).cv?.Mat) addLog("[WARN] OpenCV not available at processing time — all frames will fail");
      const allBinaryArrays: number[][] = [];
      const totalFrames = storedFramesRef.current.length;
      for (let i = 0; i < totalFrames; i++) {
        setPostScanStatus({
          stage: "Analysing QR Fingerprint...",
          progress: 50 + Math.round((i / totalFrames) * 25),
          isProcessing: true,
        });
        // Yield to the browser so the state update above actually paints
        // (spinner tick, progress bar) before the heavy synchronous WASM
        // work below blocks the main thread again.
        await new Promise((r) => requestAnimationFrame(r));

        const stored = storedFramesRef.current[i];
        const frameLog = (msg: string) => addLog(`[WARN] frame[${i}] ${msg}`);
        const croppedQR = applyPerspectiveCorrection(stored.canvas, {
          data: stored.qrData,
          cornerPoints: stored.cornerPoints,
        }, frameLog);
        stored.canvas.width = 0;
        stored.canvas.height = 0;
        stored.canvas.remove();
        if (!croppedQR) { continue; }

        // ECC alignment (cv.findTransformECC) is the single most expensive step
        // per frame — an iterative gradient-descent optimisation that can take
        // 100-300ms+ on low-end Android. Yield immediately before and after it
        // so the spinner gets a paint tick on either side instead of freezing.
        await new Promise((r) => requestAnimationFrame(r));
        const alignedQR = eccAlignFullQR(referenceQRRef.current!, croppedQR, undefined, frameLog);
        await new Promise((r) => requestAnimationFrame(r));

        const noise324 = extractNoise324(alignedQR);
        const noise324Bin = binarizeCanvas(noise324);

        if (isDebug && i === 0) {
          setExtractionImages({
            captured: croppedQR.toDataURL(),
            reference: referenceQRRef.current!.toDataURL(),
            aligned: alignedQR.toDataURL(),
            extracted: noise324.toDataURL(),
            binarised: noise324Bin.toDataURL(),
          });
          addLog(`frame[0] captured — grid_size=${gridSizeRef.current}`);
        }

        const noise90 = resizeToGridSize(noise324Bin, gridSizeRef.current);
        const binaryArray = extractBinaryArray(noise90);
        allBinaryArrays.push(binaryArray);
        [croppedQR, alignedQR, noise324, noise324Bin, noise90].forEach((c) => {
          try {
            c.width = 0;
            c.height = 0;
            c.remove();
          } catch {
            /* ignore */
          }
        });
      }
      storedFramesRef.current = [];
      addLog(`[PROC] frames collected=${totalFrames} passed=${allBinaryArrays.length} dropped=${totalFrames - allBinaryArrays.length}`);
      if (isDebug) setBinaryFrames(allBinaryArrays);

      if (allBinaryArrays.length === 0) {
        addLog("[ERROR] no_binary_arrays: all frames failed processing");
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        setAuthResult("error");
        setShowScanAgain(true);
        return;
      }

      setPostScanStatus({
        stage: "Analysing QR Fingerprint...",
        progress: 80,
        isProcessing: true,
      });
      // Ensure location before sending — awaits the prefetch, tries a quick fresh
      // fix, then falls back to the cached one so a slow/late GPS lock or a
      // mid-session permission revoke doesn't dead-end. Errors only if truly none.
      addLog("[LOC] send-time fetch start");
      const locationToSend = await location.ensure(addLog);
      if (!locationToSend) {
        addLog("[ERROR] no_location: location unavailable at send time");
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        setAuthResult("error");
        setShowScanAgain(true);
        return;
      }
      const slowTimer = setTimeout(() => setSlowNetworkWarning(true), 4000);
      let data;
      try {
        data = await authenticateWithBatches(slug, allBinaryArrays, locationToSend, undefined, addLog);
      } finally {
        clearTimeout(slowTimer);
        setSlowNetworkWarning(false);
      }
      addLog(`[API] auth response: status=${data.status} result=${data.final_auth_result ?? "none"} received=${data.frames_received ?? "?"}`);

      // Backend returns the short session code as the user-facing reference. Prefer
      // an explicit reference_id if present, otherwise fall back to session_id.
      setReferenceId(data.reference_id ?? data.session_id ?? null);

      setShowScanAgain(true);

      if (!data.final_auth_result) {
        addLog("[API] auth error: no final_auth_result in complete response");
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        setAuthResult("error");
        return;
      }

      const authVerdict = data.final_auth_result.toLowerCase();
      if (authVerdict === "genuine") {
        setAuthResult("genuine");
        setPostScanStatus({ stage: "Genuine!", progress: 100, isProcessing: false });
      } else if (authVerdict === "counterfeit") {
        setAuthResult("counterfeit");
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
      } else if (authVerdict === "genuine_test") {
        setAuthResult("genuine_test");
        setPostScanStatus({ stage: "Genuine Test!", progress: 100, isProcessing: false });
      } else if (authVerdict === "counterfeit_test") {
        setAuthResult("counterfeit_test");
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
      } else if (authVerdict === "recorded") {
        setAuthResult("recorded");
        setPostScanStatus({ stage: "Recorded!", progress: 100, isProcessing: false });
      } else if (authVerdict === "blurred") {
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        setAuthResult("blurred");
      } else {
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        setAuthResult("error");
      }
      return;
    } catch (e) {
      const err = e as Error;
      const msg = err?.message ?? String(e);
      console.error("[processAndSendAllFrames] error:", e);
      addLog(`[API] exception: ${msg}`);
      setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
      const isNetworkError =
        err?.name === "TypeError" ||
        err?.name === "TimeoutError" ||
        msg.toLowerCase().includes("load failed") ||
        msg.toLowerCase().includes("failed to fetch") ||
        msg.toLowerCase().includes("network") ||
        msg.toLowerCase().includes("retries");
      setAuthResult(isNetworkError ? "network_error" : "error");
      setShowScanAgain(true);
    }
  };

  // ---- Image Processing ----

  const checkQRSizeFromCornerPoints = (
    cornerPoints: Array<{ x: number; y: number }>,
  ) => {
    const avgSide =
      (Math.hypot(
        cornerPoints[1].x - cornerPoints[0].x,
        cornerPoints[1].y - cornerPoints[0].y,
      ) +
        Math.hypot(
          cornerPoints[2].x - cornerPoints[1].x,
          cornerPoints[2].y - cornerPoints[1].y,
        ) +
        Math.hypot(
          cornerPoints[3].x - cornerPoints[2].x,
          cornerPoints[3].y - cornerPoints[2].y,
        ) +
        Math.hypot(
          cornerPoints[0].x - cornerPoints[3].x,
          cornerPoints[0].y - cornerPoints[3].y,
        )) /
      4;

    const minSize = isDebug ? qrSizeRangeRef.current.min : SETTINGS.MIN_QR_SIZE;
    const maxSize = isDebug ? qrSizeRangeRef.current.max : SETTINGS.MAX_QR_SIZE;
    return {
      valid: avgSide >= minSize && avgSide <= maxSize,
      width: avgSide,
      height: avgSide,
    };
  };

  // ---- Drawing ----

  const drawGuideMessage = drawGuideMessageShared;

  // ---- Handlers ----

  const handleDeviceChange = (deviceId: string) => {
    setSelectedDeviceId(deviceId);
    setUiSelectedDeviceId(deviceId);
  };

  const applyZoom = async (newZoom: number) => {
    const video = videoRef.current;
    if (!video) return;
    const stream = video.srcObject as MediaStream | null;
    if (!stream) return;
    const track = stream.getVideoTracks()[0];
    if (!track) return;
    const capabilities = track.getCapabilities();
    if (!("zoom" in capabilities)) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const maxZoom = (capabilities as any).zoom?.max ?? newZoom;
    const target = Math.min(newZoom, maxZoom);
    zoomLatestRef.current = target;
    // Full desired set, not zoom alone — see applyDesiredConstraints.
    await applyDesiredConstraints(track, target).catch(() => {});
    setZoomLevel(target);
  };

  const handleError = (message: string, error_type: string) => {
    setError(message);
    const log = `[ERROR] ${error_type}: ${message}`;
    console.error(log);
    addLog(log);
  };

  // ---- Render ----

  // Invalid-URL gate: valid QR URLs are witomark.com/{id}/{letter}
  // where {letter} is one of a–p. Bare /{slug} URLs and unknown letters
  // render the inactive landing page.
  const routeLetter =
    typeof params.letter === "string" ? params.letter : undefined;
  if (!routeLetter || !VALID_QR_LETTERS.has(routeLetter)) {
    return (
      <div className="relative w-full min-h-screen overflow-hidden bg-white">
        <div className="bg-gray-100 min-h-screen">
          <InActiveQRLandingPage status="Invalid" />
        </div>
      </div>
    );
  }

  const guideDimen =
    dimen !== null && dimen.width > 0 && dimen.height > 0
      ? Math.min(dimen.width, dimen.height)
      : idealResolutionRef.current;
  const guideTarget = isDebug ? qrSizeRangeRef.current.ideal : SETTINGS.TARGET_QR_SIZE;
  const guideSizePx = (guideTarget / guideDimen) * 384;

  return (
    <div className="relative w-full h-screen overflow-hidden bg-white">
      {/* Maintenance overlay — fixed full-screen, shown when landing page fetch hits maintenance */}
      {showMaintenance && (
        <div className="fixed inset-0 z-50 flex flex-col items-center justify-center p-6 text-center gap-3" style={{ backgroundColor: "#f5f5de" }}>
          <svg width="64" height="64" viewBox="0 0 24 24" fill="none" stroke="#E6A817" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
          </svg>
          <div>
            <h4 className="text-h2 font-bold text-black">Under maintenance</h4>
            <p className="text-body text-black mt-1">Server is being updated. We&apos;ll reconnect automatically.</p>
          </div>
          <span className="flex gap-1.5 mt-1">
            <span className="w-2 h-2 rounded-full bg-gray-400 animate-bounce" style={{ animationDelay: "0ms" }} />
            <span className="w-2 h-2 rounded-full bg-gray-400 animate-bounce" style={{ animationDelay: "150ms" }} />
            <span className="w-2 h-2 rounded-full bg-gray-400 animate-bounce" style={{ animationDelay: "300ms" }} />
          </span>
        </div>
      )}

      {/* Homepage (visible when showScanner is false) */}
      <div
        className={`absolute inset-0 bg-white overflow-hidden ${
          showScanner ? "hidden" : "block"
        }`}
      >
        <div className="bg-gray-100 h-screen">
          {product ? (
            <div>
              {["Active", "Compromised", "Calibration", "Active_Test"].includes(
                product.status,
              ) ? (
                <div>
                  {(() => {
                    const hasProductContent = !!(product.productImages?.length || product.productName || product.productDetails);
                    const images = product.productImages?.length
                      ? product.productImages
                      : !hasProductContent && product.companyGenericImage
                        ? [product.companyGenericImage]
                        : [];
                    return (
                      <ActiveQRLandingPage
                        status={product.status}
                        productImages={images}
                        productName={product.productName}
                        productDetails={product.productDetails}
                        onScan={handleScanClick}
                        brandName={product.companyName}
                        brandLogo={product.companyLogo}
                        cobranding={product.cobranding}
                      />
                    );
                  })()}
                </div>
              ) : (
                <InActiveQRLandingPage
                  status={product.status}
                  brandName={product.companyName}
                  brandLogo={product.companyLogo}
                  cobranding={product.cobranding}
                />
              )}
            </div>
          ) : productLoadError ? (
            <div className="flex flex-col items-center justify-center h-full gap-4 px-8 text-center">
              <p className="text-body text-black">
                Unable to load product information. Please check your connection and refresh the page.
              </p>
              <button
                onClick={() => window.location.reload()}
                className="px-8 py-3 bg-black text-white rounded-full text-btn font-medium"
              >
                Refresh
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-center h-full">
              <Loader className="w-8 h-8 animate-spin text-gray-400" />
            </div>
          )}
        </div>
      </div>

      {/* Scanner (visible when showScanner is true) */}
      <div
        className={`absolute inset-0 overflow-auto ${showScanner ? "block" : "hidden"}`}
      >
        <div className="min-h-screen bg-gray-50">
          <div className="max-w-md mx-auto p-4">
            {/* Header */}
            <div className="text-center mb-6">
              <h1 className="text-h1 font-bold text-black">Scan and verify</h1>
              <p className="text-body text-black mt-1">
                Fit the QR Fingerprint in the green <br /> square frame and
                keep it in focus
              </p>
            </div>

            {/* Camera View */}
            <CameraView
              videoRef={videoRef}
              overlayCanvasRef={overlayCanvasRef}
              guideSizePx={guideSizePx}
              showGuide={!cameraInitialising && !showScanAgain && !cameraPermissionDenied && !locationPermissionDenied && !cameraResolutionTooLow && !deviceNotSupported}
              cameraPermissionDenied={cameraPermissionDenied}
              locationPermissionDenied={locationPermissionDenied}
              cameraResolutionTooLow={cameraResolutionTooLow}
              deviceNotSupported={deviceNotSupported}
            >
              {/* Camera initialising */}
              {cameraInitialising && !cameraPermissionDenied && !locationPermissionDenied && !cameraResolutionTooLow && !deviceNotSupported && (
                <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#f2f2f2]">
                  <p className="text-gray-400 text-body">Initialising camera...</p>
                </div>
              )}

              {/* Processing overlay */}
              {postScanStatus.isProcessing && (
                <div className="absolute inset-0 z-30 flex flex-col items-center justify-center bg-black/50 gap-3 p-4">
                  <Loader className="w-10 h-10 animate-spin text-white" />
                  <p className="text-white text-body font-medium text-center">Verifying Fingerprint...</p>
                  {slowNetworkWarning && (
                    <span className="px-4 py-1.5 rounded-full bg-white/20 border border-white/40 text-white text-ref font-medium">
                      Slow internet connection
                    </span>
                  )}
                </div>
              )}

              {/* Result overlay — fills camera box when scan is complete */}
              {authResult && !postScanStatus.isProcessing && (
                authResult === "genuine" ? (
                  <div className="absolute inset-0 z-40 flex flex-col items-center justify-center p-6 text-center gap-3" style={{ backgroundColor: "#def9f2" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/Result Genuine.png" alt="Genuine" className="w-28 h-28 object-contain" />
                    <div>
                      <h4 className="text-h2 font-bold text-black">Genuine Product</h4>
                      <p className="text-body text-black mt-1">This is a genuine product</p>
                    </div>
                  </div>
                ) : authResult === "counterfeit" ? (
                  <div className="absolute inset-0 z-40 flex flex-col items-center justify-center p-6 text-center gap-3" style={{ backgroundColor: "#f9e4e4" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/Result Counterfeit.png" alt="Tampering detected" className="w-28 h-28 object-contain" />
                    <div>
                      <h4 className="text-h2 font-bold text-black">Tampering Detected</h4>
                      <p className="text-body text-black mt-1">This product might not be genuine</p>
                    </div>
                  </div>
                ) : authResult === "genuine_test" ? (
                  <div className="absolute inset-0 z-40 flex flex-col items-center justify-center p-6 text-center gap-3" style={{ backgroundColor: "#def9f2" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/Result Genuine.png" alt="Genuine" className="w-28 h-28 object-contain" />
                    <div>
                      <h4 className="text-h2 font-bold text-black">Genuine Product</h4>
                      <span className="inline-block text-ref font-bold uppercase tracking-wide bg-yellow-100 text-yellow-700 px-2 py-0.5 rounded-full mt-1 mb-1">FOR DEMO PURPOSES ONLY</span>
                      <p className="text-body text-black">This is a genuine product</p>
                    </div>
                  </div>
                ) : authResult === "counterfeit_test" ? (
                  <div className="absolute inset-0 z-40 flex flex-col items-center justify-center p-6 text-center gap-3" style={{ backgroundColor: "#f9e4e4" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/Result Counterfeit.png" alt="Tampering detected" className="w-28 h-28 object-contain" />
                    <div>
                      <h4 className="text-h2 font-bold text-black">Tampering Detected</h4>
                      <span className="inline-block text-ref font-bold uppercase tracking-wide bg-yellow-100 text-yellow-700 px-2 py-0.5 rounded-full mt-1 mb-1">FOR DEMO PURPOSES ONLY</span>
                      <p className="text-body text-black">This product might not be genuine</p>
                    </div>
                  </div>
                ) : authResult === "blurred" ? (
                  <div className="absolute inset-0 z-40 flex flex-col items-center justify-center p-6 text-center gap-3" style={{ backgroundColor: "#d7eef9" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/Result Blur.png" alt="Blurry scan" className="w-28 h-28 object-contain" />
                    <div>
                      <h4 className="text-h2 font-bold text-black">Blurry Scan Detected</h4>
                      <p className="text-body text-black mt-1">Hold still and scan again</p>
                    </div>
                  </div>
                ) : authResult === "recorded" ? (
                  <div className="absolute inset-0 z-40 flex flex-col items-center justify-center p-6 text-center gap-3" style={{ backgroundColor: "#e8d7f7" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/Result Recorded.png" alt="Values recorded" className="w-28 h-28 object-contain" />
                    <div>
                      <h4 className="text-h2 font-bold text-black">Values Recorded</h4>
                      <p className="text-body text-black mt-1">Calibration values recorded</p>
                    </div>
                  </div>
                ) : authResult === "error" ? (
                  <div className="absolute inset-0 z-40 flex flex-col items-center justify-center p-6 text-center gap-3" style={{ backgroundColor: "#f5f7df" }}>
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src="/Result Error.png" alt="Error" className="w-28 h-28 object-contain" />
                    <div>
                      <h4 className="text-h2 font-bold text-black">Something went wrong</h4>
                      <p className="text-body text-black mt-1">Please scan again</p>
                    </div>
                  </div>
                ) : authResult === "network_error" ? (
                  <div className="absolute inset-0 z-40 flex flex-col items-center justify-center p-6 text-center gap-3" style={{ backgroundColor: "#f5f5de" }}>
                    <svg width="72" height="72" viewBox="0 0 72 72" fill="none" xmlns="http://www.w3.org/2000/svg">
                      <path d="M36 8L66 60H6L36 8Z" fill="#E6A817" stroke="#E6A817" strokeWidth="2" strokeLinejoin="round"/>
                      <rect x="33" y="28" width="6" height="18" rx="3" fill="white"/>
                      <rect x="33" y="50" width="6" height="6" rx="3" fill="white"/>
                    </svg>
                    <div>
                      <h4 className="text-h2 font-bold text-black">Unstable internet</h4>
                      <p className="text-body text-black mt-1">Please scan again with better connection</p>
                    </div>
                  </div>
                ) : null
              )}

            </CameraView>

            {/* Retry button — shown below the frame for permission/interruption errors */}
            {(cameraPermissionDenied || locationPermissionDenied || showRetryButton) && !cameraResolutionTooLow && !deviceNotSupported && (
              <div className="mt-4 text-center">
                <button
                  onClick={handleRetry}
                  className="px-8 py-3 bg-black text-white rounded-full text-btn font-medium"
                >
                  Retry
                </button>
              </div>
            )}

            {/* Debug Panel */}
            {isDebug && (
              <DebugPanel
                zoomLevel={zoomLevel}
                onZoomChange={applyZoom}
                backCameraDevices={backCameraDevices}
                selectedDeviceId={uiSelectedDeviceId}
                onDeviceChange={handleDeviceChange}
              />
            )}

            {/* Error Display */}
            {error && authResult === null && !postScanStatus.isProcessing && (
              <div className="mt-5 bg-[#f9e4e4] border border-[#d15946] rounded-2xl p-4 animate-fadeIn">
                <p className="text-[#d15946] text-body">{error}</p>
              </div>
            )}


            {/* Scan Again */}
            {showScanAgain && !postScanStatus.isProcessing && (
              <>
                <button
                  onClick={handleScanAgain}
                  className="mt-4 px-[3rem] mx-auto py-[1rem] flex justify-center items-center gap-2 text-btn font-medium bg-black
                  text-white rounded-full hover:bg-gray-900 transition-colors"
                >
                  Scan Again
                </button>
                {referenceId && (
                  <div className="my-4 text-ref text-gray-500 flex items-center justify-center gap-2">
                    <span className="tracking-wide">Ref ID:</span>
                    <span className="select-all">{referenceId}</span>
                  </div>
                )}
              </>
            )}

            {/* Hidden Canvas */}
            <canvas ref={canvasRef} className="hidden" />
          </div>
        </div>
      </div>
    </div>
  );
};

export default QRScanner;
