import type { ScanningSettings } from "@/types/scanner";

export const SETTINGS: ScanningSettings = {
  FRAME_PROCESSING_INTERVAL: 30,
  BLUR_THRESHOLD: 999,
  MIN_BLUR_THRESHOLD: 14,
  TARGET_QR_SIZE: 700,
  MIN_QR_SIZE: 600,
  MAX_QR_SIZE: 800,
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
