// Shared camera helpers used by both the QR and CM scanner flows.

export interface CameraCapabilityResult {
  deviceId: string;
  label: string;
  capabilities: MediaTrackCapabilities | null;
  error?: string;
}

export interface BestCameraResult {
  deviceId: string;
  zoomOverride: number | null;
  // Min of the selected camera's max width/height. Callers use this to tune
  // stream constraints for the chosen device.
  maxResolution: number | null;
}

export type CameraErrorReason =
  | "camera_resolution_unsupported"
  | "camera_focus_unsupported";

const MIN_RES = 3000;

// Returns the correct zoom level for a camera given its minimum focus distance.
// Mirrors the tier table in selectBestCamera — export so pages can apply the
// same tiers when they read capabilities from an already-open stream.
export function zoomForFocusDistance(
  minFocus: number,
  cameraMaxZoom: number | undefined,
): number {
  if (minFocus >= 0.18) return Math.min(4, cameraMaxZoom ?? 4);
  if (minFocus >= 0.14) return Math.min(3, cameraMaxZoom ?? 3);
  if (minFocus >= 0.10) return Math.min(2.5, cameraMaxZoom ?? 2.5);
  return 2; // <0.10 — close-focus, default 2x
}

// A lens's focus range and zoom range do not change between visits, and reading them means opening that camera (~0.4 s on a
// phone). Remember the numbers selection uses for 30 days, per device id (ids are stable per site). The camera that is finally
// opened is still checked for its zoom, so a stale entry cannot select a lens that cannot do the job.
const CAPS_CACHE_KEY = "wm_cam_caps_v1";
const CAPS_CACHE_TTL_MS = 30 * 24 * 3600 * 1000;
type CachedCaps = { t: number; focusDistance?: { min?: number; max?: number }; zoom?: { min?: number; max?: number } };

function readCapsCache(): Record<string, CachedCaps> {
  try {
    return JSON.parse(localStorage.getItem(CAPS_CACHE_KEY) || "{}") as Record<string, CachedCaps>;
  } catch {
    return {};
  }
}

export const fetchCameraCapabilities = async (
  deviceId: string,
  label: string,
): Promise<CameraCapabilityResult> => {
  const cached = readCapsCache()[deviceId];
  if (cached && Date.now() - cached.t < CAPS_CACHE_TTL_MS && cached.focusDistance?.min !== undefined) {
    return { deviceId, label, capabilities: { focusDistance: cached.focusDistance, zoom: cached.zoom } as unknown as MediaTrackCapabilities };
  }
  try {
    // Use a low resolution for the probe — capabilities are reported identically
    // regardless of stream resolution, and a 640×480 stream negotiates much
    // faster than 4096×4096 on low-end Android (saves ~200-500ms per camera).
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: { exact: deviceId },
        width: { ideal: 640 },
        height: { ideal: 480 },
      },
    });
    const track = stream.getVideoTracks()[0];
    const capabilities = track.getCapabilities();
    track.stop();
    stream.getTracks().forEach((t) => t.stop());
    try {
      const caps = capabilities as unknown as { focusDistance?: { min?: number; max?: number }; zoom?: { min?: number; max?: number } };
      if (caps.focusDistance?.min !== undefined) {
        const all = readCapsCache();
        all[deviceId] = { t: Date.now(), focusDistance: { min: caps.focusDistance.min, max: caps.focusDistance.max }, zoom: caps.zoom ? { min: caps.zoom.min, max: caps.zoom.max } : undefined };
        localStorage.setItem(CAPS_CACHE_KEY, JSON.stringify(all));
      }
    } catch {
      // storage full or blocked: just skip the cache
    }
    return { deviceId, label, capabilities };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error(`Failed to get capabilities for ${label}:`, msg);
    return { deviceId, label, capabilities: null, error: msg };
  }
};

