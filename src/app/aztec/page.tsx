"use client";

// Aztec marker — Scan & Verify. Same flow and screens as /sqr, /wdm (components/SecureScanUI); spec: Aztec_Backend_Spec.md.
//
//   /aztec -> landing -> "Scan Aztec Marker" -> camera + location -> the scanner finds the marker and reads its
//   payload, which IS the fingerprint ID -> Details API (threshold, coefficient pair, status, company, product)
//   -> each frame is aligned and scored (BER against the bits derived from the ID) until one is within the
//   threshold or 20 frames are read -> Authentication API with the BER stream -> result card.
//
// Unlike /sqr there is no ID in the URL (the marker can't hold one), so the Details call happens after the marker
// is read, and the company header appears then. The scan engine is decode/AztecDecoder.tsx in production mode.
import React, { useEffect, useRef, useState } from "react";
import { LoaderCircle } from "lucide-react";
import { useDebug } from "@/lib/debug-context";
import { useLocationManager } from "@/hooks/useLocationManager";
import { checkLocationPermission } from "@/utils/location";
import { AztecApiError, getAztecDetails, postAztecAuth, type AztecAuthResult, type AztecDetails } from "@/lib/aztec-api";
import { AztecDecoder, type AztecScanHooks } from "./decode/AztecDecoder";
import {
  COMMON_RESULT_UI,
  preloadImage,
  SecureLanding,
  SecurePageShell,
  SecureResult,
  SLOW_NETWORK_MS,
  StatusBanner,
  type ResultUi,
  type SecureCompany,
} from "@/components/SecureScanUI";

type Verdict = AztecAuthResult | "error" | "network_error" | "no_read";
type Screen = "landing" | "scan" | "verifying" | "result" | "refused";

const RESULT_UI: Record<Verdict, ResultUi> = {
  ...COMMON_RESULT_UI,
  no_read: { icon: "/Result Error.png", title: "Marker Not Read", body: "Keep the marker steady inside the green box and scan again" },
};

const REFUSED: Record<"not_found" | "Inactive" | "Expired", { title: string; body: string }> = {
  not_found: { title: "Marker Not Found", body: "We didn't find this marker. Please check that you are scanning a Witomark Aztec marker." },
  Inactive: { title: "Marker Inactive", body: "The marker you scanned is not active and cannot be processed." },
  Expired: { title: "Marker Expired", body: "The marker you scanned is no longer valid and cannot be processed." },
};

