// CM CORNER-CODE — the marker-size letter (a-t, 20 values) encoded as a 6-bit
// pattern (5 data bits + 1 parity) placed as a 3-row staircase in BOTH bottom
// corners of the marker interior (two identical copies for redundancy). The
// captured marker is normalised to a 70×70 grid; each data cell is 6px in that
// space. Cells are masked out of the fingerprint correlation.
//
// This is the team-selected scheme (supersedes the below-strip cm-letter-code
// approach for the "inside the marker" requirement). Robustness rests on: (a)
// the parity bit detecting a single-bit error within a copy, and (b) two copies
// so a corrupted copy can be dropped in favour of the good one.
//
// DEFAULTS ARE PROVISIONAL: LETTER_VALUE (a=0..t=19), even parity, and the
// staircase bit-order below are placeholders that exactly match the current
// prototype render — swap them for the team's final table / diagram once
// confirmed. Everything downstream reads from these constants.

import { MARKER_SIZE_MAP } from "@/constants/cm";

export const LETTER_ORDER: string[] = "abcdefghijklmnopqrst".split(""); // a..t (20)
export const DATA_BITS = 5;      // 2^5 = 32 ≥ 20 letters
export const PARITY_BITS = 1;
export const TOTAL_BITS = DATA_BITS + PARITY_BITS; // 6
// The team's table starts data values at 4 (a=4 … t=23), not 0. So the 5-bit
// data value = letterIndex + VALUE_OFFSET, MSB-first, then an even parity bit.
export const VALUE_OFFSET = 4;

// ─── Authoritative letter table (from the team spreadsheet) ─────────────────
// binary = 6-bit "Binary denotation (Even parity)"; setting = per-pixel size
// (mm); alignMultiple/alignSize mirror MARKER_SIZE_MAP. This is the source of
// truth for binary↔letter — do NOT derive it, it's copied from the sheet.
// binary + setting are unique to the corner-code scheme (from the sheet). The
// geometry (markerPx/alignMultiple/alignSize) is DERIVED from the canonical
// MARKER_SIZE_MAP so the mapper can never drift from the extraction pipeline.
const CODE_BINARY: Record<string, string> = {
  a: "001001", b: "001010", c: "001100", d: "001111", e: "010001",
  f: "010010", g: "010100", h: "010111", i: "011000", j: "011011",
  k: "011101", l: "011110", m: "100001", n: "100010", o: "100100",
  p: "100111", q: "101000", r: "101011", s: "101101", t: "101110",
};
const CODE_SETTING: Record<string, number> = {
  a: 0.046, b: 0.048, c: 0.050, d: 0.052, e: 0.054, f: 0.056, g: 0.058,
  h: 0.060, i: 0.062, j: 0.064, k: 0.066, l: 0.068, m: 0.070, n: 0.072,
  o: 0.074, p: 0.076, q: 0.078, r: 0.080, s: 0.082, t: 0.084,
};

export interface LetterInfo {
  letter: string; binary: string; setting: number;
  // Canonical marker geometry (from MARKER_SIZE_MAP) — what ECC-align +
  // binarise + grid-extract consume.
  markerPx: number; alignMultiple: number; alignSize: number;
  sizeConfig: (typeof MARKER_SIZE_MAP)[string];
}
export const LETTER_TABLE: LetterInfo[] = LETTER_ORDER.map((letter) => {
  const m = MARKER_SIZE_MAP[letter];
  return {
    letter, binary: CODE_BINARY[letter], setting: CODE_SETTING[letter],
    markerPx: m.markerSize, alignMultiple: m.alignmentMultiple, alignSize: m.alignmentSize,
    sizeConfig: m,
  };
});

const CODE_TO_INFO: Record<string, LetterInfo> = Object.fromEntries(LETTER_TABLE.map((r) => [r.binary, r]));

// Look up a 6-bit binary string ("010101") → its letter/setting, or null if the
// code isn't one of the 20 valid ones (parity/pattern mismatch → rescan).
export function lookupCode(binary: string): LetterInfo | null {
  return CODE_TO_INFO[binary] ?? null;
}

