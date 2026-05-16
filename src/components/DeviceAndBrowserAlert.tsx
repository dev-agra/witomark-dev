"use client";

import { useEffect, useState } from "react";

interface AlertPropsType {
    mobile: boolean;
    chrome: boolean;
    ua: string;
}

export default function DeviceAndBrowserAlert({ mobile, chrome, ua }: AlertPropsType) {
    const [platform, setPlatform] = useState<"android" | "ios" | "other">("other");

    useEffect(() => {
        if (/android/i.test(ua)) setPlatform("android");
        else if (/iPad|iPhone|iPod/.test(ua)) setPlatform("ios");
        else setPlatform("other");
    }, [ua]);

    const downloadChromeLink =
        platform === "android"
            ? "https://play.google.com/store/apps/details?id=com.android.chrome"
            : platform === "ios"
            ? "https://apps.apple.com/app/id535886823"
            : "https://www.google.com/chrome/";

    const openInChrome = () => {
        const currentUrl = window.location.href;
        if (platform === "android") {
            window.location.href = `intent://${currentUrl.replace(/^https?:\/\//, "")}#Intent;scheme=https;package=com.android.chrome;end`;
        } else if (platform === "ios") {
            // iOS Chrome deep link: replace scheme with googlechromes:// for HTTPS
            window.location.href = currentUrl.replace(/^https:\/\//, "googlechromes://").replace(/^http:\/\//, "googlechrome://");
        }
    };

    // Desktop / tablet: plain centered message, no button
    if (!mobile) {
        return (
            <div
                className="fixed inset-0 bg-white flex items-center justify-center px-8 text-center"
                style={{ fontFamily: "var(--font-inter, sans-serif)" }}
            >
                <p className="text-[24px] font-bold text-black max-w-sm leading-snug">
                    This is a mobile app and works best with Google Chrome browser. Please open it on your mobile using Chrome.
                </p>
            </div>
        );
    }

    // Mobile, wrong browser: card with Open in Chrome button
    return (
        <div
            className="fixed inset-0 bg-white flex items-center justify-center px-6"
            style={{ fontFamily: "var(--font-inter, sans-serif)" }}
        >
            <div className="w-full max-w-xs border border-gray-200 rounded-2xl p-8 flex flex-col items-center gap-5 text-center shadow-sm">
                <p className="text-[22px] font-bold text-black leading-snug">
                    This app works best with Google Chrome browser. Please open it in Chrome.
                </p>

                <p className="text-[16px] text-gray-600 leading-snug">
                    If you don&apos;t have Chrome installed, you can{" "}
                    <a
                        href={downloadChromeLink}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-[#02BC5F] underline"
                    >
                        download it here
                    </a>
                    .
                </p>

                {(platform === "android" || platform === "ios") && (
                    <button
                        onClick={openInChrome}
                        className="w-full py-3 bg-black text-white text-[18px] font-medium rounded-full"
                    >
                        Open in Chrome
                    </button>
                )}
            </div>
        </div>
    );
}
