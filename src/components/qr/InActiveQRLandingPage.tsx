import React from "react";
import Image from "next/image";

interface Props {
    status: string;
    brandLogo?: string;
    brandName?: string;
    cobranding?: boolean;
}

type BannerContent = {
    heading: string;
    body: string;
};

function getBannerContent(status: string): BannerContent {
    switch (status) {
        case "NotFound":
            return {
                heading: "No QR Fingerprint found",
                body: "We didn't find any QR Fingerprint associated with this URL. Please check the URL again.",
            };
        case "Archived":
            return {
                heading: "QR Fingerprint Archived",
                body: "The QR code you scanned has been archived by the brand and is no longer usable.",
            };
        case "Expired":
            return {
                heading: "QR Fingerprint Expired",
                body: "The QR code you scanned is no longer valid and cannot be processed.",
            };
        default:
            return {
                heading: "Page not found",
                body: "The page you are looking for is not available. Please check the URL again.",
            };
    }
}

const InActiveQRLandingPage: React.FC<Props> = ({ status, brandLogo, brandName, cobranding = true }) => {
    const { heading, body } = getBannerContent(status);

    return (
        <div
            className="min-h-screen bg-white flex flex-col text-black"
            style={{ fontFamily: "var(--font-inter), sans-serif" }}
        >
            {/* Brand header — only shown when a brand logo is available */}
            {brandLogo && (
                <div className="flex items-center justify-center px-4 py-3 border-b border-gray-100">
                    <Image
                        src={brandLogo}
                        alt={brandName ?? "Brand"}
                        width={200}
                        height={48}
                        className="h-7 w-auto object-contain"
                    />
                </div>
            )}

            {/* Status banner */}
            <div className="w-full bg-[#f3efc9] px-4 py-4 border-y border-gray-300">
                <h2 className="text-h2 font-bold mb-1 leading-tight">{heading}</h2>
                <p className="text-body font-normal leading-snug text-black">{body}</p>
            </div>

            <div className="flex-1" />

            {/* Footer — hidden when brand has opted out of cobranding */}
            {cobranding && (
                <div className="w-full bg-[#02BC5F] py-3 text-center">
                    <p className="text-white text-ref font-medium">
                        Authentication powered by Witomark
                    </p>
                </div>
            )}
        </div>
    );
};

export default InActiveQRLandingPage;