// Select the best back camera using a deterministic 5-step filter:
// 1. All back cameras
// 2. Eliminate those below 3000px min resolution
// 3. Eliminate those with focusDistance.min > 0.25 (telephoto)
// 4. Pick highest focus range; if max unavailable use label heuristic
// 5. Tiered zoom by minFocus: <0.10 → 2x (default), 0.10–<0.14 → 2.5x, 0.14–<0.18 → 3x, ≥0.18 → 4x
export const selectBestCamera = async (
  devices: MediaDeviceInfo[],
  onResults: (results: CameraCapabilityResult[]) => void,
  onError: (message: string, reason: CameraErrorReason) => void,
): Promise<BestCameraResult> => {
  if (devices.length === 0) return { deviceId: "", zoomOverride: null, maxResolution: null };

  const results: CameraCapabilityResult[] = [];
  for (const device of devices) {
    const result = await fetchCameraCapabilities(device.deviceId, device.label);
    results.push(result);
  }

  onResults(results);

  const validResults = results.filter((r) => r.capabilities !== null);

  const highResResults = validResults.filter((r) => {
    const caps = r.capabilities!;
    const maxW = caps.width?.max ?? 0;
    const maxH = caps.height?.max ?? 0;
    return Math.min(maxW, maxH) >= MIN_RES;
  });

  if (highResResults.length === 0) {
    onError(
      "Your device camera does not meet the minimum resolution requirement for scanning.",
      "camera_resolution_unsupported",
    );
    return { deviceId: "", zoomOverride: null, maxResolution: null };
  }

  const focusResults = highResResults.filter((r) => {
    const focusMin = (r.capabilities as unknown as { focusDistance?: { min?: number } }).focusDistance?.min;
    if (focusMin === undefined) return false;
    return focusMin <= 0.25;
  });

  if (focusResults.length === 0) {
    onError(
      "No suitable camera found on this device. Please try a different device.",
      "camera_focus_unsupported",
    );
    return { deviceId: "", zoomOverride: null, maxResolution: null };
  }

  const hasMaxFocus = focusResults.some((r) => {
    const caps = r.capabilities as unknown as { focusDistance?: { max?: number } };
    return caps.focusDistance?.max !== undefined;
  });

  let selected: CameraCapabilityResult;
  if (hasMaxFocus) {
    selected = focusResults.reduce((best, r) => {
      const rCaps = r.capabilities as unknown as { focusDistance?: { min?: number; max?: number } };
      const bCaps = best.capabilities as unknown as { focusDistance?: { min?: number; max?: number } };
      const rMax = rCaps.focusDistance?.max;
      const rMin = rCaps.focusDistance?.min ?? 0;
      const rRange = rMax !== undefined ? rMax - rMin : -1;
      const bMax = bCaps.focusDistance?.max;
      const bMin = bCaps.focusDistance?.min ?? 0;
      const bRange = bMax !== undefined ? bMax - bMin : -1;
      return rRange > bRange ? r : best;
    });
  } else {
    const excluded = ["ultra wide", "wide", "dual wide", "telephoto"];
    const isClean = (label: string) => {
      const l = label.toLowerCase();
      return !excluded.some((e) => l.includes(e));
    };
    const backCamera = focusResults.find(
      (r) => r.label.toLowerCase() === "back camera",
    );
    const cleanCamera = focusResults.find((r) => isClean(r.label));
    selected = backCamera ?? cleanCamera ?? focusResults[0];
  }

  console.log(
    `[Camera] Selected: "${selected.label}" (deviceId: ${selected.deviceId})`,
  );

  const selectedCaps = selected.capabilities as unknown as {
    focusDistance?: { min?: number };
    zoom?: { max?: number };
  };
  const minFocus = selectedCaps.focusDistance?.min ?? 0;
  const targetZoom = zoomForFocusDistance(minFocus, selectedCaps.zoom?.max);
  const zoomOverride: number | null = targetZoom !== 2 ? targetZoom : null;
  console.log(`[Camera] minFocus=${minFocus} → zoom=${targetZoom}x`);

  const maxW = (selected.capabilities as unknown as { width?: { max?: number } }).width?.max;
  const maxH = (selected.capabilities as unknown as { height?: { max?: number } }).height?.max;
  const maxResolution =
    maxW !== undefined && maxH !== undefined ? Math.min(maxW, maxH) : null;

  return { deviceId: selected.deviceId, zoomOverride, maxResolution };
};

