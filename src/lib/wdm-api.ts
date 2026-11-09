// WDM (Watermarked Data Matrix) Signature Details + Authenticate APIs — see
// WDM_API_Reference.md. Both endpoints are public (no auth header). Same shape
// as WQR (lib/wqr-api.ts); the symbol is a square Data Matrix and its grid is
// its own module count.
//
// Like WQR, WDM uses the STAGING backend directly, on purpose, until it ships
// to production (the endpoints are only documented for staging).

import { request, SqrApiError } from '@/lib/sqr-api';
import { parsePairs, WqrGoneError, type WqrCompany } from '@/lib/wqr-api';

export { SqrApiError as WdmApiError, WqrGoneError as WdmGoneError };

export const WDM_API_BASE_URL = 'https://staging-api.witomark.com/api';

/** Modules per side of the Data Matrix sizes the server accepts (10x10 up to 40x40). */
export const WDM_GRIDS = [10, 12, 14, 16, 18, 20, 22, 24, 26, 32, 36, 40];

export type WdmAuthResult = 'genuine' | 'counterfeit' | 'blurred' | 'companyMismatch';
export type WdmCompany = WqrCompany;

export interface WdmSignature {
  signatureId: string;
  name: string;
  /** 'Calibration' is a test signature: scans work but are flagged. */
  status: 'Active' | 'Calibration';
  /** Information only — the server applies it. */
  threshold: number;
  /** Possible watermark grids (modules per side). A code's grid is its own module count. */
  gridSizes: number[];
  /** [[u1,v1],[u2,v2]] pairs; one today. u = row (vertical) frequency, v = column. */
  coeffPairs: number[][][];
  company: WdmCompany | null;
}

export interface WdmAuthRequest {
  signature_id: string;
  /** One 0/1 string per frame, each grid*grid long (the code's modules per side); all the same length. */
  bit_stream: string[];
  /** Optional and only recorded (not checked against anything). Omitted when over the server's 255-character limit. */
  dm_text?: string;
  frame_details: Record<string, unknown>[];
  latitude: number | null;
  longitude: number | null;
}

/** The server returns only the verdict ({ "auth_result": ... }). */
export interface WdmAuthResponse {
  result: WdmAuthResult;
}

export async function getWdmSignature(signatureId: string): Promise<WdmSignature> {
  const res = await request(`${WDM_API_BASE_URL}/fingerprints/wdm-signature/${encodeURIComponent(signatureId)}/`);
  if (res.status === 410) throw new WqrGoneError('signature is no longer active');
  if (!res.ok) throw new SqrApiError(`signature HTTP ${res.status}`, res.status);
  const b = await res.json();
  const gridSizes: number[] = Array.isArray(b.grid_sizes) ? b.grid_sizes.map(Number) : [];
  if (!gridSizes.length || !gridSizes.every((g) => WDM_GRIDS.includes(g))) {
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
    company: b.company
      ? { name: String(b.company.name ?? ''), logo: b.company.logo || null, website: b.company.website || null, email: b.company.email || null }
      : null,
  };
}

export async function postWdmAuth(req: WdmAuthRequest): Promise<WdmAuthResponse> {
  const res = await request(`${WDM_API_BASE_URL}/fingerprints/wdm-authenticate/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (res.status === 410) {
    const body = await res.json().catch(() => ({}));
    throw new WqrGoneError(String(body?.error ?? 'signature is no longer active'));
  }
  if (!res.ok) throw new SqrApiError(`auth HTTP ${res.status}`, res.status);
  const body = await res.json();
  if (!['genuine', 'counterfeit', 'blurred', 'companyMismatch'].includes(body.auth_result)) {
    throw new SqrApiError(`unexpected auth_result ${JSON.stringify(body.auth_result)}`, res.status);
  }
  return { result: body.auth_result as WdmAuthResult };
}
