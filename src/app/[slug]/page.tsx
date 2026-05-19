"use client";

import React, { useRef, useState, useEffect } from "react";
import { Loader } from "lucide-react";

import {
  getUserLocation,
  type Coordinates,
  reverseGeocode,
  checkLocationPermission,
} from "../../utils/location";
import PermissionStatus from "../../components/PermissionStatus";
import { baseURL } from "@/utils/constants";
import { useParams } from "next/navigation";
import ActiveQRLandingPage from "@/components/ActiveQRLandingPage";
import InActiveQRLandingPage from "@/components/InActiveQRLandingPage";
import {
  selectBestCamera as selectBestCameraShared,
  type CameraCapabilityResult,
} from "@/lib/camera";
import { drawGuideMessage as drawGuideMessageShared } from "@/lib/scanner-ui";
import type { QRScannerResult, CameraDimensions, Product, AuthVerdict } from "@/types/scanner";
import { SETTINGS, MIN_CAMERA_RESOLUTION, MAX_BER_FRAMES } from "@/constants/scanner";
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
import { sendBatch } from "@/lib/frame-api";
import Image from "next/image";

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

  const locationRef = useRef<Coordinates | null>(null);
  const locationReadyRef = useRef<Promise<void>>(Promise.resolve());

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
  const [bestCameraId, setBestCameraId] = useState<string | null>(null);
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

  const params = useParams();

  // ---- Product fetch ----

  useEffect(() => {
    (async () => {
      try {
        const slug = encodeURIComponent(params.slug as string);
        const response = await fetch(
          `${baseURL}/fingerprints/authenticate-qr-fingerprint/${slug}/`,
        );
        const data = await response.json();
        if (!response.ok || !data.status) {
          setProduct({ status: "NotFound" });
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
          companyName: data.company_name,
          companyLogo: data.company_logo,
          isLaminated: data.is_laminated,
          cobranding: data.cobranding,
        });
      } catch (err) {
        console.error("Error fetching product:", err);
        setProductLoadError(true);
      }
    })();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- params.slug is stable for the lifetime of this page

  const handleScanClick = () => {
    setShowScanner(true);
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
        handleError(
          "Location access is needed to verify this product. Please enable it in your settings.",
          "location_permission_error",
        );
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

      ensureLocationPermission().then((hasLocation) => {
        if (!hasLocation) {
          console.error("Cannot proceed without location permission");
          return;
        }

        setupCamera();
        locationReadyRef.current = initLocation();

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
  }, [showScanner]); // eslint-disable-line react-hooks/exhaustive-deps -- intentional: setupCamera/cleanup use refs, not state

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

  const setupCamera = async () => {
    try {
      const initialConstraints = {
        video: {
          facingMode: "environment",
          width: { ideal: idealResolutionRef.current },
          height: { ideal: idealResolutionRef.current },
        },
      };

      const mediaStream = await navigator.mediaDevices.getUserMedia(initialConstraints);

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
          const { deviceId: bestId, zoomOverride } = await selectBestCamera(filteredDevices);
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

        const newStream = await navigator.mediaDevices.getUserMedia(constraints);

        if (videoRef.current) {
          videoRef.current.srcObject = newStream;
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
        video.play().catch(() => {});

        const activeStream = video.srcObject as MediaStream;
        if (!activeStream) return;

        const track = activeStream.getVideoTracks()[0];

        const onTrackInterrupted = () => {
          if (!shouldContinueProcessing.current) return;
          shouldContinueProcessing.current = false;
          handleError(
            "Camera was interrupted — it may be in use in another tab or app. Tap Retry.",
            "camera_interrupted",
          );
        };
        track.onmute = onTrackInterrupted;
        track.onended = onTrackInterrupted;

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

        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- zoom is a vendor extension not in the standard MediaTrackCapabilities type
        const maxZoom = (capabilities as any).zoom?.max ?? zoomToApply;
        if ("zoom" in capabilities) {
          await track
            .applyConstraints({
              // eslint-disable-next-line @typescript-eslint/no-explicit-any -- zoom constraint is a vendor extension
              advanced: [{ zoom: Math.min(zoomToApply, maxZoom) } as any],
            })
            .catch(() => {});
          setZoomLevel(Math.min(zoomToApply, maxZoom));
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- focusMode is a vendor extension
        if ((capabilities as any).focusMode) {
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const focusModes = (capabilities as any).focusMode;
            if (focusModes.includes("continuous")) {
              await track.applyConstraints({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                advanced: [{ focusMode: "continuous" } as any],
              });
            } else if (focusModes.includes("single-shot")) {
              await track.applyConstraints({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                advanced: [{ focusMode: "single-shot" } as any],
              });
            }
          } catch (err) {
            console.error("Failed to apply focus mode:", err);
          }
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- torch is a vendor extension
        if ((capabilities as any).torch) {
          try {
            await track.applyConstraints({
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              advanced: [{ torch: false } as any],
            });
            setIsFlashOn(false);
          } catch (err) {
            console.error("Failed to set flash default:", err);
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
          activeStream.getTracks().forEach((t) => t.stop());
          video.srcObject = null;
          handleError(
            `Your camera's resolution (${w}×${h}px) is too low for accurate scanning. Please use a device with a higher-resolution camera.`,
            "camera_resolution_unsupported",
          );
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
        handleError(
          "Camera is in use in another tab or app. Close it and tap Retry.",
          "camera_in_use",
        );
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
        const capabilities = track.getCapabilities();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const maxZoom = (capabilities as any).zoom?.max ?? savedZoomLevel;

        if ("zoom" in capabilities) {
          await track
            .applyConstraints({
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              advanced: [{ zoom: Math.min(savedZoomLevel, maxZoom) } as any],
            })
            .catch(() => {});
          setZoomLevel(Math.min(savedZoomLevel, maxZoom));
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if ((capabilities as any).focusMode) {
          try {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const focusModes = (capabilities as any).focusMode;
            if (focusModes.includes("continuous")) {
              await track.applyConstraints({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                advanced: [{ focusMode: "continuous" } as any],
              });
            } else if (focusModes.includes("single-shot")) {
              await track.applyConstraints({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                advanced: [{ focusMode: "single-shot" } as any],
              });
            }
          } catch (err) {
            console.error("[Camera Switch] Failed to apply focus mode:", err);
          }
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if ((capabilities as any).torch) {
          try {
            await track.applyConstraints({
              // eslint-disable-next-line @typescript-eslint/no-explicit-any
              advanced: [{ torch: false } as any],
            });
            setIsFlashOn(false);
          } catch (err) {
            console.error("Failed to set flash after camera change:", err);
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
          video.srcObject = null;
          handleError(
            `Your camera's resolution (${w}×${h}px) is too low for accurate scanning. Please use a device with a higher-resolution camera.`,
            "camera_resolution_unsupported",
          );
          return;
        }

        setDimen({ width: w ?? 0, height: h ?? 0 });
      };
    } catch (err) {
      console.error("Failed to start video stream:", err);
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
  };

  const resetState = () => {
    shouldContinueProcessing.current = true;
    consecutiveNoQRDetections.current = 0;
    capabilitiesRetryAttempted.current = false;
    setError(null);
    setDimen(null);

    setIsFlashOn(false);
    setSlowNetworkWarning(false);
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

  // ---- Location ----

  const initLocation = async () => {
    const location = await getUserLocation();
    if (location) {
      locationRef.current = location;
      await reverseGeocode(location.latitude, location.longitude);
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
    } catch (err) {
      console.error("zxing-wasm scan error:", err);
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
                "#FF9500",
              );
            }
            return;
          }

          consecutiveNoQRDetections.current = 0;

          if (!validQrRulesRef.current.includes(result.data.trim())) {
            handleError(
              "This doesn't appear to be a valid Witomark QR code.",
              "invalid_qr",
            );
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
                "#1CE882",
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
    } catch (err) {
      if (overlayContextRef.current && overlayCanvasRef.current) {
        overlayContextRef.current.clearRect(
          0,
          0,
          overlayCanvasRef.current.width,
          overlayCanvasRef.current.height,
        );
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
        animationFrameId.current = requestAnimationFrame(processFrame);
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
      {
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

      const allBinaryArrays: number[][] = [];
      const totalFrames = storedFramesRef.current.length;
      for (let i = 0; i < totalFrames; i++) {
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
        stored.canvas.remove();
        if (!croppedQR) continue;

        const alignedQR = eccAlignFullQR(referenceQRRef.current!, croppedQR);
        const noise324 = extractNoise324(alignedQR);
        const noise324Bin = binarizeCanvas(noise324);
        const noise90 = resizeToGridSize(noise324Bin, gridSizeRef.current);
        const binaryArray = extractBinaryArray(noise90);
        allBinaryArrays.push(binaryArray);
        croppedQR.remove();
        [alignedQR, noise324, noise324Bin, noise90].forEach((c) => {
          try {
            c.remove();
          } catch {
            /* ignore */
          }
        });
      }
      storedFramesRef.current = [];

      if (allBinaryArrays.length === 0) {
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        handleError("Failed to process frames. Please try again.", "hybrid_no_frames");
        setShowScanAgain(true);
        return;
      }

      setPostScanStatus({
        stage: "Analysing QR Fingerprint...",
        progress: 80,
        isProcessing: true,
      });
      // Ensure location fetch has completed before sending — geolocation can
      // take several seconds and was started concurrently with camera setup.
      await locationReadyRef.current;
      if (!locationRef.current) {
        handleError(
          "Location access is needed to verify this product. Please enable location in your browser settings and try again.",
          "location_unavailable",
        );
        setShowScanAgain(true);
        return;
      }
      const data = await sendBatch(slug, allBinaryArrays, locationRef.current) as Record<string, unknown>;

      setShowScanAgain(true);

      if (data?.error || !data?.final_auth_result) {
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        handleError("Verification failed. Please try scanning again.", "hybrid_api_error");
        return;
      }

      if (data?.reference_id) setReferenceId(data.reference_id as string);

      const authVerdict = (data.final_auth_result as string).toLowerCase();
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
        handleError(
          "Image was blurry. Please hold still and scan again.",
          "hybrid_blurry",
        );
      } else {
        setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
        handleError(
          "Verification returned an unexpected result. Please try scanning again.",
          "hybrid_unknown_verdict",
        );
      }
      return;
    } catch (e) {
      console.error("[processAndSendAllFrames] error:", e);
      setPostScanStatus({ stage: "", progress: 0, isProcessing: false });
      handleError("Something went wrong during verification. Please try again.", "hybrid_process_error");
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

    return {
      valid: avgSide >= SETTINGS.MIN_QR_SIZE && avgSide <= SETTINGS.MAX_QR_SIZE,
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

  const handleError = (message: string, error_type: string) => {
    setError(message);
    console.error(`[Error] ${error_type}: ${message}`);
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
          {product ? (
            <div>
              {["Active", "Compromised", "Calibration", "Active_Test"].includes(
                product.status,
              ) ? (
                <div>
                  <ActiveQRLandingPage
                    status={product.status}
                    productName={product.productName}
                    productDetails={product.productDetails}
                    productImages={product.productImages}
                    onScan={handleScanClick}
                    brandName={product.companyName}
                    brandLogo={product.companyLogo}
                    cobranding={product.cobranding}
                  />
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
            <div className="flex flex-col items-center justify-center h-full gap-3 px-8 text-center">
              <p className="text-gray-700 text-sm">
                Unable to load product information. Please check your connection and refresh the page.
              </p>
              <button
                onClick={() => window.location.reload()}
                className="px-5 py-2 bg-[#4553ED] text-white text-sm rounded-lg hover:bg-blue-700"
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
              <h1 className="text-2xl font-bold text-gray-800">Scan and verify</h1>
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
                    <Image
                      src="/Guide.png"
                      alt="QR Scanning Guide"
                      width={384}
                      height={384}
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
                      <Image src="/location.png" alt="location" width={60} height={30} />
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
                      <Image src="/no-camera.png" alt="camera blocked" width={60} height={60} />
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
            <div role="status" aria-live="polite">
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
                        Taking longer than usual — please stay on a good network connection
                      </p>
                    )}
                  </div>
                </div>
              ) : authResult === "genuine" ? (
                <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex flex-col">
                  <div className="flex items-center gap-4">
                    {/* eslint-disable-next-line @next/next/no-img-element -- SVG; no optimisation benefit */}
                    <img src="/genuine.svg" alt="Genuine product" className="w-12 h-12" />
                    <div>
                      <h4 className="text-[#000000] font-bold text-[1.2rem]">Genuine Product</h4>
                      <p className="text-black text-sm">This is a genuine product</p>
                    </div>
                  </div>
                </div>
              ) : authResult === "counterfeit" ? (
                <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex flex-col">
                  <div className="flex items-center gap-4">
                    {/* eslint-disable-next-line @next/next/no-img-element -- SVG; no optimisation benefit */}
                    <img src="/counterfeit.svg" alt="Tampered product" className="w-12 h-12" />
                    <div>
                      <h4 className="text-[#000000] font-bold text-[1.2rem]">Tampering Detected</h4>
                      <p className="text-black text-sm">This product could not be verified</p>
                    </div>
                  </div>
                </div>
              ) : authResult === "genuine_test" ? (
                <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex flex-col">
                  <div className="flex items-center gap-4">
                    {/* eslint-disable-next-line @next/next/no-img-element -- SVG; no optimisation benefit */}
                    <img src="/genuine.svg" alt="Genuine product" className="w-12 h-12" />
                    <div>
                      <div className="flex items-center gap-2 mb-0.5">
                        <h4 className="text-[#000000] font-bold text-[1.2rem]">Genuine Product</h4>
                        <span className="text-[0.6rem] font-bold uppercase tracking-wide bg-orange-100 text-orange-600 px-1.5 py-0.5 rounded-full">
                          Demo
                        </span>
                      </div>
                      <p className="text-black text-sm">This is a genuine product</p>
                    </div>
                  </div>
                </div>
              ) : authResult === "counterfeit_test" ? (
                <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex flex-col">
                  <div className="flex items-center gap-4">
                    {/* eslint-disable-next-line @next/next/no-img-element -- SVG; no optimisation benefit */}
                    <img src="/counterfeit.svg" alt="Tampered product" className="w-12 h-12" />
                    <div>
                      <div className="flex items-center gap-2 mb-0.5">
                        <h4 className="text-[#000000] font-bold text-[1.2rem]">Tampering Detected</h4>
                        <span className="text-[0.6rem] font-bold uppercase tracking-wide bg-orange-100 text-orange-600 px-1.5 py-0.5 rounded-full">
                          Demo
                        </span>
                      </div>
                      <p className="text-black text-sm">This product could not be verified</p>
                    </div>
                  </div>
                </div>
              ) : authResult === "recorded" ? (
                <div className="bg-white mt-5 border border-gray-300 rounded-2xl p-4 flex flex-col">
                  <div className="flex items-center gap-4">
                    <div className="w-12 h-12 shrink-0 flex items-center justify-center rounded-full bg-blue-100">
                      <svg
                        className="w-7 h-7 text-blue-600"
                        fill="none"
                        stroke="currentColor"
                        viewBox="0 0 24 24"
                      >
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M5 13l4 4L19 7"
                        />
                      </svg>
                    </div>
                    <div>
                      <h4 className="text-[#000000] font-bold text-[1.2rem]">Values Recorded</h4>
                      <p className="text-black text-sm">
                        Scan values have been recorded, thank you.
                      </p>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>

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
