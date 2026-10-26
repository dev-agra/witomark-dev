// WQR (Watermarked QR) Signature Details + Authenticate APIs — see
// WQR_API_Reference.md. Both endpoints are public (no auth header).
//
// WQR uses the STAGING backend directly, on purpose, until it ships to
// production (the endpoints are only documented for staging). When it does,
// switch WQR_API_BASE_URL to `baseURL` from utils/constants like lib/sqr-api.ts.

import { request, SqrApiError, normalizeProduct, type SqrProduct } from '@/lib/sqr-api';

export { SqrApiError as WqrApiError };

export const WQR_API_BASE_URL = 'https://staging-api.witomark.com/api';

export type WqrAuthResult = 'genuine' | 'counterfeit' | 'blurred' | 'companyMismatch';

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
  /** Watermark blocks per side. */
  gridSize: number;
  /** gridSize * 8: the square size to read the code at. */
  canonicalSize: number;
  /** gridSize^2: the length of every bit string sent. */
  bitCount: number;
  /** [[u1,v1],[u2,v2]] pairs; one today. u = row (vertical) frequency, v = column. */
  coeffPairs: number[][][];
  company: WqrCompany | null;
}

export interface WqrAuthRequest {
  signature_id: string;
  /** One 0/1 string per frame, each exactly bitCount long. */
  bit_stream: string[];
  /** Omitted when the text is over the server's 255-character limit (then `registered` comes back null). */
  qr_text?: string;
  frame_details: Record<string, unknown>[];
  latitude: number | null;
  longitude: number | null;
}

export interface WqrAuthResponse {
  result: WqrAuthResult;
  product: SqrProduct | null;
  /** true: qr_text matches a code generated under the signature; false: it matches none; null: no text sent. */
  registered: boolean | null;
}

/** 410 means the signature (or, on authenticate, the matched QR code) is Inactive/Expired. */
export class WqrGoneError extends SqrApiError {
  constructor(
    readonly what: 'signature' | 'code',
    message: string,
  ) {
    super(message, 410);
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parsePairs(raw: any): number[][][] {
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
  if (res.status === 410) throw new WqrGoneError('signature', 'signature is no longer active');
  if (!res.ok) throw new SqrApiError(`signature HTTP ${res.status}`, res.status);
  const b = await res.json();
  const gridSize = Number(b.grid_size);
  const bitCount = Number(b.bit_count);
  if (!Number.isInteger(gridSize) || gridSize < 1 || gridSize > 256 || bitCount !== gridSize * gridSize) {
    throw new SqrApiError(`signature has inconsistent grid_size/bit_count (${b.grid_size}/${b.bit_count})`, 200);
  }
  const threshold = Number(b.threshold);
  return {
    signatureId: String(b.signature_id ?? signatureId),
    name: String(b.name ?? ''),
    status: b.status === 'Calibration' ? 'Calibration' : 'Active',
    threshold: Number.isFinite(threshold) ? threshold : NaN,
    gridSize,
    canonicalSize: gridSize * 8,
    bitCount,
    coeffPairs: parsePairs(b.coeff_pairs),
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
    // "This signature is no longer active" vs "This QR code is no longer active"
    throw new WqrGoneError(/qr code/i.test(String(body?.error)) ? 'code' : 'signature', String(body?.error ?? 'no longer active'));
  }
  if (!res.ok) throw new SqrApiError(`auth HTTP ${res.status}`, res.status);
  const body = await res.json();
  if (!['genuine', 'counterfeit', 'blurred', 'companyMismatch'].includes(body.auth_result)) {
    throw new SqrApiError(`unexpected auth_result ${JSON.stringify(body.auth_result)}`, res.status);
  }
  return {
    result: body.auth_result as WqrAuthResult,
    product: normalizeProduct(body.product),
    registered: typeof body.registered === 'boolean' ? body.registered : null,
  };
}
