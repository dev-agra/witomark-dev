// SQR (Secure QR) Details + Authentication APIs — see sqr_api_docs_latest.md.
// Both endpoints are public (no auth header).

import { baseURL } from '@/utils/constants';

// Secure QR / Secure DM API base: the app-wide env-driven `baseURL` (prod by
// default, staging-api on the staging deployment via NEXT_PUBLIC_API_BASE_URL),
// now that the SQR/SDM endpoints are on the prod backend too.
export const SQR_API_BASE_URL = baseURL;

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
  /** SQR + Noise. Older codes: nGrid null/0 -> noiseCheck false. Block and cyan mark positions are fixed (see sqr-hybrid.ts). */
  noiseCheck: boolean;
  /** Cells per side of the noise grid: 28, 56 or 112. */
  noiseGridSize: number | null;
  /** The 7x7-module noise block (top-left module); the watermark skips it. */
  noiseBlock: { row: number; col: number; modules: number } | null;
  /** Pass limits for the noise check; null = not set (not enforced). */
  noiseBerThreshold: number | null;
  noiseNccThreshold: number | null;
  cyanCheck: boolean;
  cyanMark: { col: number; row: number; modulesWide: number; modulesHigh: number } | null;
  /** Watermark bits compared (792 for noise codes, else the whole code). Information only. */
  watermarkBits: number | null;
}

/** One scored frame, as the backend wants it. It decides genuine/counterfeit/blurred from these and its own thresholds. */
export interface SqrFrameDetail {
  /** Watermark BER, percent. */
  wError: number;
  /** Noise BER, percent (null: not a noise code). */
  nError: number | null;
  nNCC: number | null;
  /** Cyan found (null: no colour check). */
  colorPresent: boolean | null;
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
  /** The limits the scan was judged against (from the Details API) and the best value over all frames. */
  wErrorThreshold: number;
  bestWError: number;
  nErrorThreshold: number | null;
  bestNError: number | null;
  nNCCThreshold: number | null;
  bestNNCC: number | null;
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

/** SQR IDs are 8 characters; the QR encodes https://witomark.com/sqr/<id>. */
export function sqrIdFromText(text: string): string | null {
  const m = text.match(/\/sqr\/([A-Za-z0-9_-]{8})\/?$/);
  return m ? m[1] : null;
}

// Fixed positions of the noise block and cyan mark (the backend no longer sends them).
const NOISE_BLOCK = { row: 9, col: 11, modules: 7 };
const CYAN_MARK = { col: 0, row: 18, modulesWide: 2, modulesHigh: 3 };

export async function getSqrDetails(sqrId: string): Promise<SqrDetails> {
  const res = await request(`${SQR_API_BASE_URL}/fingerprints/sqr/${encodeURIComponent(sqrId)}/`);
  if (!res.ok) throw new SqrApiError(`details HTTP ${res.status}`, res.status);
  const body = await res.json();
  // New keys (wThreshold, nGrid, nThreshold, nNCCThreshold, colorCheck); the older snake_case ones are read as a fallback.
  const threshold = Number(body.wThreshold ?? body.threshold);
  if (!Number.isFinite(threshold)) throw new SqrApiError('details response has no numeric threshold', res.status);
  const num = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const grid = num(body.nGrid ?? body.noise_grid_size);
  const noiseCheck = grid !== null && grid > 0;
  const colorCheck = (body.colorCheck ?? body.cyan_check) === true;
  return {
    status: body.status,
    threshold,
    company: body.company ?? null,
    product: normalizeProduct(body.product),
    noiseCheck,
    noiseGridSize: noiseCheck ? grid : null,
    noiseBlock: noiseCheck ? NOISE_BLOCK : null,
    noiseBerThreshold: num(body.nThreshold ?? body.noise_ber_threshold),
    noiseNccThreshold: num(body.nNCCThreshold ?? body.noise_ncc_threshold),
    cyanCheck: colorCheck,
    cyanMark: colorCheck ? CYAN_MARK : null,
    watermarkBits: num(body.watermark_bits),
  };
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
