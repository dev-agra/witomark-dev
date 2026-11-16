// "Download images": the aligned colour marker (320 x 320, upright, perspective-corrected) of every scored frame
// as PNGs in a zip, with a CSV of each frame's correlation and BER.

import { zipStore } from "./xlsx-lite";
import { downloadBlob } from "./scan-session";

export interface ZipFrame { rgba: Uint8ClampedArray; w: number; h: number; ber: number | null; rho: number | null }

function rgbaToPng(rgba: Uint8ClampedArray, w: number, h: number): Promise<Uint8Array> {
  const c = document.createElement("canvas");
  c.width = w; c.height = h;
  c.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0);
  return new Promise((resolve, reject) =>
    c.toBlob((b) => (b ? b.arrayBuffer().then((ab) => resolve(new Uint8Array(ab))) : reject(new Error("PNG encode failed"))), "image/png"));
}

export async function buildFramesZip(id: string, frames: ZipFrame[]): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const files: { name: string; data: Uint8Array }[] = [];
  const rows = ["frame,file,ber_percent,rho,width,height"];
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    const name = `frame_${String(i + 1).padStart(2, "0")}${f.ber === null ? "" : `_BER${f.ber.toFixed(1)}`}.png`;
    files.push({ name, data: await rgbaToPng(f.rgba, f.w, f.h) });
    rows.push(`${i + 1},${name},${f.ber === null ? "" : f.ber.toFixed(2)},${f.rho === null ? "" : f.rho.toFixed(2)},${f.w},${f.h}`);
  }
  const NL = String.fromCharCode(10);
  files.push({ name: "frames.csv", data: enc.encode(["decoded id," + id, ...rows].join(NL) + NL) });
  return zipStore(files);
}

export function framesZipName(id: string, d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `frames ${id.replace(/[^\w.-]+/g, "_")} ${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}.zip`;
}

export { downloadBlob };
