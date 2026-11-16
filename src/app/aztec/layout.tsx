"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function AztecLayout({ children }: { children: React.ReactNode }) {
    return <DeviceAndBrowserGate>{children}</DeviceAndBrowserGate>;
}
