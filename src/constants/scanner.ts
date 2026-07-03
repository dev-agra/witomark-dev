import type { ScanningSettings } from "@/types/scanner";

export const SETTINGS: ScanningSettings = {
  FRAME_PROCESSING_INTERVAL: 60,
  BLUR_THRESHOLD: 999,
  MIN_BLUR_THRESHOLD: 14,
  TARGET_QR_SIZE: 950,
  MIN_QR_SIZE: 900,
  MAX_QR_SIZE: 1000,
  INITIAL_ZOOM_LEVEL: 2,
  MAX_ZOOM: 8,
  BLUR_HISTORY_SIZE: 20,
};

export const MIN_CAMERA_RESOLUTION = 3000;

// Version 5 QR = 37×37 modules
export const QR_MODULES = 37;

// Number of QR modules occupied by the noise area
export const NOISE_MODULES_DIM = 15;

// 37 * 19 = 703, perfect multiple of QR_MODULES for clean alignment
export const WARP_SIZE = 703;

// Need enough frames for accurate blur assessment
export const MAX_BER_FRAMES = 20;

// Max dimension for the downscaled detection canvas fed to ZXing.
// ZXing only needs corner points — this canvas is never used for noise extraction.
// At 1200px, a 600px MIN_QR_SIZE maps to ~240px at detection scale, well within ZXing's range.
export const ZXING_DETECTION_SIZE = 1200;

// ---- Data Matrix (DM) ----
// Matches the backend generator (DM_CREATOR, pylibdmtx ECC200).
// The symbol is 18×18 modules. The per-print noise spans a 6×6-module block
// anchored to the bottom-right interior, ending one module before the right/
// bottom finder: start = DM_MODULES - 2 - DM_NOISE_DIM  → modules [10..15].
// The noise is rendered at sub-module resolution; the URL letter (a–g) selects
// that grid size — see DM_LETTER_TO_GRID in lib/dm-validation.ts. So, like QR,
// the noise sent per frame is noise_grid_dim² values (NOT raw 6×6).
export const DM_MODULES = 18;
export const DM_NOISE_DIM = 6; // noise spans 6×6 modules
export const DM_NOISE_OFFSET = DM_MODULES - 2 - DM_NOISE_DIM; // = 10
// Canonical square the detected DM is warped to before noise extraction.
// 18 × 40 = 720 — a clean multiple of DM_MODULES for crisp module boundaries.
export const DM_WARP_SIZE = 720;
