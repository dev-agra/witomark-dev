"use client";

/* eslint-disable @typescript-eslint/no-explicit-any */
import { useState, useRef, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { baseURL } from "@/utils/constants";

const SAVED_IDS_KEY = "cm_saved_ids";
const MAX_SAVED = 10;

const loadSavedIds = (): string[] => {
  try {
    return JSON.parse(localStorage.getItem(SAVED_IDS_KEY) || "[]");
  } catch {
    return [];
  }
};

const saveId = (fullId: string) => {
  try {
    const existing = loadSavedIds();
    const updated = [fullId, ...existing.filter((x) => x !== fullId)].slice(0, MAX_SAVED);
    localStorage.setItem(SAVED_IDS_KEY, JSON.stringify(updated));
  } catch {}
};

export default function CMInputPage() {
  const router = useRouter();

  const [savedIds, setSavedIds] = useState<string[]>([]);
  const [selected, setSelected] = useState("enter_manually");
  const [manualInput, setManualInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  // QR scanner overlay
  const [showQRScan, setShowQRScan] = useState(false);
  const qrVideoRef = useRef<HTMLVideoElement>(null);
  const qrScannerRef = useRef<any>(null);

  // Camera permission
  const [cameraAllowed, setCameraAllowed] = useState<boolean | null>(null);
  const [cameraPrompted, setCameraPrompted] = useState(false);

  useEffect(() => {
    setSavedIds(loadSavedIds());

    // Request camera permission upfront so the scanner page starts instantly
    navigator.mediaDevices
      .getUserMedia({ video: true })
      .then((stream) => {
        stream.getTracks().forEach((t) => t.stop());
        setCameraAllowed(true);
      })
      .catch(() => setCameraAllowed(false));
    setCameraPrompted(true);
  }, []);

  const getFingerprintId = () =>
    selected === "enter_manually" ? manualInput.trim() : selected;

  const parseFullId = (fullId: string): { fingerprintId: string; letter: string } | null => {
    const parts = fullId.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
    const letter = parts[1].toLowerCase();
    if (!/^[a-t]$/.test(letter)) return null;
    return { fingerprintId: parts[0], letter };
  };

  const handleStart = async () => {
    const fullId = getFingerprintId();
    if (!fullId) {
      setError("Please enter a Fingerprint ID.");
      return;
    }

    const parsed = parseFullId(fullId);
    if (!parsed) {
      setError("Invalid format. Expected: XXXXXXXX/[a-t]");
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const res = await fetch(
        `${baseURL}/fingerprints/authenticate-cm-fingerprint/${parsed.fingerprintId}/`,
      );
      const data = await res.json();
      const status: string = data.status ?? "";

      if (!res.ok || status === "Invalid" || status === "invalid") {
        setError("Invalid Fingerprint ID. Check ID again.");
        return;
      }
      if (status.toLowerCase() === "expired") {
        setError("Fingerprint expired. Try another ID.");
        return;
      }
      if (status.toLowerCase() === "archived") {
        setError("Fingerprint archived. Try another ID.");
        return;
      }

      saveId(fullId);
      router.push(`/cm/${parsed.fingerprintId}/${parsed.letter}`);
    } catch {
      setError("Network error. Check your connection and try again.");
    } finally {
      setLoading(false);
    }
  };

  // ── QR scanner ──────────────────────────────────────────────────────────────

  const openQRScanner = useCallback(async () => {
    setShowQRScan(true);
  }, []);

  const closeQRScanner = useCallback(() => {
    if (qrScannerRef.current) {
      qrScannerRef.current.stop();
      qrScannerRef.current.destroy();
      qrScannerRef.current = null;
    }
    setShowQRScan(false);
  }, []);

  useEffect(() => {
    if (!showQRScan || !qrVideoRef.current) return;

    let destroyed = false;
    (async () => {
      const QrScanner = (await import("qr-scanner")).default;
      if (destroyed || !qrVideoRef.current) return;

      const scanner = new QrScanner(
        qrVideoRef.current,
        (result) => {
          // QR data might be a URL like https://witomark.com/XXXXXXXX/d
          // or just the raw ID like XXXXXXXX/d
          let raw = result.data;
          try {
            const url = new URL(raw);
            const parts = url.pathname.split("/").filter(Boolean);
            // Expect /XXXXXXXX/d or /cm/XXXXXXXX/d
            const idx = parts[0] === "cm" ? 1 : 0;
            raw = `${parts[idx]}/${parts[idx + 1]}`;
          } catch {
            // Not a URL — use raw
          }
          setManualInput(raw);
          setSelected("enter_manually");
          closeQRScanner();
        },
        {
          preferredCamera: "environment",
          highlightScanRegion: true,
          highlightCodeOutline: true,
        },
      );
      qrScannerRef.current = scanner;
      scanner.start().catch(() => closeQRScanner());
    })();

    return () => {
      destroyed = true;
      if (qrScannerRef.current) {
        qrScannerRef.current.stop();
        qrScannerRef.current.destroy();
        qrScannerRef.current = null;
      }
    };
  }, [showQRScan, closeQRScanner]);

  // ── Render ──────────────────────────────────────────────────────────────────

  return (
    <div className="min-h-screen bg-white flex flex-col">
      {/* Header */}
      <div className="flex items-center justify-center gap-2 pt-6 pb-2 px-4">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/appicon-square.png" alt="icon" className="w-8 h-8" />
        <h1 className="text-xl font-bold text-gray-900">Fasiculus F-Code (CM)</h1>
      </div>

      {/* Hero image */}
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src="/hero-image.jpg"
        alt="Scanning fingerprint"
        className="w-full object-cover"
        style={{ maxHeight: 220 }}
      />

      {/* Form */}
      <div className="flex flex-col gap-5 px-5 pt-6 flex-1">
        {/* Dropdown */}
        <div>
          <p className="text-base font-semibold text-gray-900 mb-2">Select Fingerprint ID</p>
          <div className="relative">
            <select
              value={selected}
              onChange={(e) => {
                setSelected(e.target.value);
                setError(null);
              }}
              className="w-full appearance-none bg-white border border-gray-300 rounded-2xl px-4 py-4 text-gray-900 text-base pr-10 focus:outline-none focus:ring-2 focus:ring-amber-500"
            >
              {savedIds.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
              <option value="enter_manually">Enter manually</option>
            </select>
            <div className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-gray-500">
              ▼
            </div>
          </div>
        </div>

        {/* Manual input (shown when "Enter manually" selected) */}
        {selected === "enter_manually" && (
          <div>
            <p className="text-base font-semibold text-gray-900 mb-2">Enter Fingerprint ID</p>
            <div className="flex items-center border border-gray-300 rounded-2xl px-4 py-4 gap-3 bg-white focus-within:ring-2 focus-within:ring-amber-500">
              <input
                type="text"
                placeholder="74IJxbDI/t"
                value={manualInput}
                onChange={(e) => {
                  setManualInput(e.target.value);
                  setError(null);
                }}
                className="flex-1 text-base text-gray-900 placeholder-gray-400 outline-none bg-transparent"
              />
              <button onClick={openQRScanner} className="text-gray-500 hover:text-gray-800 shrink-0">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src="/camera2.png" alt="Scan QR" className="w-6 h-6" />
              </button>
            </div>
          </div>
        )}

        {/* Error */}
        {error && (
          <p className="text-orange-500 text-sm font-medium -mt-2">{error}</p>
        )}

        {/* Camera permission denied warning */}
        {cameraPrompted && cameraAllowed === false && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-3">
            <p className="text-amber-700 text-sm">
              Camera access was denied. Go to your browser settings to enable it before scanning.
            </p>
          </div>
        )}

        {/* Start button */}
        <button
          onClick={handleStart}
          disabled={loading}
          className="w-full py-4 rounded-full bg-amber-500 hover:bg-amber-600 text-white font-semibold text-base disabled:opacity-60 transition-colors mt-1"
        >
          {loading ? "Checking..." : "Start Scanning Fingerprint"}
        </button>
      </div>

      {/* QR scanner overlay */}
      {showQRScan && (
        <div className="fixed inset-0 z-50 bg-black/80 flex flex-col items-center justify-center gap-4 p-4">
          <p className="text-white text-base font-semibold">Scan QR Code to get Fingerprint ID</p>
          <div className="w-full max-w-sm rounded-2xl overflow-hidden bg-black">
            {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
            <video ref={qrVideoRef} className="w-full aspect-square object-cover" playsInline muted />
          </div>
          <button
            onClick={closeQRScanner}
            className="mt-2 px-8 py-3 rounded-full bg-white text-gray-900 font-semibold text-base"
          >
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}
