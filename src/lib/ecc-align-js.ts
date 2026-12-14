// Hand-rolled forward-additive ECC (Enhanced Correlation Coefficient) affine
// alignment, ported verbatim from witomark's src/app/ts/[companyId]/page.tsx
// (its own comment: "ECC helpers, verbatim from the proven CM page"). Pure
// JS/TS, no OpenCV dependency — this is a from-scratch reimplementation of
// what cv.findTransformECC does (MOTION_AFFINE), not a wrapper around it.
//
// Simplification vs the TS page: TS runs the iterative solve on a
// downsampled copy (a per-marker-letter "markerSize", separate from the
// final "alignmentSize" output) purely for speed on larger marker sizes,
// then rescales the solved translation and re-applies it at full
// resolution. This Diageo POC's alignment target is fixed at 256x256
// (matching Ref-Image-Liquor.png), small enough to solve directly at full
// size with no separate tier — one fewer moving part to get wrong.

function eccCanvasToGray(canvas: HTMLCanvasElement, W: number, H: number): Float32Array {
  const raw = canvas.getContext("2d", { willReadFrequently: true })!.getImageData(0, 0, W, H).data;
  const out = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) out[i] = (0.2126 * raw[i * 4] + 0.7152 * raw[i * 4 + 1] + 0.0722 * raw[i * 4 + 2]) / 255;
  return out;
}

function eccVecNorm(v: Float32Array): { u: Float32Array; norm: number } {
  const n = v.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += v[i];
  mean /= n;
  const u = new Float32Array(n);
  let norm2 = 0;
  for (let i = 0; i < n; i++) {
    u[i] = v[i] - mean;
    norm2 += u[i] * u[i];
  }
  const norm = Math.sqrt(norm2);
  if (norm < 1e-12) return { u, norm: 0 };
  const invNorm = 1 / norm;
  for (let i = 0; i < n; i++) u[i] *= invNorm;
  return { u, norm };
}

function eccDot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = a.length;
  const n4 = n & ~3;
  for (let i = 0; i < n4; i += 4) s += a[i] * b[i] + a[i + 1] * b[i + 1] + a[i + 2] * b[i + 2] + a[i + 3] * b[i + 3];
  for (let i = n4; i < n; i++) s += a[i] * b[i];
  return s;
}

function eccWarpAffine(test: Float32Array, W: number, H: number, p: number[]): Float32Array {
  const out = new Float32Array(W * H);
  const p0 = p[0],
    p1 = p[1],
    p2 = p[2],
    p3 = p[3],
    p4 = p[4],
    p5 = p[5];
  const Wm1 = W - 1,
    Hm1 = H - 1;
  for (let y = 0; y < H; y++) {
    const base = y * W;
    const ry = p1 * y + p2;
    const sy_base = p4 * y + p5;
    for (let x = 0; x < W; x++) {
      const sx = p0 * x + ry;
      const sy = p3 * x + sy_base;
      if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
      const x0 = sx | 0,
        y0 = sy | 0;
      const x1 = x0 < Wm1 ? x0 + 1 : Wm1;
      const y1 = y0 < Hm1 ? y0 + 1 : Hm1;
      const fx = sx - x0,
        fy = sy - y0;
      const ifx = 1 - fx,
        ify = 1 - fy;
      out[base + x] = test[y0 * W + x0] * ifx * ify + test[y0 * W + x1] * fx * ify + test[y1 * W + x0] * ifx * fy + test[y1 * W + x1] * fx * fy;
    }
  }
  return out;
}

function eccGradient(f: Float32Array, W: number, H: number): { gx: Float32Array; gy: Float32Array } {
  const gx = new Float32Array(W * H),
    gy = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const rowP = y < H - 1 ? row + W : row;
    const rowM = y > 0 ? row - W : row;
    for (let x = 0; x < W; x++) {
      const xp = x < W - 1 ? x + 1 : x,
        xm = x > 0 ? x - 1 : x;
      gx[row + x] = (f[row + xp] - f[row + xm]) * 0.5;
      gy[row + x] = (f[rowP + x] - f[rowM + x]) * 0.5;
    }
  }
  return { gx, gy };
}

