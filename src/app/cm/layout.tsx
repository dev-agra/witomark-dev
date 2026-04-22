"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function CMLayout({ children }: { children: React.ReactNode }) {
    return <DeviceAndBrowserGate>{children}</DeviceAndBrowserGate>;
}
