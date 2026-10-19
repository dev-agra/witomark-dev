// Data Matrix (ECC200) geometry for the watermarked-DM detection flow.
//
// Generation's DM encoder is unknown and ECC200 encoders may pick different
// encodation modes for the same text (so the same text can give different
// modules — the QR flow hit exactly this: qrcodegen vs qrcode disagreed on
// 36.7% of modules). So instead of regenerating the symbol, the alignment
// reference is sampled from the captured symbol itself, with the fixed
// finder/timing modules forced to their known values. The caller verifies
// the sampled grid by decoding it back with zxing before using it.

// zxing-wasm reports DataMatrix `version` as the ECC200 size index —
// verified 2026-10-06: 14x14 -> "3", 18x18 -> "5", 20x20 -> "6", 24x24 -> "8".
// Table (square symbols only) from zxing-cpp src/datamatrix/DMVersion.cpp:
// [version, symbol size, data region size].
const SQUARE_TABLE: [number, number, number][] = [
  [1, 10, 8], [2, 12, 10], [3, 14, 12], [4, 16, 14], [5, 18, 16], [6, 20, 18],
  [7, 22, 20], [8, 24, 22], [9, 26, 24], [10, 32, 14], [11, 36, 16], [12, 40, 18],
  [13, 44, 20], [14, 48, 22], [15, 52, 24], [16, 64, 14], [17, 72, 16], [18, 80, 18],
  [19, 88, 20], [20, 96, 22], [21, 104, 24], [22, 120, 18], [23, 132, 20], [24, 144, 22],
];

export interface DMSymbolInfo {
  version: number;
  /** Modules per side, including finder/timing and alignment bars. */
  modules: number;
  /** Each data region plus its own L-finder/timing border. */
  regionBlock: number;
}

/** null for rectangular symbols (versions 25-30) — not supported. */
export function dmSymbolInfo(version: number): DMSymbolInfo | null {
  const row = SQUARE_TABLE.find(([v]) => v === version);
  if (!row) return null;
  return { version, modules: row[1], regionBlock: row[2] + 2 };
}

/**
 * Known value of a fixed (finder/timing) module, or null for a data module.
 * Every data region carries its own border: solid L on the left column and
 * bottom row, dashed top row (dark on even columns) and dashed right column
 * (dark on odd rows). Checked against bwip-js 18x18 output.
 */
export function fixedModule(row: number, col: number, block: number): boolean | null {
  const r = row % block;
  const c = col % block;
  if (c === 0 || r === block - 1) return true;
  if (r === 0) return c % 2 === 0;
  if (c === block - 1) return r % 2 === 1;
  return null;
}

/**
 * Sample the module grid from a perspective-corrected symbol (corners on the
 * symbol's outer edge, upright). Each module = mean of its centre 4x4 px at
 * 8 px/module; threshold is the midpoint of the known-dark and known-light
 * fixed modules, so lighting doesn't matter. Fixed modules are then forced.
 */
export function sampleDMGrid(canvas: HTMLCanvasElement, info: DMSymbolInfo): { grid: boolean[][]; contrast: number } | null {
  const n = info.modules;
  const px = n * 8;
  const c = document.createElement('canvas');
  c.width = px;
  c.height = px;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, 0, 0, px, px);
  const { data } = ctx.getImageData(0, 0, px, px);

  const lum = new Float64Array(n * n);
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      let sum = 0;
      for (let y = row * 8 + 2; y < row * 8 + 6; y++) {
        for (let x = col * 8 + 2; x < col * 8 + 6; x++) {
          const i = (y * px + x) * 4;
          sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
        }
      }
      lum[row * n + col] = sum / 16;
    }
  }

  let darkSum = 0, darkN = 0, lightSum = 0, lightN = 0;
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const f = fixedModule(row, col, info.regionBlock);
      if (f === true) { darkSum += lum[row * n + col]; darkN++; }
      else if (f === false) { lightSum += lum[row * n + col]; lightN++; }
    }
  }
  const dark = darkSum / darkN;
  const light = lightSum / lightN;
  const contrast = light - dark;
  if (!(contrast > 20)) return null; // corners off the symbol, or no contrast
  const threshold = (dark + light) / 2;

  const grid: boolean[][] = [];
  for (let row = 0; row < n; row++) {
    const r: boolean[] = [];
    for (let col = 0; col < n; col++) {
      const f = fixedModule(row, col, info.regionBlock);
      r.push(f ?? lum[row * n + col] < threshold);
    }
    grid.push(r);
  }
  return { grid, contrast };
}

