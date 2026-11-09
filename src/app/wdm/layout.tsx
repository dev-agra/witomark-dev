"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function WdmLayout({ children }: { children: React.ReactNode }) {
    return <DeviceAndBrowserGate>{children}</DeviceAndBrowserGate>;
}