function eccSolve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = new Float64Array(n * (n + 1));
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) M[r * (n + 1) + c] = A[r][c];
    M[r * (n + 1) + n] = b[r];
  }
  for (let col = 0; col < n; col++) {
    let pivRow = col,
      pivVal = Math.abs(M[col * (n + 1) + col]);
    for (let row = col + 1; row < n; row++) {
      const v = Math.abs(M[row * (n + 1) + col]);
      if (v > pivVal) {
        pivVal = v;
        pivRow = row;
      }
    }
    if (pivRow !== col) {
      for (let j = col; j <= n; j++) {
        const tmp = M[col * (n + 1) + j];
        M[col * (n + 1) + j] = M[pivRow * (n + 1) + j];
        M[pivRow * (n + 1) + j] = tmp;
      }
    }
    if (Math.abs(M[col * (n + 1) + col]) < 1e-14) return null;
    const inv = 1 / M[col * (n + 1) + col];
    for (let j = col; j <= n; j++) M[col * (n + 1) + j] *= inv;
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const fac = M[row * (n + 1) + col];
      if (fac === 0) continue;
      for (let j = col; j <= n; j++) M[row * (n + 1) + j] -= fac * M[col * (n + 1) + j];
    }
  }
  const sol: number[] = [];
  for (let r = 0; r < n; r++) sol.push(M[r * (n + 1) + n]);
  return sol;
}

function eccIterate(T_n: Float32Array, test: Float32Array, W: number, H: number, p: number[]): { p: number[]; rho: number; delta: number } | null {
  const n = W * H;
  const Iw = eccWarpAffine(test, W, H, p);
  const { u: I_n, norm: normI } = eccVecNorm(Iw);
  if (normI < 1e-10) return null;

  const { gx, gy } = eccGradient(Iw, W, H);
  const invNormI = 1 / normI;
  for (let i = 0; i < n; i++) {
    gx[i] *= invNormI;
    gy[i] *= invNormI;
  }

  const J0 = new Float32Array(n),
    J1 = new Float32Array(n),
    J2 = new Float32Array(n);
  const J3 = new Float32Array(n),
    J4 = new Float32Array(n),
    J5 = new Float32Array(n);
  for (let y = 0; y < H; y++) {
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const i = row + x,
        gxi = gx[i],
        gyi = gy[i];
      J0[i] = gxi * x;
      J1[i] = gxi * y;
      J2[i] = gxi;
      J3[i] = gyi * x;
      J4[i] = gyi * y;
      J5[i] = gyi;
    }
  }
  const J = [J0, J1, J2, J3, J4, J5];

  const rho = eccDot(T_n, I_n);
  const JtT = J.map((col) => eccDot(col, T_n));
  const JtI = J.map((col) => eccDot(col, I_n));

  const Hmat: number[][] = [];
  for (let k = 0; k < 6; k++) {
    const row: number[] = [];
    for (let l = 0; l < 6; l++) {
      row.push(eccDot(J[k], J[l]) - JtI[k] * JtI[l]);
    }
    Hmat.push(row);
  }
  const rhs = JtT.map((v, k) => v - rho * JtI[k]);
  const dp = eccSolve(Hmat, rhs);
  if (!dp) return null;

  const newP = p.map((v, k) => v + dp[k]);
  let d2 = 0;
  for (let k = 0; k < 6; k++) d2 += dp[k] * dp[k];
  return { p: newP, rho, delta: Math.sqrt(d2) };
}

let warpBuf = new Float32Array(0);

