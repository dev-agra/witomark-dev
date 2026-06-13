// URL letter → noise grid (sub-pixel) dimension, mirroring QR's NOISE_LETTER_MAP.
// Source of truth: backend DM_GRID_DIM_TO_LETTER in the DM generator.
// The noise spans 6 modules but is sampled at this finer resolution, so each
// frame sends gridDim² values.
export const DM_LETTER_TO_GRID: Record<string, number> = {
  a: 66,
  b: 60,
  c: 54,
  d: 48,
  e: 42,
  f: 36,
  g: 30,
};

// Valid DM route letters — the letter must be one of these, else the URL is invalid.
export const VALID_DM_LETTERS = new Set(Object.keys(DM_LETTER_TO_GRID));

// Noise grid dimension for a given route letter (null if unknown).
export function gridDimForLetter(letter: string): number | null {
  return DM_LETTER_TO_GRID[letter] ?? null;
}

// Returns the [slug, letter] pair from a DM payload or URL.
// A 16×16 DM only holds a short code (~8 chars), so the scanned payload is
// typically the bare slug or "slug/letter" rather than a full URL. We also accept
// the full /dm/{slug}/{letter} URL form for completeness.
export function parseParts(data: string): [string, string] | null {
  try {
    // URL form, e.g. https://witomark.com/dm/m79Y1cf2/d
    const parts = new URL(data).pathname.split("/").filter(Boolean);
    const offset = parts[0] === "dm" ? 1 : 0;
    const slug = parts[offset];
    const letter = parts[offset + 1];
    if (slug && letter) return [slug, letter];
    if (slug) return [slug, ""];
    return null;
  } catch {
    // Raw short-code form: "m79Y1cf2/d", "dm/m79Y1cf2/d", or bare "m79Y1cf2"
    const parts = data.trim().split("/").filter(Boolean);
    const offset = parts[0] === "dm" ? 1 : 0;
    const slug = parts[offset];
    const letter = parts[offset + 1];
    if (slug && letter) return [slug, letter];
    if (slug) return [slug, ""];
    return null;
  }
}

export function extractSlug(data: string): string {
  return parseParts(data)?.[0] ?? data;
}