// True if the 6-bit string has even parity (valid codeword shape).
export function hasEvenParity(binary: string): boolean {
  return [...binary].reduce((a, c) => a + (c === "1" ? 1 : 0), 0) % 2 === 0;
}

// Parity gate used by BOTH resolveMarker (corner-read's 2-copy flow) and the
// batch majority-vote filter (corner-scan's processAllFrames) — a code is
// acceptable only if it genuinely has even parity. (No dev/test override —
// real letter-coded markers are available now, so misreads should be rejected,
// not special-cased.)
export function passesParityGate(binary: string): boolean {
  return hasEvenParity(binary);
}

// ─── The mapper: read result → CM marker extraction config ───────────────────
// Hooks the corner-code output to the production pipeline. Applies the parity
// discard (odd number of 1s → invalid) and the two-copy redundancy, then hands
// back the canonical MARKER_SIZE_MAP geometry the grid-extractor needs.
export interface ResolvedMarker {
  letter: string | null;
  binary: string | null;
  sizeConfig: (typeof MARKER_SIZE_MAP)[string] | null;
  accepted: boolean;
  reason: string;
}
export function resolveMarker(binaryA: string, binaryB: string): ResolvedMarker {
  // A copy is usable only if it passes the parity gate AND is one of the 20 codes.
  const a = passesParityGate(binaryA) ? lookupCode(binaryA) : null;
  const b = passesParityGate(binaryB) ? lookupCode(binaryB) : null;
  const ok = (info: LetterInfo | null, reason: string): ResolvedMarker =>
    ({ letter: info!.letter, binary: info!.binary, sizeConfig: info!.sizeConfig, accepted: true, reason });
  const no = (reason: string): ResolvedMarker => ({ letter: null, binary: null, sizeConfig: null, accepted: false, reason });

  if (a && b && a.binary === b.binary) return ok(a, "both copies valid and agree");
  if (a && b && a.binary !== b.binary) return no(`copies disagree (${a.letter} vs ${b.letter})`);
  if (a && !b) return ok(a, "copy A valid, B discarded");
  if (b && !a) return ok(b, "copy B valid, A discarded");
  return no("no copy passed parity + code check");
}

export function letterToValue(letter: string): number {
  const idx = LETTER_ORDER.indexOf(letter.toLowerCase());
  if (idx < 0) throw new Error(`Unknown marker-size letter "${letter}"`);
  return idx + VALUE_OFFSET;
}
export function valueToLetter(value: number): string | null {
  const idx = value - VALUE_OFFSET;
  return idx >= 0 && idx < LETTER_ORDER.length ? LETTER_ORDER[idx] : null;
}

// Even parity over the 5 data bits (bit that makes the number of 1s even).
export function parityOf(dataBits: number[]): number {
  return dataBits.reduce((a, b) => a ^ (b & 1), 0);
}

// letter → 6 bits, MSB-first data (b4..b0) then the parity bit.
export function encodeLetter(letter: string): number[] {
  const v = letterToValue(letter);
  const data: number[] = [];
  for (let i = DATA_BITS - 1; i >= 0; i--) data.push((v >> i) & 1);
  return [...data, parityOf(data)];
}

export interface CopyRead {
  bits: number[];      // 6 bits as sampled
  parityOk: boolean;   // parity self-check
  value: number;       // decoded 5-bit value (regardless of parity)
  letter: string | null;
}

function readCopy(bits6: number[]): CopyRead {
  const data = bits6.slice(0, DATA_BITS);
  const parity = bits6[DATA_BITS];
  const parityOk = parityOf(data) === parity;
  let value = 0;
  for (let i = 0; i < DATA_BITS; i++) value = (value << 1) | (data[i] & 1);
  return { bits: bits6, parityOk, value, letter: valueToLetter(value) };
}

export interface DecodeResult {
  letter: string | null;
  value: number | null;
  accepted: boolean;
  reason: string;          // why accepted/rejected (for the debug panel)
  copies: CopyRead[];      // per-copy reads
}

