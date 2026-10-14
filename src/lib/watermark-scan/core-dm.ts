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
function fixedModule(row: number, col: number, block: number): boolean | null {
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
