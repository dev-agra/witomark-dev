"use client";

import { DebugProvider, useDebug } from "@/lib/debug-context";

function DebugBadge() {
  const { isDebug } = useDebug();
  if (!isDebug) return null;
  return (
    <div className="fixed top-2 right-2 z-[9999] bg-red-500 text-white text-[10px] font-bold px-2 py-1 rounded-full shadow pointer-events-none select-none">
      DEBUG
    </div>
  );
}

export default function ClientProviders({ children }: { children: React.ReactNode }) {
  return (
    <DebugProvider>
      <DebugBadge />
      {children}
    </DebugProvider>
  );
}
