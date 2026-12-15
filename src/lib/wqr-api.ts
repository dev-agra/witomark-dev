// WQR (Watermarked QR) Signature Details + Authenticate APIs — see
// WQR_API_Reference.md. Both endpoints are public (no auth header).
//
// WQR uses the app-wide env-driven `baseURL` (prod by default, staging-api on
// the staging deployment via NEXT_PUBLIC_API_BASE_URL), like lib/sqr-api.ts.

import { request, SqrApiError } from '@/lib/sqr-api';
import { baseURL } from '@/utils/constants';

export { SqrApiError as WqrApiError };

export const WQR_API_BASE_URL = baseURL;

// 'recorded': a Calibration signature — the frames were saved, nothing judged (only when black_mask is sent).
export type WqrAuthResult = 'genuine' | 'counterfeit' | 'blurred' | 'recorded' | 'companyMismatch';
/** Grouped scan (WQR_Grouped_Scan_Frontend.md): 'continue' = no frame passed yet, send the next group. Never on final. */
export type WqrGroupResult = WqrAuthResult | 'continue';

export interface WqrCompany {
  name: string;
  logo: string | null;
  website: string | null;
  email: string | null;
}

export interface WqrSignature {
  signatureId: string;
  name: string;
  /** 'Calibration' is a test signature: scans work but are flagged. */
  status: 'Active' | 'Calibration';
  /** Information only — the server applies it. */
  threshold: number;
  /** Possible watermark grids (modules per side of QR v1-v5). A code's grid is its own module count. */
  gridSizes: number[];
  /** [[u1,v1],[u2,v2]] pairs; one today. u = row (vertical) frequency, v = column. */
  coeffPairs: number[][][];
  /** The signature's seed: reference bits = mulberry32(djb2(seed)), grid*grid draws. null if the server didn't send one. */
  seed: string | null;
  company: WqrCompany | null;
}

export interface WqrAuthRequest {
  signature_id: string;
  /** Grouped scan: one id for the whole scan, the same in every group (1-64 chars). */
  scan_id?: string;
  /** Grouped scan: true on the closing group; the server then judges every frame of the scan. */
  final?: boolean;
  /** One 0/1 string per frame, each grid*grid long (the code's modules per side); all the same length. Max 100 frames. */
  bit_stream: string[];
  /**
   * One string per frame, same length as its bits: "1" = black module. The server scores only these
   * (the watermark is in the black modules only), so the seed never leaves the backend.
   */
  black_mask: string[];
  /** Optional and only recorded (not matched against anything). Omitted when over the server's 255-character limit. */
  qr_text?: string;
  frame_details: Record<string, unknown>[];
  /** Left out when unknown: in a grouped scan the server keeps the first value it gets. */
  latitude?: number | null;
  longitude?: number | null;
}

export interface WqrAuthResponse {
  result: WqrGroupResult;
  /** Shown as "Ref ID" on the result screen. */
  referenceId: string | null;
}

/** 410 means the signature is Inactive or Expired (both endpoints). */
export class WqrGoneError extends SqrApiError {
  constructor(message: string) {
    super(message, 410);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parsePairs(raw: any): number[][][] {
  const ok =
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.every(
      (p: unknown) =>
        Array.isArray(p) &&
        p.length === 2 &&
        p.every((c) => Array.isArray(c) && c.length === 2 && c.every((n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 7)),
    );
  if (!ok) throw new SqrApiError('signature has invalid coeff_pairs', 200);
  return raw;
}

export async function getWqrSignature(signatureId: string): Promise<WqrSignature> {
  const res = await request(`${WQR_API_BASE_URL}/fingerprints/wqr-signature/${encodeURIComponent(signatureId)}/`);
  if (res.status === 410) throw new WqrGoneError('signature is no longer active');
  if (!res.ok) throw new SqrApiError(`signature HTTP ${res.status}`, res.status);
  const b = await res.json();
  const gridSizes: number[] = Array.isArray(b.grid_sizes) ? b.grid_sizes.map(Number) : [];
  if (!gridSizes.length || !gridSizes.every((g) => Number.isInteger(g) && g >= 21 && g <= 177)) {
    throw new SqrApiError(`signature has invalid grid_sizes (${JSON.stringify(b.grid_sizes)})`, 200);
  }
  const threshold = Number(b.threshold);
  return {
    signatureId: String(b.signature_id ?? signatureId),
    name: String(b.name ?? ''),
    status: b.status === 'Calibration' ? 'Calibration' : 'Active',
    threshold: Number.isFinite(threshold) ? threshold : NaN,
    gridSizes,
    coeffPairs: parsePairs(b.coeff_pairs),
    seed: typeof b.seed === 'string' && b.seed ? b.seed : null,
    company: b.company
      ? { name: String(b.company.name ?? ''), logo: b.company.logo || null, website: b.company.website || null, email: b.company.email || null }
      : null,
  };
}

export async function postWqrAuth(req: WqrAuthRequest): Promise<WqrAuthResponse> {
  const res = await request(`${WQR_API_BASE_URL}/fingerprints/wqr-authenticate/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (res.status === 410) {
    const body = await res.json().catch(() => ({}));
    throw new WqrGoneError(String(body?.error ?? 'signature is no longer active'));
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new SqrApiError(`auth HTTP ${res.status}${err?.error ? `: ${err.error}` : ''}`, res.status);
  }
  const body = await res.json();
  if (!['genuine', 'counterfeit', 'blurred', 'recorded', 'companyMismatch', 'continue'].includes(body.auth_result)) {
    throw new SqrApiError(`unexpected auth_result ${JSON.stringify(body.auth_result)}`, res.status);
  }
  const ref = body.reference_id ?? null;
  if (body.auth_result === 'continue' && req.final) throw new SqrApiError('server answered continue to the final group', res.status);
  return { result: body.auth_result as WqrGroupResult, referenceId: ref === null ? null : String(ref) };
}
