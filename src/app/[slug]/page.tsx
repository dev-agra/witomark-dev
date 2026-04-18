"use client";

/* eslint-disable react-hooks/exhaustive-deps */
/* eslint-disable prefer-const */
/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-explicit-any */
import React, { useRef, useState, useEffect } from "react";
import { Loader } from "lucide-react";

import {
  getUserLocation,
  Coordinates,
  reverseGeocode,
} from "../../utils/location";
import PermissionStatus from "../../components/PermissionStatus";
import { useSession } from "@/lib/session-context";
import { debounce } from "@/utils/debounce";
import { EventType } from "@/lib/events";
import { resetIdleLoopTimer, updateSubsessionId } from "@/lib/idle-tracker";
import { createSubsession } from "@/lib/subsession";
import { baseURL } from "@/utils/constants";
import qrcode from "qrcode-generator";
import { useParams } from "next/navigation";
import ActiveQRLandingPage from "@/components/ActiveQRLandingPage";
import InActiveQRLandingPage from "@/components/InActiveQRLandingPage";

declare global {
  interface Window {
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

interface QRScannerResult {
  cornerPoints: { x: number; y: number }[];
  data: string;
}

interface CameraDimensions {
  width: number;
  height: number;
}

interface AnalysisResults {
  authentication_result?: number;
  reference_id?: string;
}

interface Product {
  productName?: string;
  productDetails?: string;
  productImage?: string;
  status: string;
}

interface ScanningSettings {
  FRAME_PROCESSING_INTERVAL: number;
  BLUR_THRESHOLD: number;
  TARGET_QR_SIZE: number;
  MIN_QR_SIZE: number;
  MAX_QR_SIZE: number;
  INITIAL_ZOOM_LEVEL: number;
  MAX_ZOOM: number;
  BLUR_HISTORY_SIZE: number;
  MIN_BLUR_THRESHOLD: number;
}

const SETTINGS: ScanningSettings = {
  FRAME_PROCESSING_INTERVAL: 30,
  BLUR_THRESHOLD: 999,
  MIN_BLUR_THRESHOLD: 14,
  TARGET_QR_SIZE: 700,
  MIN_QR_SIZE: 600,
  MAX_QR_SIZE: 800,
  INITIAL_ZOOM_LEVEL: 2,
  MAX_ZOOM: 8,
  BLUR_HISTORY_SIZE: 20,
};

const MIN_CAMERA_RESOLUTION = 3000;

// QR constants
const QR_MODULES = 37; // Version 5 QR = 37×37 modules
const NOISE_MODULES_DIM = 15; // number of QR modules occupied by the noise area
const WARP_SIZE = 703; // 37 * 19 = 703, perfect multiple of QR_MODULES for clean alignment

// BER constants
const DEFAULT_BER_THRESHOLD = 22; // default; overrideable via UI input
const MAX_BER_FRAMES = 20; // need enough frames for accurate blur assessment
const ECC_MAX_ITERATIONS = 20;

const QRScanner = () => {
  const [qrData, setQrData] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dimen, setDimen] = useState<CameraDimensions | string | null>(null);
  const idealResolutionRef = useRef<number>(3000);
  const [showScanner, setShowScanner] = useState<boolean>(false);
  const [product, setProduct] = useState<Product | null>(null);

  const [zoomLevel, setZoomLevel] = useState(() => SETTINGS.INITIAL_ZOOM_LEVEL);
  const savedZoomLevel = zoomLevel;

  const openCVReadyResolve = useRef<(() => void) | null>(null);
  useRef<Promise<void>>(
    new Promise((resolve) => {
      openCVReadyResolve.current = resolve;
    }),
  );
  const zxingWasmLib = useRef<typeof window.ZXingWASM | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const openCVLoadedRef = useRef(false);
  const processingRef = useRef(false);
  const animationFrameId = useRef<number | null>(null);
  const shouldContinueProcessing = useRef(true);
  const canvasContext = useRef<CanvasRenderingContext2D | null>(null);
  const lastProcessedTime = useRef<number>(0);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const overlayContextRef = useRef<CanvasRenderingContext2D | null>(null);

  const consecutiveNoQRDetections = useRef<number>(0);

  // BER refs
  const berAttemptCount = useRef<number>(0);
  const referenceQRRef = useRef<HTMLCanvasElement | null>(null);
  const gridSizeRef = useRef<number>(90); // driven by API response grid_size

  // Hybrid refs
  const frameCount = useRef<number>(0);
  const storedFramesRef = useRef<
    { canvas: HTMLCanvasElement; cornerPoints: any; qrData: string }[]
  >([]);
  const scannedQRDataRef = useRef<string>("");
  const pendingQRDataRef = useRef<string>("");
  const pendingFramesRef = useRef<
    { canvas: HTMLCanvasElement; cornerPoints: any; qrData: string }[]
  >([]);

  // Reference data (noise grid only used for QR canvas generation, not local BER)

  // Config state
  const [detectedSlug, setDetectedSlug] = useState<string | null>(null);
  const [referenceLoadStatus, setReferenceLoadStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const referenceLoadPromiseRef = useRef<Promise<void> | null>(null);

  const locationRef = useRef<Coordinates | null>(null);

  const [postScanStatus, setPostScanStatus] = useState({
    stage: "",
    progress: 0,
    isProcessing: false,
  });

  // Hybrid state
  // authResult: true=genuine, false=counterfeit, null=pending
  const [authResult, setAuthResult] = useState<boolean | null>(null);
  const [referenceId, setReferenceId] = useState<string | null>(null);

  const [showScanAgain, setShowScanAgain] = useState(false);
  const [backCameraDevices, setBackCameraDevices] = useState<MediaDeviceInfo[]>(
    [],
  );
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [uiSelectedDeviceId, setUiSelectedDeviceId] = useState<string | null>(
    null,
  );
  const [bestCameraId, setBestCameraId] = useState<string | null>(null);
  const [cameraCapabilities, setCameraCapabilities] = useState<
    Array<{
      deviceId: string;
      label: string;
      capabilities: any;
      score: number;
      error?: string;
    }>
  >([]);
  const [locationPermissionDenied, setLocationPermissionDenied] =
    useState<boolean>(false);
  const [cameraPermissionDenied, setCameraPermissionDenied] =
    useState<boolean>(false);
  const capabilitiesRetryAttempted = useRef<boolean>(false);
  const [isFlashOn, setIsFlashOn] = useState<boolean>(false);
  const [slowNetworkWarning, setSlowNetworkWarning] = useState<boolean>(false);

  const params = useParams();

  const {
    sessionId,
    currentSubsessionId,
    createEvent,
    setCurrentSubsessionId,
  } = useSession();
  const debouncedCreateEvent = debounce(createEvent, 300);

  // ---- Product fetch ----

  useEffect(() => {
    (async () => {
      try {
        const response = await fetch(
          `${baseURL}/verify-fingerprint/${params.slug}/`,
        );
        const data = await response.json();
        setProduct({
          productName: data.product_name,
          productDetails: data?.product_description,
          status: data.status,
          productImage: data.product_image,
        });
      } catch (error) {
        console.error("Error fetching product:", error);
      }
    })();
  }, []);

  const handleScanClick = () => {
    setShowScanner(true);
    const deviceId = localStorage.getItem("deviceId");
    if (deviceId) {
      setSelectedDeviceId(deviceId);
      setUiSelectedDeviceId(deviceId);
    }
    resetIdleLoopTimer();
    debouncedCreateEvent({
      event_type: EventType.CTA,
      event_details: {
        action: "moved_to_scan_app",
        button_id: "scan_button",
        page: "landing_page",
      },
    });
  };

  // ---- Initialization ----

  const openCVInit = () => {
    if (openCVLoadedRef.current) return;
    openCVLoadedRef.current = true;

    if (window.cv && window.cv.onRuntimeInitialized) {
      openCVReadyResolve.current?.();
      return;
    }

    const script = document.createElement("script");
    script.src = "https://docs.opencv.org/4.8.0/opencv.js";
    script.async = true;
    script.onload = () => {
      if (window.cv) {
        window.cv.onRuntimeInitialized = () => {
          openCVReadyResolve.current?.();
        };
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
    };
    document.body.appendChild(script);
  };

  // ---- Effects ----

  useEffect(() => {
    const verifyLocationWithGeolocation = (): Promise<boolean> => {
      return new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
          () => resolve(true),
          (error) => resolve(error.code !== 1),
          { timeout: 5000 },
        );
      });
    };

    const checkLocationPermission = async () => {
      try {
        const result = await navigator.permissions.query({
          name: "geolocation",
        });

        if (result.state === "granted") {
          // Trust the Permissions API — calling getCurrentPosition again triggers an extra iOS dialog
          setLocationPermissionDenied(false);
          return true;
        }

        if (result.state === "denied") {
          // Safari sometimes reports 'denied' incorrectly — verify with actual call
          const hasAccess = await verifyLocationWithGeolocation();
          if (hasAccess) {
            setLocationPermissionDenied(false);
            return true;
          }
          setLocationPermissionDenied(true);
          handleError(
            "Location access is needed to verify this product. Please enable it in your settings.",
            "location_permission_error",
          );
          return false;
        }

        // 'prompt' — trigger the permission dialog
        const hasAccess = await verifyLocationWithGeolocation();
        if (!hasAccess) {
          setLocationPermissionDenied(true);
          handleError(
            "Location access is needed to verify this product. Please enable it in your settings.",
            "location_permission_error",
          );
          return false;
        }
        setLocationPermissionDenied(false);
        return true;
      } catch {
        const hasAccess = await verifyLocationWithGeolocation();
        if (!hasAccess) setLocationPermissionDenied(true);
        return hasAccess;
      }
    };

    if (showScanner) {
      // Start loading OpenCV and ZXing immediately — don't wait for location
      // permission. On slow devices (e.g. S24 Ultra), WASM compilation can take
      // 10–20s; starting early ensures it's ready by the time frames are processed.
      openCVInit();
      zxingWasmInit();

      checkLocationPermission().then((hasLocation) => {
        if (!hasLocation) {
          console.error("Cannot proceed without location permission");
          return;
        }

        // Reference data (noise grid + QR) is loaded on first QR detection
        setupCamera();
        setTimeout(() => {
          initLocation();
        }, 300);

        if (canvasRef.current) {
          canvasContext.current = canvasRef.current.getContext("2d");
        }

        if (overlayCanvasRef.current) {
          overlayContextRef.current = overlayCanvasRef.current.getContext("2d");
        }
      });
    } else {
      cleanup();
    }
  }, [showScanner]);

  useEffect(() => {
    if (!showScanner) return;

    const video = videoRef.current;
    if (!video) return;

    const handleVideoReady = () => {
      if (video.readyState >= video.HAVE_ENOUGH_DATA) {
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

              const mediaDevices =
                await navigator.mediaDevices.enumerateDevices();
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
                setBestCameraId(currentDevice.deviceId);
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

    if (video.readyState >= video.HAVE_ENOUGH_DATA) {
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
  }, [showScanner]);

  useEffect(() => {
    if (selectedDeviceId) {
      changeStream(selectedDeviceId);
    }
  }, [selectedDeviceId]);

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
  }, []);

  // ---- Camera Functions ----

  // Fetch capabilities for a single camera by briefly opening a stream.
  const fetchCameraCapabilities = async (
    deviceId: string,
    label: string,
  ): Promise<{
    deviceId: string;
    label: string;
    capabilities: any;
    error?: string;
  }> => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          deviceId: { exact: deviceId },
          width: { ideal: 4096 },
          height: { ideal: 4096 },
        },
      });
      const track = stream.getVideoTracks()[0];
      const capabilities = track.getCapabilities();
      track.stop();
      stream.getTracks().forEach((t) => t.stop());
      return { deviceId, label, capabilities };
    } catch (error: any) {
      console.error(`Failed to get capabilities for ${label}:`, error?.message);
      return { deviceId, label, capabilities: null, error: error?.message };
    }
  };

  // Select the best back camera using a deterministic 5-step filter:
  // 1. All back cameras
  // 2. Eliminate those below 3000px min resolution
  // 3. Eliminate those with focusDistance.min > 0.20 (telephoto)
  // 4. Pick highest focus range; if max unavailable use label heuristic
  // 5. If selected camera's minFocus > 0.15, bump zoom to 3.2x
  const selectBestCamera = async (
    devices: MediaDeviceInfo[],
  ): Promise<{ deviceId: string; zoomOverride: number | null }> => {
    if (devices.length === 0) return { deviceId: "", zoomOverride: null };

    const results: {
      deviceId: string;
      label: string;
      capabilities: any;
      error?: string;
    }[] = [];
    for (const device of devices) {
      const result = await fetchCameraCapabilities(
        device.deviceId,
        device.label,
      );
      results.push(result);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    setCameraCapabilities(
      results.map((r) => ({
        deviceId: r.deviceId,
        label: r.label,
        capabilities: r.capabilities,
        score: 0,
        error: r.error,
      })),
    );

    const validResults = results.filter((r) => r.capabilities !== null);

    const MIN_RES = 3000;
    const highResResults = validResults.filter((r) => {
      const maxW = r.capabilities.width?.max ?? 0;
      const maxH = r.capabilities.height?.max ?? 0;
      return Math.min(maxW, maxH) >= MIN_RES;
    });

    if (highResResults.length === 0) {
      handleError(
        "Your device camera does not meet the minimum resolution requirement for scanning.",
        "camera_resolution_unsupported",
      );
      return { deviceId: "", zoomOverride: null };
    }

    const focusResults = highResResults.filter((r) => {
      const focusMin = r.capabilities.focusDistance?.min;
      if (focusMin === undefined) return false;
      return focusMin <= 0.2;
    });

    if (focusResults.length === 0) {
      handleError(
        "No suitable camera found on this device. Please try a different device.",
        "camera_focus_unsupported",
      );
      return { deviceId: "", zoomOverride: null };
    }

    const hasMaxFocus = focusResults.some(
      (r) => r.capabilities.focusDistance?.max !== undefined,
    );

    let selected: { deviceId: string; label: string; capabilities: any };
    if (hasMaxFocus) {
      selected = focusResults.reduce((best, r) => {
        const rMax = r.capabilities.focusDistance?.max;
        const rMin = r.capabilities.focusDistance?.min ?? 0;
        const rRange = rMax !== undefined ? rMax - rMin : -1;
        const bMax = best.capabilities.focusDistance?.max;
        const bMin = best.capabilities.focusDistance?.min ?? 0;
        const bRange = bMax !== undefined ? bMax - bMin : -1;
        return rRange > bRange ? r : best;
      });
    } else {
      const excluded = ["ultra wide", "wide", "dual wide", "telephoto"];
      const isClean = (label: string) => {
        const l = label.toLowerCase();
        return !excluded.some((e) => l.includes(e));
      };
      const backCamera = focusResults.find(
        (r) => r.label.toLowerCase() === "back camera",
      );
      const cleanCamera = focusResults.find((r) => isClean(r.label));
      selected = backCamera ?? cleanCamera ?? focusResults[0];
    }

    console.log(
      `[Camera] Selected: "${selected.label}" (deviceId: ${selected.deviceId})`,
    );

    const minFocus = selected.capabilities.focusDistance?.min ?? 0;
    let zoomOverride: number | null = null;
    if (minFocus > 0.15) {
      const maxZoom = selected.capabilities.zoom?.max ?? 3.2;
      zoomOverride = Math.min(3.2, maxZoom);
      console.log(
        `[Camera] minFocus=${minFocus} > 0.15, bumping zoom to ${zoomOverride}x`,
      );
    }

    const maxW = selected.capabilities.width?.max ?? idealResolutionRef.current;
    const maxH =
      selected.capabilities.height?.max ?? idealResolutionRef.current;
    idealResolutionRef.current = Math.min(maxW, maxH);

    setBestCameraId(selected.deviceId);
    return { deviceId: selected.deviceId, zoomOverride };
  };

  const setupCamera = async () => {
    try {
      const initialConstraints = {
        video: {
          facingMode: "environment",
          width: { ideal: idealResolutionRef.current },
          height: { ideal: idealResolutionRef.current },
        },
      };

      const mediaStream =
        await navigator.mediaDevices.getUserMedia(initialConstraints);

      const mediaDevices = await navigator.mediaDevices.enumerateDevices();
      const filteredDevices = mediaDevices.filter(
        (device) =>
          device.kind === "videoinput" &&
          device.label.toLowerCase().includes("back"),
      );

      setBackCameraDevices(filteredDevices);

      let deviceId: string | null = null;
      let zoomToApply = savedZoomLevel;

      if (filteredDevices.length > 0) {
        mediaStream.getTracks().forEach((track) => track.stop());

        try {
          const { deviceId: bestId, zoomOverride } =
            await selectBestCamera(filteredDevices);
          if (!bestId) return;
          deviceId = bestId;
          if (zoomOverride !== null) {
            zoomToApply = zoomOverride;
          }
        } catch (capabilityError) {
          console.error("Error fetching camera capabilities:", capabilityError);
          deviceId = filteredDevices[0].deviceId;
        }

        const constraints = {
          video: {
            deviceId: { exact: deviceId as string },
            width: { ideal: idealResolutionRef.current },
            height: { ideal: idealResolutionRef.current },
          },
        };

        const newStream =
          await navigator.mediaDevices.getUserMedia(constraints);

        if (videoRef.current) {
          videoRef.current.srcObject = newStream;
        }
      } else {
        if (videoRef.current) {
          videoRef.current.srcObject = mediaStream;
        }
      }

      const activeStream = videoRef.current?.srcObject as MediaStream;
      if (activeStream) {
        const track = activeStream.getVideoTracks()[0];
        const capabilities = track.getCapabilities();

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
            setBestCameraId(currentDevice.deviceId);
          }
        }

        if ("zoom" in capabilities) {
          await track.applyConstraints({
            advanced: [{ zoom: zoomToApply } as any],
          });
          setZoomLevel(zoomToApply);
        }

        if ((capabilities as any).focusMode) {
          try {
            const focusModes = (capabilities as any).focusMode;
            if (focusModes.includes("continuous")) {
              await track.applyConstraints({
                advanced: [{ focusMode: "continuous" } as any],
              });
            } else if (focusModes.includes("single-shot")) {
              await track.applyConstraints({
                advanced: [{ focusMode: "single-shot" } as any],
              });
            }
          } catch (error) {
            console.error("Failed to apply focus mode:", error);
          }
        }

        if ((capabilities as any).torch) {
          try {
            await track.applyConstraints({
              advanced: [{ torch: false } as any],
            });
            setIsFlashOn(false);
          } catch (error) {
            console.error("Failed to set flash default:", error);
          }
        }

        const settings = track.getSettings();
        const w = settings.width;
        const h = settings.height;

        if (
          w !== undefined &&
          h !== undefined &&
          Math.min(w, h) < MIN_CAMERA_RESOLUTION
        ) {
          // Camera reports dimensions explicitly and they're below minimum — stop stream
          activeStream.getTracks().forEach((t) => t.stop());
          if (videoRef.current) {
            videoRef.current.srcObject = null;
          }
          handleError(
            `Your camera's resolution (${w}×${h}px) is too low for accurate scanning. Please use a device with a higher-resolution camera.`,
            "camera_resolution_unsupported",
          );
          return;
        }

        setDimen({
          width: w ?? 0,
          height: h ?? 0,
        });

        if (deviceId) {
          setUiSelectedDeviceId(deviceId);
        }
      }
    } catch (error) {
      if (error instanceof Error && error.name === "NotAllowedError") {
        setCameraPermissionDenied(true);
      } else {
        handleError(
          "Unable to start the camera. Make sure no other app is using it, then try again.",
          "camera-access-error",
        );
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
              advanced: [{ torch: false } as any],
            });
          }
        } catch (error) {
          console.error(
            "Failed to turn off flash during stream change:",
            error,
          );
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

      if (videoRef.current) {
        videoRef.current.srcObject = mediaStream;

        const track = mediaStream.getVideoTracks()[0];
        const capabilities = track.getCapabilities();

        if ("zoom" in capabilities) {
          await track.applyConstraints({
            advanced: [{ zoom: savedZoomLevel } as any],
          });
          setZoomLevel(savedZoomLevel);
        }

        if ((capabilities as any).focusMode) {
          try {
            const focusModes = (capabilities as any).focusMode;
            if (focusModes.includes("continuous")) {
              await track.applyConstraints({
                advanced: [{ focusMode: "continuous" } as any],
              });
            } else if (focusModes.includes("single-shot")) {
              await track.applyConstraints({
                advanced: [{ focusMode: "single-shot" } as any],
              });
            }
          } catch (error) {
            console.error("[Camera Switch] Failed to apply focus mode:", error);
          }
        }

        if ((capabilities as any).torch) {
          try {
            await track.applyConstraints({
              advanced: [{ torch: false } as any],
            });
            setIsFlashOn(false);
          } catch (error) {
            console.error("Failed to set flash after camera change:", error);
          }
        }

        const settings = track.getSettings();
        const w = settings.width;
        const h = settings.height;

        if (
          w !== undefined &&
          h !== undefined &&
          Math.min(w, h) < MIN_CAMERA_RESOLUTION
        ) {
          mediaStream.getTracks().forEach((t) => t.stop());
          if (videoRef.current) {
            videoRef.current.srcObject = null;
          }
          handleError(
            `Your camera's resolution (${w}×${h}px) is too low for accurate scanning. Please use a device with a higher-resolution camera.`,
            "camera_resolution_unsupported",
          );
          return;
        }

        setDimen({
          width: w ?? 0,
          height: h ?? 0,
        });
      }
      localStorage.setItem("deviceId", deviceId);
    } catch (err) {
      console.error("Failed to start video stream:", err);
    }
  };

  const stopCamera = async () => {
    await cleanup();
    setShowScanAgain(true);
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
    } catch (error) {
      handleError(
        "Something went wrong. Please try again.",
        "processing_error",
      );
    }
  };

  const restartSubsession = async () => {
    resetIdleLoopTimer();
    if (currentSubsessionId) {
      await fetch(`${baseURL}/analytics/end-subsession/`, {
        method: "POST",
        body: new URLSearchParams({ subsession_id: currentSubsessionId }),
      });
    }
    if (sessionId) {
      const newSubsessionID = await createSubsession(sessionId);
      setCurrentSubsessionId(newSubsessionID);
      updateSubsessionId(newSubsessionID);
    }
  };

  const handleScanAgain = async () => {
    await restartSubsession();
    await startNewScan();
  };

  const cleanup = async () => {
    shouldContinueProcessing.current = false;
    processingRef.current = false;

    if (animationFrameId.current) {
      cancelAnimationFrame(animationFrameId.current);
      animationFrameId.current = null;
    }

    if (isFlashOn && videoRef.current?.srcObject) {
      try {
        const stream = videoRef.current.srcObject as MediaStream;
        const videoTrack = stream.getVideoTracks()[0];
        if (videoTrack) {
          await videoTrack.applyConstraints({
            advanced: [{ torch: false } as any],
          });
        }
      } catch (error) {
        console.error("Failed to turn off flash during cleanup:", error);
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
      context?.clearRect(
        0,
        0,
        canvasRef.current.width,
        canvasRef.current.height,
      );
    }
  };

  const resetState = () => {
    shouldContinueProcessing.current = true;
    consecutiveNoQRDetections.current = 0;
    capabilitiesRetryAttempted.current = false;
    setQrData(null);
    setError(null);
    setDimen(null);

    setIsFlashOn(false);
    setSlowNetworkWarning(false);
    setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
    // Hybrid state reset
    setAuthResult(null);
    setReferenceId(null);
    berAttemptCount.current = 0;
    frameCount.current = 0;
    // Aggressively release canvas GPU memory — set dimensions to 0 before removing
    storedFramesRef.current.forEach((f) => {
      try {
        f.canvas.width = 0;
        f.canvas.height = 0;
        f.canvas.remove();
      } catch (_) {}
    });
    storedFramesRef.current = [];
    scannedQRDataRef.current = "";
    pendingQRDataRef.current = "";
    pendingFramesRef.current.forEach((f) => {
      try {
        f.canvas.width = 0;
        f.canvas.height = 0;
        f.canvas.remove();
      } catch (_) {}
    });
    pendingFramesRef.current = [];
    if (referenceQRRef.current) {
      try {
        referenceQRRef.current.width = 0;
        referenceQRRef.current.height = 0;
        referenceQRRef.current.remove();
      } catch (_) {}
    }
    referenceQRRef.current = null;
    referenceLoadPromiseRef.current = null;
    setReferenceLoadStatus("idle");
  };

  // ---- Location ----

  const initLocation = async () => {
    const location = await getUserLocation();
    if (location) {
      locationRef.current = location;
      const locationString = await reverseGeocode(
        location.latitude,
        location.longitude,
      );
      const formData = new FormData();
      formData.append("latitude", location.latitude.toString());
      formData.append("longitude", location.longitude.toString());
      if (locationString) {
        formData.append("location_string", locationString);
      }
      fetch(`${baseURL}/analytics/session/${sessionId}/location/`, {
        method: "PATCH",
        body: formData,
      }).catch((err) => {
        console.error("Background PATCH error:", err);
      });
    }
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
    } catch (error) {
      console.error("zxing-wasm scan error:", error);
      return null;
    }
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
      animationFrameId.current = requestAnimationFrame(processFrame);
      return;
    }

    processingRef.current = true;
    lastProcessedTime.current = currentTime;

    if (!canvasContext.current) {
      processingRef.current = false;
      animationFrameId.current = requestAnimationFrame(processFrame);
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

      const imageData = canvasContext.current.getImageData(
        0,
        0,
        video.videoWidth,
        video.videoHeight,
      );

      if (!shouldContinueProcessing.current) {
        return;
      }

      const result = await scanWithZxingWasm(imageData);
      if (!result) {
        throw new Error("No QR code found");
      }
      resetIdleLoopTimer();

      if (overlayCanvasRef.current && overlayContextRef.current) {
        const overlay = overlayCanvasRef.current;
        if (
          overlay.width !== video.videoWidth ||
          overlay.height !== video.videoHeight
        ) {
          overlay.width = video.videoWidth;
          overlay.height = video.videoHeight;
        }
        overlayContextRef.current.clearRect(
          0,
          0,
          overlay.width,
          overlay.height,
        );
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

          if (avgSide < SETTINGS.MIN_QR_SIZE) {
            drawGuideMessage(
              overlayContextRef.current,
              "Move closer",
              video.videoWidth,
              video.videoHeight,
              "#FF9500",
            );
          } else if (avgSide > SETTINGS.MAX_QR_SIZE) {
            drawGuideMessage(
              overlayContextRef.current,
              "Move back",
              video.videoWidth,
              video.videoHeight,
              "#9747FF",
            );
          }
        }

        if (sizeStatus.valid) {
          // Only scan if QR is in the center 1000x1000px of the video frame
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
                "#FF9500",
              );
            }
            return;
          }

          consecutiveNoQRDetections.current = 0;

          if (!isValidAlemeno(result.data)) {
            handleError(
              "This doesn't appear to be a valid Witomark QR code.",
              "invalid_qr",
            );
            return;
          }

          // Hard cap
          if (frameCount.current >= MAX_BER_FRAMES) return;

          // Crop QR region from video using drawImage (GPU-accelerated, fast) — avoids storing full-res ImageData in JS heap
          const framePts = result.cornerPoints;
          const xs = framePts.map((p: any) => p.x),
            ys = framePts.map((p: any) => p.y);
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
          const croppedCorners = framePts.map((p: any) => ({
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
            setDetectedSlug(slug);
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
                } catch (_) {}
              });
              pendingQRDataRef.current = result.data;
              pendingFramesRef.current = [frameData];
            } else {
              pendingFramesRef.current.push(frameData);
            }
            // Check if pending hit 5 → promote to committed, dump old
            if (pendingFramesRef.current.length >= 5) {
              console.log(
                `[Capture] New QR confirmed after 5 frames: ${extractSlug(scannedQRDataRef.current)} → ${extractSlug(result.data)}`,
              );
              // Release old stored canvases before replacing
              storedFramesRef.current.forEach((f) => {
                try {
                  f.canvas.remove();
                } catch (_) {}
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
                } catch (_) {}
              }
              referenceQRRef.current = null;
              // Preload reference for the new QR
              const newSlug = extractSlug(result.data);
              setDetectedSlug(newSlug);
              loadReferenceData(newSlug, result.data);
            }
            // Draw progress bar on overlay during capture
            if (overlayContextRef.current && videoRef.current) {
              const captureProgress = Math.round(
                (frameCount.current / MAX_BER_FRAMES) * 100,
              );
              drawGuideMessage(
                overlayContextRef.current,
                `Scanning... ${captureProgress}%`,
                videoRef.current.videoWidth,
                videoRef.current.videoHeight,
                "#1CE882",
                captureProgress,
              );
            }
            return; // pending frame handled — don't add to storedFrames below
          }

          storedFramesRef.current.push(frameData);
          frameCount.current++;

          // Draw progress bar on overlay during capture
          if (overlayContextRef.current && videoRef.current) {
            const captureProgress = Math.round(
              (frameCount.current / MAX_BER_FRAMES) * 100,
            );
            drawGuideMessage(
              overlayContextRef.current,
              `Scanning... ${captureProgress}%`,
              videoRef.current.videoWidth,
              videoRef.current.videoHeight,
              "#1CE882",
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
    } catch (error) {
      if (overlayContextRef.current && overlayCanvasRef.current) {
        overlayContextRef.current.clearRect(
          0,
          0,
          overlayCanvasRef.current.width,
          overlayCanvasRef.current.height,
        );
      }
      if (
        (error as Error).message !== "No QR code found" &&
        shouldContinueProcessing.current
      ) {
        console.error("QR scan error:", error);
      }
    } finally {
      processingRef.current = false;
      if (shouldContinueProcessing.current) {
        animationFrameId.current = requestAnimationFrame(processFrame);
      }
    }
  };

  // ---- BER Functions ----

  // Generate the reference QR canvas from a URL + noise grid from API.
  // Uses qrcode-generator (same lib as backend) with version 5, error correction H.
  // Draws QR modules at cellSize px each, overlays noise pixels in the noise area, then scales to WARP_SIZE.
  const generateReferenceQRCanvas = (url: string): HTMLCanvasElement => {
    const cellSize = Math.floor(WARP_SIZE / QR_MODULES); // ~21px per module at 800px
    const nativeSize = QR_MODULES * cellSize; // 777px (slightly under 800)
    const startModY = Math.floor((QR_MODULES - NOISE_MODULES_DIM) / 2); // row 11 for 37-module QR

    // Generate QR matrix
    const qr = qrcode(5, "H");
    qr.addData(url);
    qr.make();

    // Draw QR modules — noise area left blank (white) for ECC alignment
    const native = document.createElement("canvas");
    native.width = nativeSize;
    native.height = nativeSize;
    const ctx = native.getContext("2d")!;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, nativeSize, nativeSize);
    ctx.fillStyle = "black";
    for (let r = 0; r < QR_MODULES; r++) {
      for (let c = 0; c < QR_MODULES; c++) {
        // Skip noise area — leave it blank for alignment
        if (
          r >= startModY &&
          r < startModY + NOISE_MODULES_DIM &&
          c < NOISE_MODULES_DIM
        )
          continue;
        if (qr.isDark(r, c)) {
          ctx.fillRect(c * cellSize, r * cellSize, cellSize, cellSize);
        }
      }
    }

    // Scale to WARP_SIZE for ECC
    const warp = document.createElement("canvas");
    warp.width = WARP_SIZE;
    warp.height = WARP_SIZE;
    warp.getContext("2d")!.drawImage(native, 0, 0, WARP_SIZE, WARP_SIZE);
    native.remove();
    return warp;
  };

  // Called once per scan session (triggered by first QR detection).
  // Fetches grid_size + generates reference QR canvas (noise area left blank).
  const loadReferenceData = (slug: string, qrUrl: string): Promise<void> => {
    const promise = (async () => {
      setReferenceLoadStatus("loading");
      try {
        const embeddedGridSize = extractGridSizeFromUrl(qrUrl);
        if (embeddedGridSize !== null) {
          gridSizeRef.current = embeddedGridSize;
          console.log(`[Hybrid] Grid size from URL: ${embeddedGridSize}`);
        } else {
          const resp = await fetch(
            `${baseURL}/fingerprints/${slug}/reference_noise/`,
          );
          if (!resp.ok) throw new Error(`reference_noise API ${resp.status}`);
          const data = await resp.json();
          gridSizeRef.current = data.grid_size;
        }
        if (qrUrl) {
          referenceQRRef.current = generateReferenceQRCanvas(qrUrl);
        }
        setReferenceLoadStatus("ready");
        console.log(
          `[Hybrid] References loaded: slug=${slug} grid_size=${gridSizeRef.current}`,
        );
      } catch (e) {
        setReferenceLoadStatus("error");
        console.error("[BER] Failed to load reference data:", e);
      }
    })();
    referenceLoadPromiseRef.current = promise;
    return promise;
  };

  // Extract slug from a scanned QR URL (first path segment), or use raw value if not a URL.
  // Handles both https://witomark.com/XXXXXXXX and https://witomark.com/qr_testing/XXXXXXXX
  const extractSlug = (qrData: string): string => {
    try {
      const parts = new URL(qrData).pathname.split("/").filter(Boolean);
      if (parts[0] === "qr_testing") return parts[1] ?? qrData;
      return parts[0] ?? qrData;
    } catch {
      return qrData;
    }
  };

  const NOISE_LETTER_MAP: Record<string, number> = {
    a: 45,
    b: 60,
    c: 75,
    d: 90,
    e: 105,
    f: 120,
    g: 135,
    h: 150,
    i: 165,
    j: 180,
    k: 195,
    l: 210,
    m: 225,
    n: 240,
    o: 255,
    p: 270,
  };

  const extractGridSizeFromUrl = (qrData: string): number | null => {
    try {
      const parts = new URL(qrData).pathname.split("/").filter(Boolean);
      const letter = parts[0] === "qr_testing" ? parts[2] : parts[1];
      if (!letter) return null;
      return NOISE_LETTER_MAP[letter] ?? null;
    } catch {
      return null;
    }
  };

  const eccAlignFullQR = (
    refCanvas: HTMLCanvasElement,
    inputCanvas: HTMLCanvasElement,
  ): HTMLCanvasElement => {
    let refMat: any = null,
      inputMat: any = null,
      inputResized: any = null;
    let refGray: any = null,
      inputResizedGray: any = null;
    let refFloat: any = null,
      inputFloat: any = null;
    let warpMatrix: any = null,
      alignedMat: any = null,
      emptyMask: any = null;

    try {
      refMat = window.cv.imread(refCanvas);
      inputMat = window.cv.imread(inputCanvas);

      // Resize input to WARP_SIZE×WARP_SIZE first
      inputResized = new window.cv.Mat();
      window.cv.resize(
        inputMat,
        inputResized,
        new window.cv.Size(WARP_SIZE, WARP_SIZE),
      );

      refGray = new window.cv.Mat();
      window.cv.cvtColor(refMat, refGray, window.cv.COLOR_RGBA2GRAY);

      inputResizedGray = new window.cv.Mat();
      window.cv.cvtColor(
        inputResized,
        inputResizedGray,
        window.cv.COLOR_RGBA2GRAY,
      );

      refFloat = new window.cv.Mat();
      inputFloat = new window.cv.Mat();
      refGray.convertTo(refFloat, window.cv.CV_32F);
      inputResizedGray.convertTo(inputFloat, window.cv.CV_32F);

      const criteria = new window.cv.TermCriteria(
        window.cv.TERM_CRITERIA_EPS | window.cv.TERM_CRITERIA_COUNT,
        200,
        1e-3,
      );

      let eccOk = false;
      emptyMask = new window.cv.Mat();
      try {
        warpMatrix = window.cv.Mat.eye(2, 3, window.cv.CV_32F);
        window.cv.findTransformECC(
          refFloat,
          inputFloat,
          warpMatrix,
          window.cv.MOTION_EUCLIDEAN,
          criteria,
          emptyMask,
          5,
        );
        eccOk = true;
      } catch (_) {
        /* fallback to resize-only */
      }

      // Apply warp (or just use resized input if ECC failed)
      alignedMat = new window.cv.Mat();
      if (eccOk) {
        window.cv.warpAffine(
          inputResized,
          alignedMat,
          warpMatrix,
          new window.cv.Size(WARP_SIZE, WARP_SIZE),
          window.cv.INTER_LINEAR | window.cv.WARP_INVERSE_MAP,
        );
      } else {
        inputResized.copyTo(alignedMat);
      }

      const resultCanvas = document.createElement("canvas");
      window.cv.imshow(resultCanvas, alignedMat);
      return resultCanvas;
    } catch (e) {
      console.error("[eccAlignFullQR] error:", e);
      const fallback = document.createElement("canvas");
      fallback.width = WARP_SIZE;
      fallback.height = WARP_SIZE;
      fallback
        .getContext("2d")!
        .drawImage(inputCanvas, 0, 0, WARP_SIZE, WARP_SIZE);
      return fallback;
    } finally {
      [
        refMat,
        inputMat,
        inputResized,
        refGray,
        inputResizedGray,
        refFloat,
        inputFloat,
        warpMatrix,
        alignedMat,
        emptyMask,
      ].forEach((m) => {
        try {
          if (m) m.delete();
        } catch (_) {}
      });
    }
  };

  const extractNoise324 = (alignedQR: HTMLCanvasElement): HTMLCanvasElement => {
    const MODULE_SIZE = WARP_SIZE / QR_MODULES;
    const pixelY = Math.round(11 * MODULE_SIZE);
    const pixelSize = Math.round(15 * MODULE_SIZE);
    const c = document.createElement("canvas");
    c.width = pixelSize;
    c.height = pixelSize;
    c.getContext("2d")!.drawImage(
      alignedQR,
      0,
      pixelY,
      pixelSize,
      pixelSize,
      0,
      0,
      pixelSize,
      pixelSize,
    );
    return c;
  };

  const binarizeCanvas = (canvas: HTMLCanvasElement): HTMLCanvasElement => {
    const w = canvas.width,
      h = canvas.height;
    let src: any = null,
      grayMat: any = null,
      dst: any = null;
    try {
      src = window.cv.matFromImageData(
        canvas.getContext("2d")!.getImageData(0, 0, w, h),
      );
      grayMat = new window.cv.Mat();
      window.cv.cvtColor(src, grayMat, window.cv.COLOR_RGBA2GRAY);
      dst = new window.cv.Mat();
      window.cv.adaptiveThreshold(
        grayMat,
        dst,
        255,
        window.cv.ADAPTIVE_THRESH_GAUSSIAN_C,
        window.cv.THRESH_BINARY,
        11,
        3,
      );
      const out = document.createElement("canvas");
      window.cv.imshow(out, dst);
      return out;
    } finally {
      [src, grayMat, dst].forEach((m) => {
        try {
          if (m) m.delete();
        } catch (_) {}
      });
    }
  };

  const resizeToGridSize = (canvas: HTMLCanvasElement): HTMLCanvasElement => {
    const g = gridSizeRef.current;
    const c = document.createElement("canvas");
    c.width = g;
    c.height = g;
    c.getContext("2d")!.drawImage(canvas, 0, 0, g, g);
    return c;
  };

  const extractBinaryArray = (canvas: HTMLCanvasElement): number[] => {
    const ctx = canvas.getContext("2d")!;
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const result: number[] = [];
    for (let i = 0; i < data.length; i += 4) {
      result.push(data[i] > 128 ? 1 : 0);
    }
    return result;
  };

  const captureInputQRCanvas = (
    imageData: ImageData,
    cornerPoints: { x: number; y: number }[],
  ): HTMLCanvasElement => {
    const xs = cornerPoints.map((p) => p.x);
    const ys = cornerPoints.map((p) => p.y);
    const x = Math.floor(Math.min(...xs));
    const y = Math.floor(Math.min(...ys));
    const w = Math.ceil(Math.max(...xs)) - x;
    const h = Math.ceil(Math.max(...ys)) - y;
    const src = document.createElement("canvas");
    src.width = imageData.width;
    src.height = imageData.height;
    src.getContext("2d")!.putImageData(imageData, 0, 0);
    const out = document.createElement("canvas");
    out.width = w;
    out.height = h;
    out.getContext("2d")!.drawImage(src, x, y, w, h, 0, 0, w, h);
    src.remove();
    return out;
  };

  // ---- Hybrid API ----

  const computeFrameMetadata = (
    frames: number[][],
  ): {
    fft_magnitude: number;
    ecc_score: number;
    std_dev: number;
    snr: number;
    entropy: number;
  }[] => {
    // Compute mean frame (average of all frames) for cross-frame correlation
    const n = frames[0]?.length || 1;
    const meanFrame = new Float32Array(n);
    for (const f of frames) {
      for (let i = 0; i < n; i++) meanFrame[i] += f[i];
    }
    for (let i = 0; i < n; i++) meanFrame[i] /= frames.length;

    return frames.map((bin) => {
      // Entropy: Shannon entropy from proportion of 1s
      const ones = bin.reduce((s, v) => s + v, 0);
      const p1 = ones / n;
      const p0 = 1 - p1;
      const entropy = -(
        (p0 > 0 ? p0 * Math.log2(p0) : 0) + (p1 > 0 ? p1 * Math.log2(p1) : 0)
      );

      // Std dev of binary array
      const mean = p1;
      const variance = mean * (1 - mean); // Bernoulli variance
      const std_dev = Math.sqrt(variance) * 100; // scale to ~0-50 range

      // SNR: mean / std_dev (clamped)
      const snr = std_dev > 0 ? (mean * 100) / std_dev : 0;

      // FFT magnitude proxy: sum of absolute differences between adjacent elements (high-freq energy)
      let fft_magnitude = 0;
      for (let i = 1; i < n; i++) {
        fft_magnitude += Math.abs(bin[i] - bin[i - 1]);
      }

      // ECC score: normalized dot product with mean frame (inter-frame correlation)
      let dot = 0,
        magA = 0,
        magB = 0;
      for (let i = 0; i < n; i++) {
        dot += bin[i] * meanFrame[i];
        magA += bin[i] * bin[i];
        magB += meanFrame[i] * meanFrame[i];
      }
      const denom = Math.sqrt(magA) * Math.sqrt(magB);
      const ecc_score = denom > 0 ? dot / denom : 0;

      return {
        fft_magnitude: +fft_magnitude.toFixed(2),
        ecc_score: +ecc_score.toFixed(4),
        std_dev: +std_dev.toFixed(2),
        snr: +snr.toFixed(1),
        entropy: +entropy.toFixed(2),
      };
    });
  };

  const sendBatch = async (
    fingerprintId: string,
    frames: number[][],
  ): Promise<any> => {
    const body: any = {
      fingerprint_id: fingerprintId,
      frames,
      total_frames: frames.length,
      frame_metadata: computeFrameMetadata(frames),
    };
    if (locationRef.current) {
      body.latitude = locationRef.current.latitude;
      body.longitude = locationRef.current.longitude;
    }

    const resp = await fetch(`${baseURL}/fingerprints/hybrid/frames/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const rawText = await resp.text();
    try {
      return JSON.parse(rawText);
    } catch {
      throw new Error(`Non-JSON response (${resp.status}): ${rawText}`);
    }
  };

  const processAndSendAllFrames = async (): Promise<void> => {
    try {
      // Step 1: wait for reference data (preloaded during capture)
      setPostScanStatus({
        stage: "Analysing QR Fingerprint...",
        progress: 42,
        isProcessing: true,
      });
      const slug = extractSlug(scannedQRDataRef.current);
      setDetectedSlug(slug);
      // If preload was triggered during capture, just await it; otherwise load now
      if (referenceLoadPromiseRef.current) {
        await referenceLoadPromiseRef.current;
      } else {
        await loadReferenceData(slug, scannedQRDataRef.current);
      }

      // Wait for OpenCV WASM to be fully functional.
      // Up to 90s total: after 30s, surface a "slow network" sub-message;
      // at 90s, fail with a retry prompt.
      {
        let cvWaits = 0;
        let cvReady = false;
        while (cvWaits < 900) {
          // up to 90 seconds
          if (window.cv && window.cv.findTransformECC) {
            try {
              const t = new window.cv.Mat(1, 1, window.cv.CV_8UC1);
              t.delete();
              cvReady = true;
              break; // WASM is functional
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
            "OpenCV failed to load. Please check your connection and try refreshing the page.",
            "opencv_load_failed",
          );
          setShowScanAgain(true);
          return;
        }
      }

      // Generate reference QR canvas (fallback if not already created)
      if (!referenceQRRef.current) {
        referenceQRRef.current = generateReferenceQRCanvas(
          scannedQRDataRef.current,
        );
      }

      // Step 2: process all stored frames — perspective correction + ECC happens here
      const allBinaryArrays: number[][] = [];
      const totalFrames = storedFramesRef.current.length;
      for (let i = 0; i < totalFrames; i++) {
        // Yield to browser between frames so UI stays responsive (loader animation, repaints)
        await new Promise((r) => requestAnimationFrame(r));
        setPostScanStatus({
          stage: "Analysing QR Fingerprint...",
          progress: 50 + Math.round((i / totalFrames) * 25),
          isProcessing: true,
        });

        const stored = storedFramesRef.current[i];
        const croppedQR = applyPerspectiveCorrection(stored.canvas, {
          data: stored.qrData,
          cornerPoints: stored.cornerPoints,
        });
        stored.canvas.remove(); // free canvas from graphics memory after use
        if (!croppedQR) continue;

        const alignedQR = eccAlignFullQR(referenceQRRef.current!, croppedQR);
        const noise324 = extractNoise324(alignedQR);
        const noise324Bin = binarizeCanvas(noise324);
        const noise90 = resizeToGridSize(noise324Bin);
        const binaryArray = extractBinaryArray(noise90);
        allBinaryArrays.push(binaryArray);
        croppedQR.remove();
        [alignedQR, noise324, noise324Bin, noise90].forEach((c) => {
          try {
            c.remove();
          } catch (_) {}
        });
      }
      storedFramesRef.current = [];

      // Guard: don't send if no frames were processed successfully
      if (allBinaryArrays.length === 0) {
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        handleError(
          "Failed to process frames. Please try again.",
          "hybrid_no_frames",
        );
        setShowScanAgain(true);
        return;
      }

      // Step 3: send all frames in a single batch
      setPostScanStatus({
        stage: "Analysing QR Fingerprint...",
        progress: 80,
        isProcessing: true,
      });
      const data = await sendBatch(slug, allBinaryArrays);

      setShowScanAgain(true);

      // Check for API error responses first
      if (data?.error || !data?.final_auth_result) {
        const errMsg =
          data?.error || "Unexpected server response. Please try again.";
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        handleError(`Server error: ${errMsg}`, "hybrid_api_error");
        return;
      }

      // Store reference_id from response
      if (data?.reference_id) setReferenceId(data.reference_id);

      // STRICT: only show genuine/counterfeit for exact matches, everything else is an error
      const authVerdict = data.final_auth_result.toLowerCase();
      if (authVerdict === "genuine") {
        setQrData(scannedQRDataRef.current);
        setAuthResult(true);
        setPostScanStatus({
          stage: "Genuine!",
          progress: 100,
          isProcessing: false,
        });
      } else if (authVerdict === "counterfeit") {
        setAuthResult(false);
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
      } else if (authVerdict === "blurred") {
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        handleError(
          "Image was blurry. Please hold still and scan again.",
          "hybrid_blurry",
        );
      } else {
        // Unknown verdict — treat as error, never show a result
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        handleError(
          `Unexpected result: "${data.final_auth_result}". Please try again.`,
          "hybrid_unknown_verdict",
        );
      }
      return;
    } catch (e) {
      console.error("[processAndSendAllFrames] error:", e);
      setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
      handleError(`Processing error: ${e}`, "hybrid_process_error");
      setShowScanAgain(true);
    }
  };

  // ---- API ----

  const getBrowserInfo = () => {
    const ua = navigator.userAgent;
    if (ua.includes("Chrome")) return "chrome";
    if (ua.includes("Firefox")) return "firefox";
    if (ua.includes("Safari")) return "safari";
    if (ua.includes("Edge")) return "edge";
    return "browser";
  };

  const createFilename = (_qrData: any) => {
    const browser = getBrowserInfo();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    return `${browser}-${timestamp}.png`;
  };

  const canvasToFile = async (
    canvas: HTMLCanvasElement,
    qrData: any,
  ): Promise<File> => {
    return new Promise((resolve, reject) => {
      if (!canvas) {
        reject(new Error("Canvas element is missing"));
        return;
      }

      canvas.toBlob((blob) => {
        if (!blob) {
          reject(new Error("Failed to convert canvas to blob"));
          return;
        }

        const filename = createFilename(qrData);
        const file = new File([blob], filename, { type: "image/png" });
        resolve(file);
      }, "image/png");
    });
  };

  function isValidAlemeno(url: string): boolean {
    const pattern =
      /https:\/\/witomark\.com\/(qr_testing\/)?[A-Za-z0-9#@&*]{8}(\/[a-p])?/;
    return pattern.test(url);
  }

  function extractAlememoId(url: string): string | null {
    const pattern =
      /https:\/\/witomark\.com\/(?:qr_testing\/)?([A-Za-z0-9#@&*]{8})/;
    const match = pattern.exec(url);
    return match ? match[1] : null;
  }

  const sendToAPI = async (
    imageFile: string | Blob,
    qrData: string,
    location: Coordinates | null,
  ) => {
    resetIdleLoopTimer();
    try {
      const scanId = extractAlememoId(qrData);
      if (!scanId) {
        throw new Error("Failed to extract scan ID");
      }

      const formData = new FormData();
      formData.append("input_image", imageFile);
      formData.append("extracted_fingerprint_id", scanId);

      if (location) {
        formData.append("location", JSON.stringify(location));
      }

      formData.append("blur_values_history", JSON.stringify([]));

      debouncedCreateEvent({
        event_type: EventType.REQUEST,
        event_details: {
          fingerprint_id: scanId,
        },
      });

      const response = await fetch(`${baseURL}/scan_requests/`, {
        method: "POST",
        body: formData,
      });

      if (response.status === 408) {
        throw new Error("Invalid QR");
      }

      if (!response.ok) {
        const error = await response.json();
        throw new Error(
          `Failed to analyze image: ${response.status} ${error.details}`,
        );
      }

      const data = await response.json();

      debouncedCreateEvent({
        event_type: EventType.RESULT,
        event_details: {
          authentication_result: data.authentication_result,
          processing_successful:
            data.authentication_result === 1 ? true : false,
        },
      });
    } catch (error) {
      if (error instanceof Error) {
        handleError(
          "Something went wrong. Please try again.",
          "scan_api_request_error",
        );
      } else {
        handleError(
          "Something went wrong. Please try again.",
          "scan_api_request_error",
        );
      }
      setPostScanStatus({
        stage: "Error during analysis",
        progress: 0,
        isProcessing: false,
      });
    }
    resetIdleLoopTimer();
  };

  // ---- Image Processing ----

  const applyPerspectiveCorrection = (
    sourceCanvas: HTMLCanvasElement,
    result: QRScannerResult,
  ): HTMLCanvasElement | null => {
    try {
      if (!window.cv) {
        console.error("[PerspCorr] OpenCV not available");
        return null;
      }

      if (!result?.cornerPoints || result.cornerPoints.length !== 4) {
        console.error(
          "[PerspCorr] Invalid corner points:",
          result?.cornerPoints,
        );
        return null;
      }

      const ctx = sourceCanvas.getContext("2d");
      if (!ctx) {
        console.error("[PerspCorr] Failed to get canvas context");
        return null;
      }

      const points = [...result.cornerPoints];

      const topLeft = points[0];
      const topRight = points[1];
      const bottomRight = points[2];
      const bottomLeft = points[3];

      const srcPointsArray = new Float32Array([
        topLeft.x,
        topLeft.y,
        topRight.x,
        topRight.y,
        bottomRight.x,
        bottomRight.y,
        bottomLeft.x,
        bottomLeft.y,
      ]);

      const width = Math.max(
        Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y),
        Math.hypot(bottomRight.x - bottomLeft.x, bottomRight.y - bottomLeft.y),
      );

      const height = Math.max(
        Math.hypot(bottomLeft.x - topLeft.x, bottomLeft.y - topLeft.y),
        Math.hypot(bottomRight.x - topRight.x, bottomRight.y - topRight.y),
      );

      const finalSize = Math.ceil(Math.max(width, height));

      if (finalSize <= 0 || !Number.isFinite(finalSize) || finalSize > 4000) {
        console.error(`[PerspCorr] Invalid finalSize: ${finalSize}`);
        return null;
      }

      const dstPointsArray = new Float32Array([
        0,
        0,
        finalSize,
        0,
        finalSize,
        finalSize,
        0,
        finalSize,
      ]);

      let srcPoints: any,
        dstPoints: any,
        perspectiveMatrix: any,
        src: any,
        dst: any;
      try {
        srcPoints = window.cv.matFromArray(
          4,
          1,
          window.cv.CV_32FC2,
          srcPointsArray,
        );
        dstPoints = window.cv.matFromArray(
          4,
          1,
          window.cv.CV_32FC2,
          dstPointsArray,
        );
        perspectiveMatrix = window.cv.getPerspectiveTransform(
          srcPoints,
          dstPoints,
        );

        const imgData = ctx.getImageData(
          0,
          0,
          sourceCanvas.width,
          sourceCanvas.height,
        );
        src = window.cv.matFromImageData(imgData);

        dst = new window.cv.Mat();
        window.cv.warpPerspective(
          src,
          dst,
          perspectiveMatrix,
          new window.cv.Size(finalSize, finalSize),
        );

        const outputCanvas = document.createElement("canvas");
        outputCanvas.width = finalSize;
        outputCanvas.height = finalSize;
        window.cv.imshow(outputCanvas, dst);

        return outputCanvas;
      } catch (e) {
        console.error("Error in perspective correction:", e);
        return null;
      } finally {
        [src, dst, srcPoints, dstPoints, perspectiveMatrix].forEach((m) => {
          try {
            if (m) m.delete();
          } catch (_) {}
        });
      }
    } catch (err) {
      console.error("Error in perspective correction:", err);
      return null;
    }
  };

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

    return {
      valid: avgSide >= SETTINGS.MIN_QR_SIZE && avgSide <= SETTINGS.MAX_QR_SIZE,
      width: avgSide,
      height: avgSide,
    };
  };

  // ---- Drawing ----

  const drawGuideMessage = (
    ctx: CanvasRenderingContext2D,
    message: string,
    width: number,
    height: number,
    bg: string,
    progress?: number,
  ) => {
    const REFERENCE_RESOLUTION = 1600;
    const scaleFactor = Math.min(width, height) / REFERENCE_RESOLUTION;

    const fontSize = 60 * scaleFactor;
    const padding = 80 * scaleFactor;
    const minButtonWidth = 200 * scaleFactor;
    const marginFromEdge = 40 * scaleFactor;
    const baseButtonHeight = 100 * scaleFactor;
    const extendedButtonHeight = 140 * scaleFactor;
    const bottomMargin = 100 * scaleFactor;
    const cornerRadius = 30 * scaleFactor;

    ctx.font = `bold ${fontSize}px Arial, sans-serif`;

    const textWidth = ctx.measureText(message).width;

    const buttonWidth = Math.min(
      Math.max(textWidth + padding, minButtonWidth),
      width - marginFromEdge,
    );
    const buttonHeight =
      progress !== undefined ? extendedButtonHeight : baseButtonHeight;
    const buttonX = (width - buttonWidth) / 2;
    const buttonY = height - buttonHeight - bottomMargin;

    ctx.save();

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    ctx.shadowColor = "rgba(0, 0, 0, 0.2)";
    ctx.shadowBlur = 8 * scaleFactor;
    ctx.shadowOffsetY = 2 * scaleFactor;

    ctx.fillStyle = bg;
    ctx.beginPath();
    ctx.roundRect(buttonX, buttonY, buttonWidth, buttonHeight, cornerRadius);
    ctx.fill();

    ctx.shadowColor = "transparent";

    ctx.fillStyle = "#000000";
    ctx.font = `bold ${fontSize}px Arial, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const textY =
      progress !== undefined
        ? buttonY + 40 * scaleFactor
        : buttonY + buttonHeight / 2;
    ctx.fillText(message, buttonX + buttonWidth / 2, textY);

    if (progress !== undefined) {
      const progressBarPadding = 20 * scaleFactor;
      const progressBarWidth = buttonWidth - 40 * scaleFactor;
      const progressBarHeight = 20 * scaleFactor;
      const progressBarX = buttonX + progressBarPadding;
      const progressBarY = buttonY + buttonHeight - 50 * scaleFactor;
      const progressBarRadius = 10 * scaleFactor;

      ctx.fillStyle = "rgba(0, 0, 0, 0.2)";
      ctx.beginPath();
      ctx.roundRect(
        progressBarX,
        progressBarY,
        progressBarWidth,
        progressBarHeight,
        progressBarRadius,
      );
      ctx.fill();

      const progressWidth = (progressBarWidth * progress) / 100;
      ctx.fillStyle = "#000000";
      ctx.beginPath();
      ctx.roundRect(
        progressBarX,
        progressBarY,
        progressWidth,
        progressBarHeight,
        progressBarRadius,
      );
      ctx.fill();
    }

    ctx.restore();
  };

  // ---- Handlers ----

  const handleDeviceChange = (deviceId: string) => {
    setSelectedDeviceId(deviceId);
    setUiSelectedDeviceId(deviceId);
  };

  const handleError = (error: string, error_type: string) => {
    setError(error);
    if (sessionId && currentSubsessionId) {
      debouncedCreateEvent({
        event_type: EventType.ERROR,
        event_details: {
          error_type,
          error_message: error,
        },
      });
    }
  };

  // ---- Render ----

  const guideDimen =
    typeof dimen === "object" &&
    dimen !== null &&
    dimen.width > 0 &&
    dimen.height > 0
      ? Math.min(dimen.width, dimen.height)
      : idealResolutionRef.current;
  const guideSizePx = (SETTINGS.TARGET_QR_SIZE / guideDimen) * 384;

  return (
    <div className="relative w-full min-h-screen overflow-hidden bg-white">
      {/* Homepage (visible when showScanner is false) */}
      <div
        className={`absolute inset-0 bg-white overflow-hidden ${
          showScanner ? "hidden" : "block"
        }`}
      >
        <div className="bg-gray-100 h-screen">
          {product && (
            <div>
              {product.status === "Active" ||
              product.status === "Compromised" ? (
                <div>
                  <ActiveQRLandingPage
                    slug={params.slug as string}
                    status={product.status}
                    productName={product.productName}
                    productDetails={product.productDetails}
                    productImage={product.productImage}
                    setShowScanner={handleScanClick}
                  />
                  <div className="w-full flex justify-center items-center">
                    <button
                      onClick={handleScanClick}
                      className="mt-6 w-60 h-12 flex justify-center items-center gap-2 text-sm bg-[#02bc5f]
                        text-white rounded-full hover:bg-green-600 transition-colors"
                    >
                      <img
                        src="/camera.png"
                        alt="camera"
                        width="23"
                        height="23"
                      />
                      Scan QR Fingerprint
                    </button>
                  </div>
                </div>
              ) : (
                <InActiveQRLandingPage status={product.status} />
              )}
            </div>
          )}
        </div>
      </div>

      {/* Scanner (visible when showScanner is true) */}
      <div
        className={`absolute inset-0 overflow-auto ${showScanner ? "block" : "hidden"}`}
      >
        <div className="min-h-screen bg-gray-50">
          {/* Main Content */}
          <div className="max-w-md mx-auto p-4">
            {/* Header */}
            <div className="text-center mb-6">
              <h1 className="text-2xl font-bold text-gray-800">
                Scan and verify
              </h1>
              <p className="text-[1rem] text-gray-600 mt-1">
                Fit the Witomark QR Fingerprint in the <br /> square guide and
                keep it in focus
              </p>
            </div>

            {/* Camera View */}
            <div className="relative w-fit mx-auto z-50 rounded-2xl overflow-hidden bg-black shadow-lg">
              <video
                ref={videoRef}
                className="w-96 h-96 object-cover"
                autoPlay
                muted
                playsInline
              />
              <canvas
                ref={overlayCanvasRef}
                className="absolute top-0 left-0 w-full h-full pointer-events-none z-20"
              />

              {/* Guide Overlay */}
              {!showScanAgain && (
                <>
                  <div
                    className="absolute top-1/2 left-1/2 pointer-events-none z-10"
                    style={{
                      width: `${guideSizePx}px`,
                      height: `${guideSizePx}px`,
                      transform: "translate(-50%, -50%)",
                    }}
                  >
                    <img
                      src="/Guide.png"
                      alt="QR Scanning Guide"
                      className="w-full h-full"
                      style={{ opacity: 0.8 }}
                    />
                  </div>
                  <div className="absolute top-4 left-1/2 transform -translate-x-1/2 pointer-events-none z-30">
                    <div className="bg-black/70 text-white px-4 py-2 rounded-full text-sm font-medium whitespace-nowrap">
                      Fit the QR code perfectly in the frame
                    </div>
                  </div>
                </>
              )}
              <PermissionStatus />

              {/* Location Permission Error */}
              {locationPermissionDenied && (
                <div className="absolute inset-0 z-50 bg-[#edeefe] text-gray-900 flex flex-col items-center justify-center p-10 rounded-xl">
                  <div className="flex gap-3">
                    <div className="flex items-start">
                      <img
                        src="/location.png"
                        alt="location"
                        width={60}
                        height={30}
                      />
                    </div>
                    <div className="flex flex-col items-start">
                      <p className="font-semibold text-sm mb-1">
                        Location access required
                      </p>
                      <p className="text-sm">
                        To verify products, we need your location. On iPhone,
                        location must be enabled in <strong>two places</strong>:
                        Settings → Privacy → Location Services (master switch),
                        and then for your browser under Settings → [Browser] →
                        Location.
                      </p>
                      <a
                        href={
                          /Safari/.test(navigator.userAgent) &&
                          !/Chrome/.test(navigator.userAgent)
                            ? "https://support.apple.com/guide/iphone/control-the-location-information-you-share-iph3dd5f9be/ios"
                            : "https://support.google.com/chrome/answer/142065?hl=en"
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-blue-600 text-sm mt-2"
                      >
                        How do I enable location?
                      </a>
                      <button
                        onClick={() => window.location.reload()}
                        className="mt-4 px-4 py-2 bg-[#4553ED] text-white rounded-lg hover:bg-blue-700"
                      >
                        Retry
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Camera Permission Error */}
              {cameraPermissionDenied && (
                <div className="absolute inset-0 z-50 bg-[#edeefe] text-gray-900 flex flex-col items-center justify-center p-10 rounded-xl">
                  <div className="flex gap-3">
                    <div className="flex items-start">
                      <img
                        src="/no-camera.png"
                        alt="camera blocked"
                        width={60}
                        height={60}
                      />
                    </div>
                    <div className="flex flex-col items-start">
                      <p className="font-semibold text-sm mb-1">
                        Camera access required
                      </p>
                      <p className="text-sm">
                        {/CriOS/.test(navigator.userAgent)
                          ? "Chrome needs camera permission on your iPhone. Go to iOS Settings → Chrome → Camera and enable it — or open this page in Safari instead (Safari has camera access by default)."
                          : /iPhone|iPad|iPod/.test(navigator.userAgent)
                            ? "Your browser needs camera access. Go to iOS Settings → [your browser] → Camera and enable it, then tap Retry."
                            : "Camera access was denied. Please allow camera access in your browser or device settings, then tap Retry."}
                      </p>
                      <button
                        onClick={() => window.location.reload()}
                        className="mt-4 px-4 py-2 bg-[#4553ED] text-white rounded-lg hover:bg-blue-700"
                      >
                        Retry
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Camera Selector */}
            {backCameraDevices.length > 0 && (
              <div className="mt-1">
                <p className="text-center text-md text-gray-700">
                  {backCameraDevices.length > 1
                    ? "Auto-selected best camera. Switch if needed."
                    : "Camera selected"}
                </p>
                <div className="grid grid-cols-3 gap-4 mt-4 px-10 w-full">
                  {backCameraDevices.map((device, index) => {
                    const isActive = uiSelectedDeviceId === device.deviceId;
                    const isBest = bestCameraId === device.deviceId;
                    return (
                      <button
                        key={device.deviceId}
                        onClick={() => handleDeviceChange(device.deviceId)}
                        className={`
                        relative py-2 rounded-full border transition
                        ${
                          isActive
                            ? "border-[#4553ED] border-2 text-[#4553ED] bg-gray-200"
                            : "border-transparent text-gray-500 bg-gray-200 hover:bg-gray-300"
                        }
                      `}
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

            {/* Error Display */}
            {error && authResult === null && (
              <div className="bg-red-50 mt-5 border border-red-200 rounded-2xl p-4 animate-fadeIn">
                <p className="text-red-600 text-sm">{error}</p>
              </div>
            )}

            {/* Processing / Results */}
            {postScanStatus.isProcessing ? (
              <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex items-center gap-4">
                <div className="w-12 h-12 flex items-center justify-center">
                  <Loader className="w-8 h-8 animate-spin text-blue-500" />
                </div>
                <div>
                  <h4 className="text-[#000000] text-center font-bold text-[1.2rem]">
                    Analyzing QR Fingerprint
                  </h4>
                  {slowNetworkWarning && (
                    <p className="text-gray-500 text-xs mt-1">
                      Taking longer due to poor network connection
                    </p>
                  )}
                </div>
              </div>
            ) : authResult === true ? (
              <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex flex-col">
                <div className="flex items-center gap-4">
                  <img
                    src="/genuine.svg"
                    alt="Genuine product"
                    className="w-12 h-12"
                  />
                  <div>
                    <h4 className="text-[#000000] font-bold text-[1.2rem]">
                      Genuine Product
                    </h4>
                    <p className="text-black text-sm">
                      This is a genuine product
                    </p>
                  </div>
                </div>
              </div>
            ) : authResult === false ? (
              <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex flex-col">
                <div className="flex items-center gap-4">
                  <img
                    src="/counterfeit.svg"
                    alt="Tampered product"
                    className="w-12 h-12"
                  />
                  <div>
                    <h4 className="text-[#000000] font-bold text-[1.2rem]">
                      Tampering Detected
                    </h4>
                    <p className="text-black text-sm">
                      This product could not be verified
                    </p>
                  </div>
                </div>
              </div>
            ) : null}

            {/* Scan Again */}
            {showScanAgain && !postScanStatus.isProcessing && (
              <>
                <button
                  onClick={handleScanAgain}
                  className="mt-4 px-[3rem] mx-auto py-[1rem] flex justify-center items-center gap-2 text-[1rem] bg-[#02bc5f]
                  text-white rounded-full hover:bg-green-600 transition-colors"
                >
                  Scan Again
                </button>
                {referenceId && (
                  <div className="my-4 text-xs text-gray-500 flex items-center justify-center gap-2">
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
