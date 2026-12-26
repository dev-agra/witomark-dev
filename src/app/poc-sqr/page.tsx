"use client";

// SQR v2 PoC demo page — proves the raw-bit, server-side-scored, private-key pattern mechanism
// (see D:\LabelBlind\Misc\sqr-v2-poc) against the REAL camera/alignment/extraction pipeline, not a
// simulation. Not part of the production SQR flow (/sqr/[id]) and talks only to the standalone PoC
// backend on Railway — no production or staging API calls happen on this page.
//
// Flow: generate a fresh demo code from the PoC backend -> display it full-size on screen (scan it
// with a second device, same bench pattern used for earlier scan-speed benchmarking) -> camera reads
// raw watermark bits + the code's own black-module mask per frame (useWatermarkScanner's "wqr" bit
// mode — the same generic path WQR already uses, since it already does exactly "read bits, let the
// server score them") -> one batch request with every frame -> result card.
import React, { useEffect, useState } from "react";
import { useDebug } from "@/lib/debug-context";
import { DETECT_IDEAL_SIZE, DETECT_MAX_SIZE, DETECT_MIN_SIZE } from "@/lib/watermark-scan/core";
import { useWatermarkScanner, type ScanSummary } from "@/lib/watermark-scan/useWatermarkScanner";
import { authenticatePoc, generatePocCode, PocApiError, POC_API_BASE, type PocAuthResult, type PocGeneratedCode } from "@/lib/sqr-poc-api";
import {
  CENTER_ZONE_FRACTION,
  COMMON_RESULT_UI,
  LoadFailedScreen,
  LoadingScreen,
  SecurePageShell,
  SecureResult,
  SecureScanView,
  SLOW_NETWORK_MS,
} from "@/components/SecureScanUI";

const FRAMES = 10; // short demo cap -- there's no local pass/fail check (no expected bits client-side,
                    // by design), so the scan always runs to this count, then the server decides.
const GRID_SIZE = 37; // SQR v5-H module count
const COEFF_PAIRS = [[[3, 1], [1, 3]]];

/** Any device's displayed code can be scanned by any other -- each only reads whichever ID it actually sees.
 *  Matches both the current embedded URL shape (.../poc-sqr/<id>, a real page) and the older
 *  placeholder-domain shape (.../sqr/<id>) from codes generated before that changed. */
function pocIdFromText(text: string): string | null {
  const m = text.match(/\/(?:poc-sqr|sqr)\/([A-Za-z0-9_-]{8})\/?$/);
  return m ? m[1] : null;
}

type Verdict = PocAuthResult | "error" | "network_error";
type Screen = "landing" | "scan" | "result";

