"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function SqrLayout({ children }: { children: React.ReactNode }) {
    return <DeviceAndBrowserGate>{children}</DeviceAndBrowserGate>;
}
