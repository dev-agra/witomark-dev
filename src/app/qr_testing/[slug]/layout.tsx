"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function SlugLayout({ children }: { children: React.ReactNode }) {
    return <DeviceAndBrowserGate>{children}</DeviceAndBrowserGate>;
}
