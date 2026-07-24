// CM marker geometry per size letter. Single source of truth — imported by the
// scan page and mirrored (with a keep-in-sync comment) by
// scripts/generate-cm-label.mjs, which runs outside the TS build so it can't
// import this directly.
export const MARKER_SIZE_MAP: Record<string, { markerSize: number; borderWidth: number; whiteBorderWidth: number; smallBlackSquareSize: number; alignmentMultiple: number; alignmentSize: number }> = {
  a: { markerSize: 152, borderWidth: 13, whiteBorderWidth: 11, smallBlackSquareSize: 26, alignmentMultiple: 3, alignmentSize: 456 },
  b: { markerSize: 145, borderWidth: 13, whiteBorderWidth: 10, smallBlackSquareSize: 25, alignmentMultiple: 3, alignmentSize: 435 },
  c: { markerSize: 140, borderWidth: 12, whiteBorderWidth: 10, smallBlackSquareSize: 24, alignmentMultiple: 4, alignmentSize: 560 },
  d: { markerSize: 134, borderWidth: 12, whiteBorderWidth: 10, smallBlackSquareSize: 23, alignmentMultiple: 4, alignmentSize: 536 },
  e: { markerSize: 129, borderWidth: 11, whiteBorderWidth:  9, smallBlackSquareSize: 22, alignmentMultiple: 4, alignmentSize: 516 },
  f: { markerSize: 125, borderWidth: 11, whiteBorderWidth:  9, smallBlackSquareSize: 21, alignmentMultiple: 4, alignmentSize: 500 },
  g: { markerSize: 120, borderWidth: 10, whiteBorderWidth:  9, smallBlackSquareSize: 21, alignmentMultiple: 4, alignmentSize: 480 },
  h: { markerSize: 116, borderWidth: 10, whiteBorderWidth:  8, smallBlackSquareSize: 20, alignmentMultiple: 4, alignmentSize: 464 },
  i: { markerSize: 112, borderWidth: 10, whiteBorderWidth:  8, smallBlackSquareSize: 19, alignmentMultiple: 4, alignmentSize: 448 },
  j: { markerSize: 109, borderWidth:  9, whiteBorderWidth:  8, smallBlackSquareSize: 19, alignmentMultiple: 5, alignmentSize: 545 },
  k: { markerSize: 106, borderWidth:  9, whiteBorderWidth:  8, smallBlackSquareSize: 18, alignmentMultiple: 5, alignmentSize: 530 },
  l: { markerSize: 102, borderWidth:  9, whiteBorderWidth:  7, smallBlackSquareSize: 18, alignmentMultiple: 5, alignmentSize: 510 },
  m: { markerSize: 100, borderWidth:  9, whiteBorderWidth:  7, smallBlackSquareSize: 17, alignmentMultiple: 5, alignmentSize: 500 },
  n: { markerSize:  97, borderWidth:  8, whiteBorderWidth:  7, smallBlackSquareSize: 17, alignmentMultiple: 5, alignmentSize: 485 },
  o: { markerSize:  94, borderWidth:  8, whiteBorderWidth:  7, smallBlackSquareSize: 16, alignmentMultiple: 5, alignmentSize: 470 },
  p: { markerSize:  92, borderWidth:  8, whiteBorderWidth:  7, smallBlackSquareSize: 16, alignmentMultiple: 5, alignmentSize: 460 },
  q: { markerSize:  89, borderWidth:  8, whiteBorderWidth:  6, smallBlackSquareSize: 15, alignmentMultiple: 6, alignmentSize: 534 },
  r: { markerSize:  87, borderWidth:  8, whiteBorderWidth:  6, smallBlackSquareSize: 15, alignmentMultiple: 6, alignmentSize: 522 },
  s: { markerSize:  85, borderWidth:  7, whiteBorderWidth:  6, smallBlackSquareSize: 15, alignmentMultiple: 6, alignmentSize: 510 },
  t: { markerSize:  83, borderWidth:  7, whiteBorderWidth:  6, smallBlackSquareSize: 14, alignmentMultiple: 6, alignmentSize: 498 },
};

export const VALID_CM_LETTERS = new Set(Object.keys(MARKER_SIZE_MAP));
