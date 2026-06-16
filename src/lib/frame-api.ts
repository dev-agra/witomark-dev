import { baseURL } from "@/utils/constants";
import type { Coordinates } from "@/utils/location";
import { encodeFrames } from "@/lib/frame-encoding";

interface FrameMetadata {
  fft_magnitude: number;
  ecc_score: number;
  std_dev: number;
  snr: number;
  entropy: number;
}

// Compute per-frame signal quality metrics sent to the API alongside the binary arrays.
// FFT magnitude is approximated as high-frequency energy (sum of adjacent diffs).
// ECC score is the normalised dot product with the mean frame (inter-frame correlation).
export function computeFrameMetadata(frames: number[][]): FrameMetadata[] {
  const n = frames[0]?.length || 1;
  const meanFrame = new Float32Array(n);
  for (const f of frames) {
    for (let i = 0; i < n; i++) meanFrame[i] += f[i];
  }
  for (let i = 0; i < n; i++) meanFrame[i] /= frames.length;

  return frames.map((bin) => {
    const ones = bin.reduce((s, v) => s + v, 0);
    const p1 = ones / n;
    const p0 = 1 - p1;
    const entropy = -(
      (p0 > 0 ? p0 * Math.log2(p0) : 0) + (p1 > 0 ? p1 * Math.log2(p1) : 0)
    );

    const mean = p1;
    const variance = mean * (1 - mean);
    const std_dev = Math.sqrt(variance) * 100;
    const snr = std_dev > 0 ? (mean * 100) / std_dev : 0;

    let fft_magnitude = 0;
    for (let i = 1; i < n; i++) {
      fft_magnitude += Math.abs(bin[i] - bin[i - 1]);
    }

    let dot = 0,
      magA = 0,
      magB = 0;
    for (let i = 0; i < n; i++) {
      dot += bin[i] * meanFrame[i];
      magA += bin[i] * bin[i];
      magB += meanFrame[i] * meanFrame[i];
    }
    const denom = Math.sqrt(magA) * Math.sqrt(magB);
    const ecc_score = denom > 0 ? dot / denom : 0;

    return {
      fft_magnitude: +fft_magnitude.toFixed(2),
      ecc_score: +ecc_score.toFixed(4),
      std_dev: +std_dev.toFixed(2),
      snr: +snr.toFixed(1),
      entropy: +entropy.toFixed(2),
    };
  });
}

export async function sendBatch(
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

  const resp = await fetch(`${baseURL}/fingerprints/qr-authentication/`, {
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