// Decode from the two copies. Correction comes from choosing the copy whose
// parity checks; we only accept when the evidence is unambiguous, else reject
// (fail safe → rescan) rather than risk a wrong grid.
export function decodeCopies(copyA: number[], copyB: number[]): DecodeResult {
  const a = readCopy(copyA), b = readCopy(copyB);
  const copies = [a, b];
  const validLetter = (v: number) => valueToLetter(v) !== null;

  // both parity-ok and agree on an in-range value → strongest
  if (a.parityOk && b.parityOk && a.value === b.value && validLetter(a.value))
    return { letter: valueToLetter(a.value), value: a.value, accepted: true, reason: "both copies valid and agree", copies };
  // both parity-ok but disagree → an undetected 2-bit error slipped through; unsafe
  if (a.parityOk && b.parityOk && a.value !== b.value)
    return { letter: null, value: null, accepted: false, reason: "copies valid but disagree — ambiguous", copies };
  // exactly one parity-ok and in range → trust it
  if (a.parityOk && validLetter(a.value) && !b.parityOk)
    return { letter: valueToLetter(a.value), value: a.value, accepted: true, reason: "copy A valid, B failed parity", copies };
  if (b.parityOk && validLetter(b.value) && !a.parityOk)
    return { letter: valueToLetter(b.value), value: b.value, accepted: true, reason: "copy B valid, A failed parity", copies };
  // out-of-range or both failed
  return { letter: null, value: null, accepted: false, reason: "no copy passed parity with an in-range value", copies };
}

// ═══════════════════════════════════════════════════════════════════════════
// READ SIDE — sample the 6 data cells out of a rectified marker.
// ═══════════════════════════════════════════════════════════════════════════
//
// The captured marker is perspective-warped to an upright square (the reader
// uses NORM_SIZE×scale). CELL_CENTERS gives each bit's cell CENTER in
// normalised 70-px units; the sampler scales them to the actual buffer size.

export const NORM_SIZE = 70; // normalised marker (px)
export const CELL = 6;       // data cell size (px) in the 70×70 space
export const INSET_CELLS = 1; // margin from interior edge, in cells
//
// ►► TUNE THESE against the printed example markers using the calibration
//    overlay on /cm/corner-read. 3 cells sit in the bottom-left corner
//    (bits 0,1,2) and 3 in the bottom-right (bits 3,4,5). white=1, black=0
//    (matches ts_fingerprint_pipeline.ipynb's paint_corner_code/read_corner_code
//    — was inverted here previously; see sampleTwoCopies for why that's a
//    dangerous-quiet bug, not a loud one).

const READ_ROW_Y = NORM_SIZE - CELL * 1.5; // vertical centre, just above bottom frame
export const CELL_CENTERS: Array<{ cx: number; cy: number }> = [
  { cx: CELL * 1.5, cy: READ_ROW_Y }, // bit 0 (bottom-left, leftmost)
  { cx: CELL * 2.5, cy: READ_ROW_Y }, // bit 1
  { cx: CELL * 3.5, cy: READ_ROW_Y }, // bit 2
  { cx: NORM_SIZE - CELL * 3.5, cy: READ_ROW_Y }, // bit 3 (bottom-right)
  { cx: NORM_SIZE - CELL * 2.5, cy: READ_ROW_Y }, // bit 4
  { cx: NORM_SIZE - CELL * 1.5, cy: READ_ROW_Y }, // bit 5 (rightmost)
];

// Cell sample boxes for a WxH buffer (for the sampler and the debug overlay).
export function cellBoxes(W: number, H: number): CellRect[] {
  const sx = W / NORM_SIZE, sy = H / NORM_SIZE;
  return CELL_CENTERS.map((c, bit) => ({
    x: (c.cx - CELL / 2) * sx, y: (c.cy - CELL / 2) * sy, w: CELL * sx, h: CELL * sy, bit,
  }));
}

// Otsu threshold over a normalised grayscale buffer (0=black..1=white).
// When the between-class variance is maximal across a PLATEAU of thresholds
// (bimodal image with a gap, e.g. clean black-on-white cells), we return the
// MIDDLE of that plateau — otherwise the tie would land at a useless extreme.
export function otsuThreshold(gray: Float32Array | number[]): number {
  const hist = new Array(256).fill(0);
  for (let i = 0; i < gray.length; i++) hist[Math.min(255, Math.max(0, Math.round(gray[i] * 255)))]++;
  const total = gray.length;
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, max = -1, firstI = 128, lastI = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i]; if (!wB) continue;
    const wF = total - wB; if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > max) { max = between; firstI = lastI = i; }
    else if (between === max) { lastI = i; }
  }
  return ((firstI + lastI) / 2) / 255;
}

