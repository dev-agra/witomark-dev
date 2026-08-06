// Frame payload encoding — shrinks the binary noise frames before upload.
//
// Each frame is a flat array of 0/1 values (grid_size² bits). Sending them as a
// JSON integer array costs ~2 bytes per bit (e.g. 90×90×20 ≈ 318KB). Bit-packing
// (8 bits → 1 byte) + base64 cuts that ~12×; hex ~8×. This makes uploads far more
// reliable on mobile uplinks (see the dropped-upload UnreadablePostError issue).
//
// THE BACKEND MUST DECODE THIS. The request body carries:
//   frame_encoding : "json" | "base64" | "hex"
//   bits_per_frame : number   (how many real bits per frame; the last packed byte
//                              may contain padding bits to ignore)
//   frames         : number[][]  when "json"
//                    string[]     when "base64" / "hex"  (one packed string/frame)
// Bit order within each byte is MSB-first (bit index 0 → 0x80).

export type FrameEncoding = "json" | "base64" | "hex";

// Single toggle for staging tests. Flip to "hex" or "json" and redeploy.
export const FRAME_ENCODING: FrameEncoding = "base64";

// Pack a 0/1 array into bytes, MSB-first (bit 0 → high bit of byte 0).
// Exported — src/lib/ts-frame-api.ts reuses this exact packing (its own
// frame_encoding/bits_per_frame field conventions differ slightly from
// encodeFrames() below, e.g. it never sends frame_encoding:"json", so it can't
// reuse encodeFrames() itself, but the underlying bit-packing must stay identical).
export function packBits(frame: number[]): Uint8Array {
  const bytes = new Uint8Array(Math.ceil(frame.length / 8));
  for (let i = 0; i < frame.length; i++) {
    if (frame[i]) bytes[i >> 3] |= 1 << (7 - (i & 7));
  }
  return bytes;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
  return hex;
}

// Returns the frame-related body fields for the active encoding. Spread this into
// the request body in place of `frames`.
export function encodeFrames(frames: number[][]): Record<string, unknown> {
  const bits_per_frame = frames[0]?.length ?? 0;
  if (FRAME_ENCODING === "json") {
    return { frames, frame_encoding: "json", bits_per_frame };
  }
  const enc = FRAME_ENCODING === "hex" ? bytesToHex : bytesToBase64;
  return {
    frames: frames.map((f) => enc(packBits(f))),
    frame_encoding: FRAME_ENCODING,
    bits_per_frame,
  };
}
