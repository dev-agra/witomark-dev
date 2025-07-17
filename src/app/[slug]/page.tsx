"use client";

import { useParams } from "next/navigation";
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
        <div className="bg-gray-100 h-screen">
            <ActiveQRLandingPage
                slug={params.slug as string}
                status="Active"
                productName=""
                productDetails=""
            />
        </div>
    );
}