export default function AztecPage() {
  const { addLog } = useDebug();
  const location = useLocationManager();

  const [screen, setScreen] = useState<Screen>("landing");
  const [scanKey, setScanKey] = useState(0); // a new key = a fresh scanner (camera, workers, state)
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [referenceId, setReferenceId] = useState<string | null>(null);
  const [refused, setRefused] = useState<keyof typeof REFUSED | null>(null);
  const [brand, setBrand] = useState<{ company: SecureCompany | null; logoOk: boolean }>({ company: null, logoOk: false });
  const [product, setProduct] = useState<AztecDetails["product"]>(null);
  const [calibration, setCalibration] = useState(false);
  const [locationDenied, setLocationDenied] = useState(false);
  const [cameraProblem, setCameraProblem] = useState<null | "denied" | "unsupported" | "failed">(null);
  const [slowNetwork, setSlowNetwork] = useState(false);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const detailsRef = useRef<AztecDetails | null>(null);

  useEffect(() => () => { if (slowTimer.current) clearTimeout(slowTimer.current); }, []);

  const startScan = () => {
    detailsRef.current = null;
    setVerdict(null);
    setReferenceId(null);
    setRefused(null);
    setProduct(null);
    setCalibration(false);
    setBrand({ company: null, logoOk: false });
    setLocationDenied(false);
    setCameraProblem(null);
    setScanKey((k) => k + 1);
    setScreen("scan");
    // Camera starts immediately; location is fetched in parallel and awaited only when the result is sent.
    location.prefetch(addLog);
    checkLocationPermission().then((ok) => {
      if (!ok) setLocationDenied(true);
    });
  };

  const finish = (v: Verdict, ref: string | null = null) => {
    setVerdict(v);
    setReferenceId(ref);
    setScreen("result");
  };

  const hooks: AztecScanHooks = {
    // The marker's payload is the fingerprint ID: look it up before any frame is scored.
    resolveMarker: async (id) => {
      let d: AztecDetails;
      try {
        d = await getAztecDetails(id);
      } catch (e) {
        addLog(`[Aztec] details failed: ${e instanceof Error ? e.message : String(e)}`);
        if (e instanceof AztecApiError && e.status === 404) { setRefused("not_found"); setScreen("refused"); }
        else finish(e instanceof AztecApiError && e.status === null ? "network_error" : "error");
        return null;
      }
      detailsRef.current = d;
      setProduct(d.product);
      setCalibration(d.status === "Calibration");
      // The header switches to the company once its logo is ready (or known broken); scoring does not wait for it.
      const company = d.company;
      void (company?.logo ? preloadImage(company.logo) : Promise.resolve(false)).then((logoOk) => setBrand({ company, logoOk }));
      if (d.status === "Inactive" || d.status === "Expired") {
        setRefused(d.status);
        setScreen("refused");
        return null;
      }
      addLog(`[Aztec] ${id}: ${d.status}, threshold ${d.threshold}%, pair (${d.pair[0].join(",")})/(${d.pair[1].join(",")})`);
      return { pair: d.pair, threshold: d.threshold };
    },

    onComplete: async ({ id, frames }) => {
      const d = detailsRef.current;
      setScreen("verifying");
      setSlowNetwork(false);
      slowTimer.current = setTimeout(() => setSlowNetwork(true), SLOW_NETWORK_MS);
      try {
        const loc = await location.ensure(addLog);
        const errors = frames.map((f) => Number(f.ber.toFixed(2)));
        const res = await postAztecAuth({
          aztec_id: id,
          error_stream: errors,
          frame_details: frames.map((f, i) => ({ wError: errors[i], rho: Number((f.rho ?? 0).toFixed(3)), ms: Math.round(f.ms) })),
          wErrorThreshold: d?.threshold ?? 0,
          bestWError: Math.min(...errors),
          latitude: loc?.latitude ?? null,
          longitude: loc?.longitude ?? null,
        });
        addLog(`[Aztec] ${frames.length} frame(s), best ${Math.min(...errors)}% -> ${res.result}`);
        finish(res.result, res.referenceId);
      } catch (e) {
        addLog(`[Aztec] auth failed: ${e instanceof Error ? e.message : String(e)}`);
        finish(e instanceof AztecApiError && e.status === null ? "network_error" : "error");
      } finally {
        if (slowTimer.current) clearTimeout(slowTimer.current);
        setSlowNetwork(false);
      }
    },

    onAbort: (reason, detail) => {
      if (reason === "cancel") { setScreen("landing"); return; }
      if (reason === "no_frames") { finish("no_read"); return; }
      addLog(`[Aztec] camera: ${detail ?? ""}`);
      setCameraProblem(detail === "unsupported" ? "unsupported" : /NotAllowed|Permission/i.test(detail ?? "") ? "denied" : "failed");
    },
  };

  const notes: string[] = [];
  if (calibration && (verdict === "genuine" || verdict === "counterfeit" || verdict === "blurred")) notes.push("Test marker (calibration) — this result is for testing only.");

  let body: React.ReactNode;
  if (screen === "landing") {
    body = (
      <SecureLanding
        icon="/Landing-Page-Mock-Fingerprint.png"
        subtitle="Scan the Aztec marker and verify product authenticity in seconds"
        cta="Scan Aztec Marker"
        onScan={startScan}
      />
    );
  } else if (screen === "refused" && refused) {
    body = (
      <>
        <StatusBanner title={REFUSED[refused].title} body={REFUSED[refused].body} />
        <div className="p-4 text-center">
          <button onClick={startScan} className="px-[3rem] py-[0.9rem] bg-black text-white rounded-full text-btn font-medium">
            Scan Again
          </button>
        </div>
      </>
    );
  } else if (screen === "result" && verdict) {
    body = (
      <SecureResult
        ui={RESULT_UI[verdict]}
        product={verdict === "genuine" ? product : null}
        referenceId={referenceId}
        notes={notes}
        onScanAgain={startScan}
      />
    );
  } else if (screen === "verifying") {
    body = (
      <div className="p-4">
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl bg-[#f2f2f2] border border-[#b7b7b7] py-16">
          <LoaderCircle className="w-10 h-10 animate-spin text-black" strokeWidth={1.5} />
          <p className="text-h2 font-bold text-black text-center leading-tight">
            Verifying <br /> Fingerprint...
          </p>
          {slowNetwork && (
            <span className="px-3 py-1 rounded bg-[#f9e4e4] border border-[#f1c4c4] text-ref font-medium text-[#7a1f1f]">Slow internet connection</span>
          )}
        </div>
      </div>
    );
  } else if (locationDenied || cameraProblem) {
    body = (
      <div className="p-4 flex flex-col gap-4">
        <div className="rounded-2xl bg-[#f2f2f2] border border-[#b7b7b7] px-5 py-8 flex flex-col gap-6">
          {cameraProblem === "unsupported" ? (
            <div>
              <p className="font-bold text-h2 text-black">Device not supported</p>
              <p className="text-body text-black mt-1">This device&apos;s camera is not compatible with scanning. Please try a different device.</p>
            </div>
          ) : (
            <>
              {cameraProblem && (
                <p className="text-body text-black leading-snug">
                  {cameraProblem === "denied"
                    ? "Camera access required. Please allow camera access in your browser or device settings, then tap 'Retry'"
                    : "Unable to start the camera. Make sure no other app is using it, then tap 'Retry'"}
                </p>
              )}
              {locationDenied && (
                <p className="text-body text-black leading-snug">
                  Location access required. Please allow location access in your browser or device settings, then tap &apos;Retry&apos;
                </p>
              )}
            </>
          )}
        </div>
        {cameraProblem !== "unsupported" && (
          <div className="text-center">
            <button onClick={startScan} className="px-8 py-3 bg-black text-white rounded-full text-btn font-medium">
              Retry
            </button>
          </div>
        )}
      </div>
    );
  } else {
    body = <AztecDecoder key={scanKey} hooks={hooks} />;
  }

  return (
    <SecurePageShell company={brand.company} logoOk={brand.logoOk}>
      {body}
    </SecurePageShell>
  );
}
