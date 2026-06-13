/* eslint-disable @typescript-eslint/no-explicit-any -- OpenCV loaded at runtime via WASM; its Mat/API types have no bundled TypeScript definitions */
import { qrcodegen } from "@/lib/qrcodegen";
import type { QRScannerResult } from "@/types/scanner";
import { QR_MODULES, NOISE_MODULES_DIM, WARP_SIZE } from "@/constants/scanner";

// Generate the reference QR canvas from a URL.
// Uses qrcode-generator (same lib as backend) with version 5, error correction H.
// Draws QR modules at cellSize px each, leaves the noise area blank (white),
// then scales the result to WARP_SIZE for ECC alignment.
export function generateReferenceQRCanvas(url: string): HTMLCanvasElement {
  const cellSize = Math.floor(WARP_SIZE / QR_MODULES);
  const nativeSize = QR_MODULES * cellSize;
  const startModY = Math.floor((QR_MODULES - NOISE_MODULES_DIM) / 2);

  // Mirror backend exactly: version=5, ECC=HIGH, mask=-1 (auto), boostEcl=false
  const segs = qrcodegen.QrSegment.makeSegments(url);
  const qr = qrcodegen.QrCode.encodeSegments(
    segs,
    qrcodegen.QrCode.Ecc.HIGH,
    5,     // minVersion
    5,     // maxVersion — forces version 5
    -1,    // mask = auto-select (same as backend mask=-1)
    false, // boostEcl = false (same as backend boostecl=False)
  );

  const native = document.createElement("canvas");
  native.width = nativeSize;
  native.height = nativeSize;
  const ctx = native.getContext("2d")!;
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, nativeSize, nativeSize);
  ctx.fillStyle = "black";
  for (let r = 0; r < QR_MODULES; r++) {
    for (let c = 0; c < QR_MODULES; c++) {
      // Skip noise area — leave it blank for ECC alignment
      if (
        r >= startModY &&
        r < startModY + NOISE_MODULES_DIM &&
        c < NOISE_MODULES_DIM
      )
        continue;
      // getModule(x, y) where x=col, y=row
      if (qr.getModule(c, r)) {
        ctx.fillRect(c * cellSize, r * cellSize, cellSize, cellSize);
      }
    }
  }

  const warp = document.createElement("canvas");
  warp.width = WARP_SIZE;
  warp.height = WARP_SIZE;
  warp.getContext("2d")!.drawImage(native, 0, 0, WARP_SIZE, WARP_SIZE);
  native.remove();
  return warp;
}

// ECC-align an input QR canvas against the reference.
// Falls back to a plain resize if findTransformECC fails.
export function eccAlignFullQR(
  refCanvas: HTMLCanvasElement,
  inputCanvas: HTMLCanvasElement,
  warpSize: number = WARP_SIZE, // override for non-QR symbols (e.g. DM at 720)
): HTMLCanvasElement {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- OpenCV loaded at runtime via WASM
  const cv = (window as any).cv;

  let refMat: any = null,
    inputMat: any = null,
    inputResized: any = null;
  let refGray: any = null,
    inputResizedGray: any = null;
  let refFloat: any = null,
    inputFloat: any = null;
  let warpMatrix: any = null,
    alignedMat: any = null,
    emptyMask: any = null;

  try {
    refMat = cv.imread(refCanvas);
    inputMat = cv.imread(inputCanvas);

    inputResized = new cv.Mat();
    cv.resize(inputMat, inputResized, new cv.Size(warpSize, warpSize));

    refGray = new cv.Mat();
    cv.cvtColor(refMat, refGray, cv.COLOR_RGBA2GRAY);

    inputResizedGray = new cv.Mat();
    cv.cvtColor(inputResized, inputResizedGray, cv.COLOR_RGBA2GRAY);

    refFloat = new cv.Mat();
    inputFloat = new cv.Mat();
    refGray.convertTo(refFloat, cv.CV_32F);
    inputResizedGray.convertTo(inputFloat, cv.CV_32F);

    const criteria = new cv.TermCriteria(
      cv.TERM_CRITERIA_EPS | cv.TERM_CRITERIA_COUNT,
      50,
      1e-2,
    );

    let eccOk = false;
    emptyMask = new cv.Mat();
    try {
      warpMatrix = cv.Mat.eye(2, 3, cv.CV_32F);
      cv.findTransformECC(
        refFloat,
        inputFloat,
        warpMatrix,
        cv.MOTION_EUCLIDEAN,
        criteria,
        emptyMask,
        5,
      );
      eccOk = true;
    } catch {
      /* fallback to resize-only */
    }

    alignedMat = new cv.Mat();
    if (eccOk) {
      cv.warpAffine(
        inputResized,
        alignedMat,
        warpMatrix,
        new cv.Size(warpSize, warpSize),
        cv.INTER_LINEAR | cv.WARP_INVERSE_MAP,
      );
    } else {
      inputResized.copyTo(alignedMat);
    }

    const resultCanvas = document.createElement("canvas");
    cv.imshow(resultCanvas, alignedMat);
    return resultCanvas;
  } catch (e) {
    console.error("[eccAlignFullQR] error:", e);
    const fallback = document.createElement("canvas");
    fallback.width = warpSize;
    fallback.height = warpSize;
    fallback.getContext("2d")!.drawImage(inputCanvas, 0, 0, warpSize, warpSize);
    return fallback;
  } finally {
    [
      refMat,
      inputMat,
      inputResized,
      refGray,
      inputResizedGray,
      refFloat,
      inputFloat,
      warpMatrix,
      alignedMat,
      emptyMask,
    ].forEach((m) => {
      try {
        if (m) m.delete();
      } catch {
        /* ignore cleanup errors */
      }
    });
  }
}

