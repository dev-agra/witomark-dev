// SQR (Secure QR) Details + Authentication APIs — see sqr_api_docs_latest.md.
// Both endpoints are public (no auth header).

import type { FrameRecord } from '@/lib/watermark-scan/useWatermarkScanner';

// SQR always uses the STAGING backend, on purpose: the SQR endpoints exist
// only on staging-api (prod api.witomark.com returns 404 for them). This
// deliberately bypasses the env-driven `baseURL` in utils/constants. When
// SQR ships to the prod backend, switch back to `baseURL`.
export const SQR_API_BASE_URL = 'https://staging-api.witomark.com/api';

export type SqrStatus = 'Active' | 'Inactive' | 'Expired';
export type SqrAuthResult = 'genuine' | 'counterfeit' | 'blurred';

export interface SqrCompany {
  name?: string;
  logo?: string;
  website?: string;
  email?: string;
}

export interface SqrProduct {
  name?: string;
  /** First product image. The API sends `images: string[]` (the docs say `image: string`); both are read into this. */
  image?: string;
  description?: string;
  sku?: string;
}

export interface SqrDetails {
  status: SqrStatus;
  /** BER threshold, percent. */
  threshold: number;
  /** Backend returns Witomark's own details when no company is linked. */
  company: SqrCompany | null;
  product: SqrProduct | null;
}

export interface SqrAuthRequest {
  sqr_id: string;
  /** BER (%) of every scored frame, in scan order. */
  error_stream: number[];
  latitude: number | null;
  longitude: number | null;
  /** Docs ask only for dummy details; we send what the scanner measured per frame. */
  frame_details: FrameRecord[];
}

export class SqrApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
  ) {
    super(message);
  }
}

/** fetch() rejects (no HTTP status) on network loss and on CORS-blocked errors — both are a network problem to the user. */
export async function request(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch {
    throw new SqrApiError('network', null);
  }
}

/** Product as the Secure code APIs send it (`images: string[]`, though docs said `image`) -> first image. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normalizeProduct(p: any): SqrProduct | null {
  if (!p) return null;
  return {
    name: p.name ?? undefined,
    image: (Array.isArray(p.images) ? p.images.find((u: unknown) => typeof u === 'string' && u) : undefined) ?? p.image ?? undefined,
    description: p.description ?? undefined,
    sku: p.sku ?? undefined,
  };
}

/** SQR IDs are 8 characters; the QR encodes https://witomark.com/sqr/<id>. */
export function sqrIdFromText(text: string): string | null {
  const m = text.match(/\/sqr\/([A-Za-z0-9_-]{8})\/?$/);
  return m ? m[1] : null;
}

export async function getSqrDetails(sqrId: string): Promise<SqrDetails> {
  const res = await request(`${SQR_API_BASE_URL}/fingerprints/sqr/${encodeURIComponent(sqrId)}/`);
  if (!res.ok) throw new SqrApiError(`details HTTP ${res.status}`, res.status);
  const body = await res.json();
  const threshold = Number(body.threshold);
  if (!Number.isFinite(threshold)) throw new SqrApiError('details response has no numeric threshold', res.status);
  return { status: body.status, threshold, company: body.company ?? null, product: normalizeProduct(body.product) };
}

export interface SqrAuthResponse {
  result: SqrAuthResult;
  /** Shown as "Ref ID" on the result screen. Not in the documented response yet — null until backend adds it. */
  referenceId: string | null;
}

export async function postSqrAuth(req: SqrAuthRequest): Promise<SqrAuthResponse> {
  const res = await request(`${SQR_API_BASE_URL}/fingerprints/sqr-authentication/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(req),
  });
  if (!res.ok) throw new SqrApiError(`auth HTTP ${res.status}`, res.status);
  const body = await res.json();
  if (!['genuine', 'counterfeit', 'blurred'].includes(body.auth_result)) {
    throw new SqrApiError(`unexpected auth_result ${JSON.stringify(body.auth_result)}`, res.status);
  }
  const ref = body.reference_id ?? body.ref_id ?? null;
  return { result: body.auth_result as SqrAuthResult, referenceId: ref === null ? null : String(ref) };
}
