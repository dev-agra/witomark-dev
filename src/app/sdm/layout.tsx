"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function SdmLayout({ children }: { children: React.ReactNode }) {
    return <DeviceAndBrowserGate>{children}</DeviceAndBrowserGate>;
}
