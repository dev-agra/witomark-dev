// SDM (Secure Data Matrix) Company Details + Authenticate APIs — see
// SDM_API_Reference.md. Both endpoints are public (no auth header) and, like
// SQR, live on the staging backend only for now.

import { normalizeProduct, request, SQR_API_BASE_URL, SqrApiError, type SqrProduct } from '@/lib/sqr-api';
import type { FrameRecord } from '@/lib/watermark-scan/useWatermarkScanner';

export { SqrApiError as SdmApiError };

export type SdmAuthResult = 'genuine' | 'counterfeit' | 'blurred' | 'companyMismatch';

export interface SdmCompany {
  name: string;
  logo: string | null;
}

export interface SdmAuthRequest {
  sdm_id: string;
  company_id: string;
  /** BER (%) of every scored frame, in scan order. */
  error_stream: number[];
  frame_details: FrameRecord[];
  latitude: number | null;
  longitude: number | null;
}

export interface SdmAuthResponse {
  result: SdmAuthResult;
  product: SqrProduct | null;
}

/** The printed code encodes "SDM/<12-char id>" (A-Z, a-z, 0-9). */
export function sdmIdFromText(text: string): string | null {
  const m = text.match(/^SDM\/([A-Za-z0-9]{12})$/);
  return m ? m[1] : null;
}

export async function getSdmCompany(companyId: string): Promise<SdmCompany> {
  const res = await request(`${SQR_API_BASE_URL}/fingerprints/sdm-company-details/${encodeURIComponent(companyId)}/`);
  if (!res.ok) throw new SqrApiError(`company details HTTP ${res.status}`, res.status);
  const body = await res.json();
  // Docs: logo is stored as-is and may be relative — resolve against the API host.
  let logo: string | null = typeof body.logo === 'string' && body.logo ? body.logo : null;
  if (logo) {
    try {
      logo = new URL(logo, new URL(SQR_API_BASE_URL).origin).toString();
    } catch {
      logo = null;
    }
  }
  return { name: typeof body.name === 'string' ? body.name : '', logo };
}

export async function postSdmAuth(req: SdmAuthRequest): Promise<SdmAuthResponse> {
  const res = await request(`${SQR_API_BASE_URL}/fingerprints/sdm-authenticate/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (!res.ok) throw new SqrApiError(`auth HTTP ${res.status}`, res.status);
  const body = await res.json();
  if (!['genuine', 'counterfeit', 'blurred', 'companyMismatch'].includes(body.auth_result)) {
    throw new SqrApiError(`unexpected auth_result ${JSON.stringify(body.auth_result)}`, res.status);
  }
  return { result: body.auth_result as SdmAuthResult, product: normalizeProduct(body.product) };
}
