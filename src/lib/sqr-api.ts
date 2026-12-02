// SQR (Secure QR) Details + Authentication APIs — see SQR_API_Sample_Responses.md (new SQR, v5-H black-module watermark).
// Both endpoints are public (no auth header).

import { baseURL } from '@/utils/constants';

// Secure QR / Secure DM API base: the app-wide env-driven `baseURL` (prod by
// default, staging-api on the staging deployment via NEXT_PUBLIC_API_BASE_URL),
// now that the SQR/SDM endpoints are on the prod backend too.
export const SQR_API_BASE_URL = baseURL;

export type SqrStatus = 'Active' | 'Inactive' | 'Expired' | 'Calibration';
// 'recorded': the code is in Calibration status — the backend saved this scan as calibration values.
export type SqrAuthResult = 'genuine' | 'counterfeit' | 'blurred' | 'recorded';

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

/** Cyan box position, in modules (top-left module, then size). */
export interface SqrCyanMark {
  col: number;
  row: number;
  modulesWide: number;
  modulesHigh: number;
}

export interface SqrDetails {
  status: SqrStatus;
  /** Watermark BER threshold (%): a frame passes at or below it. */
  threshold: number;
  /** Backend returns Witomark's own details when no company is linked. */
  company: SqrCompany | null;
  product: SqrProduct | null;
  /** Check that the cyan box is really printed in colour (colorCheck). */
  cyanCheck: boolean;
  cyanMark: SqrCyanMark | null;
}

/** One scored frame, as the backend wants it. It decides genuine/counterfeit/blurred from these and its own threshold. */
export interface SqrFrameDetail {
  /** Watermark BER (%) over the first 600 black modules. */
  wError: number;
  /** Average signed DCT coefficient difference over the same 600 modules (bit on the wrong side counts negative). */
  avgDiff: number;
  /** Cyan found. Sent only for codes with the cyan check. */
  colorPresent?: boolean;
  /** Not measured yet: random placeholder values (see dummyMetrics). */
  entropy: number;
  psnr: number;
  mse: number;
  ssim: number;
}

/** Placeholder image-quality numbers until the real ones are measured: random, in plausible ranges. */
export function dummyMetrics() {
  const r = (lo: number, hi: number) => Number((lo + Math.random() * (hi - lo)).toFixed(2));
  return { entropy: r(5.5, 7.9), psnr: r(25, 45), mse: r(10, 300), ssim: r(0.7, 0.99) };
}

export interface SqrAuthRequest {
  sqr_id: string;
  latitude: number | null;
  longitude: number | null;
  /** 1 to 200 frames. */
  frame_details: SqrFrameDetail[];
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

/** SQR IDs are 8 characters. The QR encodes https://witomark.com/sqr/<id> (a bare 8-character ID is accepted too). */
export function sqrIdFromText(text: string): string | null {
  const m = text.match(/\/sqr\/([A-Za-z0-9_-]{8})\/?$/) ?? text.match(/^([A-Za-z0-9_-]{8})$/);
  return m ? m[1] : null;
}

export async function getSqrDetails(sqrId: string): Promise<SqrDetails> {
  const res = await request(`${SQR_API_BASE_URL}/fingerprints/sqr/${encodeURIComponent(sqrId)}/`);
  if (!res.ok) throw new SqrApiError(`details HTTP ${res.status}`, res.status);
  const body = await res.json();
  const threshold = Number(body.wThreshold);
  if (!Number.isFinite(threshold)) throw new SqrApiError('details response has no numeric wThreshold', res.status);
  const m = body.cyanMark;
  const markOk = m && [m.col, m.row, m.modulesWide, m.modulesHigh].every((v) => Number.isInteger(v) && v >= 0) && m.modulesWide > 0 && m.modulesHigh > 0;
  const cyanCheck = body.colorCheck === true;
  // A cyan-check code without a usable box position can't be checked on the phone; the backend then fails it (no colorPresent).
  return {
    status: body.status,
    threshold,
    company: body.company ?? null,
    product: normalizeProduct(body.product),
    cyanCheck,
    cyanMark: cyanCheck && markOk ? { col: m.col, row: m.row, modulesWide: m.modulesWide, modulesHigh: m.modulesHigh } : null,
  };
}

export interface SqrAuthResponse {
  result: SqrAuthResult;
  /** Shown as "Ref ID" on the result screen. */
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
  if (!['genuine', 'counterfeit', 'blurred', 'recorded'].includes(body.auth_result)) {
    throw new SqrApiError(`unexpected auth_result ${JSON.stringify(body.auth_result)}`, res.status);
  }
  const ref = body.reference_id ?? body.ref_id ?? null;
  return { result: body.auth_result as SqrAuthResult, referenceId: ref === null ? null : String(ref) };
}
