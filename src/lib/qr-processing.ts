/* eslint-disable @typescript-eslint/no-explicit-any -- OpenCV loaded at runtime via WASM; its Mat/API types have no bundled TypeScript definitions */
import { qrcodegen } from "@/lib/qrcodegen";
import type { QRScannerResult } from "@/types/scanner";
import { QR_MODULES, NOISE_MODULES_DIM, WARP_SIZE } from "@/constants/scanner";
import { cvTracker } from "@/lib/cv-utils";

// findTransformECC throws (cv::Error::StsNoConv) whenever it fails to converge.
// On some devices/images it fails on every frame, and each thrown C++ exception
// leaks WASM heap memory — emscripten cannot free exceptions caught in JS unless
// opencv.js was built with EXPORT_EXCEPTION_HANDLING_HELPERS (it is not). Twenty
// throws per scan progressively exhaust the heap and, after ~15 scans, even
// unrelated allocations (e.g. perspective correction) start failing. To bound the
// leak we count consecutive ECC non-convergences and, past a small threshold,
// stop attempting ECC for the rest of the page session and use the resize-only
// fallback, which is functionally equivalent for these scans. Any single success
// resets the counter, so devices where ECC genuinely works keep using it.
let eccConsecutiveFailures = 0;
let eccDisabledForSession = false;
let eccErrorLogged = false; // log the decoded ECC failure reason only once per session
let eccCriteriaLogged = false; // log the resolved criteria.type once, to confirm the fix is live
const ECC_FAILURE_LIMIT = 5;