export default function PocSqrPage() {
  const { isDebug, addLog, qrSizeRange, setQRSizeRange } = useDebug();
  const [load, setLoad] = useState<{ kind: "loading" } | { kind: "ready"; code: PocGeneratedCode } | { kind: "failed" }>({ kind: "loading" });
  const [screen, setScreen] = useState<Screen>("landing");
  const [verifying, setVerifying] = useState(false);
  const [slowNetwork, setSlowNetwork] = useState(false);
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [sheetCount, setSheetCount] = useState(20);

  useEffect(() => {
    let cancelled = false;
    generatePocCode()
      .then((code) => {
        if (!cancelled) setLoad({ kind: "ready", code });
      })
      .catch(() => {
        if (!cancelled) setLoad({ kind: "failed" });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const onComplete = async (summary: ScanSummary) => {
    if (load.kind !== "ready") return;
    setVerifying(true);
    setSlowNetwork(false);
    const slowTimer = setTimeout(() => setSlowNetwork(true), SLOW_NETWORK_MS);
    try {
      // Authenticate against whichever code the camera actually saw -- not necessarily this
      // device's own generated code (the point is scanning a code shown on another device).
      const scannedId = pocIdFromText(summary.identifier);
      if (!scannedId) throw new Error(`couldn't read a PoC code ID from "${summary.identifier}"`);
      const bit_stream = summary.frames.map((f) => f.bits ?? "");
      const black_mask = summary.frames.map((f) => f.mask ?? "");
      const bad = bit_stream.findIndex((b, i) => !b || !black_mask[i] || black_mask[i].length !== b.length);
      if (bad >= 0) throw new Error(`frame ${bad} has no usable bits/mask`);
      addLog(`[SQR-PoC] ${bit_stream.length} frame(s) captured, sending to ${scannedId}`);
      const res = await authenticatePoc(scannedId, bit_stream, black_mask);
      setVerdict(res.auth_result);
    } catch (e) {
      addLog(`[SQR-PoC] auth failed: ${e instanceof Error ? e.message : String(e)}`);
      setVerdict(e instanceof PocApiError && e.status === null ? "network_error" : "error");
    } finally {
      clearTimeout(slowTimer);
      setVerifying(false);
      setSlowNetwork(false);
      setScreen("result");
    }
  };

  const scanner = useWatermarkScanner({
    maxAttempts: Infinity,
    technicalOverlay: isDebug,
    maxBerFrames: FRAMES,
    onComplete: (s) => void onComplete(s),
    sizeRange: isDebug ? qrSizeRange : undefined,
    centerZoneFraction: CENTER_ZONE_FRACTION,
    progressOverlay: true,
    htmlGuide: true,
    onLog: isDebug ? (msg) => addLog(`[SQR-PoC] ${msg}`) : undefined,
  });

  const startScan = () => {
    if (load.kind !== "ready") return;
    setVerdict(null);
    setScreen("scan");
    setQRSizeRange({ min: DETECT_MIN_SIZE, ideal: DETECT_IDEAL_SIZE, max: DETECT_MAX_SIZE });
    scanner.start({
      identifier: "",
      thresholdPct: -1, // nothing is scored on the phone -- the server holds the private key
      gridSize: null,
      wqr: { gridSizes: [GRID_SIZE], pairs: COEFF_PAIRS },
      identifierFromText: (text) => text,
      lockedMismatchText: "Different QR code in view — scan one code at a time",
      checkText: (text) => (pocIdFromText(text) ? null : "Not a SQR v2 PoC demo code"),
    });
  };

  if (load.kind === "loading") return <LoadingScreen />;
  if (load.kind === "failed") return <LoadFailedScreen />;

  return (
    <SecurePageShell company={null} logoOk={false}>
      {screen === "landing" ? (
        <div className="p-4 flex flex-col items-center gap-4">
          <p className="text-h2 font-bold text-black text-center">SQR v2 PoC — demo code {load.code.fingerprint_id}</p>
          <p className="text-body text-black text-center">
            Point a second device&apos;s camera at this code. Raw bits go to the standalone PoC backend, which scores them with a
            private, server-only key — nothing is computed locally.
          </p>
          {/* eslint-disable-next-line @next/next/no-img-element -- generated PNG from the PoC backend, not a static asset */}
          <img
            src={`data:image/png;base64,${load.code.png_base64}`}
            alt="Generated SQR v2 PoC code"
            className="w-64 h-64 object-contain border border-gray-200"
          />
          <button onClick={startScan} className="py-3 px-8 bg-black text-white text-btn font-medium rounded-full min-w-[200px]">
            Scan with this device
          </button>
          <div className="w-full max-w-xs border-t border-gray-200 pt-4 mt-2 flex flex-col items-center gap-2">
            <p className="text-caption text-black text-center">Print test sheet — N live codes at true 12.53mm/600 DPI size</p>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={1}
                max={60}
                value={sheetCount}
                onChange={(e) => setSheetCount(Math.max(1, Math.min(60, Number(e.target.value) || 1)))}
                className="w-16 border border-gray-300 rounded px-2 py-1 text-center text-body"
              />
              <a
                href={`${POC_API_BASE}/sheet?count=${sheetCount}`}
                target="_blank"
                rel="noopener noreferrer"
                className="py-2 px-4 bg-black text-white text-btn font-medium rounded-full"
              >
                Download PDF
              </a>
            </div>
          </div>
        </div>
      ) : screen === "result" && verdict ? (
        <SecureResult
          ui={COMMON_RESULT_UI[verdict === "continue" ? "error" : verdict]}
          product={null}
          referenceId={null}
          onScanAgain={startScan}
        />
      ) : (
        <SecureScanView scanner={scanner} instruction={"Fit the demo code in the frame\nand hold steady"} locationDenied={false} verifying={verifying} slowNetwork={slowNetwork} onRetry={startScan} />
      )}
    </SecurePageShell>
  );
}