// Same step as eccIterate (warp, normalise, gradient, Gauss-Newton solve), but the sums are accumulated in one
// pass over the image instead of filling ten full-size arrays per iteration. Used by the `fast` solve.
function eccIterateFused(T: Float32Array, test: Float32Array, W: number, H: number, p: number[]): { p: number[]; rho: number; delta: number } | null {
  const n = W * H;
  if (warpBuf.length < n) warpBuf = new Float32Array(n);
  const Iw = warpBuf;
  const [p0, p1, p2, p3, p4, p5] = p;
  const Wm1 = W - 1,
    Hm1 = H - 1;
  let sum = 0;
  for (let y = 0; y < H; y++) {
    const base = y * W;
    const rx = p1 * y + p2,
      ry = p4 * y + p5;
    for (let x = 0; x < W; x++) {
      const sx = p0 * x + rx,
        sy = p3 * x + ry;
      let v = 0;
      if (sx >= 0 && sy >= 0 && sx < W && sy < H) {
        const x0 = sx | 0,
          y0 = sy | 0;
        const x1 = x0 < Wm1 ? x0 + 1 : Wm1,
          y1 = y0 < Hm1 ? y0 + 1 : Hm1;
        const fx = sx - x0,
          fy = sy - y0;
        const ifx = 1 - fx,
          ify = 1 - fy;
        v = test[y0 * W + x0] * ifx * ify + test[y0 * W + x1] * fx * ify + test[y1 * W + x0] * ifx * fy + test[y1 * W + x1] * fx * fy;
      }
      Iw[base + x] = v;
      sum += v;
    }
  }
  const mean = sum / n;
  let norm2 = 0;
  for (let i = 0; i < n; i++) norm2 += (Iw[i] - mean) * (Iw[i] - mean);
  const normI = Math.sqrt(norm2);
  if (!(normI >= 1e-10)) return null;
  const inv = 1 / normI;

  // Jacobian columns are gx*x, gx*y, gx, gy*x, gy*y, gy. y is constant along a row, so each row only needs its
  // x-moments; they are folded into the 6x6 sums with y at the end of the row.
  const JJ = new Float64Array(36), // upper triangle of J'J
    JtT = new Float64Array(6),
    JtI = new Float64Array(6);
  let rho = 0;
  for (let y = 0; y < H; y++) {
    const row = y * W;
    const rowP = y < Hm1 ? row + W : row;
    const rowM = y > 0 ? row - W : row;
    let xx0 = 0, xx1 = 0, xx2 = 0, xy0 = 0, xy1 = 0, xy2 = 0, yy0 = 0, yy1 = 0, yy2 = 0;
    let tx0 = 0, tx1 = 0, ty0 = 0, ty1 = 0, ix0 = 0, ix1 = 0, iy0 = 0, iy1 = 0;
    for (let x = 0; x < W; x++) {
      const i = row + x;
      const gx = (Iw[x < Wm1 ? i + 1 : i] - Iw[x > 0 ? i - 1 : i]) * 0.5 * inv;
      const gy = (Iw[rowP + x] - Iw[rowM + x]) * 0.5 * inv;
      const im = (Iw[i] - mean) * inv;
      const t = T[i];
      const gxx = gx * gx, gxy = gx * gy, gyy = gy * gy;
      xx0 += gxx; xx1 += gxx * x; xx2 += gxx * x * x;
      xy0 += gxy; xy1 += gxy * x; xy2 += gxy * x * x;
      yy0 += gyy; yy1 += gyy * x; yy2 += gyy * x * x;
      tx0 += gx * t; tx1 += gx * t * x; ty0 += gy * t; ty1 += gy * t * x;
      ix0 += gx * im; ix1 += gx * im * x; iy0 += gy * im; iy1 += gy * im * x;
      rho += t * im;
    }
    const y2 = y * y;
    JJ[0] += xx2; JJ[1] += xx1 * y; JJ[2] += xx1; JJ[3] += xy2; JJ[4] += xy1 * y; JJ[5] += xy1;
    JJ[7] += xx0 * y2; JJ[8] += xx0 * y; JJ[9] += xy1 * y; JJ[10] += xy0 * y2; JJ[11] += xy0 * y;
    JJ[14] += xx0; JJ[15] += xy1; JJ[16] += xy0 * y; JJ[17] += xy0;
    JJ[21] += yy2; JJ[22] += yy1 * y; JJ[23] += yy1;
    JJ[28] += yy0 * y2; JJ[29] += yy0 * y;
    JJ[35] += yy0;
    JtT[0] += tx1; JtT[1] += tx0 * y; JtT[2] += tx0; JtT[3] += ty1; JtT[4] += ty0 * y; JtT[5] += ty0;
    JtI[0] += ix1; JtI[1] += ix0 * y; JtI[2] += ix0; JtI[3] += iy1; JtI[4] += iy0 * y; JtI[5] += iy0;
  }

  const Hmat: number[][] = [];
  const rhs: number[] = [];
  for (let k = 0; k < 6; k++) {
    const r: number[] = [];
    for (let l = 0; l < 6; l++) r.push((k <= l ? JJ[k * 6 + l] : JJ[l * 6 + k]) - JtI[k] * JtI[l]);
    Hmat.push(r);
    rhs.push(JtT[k] - rho * JtI[k]);
  }
  const dp = eccSolve(Hmat, rhs);
  if (!dp) return null;
  let d2 = 0;
  for (let k = 0; k < 6; k++) d2 += dp[k] * dp[k];
  return { p: p.map((v, k) => v + dp[k]), rho, delta: Math.sqrt(d2) };
}