// When opencv.js (a C++/WASM build) throws, the JS catch receives a bare heap
// pointer (a number), not an Error — so .message is undefined and String() just
// prints the address. cv.exceptionFromPtr turns that pointer into the real
// cv::Exception so we can see the actual reason (e.g. "did not converge" vs an
// argument/overload error). Used for one-shot diagnostics; safe if unavailable.
function decodeCvException(cv: any, err: unknown): string {
  try {
    if (typeof err === "number" && cv?.exceptionFromPtr) {
      return cv.exceptionFromPtr(err).msg ?? String(err);
    }
  } catch {
    /* fall through to best-effort string */
  }
  return (err as Error)?.message ?? String(err);
}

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
  logFn?: (msg: string) => void,
): HTMLCanvasElement {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- OpenCV loaded at runtime via WASM
  const cv = (window as any).cv;

  const { track, cleanup } = cvTracker();
  try {
    const inputMat = track(cv.imread(inputCanvas));

    const inputResized = track(new cv.Mat());
    cv.resize(inputMat, inputResized, track(new cv.Size(warpSize, warpSize)));

    const alignedMat = track(new cv.Mat());
    let eccOk = false;

    // Skip ECC entirely once it has proven it won't converge on this device —
    // every attempt would otherwise throw and leak a C++ exception (see note at
    // top of file). The ECC-only work (gray/float conversions) is also skipped.
    if (!eccDisabledForSession) {
      const refMat = track(cv.imread(refCanvas));

      const refGray = track(new cv.Mat());
      cv.cvtColor(refMat, refGray, cv.COLOR_RGBA2GRAY);

      const inputResizedGray = track(new cv.Mat());
      cv.cvtColor(inputResized, inputResizedGray, cv.COLOR_RGBA2GRAY);

      const refFloat = track(new cv.Mat());
      const inputFloat = track(new cv.Mat());
      refGray.convertTo(refFloat, cv.CV_32F);
      inputResizedGray.convertTo(inputFloat, cv.CV_32F);

      // opencv.js 4.8.0 does not expose cv.TERM_CRITERIA_EPS / cv.TERM_CRITERIA_COUNT
      // (they resolve to undefined → type 0 → "criteria.type & COUNT || EPS" assertion
      // fails inside findTransformECC, which is why ECC has always thrown). Prefer the
      // named constants when present, else fall back to the stable ABI values:
      // COUNT/MAX_ITER = 1, EPS = 2.
      const TERM_COUNT = cv.TERM_CRITERIA_COUNT ?? cv.TermCriteria_COUNT ?? 1;
      const TERM_EPS = cv.TERM_CRITERIA_EPS ?? cv.TermCriteria_EPS ?? 2;
      const TERM_TYPE = TERM_COUNT | TERM_EPS;
      const criteria = track(new cv.TermCriteria(TERM_TYPE, 50, 1e-2));
      // Belt-and-suspenders: some opencv.js builds don't populate fields from the
      // constructor args, so set them explicitly too.
      try {
        criteria.type = TERM_TYPE;
        criteria.maxCount = 50;
        criteria.epsilon = 1e-2;
      } catch {
        /* read-only in this build — constructor value stands */
      }
      // One-shot confirmation that the fix is live: type must be non-zero (3).
      if (!eccCriteriaLogged) {
        eccCriteriaLogged = true;
        logFn?.(`ecc criteria.type=${criteria.type} (expect 3)`);
      }

      const emptyMask = track(new cv.Mat());
      const warpMatrix = track(cv.Mat.eye(2, 3, cv.CV_32F));
      try {
        cv.findTransformECC(
          refFloat,
          inputFloat,
          warpMatrix,
          cv.MOTION_EUCLIDEAN,
          criteria,
          emptyMask,
          5,
        );
        cv.warpAffine(
          inputResized,
          alignedMat,
          warpMatrix,
          track(new cv.Size(warpSize, warpSize)),
          cv.INTER_LINEAR | cv.WARP_INVERSE_MAP,
        );
        eccOk = true;
        eccConsecutiveFailures = 0;
      } catch (eccErr) {
        eccConsecutiveFailures++;
        // Decode and surface the real OpenCV reason exactly once per session.
        if (!eccErrorLogged) {
          eccErrorLogged = true;
          logFn?.(`ecc-align reason: ${decodeCvException(cv, eccErr)}`);
        }
        if (eccConsecutiveFailures >= ECC_FAILURE_LIMIT) {
          eccDisabledForSession = true;
          logFn?.(`ecc-align disabled for session after ${ECC_FAILURE_LIMIT} failures (resize fallback)`);
        } else {
          logFn?.("ecc-align fell back to resize");
        }
      }
    }

    if (!eccOk) {
      inputResized.copyTo(alignedMat);
    }

    const resultCanvas = document.createElement("canvas");
    cv.imshow(resultCanvas, alignedMat);
    return resultCanvas;
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    logFn?.(`ecc-align error: ${msg}`);
    const fallback = document.createElement("canvas");
    fallback.width = warpSize;
    fallback.height = warpSize;
    fallback.getContext("2d")!.drawImage(inputCanvas, 0, 0, warpSize, warpSize);
    return fallback;
  } finally {
    cleanup();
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
  const { track, cleanup } = cvTracker();
  try {
    const src = track(cv.matFromImageData(canvas.getContext("2d")!.getImageData(0, 0, w, h)));
    const grayMat = track(new cv.Mat());
    cv.cvtColor(src, grayMat, cv.COLOR_RGBA2GRAY);
    const dst = track(new cv.Mat());
    cv.adaptiveThreshold(grayMat, dst, 255, cv.ADAPTIVE_THRESH_GAUSSIAN_C, cv.THRESH_BINARY, blockSize, C);
    const out = document.createElement("canvas");
    cv.imshow(out, dst);
    return out;
  } finally {
    cleanup();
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
  logFn?: (msg: string) => void,
): HTMLCanvasElement | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- OpenCV loaded at runtime via WASM
  const cv = (window as any).cv;

  if (!cv) {
    logFn?.("perspCorr: OpenCV not available");
    return null;
  }

  if (!result?.cornerPoints || result.cornerPoints.length !== 4) {
    logFn?.(`perspCorr: invalid corner points (${result?.cornerPoints?.length ?? 0})`);
    return null;
  }

  const ctx = sourceCanvas.getContext("2d");
  if (!ctx) {
    logFn?.("perspCorr: failed to get canvas context");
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
    logFn?.(`perspCorr: invalid finalSize=${finalSize}`);
    return null;
  }

  // Diagnostic: the four side lengths of the zxing corner quad. For a correctly
  // detected QR they should be ~equal (it's square, even under perspective). A
  // side that's noticeably off means zxing placed a corner off the QR edge — the
  // root cause of a mis-framed (beige-band) capture, since the warp maps THESE
  // corners to the square. TL/TR/BR/BL are in cropped-canvas coordinates.
  const sideT = Math.round(Math.hypot(topRight.x - topLeft.x, topRight.y - topLeft.y));
  const sideR = Math.round(Math.hypot(bottomRight.x - topRight.x, bottomRight.y - topRight.y));
  const sideB = Math.round(Math.hypot(bottomRight.x - bottomLeft.x, bottomRight.y - bottomLeft.y));
  const sideL = Math.round(Math.hypot(bottomLeft.x - topLeft.x, bottomLeft.y - topLeft.y));
  logFn?.(
    `persp sides T=${sideT} R=${sideR} B=${sideB} L=${sideL} sz=${finalSize} | ` +
      `TL=${Math.round(topLeft.x)},${Math.round(topLeft.y)} TR=${Math.round(topRight.x)},${Math.round(topRight.y)} ` +
      `BR=${Math.round(bottomRight.x)},${Math.round(bottomRight.y)} BL=${Math.round(bottomLeft.x)},${Math.round(bottomLeft.y)}`,
  );

  const dstPointsArray = new Float32Array([
    0, 0, finalSize, 0, finalSize, finalSize, 0, finalSize,
  ]);

  const { track, cleanup } = cvTracker();
  try {
    const srcPoints = track(cv.matFromArray(4, 1, cv.CV_32FC2, srcPointsArray));
    const dstPoints = track(cv.matFromArray(4, 1, cv.CV_32FC2, dstPointsArray));
    const perspectiveMatrix = track(cv.getPerspectiveTransform(srcPoints, dstPoints));

    const imgData = ctx.getImageData(0, 0, sourceCanvas.width, sourceCanvas.height);
    const src = track(cv.matFromImageData(imgData));

    const dst = track(new cv.Mat());
    cv.warpPerspective(src, dst, perspectiveMatrix, track(new cv.Size(finalSize, finalSize)));

    const outputCanvas = document.createElement("canvas");
    outputCanvas.width = finalSize;
    outputCanvas.height = finalSize;
    cv.imshow(outputCanvas, dst);
    return outputCanvas;
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    logFn?.(`perspCorr error: ${msg}`);
    return null;
  } finally {
    cleanup();
  }
}
