// Watermark alignment and readout, following the SQR scan flow:
//
//   marker pose (from our bullseye detector) -> perspective-aware ECC alignment against the clean marker
//   at 320 x 320 -> reduce to 160 x 160 -> one bit per 8x8 block -> BER against the bits expected for the ID.
//
// Why 320 to align and 160 to read: the marker is designed at 160 px (8 px per cell, one DCT block per
// cell). Aligning at 2x gives the solver finer detail to lock onto; the readout is then taken at the design
// resolution by a 2 x 2 average, which is the cleanest possible reduction.
//
// Geometry. A flat marker photographed at an angle is a projective transform of the marker, so the solver
// estimates a full 8-parameter homography (ECC, forward-additive Gauss-Newton), coarse to fine (80 -> 160 ->
// 320 px). It starts from the pose the detector already has - preferably the homography the detector fits to the
// outer ring's boundary, else a plain rotation + scale - so the solve only has to refine. The capture is
// sampled ONCE through the composed transform, so there is a single interpolation between the camera pixels
// and the aligned image.

import { S, G, renderMarker } from "./aztec-marker";
import { sampleBilinear } from "./aztec-detector";
import { extractWatermarkBits, watermarkBits, berPercent, DEFAULT_WM_PAIR, type CoeffPair } from "./watermark";

export const ALIGN_PX = 320;
export const READ_PX = 160;
/** Correlation below this = the frame did not align; it is skipped (SQR uses the same 0.5). */
export const MIN_RHO = 0.5;

/** Marker pose in an image: centre (px), scale (image px per marker unit; the marker is S = 160 units), rotation. */
export interface WmGeometry { cx: number; cy: number; scale: number; rotationRad: number }
export type Mat3 = number[][];

export interface AlignResult {
  ok: boolean;
  reason?: string;
  rho: number | null;
  /** Aligned marker, ALIGN_PX x ALIGN_PX grayscale (null when not ok). */
  aligned: Uint8ClampedArray | null;
  /** Maps aligned-image pixels (index coordinates) to source-image pixels; use with warpChannels for colour. */
  H: Mat3 | null;
  init: "homography" | "similarity";
  iterations: number;
  ms: number;
}

// ── 3x3 helpers ────────────────────────────────────────────────────────────
const I3 = (): Mat3 => [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
export function mul3(A: Mat3, B: Mat3): Mat3 {
  const o: Mat3 = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[i][j] = A[i][0] * B[0][j] + A[i][1] * B[1][j] + A[i][2] * B[2][j];
  return o;
}
export function inv3(M: Mat3): Mat3 {
  const [[a, b, c], [d, e, f], [g, h, i]] = M;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}
export function apply3(M: Mat3, x: number, y: number): [number, number] {
  const w = M[2][0] * x + M[2][1] * y + M[2][2];
  return [(M[0][0] * x + M[0][1] * y + M[0][2]) / w, (M[1][0] * x + M[1][1] * y + M[1][2]) / w];
}

/** aligned-pixel index -> marker units relative to the centre (pixel centres). */
function canonToUnits(n: number): Mat3 {
  const f = S / n;
  const o = 0.5 * f - S / 2;
  return [[f, 0, o], [0, f, o], [0, 0, 1]];
}

/** Pose (rotation + scale + centre) as a matrix from marker units to image px. */
function similarityMat(g: WmGeometry): Mat3 {
  const c = Math.cos(g.rotationRad) * g.scale, s = Math.sin(g.rotationRad) * g.scale;
  return [[c, -s, g.cx], [s, c, g.cy], [0, 0, 1]];
}

/**
 * Aligned-pixel -> image matrices for the two starting points: the plain pose, and the detector's ring homography.
 * The ring homography is fitted to the central bullseye only (a third of the marker's width), so extrapolating it
 * to the marker's corners amplifies its error - it is a second start for steeply tilted markers, not the first.
 */
export function initialMatrices(pose: WmGeometry, hRing: Mat3 | null): { sim: Mat3; ring: Mat3 | null } {
  const A = canonToUnits(ALIGN_PX);
  const sim = mul3(similarityMat(pose), A);
  let ring: Mat3 | null = null;
  if (hRing) {
    const cand = mul3(hRing, A);
    let ok = true;
    for (const [x, y] of [[0, 0], [ALIGN_PX, 0], [ALIGN_PX, ALIGN_PX], [0, ALIGN_PX]]) {
      const [ax, ay] = apply3(cand, x, y);
      if (!Number.isFinite(ax) || !Number.isFinite(ay)) ok = false;
    }
    if (ok) ring = cand;
  }
  return { sim, ring };
}

// ── image helpers ──────────────────────────────────────────────────────────
function gaussKernel(sigma: number): Float32Array {
  const r = Math.max(1, Math.ceil(sigma * 3));
  const k = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i++) { const v = Math.exp(-(i * i) / (2 * sigma * sigma)); k[i + r] = v; sum += v; }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
}

