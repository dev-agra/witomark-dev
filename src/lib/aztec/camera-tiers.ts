// Camera selection + zoom for the live scan, per "Camera setting setup for TS Fingerprints" (same flow as the TS
// scanner's selectCameraForTS in ts-poc / SQR): pick the back camera by its minimum focus distance, request the
// feed size for that band and apply its zoom.
//
//  1. The first of three minFocusDistance bands with any back camera wins; bands never merge.
//  2. A device with no camera in any band, a feed below the band's size, or a zoom the camera can't reach is
//     rejected with DeviceUnsupportedError ("Device not supported") instead of degrading silently.
//  3. On iOS only the plain "Back Camera" is probed: the combo lenses report the closest-focusing constituent
//     lens. Safari may not report focusDistance at all; selectCamera's onLog prints what each camera reports.

export interface CameraCaps {
  deviceId: string;
  label: string;
  focusMin: number | null;
  focusMax: number | null;
  zoomMin: number | null;
  zoomMax: number | null;
  error?: string;
}

export interface CameraTier {
  /** Index of the focus-distance band that matched (0-based). */
  band: number;
  /** Requested feed size (px, both axes `ideal`); the negotiated feed must reach 90% of it. */
  feedPx: number;
  /** Zoom applied for this band; the camera must support it. */
  zoom: number;
}

/** Feed requested for the permission/probe stream, before a band is known. */
export const FEED_PX = 1080;

export const DEVICE_UNSUPPORTED_MSG = "Device not supported";

export class DeviceUnsupportedError extends Error {
  constructor(detail: string) { super(`${DEVICE_UNSUPPORTED_MSG} (${detail})`); this.name = "DeviceUnsupportedError"; }
}

const TIER_BANDS: Array<{ min: number; max: number; feedPx: number; zoom: number }> = [
  { min: 0.01, max: 0.11, feedPx: 1080, zoom: 5 },
  { min: 0.11, max: 0.16, feedPx: 3000, zoom: 4 },
  { min: 0.16, max: 0.21, feedPx: 3000, zoom: 5.6 },
];

/** iOS exposes combo lenses ("Back Triple Camera") that report the closest-
 *  focusing constituent lens; the plain "Back Camera" is the lens actually
 *  used at these zooms, so probe only that one when present. */
export function filterIosBackCamera<T extends { label: string }>(devices: T[], isIOS: boolean): T[] {
  if (!isIOS) return devices;
  const only = devices.filter((d) => d.label.trim().toLowerCase() === "back camera");
  return only.length > 0 ? only : devices;
}

const EXCLUDED_LABELS = ["ultra wide", "wide", "dual wide", "telephoto"];

/** Tie-break inside one band: widest focus range if reported, else the plain
 *  "Back Camera", else the first without a wide/tele label, else the first. */
export function pickBestInBand(cands: CameraCaps[]): CameraCaps {
  if (cands.some((c) => c.focusMax !== null)) {
    const range = (c: CameraCaps) => (c.focusMax !== null ? c.focusMax - (c.focusMin ?? 0) : -1);
    return cands.reduce((best, c) => (range(c) > range(best) ? c : best));
  }
  const clean = (l: string) => !EXCLUDED_LABELS.some((e) => l.toLowerCase().includes(e));
  return (
    cands.find((c) => c.label.toLowerCase() === "back camera") ??
    cands.find((c) => clean(c.label)) ??
    cands[0]
  );
}

/** First matching band wins (bands never merge). Null when no camera reports a
 *  focusDistance in any band — the device is not supported. */
export function pickCameraTier(cands: CameraCaps[]): { cap: CameraCaps; tier: CameraTier } | null {
  for (let band = 0; band < TIER_BANDS.length; band++) {
    const b = TIER_BANDS[band];
    const inBand = cands.filter((c) => c.focusMin !== null && c.focusMin >= b.min && c.focusMin < b.max);
    if (inBand.length === 0) continue;
    const cap = pickBestInBand(inBand);
    return { cap, tier: { band, feedPx: b.feedPx, zoom: b.zoom } };
  }
  return null;
}

/** The band's zoom must be reachable by the camera (a missing zoom capability is not). */
export function zoomReachable(zoom: number, zoomMax: number | null): boolean {
  return zoomMax !== null && zoomMax >= zoom;
}

/** The negotiated feed (short side) must reach 90% of the band's requested size. */
export function feedReached(negotiatedPx: number, feedPx: number): boolean {
  return negotiatedPx >= feedPx * 0.9;
}

// ── Probing (browser only) ──────────────────────────────────────────────

// A low-res stream negotiates much faster than a full-size one, and
// capabilities are reported the same either way.
export async function probeCamera(deviceId: string, label: string): Promise<CameraCaps> {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { deviceId: { exact: deviceId }, width: { ideal: 640 }, height: { ideal: 480 } },
    });
    const track = stream.getVideoTracks()[0];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const caps = (track.getCapabilities?.() ?? {}) as any;
    stream.getTracks().forEach((t) => t.stop());
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return {
      deviceId, label,
      focusMin: num(caps.focusDistance?.min), focusMax: num(caps.focusDistance?.max),
      zoomMin: num(caps.zoom?.min), zoomMax: num(caps.zoom?.max),
    };
  } catch (e) {
    return { deviceId, label, focusMin: null, focusMax: null, zoomMin: null, zoomMax: null, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function selectCamera(
  devices: MediaDeviceInfo[], onLog?: (msg: string) => void
): Promise<{ cap: CameraCaps; tier: CameraTier } | null> {
  const isIOS = typeof navigator !== "undefined" && /iPhone|iPad|iPod/i.test(navigator.userAgent);
  const candidates = filterIosBackCamera(devices, isIOS);
  const caps: CameraCaps[] = [];
  for (const d of candidates) {
    const c = await probeCamera(d.deviceId, d.label);
    caps.push(c);
    onLog?.(`[camera] "${c.label || "(no label)"}" focus ${c.focusMin ?? "?"}-${c.focusMax ?? "?"} zoom ${c.zoomMin ?? "?"}-${c.zoomMax ?? "?"}${c.error ? ` ERR ${c.error}` : ""}`);
  }
  return pickCameraTier(caps);
}
