"use client";

import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";
import { SessionProvider } from "@/lib/session-context";

export default function SlugLayout({ children }: { children: React.ReactNode }) {
    return (
        <DeviceAndBrowserGate>
            <SessionProvider>{children}</SessionProvider>
        </DeviceAndBrowserGate>
        // <SessionProvider>{children}</SessionProvider>
    );
}
