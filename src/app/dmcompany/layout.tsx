"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function DmCompanyLayout({ children }: { children: React.ReactNode }) {
    return <DeviceAndBrowserGate>{children}</DeviceAndBrowserGate>;
}