function eccGrayToCanvas(gray: Float32Array, W: number, H: number): HTMLCanvasElement {
  const out = document.createElement("canvas");
  out.width = W;
  out.height = H;
  const ctx = out.getContext("2d")!;
  const id = ctx.createImageData(W, H);
  const d = id.data;
  for (let i = 0; i < W * H; i++) {
    const v = (Math.max(0, Math.min(1, gray[i])) * 255 + 0.5) | 0;
    const p = i * 4;
    d[p] = v;
    d[p + 1] = v;
    d[p + 2] = v;
    d[p + 3] = 255;
  }
  ctx.putImageData(id, 0, 0);
  return out;
}

// Precompute once per reference image (its mean-subtracted, unit-norm
// grayscale) — reused across every scanned frame.
export function computeReferenceGrayNorm(referenceCanvas: HTMLCanvasElement, size: number): Float32Array | null {
  const refG = eccCanvasToGray(referenceCanvas, size, size);
  const { u, norm } = eccVecNorm(refG);
  if (norm < 1e-10) return null;
  return u;
}

export interface EccAlignResult {
  canvas: HTMLCanvasElement;
  det: number; // p0*p4 - p1*p3 of the solved affine — negative means a reflection
  rho: number | null; // last correlation-coefficient value from the solver
  usedFallback: boolean; // true if the solve was rejected and `oriented` was returned as-is
  p: number[]; // the solved affine (src = [p0 p1; p3 p4]·dst + [p2; p5]) in `size`-px coordinates
}

/**
 * Re-apply an ECC warp solved at `size` px to `oriented` sampled at `size * k`
 * px (k=2: detail the canonical size can't hold). Pixel centres:
 * x_size = (X + 0.5)/k - 0.5, so the translation becomes k·t + (k-1)/2·(1 - rowsum(A)).
 * Returns grayscale 0-1.
 */
export function eccWarpScaled(oriented: HTMLCanvasElement, p: number[], size: number, k: number): Float32Array {
  const S = Math.round(size * k);
  const c = document.createElement("canvas");
  c.width = S;
  c.height = S;
  c.getContext("2d")!.drawImage(oriented, 0, 0, S, S);
  const h = (k - 1) / 2;
  const q = [p[0], p[1], k * p[2] + h * (1 - p[0] - p[1]), p[3], p[4], k * p[5] + h * (1 - p[3] - p[4])];
  return eccWarpAffine(eccCanvasToGray(c, S, S), S, S, q);
}