export const MIN_CAMERA_RESOLUTION = MIN_RES;

// ─── TS-specific camera selection ────────────────────────────────────────────
// Per the colleague-supplied spec ("Camera setting setup for TS Fingerprints").
// Deliberately SEPARATE from selectBestCamera/zoomForFocusDistance above (not a
// modification of them) — those stay exactly as they are for QR/CM, which have
// their own different tier table and must not be affected by this.
//
// Three minFocusDistance bands, tried in order; the FIRST band with any
// matching back camera wins (bands do not merge/fall back to each other's
// settings). No camera in ANY of the three bands → the caller should show a
// hard "Device not supported" error, not silently degrade.
export interface TSCameraTier { cameraIdealPx: number; zoom: number }
export interface TSCameraSelection { deviceId: string; tier: TSCameraTier | null }

const TS_FOCUS_BANDS: Array<{ min: number; max: number; tier: TSCameraTier }> = [
  { min: 0.01, max: 0.11, tier: { cameraIdealPx: 1080, zoom: 5 } },
  { min: 0.11, max: 0.16, tier: { cameraIdealPx: 3000, zoom: 4 } },
  { min: 0.16, max: 0.21, tier: { cameraIdealPx: 3000, zoom: 5.6 } },
];

function isIOSDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return /iPhone|iPad|iPod/i.test(navigator.userAgent);
}

// Picks the best candidate from an already-band-filtered list — same tie-break
// selectBestCamera uses: widest focusDistance range if any candidate reports a
// max, else exact "Back Camera" label excluding Ultra Wide/Wide/Dual
// Wide/Telephoto, else the first candidate in original order.
function pickBestInBand(results: CameraCapabilityResult[]): CameraCapabilityResult {
  const hasMaxFocus = results.some((r) => {
    const caps = r.capabilities as unknown as { focusDistance?: { max?: number } };
    return caps.focusDistance?.max !== undefined;
  });

  if (hasMaxFocus) {
    return results.reduce((best, r) => {
      const rCaps = r.capabilities as unknown as { focusDistance?: { min?: number; max?: number } };
      const bCaps = best.capabilities as unknown as { focusDistance?: { min?: number; max?: number } };
      const rMax = rCaps.focusDistance?.max;
      const rMin = rCaps.focusDistance?.min ?? 0;
      const rRange = rMax !== undefined ? rMax - rMin : -1;
      const bMax = bCaps.focusDistance?.max;
      const bMin = bCaps.focusDistance?.min ?? 0;
      const bRange = bMax !== undefined ? bMax - bMin : -1;
      return rRange > bRange ? r : best;
    });
  }

  const excluded = ["ultra wide", "wide", "dual wide", "telephoto"];
  const isClean = (label: string) => !excluded.some((e) => label.toLowerCase().includes(e));
  const backCamera = results.find((r) => r.label.toLowerCase() === "back camera");
  const cleanCamera = results.find((r) => isClean(r.label));
  return backCamera ?? cleanCamera ?? results[0];
}

// ─── QR-specific camera selection ────────────────────────────────────────────
// Per the colleague-supplied spec ("Camera setting setup for QR Fingerprints").
// Same architecture as selectCameraForTS above (deliberately NOT a shared
// function — the two specs have independent band tables and independent
// futures; duplicating the ~30 lines of band-matching logic is cheaper than
// coupling them). Same three minFocusDistance bands, tried in order, first
// match wins; no match in any band → hard "Device not supported".
export interface QRCameraTier {
  feedPx: number;
  zoom: number;
  /** Zoom to use on iOS instead of `zoom` (SQR band 2: 4x on Android, 3x on iOS). */
  zoomIOS?: number;
  /** Tier-specific QR size gate (px of the code's side in the camera frame); SQR only. */
  sizeRange?: { min: number; ideal: number; max: number };
}
export interface QRFocusBand { min: number; max: number; tier: QRCameraTier }
export interface QRCameraSelection { deviceId: string; tier: QRCameraTier | null }

