import { SessionProvider } from "@/lib/session-context";

export default function ScanLayout({ children }: { children: React.ReactNode }) {
    return <SessionProvider>{children}</SessionProvider>;
}
