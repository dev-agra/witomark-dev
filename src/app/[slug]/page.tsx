"use client";

import { useParams } from "next/navigation";
import Image from "next/image";
import { useEffect } from "react";
import ActiveQRLandingPage from "@/components/ActiveQRLandingPage";

export default function Landing() {
    const params = useParams();

    useEffect(() => {
        (async () => {
            const response = await fetch(
                `https://staging-api.witomark.com/api/verify-fingerprint/${params.slug}/`
            );
            const data = await response.json();
            console.log(data);
        })();
    });

    return (
        <div
            className={`absolute inset-0 bg-white overflow-hidden 
                }`}
        >
            <div className="w-full flex items-center justify-center p-4">
                <Image src="/witomark-logo.png" alt="sentinel-logo" width={160} height={160} />
            </div>
            <ActiveQRLandingPage slug={params.slug as string} status="Compromised" />
        </div>
    );
}
