// SQR v2 PoC backend API — the standalone demo service at sqr-v2-poc (see that repo's README),
// NOT the production SQR backend. Proves the private-key pattern + server-side raw-bit scoring
// end to end against the real camera/extraction pipeline. Swap POC_API_BASE if the deployment moves.
export const POC_API_BASE = "https://witomark-dev-backend-production.up.railway.app";

export interface PocGeneratedCode {
  fingerprint_id: string;
  url: string;
  status: string;
  threshold: number;
  black_mask: string;
  png_base64: string;
}

export type PocAuthResult = "genuine" | "counterfeit" | "blurred" | "continue";

export interface PocAuthResponse {
  auth_result: PocAuthResult;
  scan_id?: string;
  frames_so_far?: number;
}

export class PocApiError extends Error {
  status: number | null;
  constructor(message: string, status: number | null) {
    super(message);
    this.status = status;
  }
}

async function pocFetch<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${POC_API_BASE}${path}`, {
      ...init,
      headers: { "Content-Type": "application/json", ...init?.headers },
    });
  } catch {
    throw new PocApiError("network error reaching the PoC backend", null);
  }
  if (!res.ok) throw new PocApiError(`PoC backend ${path} returned ${res.status}`, res.status);
  return res.json() as Promise<T>;
}

export function generatePocCode(): Promise<PocGeneratedCode> {
  return pocFetch("/generate", { method: "POST", body: JSON.stringify({ status: "Active", threshold: 32.0 }) });
}

export function authenticatePoc(fingerprintId: string, bitStream: string[], blackMask: string[]): Promise<PocAuthResponse> {
  return pocFetch("/authenticate", {
    method: "POST",
    body: JSON.stringify({ fingerprint_id: fingerprintId, bit_stream: bitStream, black_mask: blackMask }),
  });
}
