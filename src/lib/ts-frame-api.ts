import { TS_BASE_URL } from "@/utils/constants";
import { packBits, bytesToBase64 } from "@/lib/frame-encoding";
import type { Coordinates } from "@/utils/location";

// Client for the TS Fingerprint auth endpoint. Full contract: TS_FRONTEND_API.md.
//
// The TS marker is self-decoding for fingerprint_id: the client never sends
// it — the backend recovers it from the frames' Reed-Solomon message channel.
// setting_letter is DIFFERENT and, per the backend team's updated spec, is now
// REQUIRED: the client decodes it from the corner code itself (see
// processAllFrames stage 1 / lookupCode) and sends it; the backend trusts this
// value directly and does NOT read the corner code on its end. Must match the
// grid size the frames were binarized at (bits_per_frame = grid² for that
// letter) — sending frames for one letter's grid with a different letter's
// name is a mismatch the backend can't detect on its own.
//
// Frames are sent bit-packed + base64 (the spec's "recommended" path): a plain
// int array for setting 'a' (grid 126, 15876 bits) runs ~30-40KB/frame per the
// spec's own estimate — packing cuts that ~12x, the same reasoning DM/QR already
// use (see frame-encoding.ts). NOT reusing encodeFrames() from that file
// directly — its "json" fallback sends frame_encoding:"json", a value TS's spec
// doesn't recognize (TS wants the field omitted entirely for plain arrays) — so
// this only reuses the underlying packBits/bytesToBase64 primitives.

export interface TSFrameMetadata {
  fft_magnitude?: number;
  ecc_score?: number;
  std_dev?: number;
}

export type TSAuthResult =
  | "genuine" | "counterfeit" | "blurred" | "not_registered"
  | "recorded" | "genuine_test" | "counterfeit_test";

export type TSDecodeStatus =
  | "ok" | "empty" | "not_square" | "inconsistent_frames"
  | "unknown_grid" | "corner_mismatch" | "bad_parity" | "unknown_code" | "rs_failed";

export interface TSAuthResponse {
  reference_id: string;
  fingerprint_id: string | null;
  setting_letter: string | null;
  decode_status: TSDecodeStatus;
  final_auth_result: TSAuthResult;
  best_ber_score?: number;
  best_ber_v2_score?: number;
  product_name?: string | null;
  product_images?: string[];
  product_description?: string | null;
}

export interface TSAuthOptions {
  deviceName?: string;
  frameMetadata?: TSFrameMetadata;
  companyId?: string;
}

// Thrown by sendTSRequestBody on a non-2xx response. Carries the HTTP status
// and (when present) the backend's `reason` code so callers can branch on
// structured data — e.g. company_id validation failures (403 company_mismatch,
// 404 company not found) — instead of matching on the human-readable message.
export class TSAuthApiError extends Error {
  status: number;
  reason?: string;

  constructor(message: string, status: number, reason?: string) {
    super(message);
    this.name = "TSAuthApiError";
    this.status = status;
    this.reason = reason;
  }
}

// Builds the exact JSON body /fingerprints/ts-authentication/ receives — split
// out from sendTSBatch so callers (corner-scan's debug panel) can capture and
// export the REAL request for sharing with the backend team, rather than only
// a hand-written description of its shape.
export function buildTSRequestBody(
  frames: number[][],
  location: Coordinates,
  settingLetter: string,
  opts: TSAuthOptions = {},
): Record<string, unknown> {
  // bits_per_frame must be measured on the RAW (unpacked) frame — it's the
  // exact grid² bit count, not the packed byte count.
  const bits_per_frame = frames[0]?.length ?? 0;
  const packedFrames = frames.map((f) => bytesToBase64(packBits(f)));

  const body: Record<string, unknown> = {
    frames: packedFrames,
    frame_encoding: "base64",
    bits_per_frame,
    setting_letter: settingLetter,
    latitude: location.latitude,
    longitude: location.longitude,
  };
  if (opts.deviceName) body.device_name = opts.deviceName;
  if (opts.frameMetadata) body.frame_metadata = opts.frameMetadata;
  if (opts.companyId) body.company_id = opts.companyId;
  return body;
}

// POSTs an already-built body (see buildTSRequestBody) to
// /fingerprints/ts-authentication/. Always resolves to a TSAuthResponse on 200
// (a failed decode comes back as final_auth_result "blurred"/"not_registered",
// NOT an HTTP error — per the spec, only malformed requests and blocked-status
// markers are 4xx). Throws on network failure, a non-JSON body, or a 4xx/5xx status.
export async function sendTSRequestBody(body: Record<string, unknown>): Promise<TSAuthResponse> {
  const resp = await fetch(`${TS_BASE_URL}/fingerprints/ts-authentication/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const rawText = await resp.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Non-JSON response (${resp.status}): ${rawText.slice(0, 200)}`);
  }

  if (!resp.ok) {
    const err = parsed as { error?: unknown; detail?: unknown; reason?: unknown };
    const msg = err.error ?? err.detail ?? `HTTP ${resp.status}`;
    const reason = typeof err.reason === "string" ? err.reason : undefined;
    throw new TSAuthApiError(typeof msg === "string" ? msg : JSON.stringify(msg), resp.status, reason);
  }
  return parsed as TSAuthResponse;
}

// Convenience wrapper — build + send in one call (unchanged call sites).
export async function sendTSBatch(
  frames: number[][],
  location: Coordinates,
  settingLetter: string,
  opts: TSAuthOptions = {},
): Promise<TSAuthResponse> {
  return sendTSRequestBody(buildTSRequestBody(frames, location, settingLetter, opts));
}

// Single-object quality summary for frame_metadata — averaged across all
// captured frames. TS's frame_metadata is documented as an optional single
// object ("stored as-is"), unlike CM's per-frame array (computeFrameMetadata
// in @/lib/frame-api) — this is a separate, TS-specific shape, not a reuse.
export function computeTSFrameMetadata(frames: number[][]): TSFrameMetadata {
  if (frames.length === 0) return {};
  const n = frames[0].length;

  const meanFrame = new Float32Array(n);
  for (const frame of frames)
    for (let i = 0; i < n; i++) meanFrame[i] += frame[i] / frames.length;
  let meanNorm = 0;
  for (let i = 0; i < n; i++) meanNorm += meanFrame[i] * meanFrame[i];
  meanNorm = Math.sqrt(meanNorm);

  let fftSum = 0, eccSum = 0, stdSum = 0;
  for (const frame of frames) {
    const sum = frame.reduce((a, b) => a + b, 0);
    const mean = sum / n;
    stdSum += Math.sqrt(mean * (1 - mean)) * 100;

    let fft = 0;
    for (let i = 1; i < n; i++) fft += Math.abs(frame[i] - frame[i - 1]);
    fftSum += fft;

    let dot = 0, frameNorm = 0;
    for (let i = 0; i < n; i++) { dot += frame[i] * meanFrame[i]; frameNorm += frame[i] * frame[i]; }
    eccSum += (meanNorm > 0 && frameNorm > 0) ? dot / (meanNorm * Math.sqrt(frameNorm)) : 0;
  }

  return {
    fft_magnitude: fftSum / frames.length,
    ecc_score: eccSum / frames.length,
    std_dev: stdSum / frames.length,
  };
}