/** Clean black/white render, `pxPerModule` per module, `quietModules` white border. */
export function renderDMGrid(grid: boolean[][], pxPerModule: number, quietModules = 0): HTMLCanvasElement {
  const n = grid.length;
  const size = (n + quietModules * 2) * pxPerModule;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = '#000000';
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      if (grid[row][col]) ctx.fillRect((col + quietModules) * pxPerModule, (row + quietModules) * pxPerModule, pxPerModule, pxPerModule);
    }
  }
  return c;
}

// ---- Secure DM (SDM) canvas -----------------------------------------------------
// The printed SDM *is* the generator's 88x88 px watermark canvas (no quiet
// zone), read as 11x11 blocks of 8 px. Two generator layouts exist
// (SDM_API_Reference.md, 2026-10-19):
//   'uniform' — current: the whole 18x18 code resized to 88 px (~4.9 px/module)
//   'cut'     — before 2026-10-19: 5 px/module (90 px) with the last 2 px cut,
//               so the last module row/column is 3 px
// The watermark mapping (printed extent -> 88 px) is the same for both; only
// the module grid used for the alignment reference differs.

export interface DMCanvasLayout {
  /** Modules per side of the full symbol (18). */
  modules: number;
  /** Printed / watermark canvas side in generator px (88). */
  canvasPx: number;
  /** Module size of the older 'cut' layout in generator px (5). */
  cutModulePx: number;
}

export type DMCanvasVariant = 'uniform' | 'cut';

/** Module [start, end) along one axis in canvas px at `scale`. */
function moduleSpan(i: number, layout: DMCanvasLayout, scale: number, variant: DMCanvasVariant): [number, number] {
  if (variant === 'cut') {
    return [i * layout.cutModulePx * scale, Math.min((i + 1) * layout.cutModulePx, layout.canvasPx) * scale];
  }
  const m = layout.canvasPx / layout.modules;
  return [i * m * scale, (i + 1) * m * scale];
}

/**
 * Tight bounding box of the code inside a perspective-corrected crop that
 * includes some white margin. Needed because zxing's DM corners can sit about
 * half a module outside the real edge on soft/noisy edges (measured
 * 2026-10-19: 444 px reported for a 423 px code -> 47% BER vs 5% from the true
 * edges). Rows/columns count as code when a noticeable share of their pixels
 * is dark; the solid L finder and the dashed timing edges guarantee that.
 */
export function findCodeExtent(canvas: HTMLCanvasElement): { x: number; y: number; w: number; h: number } | null {
  const W = canvas.width, H = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || W < 20 || H < 20) return null;
  const { data } = ctx.getImageData(0, 0, W, H);
  const lum = new Float32Array(W * H);
  let lo = 255, hi = 0;
  for (let i = 0; i < W * H; i++) {
    const v = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    lum[i] = v;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (hi - lo < 40) return null;
  const t = (lo + hi) / 2;
  const colDark = new Float32Array(W), rowDark = new Float32Array(H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (lum[y * W + x] < t) {
        colDark[x]++;
        rowDark[y]++;
      }
    }
  }
  // A code row/column is >= ~25% dark (timing edges are 50%); the white margin
  // is ~0%. 10% leaves room for blur and a slightly tilted edge.
  const first = (a: Float32Array, len: number, n: number) => { for (let i = 0; i < n; i++) if (a[i] / len > 0.1) return i; return -1; };
  const last = (a: Float32Array, len: number, n: number) => { for (let i = n - 1; i >= 0; i--) if (a[i] / len > 0.1) return i; return -1; };
  const x0 = first(colDark, H, W), x1 = last(colDark, H, W), y0 = first(rowDark, W, H), y1 = last(rowDark, W, H);
  if (x0 < 0 || y0 < 0 || x1 <= x0 || y1 <= y0) return null;
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  // Sanity: roughly square and most of the crop (we only pad by ~12%).
  if (w < W * 0.6 || h < H * 0.6 || Math.abs(w - h) > Math.max(w, h) * 0.15) return null;
  return { x: x0, y: y0, w, h };
}

