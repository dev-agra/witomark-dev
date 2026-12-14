// Perspective correction without OpenCV: the same job as applyPerspectiveCorrection in lib/qr-processing.ts
// (4 corners -> square, bilinear), so the SQR scanner doesn't wait for the ~10 MB opencv.js download.

interface Pt {
  x: number;
  y: number;
}

/** Solve the 8 unknowns of the homography mapping the output square (0,0)-(S,S) back onto the source corners. */
function homographyFromSquare(S: number, corners: Pt[]): number[] | null {
  const square = [[0, 0], [S, 0], [S, S], [0, S]];
  const M: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = square[i];
    const { x, y } = corners[i];
    M.push([u, v, 1, 0, 0, 0, -u * x, -v * x, x]);
    M.push([0, 0, 0, u, v, 1, -u * y, -v * y, y]);
  }
  for (let c = 0; c < 8; c++) {
    let piv = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-12) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f) for (let j = c; j <= 8; j++) M[r][j] -= f * M[c][j];
    }
  }
  const h = M.map((row, i) => row[8] / row[i]);
  return h.every(Number.isFinite) ? h : null;
}

/** Warp the quad `corners` (TL, TR, BR, BL) of `source` onto an upright square. Null if the corners are degenerate. */
export function warpQuadToSquare(source: HTMLCanvasElement, corners: Pt[]): HTMLCanvasElement | null {
  if (corners.length !== 4) return null;
  const [tl, tr, br, bl] = corners;
  const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);
  const S = Math.ceil(Math.max(dist(tr, tl), dist(br, bl), dist(bl, tl), dist(br, tr)));
  if (!Number.isFinite(S) || S <= 0 || S > 4000) return null;
  const h = homographyFromSquare(S, corners);
  if (!h) return null;

  const W = source.width, H = source.height;
  const src = source.getContext('2d')!.getImageData(0, 0, W, H).data;
  const out = document.createElement('canvas');
  out.width = S;
  out.height = S;
  const ctx = out.getContext('2d')!;
  const img = ctx.createImageData(S, S);
  const dst = img.data;
  const xMax = W - 1, yMax = H - 1;
  for (let v = 0; v < S; v++) {
    let o = v * S * 4;
    for (let u = 0; u < S; u++, o += 4) {
      const w = h[6] * u + h[7] * v + 1;
      const x = (h[0] * u + h[1] * v + h[2]) / w;
      const y = (h[3] * u + h[4] * v + h[5]) / w;
      // Outside the source stays transparent black, like OpenCV's default constant border.
      if (!(x >= 0 && y >= 0 && x <= xMax && y <= yMax)) continue;
      const x0 = x | 0, y0 = y | 0;
      const fx = x - x0, fy = y - y0;
      const a = (y0 * W + x0) * 4;
      const b = x0 < xMax ? a + 4 : a;
      const down = y0 < yMax ? W * 4 : 0;
      const c = a + down, d = b + down;
      const wa = (1 - fx) * (1 - fy), wb = fx * (1 - fy), wc = (1 - fx) * fy, wd = fx * fy;
      // A clamped byte array rounds to nearest on write.
      dst[o] = src[a] * wa + src[b] * wb + src[c] * wc + src[d] * wd;
      dst[o + 1] = src[a + 1] * wa + src[b + 1] * wb + src[c + 1] * wc + src[d + 1] * wd;
      dst[o + 2] = src[a + 2] * wa + src[b + 2] * wb + src[c + 2] * wc + src[d + 2] * wd;
      dst[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return out;
}