export interface BitsRead {
  bits: number[];       // 6 bits, white=1 black=0, bit0..bit5
  binary: string;       // "010101"
  cellGray: number[];   // sampled mean gray per cell (0=black..1=white)
  threshold: number;
}

// Sample the mean gray of a cell box's central ~60% (0=black..1=white).
function cellMean(gray: Float32Array | number[], W: number, b: CellRect): number {
  const x0 = Math.round(b.x + b.w * 0.2), x1 = Math.round(b.x + b.w * 0.8);
  const y0 = Math.round(b.y + b.h * 0.2), y1 = Math.round(b.y + b.h * 0.8);
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y++) { const row = y * W; for (let x = x0; x < x1; x++) { sum += gray[row + x]; n++; } }
  return n ? sum / n : 1;
}

// The real layout: each bottom corner holds the FULL 6-bit code as a triangle
//   bit0          (apex)
//   bit1 bit2
//   bit3 bit4 bit5
// anchored INSET_CELLS in from the outer black frame. Both corners are copies.
export interface TwoCopyRead {
  copyA: number[]; copyB: number[];   // 6 bits each (bl, br)
  binaryA: string; binaryB: string;
  grayA: number[]; grayB: number[];
  threshold: number;
}

// Cell boxes for one corner's triangle scaled to a WxH buffer (for sampling +
// the debug overlay). corner: "bl" or "br".
export function cornerBoxes(corner: "bl" | "br", W: number, H: number, geom?: CornerGeom): CellRect[] {
  const sx = W / NORM_SIZE, sy = H / NORM_SIZE;
  return cornerCells(corner, geom).map((c) => ({ x: c.x * sx, y: c.y * sy, w: c.w * sx, h: c.h * sy, bit: c.bit }));
}

// Read both corner triangles (two copies of the 6-bit code).
export function sampleTwoCopies(gray: Float32Array | number[], W: number, H: number, threshold?: number, geom?: CornerGeom): TwoCopyRead {
  const thr = threshold ?? otsuThreshold(gray);
  const read = (corner: "bl" | "br") => {
    const boxes = cornerBoxes(corner, W, H, geom);
    const g = boxes.map((b) => cellMean(gray, W, b));
    // white = 1, black = 0 — matches the reference notebook's paint_corner_code
    // / read_corner_code convention exactly (ts_fingerprint_pipeline.ipynb,
    // cell 73a441a2 + its own "Quick Reference" table). Getting this backwards
    // doesn't fail loudly: 16 of the 20 letter codes (e..t) are each other's
    // exact bitwise complements, so an inverted read still lands on a real,
    // valid-looking, WRONG letter (e.g. h <-> q) instead of erroring out.
    return { bits: g.map((m) => (m < thr ? 0 : 1)), gray: g };
  };
  const a = read("bl"), b = read("br");
  return { copyA: a.bits, copyB: b.bits, binaryA: a.bits.join(""), binaryB: b.bits.join(""), grayA: a.gray, grayB: b.gray, threshold: thr };
}

// Sample the 6 cells from a rectified grayscale marker (0=black..1=white).
// Averages the central ~60% of each cell, thresholds (black→1). If no threshold
// is given, uses Otsu over the whole buffer.
export function sampleBits(gray: Float32Array | number[], W: number, H: number, threshold?: number): BitsRead {
  const thr = threshold ?? otsuThreshold(gray);
  const boxes = cellBoxes(W, H);
  const cellGray: number[] = [];
  const bits: number[] = [];
  for (const b of boxes) {
    const x0 = Math.round(b.x + b.w * 0.2), x1 = Math.round(b.x + b.w * 0.8);
    const y0 = Math.round(b.y + b.h * 0.2), y1 = Math.round(b.y + b.h * 0.8);
    let sum = 0, n = 0;
    for (let y = y0; y < y1; y++) { const row = y * W; for (let x = x0; x < x1; x++) { sum += gray[row + x]; n++; } }
    const mean = n ? sum / n : 1;
    cellGray.push(mean);
    bits.push(mean < thr ? 0 : 1); // white = 1, black = 0 (see sampleTwoCopies)
  }
  return { bits, binary: bits.join(""), cellGray, threshold: thr };
}