/**
 * Sample the module grid from a capture of the canvas (centre-of-module means,
 * threshold from the fixed finder/timing modules, fixed modules forced). Uses
 * the uniform grid: its module centres land inside the right module for both
 * layouts (worst case, the 'cut' layout's 3 px last module, still inside).
 */
export function sampleDMCanvasGrid(canvas: HTMLCanvasElement, layout: DMCanvasLayout, regionBlock: number): { grid: boolean[][]; contrast: number } | null {
  const scale = 2;
  const px = layout.canvasPx * scale;
  const c = document.createElement('canvas');
  c.width = px;
  c.height = px;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(canvas, 0, 0, px, px);
  const { data } = ctx.getImageData(0, 0, px, px);
  const n = layout.modules;
  const lum = new Float64Array(n * n);
  for (let row = 0; row < n; row++) {
    const [y0, y1] = moduleSpan(row, layout, scale, 'uniform');
    const cy = (y0 + y1) / 2;
    for (let col = 0; col < n; col++) {
      const [x0, x1] = moduleSpan(col, layout, scale, 'uniform');
      const cx = (x0 + x1) / 2;
      let sum = 0, k = 0;
      for (let y = Math.floor(cy - 1.5); y <= Math.ceil(cy + 1.5) - 1; y++) {
        for (let x = Math.floor(cx - 1.5); x <= Math.ceil(cx + 1.5) - 1; x++) {
          if (x < 0 || y < 0 || x >= px || y >= px) continue;
          const i = (y * px + x) * 4;
          sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          k++;
        }
      }
      lum[row * n + col] = k ? sum / k : 255;
    }
  }
  let darkSum = 0, darkN = 0, lightSum = 0, lightN = 0;
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const f = fixedModule(row, col, regionBlock);
      if (f === true) { darkSum += lum[row * n + col]; darkN++; }
      else if (f === false) { lightSum += lum[row * n + col]; lightN++; }
    }
  }
  const contrast = lightSum / lightN - darkSum / darkN;
  if (!(contrast > 20)) return null;
  const threshold = (darkSum / darkN + lightSum / lightN) / 2;
  const grid: boolean[][] = [];
  for (let row = 0; row < n; row++) {
    const r: boolean[] = [];
    for (let col = 0; col < n; col++) r.push(fixedModule(row, col, regionBlock) ?? lum[row * n + col] < threshold);
    grid.push(r);
  }
  return { grid, contrast };
}

/** Clean render of the canvas in the given layout, at `scale`x the generator's px. */
export function renderDMCanvas(grid: boolean[][], layout: DMCanvasLayout, scale: number, variant: DMCanvasVariant): HTMLCanvasElement {
  const px = layout.canvasPx * scale;
  const c = document.createElement('canvas');
  c.width = px;
  c.height = px;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, px, px);
  ctx.fillStyle = '#000000';
  grid.forEach((row, r) =>
    row.forEach((dark, col) => {
      if (!dark) return;
      const [x0, x1] = moduleSpan(col, layout, scale, variant);
      const [y0, y1] = moduleSpan(r, layout, scale, variant);
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
    }),
  );
  return c;
}
