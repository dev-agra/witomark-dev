"use client";

import { useState, useRef } from "react";
import Image from "next/image";
import { useDebug } from "@/lib/debug-context";
import QADebugPanel from "@/components/QADebugPanel";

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

// Turn any http(s) URLs in a block of text into clickable links, styled the same
// green as the READ MORE / READ LESS controls. Split keeps the matched URLs as
// separate array entries; everything else stays plain text.
const URL_REGEX = /(https?:\/\/[^\s]+)/g;
function linkifyText(text: string): React.ReactNode[] {
    return text.split(URL_REGEX).map((part, i) =>
        /^https?:\/\//.test(part) ? (
            <a
                key={i}
                href={part}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="text-[#02BC5F] underline break-all"
            >
                {part}
            </a>
        ) : (
            part
        ),
    );
}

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

    const { enableDebug, isDebug } = useDebug();
    const [tapCount, setTapCount] = useState(0);
    const [showPasswordModal, setShowPasswordModal] = useState(false);
    const [passwordInput, setPasswordInput] = useState("");
    const [passwordError, setPasswordError] = useState(false);

    const handleFingerprintTap = () => {
        const next = tapCount + 1;
        if (next >= 5) {
            setTapCount(0);
            setShowPasswordModal(true);
        } else {
            setTapCount(next);
        }
    };

    const handlePasswordSubmit = () => {
        if (passwordInput === "witoadmin@123") {
            enableDebug();
            setShowPasswordModal(false);
            setPasswordInput("");
            setPasswordError(false);
        } else {
            setPasswordError(true);
        }
    };

    const images = productImages && productImages.length > 0 ? productImages : [];
    const hasImages = images.length > 0;
    const showImageSection = hasImages;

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
        >
            {/* Brand header */}
            <div className="flex items-center justify-center px-4 py-3 border-b border-gray-100">
                {/* Brand logo only — no Witomark fallback. Empty header if absent. */}
                {brandLogo && (
                    <Image
                        src={brandLogo}
                        alt={brandName ?? "Brand"}
                        width={200}
                        height={48}
                        className="h-7 w-auto object-contain"
                    />
                )}
            </div>

            {/* Compromised warning */}
            {status === "Compromised" && (
                <div className="bg-[#ad494b] text-white w-full px-4 py-2 text-body">
                    <b>Warning!</b> This QR was compromised — be extra cautious. The
                    product could be fake even if verification shows it as genuine.
                </div>
            )}

            {/* Product image / carousel — 4:3 aspect ratio, natural height */}
            {showImageSection && (
                <div
                    className="w-full overflow-hidden relative border-b border-gray-100"
                    style={{ aspectRatio: "4/3" }}
                    onTouchStart={handleTouchStart}
                    onTouchEnd={handleTouchEnd}
                >
                    <Image
                        src={images[imgIndex]}
                        alt={productName ?? "product"}
                        fill
                        className="object-cover"
                        priority
                    />
                    {/* Dot indicators — only shown when there are multiple images.
                        Wrapped in a translucent dark pill so the white dots stay
                        visible over light or white product photos. */}
                    {images.length > 1 && (
                        <div className="absolute bottom-2 left-0 right-0 flex justify-center">
                            <div className="flex justify-center gap-1.5 bg-black/30 rounded-full px-2 py-1">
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
                        </div>
                    )}
                </div>
            )}

            {/* Product details */}
            {productName && (
                <div className="px-4 pt-4">
                    <h2 className="text-h2 font-bold mb-1">{productName}</h2>
                    {productDetails && (
                        <p className="text-body text-black leading-snug">
                            {linkifyText(displayedText ?? "")}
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

            {productName && <hr className="border-t border-gray-200 mt-4" />}

            {/* QR fingerprint section */}
            <div className="flex items-center gap-3 px-4 py-4">
                <div onClick={handleFingerprintTap} className="shrink-0 cursor-pointer select-none">
                    <Image
                        src="/Landing-Page-Mock-Fingerprint.png"
                        alt="QR Fingerprint"
                        width={56}
                        height={56}
                    />
                </div>
                <div className="flex flex-col">
                    <h2 className="text-h2 font-bold text-black">Verify authenticity</h2>
                    <p className="text-body text-black leading-snug">
                        Scan the QR Fingerprint again to verify product authenticity in seconds
                    </p>
                </div>
            </div>

            {/* QA debug panel — only in debug mode */}
            {isDebug && <QADebugPanel />}

            {/* Scan button*/}
            <div className="flex justify-center pb-14 px-4">
                <button
                    onClick={onScan}
                    className="py-3 px-8 bg-black text-white text-btn font-medium rounded-full flex items-center justify-center gap-2 min-w-[220px]"
                >
                    {/* eslint-disable-next-line @next/next/no-img-element -- small icon, no optimisation needed */}
                    <img src="/camera.png" alt="" width={20} height={20} />
                    Scan QR Fingerprint
                </button>
            </div>

            {/* Footer — always fixed to bottom of viewport */}
            {cobranding && (
                <div className="fixed bottom-0 left-0 right-0 bg-[#02BC5F] py-3 text-center z-10">
                    <p className="text-white text-ref font-medium">
                        Authentication powered by Witomark
                    </p>
                </div>
            )}

            {/* Debug password modal */}
            {showPasswordModal && (
                <div className="fixed inset-0 z-[9998] flex items-center justify-center bg-black/60">
                    <div className="bg-white rounded-2xl p-6 mx-6 shadow-xl w-full max-w-xs">
                        <h3 className="text-h2 font-bold mb-3 text-black">Debug Mode</h3>
                        <input
                            type="password"
                            value={passwordInput}
                            onChange={(e) => { setPasswordInput(e.target.value); setPasswordError(false); }}
                            onKeyDown={(e) => e.key === "Enter" && handlePasswordSubmit()}
                            placeholder="Enter password"
                            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-body text-black mb-2 outline-none focus:border-gray-500"
                            autoFocus
                        />
                        {passwordError && (
                            <p className="text-red-500 text-ref mb-2">Incorrect password</p>
                        )}
                        <div className="flex gap-2 mt-1">
                            <button
                                onClick={() => { setShowPasswordModal(false); setPasswordInput(""); setPasswordError(false); }}
                                className="flex-1 py-2 text-btn border border-gray-200 rounded-full text-gray-700"
                            >
                                Cancel
                            </button>
                            <button
                                onClick={handlePasswordSubmit}
                                className="flex-1 py-2 text-btn bg-black text-white rounded-full"
                            >
                                Enter
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default ActiveQRLandingPage;