function blur(src: Float32Array, W: number, H: number, sigma: number): Float32Array {
  const k = gaussKernel(sigma), r = (k.length - 1) / 2;
  const tmp = new Float32Array(W * H), out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let s = 0;
    for (let i = -r; i <= r; i++) s += k[i + r] * src[y * W + Math.min(W - 1, Math.max(0, x + i))];
    tmp[y * W + x] = s;
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let s = 0;
    for (let i = -r; i <= r; i++) s += k[i + r] * tmp[Math.min(H - 1, Math.max(0, y + i)) * W + x];
    out[y * W + x] = s;
  }
  return out;
}

/** s x s box average of an n x n image. */
function boxDown(a: Float32Array, n: number, s: number): Float32Array {
  if (s === 1) return a;
  const m = n / s, o = new Float32Array(m * m), inv = 1 / (s * s);
  for (let y = 0; y < m; y++) for (let x = 0; x < m; x++) {
    let t = 0;
    for (let j = 0; j < s; j++) for (let i = 0; i < s; i++) t += a[(y * s + j) * n + x * s + i];
    o[y * m + x] = t * inv;
  }
  return o;
}

function normalize(v: Float32Array): { u: Float32Array; norm: number } {
  const n = v.length;
  let mean = 0;
  for (let i = 0; i < n; i++) mean += v[i];
  mean /= n;
  const u = new Float32Array(n);
  let n2 = 0;
  for (let i = 0; i < n; i++) { u[i] = v[i] - mean; n2 += u[i] * u[i]; }
  const norm = Math.sqrt(n2);
  if (norm < 1e-12) return { u, norm: 0 };
  for (let i = 0; i < n; i++) u[i] /= norm;
  return { u, norm };
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-14) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

// ── homography ECC ─────────────────────────────────────────────────────────
// Parameters q (8) act on coordinates normalised to [-1, 1] over the level image, so translation and the
// perspective terms are all of comparable size (a raw pixel parameterisation leaves the perspective terms
// ~1e-3 and the Hessian badly conditioned).
function qToMat(q: number[]): Mat3 { return [[q[0], q[1], q[2]], [q[3], q[4], q[5]], [q[6], q[7], 1]]; }
function matToQ(M: Mat3): number[] {
  const k = M[2][2];
  return [M[0][0] / k, M[0][1] / k, M[0][2] / k, M[1][0] / k, M[1][1] / k, M[1][2] / k, M[2][0] / k, M[2][1] / k];
}
const normMat = (n: number): Mat3 => { const a = 2 / n, c = (n - 1) / 2; return [[a, 0, -a * c], [0, a, -a * c], [0, 0, 1]]; };

interface EccStep { q: number[]; rho: number; delta: number }

function eccStep(Tn: Float32Array, test: Float32Array, n: number, q: number[]): EccStep | null {
  const N = n * n, a = 2 / n, c = (n - 1) / 2;
  const Iw = new Float32Array(N);
  const U = new Float32Array(N), V = new Float32Array(N), D = new Float32Array(N), U2 = new Float32Array(N), V2 = new Float32Array(N);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = y * n + x, u = a * (x - c), v = a * (y - c);
    const d = q[6] * u + q[7] * v + 1;
    const u2 = (q[0] * u + q[1] * v + q[2]) / d, v2 = (q[3] * u + q[4] * v + q[5]) / d;
    U[i] = u; V[i] = v; D[i] = d; U2[i] = u2; V2[i] = v2;
    // back to level pixels, clamp at the border
    const sx = Math.min(n - 1, Math.max(0, u2 / a + c)), sy = Math.min(n - 1, Math.max(0, v2 / a + c));
    const x0 = Math.min(n - 2, sx | 0), y0 = Math.min(n - 2, sy | 0), fx = sx - x0, fy = sy - y0;
    Iw[i] = test[y0 * n + x0] * (1 - fx) * (1 - fy) + test[y0 * n + x0 + 1] * fx * (1 - fy) + test[(y0 + 1) * n + x0] * (1 - fx) * fy + test[(y0 + 1) * n + x0 + 1] * fx * fy;
  }
  const { u: In, norm } = normalize(Iw);
  if (norm < 1e-10) return null;
  const J: Float32Array[] = Array.from({ length: 8 }, () => new Float32Array(N));
  const inva = 1 / a;
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = y * n + x;
    const gx = (Iw[y * n + Math.min(n - 1, x + 1)] - Iw[y * n + Math.max(0, x - 1)]) * 0.5 / norm;
    const gy = (Iw[Math.min(n - 1, y + 1) * n + x] - Iw[Math.max(0, y - 1) * n + x]) * 0.5 / norm;
    const u = U[i], v = V[i], id = 1 / D[i];
    const gp = gx * U2[i] + gy * V2[i];
    J[0][i] = gx * u * id * inva; J[1][i] = gx * v * id * inva; J[2][i] = gx * id * inva;
    J[3][i] = gy * u * id * inva; J[4][i] = gy * v * id * inva; J[5][i] = gy * id * inva;
    J[6][i] = -gp * u * id * inva; J[7][i] = -gp * v * id * inva;
  }
  const rho = dot(Tn, In);
  const JtT = J.map((col) => dot(col, Tn)), JtI = J.map((col) => dot(col, In));
  const Hm: number[][] = [];
  for (let k = 0; k < 8; k++) { const row: number[] = []; for (let l = 0; l < 8; l++) row.push(dot(J[k], J[l]) - JtI[k] * JtI[l]); Hm.push(row); }
  const dq = solve(Hm, JtT.map((v, k) => v - rho * JtI[k]));
  if (!dq) return null;
  let d2 = 0;
  for (let k = 0; k < 8; k++) d2 += dq[k] * dq[k];
  return { q: q.map((v, k) => v + dq[k]), rho, delta: Math.sqrt(d2) };
}