// Extract the 15×15-module noise region from an aligned QR canvas.
export function extractNoise324(alignedQR: HTMLCanvasElement): HTMLCanvasElement {
  const MODULE_SIZE = WARP_SIZE / QR_MODULES;
  const pixelY = Math.round(11 * MODULE_SIZE);
  const pixelSize = Math.round(15 * MODULE_SIZE);
  const c = document.createElement("canvas");
  c.width = pixelSize;
  c.height = pixelSize;
  c.getContext("2d")!.drawImage(
    alignedQR,
    0,
    pixelY,
    pixelSize,
    pixelSize,
    0,
    0,
    pixelSize,
    pixelSize,
  );
  return c;
}

// Adaptive-threshold binarize a canvas using OpenCV.
// blockSize/C default to QR's tuning (11, 3); DM passes (17, 1).
export function binarizeCanvas(
  canvas: HTMLCanvasElement,
  blockSize: number = 11,
  C: number = 3,
): HTMLCanvasElement {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- OpenCV loaded at runtime via WASM
  const cv = (window as any).cv;

  const w = canvas.width,
    h = canvas.height;
  let src: any = null,
    grayMat: any = null,
    dst: any = null;
  try {
    src = cv.matFromImageData(canvas.getContext("2d")!.getImageData(0, 0, w, h));
    grayMat = new cv.Mat();
    cv.cvtColor(src, grayMat, cv.COLOR_RGBA2GRAY);
    dst = new cv.Mat();
    cv.adaptiveThreshold(
      grayMat,
      dst,
      255,
      cv.ADAPTIVE_THRESH_GAUSSIAN_C,
      cv.THRESH_BINARY,
      blockSize,
      C,
    );
    const out = document.createElement("canvas");
    cv.imshow(out, dst);
    return out;
  } finally {
    [src, grayMat, dst].forEach((m) => {
      try {
        if (m) m.delete();
      } catch {
        /* ignore cleanup errors */
      }
    });
  }
}

// Resize a canvas to the noise grid size (driven by the per-QR gridSizeRef).
export function resizeToGridSize(
  canvas: HTMLCanvasElement,
  gridSize: number,
): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = gridSize;
  c.height = gridSize;
  c.getContext("2d")!.drawImage(canvas, 0, 0, gridSize, gridSize);
  return c;
}

// Convert a canvas to a flat binary array (1 = light pixel, 0 = dark pixel).
export function extractBinaryArray(canvas: HTMLCanvasElement): number[] {
  const ctx = canvas.getContext("2d")!;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const result: number[] = [];
  for (let i = 0; i < data.length; i += 4) {
    result.push(data[i] > 128 ? 1 : 0);
  }
  return result;
}

// Apply perspective correction to align the QR region in a source canvas.
export function applyPerspectiveCorrection(
  sourceCanvas: HTMLCanvasElement,
  result: QRScannerResult,
): HTMLCanvasElement | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- OpenCV loaded at runtime via WASM
  const cv = (window as any).cv;

  if (!cv) {
    console.error("[PerspCorr] OpenCV not available");
    return null;
  }

  if (!result?.cornerPoints || result.cornerPoints.length !== 4) {
    console.error("[PerspCorr] Invalid corner points:", result?.cornerPoints);
    return null;
  }

  const ctx = sourceCanvas.getContext("2d");
  if (!ctx) {
    console.error("[PerspCorr] Failed to get canvas context");
    return null;
  }

  const points = [...result.cornerPoints];
  const [topLeft, topRight, bottomRight, bottomLeft] = points;

  const srcPointsArray = new Float32Array([
    topLeft.x,
    topLeft.y,
    topRight.x,
    topRight.y,
    bottomRight.x,
    bottomRight.y,
    bottomLeft.x,
    bottomLeft.y,
  ]);

  const width = Math.max(
    Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y),
    Math.hypot(bottomRight.x - bottomLeft.x, bottomRight.y - bottomLeft.y),
  );

  const height = Math.max(
    Math.hypot(bottomLeft.x - topLeft.x, bottomLeft.y - topLeft.y),
    Math.hypot(bottomRight.x - topRight.x, bottomRight.y - topRight.y),
  );

  const finalSize = Math.ceil(Math.max(width, height));

  if (finalSize <= 0 || !Number.isFinite(finalSize) || finalSize > 4000) {
    console.error(`[PerspCorr] Invalid finalSize: ${finalSize}`);
    return null;
  }

  const dstPointsArray = new Float32Array([
    0, 0, finalSize, 0, finalSize, finalSize, 0, finalSize,
  ]);

  let srcPoints: any,
    dstPoints: any,
    perspectiveMatrix: any,
    src: any,
    dst: any;
  try {
    srcPoints = cv.matFromArray(4, 1, cv.CV_32FC2, srcPointsArray);
    dstPoints = cv.matFromArray(4, 1, cv.CV_32FC2, dstPointsArray);
    perspectiveMatrix = cv.getPerspectiveTransform(srcPoints, dstPoints);

    const imgData = ctx.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
    src = cv.matFromImageData(imgData);

    dst = new cv.Mat();
    cv.warpPerspective(
      src,
      dst,
      perspectiveMatrix,
      new cv.Size(finalSize, finalSize),
    );

    const outputCanvas = document.createElement("canvas");
    outputCanvas.width = finalSize;
    outputCanvas.height = finalSize;
    cv.imshow(outputCanvas, dst);
    return outputCanvas;
  } catch (e) {
    console.error("[PerspCorr] Error:", e);
    return null;
  } finally {
    [src, dst, srcPoints, dstPoints, perspectiveMatrix].forEach((m) => {
      try {
        if (m) m.delete();
      } catch {
        /* ignore cleanup errors */
      }
    });
  }
}
