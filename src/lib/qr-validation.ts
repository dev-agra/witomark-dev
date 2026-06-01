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

// Returns the [slug, letter] pair from a full QR URL.
// QR codes always encode a full URL (e.g. https://witomark.com/PkP00mn5/d).
export function parseParts(qrData: string): [string, string] | null {
  try {
    const parts = new URL(qrData).pathname.split("/").filter(Boolean);
    const offset = parts[0] === "qr_testing" ? 1 : 0;
    const slug = parts[offset];
    const letter = parts[offset + 1];
    if (slug && letter) return [slug, letter];
    if (slug) return [slug, ""];
    return null;
  } catch {
    // Raw slug format: "m79Y1cf2/d"
    const parts = qrData.trim().split("/").filter(Boolean);
    if (parts.length === 2 && parts[0] && parts[1]) return [parts[0], parts[1]];
    return null;
  }
}

export function extractSlug(qrData: string): string {
  return parseParts(qrData)?.[0] ?? qrData;
}

export function extractGridSizeFromUrl(qrData: string): number | null {
  const letter = parseParts(qrData)?.[1];
  if (!letter) return null;
  return NOISE_LETTER_MAP[letter] ?? null;
}