// ─── Geometry on the normalised 70×70 marker ────────────────────────────────
// The staircase occupies a 3×3 lower-triangular block in each bottom corner
// (rows: 1 cell, 2 cells, 3 cells). Bit index → (row, col) within that block;
// row 0 is the apex (top). Left corner grows rightward; right corner mirrors.
// col/row are in CELL units; multiply by CELL for pixels. `insetCells` keeps
// the block off the very edge / frame. (NORM_SIZE/CELL/INSET_CELLS declared above.)

// Local (row, col) of each of the 6 bits inside a corner's 3-row triangle.
// row 0 = top, col 0 = leftmost. The two corners lay the SAME 6 bits out in
// DIFFERENT patterns (deliberate — the copies aren't mirror images, so tampering
// can't be applied identically to both). Bit index below = user's cell 1..6 − 1.
//
// LEFT (bottom-left):        RIGHT (bottom-right):
//   1                              6
//   2 3                          4 5
//   4 5 6                      1 2 3
export const STAIR_LEFT: Array<{ row: number; col: number }> = [
  { row: 0, col: 0 },                                        // bit0 (cell 1) apex
  { row: 1, col: 0 }, { row: 1, col: 1 },                    // bit1,2 (cells 2,3)
  { row: 2, col: 0 }, { row: 2, col: 1 }, { row: 2, col: 2 }, // bit3,4,5 (cells 4,5,6)
];
export const STAIR_RIGHT: Array<{ row: number; col: number }> = [
  { row: 2, col: 0 }, { row: 2, col: 1 }, { row: 2, col: 2 }, // bit0,1,2 (cells 1,2,3) bottom row
  { row: 1, col: 1 }, { row: 1, col: 2 },                    // bit3,4 (cells 4,5)
  { row: 0, col: 2 },                                        // bit5 (cell 6) apex top-right
];
// Back-compat alias.
export const STAIR_LOCAL = STAIR_LEFT;

export interface CellRect { x: number; y: number; w: number; h: number; bit: number; }

// Tunable triangle geometry, all in NORM_SIZE (70) px. cell = cell size;
// bottomInset / sideInset = gap from the marker's bottom / side edge to the
// triangle block. Adjust live on /cm/corner-read, then bake the values here.
export interface CornerGeom { cell: number; bottomInset: number; sideInset: number; }
// bottomInset/sideInset=6 (not the originally-calibrated 5/5.5, and NOT the
// briefly-tried 8/8). On the real printed marker, the corner-code cells sit
// flush against the black border (touching it), not floating with a gap — an
// on-device photo confirmed this directly. MARKER_SIZE_MAP's border ratio
// varies 8.24%-9.20% of the whole marker across the 20 letters (mean 8.66%,
// i.e. 6.06/70); 8/70≈11.4% (the earlier attempt) overcorrected and left a
// clearly visible gap on every letter. 6/70≈8.57% ≈ the mean ratio, giving a
// worst-case of only ~2-3px gap/overlap out of ~39-48px cells — touching for
// all 20 letters, matching the real print. Re-verify against a real printed
// marker on /cm/corner-read if reading regresses — this is a shared geometry
// used by BOTH the reader and the reference-marker drawer.
export const DEFAULT_GEOM: CornerGeom = { cell: 6, bottomInset: 6, sideInset: 6 };

