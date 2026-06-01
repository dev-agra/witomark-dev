"use client";

import { useState, useRef } from "react";
import Image from "next/image";

interface Props {
    status: string;
    productImages?: string[];
    productName?: string;
    productDetails?: string;
    onScan: () => void;
    brandLogo?: string;
    brandName?: string;
    cobranding?: boolean;
}

const DESCRIPTION_LIMIT = 120;

const ActiveQRLandingPage: React.FC<Props> = ({
    status,
    productImages,
    productDetails,
    productName,
    onScan,
    brandLogo,
    brandName,
    cobranding = true,
}) => {
    const [expanded, setExpanded] = useState(false);
    const [imgIndex, setImgIndex] = useState(0);
    const touchStartX = useRef<number | null>(null);

    const images = productImages && productImages.length > 0 ? productImages : [];
    const hasImages = images.length > 0;
    const showImageSection = hasImages || !productName;

    const isLong = (productDetails?.length ?? 0) > DESCRIPTION_LIMIT;
    const displayedText =
        expanded || !isLong
            ? productDetails
            : productDetails?.slice(0, DESCRIPTION_LIMIT);

    const handleTouchStart = (e: React.TouchEvent) => {
        touchStartX.current = e.touches[0].clientX;
    };

    const handleTouchEnd = (e: React.TouchEvent) => {
        if (touchStartX.current === null) return;
        const delta = e.changedTouches[0].clientX - touchStartX.current;
        touchStartX.current = null;
        if (Math.abs(delta) < 40) return;
        if (delta < 0) setImgIndex((i) => Math.min(i + 1, images.length - 1));
        else setImgIndex((i) => Math.max(i - 1, 0));
    };

    return (
        <div
            className="h-screen bg-white flex flex-col text-black overflow-hidden"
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

            {/* Compromised warning */}
            {status === "Compromised" && (
                <div className="bg-[#ad494b] text-white w-full px-4 py-2 text-sm">
                    <b>Warning!</b> This QR was compromised — be extra cautious. The
                    product could be fake even if verification shows it as genuine.
                </div>
            )}

            {/* Product image / carousel — 4:3 aspect ratio, natural height */}
            {showImageSection && (
                <div
                    className="w-full overflow-hidden relative"
                    style={{ aspectRatio: "4/3" }}
                    onTouchStart={handleTouchStart}
                    onTouchEnd={handleTouchEnd}
                >
                    <Image
                        src={images[imgIndex] ?? "/witomark-image-optimised.jpg"}
                        alt={productName ?? "product"}
                        fill
                        className="object-cover"
                        priority
                    />
                    {/* Dot indicators — only shown when there are multiple images */}
                    {images.length > 1 && (
                        <div className="absolute bottom-2 left-0 right-0 flex justify-center gap-1.5">
                            {images.map((_, i) => (
                                <button
                                    key={i}
                                    onClick={() => setImgIndex(i)}
                                    className="w-2 h-2 rounded-full transition-colors"
                                    style={{
                                        backgroundColor: i === imgIndex ? "#fff" : "rgba(255,255,255,0.5)",
                                    }}
                                    aria-label={`Image ${i + 1}`}
                                />
                            ))}
                        </div>
                    )}
                </div>
            )}

            {/* Product details */}
            {productName && (
                <div className="px-4 pt-4">
                    <h2 className="text-[20px] font-bold mb-1">{productName}</h2>
                    {productDetails && (
                        <p className="text-[14px] text-gray-700 leading-snug">
                            {displayedText}
                            {isLong && !expanded && (
                                <>
                                    {"... "}
                                    <button
                                        onClick={() => setExpanded(true)}
                                        className="text-[#02BC5F] font-semibold"
                                    >
                                        READ MORE
                                    </button>
                                </>
                            )}
                            {isLong && expanded && (
                                <>
                                    {" "}
                                    <button
                                        onClick={() => setExpanded(false)}
                                        className="text-[#02BC5F] font-semibold"
                                    >
                                        READ LESS
                                    </button>
                                </>
                            )}
                        </p>
                    )}
                </div>
            )}

            {/* QR fingerprint section */}
            <div className="flex items-center gap-3 px-4 py-4">
                <Image
                    src="/placeholder-fingerprint.png"
                    alt="QR Fingerprint"
                    width={56}
                    height={56}
                    className="shrink-0"
                />
                <p className="text-[13px] text-gray-600 leading-snug">
                    Scan the QR Fingerprint and verify product authenticity in seconds
                </p>
            </div>

            {/* Scan button */}
            <div className="px-4 pb-14">
                <button
                    onClick={onScan}
                    className="w-full py-3 bg-black text-white text-[16px] font-medium rounded-full flex items-center justify-center gap-2"
                >
                    {/* eslint-disable-next-line @next/next/no-img-element -- small icon, no optimisation needed */}
                    <img src="/camera.png" alt="" width={20} height={20} />
                    Scan QR Fingerprint
                </button>
            </div>

            {/* Footer — always fixed to bottom of viewport */}
            {cobranding && (
                <div className="fixed bottom-0 left-0 right-0 bg-[#02BC5F] py-3 text-center z-10">
                    <p className="text-white text-[13px] font-medium">
                        Authentication powered by Witomark
                    </p>
                </div>
            )}
        </div>
    );
};

export default ActiveQRLandingPage;
