"use client";

import React, { createContext, useContext, useState, useCallback, useRef } from "react";
import { SETTINGS, DM_WARP_SIZE } from "@/constants/scanner";

export interface ExtractionImages {
  captured?: string;
  reference?: string;
  aligned?: string;
  extracted?: string;
  binarised?: string;
}

interface QRSizeRange {
  min: number;
  ideal: number;
  max: number;
}

export interface QASettings {
  forceResolutionTooLow: boolean;
  forceOpencvSlowWarning: boolean;
  forceOpencvTimeout: boolean;
}

const DEFAULT_QA_SETTINGS: QASettings = {
  forceResolutionTooLow: false,
  forceOpencvSlowWarning: false,
  forceOpencvTimeout: false,
};

interface DebugContextValue {
  isDebug: boolean;
  enableDebug: () => void;
  toggleDebug: () => void;
  logs: string[];
  addLog: (msg: string) => void;
  extractionImages: ExtractionImages;
  setExtractionImages: (imgs: ExtractionImages) => void;
  binaryFrames: number[][];
  setBinaryFrames: (frames: number[][]) => void;
  qrSizeRange: QRSizeRange;
  setQRSizeRange: (range: QRSizeRange) => void;
  qrSizeRangeRef: React.MutableRefObject<QRSizeRange>;
  dmWarpSize: number;
  setDmWarpSize: (size: number) => void;
  dmWarpSizeRef: React.MutableRefObject<number>;
  qaSettings: QASettings;
  setQASetting: (key: keyof QASettings, value: boolean) => void;
}

const DebugContext = createContext<DebugContextValue | null>(null);

export function DebugProvider({ children }: { children: React.ReactNode }) {
  const defaultRange: QRSizeRange = {
    min: SETTINGS.MIN_QR_SIZE,
    ideal: SETTINGS.TARGET_QR_SIZE,
    max: SETTINGS.MAX_QR_SIZE,
  };

  const [isDebug, setIsDebug] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [extractionImages, setExtractionImagesState] = useState<ExtractionImages>({});
  const [binaryFrames, setBinaryFramesState] = useState<number[][]>([]);
  const [qrSizeRange, setQRSizeRangeState] = useState<QRSizeRange>(defaultRange);
  const qrSizeRangeRef = useRef<QRSizeRange>(defaultRange);
  const [dmWarpSize, setDmWarpSizeState] = useState<number>(DM_WARP_SIZE);
  const dmWarpSizeRef = useRef<number>(DM_WARP_SIZE);
  const [qaSettings, setQASettingsState] = useState<QASettings>(DEFAULT_QA_SETTINGS);

  const enableDebug = useCallback(() => setIsDebug(true), []);
  const toggleDebug = useCallback(() => setIsDebug((v) => !v), []);

  const setQASetting = useCallback((key: keyof QASettings, value: boolean) => {
    setQASettingsState((prev) => ({ ...prev, [key]: value }));
  }, []);

  const addLog = useCallback((msg: string) => {
    const ts = new Date().toISOString().slice(11, 23);
    setLogs((prev) => [...prev.slice(-199), `${ts} ${msg}`]);
  }, []);

  const setExtractionImages = useCallback((imgs: ExtractionImages) => {
    setExtractionImagesState(imgs);
  }, []);

  const setBinaryFrames = useCallback((frames: number[][]) => {
    setBinaryFramesState(frames);
  }, []);

  const setQRSizeRange = useCallback((range: QRSizeRange) => {
    qrSizeRangeRef.current = range;
    setQRSizeRangeState(range);
  }, []);

  const setDmWarpSize = useCallback((size: number) => {
    dmWarpSizeRef.current = size;
    setDmWarpSizeState(size);
  }, []);

  return (
    <DebugContext.Provider
      value={{
        isDebug,
        enableDebug,
        toggleDebug,
        logs,
        addLog,
        extractionImages,
        setExtractionImages,
        binaryFrames,
        setBinaryFrames,
        qrSizeRange,
        setQRSizeRange,
        qrSizeRangeRef,
        dmWarpSize,
        setDmWarpSize,
        dmWarpSizeRef,
        qaSettings,
        setQASetting,
      }}
    >
      {children}
    </DebugContext.Provider>
  );
}

export function useDebug() {
  const ctx = useContext(DebugContext);
  if (!ctx) throw new Error("useDebug must be used inside DebugProvider");
  return ctx;
}
