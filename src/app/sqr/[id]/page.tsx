"use client";

// Secure QR (SQR) — landing + Scan & Verify. Spec: "New SQR Implementation"
// + SQR_API_Sample_Responses.md; camera: "Camera setup for SQR 2.0 Fingerprints".
//
//   /sqr/<8-char-SQR-ID> -> Details API -> landing -> "Scan Secure QR"
//   -> camera + location -> version 5 / ECC H code, aligned at 296 px -> per frame:
//   watermark BER over the first 600 black modules (bits from mulberry32(crc32(ID)))
//   and the cyan check -> stop at the first frame passing both, or after 40 frames
//   -> Auth API with every frame -> result card. Scoring: lib/sqr-black.ts.
//
// The detection pipeline is lib/watermark-scan (shared with the
// witomark-testing POC apps, where this flow was proven first); the screens
// are components/SecureScanUI (shared with /sdm).
import React, { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useDebug } from "@/lib/debug-context";
import { useLocationManager } from "@/hooks/useLocationManager";
import { checkLocationPermission } from "@/utils/location";
import { SQR_CAMERA_BANDS } from "@/lib/camera";
import { DETECT_IDEAL_SIZE, DETECT_MAX_SIZE, DETECT_MIN_SIZE, setByteModeReference, setFastPath, setReferencePainter, setStepDownscale } from "@/lib/watermark-scan/core";
import { useWatermarkScanner, type ScanSummary } from "@/lib/watermark-scan/useWatermarkScanner";
import { cyanPainter, makeSqrEvaluator, SQR_VERSION } from "@/lib/sqr-black";
import { dummyMetrics, getSqrDetails, postSqrAuth, type SqrFrameDetail, sqrIdFromText, SqrApiError, type SqrAuthResult, type SqrDetails } from "@/lib/sqr-api";
import {
  CENTER_ZONE_FRACTION,
  COMMON_RESULT_UI,
  LoadFailedScreen,
  LoadingScreen,
  preloadImage,
  SecureLanding,
  SecurePageShell,
  SecureResult,
  SecureScanView,
  SLOW_NETWORK_MS,
  StatusBanner,
} from "@/components/SecureScanUI";

const MAX_FRAMES = 40;
/**
 * Speed path (see ScannerOptions.fast and core's setFastPath). `?fast=0` / `?fast=1` on the link overrides it for one
 * visit, to compare both on the same phone; set this to false to switch everyone back to the previous scanner.
 */
const FAST_SCAN_DEFAULT = true;

function fastScanEnabled(): boolean {
  if (typeof window === "undefined") return FAST_SCAN_DEFAULT;
  const v = new URLSearchParams(window.location.search).get("fast");
  return v === "0" ? false : v === "1" ? true : FAST_SCAN_DEFAULT;
}

/**
 * Auto-zoom: when the code is too big or too small in the frame, zoom the camera to the ideal size instead of asking the user to
 * move the phone back and forth. `?autozoom=0` / `?autozoom=1` on the link overrides it for one visit.
 */
const AUTO_ZOOM_DEFAULT = true;

function autoZoomEnabled(): boolean {
  if (typeof window === "undefined") return AUTO_ZOOM_DEFAULT;
  const v = new URLSearchParams(window.location.search).get("autozoom");
  return v === "0" ? false : v === "1" ? true : AUTO_ZOOM_DEFAULT;
}

type Verdict = SqrAuthResult | "error" | "network_error";
type Load =
  | { kind: "loading" }
  | { kind: "ready"; details: SqrDetails; logoOk: boolean }
  | { kind: "not_found" }
  | { kind: "failed" };
type Screen = "landing" | "scan" | "result";

const STATUS_BANNER: Record<string, { title: string; body: string }> = {
  Expired: { title: "Secure QR Expired", body: "The QR code you scanned is no longer valid and cannot be processed." },
  Inactive: { title: "Secure QR Inactive", body: "The QR code you scanned is not active and cannot be processed." },
  NotFound: { title: "Secure QR Not Found", body: "We didn't find any Secure QR for this link. Please check the URL again." },
};