// 80 px (cells 4 px) wide-basin levels first, then 160, then the 320 px level the readout is aligned at
const LEVELS: { s: number; sigma: number; iters: number }[] = [
  { s: 4, sigma: 1.5, iters: 20 }, { s: 4, sigma: 0.8, iters: 20 }, { s: 2, sigma: 0.8, iters: 15 }, { s: 1, sigma: 0.8, iters: 6 },
];
const EPS = 2e-4;

const refCache = new Map<string, Float32Array>();
function cleanReference320(id: string, seed: string): Float32Array {
  const key = `${id}|${seed}`;
  let r = refCache.get(key);
  if (!r) {
    const px = renderMarker(id, seed).pixels; // clean, un-watermarked, 160 x 160
    r = new Float32Array(ALIGN_PX * ALIGN_PX);
    const f = ALIGN_PX / S;
    for (let y = 0; y < ALIGN_PX; y++) for (let x = 0; x < ALIGN_PX; x++) r[y * ALIGN_PX + x] = px[Math.floor(y / f) * S + Math.floor(x / f)] / 255;
    if (refCache.size > 16) refCache.clear();
    refCache.set(key, r);
  }
  return r;
}

/** Warp a gray image onto the n x n aligned grid through `Hm` (aligned px -> source px), bilinear, white outside. */
function warpGray(src: Uint8ClampedArray, w: number, Hm: Mat3, n: number): Float32Array {
  const out = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const [sx, sy] = apply3(Hm, x, y);
    out[y * n + x] = sampleBilinear(src, w, sx, sy) / 255;
  }
  return out;
}

/** Colour (or gray) counterpart of the final warp, for saving the aligned marker. Edges clamp. */
export function warpChannels(src: Uint8ClampedArray, width: number, height: number, channels: 1 | 4, Hm: Mat3, n: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(n * n * channels);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const [sx0, sy0] = apply3(Hm, x, y);
    const sx = Math.min(width - 1, Math.max(0, sx0)), sy = Math.min(height - 1, Math.max(0, sy0));
    const x0 = Math.min(width - 2, Math.floor(sx)), y0 = Math.min(height - 2, Math.floor(sy)), fx = sx - x0, fy = sy - y0;
    for (let c = 0; c < channels; c++) {
      if (channels === 4 && c === 3) { out[(y * n + x) * 4 + 3] = 255; continue; }
      const a = src[(y0 * width + x0) * channels + c], b = src[(y0 * width + x0 + 1) * channels + c];
      const d = src[((y0 + 1) * width + x0) * channels + c], e = src[((y0 + 1) * width + x0 + 1) * channels + c];
      out[(y * n + x) * channels + c] = a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + d * (1 - fx) * fy + e * fx * fy;
    }
  }
  return out;
}

