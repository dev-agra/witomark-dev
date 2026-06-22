export interface QRScannerResult {
  cornerPoints: { x: number; y: number }[];
  data: string;
}

export interface CameraDimensions {
  width: number;
  height: number;
}

export interface AnalysisResults {
  authentication_result?: number;
  reference_id?: string;
}

export type ProductStatus =
  | "Active"
  | "Compromised"
  | "Calibration"
  | "Active_Test"
  | "Archived"
  | "Expired";

export interface Product {
  productName?: string;
  productDetails?: string;
  productImages?: string[];
  companyGenericImage?: string;
  status: ProductStatus | string;
  companyName?: string;
  companyLogo?: string;
  isLaminated?: boolean;
  cobranding?: boolean;
}

export interface ScanningSettings {
  FRAME_PROCESSING_INTERVAL: number;
  BLUR_THRESHOLD: number;
  TARGET_QR_SIZE: number;
  MIN_QR_SIZE: number;
  MAX_QR_SIZE: number;
  INITIAL_ZOOM_LEVEL: number;
  MAX_ZOOM: number;
  BLUR_HISTORY_SIZE: number;
  MIN_BLUR_THRESHOLD: number;
}

export type AuthVerdict =
  | "genuine"
  | "counterfeit"
  | "genuine_test"
  | "counterfeit_test"
  | "recorded"
  | "blurred"
  | "error"
  | "network_error"
  | null;
