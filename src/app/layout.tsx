import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import "./globals.css";
import DeviceAndBrowserGate from "@/components/DeviceAndBrowserGate";
import { SessionProvider } from "@/lib/session-context";

const geistSans = Geist({
    variable: "--font-geist-sans",
    subsets: ["latin"],
});

const geistMono = Geist_Mono({
    variable: "--font-geist-mono",
    subsets: ["latin"],
});

export const metadata: Metadata = {
    title: "Witomark",
    description: "Scan and verify QR",
};

export default function RootLayout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    return (
        <html lang="en">
            <body className={`${geistSans.variable} ${geistMono.variable} antialiased`}>
                {/* <DeviceAndBrowserGate>
                    <SessionProvider>{children}</SessionProvider>
                </DeviceAndBrowserGate> */}
                <SessionProvider>{children}</SessionProvider>
            </body>
        </html>
    );
}
