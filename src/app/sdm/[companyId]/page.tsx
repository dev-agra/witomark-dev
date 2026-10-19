"use client";

// Secure DM (SDM) — company landing + Scan & Verify. Spec: "Secure DM Code
// Product Outline" + SDM_API_Reference.md; screens shared with /sqr
// (components/SecureScanUI).
//
//   /sdm/<company-ID> -> Company Details API -> landing -> "Scan Secure DM"
//   -> camera + location -> each frame: read "SDM/<12-char id>", rectify the
//   code extent to 144x144 px, read 18x18 = 324 bits (one 8x8 block per
//   module) and BER against mulberry32(CRC32(id)) -> after 20 scored frames -> Authenticate
//   API (verdict + product) -> result card.
//
// Unlike SQR there is no per-code details call, so the threshold isn't known
// on the phone: every scan runs the full 20 frames and the backend decides.
import React, { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useDebug } from "@/lib/debug-context";
import { useLocationManager } from "@/hooks/useLocationManager";
import { checkLocationPermission } from "@/utils/location";
import { DETECT_IDEAL_SIZE, DETECT_MAX_SIZE, DETECT_MIN_SIZE } from "@/lib/watermark-scan/core";
import { useWatermarkScanner, type ScanSummary } from "@/lib/watermark-scan/useWatermarkScanner";
import { getSdmCompany, postSdmAuth, sdmIdFromText, SdmApiError, type SdmAuthResult, type SdmCompany } from "@/lib/sdm-api";
import type { SqrProduct } from "@/lib/sqr-api";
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
  type ResultUi,
} from "@/components/SecureScanUI";

const MAX_FRAMES = 20;
// Generator geometry (backend, 2026-10-21): code extent -> 144x144 px,
// 8 px per module, 18x18 blocks = 324 bits, row-major with 18 columns.
// (Codes from the brief 88 px / 121-bit generator no longer verify.)
const SDM_LAYOUT = { modules: 18, canvasPx: 144 };

type Verdict = SdmAuthResult | "error" | "network_error";
type Load = { kind: "loading" } | { kind: "ready"; company: SdmCompany; logoOk: boolean } | { kind: "not_found" } | { kind: "failed" };
type Screen = "landing" | "scan" | "result";

const RESULT_UI: Record<Verdict, ResultUi> = {
  ...COMMON_RESULT_UI,
  companyMismatch: { icon: "/Result Error.png", title: "Code Not Recognised", body: "This code doesn't belong to this brand" },
};

export default function SdmPage() {
  const params = useParams();
  const companyId = String(params.companyId ?? "");
  const { isDebug, addLog, qrSizeRange, setQRSizeRange } = useDebug();
  const location = useLocationManager();

  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [screen, setScreen] = useState<Screen>("landing");
  const [verifying, setVerifying] = useState(false);
  const [slowNetwork, setSlowNetwork] = useState(false);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [product, setProduct] = useState<SqrProduct | null>(null);
  const [locationDenied, setLocationDenied] = useState(false);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const onComplete = async (summary: ScanSummary) => {
    setVerifying(true);
    setSlowNetwork(false);
    slowTimer.current = setTimeout(() => setSlowNetwork(true), SLOW_NETWORK_MS);
    try {
      const loc = await location.ensure(addLog);
      const res = await postSdmAuth({
        sdm_id: summary.identifier,
        company_id: companyId,
        error_stream: summary.frames.map((f) => Number(f.ber.toFixed(2))),
        frame_details: summary.frames,
        latitude: loc?.latitude ?? null,
        longitude: loc?.longitude ?? null,
      });
      addLog(`[SDM] ${summary.identifier}: best BER ${summary.bestBer.toFixed(2)}% over ${summary.frames.length} frames -> ${res.result}`);
      setVerdict(res.result);
      setProduct(res.product);
    } catch (e) {
      addLog(`[SDM] auth failed: ${e instanceof Error ? e.message : String(e)}`);
      setVerdict(e instanceof SdmApiError && e.status === null ? "network_error" : "error");
      setProduct(null);
    } finally {
      if (slowTimer.current) clearTimeout(slowTimer.current);
      setVerifying(false);
      setSlowNetwork(false);
      setScreen("result");
    }
  };

  const scanner = useWatermarkScanner({
    symbology: "dm",
    dmLayout: SDM_LAYOUT,
    maxAttempts: Infinity,
    technicalOverlay: isDebug,
    maxBerFrames: MAX_FRAMES,
    onComplete: (s) => void onComplete(s),
    sizeRange: isDebug ? qrSizeRange : undefined,
    centerZoneFraction: CENTER_ZONE_FRACTION,
    progressOverlay: true,
    htmlGuide: true,
    onLog: isDebug ? (msg) => addLog(`[SDM] ${msg}`) : undefined,
  });

  useEffect(() => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(companyId)) {
      setLoad({ kind: "not_found" });
      return;
    }
    let cancelled = false;
    getSdmCompany(companyId)
      .then(async (company) => {
        // Keep the spinner until the logo is ready (or known broken), so the
        // header never changes after it first appears.
        const logoOk = company.logo ? await preloadImage(company.logo) : false;
        if (!cancelled) setLoad({ kind: "ready", company, logoOk });
      })
      .catch((e) => {
        if (!cancelled) setLoad(e instanceof SdmApiError && e.status === 404 ? { kind: "not_found" } : { kind: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, [companyId]);

  useEffect(() => () => {
    if (slowTimer.current) clearTimeout(slowTimer.current);
  }, []);

  const startScan = () => {
    if (load.kind !== "ready") return;
    setVerdict(null);
    setProduct(null);
    setLocationDenied(false);
    setScreen("scan");
    setQRSizeRange({ min: DETECT_MIN_SIZE, ideal: DETECT_IDEAL_SIZE, max: DETECT_MAX_SIZE });
    location.prefetch(addLog);
    scanner.start({
      identifier: "",
      // Threshold isn't known on the phone (no per-code details call):
      // never stop early, always send the full 20 frames.
      thresholdPct: -1,
      gridSize: null,
      seedHash: "crc32",
      identifierFromText: sdmIdFromText,
      lockedMismatchText: "Not a valid Secure DM",
    });
    checkLocationPermission().then((ok) => {
      if (!ok) {
        scanner.stop();
        setLocationDenied(true);
      }
    });
  };

  if (load.kind === "loading") return <LoadingScreen />;
  if (load.kind === "failed") return <LoadFailedScreen />;

  const company = load.kind === "ready" ? load.company : null;
  const logoOk = load.kind === "ready" && load.logoOk;
  return (
    <SecurePageShell company={company} logoOk={logoOk}>
      {load.kind === "not_found" ? (
        <StatusBanner title="Brand Not Found" body="We didn't find any brand for this link. Please check the URL again." />
      ) : screen === "landing" ? (
        <SecureLanding
          icon="/Secure-QR-Code-Frame-Icon.jpg.jpeg"
          subtitle="Scan the Secure DM Code and verify product authenticity in seconds"
          cta="Scan Secure DM"
          onScan={startScan}
        />
      ) : screen === "result" && verdict ? (
        <SecureResult ui={RESULT_UI[verdict]} product={verdict === "genuine" ? product : null} onScanAgain={startScan} />
      ) : (
        <SecureScanView
          scanner={scanner}
          instruction={"Fit the DM Code in the green square frame\nand hold steady to verify authenticity"}
          locationDenied={locationDenied}
          verifying={verifying}
          slowNetwork={slowNetwork}
          onRetry={startScan}
        />
      )}
    </SecurePageShell>
  );
}
