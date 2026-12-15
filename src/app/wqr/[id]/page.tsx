"use client";

// Watermarked QR (WQR) — signature landing + Scan & Verify. Spec:
// WQR_API_Reference.md; screens shared with /sqr and /sdm (SecureScanUI).
//
//   /wqr/<signature-ID> -> Signature Details API (grid sizes, coeff pairs,
//   company) -> landing -> "Scan QR Code" -> camera + location -> each frame:
//   read the QR, align it, read the watermark into a bit string (one bit per
//   8x8 block at (grid*8) px, grid = the code's own module count) plus the code's
//   black-module mask -> scored here against the signature's seed (like SQR):
//   wError = % of black modules whose bit differs from mulberry32(djb2(seed)).
//   The scan stops on the first frame at or below the threshold, or after 40
//   frames, then ONE Authenticate request with every frame -> result card.
//   The server scores the frames again and gives the verdict.
import React, { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useDebug } from "@/lib/debug-context";
import { useLocationManager } from "@/hooks/useLocationManager";
import { checkLocationPermission } from "@/utils/location";
import { DETECT_IDEAL_SIZE, DETECT_MAX_SIZE, DETECT_MIN_SIZE, seedToBits } from "@/lib/watermark-scan/core";
import { useWatermarkScanner, type FrameRecord, type ScanSummary } from "@/lib/watermark-scan/useWatermarkScanner";
import { getWqrSignature, postWqrAuth, WqrApiError, WqrGoneError, type WqrAuthResult, type WqrSignature } from "@/lib/wqr-api";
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

const FRAMES = 40; // like SQR: stop on the first frame within the threshold, else after 40
const MAX_QR_TEXT = 255; // server limit; longer text is left out (exact-match is useless truncated)

type Verdict = WqrAuthResult | "error" | "network_error" | "signature_inactive";
type Load =
  | { kind: "loading" }
  | { kind: "ready"; sig: WqrSignature; logoOk: boolean }
  | { kind: "not_found" }
  | { kind: "gone" }
  | { kind: "failed" };
type Screen = "landing" | "scan" | "result";

const RESULT_UI: Record<Verdict, ResultUi> = {
  ...COMMON_RESULT_UI,
  companyMismatch: { icon: "/Result Error.png", title: "Code Not Recognised", body: "This code doesn't belong to this brand" },
  signature_inactive: { icon: "/Result Error.png", title: "Brand Code No Longer Active", body: "This brand's codes can't be verified anymore" },
};