// Affine-align `oriented` onto the reference (MOTION_AFFINE, 50 iterations
// max, converges when the parameter-delta L2 norm drops below 1e-3).
//
// Guards against reflection: a proper rotation+scale+shear affine has a
// POSITIVE determinant (p0*p4 - p1*p3); a mirror/flip has a negative one.
// The unconditioned forward-additive Gauss-Newton solve here has no damping
// or line-search, so on near-symmetric artwork (where the raw-correlation
// cost is nearly tied between the true alignment and its mirror image) it
// can converge into the mirror basin instead of the true one. Rather than
// trust whatever comes out, reject a negative-determinant result and fall
// back to the pre-ECC `oriented` frame — matching the pattern the ported-from
// TS page already uses for other ECC failure modes (e.g. singular solver).
//
// `fast` (SQR): the same solve, but it also stops once the correlation has stopped improving — on a noisy frame the
// parameter step never gets under EPS, so the plain solve always runs all 50 iterations there. This is OpenCV
// findTransformECC's own stop rule (|rho - last_rho| < eps, modules/video/src/ecc.cpp). The solve can also bounce
// between two warps for good (seen on ~1/3 of test frames); that is caught by comparing with the warp two steps ago, on
// odd iterations only, so it ends on the same one of the two as the plain solve (which stops at iteration index 49).
export function eccAlignToReference(oriented: HTMLCanvasElement, refGrayNorm: Float32Array, size: number, fast = false): EccAlignResult {
  const testG = eccCanvasToGray(oriented, size, size);
  let p = [1, 0, 0, 0, 1, 0];
  let rho: number | null = null;
  const MAX_ITER = 50,
    EPS = 1e-3,
    RHO_EPS = 1e-4;
  let pBefore: number[] | null = null; // the warp two iterations ago
  const iterate = fast ? eccIterateFused : eccIterate;

  for (let iter = 0; iter < MAX_ITER; iter++) {
    const res = iterate(refGrayNorm, testG, size, size, p);
    if (!res) {
      console.warn("[ECC-JS] solver singular at iter", iter);
      if (fast) rho = null; // the last step left the image: don't accept it on the previous step's correlation
      break;
    }
    const gain = Math.abs(res.rho - (rho ?? Infinity));
    const back = pBefore;
    pBefore = p;
    p = res.p;
    rho = res.rho;
    if (res.delta < EPS && iter > 1) break;
    if (!fast || iter <= 1) continue;
    if (gain < RHO_EPS) break;
    if (iter % 2 === 1 && back && Math.hypot(...p.map((v, k) => v - back[k])) < EPS) break;
  }

  // Healthy convergence on a clean digital code sits around rho 0.89-0.94; a
  // genuine divergence (e.g. the solver running off into a bad warp despite a
  // positive determinant) drops well below that — observed as low as 0.47 on
  // a real bad frame. A *printed* Secure QR with the centre shield logo,
  // photographed, aligns correctly at ~0.59 (2026-10-21: XuLQ1F8K, 21% BER
  // once accepted), so 0.6 rejected every frame and the scan never finished.
  // 0.5 accepts that while still catching the 0.47-class blow-ups.
  const MIN_RHO = 0.5;
  const det = p[0] * p[4] - p[1] * p[3];
  if (det <= 0 || rho === null || rho < MIN_RHO) {
    console.warn("[ECC-JS] rejected: reflection or low correlation", { det, rho, p });
    return { canvas: eccGrayToCanvas(testG, size, size), det, rho, usedFallback: true, p };
  }

  const aligned = eccWarpAffine(testG, size, size, p);
  return { canvas: eccGrayToCanvas(aligned, size, size), det, rho, usedFallback: false, p };
}