const QR_FOCUS_BANDS: QRFocusBand[] = [
  { min: 0.01, max: 0.11, tier: { feedPx: 1080, zoom: 3.2 } },
  { min: 0.11, max: 0.16, tier: { feedPx: 3000, zoom: 2.4 } },
  { min: 0.16, max: 0.21, tier: { feedPx: 3000, zoom: 3.4 } },
];

// Secure QR (SQR) fingerprints — "Camera setup for SQR 2.0 Fingerprints":
// same bands, but its own zoom and a size range per band. Zoom and feed size
// are mandatory for SQR (the scanner shows "Device not supported" without them).
export const SQR_CAMERA_BANDS: QRFocusBand[] = [
  // "Camera setup for SQR 2.0 Fingerprints" — the same values on Android and iOS.
  { min: 0.01, max: 0.11, tier: { feedPx: 1080, zoom: 4, sizeRange: { min: 500, ideal: 550, max: 600 } } },
  { min: 0.11, max: 0.16, tier: { feedPx: 3000, zoom: 8, sizeRange: { min: 1400, ideal: 1500, max: 1600 } } },
  { min: 0.16, max: 0.21, tier: { feedPx: 3000, zoom: 8, sizeRange: { min: 1400, ideal: 1500, max: 1600 } } },
];

export const selectCameraForQR = async (
  devices: MediaDeviceInfo[],
  onError: (message: string) => void,
  onCandidate?: (message: string) => void,
  bands: QRFocusBand[] = QR_FOCUS_BANDS,
): Promise<QRCameraSelection> => {
  if (devices.length === 0) {
    onError("Device not supported");
    return { deviceId: "", tier: null };
  }

  // Same iOS combo-lens caveat as TS: "Back Triple/Dual Camera" reports the
  // closest-focusing constituent lens's minFocusDistance, which isn't the
  // lens actually used at these zoom levels. Go straight for the real
  // single-lens "Back Camera" device, per the spec's own iOS wording.
  let candidateDevices = devices;
  if (isIOSDevice()) {
    const backCameraOnly = devices.filter((d) => d.label.trim().toLowerCase() === "back camera");
    if (backCameraOnly.length > 0) candidateDevices = backCameraOnly;
  }

  const results: CameraCapabilityResult[] = [];
  for (const device of candidateDevices) {
    results.push(await fetchCameraCapabilities(device.deviceId, device.label));
  }

  if (onCandidate) {
    for (const r of results) {
      const caps = r.capabilities as unknown as { focusDistance?: { min?: number; max?: number }; zoom?: { min?: number; max?: number } } | null;
      onCandidate(
        `[Camera/QR] candidate "${r.label || '(no label)'}" (${r.deviceId.slice(0, 8)}…): ` +
        (caps
          ? `focusDistance min=${caps.focusDistance?.min ?? 'undefined'} max=${caps.focusDistance?.max ?? 'undefined'} · zoom max=${caps.zoom?.max ?? 'undefined'}`
          : `capabilities unavailable (${r.error ?? 'unknown error'})`),
      );
    }
  }

  const validResults = results.filter((r) => r.capabilities !== null);

  for (const band of bands) {
    const inBand = validResults.filter((r) => {
      const focusMin = (r.capabilities as unknown as { focusDistance?: { min?: number } }).focusDistance?.min;
      if (focusMin === undefined) return false;
      return focusMin >= band.min && focusMin < band.max;
    });
    if (inBand.length === 0) continue;

    const selected = pickBestInBand(inBand);
    // A band can name a different zoom for iOS (resolved here, at call time, so it is correct in the browser).
    const tier: QRCameraTier = isIOSDevice() && band.tier.zoomIOS ? { ...band.tier, zoom: band.tier.zoomIOS } : band.tier;
    console.log(
      `[Camera/QR] Selected: "${selected.label}" (deviceId: ${selected.deviceId}) → tier ${tier.feedPx}px/${tier.zoom}x`,
    );
    return { deviceId: selected.deviceId, tier };
  }

  onError("Device not supported");
  return { deviceId: "", tier: null };
};

