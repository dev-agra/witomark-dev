"use client";

import { useDebug, QASettings } from "@/lib/debug-context";

const TOGGLES: { key: keyof QASettings; label: string; description: string }[] = [
  {
    key: "forceResolutionTooLow",
    label: "Force Low Resolution",
    description: "Camera always fails the resolution check",
  },
  {
    key: "forceOpencvSlowWarning",
    label: "Force Slow Network Warning",
    description: "Shows the 30s slow network message immediately",
  },
  {
    key: "forceOpencvTimeout",
    label: "Force OpenCV Timeout",
    description: "Fails verification instantly (simulates 90s timeout)",
  },
];

export default function QADebugPanel() {
  const { qaSettings, setQASetting } = useDebug();

  return (
    <div className="mx-4 mb-3 rounded-xl border border-orange-300 bg-orange-50 px-4 py-3">
      <p className="text-xs font-bold text-orange-600 uppercase tracking-wide mb-2">QA Simulation</p>
      <div className="flex flex-col gap-2">
        {TOGGLES.map(({ key, label, description }) => (
          <label key={key} className="flex items-center justify-between gap-3 cursor-pointer">
            <div>
              <p className="text-xs font-semibold text-gray-800">{label}</p>
              <p className="text-[10px] text-gray-500 leading-tight">{description}</p>
            </div>
            <div
              onClick={() => setQASetting(key, !qaSettings[key])}
              className={`relative shrink-0 w-10 h-6 rounded-full transition-colors ${
                qaSettings[key] ? "bg-orange-500" : "bg-gray-300"
              }`}
            >
              <span
                className={`absolute top-1 w-4 h-4 bg-white rounded-full shadow transition-transform ${
                  qaSettings[key] ? "translate-x-5" : "translate-x-1"
                }`}
              />
            </div>
          </label>
        ))}
      </div>
    </div>
  );
}
