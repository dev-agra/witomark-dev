import type { Metadata } from "next";
import { Geist, Geist_Mono, Inter } from "next/font/google";
import "./globals.css";
import ClientProviders from "@/components/ClientProviders";

const geistSans = Geist({
    variable: "--font-geist-sans",
    subsets: ["latin"],
});

const geistMono = Geist_Mono({
    variable: "--font-geist-mono",
    subsets: ["latin"],
});

const inter = Inter({
    variable: "--font-inter",
    subsets: ["latin"],
});

const isFasiculus = process.env.NEXT_PUBLIC_HIDE_CONTACT === "true";

export const metadata: Metadata = {
    title: isFasiculus ? "Fasiculus" : "Witomark",
    description: "Scan and verify QR",
    icons: {
        icon: isFasiculus ? "/Fasiculus-App-Icon.png" : "/favicon.ico",
    },
};

export default function RootLayout({
    children,
}: Readonly<{
    children: React.ReactNode;
}>) {
    return (
        <html lang="en">
            <head>
                <link rel="preload" as="image" href="/Green-Guide-Frame.png" />
            </head>
            <body className={`${geistSans.variable} ${geistMono.variable} ${inter.variable} antialiased`}>
                <ClientProviders>{children}</ClientProviders>
            </body>
        </html>
    );
}