export const selectCameraForTS = async (
  devices: MediaDeviceInfo[],
  onError: (message: string) => void,
  // Optional — reports the RAW capabilities read for every candidate before
  // band filtering. Added specifically to diagnose field reports of a device
  // landing in the wrong tier (e.g. an iPhone with a spec-sheet
  // minFocusDistance of 0.20 instead selecting the 0.01-0.11 tier) — without
  // this, there's no way to see what a given browser/OS actually reports for
  // focusDistance/zoom short of remote-debugging the device directly.
  // `focusDistance` itself is a NON-STANDARD MediaTrackCapabilities field
  // (Chrome/Android-originated); Safari/iOS's support for it is unconfirmed
  // and may differ in units, range, or presence entirely — this is how we
  // find out, from real devices, instead of guessing.
  onCandidate?: (message: string) => void,
): Promise<TSCameraSelection> => {
  if (devices.length === 0) {
    onError("Device not supported");
    return { deviceId: "", tier: null };
  }

  // iOS exposes the same physical lenses twice over: real single-lens
  // devices ("Back Camera", "Back Ultra Wide Camera", "Back Telephoto
  // Camera") AND virtual multi-lens "combo" devices ("Back Triple Camera",
  // "Back Dual Wide Camera", "Back Dual Camera") that can seamlessly switch
  // lenses. A combo device reports the CLOSEST-focusing constituent lens's
  // minFocusDistance — e.g. "Back Triple Camera" inherits the ultra-wide
  // lens's 0.02 — even though that lens is never actually used at TS's zoom
  // levels. That pre-empted the true main lens ("Back Camera", 0.2) from
  // ever being reached, landing devices in the wrong tier. Confirmed with a
  // colleague (who owns this spec, and tested it live): "Back Camera" is the
  // intentionally correct choice even when its minFocusDistance is higher,
  // because the other lenses introduce noise/distortion artifacts at this
  // zoom. iOS's device naming is consistent, so go straight for "Back
  // Camera" and skip probing the combo devices entirely, rather than
  // enumerating all of them and filtering after the fact.
  let candidateDevices = devices;
  if (isIOSDevice()) {
    const backCameraOnly = devices.filter((d) => d.label.trim().toLowerCase() === "back camera");
    if (backCameraOnly.length > 0) candidateDevices = backCameraOnly;
  }

  const results: CameraCapabilityResult[] = [];
  for (const device of candidateDevices) {
    results.push(await fetchCameraCapabilities(device.deviceId, device.label));
  }

  if (onCandidate) {
    for (const r of results) {
      const caps = r.capabilities as unknown as { focusDistance?: { min?: number; max?: number }; zoom?: { min?: number; max?: number } } | null;
      onCandidate(
        `[Camera/TS] candidate "${r.label || '(no label)'}" (${r.deviceId.slice(0, 8)}…): ` +
        (caps
          ? `focusDistance min=${caps.focusDistance?.min ?? 'undefined'} max=${caps.focusDistance?.max ?? 'undefined'} · zoom max=${caps.zoom?.max ?? 'undefined'}`
          : `capabilities unavailable (${r.error ?? 'unknown error'})`),
      );
    }
  }

  const validResults = results.filter((r) => r.capabilities !== null);

  for (const band of TS_FOCUS_BANDS) {
    const inBand = validResults.filter((r) => {
      const focusMin = (r.capabilities as unknown as { focusDistance?: { min?: number } }).focusDistance?.min;
      if (focusMin === undefined) return false;
      return focusMin >= band.min && focusMin < band.max;
    });
    if (inBand.length === 0) continue;

    const selected = pickBestInBand(inBand);
    console.log(
      `[Camera/TS] Selected: "${selected.label}" (deviceId: ${selected.deviceId}) → tier ${band.tier.cameraIdealPx}px/${band.tier.zoom}x`,
    );
    return { deviceId: selected.deviceId, tier: band.tier };
  }

  onError("Device not supported");
  return { deviceId: "", tier: null };
};
