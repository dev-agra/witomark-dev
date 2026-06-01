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
            style={{ fontFamily: "var(--font-inter, sans-serif)" }}
        >
            {/* Brand header */}
            <div className="flex items-center justify-center gap-3 px-4 py-3 border-b border-gray-100">
                {brandLogo ? (
                    <Image
                        src={brandLogo}
                        alt={brandName ?? "Brand"}
                        width={36}
                        height={36}
                        className="w-9 h-9 rounded-full object-cover shrink-0"
                    />
                ) : (
                    <div
                        className="w-9 h-9 rounded-full flex items-center justify-center text-white text-sm font-bold shrink-0"
                        style={{ backgroundColor: "#05a052" }}
                    >
                        {brandName ? brandName[0].toUpperCase() : "W"}
                    </div>
                )}
                <span className="text-[16px] font-semibold">{brandName ?? "Witomark"}</span>
            </div>

            {/* Status banner */}
            <div className="w-full bg-[#f3efc9] px-4 py-4 border-y border-gray-300">
                <h2 className="text-[20px] font-bold mb-1 leading-tight">{heading}</h2>
                <p className="text-[14px] font-normal leading-snug text-gray-700">{body}</p>
            </div>

            <div className="flex-1" />

            {/* Footer — hidden when brand has opted out of cobranding */}
            {cobranding && (
                <div className="w-full bg-[#02BC5F] py-3 text-center">
                    <p className="text-white text-[13px] font-medium">
                        Authentication powered by Witomark
                    </p>
                </div>
            )}
        </div>
    );
};

export default InActiveQRLandingPage;
