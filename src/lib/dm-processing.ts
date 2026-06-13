import { DM_MODULES, DM_NOISE_OFFSET, DM_NOISE_DIM, DM_WARP_SIZE } from "@/constants/scanner";
import { encodeDataMatrix } from "@/lib/dm-codegen";

// Generate the reference DM canvas from the decoded payload (the 8-char id).
// Draws the 18×18 module grid at DM_WARP_SIZE and LEAVES THE NOISE BLOCK BLANK
// (modules [10..15]²) so ECC alignment isn't biased by the random noise — exactly
// like generateReferenceQRCanvas blanks the QR noise area.
export function generateReferenceDMCanvas(
  data: string,
  warpSize: number = DM_WARP_SIZE,
): HTMLCanvasElement {
  const cellSize = Math.floor(warpSize / DM_MODULES); // 720 / 18 = 40
  const nativeSize = DM_MODULES * cellSize;
  const grid = encodeDataMatrix(data);

  const native = document.createElement("canvas");
  native.width = nativeSize;
  native.height = nativeSize;
  const ctx = native.getContext("2d")!;
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, nativeSize, nativeSize);
  ctx.fillStyle = "black";
  for (let r = 0; r < DM_MODULES; r++) {
    for (let c = 0; c < DM_MODULES; c++) {
      // Skip the noise block — leave it blank for unbiased ECC alignment.
      if (
        r >= DM_NOISE_OFFSET &&
        r < DM_NOISE_OFFSET + DM_NOISE_DIM &&
        c >= DM_NOISE_OFFSET &&
        c < DM_NOISE_OFFSET + DM_NOISE_DIM
      ) {
        continue;
      }
      if (grid[r]?.[c]) {
        ctx.fillRect(c * cellSize, r * cellSize, cellSize, cellSize);
      }
    }
  }

  const warp = document.createElement("canvas");
  warp.width = warpSize;
  warp.height = warpSize;
  warp.getContext("2d")!.drawImage(native, 0, 0, warpSize, warpSize);
  native.remove();
  return warp;
}

// ---- Data Matrix (DM) noise extraction ----
//
// Mirrors the QR pipeline (lib/qr-processing.ts) but for the fixed 16×16-module
// DM geometry: the per-print noise is a 6×6 module block at module offset (8,8).
//
// The generic helpers — applyPerspectiveCorrection, binarizeCanvas,
// resizeToGridSize, extractBinaryArray — are geometry-agnostic and reused
// directly from lib/qr-processing.ts. Only the noise crop is DM-specific.
//
// ALIGNMENT NOTE (deferred reference step):
// QR refines alignment by ECC-warping the captured code onto a reference it
// regenerates from the decoded data (generateReferenceQRCanvas + eccAlignFullQR).
// For DM that reference must be byte-matched to the backend's ECC200 encoder,
// which isn't available yet — so we currently use "corner-only" alignment:
// applyPerspectiveCorrection squares the symbol from ZXing's 4 corner points and
// we crop the noise block directly. When the backend encoder is known, add
// generateReferenceDMCanvas + eccAlignDM and align the canonical DM here before
// the crop below. That is an additive change — nothing here needs to be rewritten.

// Crop the fixed 6×6-module noise block from a perspective-corrected DM canvas.
// The input is first normalised to the canonical DM_WARP_SIZE square so module
// boundaries fall on whole pixels regardless of the captured crop's size.
export function extractNoiseDM(
  dmCanvas: HTMLCanvasElement,
  warpSize: number = DM_WARP_SIZE,
): HTMLCanvasElement {
  const moduleSize = warpSize / DM_MODULES; // 720 / 18 = 40 px per module
  const offset = DM_NOISE_OFFSET * moduleSize; // 10 × 40 = 400
  const size = DM_NOISE_DIM * moduleSize; // 6 × 40 = 240

  const canonical = document.createElement("canvas");
  canonical.width = warpSize;
  canonical.height = warpSize;
  canonical
    .getContext("2d")!
    .drawImage(dmCanvas, 0, 0, warpSize, warpSize);

  const noise = document.createElement("canvas");
  noise.width = size;
  noise.height = size;
  noise
    .getContext("2d")!
    .drawImage(canonical, offset, offset, size, size, 0, 0, size, size);

  canonical.remove();
  return noise;
}
