"use client";

import { useState } from "react";
import { useDebug } from "@/lib/debug-context";

interface Props {
  zoomLevel: number;
  onZoomChange: (z: number) => Promise<void>;
  backCameraDevices: MediaDeviceInfo[];
  selectedDeviceId: string | null;
  onDeviceChange: (id: string) => void;
  // DM-only: show the Data Matrix warp-size input (px). Omitted for QR.
  showDmWarp?: boolean;
}

export default function DebugPanel({
  zoomLevel,
  onZoomChange,
  backCameraDevices,
  selectedDeviceId,
  onDeviceChange,
  showDmWarp = false,
}: Props) {
  const {
    logs,
    extractionImages,
    binaryFrames,
    qrSizeRange,
    setQRSizeRange,
    dmWarpSize,
    setDmWarpSize,
  } = useDebug();
  const [copied, setCopied] = useState(false);

  const binaryFramesText = binaryFrames
    .map((frame, i) => `Frame ${i + 1}: ${frame.join("")}`)
    .join("\n");

  const copyBinaryFrames = async () => {
    await navigator.clipboard.writeText(binaryFramesText);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="mt-4 p-4 bg-gray-900 text-white text-xs rounded-xl space-y-4">
      <p className="font-bold text-yellow-400">DEBUG PANEL</p>

      {/* Zoom slider */}
      <div>
        <label className="block mb-1">Zoom: {zoomLevel.toFixed(1)}×</label>
        <input
          type="range"
          min={1}
          max={8}
          step={0.1}
          value={zoomLevel}
          onChange={(e) => onZoomChange(parseFloat(e.target.value))}
          className="w-full accent-yellow-400"
        />
      </div>

      {/* Camera dropdown */}
      {backCameraDevices.length > 0 && (
        <div>
          <label className="block mb-1">Camera</label>
          <select
            value={selectedDeviceId ?? ""}
            onChange={(e) => onDeviceChange(e.target.value)}
            className="w-full bg-gray-800 text-white p-1.5 rounded"
          >
            {backCameraDevices.map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                Cam {i + 1}{d.label ? `: ${d.label.slice(0, 30)}` : ""}
              </option>
            ))}
          </select>
        </div>
      )}

      {/* QR size range */}
      <div>
        <label className="block mb-1 font-semibold text-gray-300">QR Size Range (px)</label>
        <div className="flex gap-2">
          {(["min", "ideal", "max"] as const).map((key) => (
            <div key={key} className="flex-1">
              <label className="block text-gray-400 capitalize">{key}</label>
              <input
                type="number"
                value={qrSizeRange[key]}
                onChange={(e) =>
                  setQRSizeRange({ ...qrSizeRange, [key]: parseInt(e.target.value) || 0 })
                }
                className="w-full mt-0.5 bg-gray-800 text-white p-1 rounded text-center"
              />
            </div>
          ))}
        </div>
      </div>

      {/* DM warp size (Data Matrix only) */}
      {showDmWarp && (
        <div>
          <label className="block mb-1 font-semibold text-gray-300">
            DM Warp Size (px)
          </label>
          <input
            type="number"
            step={18}
            value={dmWarpSize}
            onChange={(e) => setDmWarpSize(parseInt(e.target.value) || 0)}
            className="w-full bg-gray-800 text-white p-1.5 rounded text-center"
          />
          <p className="text-gray-500 mt-0.5 text-[9px]">
            720 = 18 modules × 40px. Use multiples of 18 to keep modules whole.
          </p>
        </div>
      )}

      {/* Extraction images */}
      {Object.values(extractionImages).some(Boolean) && (
        <div>
          <label className="block mb-2 font-semibold text-gray-300">QR Extraction</label>
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                ["captured", extractionImages.captured],
                ["reference", extractionImages.reference],
                ["aligned", extractionImages.aligned],
                ["extracted", extractionImages.extracted],
                ["binarised", extractionImages.binarised],
              ] as [string, string | undefined][]
            )
              .filter(([, src]) => !!src)
              .map(([label, src]) => (
                <div key={label} className="flex flex-col items-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={src} alt={label} className="w-full rounded border border-gray-700" />
                  <span className="text-gray-400 text-[9px] mt-0.5">{label}</span>
                </div>
              ))}
          </div>
        </div>
      )}

      {/* Binary frames (raw 0/1 arrays sent to backend) */}
      {binaryFrames.length > 0 && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="font-semibold text-gray-300">
              Binary Frames ({binaryFrames.length})
            </label>
            <button
              type="button"
              onClick={copyBinaryFrames}
              className="px-2 py-0.5 rounded bg-yellow-500 text-black font-semibold text-[10px]"
            >
              {copied ? "Copied!" : "Copy"}
            </button>
          </div>
          <textarea
            readOnly
            value={binaryFramesText}
            className="w-full h-32 bg-gray-800 text-green-400 p-2 rounded font-mono text-[9px] resize-none"
          />
        </div>
      )}

      {/* Logs */}
      <div>
        <label className="block mb-1 font-semibold text-gray-300">Logs</label>
        <textarea
          readOnly
          value={logs.join("\n")}
          className="w-full h-32 bg-gray-800 text-green-400 p-2 rounded font-mono text-[9px] resize-none"
        />
      </div>
    </div>
  );
}
