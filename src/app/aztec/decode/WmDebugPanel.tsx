"use client";
// Watermark BER per scored frame, as a plain table (decode page, inside "Debug details").

import React from "react";
import { WM_PAIR_PRESETS, samePair, type CoeffPair } from "@/lib/aztec/watermark";
import { bestBer, firstBelow, WM_MAX_FRAMES, type ScoredFrame } from "@/lib/aztec/wm-scoring";

interface Props {
  frames: ScoredFrame[];
  pair: CoeffPair;
  onPair: (p: CoeffPair) => void;
  threshold: number;
  onThreshold: (t: number) => void;
  /** Frames still being scored, or null when the scan has ended. */
  scanning: boolean;
}

export function WmDebugPanel({ frames, pair, onPair, threshold, onThreshold, scanning }: Props) {
  const best = bestBer(frames);
  const first = firstBelow(frames, threshold);
  const presetIdx = WM_PAIR_PRESETS.findIndex((p) => samePair(p.pair, pair));
  return (
    <div className="mt-3 rounded-xl border border-gray-200 p-3 text-left">
      <div className="mb-2 flex items-center justify-between text-[10px] uppercase tracking-wide text-gray-400">
        <span>Watermark BER per frame</span>
        {scanning && <span>{frames.length}/{WM_MAX_FRAMES}</span>}
      </div>
      <div className="mb-2 flex flex-wrap items-center gap-3 text-ref text-gray-500">
        <label className="flex items-center gap-1">
          Pair
          <select
            value={presetIdx}
            onChange={(e) => { const i = Number(e.target.value); if (i >= 0) onPair(WM_PAIR_PRESETS[i].pair); }}
            className="rounded border border-gray-300 px-1 py-0.5 text-black"
          >
            {presetIdx < 0 && <option value={-1}>Custom ({pair[0].join(",")}/{pair[1].join(",")})</option>}
            {WM_PAIR_PRESETS.map((p, i) => <option key={p.name} value={i}>{p.name}</option>)}
          </select>
        </label>
        <label className="flex items-center gap-1">
          Threshold %
          <input
            type="number" min={1} max={50} value={threshold}
            onChange={(e) => onThreshold(Math.max(1, Math.min(50, Number(e.target.value) || 32)))}
            className="w-14 rounded border border-gray-300 px-1 py-0.5 font-mono text-black"
          />
        </label>
      </div>
      {best !== null && (
        <p className="mb-1 font-mono text-sm text-black">
          Best BER {best.ber.toFixed(1)}% (frame {best.index + 1})
          {first !== null ? ` · first ≤ ${threshold}% at frame ${first + 1}` : ` · none ≤ ${threshold}%`}
        </p>
      )}
      <table className="w-full border-collapse text-[12px]">
        <thead>
          <tr className="text-left text-gray-400"><th className="py-0.5 font-normal">Frame</th><th className="text-right font-normal">ρ</th><th className="text-right font-normal">BER</th></tr>
        </thead>
        <tbody className="font-mono text-black">
          {frames.map((f) => (
            <tr key={f.index} className={`border-t border-gray-100 ${f.index === first ? "bg-green-50 font-semibold" : ""}`}>
              <td className="py-0.5">{f.index + 1}</td>
              <td className="text-right text-gray-500">{f.rho !== null ? f.rho.toFixed(2) : "—"}</td>
              <td className="text-right">{f.ber.toFixed(1)}%</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
