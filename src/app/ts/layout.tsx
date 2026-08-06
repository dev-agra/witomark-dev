"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function TSLayout({ children }: { children: React.ReactNode }) {
    return <DeviceAndBrowserGate>{children}</DeviceAndBrowserGate>;
}
