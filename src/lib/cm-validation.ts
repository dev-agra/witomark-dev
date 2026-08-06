import { VALID_CM_LETTERS } from "@/constants/cm";

// Parses the [fingerprintId, markerSizeLetter] pair out of a decoded Data
// Matrix payload printed next to the CM marker (the marker itself carries no
// data — see cm/id/page.tsx). Mirrors dm-validation.ts's parseParts: the
// payload is "{id}/{letter}", same shape /dm and /qr already use. A full
// "/cm/{id}/{letter}" URL is accepted too for forward compatibility with
// however the label ends up being printed.
export function parseParts(data: string): [string, string] | null {
  const trimmed = data.trim();
  try {
    const parts = new URL(trimmed).pathname.split("/").filter(Boolean);
    const offset = parts[0] === "cm" ? 1 : 0;
    const id = parts[offset];
    const letter = parts[offset + 1];
    if (id && letter) return [id, letter];
    return null;
  } catch {
    // not a URL — fall through to raw "{id}/{letter}" form
  }
  const parts = trimmed.split("/").filter(Boolean);
  const offset = parts[0] === "cm" ? 1 : 0;
  const id = parts[offset];
  const letter = parts[offset + 1];
  if (id && letter) return [id, letter];
  return null;
}

// Validates + normalizes a decoded payload into { id, letter }, or null if the
// payload doesn't parse or the letter isn't a known marker size.
export function resolveCmScan(data: string): { id: string; letter: string } | null {
  const parsed = parseParts(data);
  if (!parsed) return null;
  const [id, rawLetter] = parsed;
  const letter = rawLetter.toLowerCase();
  if (!VALID_CM_LETTERS.has(letter)) return null;
  return { id, letter };
}
