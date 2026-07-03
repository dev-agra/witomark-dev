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

export const fetchCameraCapabilities = async (
  deviceId: string,
  label: string,
): Promise<CameraCapabilityResult> => {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: { exact: deviceId },
        width: { ideal: 4096 },
        height: { ideal: 4096 },
      },
    });
    const track = stream.getVideoTracks()[0];
    const capabilities = track.getCapabilities();
    track.stop();
    stream.getTracks().forEach((t) => t.stop());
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
// 5. Tiered zoom by minFocus: ≤0.10 → 2x (default), >0.10–0.20 → 2.6x, >0.20–0.25 → 3.2x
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
    await new Promise((resolve) => setTimeout(resolve, 100));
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
  let zoomOverride: number | null = null;
  if (minFocus > 0.20) {
    // >0.20–0.25: macro lens needs significant pull-back
    const maxZoom = selectedCaps.zoom?.max ?? 3.2;
    zoomOverride = Math.min(3.2, maxZoom);
  } else if (minFocus > 0.10) {
    // >0.10–0.20: mid-range lens
    const maxZoom = selectedCaps.zoom?.max ?? 2.6;
    zoomOverride = Math.min(2.6, maxZoom);
  }
  // ≤0.10: wide-angle close-focus, default 2x is correct — no override
  console.log(
    `[Camera] minFocus=${minFocus} → zoom=${zoomOverride ?? 2}x`,
  );

  const maxW = (selected.capabilities as unknown as { width?: { max?: number } }).width?.max;
  const maxH = (selected.capabilities as unknown as { height?: { max?: number } }).height?.max;
  const maxResolution =
    maxW !== undefined && maxH !== undefined ? Math.min(maxW, maxH) : null;

  return { deviceId: selected.deviceId, zoomOverride, maxResolution };
};

export const MIN_CAMERA_RESOLUTION = MIN_RES;