/** Run the coarse-to-fine homography ECC from `Hinit` (aligned px -> source px); returns the residual and its correlation. */
function eccRefine(ref: Float32Array, src: Uint8ClampedArray, w: number, Hinit: Mat3): { Q: Mat3; rho: number; iterations: number } | null {
  const N = ALIGN_PX;
  const test = warpGray(src, w, Hinit, N);
  let Qf: Mat3 = I3();
  let rho = 0, iterations = 0;
  for (const { s, sigma, iters } of LEVELS) {
    const n = N / s;
    const Tn = normalize(blur(boxDown(ref, N, s), n, n, sigma)).u;
    const testL = blur(boxDown(test, N, s), n, n, sigma);
    const o = (s - 1) / 2;
    const T: Mat3 = [[s, 0, o], [0, s, o], [0, 0, 1]], Ti = inv3(T);
    const Mn = normMat(n), Mni = inv3(Mn);
    let q = matToQ(mul3(mul3(Mn, mul3(Ti, mul3(Qf, T))), Mni));
    for (let it = 0; it < iters; it++) {
      const r = eccStep(Tn, testL, n, q);
      if (!r) return null;
      q = r.q; rho = r.rho; iterations++;
      if (r.delta < EPS && it > 1) break;
    }
    Qf = mul3(T, mul3(mul3(Mni, qToMat(q)), mul3(Mn, Ti)));
  }
  return { Q: Qf, rho, iterations };
}

/**
 * Align the capture to the clean marker for `id` and return the 320 x 320 aligned image.
 * `getRing` lazily returns the detector's homography fitted to the outer ring (marker units -> image px); it is only
 * asked for when the plain pose does not align well on its own.
 */
export function alignMarker(
  gray: Uint8ClampedArray, w: number, pose: WmGeometry, id: string, seed: string, getRing?: () => Mat3 | null,
): AlignResult {
  const t0 = performance.now();
  const fail = (reason: string, rho: number | null, init: AlignResult["init"], iterations: number): AlignResult =>
    ({ ok: false, reason, rho, aligned: null, H: null, init, iterations, ms: performance.now() - t0 });
  if (!(pose.scale > 0)) return fail("no marker pose", null, "similarity", 0);
  const ref = cleanReference320(id, seed);
  const sim = initialMatrices(pose, null).sim;
  type Best = { H: Mat3; rho: number; init: AlignResult["init"] };
  const found: { best: Best | null } = { best: null };
  let totalIters = 0, firstInit: AlignResult["init"] = "similarity";
  const attempt = (H: Mat3, init: AlignResult["init"]) => {
    const r = eccRefine(ref, gray, w, H);
    if (!r) return;
    totalIters += r.iterations;
    // sane transform: the residual may move the corners only modestly, and must not mirror
    let drift = 0;
    for (const [x, y] of [[0, 0], [ALIGN_PX, 0], [ALIGN_PX, ALIGN_PX], [0, ALIGN_PX]]) { const [qx, qy] = apply3(r.Q, x, y); drift = Math.max(drift, Math.hypot(qx - x, qy - y)); }
    const det = r.Q[0][0] * r.Q[1][1] - r.Q[0][1] * r.Q[1][0];
    if (!(drift < 0.2 * ALIGN_PX) || !(det > 0)) return;
    if (!found.best || r.rho > found.best.rho) found.best = { H: mul3(H, r.Q), rho: r.rho, init };
  };
  attempt(sim, "similarity");
  // a steeply tilted marker can be outside the plain pose's basin: try the ring homography as a second start
  if ((!found.best || found.best.rho < 0.8) && getRing) {
    const ring = initialMatrices(pose, getRing()).ring;
    if (ring) { firstInit = "homography"; attempt(ring, "homography"); }
  }
  const best = found.best;
  if (!best) return fail("alignment drifted", null, firstInit, totalIters);
  if (best.rho < MIN_RHO) return fail(`alignment correlation too low (rho ${best.rho.toFixed(2)})`, best.rho, best.init, totalIters);
  const aligned = new Uint8ClampedArray(ALIGN_PX * ALIGN_PX);
  for (let y = 0; y < ALIGN_PX; y++) for (let x = 0; x < ALIGN_PX; x++) {
    const [sx, sy] = apply3(best.H, x, y);
    aligned[y * ALIGN_PX + x] = sampleBilinear(gray, w, sx, sy);
  }
  return { ok: true, rho: best.rho, aligned, H: best.H, init: best.init, iterations: totalIters, ms: performance.now() - t0 };
}

/** The watermark readout: reduce the aligned 320 px image to 160 px (2 x 2 average) and compare one bit per 8x8 block with the ID's bits. */
export function readWatermark(aligned: Uint8ClampedArray, id: string, pair: CoeffPair = DEFAULT_WM_PAIR): { ber: number; bits: number[] } {
  const f = ALIGN_PX / READ_PX;
  const small = new Float64Array(READ_PX * READ_PX);
  for (let y = 0; y < READ_PX; y++) for (let x = 0; x < READ_PX; x++) {
    let t = 0;
    for (let j = 0; j < f; j++) for (let i = 0; i < f; i++) t += aligned[(y * f + j) * ALIGN_PX + x * f + i];
    small[y * READ_PX + x] = t / (f * f);
  }
  const bits = extractWatermarkBits(small, READ_PX, pair);
  return { ber: berPercent(watermarkBits(id, G * G), bits), bits };
}
