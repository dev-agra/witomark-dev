import { SessionProvider } from "@/lib/session-context";
import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";

export default function ScanLayout({ children }: { children: React.ReactNode }) {
    return (
        <DeviceAndBrowserGate>
            <SessionProvider>{children}</SessionProvider>
        </DeviceAndBrowserGate>
    );
}