export default function SqrPage() {
  const params = useParams();
  const sqrId = String(params.id ?? "");
  const { isDebug, addLog, qrSizeRange, setQRSizeRange } = useDebug();
  const location = useLocationManager();
  const [fast] = useState(fastScanEnabled);
  const [autoZoom] = useState(autoZoomEnabled);

  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [screen, setScreen] = useState<Screen>("landing");
  const [verifying, setVerifying] = useState(false);
  const [slowNetwork, setSlowNetwork] = useState(false);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [referenceId, setReferenceId] = useState<string | null>(null);
  const [locationDenied, setLocationDenied] = useState(false);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const details = load.kind === "ready" ? load.details : null;

  const onComplete = async (summary: ScanSummary) => {
    setVerifying(true);
    setSlowNetwork(false);
    slowTimer.current = setTimeout(() => setSlowNetwork(true), SLOW_NETWORK_MS);
    try {
      const loc = await location.ensure(addLog);
      // colorPresent only for cyan-check codes (the backend fails a cyan-check frame without it).
      const frames: SqrFrameDetail[] = summary.frames.map((f) => ({
        wError: f.measures?.wError ?? Number(f.ber.toFixed(2)),
        avgDiff: f.measures?.avgDiff ?? 0,
        ...(details?.cyanCheck ? { colorPresent: f.measures?.colorPresent === true } : {}),
        ...dummyMetrics(),
      }));
      // Raw per-frame numbers; the backend judges them against its threshold. Entropy/PSNR/MSE/SSIM are random placeholders for now.
      const res = await postSqrAuth({
        sqr_id: sqrId,
        latitude: loc?.latitude ?? null,
        longitude: loc?.longitude ?? null,
        frame_details: frames,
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
    cameraBands: SQR_CAMERA_BANDS,
    onTierSizeRange: (r) => setQRSizeRange(r),
    centerZoneFraction: CENTER_ZONE_FRACTION,
    progressOverlay: true,
    // Low-end phones: never enlarge the frame for zxing, shrink by averaging, retry a miss at QR ~300 px (detection only).
    robustDetect: true,
    fast,
    autoZoom,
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
        const logoOk = d.company?.logo ? await preloadImage(d.company.logo) : false;
        if (!cancelled) setLoad({ kind: "ready", details: d, logoOk });
      })
      .catch((e) => {
        if (!cancelled) setLoad(e instanceof SqrApiError && e.status === 404 ? { kind: "not_found" } : { kind: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, [sqrId]);

  useEffect(
    () => () => {
      if (slowTimer.current) clearTimeout(slowTimer.current);
      setReferencePainter(null);
      setStepDownscale(false);
      setByteModeReference(false);
      setFastPath(false);
    },
    [],
  );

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
    // Cyan check: the box position comes from the details API. A cyan-check code without a usable
    // position can't be checked here, so every frame reports colorPresent false (the backend decides).
    const cyan = details.cyanCheck ? details.cyanMark : null;
    if (details.cyanCheck && !cyan) addLog("[SQR] cyan check on but no usable cyanMark in details — frames will report colorPresent false");
    setReferencePainter(cyan ? cyanPainter(cyan) : null);
    setStepDownscale(true);
    setByteModeReference(true);
    setFastPath(fast);
    addLog(`[SQR] fast scan ${fast ? "on" : "off"}`);
    scanner.start({
      identifier: sqrId,
      thresholdPct: details.threshold,
      gridSize: null, // one bit per module: v5 = 37x37; only the first 600 black modules are scored
      seedHash: "crc32", // the production generator; verified on 8EiQwHl8 (0.0% BER). djb2 reads ~50%.
      onlyVersion: SQR_VERSION,
      versionMismatchText: "Not a valid Secure QR",
      hybrid: { evaluate: details.cyanCheck && !cyan ? makeSqrEvaluator(null, true) : makeSqrEvaluator(cyan) },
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

  if (load.kind === "loading") return <LoadingScreen />;
  if (load.kind === "failed") return <LoadFailedScreen />;

  // Calibration codes scan like Active ones (as in the QR Fingerprint flow); the backend answers "recorded".
  const scannable = details && (details.status === "Active" || details.status === "Calibration");
  const banner = load.kind === "not_found" ? STATUS_BANNER.NotFound : details && !scannable ? STATUS_BANNER[details.status] ?? STATUS_BANNER.Inactive : null;
  return (
    <SecurePageShell company={company} logoOk={logoOk}>
      {banner ? (
        <StatusBanner title={banner.title} body={banner.body} />
      ) : screen === "landing" ? (
        <SecureLanding
          icon="/Secure-QR-Code-Frame-Icon.jpg.jpeg"
          subtitle="Scan the Secure QR Code and verify product authenticity in seconds"
          cta="Scan Secure QR"
          onScan={startScan}
        />
      ) : screen === "result" && verdict ? (
        <SecureResult
          ui={COMMON_RESULT_UI[verdict]}
          product={verdict === "genuine" ? (details?.product ?? null) : null}
          referenceId={referenceId}
          onScanAgain={startScan}
        />
      ) : (
        <SecureScanView
          scanner={scanner}
          instruction={"Fit the QR Code in the green square frame\nand hold steady to verify authenticity"}
          locationDenied={locationDenied}
          verifying={verifying}
          slowNetwork={slowNetwork}
          onRetry={startScan}
        />
      )}
    </SecurePageShell>
  );
}