// Absolute cell rectangles (px, in 70×70 space) for one corner copy, indexed by
// bit. Left block hugs the left frame, right block hugs the right frame; both
// grow upward from the bottom. Layouts differ (STAIR_LEFT vs STAIR_RIGHT).
export function cornerCells(corner: "bl" | "br", geom: CornerGeom = DEFAULT_GEOM): CellRect[] {
  const { cell, bottomInset, sideInset } = geom;
  const top = NORM_SIZE - bottomInset - 3 * cell;                    // block top edge
  const layout = corner === "bl" ? STAIR_LEFT : STAIR_RIGHT;
  const xOrigin = corner === "bl"
    ? sideInset                                                      // left block, col0 leftmost
    : NORM_SIZE - sideInset - 3 * cell;                             // right block, col0 leftmost
  return layout.map(({ row, col }, bit) => ({
    x: xOrigin + col * cell, y: top + row * cell, w: cell, h: cell, bit,
  }));
}

// ─── Majority vote across many reads ─────────────────────────────────────────
// Per-bit-position majority across N same-length binary strings. Used to fold
// many corner-code reads (e.g. 2 copies × 20 captured frames = up to 40) into
// one consensus code instead of trusting any single read — the same principle
// as the two-copy redundancy, just over more samples. Ties resolve to "1"
// (arbitrary but deterministic; a genuine tie means the bit is unreadable
// either way, so this doesn't bias correctness).
export function majorityVoteBinary(codes: string[], length: number = TOTAL_BITS): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    let ones = 0, total = 0;
    for (const c of codes) { if (c.length > i) { total++; if (c[i] === "1") ones++; } }
    out += total > 0 && ones * 2 >= total ? "1" : "0";
  }
  return out;
}

// ─── Corner-block rendering (for the ECC reference marker) ──────────────────
// EXACT per-letter geometry (not the approximate NORM_SIZE fraction cornerCells
// uses for live reading, where the letter is still unknown). Ported from the
// validated reference notebook (ts_fingerprint_pipeline.ipynb, 200/200 pass
// across all 20 settings): cell size = the marker's own border width, and the
// 3-cell block sits flush against the interior edge (row_start = grid - 3*border)
// — zero gap by construction, confirmed against a real printed marker. Safe to
// use here (unlike in cornerCells) because buildReferenceForConfig only calls
// this AFTER the letter has resolved, so borderWidth/markerSize are known exactly.
const CORNER_TRI_ROW_MAJOR: Array<[number, number]> = [[0, 0], [1, 0], [1, 1], [2, 0], [2, 1], [2, 2]];

export function exactCornerCells(
  markerSize: number, borderWidth: number, alignmentMultiple: number, corner: "bl" | "br",
): CellRect[] {
  const grid = markerSize - 2 * borderWidth;
  const rowStart = grid - 3 * borderWidth;
  const layout = corner === "bl" ? CORNER_TRI_ROW_MAJOR : [...CORNER_TRI_ROW_MAJOR].reverse();
  const cellPx = borderWidth * alignmentMultiple;
  return layout.map(([row, col], bit) => {
    const rowNative = rowStart + row * borderWidth;
    const colNative = corner === "bl" ? col * borderWidth : grid - (col + 1) * borderWidth;
    return {
      x: (borderWidth + colNative) * alignmentMultiple,
      y: (borderWidth + rowNative) * alignmentMultiple,
      w: cellPx, h: cellPx, bit,
    };
  });
}

// Draws the resolved letter's codeword as black blocks in both bottom corners
// of the reference marker, using exactCornerCells above. The reference marker
// ECC aligns against should show these blocks — omitting them (or placing them
// approximately) left the reference less faithful to the real printed marker
// than it could be, giving ECC's gradient descent less genuine structure to
// lock onto.
export function drawCornerBlocks(ctx: CanvasRenderingContext2D, letter: string, cfg: { markerSize: number; borderWidth: number; alignmentMultiple: number }): void {
  const info = LETTER_TABLE.find((r) => r.letter === letter);
  if (!info) return;
  const bits = info.binary.split("").map(Number);
  ctx.fillStyle = "#000000";
  for (const corner of ["bl", "br"] as const) {
    for (const cell of exactCornerCells(cfg.markerSize, cfg.borderWidth, cfg.alignmentMultiple, corner)) {
      // white = 1, black = 0 (see sampleTwoCopies) — the canvas background is
      // already white, so only bit=0 cells need an explicit black fill.
      if (!bits[cell.bit]) ctx.fillRect(cell.x, cell.y, cell.w, cell.h);
    }
  }
}
