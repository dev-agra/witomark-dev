// Aztec marker Details + Authentication APIs (Aztec_Backend_Spec.md). Both endpoints are public (no auth header).
//
//   GET  /api/fingerprints/aztec/<fingerprint_id>/   -> status, threshold, coefficient pair, company, product
//   POST /api/fingerprints/aztec-authentication/     -> { auth_result, reference_id }
//
// The marker's payload IS the fingerprint ID, so the scanner reads the marker first and then calls Details.
// Like SQR, the phone scores the frames (BER against the bits it derives from the ID) and the server judges
// the BER values; the BER itself is never returned.
//
// Aztec uses the STAGING backend directly, on purpose, until it ships to production (same as lib/wdm-api.ts).
// When it does, switch AZTEC_API_BASE_URL to `baseURL` from utils/constants like lib/sqr-api.ts.

import { request, normalizeProduct, SqrApiError, type SqrProduct } from '@/lib/sqr-api';
import { parsePairs } from '@/lib/wqr-api';
import { validatePair, type CoeffPair } from '@/lib/aztec/watermark';

export { SqrApiError as AztecApiError };

export const AZTEC_API_BASE_URL = 'https://staging-api.witomark.com/api';

/** Modules per side and watermark bits of an Aztec marker (fixed by the marker design). */
export const AZTEC_GRID = 20;
export const AZTEC_WATERMARK_BITS = AZTEC_GRID * AZTEC_GRID;

export type AztecStatus = 'Active' | 'Inactive' | 'Expired' | 'Calibration';
export type AztecAuthResult = 'genuine' | 'counterfeit' | 'blurred';

export interface AztecCompany {
  name: string;
  logo: string | null;
  website: string | null;
  email: string | null;
}

export interface AztecDetails {
  fingerprintId: string;
  /** 'Calibration' is a test fingerprint: scans work but are flagged. Returned even when not active, for the banner. */
  status: AztecStatus;
  /** BER (%) at or below which a frame passes; the scanner stops at the first such frame. */
  threshold: number;
  /** The DCT coefficient pair the watermark is read with ([u, v]: u = vertical frequency). */
  pair: CoeffPair;
  /** null when no company is linked (the server sends no Witomark fallback). */
  company: AztecCompany | null;
  product: SqrProduct | null;
}

export interface AztecFrameDetail {
  /** Watermark BER, percent. */
  wError: number;
  /** Alignment correlation of the frame (0 to 1). */
  rho: number;
  /** Time the frame took to align and read, in ms. */
  ms: number;
}

export interface AztecAuthRequest {
  aztec_id: string;
  /** BER (%) of each scored frame, in capture order. At most 200 (the scanner sends at most 20). */
  error_stream: number[];
  frame_details: AztecFrameDetail[];
  /** Informational: the limit the scan was judged against and the lowest BER. The server uses its own threshold. */
  wErrorThreshold: number;
  bestWError: number;
  latitude: number | null;
  longitude: number | null;
}

export interface AztecAuthResponse {
  result: AztecAuthResult;
  /** Shown as "Ref ID" on the result screen. */
  referenceId: string | null;
}

const KNOWN_STATUSES: AztecStatus[] = ['Active', 'Inactive', 'Expired', 'Calibration'];

export async function getAztecDetails(fingerprintId: string): Promise<AztecDetails> {
  const res = await request(`${AZTEC_API_BASE_URL}/fingerprints/aztec/${encodeURIComponent(fingerprintId)}/`);
  if (!res.ok) throw new SqrApiError(`details HTTP ${res.status}`, res.status);
  const b = await res.json();

  const threshold = Number(b.threshold);
  if (!Number.isFinite(threshold)) throw new SqrApiError('details response has no numeric threshold', res.status);
  // The marker is 20x20 modules with one bit per module; anything else is not something this scanner can read.
  if (Number(b.grid) !== AZTEC_GRID || Number(b.watermark_bits) !== AZTEC_WATERMARK_BITS) {
    throw new SqrApiError(`unsupported marker (grid ${JSON.stringify(b.grid)}, ${JSON.stringify(b.watermark_bits)} bits)`, 200);
  }
  // A list holding one pair today; the first is used.
  const pair = parsePairs(b.coeff_pairs)[0] as CoeffPair;
  const pairError = validatePair(pair);
  if (pairError) throw new SqrApiError(`details response has an unusable coefficient pair: ${pairError}`, 200);

  return {
    fingerprintId,
    // An unknown status string is treated as not usable rather than as Active.
    status: KNOWN_STATUSES.includes(b.status) ? b.status : 'Inactive',
    threshold,
    pair,
    company: b.company
      ? { name: String(b.company.name ?? ''), logo: b.company.logo || null, website: b.company.website || null, email: b.company.email || null }
      : null,
    product: normalizeProduct(b.product),
  };
}

export async function postAztecAuth(req: AztecAuthRequest): Promise<AztecAuthResponse> {
  const res = await request(`${AZTEC_API_BASE_URL}/fingerprints/aztec-authentication/`, {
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
  return { result: body.auth_result as AztecAuthResult, referenceId: ref === null ? null : String(ref) };
}
