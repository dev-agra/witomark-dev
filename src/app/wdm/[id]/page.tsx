"use client";

// Watermarked Data Matrix (WDM) — signature landing + Scan & Verify. Spec:
// WDM_API_Reference.md; same flow as /wqr (screens shared via SecureScanUI).
//
//   /wdm/<signature-ID> -> Signature Details API (grid sizes, coeff pairs,
//   company) -> landing -> "Scan Data Matrix" -> camera + location -> each frame:
//   read the Data Matrix, align it, read the watermark into a bit string (one
//   bit per 8x8 block at (grid*8) px; grid = the code's own module count, from
//   zxing's ECC200 size index) -> after 20 frames (or 10 s after the first)
//   -> Authenticate API with the bit strings + the DM text -> result card.
//
// The pattern stays on the server, so the phone can't score frames: nothing
// is decided here, and no scan can end early.
import React, { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useDebug } from "@/lib/debug-context";
import { useLocationManager } from "@/hooks/useLocationManager";
import { checkLocationPermission } from "@/utils/location";
import { DETECT_IDEAL_SIZE, DETECT_MAX_SIZE, DETECT_MIN_SIZE } from "@/lib/watermark-scan/core";
import { useWatermarkScanner, type ScanSummary } from "@/lib/watermark-scan/useWatermarkScanner";
import { getWdmSignature, postWdmAuth, WdmApiError, WdmGoneError, type WdmAuthResult, type WdmSignature } from "@/lib/wdm-api";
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

