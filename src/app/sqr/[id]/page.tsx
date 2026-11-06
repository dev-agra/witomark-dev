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
// witomark-testing POC apps, where this flow was proven first); the screens
// are components/SecureScanUI (shared with /sdm).
import React, { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useDebug } from "@/lib/debug-context";
import { useLocationManager } from "@/hooks/useLocationManager";
import { checkLocationPermission } from "@/utils/location";
import { SQR_CAMERA_BANDS } from "@/lib/camera";
import { DETECT_IDEAL_SIZE, DETECT_MAX_SIZE, DETECT_MIN_SIZE } from "@/lib/watermark-scan/core";
import { setReferencePainter } from "@/lib/watermark-scan/core";
import { useWatermarkScanner, type ScanSummary } from "@/lib/watermark-scan/useWatermarkScanner";
import { hybridSetup, makeHybridEvaluator, noisePainter } from "@/lib/sqr-hybrid";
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

const MAX_FRAMES = 30;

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
      const frames: SqrFrameDetail[] = summary.frames.map((f) => ({
        wError: f.measures?.wError ?? Number(f.ber.toFixed(2)),
        nError: f.measures?.nError ?? null,
        nNCC: f.measures?.nNCC ?? null,
        colorPresent: f.measures?.colorPresent ?? null,
        ...dummyMetrics(),
      }));
      const best = (xs: (number | null)[], pick: (...n: number[]) => number) => {
        const v = xs.filter((x): x is number => x !== null);
        return v.length ? pick(...v) : null;
      };
      const res = await postSqrAuth({
        sqr_id: sqrId,
        latitude: loc?.latitude ?? null,
        longitude: loc?.longitude ?? null,
        wErrorThreshold: details?.threshold ?? 0,
        bestWError: best(frames.map((f) => f.wError), Math.min) ?? 0,
        nErrorThreshold: details?.noiseCheck ? details.noiseBerThreshold : null,
        bestNError: best(frames.map((f) => f.nError), Math.min),
        nNCCThreshold: details?.noiseCheck ? details.noiseNccThreshold : null,
        bestNNCC: best(frames.map((f) => f.nNCC), Math.max),
        // Raw per-frame numbers; the backend judges them against its thresholds. Entropy/PSNR/MSE/SSIM are random placeholders for now.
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
    // Noise codes (SQR + Noise): watermark minus the noise block, noise and cyan checks, folded into
    // the per-frame BER. Older codes (noise_check false) scan exactly as before.
    const hybrid = hybridSetup(details);
    setReferencePainter(hybrid ? noisePainter(hybrid, sqrId) : null);
    if (details.noiseCheck && !hybrid) addLog("[SQR] noise code details unusable or hybrid disabled — scanning watermark only");
    scanner.start({
      identifier: sqrId,
      thresholdPct: details.threshold,
      gridSize: null, // one bit per module: v3 = 29x29 = 841 bits
      seedHash: "crc32",
      hybrid: hybrid ? { evaluate: makeHybridEvaluator(hybrid) } : undefined,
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

  const banner = load.kind === "not_found" ? STATUS_BANNER.NotFound : details && details.status !== "Active" ? STATUS_BANNER[details.status] ?? STATUS_BANNER.Inactive : null;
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
