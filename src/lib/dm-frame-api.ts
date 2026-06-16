import { baseURL } from "@/utils/constants";
import { computeFrameMetadata } from "@/lib/frame-api";
import { encodeFrames } from "@/lib/frame-encoding";
import type { Coordinates } from "@/utils/location";

// Submit captured DM noise frames (36 values each — the 6×6 noise block) to the
// dedicated DM endpoint. Same request body/response as the QR flow (sendBatch in
// lib/frame-api.ts), just the /dm-authentication/ endpoint; reuses the metrics.
export async function sendDMBatch(
  fingerprintId: string,
  frames: number[][],
  location: Coordinates | null,
  companyId?: string,
): Promise<unknown> {
  const body: Record<string, unknown> = {
    fingerprint_id: fingerprintId,
    total_frames: frames.length,
    frame_metadata: computeFrameMetadata(frames),
    ...encodeFrames(frames),
  };
  if (companyId) {
    body.company_id = companyId;
  }
  if (location) {
    body.latitude = location.latitude;
    body.longitude = location.longitude;
  }

  const resp = await fetch(`${baseURL}/fingerprints/dm-authentication/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const rawText = await resp.text();
  try {
    return JSON.parse(rawText);
  } catch {
    throw new Error(`Non-JSON response (${resp.status}): ${rawText}`);
  }
}
