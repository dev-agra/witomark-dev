import bwipjs from "bwip-js/browser";
import { DM_MODULES } from "@/constants/scanner";

// Encode `data` as an 18×18 ECC200 Data Matrix and return its module grid
// (row-major, true = dark module). This mirrors how the QR flow regenerates the
// reference from the decoded payload via qrcodegen.
//
// ⚠️ MUST match the backend's DM generator (DM_CREATOR uses pylibdmtx / libdmtx).
// bwip-js is the JS port of BWIPP, which may encode differently from libdmtx.
// The debug overlay shows this `reference` next to the captured symbol so the
// match can be verified visually — if they don't line up, switch to a
// backend-provided matrix (USE_DM_REFERENCE in the page falls back to corner-only).
export function encodeDataMatrix(data: string): boolean[][] {
  const opts: Record<string, unknown> = {
    bcid: "datamatrix",
    text: data,
    version: `${DM_MODULES}x${DM_MODULES}`, // force the 18×18 symbol
  };
  // raw() returns the module bitmap; the `version` option isn't in the typed
  // signature, so call through a narrowed function type.
  const run = bwipjs.raw as (
    o: object,
  ) => Array<{ pixs: number[]; pixx: number; pixy: number }>;
  const result = run(opts);
  const sym = Array.isArray(result) ? result[0] : result;
  const { pixs, pixx, pixy } = sym;

  const grid: boolean[][] = [];
  for (let y = 0; y < pixy; y++) {
    const row: boolean[] = [];
    for (let x = 0; x < pixx; x++) row.push(pixs[y * pixx + x] === 1);
    grid.push(row);
  }
  return grid;
}