/** Company details from the signature call (website / email), shown under the verdict. */
function CompanyContact({ company }: { company: WdmSignature["company"] }) {
  if (!company || (!company.website && !company.email)) return null;
  return (
    <div className="border border-gray-200 rounded-xl bg-white px-4 py-3">
      {company.name && <p className="text-body font-bold text-black">{company.name}</p>}
      {company.website && (
        <a href={company.website} target="_blank" rel="noopener noreferrer" className="block text-ref text-[#02BC5F] mt-1 break-all">
          {company.website.replace(/^https?:\/\//, "")}
        </a>
      )}
      {company.email && (
        <a href={`mailto:${company.email}`} className="block text-ref text-[#02BC5F] mt-0.5 break-all">
          {company.email}
        </a>
      )}
    </div>
  );
}

const FRAMES = 20; // spec: 5-20 frames per request
const MAX_SCAN_MS = 10_000; // after the first frame: send what we have rather than wait for all 20
const MAX_DM_TEXT = 255; // server limit; longer text is left out

type Verdict = WdmAuthResult | "error" | "network_error" | "signature_inactive";
type Load =
  | { kind: "loading" }
  | { kind: "ready"; sig: WdmSignature; logoOk: boolean }
  | { kind: "not_found" }
  | { kind: "gone" }
  | { kind: "failed" };
type Screen = "landing" | "scan" | "result";

const RESULT_UI: Record<Verdict, ResultUi> = {
  ...COMMON_RESULT_UI,
  companyMismatch: { icon: "/Result Error.png", title: "Code Not Recognised", body: "This code doesn't belong to this brand" },
  signature_inactive: { icon: "/Result Error.png", title: "Brand Code No Longer Active", body: "This brand's codes can't be verified anymore" },
};

export default function WdmPage() {
  const params = useParams();
  const signatureId = String(params.id ?? "");
  const { isDebug, addLog, qrSizeRange, setQRSizeRange } = useDebug();
  const location = useLocationManager();

  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [screen, setScreen] = useState<Screen>("landing");
  const [verifying, setVerifying] = useState(false);
  const [slowNetwork, setSlowNetwork] = useState(false);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [locationDenied, setLocationDenied] = useState(false);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sig = load.kind === "ready" ? load.sig : null;

  const onComplete = async (summary: ScanSummary) => {
    if (!sig) return;
    setVerifying(true);
    setSlowNetwork(false);
    slowTimer.current = setTimeout(() => setSlowNetwork(true), SLOW_NETWORK_MS);
    try {
      const bit_stream = summary.frames.map((f) => f.bits ?? "");
      // The server needs one grid*grid length per request, a supported grid, and only 0/1 — fail loudly here instead of a silent 400.
      const want = bit_stream[0]?.length ?? 0;
      const bad = bit_stream.findIndex((b) => b.length !== want || /[^01]/.test(b));
      if (bad >= 0) throw new Error(`frame ${bad} has ${bit_stream[bad].length} bits, expected ${want}`);
      if (!sig.gridSizes.some((g) => g * g === want)) throw new Error(`${want} bits is not a supported grid (${sig.gridSizes.join("/")})`);
      const loc = await location.ensure(addLog);
      const text = summary.identifier;
      const res = await postWdmAuth({
        signature_id: signatureId,
        bit_stream,
        dm_text: text.length <= MAX_DM_TEXT ? text : undefined,
        frame_details: summary.frames.map((f, i) => ({ frame: i, timestamp: f.timestamp, rho: Number(f.rho.toFixed(3)), grid: f.modules })),
        latitude: loc?.latitude ?? null,
        longitude: loc?.longitude ?? null,
      });
      addLog(`[WDM] ${summary.frames.length} frame(s) -> ${res.result}`);
      setVerdict(res.result);
    } catch (e) {
      addLog(`[WDM] auth failed: ${e instanceof Error ? e.message : String(e)}`);
      setVerdict(e instanceof WdmGoneError ? "signature_inactive" : e instanceof WdmApiError && e.status === null ? "network_error" : "error");
    } finally {
      if (slowTimer.current) clearTimeout(slowTimer.current);
      setVerifying(false);
      setSlowNetwork(false);
      setScreen("result");
    }
  };

  const scanner = useWatermarkScanner({
    symbology: "dm",
    maxAttempts: Infinity,
    technicalOverlay: isDebug,
    maxBerFrames: FRAMES,
    onComplete: (s) => void onComplete(s),
    sizeRange: isDebug ? qrSizeRange : undefined,
    centerZoneFraction: CENTER_ZONE_FRACTION,
    progressOverlay: true,
    htmlGuide: true,
    onLog: isDebug ? (msg) => addLog(`[WDM] ${msg}`) : undefined,
  });

  // Time cap: once the first frame is in, give the rest MAX_SCAN_MS, then send what we have.
  const finishRef = useRef(scanner.finishNow);
  finishRef.current = scanner.finishNow;
  useEffect(() => {
    if (scanner.collectedFrames !== 1) return;
    const t = setTimeout(() => finishRef.current(), MAX_SCAN_MS);
    return () => clearTimeout(t);
  }, [scanner.collectedFrames]);

  useEffect(() => {
    if (!signatureId || signatureId.length > 64) {
      setLoad({ kind: "not_found" });
      return;
    }
    let cancelled = false;
    getWdmSignature(signatureId)
      .then(async (s) => {
        // Keep the spinner until the logo is ready (or known broken), so the header never changes after it first appears.
        const logoOk = s.company?.logo ? await preloadImage(s.company.logo) : false;
        if (!cancelled) setLoad({ kind: "ready", sig: s, logoOk });
      })
      .catch((e) => {
        if (cancelled) return;
        setLoad(e instanceof WdmGoneError ? { kind: "gone" } : e instanceof WdmApiError && e.status === 404 ? { kind: "not_found" } : { kind: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, [signatureId]);

  useEffect(() => () => {
    if (slowTimer.current) clearTimeout(slowTimer.current);
  }, []);

  const startScan = () => {
    if (!sig) return;
    setVerdict(null);
    setLocationDenied(false);
    setScreen("scan");
    setQRSizeRange({ min: DETECT_MIN_SIZE, ideal: DETECT_IDEAL_SIZE, max: DETECT_MAX_SIZE });
    location.prefetch(addLog);
    scanner.start({
      identifier: "",
      thresholdPct: -1, // nothing is scored on the phone
      gridSize: null,
      wqr: { gridSizes: sig.gridSizes, pairs: sig.coeffPairs },
      // Lock to the first Data Matrix in view; a different code appearing mid-scan would poison the bit stream.
      identifierFromText: (text) => text,
      lockedMismatchText: "Different Data Matrix in view — scan one code at a time",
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

  const company = sig?.company ?? null;
  const logoOk = load.kind === "ready" && load.logoOk;
  const notes: string[] = [];
  if (sig?.status === "Calibration" && verdict && verdict !== "error" && verdict !== "network_error") notes.push("Test signature (calibration) — this result is for testing only.");

  return (
    <SecurePageShell company={company} logoOk={logoOk}>
      {load.kind === "not_found" ? (
        <StatusBanner title="Signature Not Found" body="We didn't find any watermark signature for this link. Please check the URL again." />
      ) : load.kind === "gone" ? (
        <StatusBanner title="Signature No Longer Active" body="This brand's watermarked codes can't be verified anymore." />
      ) : screen === "landing" ? (
        <SecureLanding
          icon="/Landing-Page-Mock-Fingerprint.png"
          subtitle="Scan the Data Matrix and verify product authenticity in seconds"
          cta="Scan Data Matrix"
          onScan={startScan}
        />
      ) : screen === "result" && verdict ? (
        <SecureResult
          ui={RESULT_UI[verdict]}
          product={null}
          notes={notes}
          extra={verdict === "genuine" || verdict === "counterfeit" ? <CompanyContact company={company} /> : null}
          onScanAgain={startScan}
        />
      ) : (
        <SecureScanView
          scanner={scanner}
          instruction={"Fit the Data Matrix in the green square frame\nand hold steady to verify authenticity"}
          locationDenied={locationDenied}
          verifying={verifying}
          slowNetwork={slowNetwork}
          onRetry={startScan}
        />
      )}
    </SecurePageShell>
  );
}
