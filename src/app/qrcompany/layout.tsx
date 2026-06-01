"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function CompanyLayout({ children }: { children: React.ReactNode }) {
    return <DeviceAndBrowserGate>{children}</DeviceAndBrowserGate>;
}