export default function WqrPage() {
  const params = useParams();
  const signatureId = String(params.id ?? "");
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

  const sig = load.kind === "ready" ? load.sig : null;

  // One scan: the phone's wError per frame (index = frame number), and whether this scan was already sent.
  const scanRef = useRef<{ wErrors: number[]; sent: boolean } | null>(null);
  const refBits = useRef(new Map<string, number[]>());

  /** % of black modules whose bit differs from the seed's reference bits (the server's wError). NaN without a seed. */
  const wErrorOf = (f: FrameRecord): number => {
    if (!sig?.seed || !f.bits || !f.mask) return NaN;
    const key = `${sig.seed}:${f.bits.length}`;
    let ref = refBits.current.get(key);
    if (!ref) {
      ref = seedToBits(sig.seed, f.bits.length, "djb2");
      refBits.current.set(key, ref);
    }
    let black = 0;
    let wrong = 0;
    for (let k = 0; k < f.bits.length; k++) {
      if (f.mask.charCodeAt(k) !== 49) continue; // "1" = black module
      black++;
      if (f.bits.charCodeAt(k) - 48 !== ref[k]) wrong++;
    }
    return black ? (100 * wrong) / black : NaN;
  };

  const onFrame = (frame: FrameRecord, index: number) => {
    const scan = scanRef.current;
    if (!scan || scan.sent || !sig) return;
    const w = wErrorOf(frame);
    scan.wErrors[index] = w;
    if (isDebug) addLog(`[WQR] frame ${index + 1}: wError ${Number.isFinite(w) ? w.toFixed(2) : "n/a"}% (threshold ${sig.threshold}%)`);
    if (Number.isFinite(w) && w <= sig.threshold) scanner.finishNow(); // first frame within threshold: stop and send
  };

  const onComplete = async (summary: ScanSummary) => {
    const scan = scanRef.current;
    if (!sig || !scan || scan.sent) return;
    scan.sent = true;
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
      // Black-modules-only scoring needs a mask per frame (same length as its bits, at least one black module).
      const black_mask = summary.frames.map((f) => f.mask ?? "");
      const badMask = black_mask.findIndex((m, i) => m.length !== bit_stream[i].length || !m.includes("1"));
      if (badMask >= 0) throw new Error(`frame ${badMask} has no usable black mask`);
      const loc = await location.ensure(addLog);
      const text = summary.identifier;
      const res = await postWqrAuth({
        signature_id: signatureId,
        bit_stream,
        black_mask,
        qr_text: text.length <= MAX_QR_TEXT ? text : undefined,
        frame_details: summary.frames.map((f, i) => {
          const w = scan.wErrors[i];
          return {
            frame: i,
            timestamp: f.timestamp,
            rho: Number(f.rho.toFixed(3)),
            qr_version: f.version,
            ...(f.avgAbsDiff !== undefined ? { avgAbsDiff: f.avgAbsDiff } : {}),
            ...(Number.isFinite(w) ? { appWError: Number(w.toFixed(2)) } : {}), // the phone's own score, to compare with the server's wError
          };
        }),
        latitude: loc?.latitude ?? null,
        longitude: loc?.longitude ?? null,
      });
      const best = Math.min(...scan.wErrors.filter(Number.isFinite));
      addLog(`[WQR] ${summary.frames.length} frame(s), best app wError ${Number.isFinite(best) ? best.toFixed(2) : "n/a"}% -> ${res.result} (ref ${res.referenceId ?? "none"})`);
      setVerdict(res.result === "continue" ? "error" : res.result);
      setReferenceId(res.referenceId);
    } catch (e) {
      addLog(`[WQR] auth failed: ${e instanceof Error ? e.message : String(e)}`);
      setVerdict(e instanceof WqrGoneError ? "signature_inactive" : e instanceof WqrApiError && e.status === null ? "network_error" : "error");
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
    maxBerFrames: FRAMES,
    onFrame,
    onComplete: (summary) => void onComplete(summary),
    sizeRange: isDebug ? qrSizeRange : undefined,
    centerZoneFraction: CENTER_ZONE_FRACTION,
    progressOverlay: true,
    htmlGuide: true,
    onLog: isDebug ? (msg) => addLog(`[WQR] ${msg}`) : undefined,
  });

  useEffect(() => {
    if (!signatureId || signatureId.length > 64) {
      setLoad({ kind: "not_found" });
      return;
    }
    let cancelled = false;
    getWqrSignature(signatureId)
      .then(async (s) => {
        // Keep the spinner until the logo is ready (or known broken), so the header never changes after it first appears.
        const logoOk = s.company?.logo ? await preloadImage(s.company.logo) : false;
        if (!cancelled) setLoad({ kind: "ready", sig: s, logoOk });
      })
      .catch((e) => {
        if (cancelled) return;
        setLoad(e instanceof WqrGoneError ? { kind: "gone" } : e instanceof WqrApiError && e.status === 404 ? { kind: "not_found" } : { kind: "failed" });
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
    setReferenceId(null);
    setLocationDenied(false);
    setVerifying(false);
    scanRef.current = { wErrors: [], sent: false };
    if (!sig.seed) addLog("[WQR] no seed from the server: scanning all 40 frames, the server decides");
    setScreen("scan");
    setQRSizeRange({ min: DETECT_MIN_SIZE, ideal: DETECT_IDEAL_SIZE, max: DETECT_MAX_SIZE });
    location.prefetch(addLog);
    scanner.start({
      identifier: "",
      thresholdPct: -1, // nothing is scored on the phone
      gridSize: null,
      wqr: { gridSizes: sig.gridSizes, pairs: sig.coeffPairs },
      // Lock to the first QR in view; a different code appearing mid-scan would poison the bit stream.
      identifierFromText: (text) => text,
      lockedMismatchText: "Different QR code in view — scan one code at a time",
    });
    checkLocationPermission().then((ok) => {
      if (!ok) {
        scanRef.current = null;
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
  if (sig?.status === "Calibration" && verdict && verdict !== "error" && verdict !== "network_error" && verdict !== "recorded") notes.push("Test signature (calibration) — this result is for testing only.");

  return (
    <SecurePageShell company={company} logoOk={logoOk}>
      {load.kind === "not_found" ? (
        <StatusBanner title="Signature Not Found" body="We didn't find any watermark signature for this link. Please check the URL again." />
      ) : load.kind === "gone" ? (
        <StatusBanner title="Signature No Longer Active" body="This brand's watermarked codes can't be verified anymore." />
      ) : screen === "landing" ? (
        <SecureLanding
          icon="/Landing-Page-Mock-Fingerprint.png"
          subtitle="Scan the QR Code and verify product authenticity in seconds"
          cta="Scan QR Code"
          onScan={startScan}
        />
      ) : screen === "result" && verdict ? (
        <SecureResult
          ui={RESULT_UI[verdict]}
          product={null}
          notes={notes}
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
