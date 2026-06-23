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

// ─── New batched endpoint ─────────────────────────────────────────────────────

type Logger = (msg: string) => void;

const BATCH_SIZE = 5;
const MAX_RETRIES = 2;           // 3 attempts × 8s + 3s backoff = ~27s < 30s session TTL
const BACKOFF_MS = [1000, 2000, 4000];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface BatchResponse {
  session_id: string;
  status: "accumulating" | "complete";
  final_auth_result?: string;
  reference_id?: string;
  frames_received?: number;
  frames_needed?: number;
  error?: string;
  maintenance?: boolean;
}

// Thrown when server returns 404 (session lost after a crash/restart).
class SessionLostError extends Error {}

export async function pollUntilMaintenanceOver(log?: Logger): Promise<void> {
  log?.("[MAINTENANCE] polling every 10s until server is back...");
  while (true) {
    await sleep(10000);
    try {
      const res = await fetch(`${baseURL}/maintenance/`, { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const data = await res.json();
        if (data.maintenance === false) {
          log?.("[MAINTENANCE] server back online");
          return;
        }
      }
    } catch {
      // Server still down — keep polling.
    }
  }
}

async function postBatch(
  body: Record<string, unknown>,
  attempt: number,
  log?: Logger,
): Promise<BatchResponse> {
  let res: Response;
  let data: BatchResponse;
  try {
    res = await fetch(`${baseURL}/fingerprints/qr-authentication/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    data = await res.json();
  } catch (err) {
    // Network error or 8 s timeout — retry with backoff.
    if (attempt < MAX_RETRIES) {
      log?.(`[API] network error, retry ${attempt + 1}/${MAX_RETRIES}`);
      await sleep(BACKOFF_MS[attempt]);
      return postBatch(body, attempt + 1, log);
    }
    throw err;
  }

  if (res.status === 200 || res.status === 202) return data;

  // Session lost (server restart) — caller resets sessionId and retries from batch 1.
  if (res.status === 404) throw new SessionLostError();

  // Client errors — payload problem, no point retrying.
  if (res.status === 400 || res.status === 410) {
    throw new Error(data.error ?? `HTTP ${res.status}`);
  }

  // 500 / unexpected — retry same batch, same session_id.
  if (attempt < MAX_RETRIES) {
    log?.(`[API] server error ${res.status}, retry ${attempt + 1}/${MAX_RETRIES}`);
    await sleep(BACKOFF_MS[attempt]);
    return postBatch(body, attempt + 1, log);
  }
  throw new Error(`Server error after ${MAX_RETRIES} retries (HTTP ${res.status})`);
}

export async function authenticateWithBatches(
  fingerprintId: string,
  frames: number[][],
  location: Coordinates,
  companyId?: string,
  log?: Logger,
): Promise<BatchResponse> {
  const encoded = encodeFrames(frames);
  const encodedFrames = encoded.frames as string[];
  const bits_per_frame = encoded.bits_per_frame as number;
  const frame_encoding = encoded.frame_encoding as string;
  const deviceName =
    typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 200) : undefined;

  let sessionId: string | undefined;
  let i = 0;
  let sessionRestarts = 0;

  while (i < encodedFrames.length) {
    const batchNum = Math.floor(i / BATCH_SIZE) + 1;
    const batchFrames = encodedFrames.slice(i, i + BATCH_SIZE);

    const body: Record<string, unknown> = {
      fingerprint_id: fingerprintId,
      latitude: location.latitude,
      longitude: location.longitude,
      frames: batchFrames,
      bits_per_frame,
      frame_encoding,
    };
    if (sessionId) body.session_id = sessionId;
    if (i === 0 && deviceName) body.device_name = deviceName;
    if (companyId) body.company_id = companyId;

    log?.(`[API] batch ${batchNum}/${Math.ceil(encodedFrames.length / BATCH_SIZE)} frames=${batchFrames.length} session=${sessionId ?? "null"}`);

    let result: BatchResponse;
    try {
      result = await postBatch(body, 0, log);
    } catch (err) {
      if (err instanceof SessionLostError && sessionRestarts < MAX_RETRIES) {
        log?.("[API] session lost — restarting from batch 1");
        sessionId = undefined;
        i = 0;
        sessionRestarts++;
        continue;
      }
      throw err;
    }

    sessionId = result.session_id;
    log?.(`[API] batch ${batchNum} → status=${result.status} received=${result.frames_received ?? "?"}`);

    if (result.status === "complete") return result;

    i += BATCH_SIZE;
  }

  throw new Error("Authentication incomplete after all frames sent");
}

