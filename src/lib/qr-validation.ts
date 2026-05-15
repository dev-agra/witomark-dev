// Maps the grid-size letter in the QR URL path to the noise grid pixel size.
export const NOISE_LETTER_MAP: Record<string, number> = {
  a: 45,
  b: 60,
  c: 75,
  d: 90,
  e: 105,
  f: 120,
  g: 135,
  h: 150,
  i: 165,
  j: 180,
  k: 195,
  l: 210,
  m: 225,
  n: 240,
  o: 255,
  p: 270,
};

// Valid QR grid-size letters — the route letter must be one of these, else
// the URL is considered invalid and we render the inactive landing page.
export const VALID_QR_LETTERS = new Set(Object.keys(NOISE_LETTER_MAP));

// Anchored regex: alphanumeric slug only, optional letter suffix.
// Uses ^ and $ to prevent substring matches (e.g. embedded in a redirect URL).
const WITOMARK_QR_PATTERN =
  /^https:\/\/witomark\.com\/(qr_testing\/)?[A-Za-z0-9]{8}(\/[a-p])?$/;

export function isValidAlemeno(url: string): boolean {
  return WITOMARK_QR_PATTERN.test(url);
}

// Extract slug from a scanned QR URL (first path segment after optional qr_testing prefix).
// Handles both https://witomark.com/XXXXXXXX and https://witomark.com/qr_testing/XXXXXXXX
export function extractSlug(qrData: string): string {
  try {
    const parts = new URL(qrData).pathname.split("/").filter(Boolean);
    if (parts[0] === "qr_testing") return parts[1] ?? qrData;
    return parts[0] ?? qrData;
  } catch {
    return qrData;
  }
}

export function extractGridSizeFromUrl(qrData: string): number | null {
  try {
    const parts = new URL(qrData).pathname.split("/").filter(Boolean);
    const letter = parts[0] === "qr_testing" ? parts[2] : parts[1];
    if (!letter) return null;
    return NOISE_LETTER_MAP[letter] ?? null;
  } catch {
    return null;
  }
}
