"use client";

// Watermarked QR (WQR) — signature landing + Scan & Verify. Spec:
// WQR_API_Reference.md; screens shared with /sqr and /sdm (SecureScanUI).
//
//   /wqr/<signature-ID> -> Signature Details API (grid sizes, coeff pairs,
//   company) -> landing -> "Scan QR Code" -> camera + location -> each frame:
//   read the QR, align it, read the watermark into a bit string (one bit per
//   8x8 block at (grid*8) px, grid = the code's own module count) plus the code's
//   black-module mask -> Authenticate API in small groups while the camera runs
//   (WQR_Grouped_Scan_Frontend.md): one scan_id per scan, final=false per group;
//   'genuine' stops the scan at once, 'continue' keeps going. After 20 frames
//   (or 10 s after the first) the rest goes with final=true and the server
//   judges every frame of the scan -> result card.
//
// The watermark is in the black modules only (WQR_Frontend_Integration.md). The
// pattern stays on the server, which scores each frame over the black modules
// the phone reports: nothing is decided here.
import React, { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { useDebug } from "@/lib/debug-context";
import { useLocationManager } from "@/hooks/useLocationManager";
import { checkLocationPermission } from "@/utils/location";
import { DETECT_IDEAL_SIZE, DETECT_MAX_SIZE, DETECT_MIN_SIZE } from "@/lib/watermark-scan/core";
import { useWatermarkScanner, type FrameRecord } from "@/lib/watermark-scan/useWatermarkScanner";
import { getWqrSignature, postWqrAuth, WqrApiError, WqrGoneError, type WqrAuthResponse, type WqrAuthResult, type WqrSignature } from "@/lib/wqr-api";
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

const FRAMES = 20; // most frames in one scan; the server may stop it sooner with 'genuine'
const MAX_SCAN_MS = 10_000; // after the first frame: close the scan rather than wait for all 20
// Like SQR: each frame goes to the server as soon as it is read, so the scan stops on the first good one.
// One request at a time; frames read while one is in flight go together in the next.
const GROUP = 1;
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

  // One grouped scan. A new scan (or a stopped one) gets a new object, so late answers for an old scan are ignored.
  type Run = { id: string; frames: FrameRecord[]; text: string; sent: number; busy: boolean; ended: boolean; done: boolean };
  const runRef = useRef<Run | null>(null);

  const newScanId = () =>
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

  /** Bits, mask and details for frames [from, to) of the run — checked here so a bad frame fails loudly, not as a silent 400. */
  const body = (run: Run, from: number, to: number, final: boolean) => {
    if (!sig) throw new Error("no signature");
    const frames = run.frames.slice(from, to);
    const bit_stream = frames.map((f) => f.bits ?? "");
    const want = run.frames[0]?.bits?.length ?? 0;
    const bad = bit_stream.findIndex((b) => b.length !== want || /[^01]/.test(b));
    if (bad >= 0) throw new Error(`frame ${from + bad} has ${bit_stream[bad].length} bits, expected ${want}`);
    if (!sig.gridSizes.some((g) => g * g === want)) throw new Error(`${want} bits is not a supported grid (${sig.gridSizes.join("/")})`);
    const black_mask = frames.map((f) => f.mask ?? "");
    const badMask = black_mask.findIndex((m, i) => m.length !== bit_stream[i].length || !m.includes("1"));
    if (badMask >= 0) throw new Error(`frame ${from + badMask} has no usable black mask`);
    const loc = location.current();
    return {
      signature_id: signatureId,
      scan_id: run.id,
      final,
      bit_stream,
      black_mask,
      qr_text: run.text && run.text.length <= MAX_QR_TEXT ? run.text : undefined,
      frame_details: frames.map((f, i) => ({
        frame: from + i,
        timestamp: f.timestamp,
        rho: Number(f.rho.toFixed(3)),
        qr_version: f.version,
        ...(f.avgAbsDiff !== undefined ? { avgAbsDiff: f.avgAbsDiff } : {}),
      })),
      // Left out until known: the server keeps the first location it gets for the scan.
      ...(loc ? { latitude: loc.latitude, longitude: loc.longitude } : {}),
    };
  };

  const showResult = (run: Run, v: Verdict, ref: string | null) => {
    if (runRef.current !== run || run.done) return;
    run.done = true;
    scanner.stop();
    if (slowTimer.current) clearTimeout(slowTimer.current);
    setVerifying(false);
    setSlowNetwork(false);
    setVerdict(v);
    setReferenceId(ref);
    setScreen("result");
  };

  const failVerdict = (e: unknown): Verdict =>
    e instanceof WqrGoneError ? "signature_inactive" : e instanceof WqrApiError && e.status === null ? "network_error" : "error";

  /** Send the next mid-scan group if there is one and nothing is in flight; close the scan once it has ended. */
  const pump = async (run: Run) => {
    if (run.busy || run.done || runRef.current !== run) return;
    if (run.ended) return void closeScan(run);
    const to = Math.min(run.frames.length, run.sent + 100);
    if (to - run.sent < GROUP) return;
    const from = run.sent;
    run.busy = true;
    let res: WqrAuthResponse | null = null;
    try {
      res = await postWqrAuth(body(run, from, to, false));
      run.sent = to;
      addLog(`[WQR] group ${from}-${to - 1} -> ${res.result}${res.referenceId ? ` (ref ${res.referenceId})` : ""}`);
    } catch (e) {
      addLog(`[WQR] group ${from}-${to - 1} failed: ${e instanceof Error ? e.message : String(e)}`);
      // A dropped connection mid-scan: keep the frames and try them again with the next new frame, or in the closing
      // request if the scan has ended meanwhile (not straight away, which would spin while offline).
      if (!(e instanceof WqrApiError && e.status === null)) return showResult(run, failVerdict(e), null);
    } finally {
      run.busy = false;
    }
    if (!res) {
      if (run.ended) void pump(run);
      return;
    }
    // Anything but 'continue' is a verdict (genuine / companyMismatch now, or the same answer for a scan that already ended).
    if (res.result !== "continue") return showResult(run, res.result, res.referenceId);
    void pump(run);
  };

  /** The scan ran out (20 frames or the time cap): send what is left with final=true and show the server's verdict. */
  const closeScan = async (run: Run) => {
    if (run.busy || run.done || runRef.current !== run) return;
    run.busy = true;
    setVerifying(true);
    setSlowNetwork(false);
    slowTimer.current = setTimeout(() => setSlowNetwork(true), SLOW_NETWORK_MS);
    try {
      await location.ensure(addLog); // last chance to attach a location to the record
      // The closing request needs a frame: if every frame is already sent, resend the last one (adds one frame to the judgement).
      const from = run.sent < run.frames.length ? run.sent : run.frames.length - 1;
      const to = Math.min(run.frames.length, from + 100);
      const res = await postWqrAuth(body(run, from, to, true));
      run.sent = to;
      addLog(`[WQR] closing group ${from}-${to - 1} (${run.frames.length} frame(s) in all) -> ${res.result} (ref ${res.referenceId ?? "none"})`);
      showResult(run, res.result === "continue" ? "error" : res.result, res.referenceId);
    } catch (e) {
      addLog(`[WQR] auth failed: ${e instanceof Error ? e.message : String(e)}`);
      showResult(run, failVerdict(e), null);
    } finally {
      run.busy = false;
    }
  };

  const onFrame = (frame: FrameRecord, _index: number, text: string) => {
    const run = runRef.current;
    if (!run || run.done || run.ended) return;
    run.frames.push(frame);
    if (!run.text) run.text = text;
    void pump(run);
  };

  const onScanEnd = () => {
    const run = runRef.current;
    if (!run || run.done) return;
    run.ended = true;
    setVerifying(true);
    void pump(run); // closes now, or as soon as the group in flight answers 'continue'
  };

  const scanner = useWatermarkScanner({
    maxAttempts: Infinity,
    technicalOverlay: isDebug,
    maxBerFrames: FRAMES,
    onFrame,
    onComplete: onScanEnd,
    sizeRange: isDebug ? qrSizeRange : undefined,
    centerZoneFraction: CENTER_ZONE_FRACTION,
    progressOverlay: true,
    htmlGuide: true,
    onLog: isDebug ? (msg) => addLog(`[WQR] ${msg}`) : undefined,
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
    runRef.current = { id: newScanId(), frames: [], text: "", sent: 0, busy: false, ended: false, done: false };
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
        runRef.current = null;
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
