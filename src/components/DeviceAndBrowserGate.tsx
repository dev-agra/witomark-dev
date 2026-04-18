"use client";

/* eslint-disable @typescript-eslint/no-explicit-any */
import { useEffect, useState } from "react";
import DeviceAndBrowserAlert from "./DeviceAndBrowserAlert";

const isMobile = () => {
    if (typeof navigator === "undefined") return false;
    return /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(
        navigator.userAgent
    );
};

const isBrave = () => {
    if (typeof navigator === "undefined") return false;
    if ((navigator as any).brave) {
        return true;
    } else {
        return false;
    }
};
let userA: string;
const isStrictChrome = () => {
    if (typeof navigator === "undefined") return false;
    const ua = navigator.userAgent;
    userA = ua;
    return (
        (ua.includes("Chrome") &&
            !ua.includes("Edg") &&
            !ua.includes("OPX") &&
            !ua.includes("OPR") &&
            !ua.includes("SamsungBrowser") &&
            !isBrave()) ||
        (ua.includes("CriOS") && ua.includes("Mac OS X"))
    );
};

const isSafari = () => {
    if (typeof navigator === "undefined") return false;
    const ua = navigator.userAgent;
    // iOS Safari: contains "Safari" and "AppleWebKit", excludes Chrome/CriOS/FxiOS/EdgiOS/OPiOS and other in-app webviews
    const isIOS = /iPhone|iPad|iPod/i.test(ua);
    if (!isIOS) return false;
    return (
        ua.includes("Safari") &&
        ua.includes("AppleWebKit") &&
        !ua.includes("CriOS") &&
        !ua.includes("FxiOS") &&
        !ua.includes("EdgiOS") &&
        !ua.includes("OPiOS") &&
        !ua.includes("GSA/")
    );
};

export default function DeviceAndBrowserGate({ children }: { children: React.ReactNode }) {
    const [allowed, setAllowed] = useState<boolean | null>(null);
    const [mobile, setMobile] = useState(false);
    const [chrome, setChrome] = useState(false);

    useEffect(() => {
        const isMob = isMobile();
        const isChr = isStrictChrome();
        const isSaf = isSafari();
        setMobile(isMob);
        setChrome(isChr || isSaf);
        setAllowed(isMob && (isChr || isSaf));
    }, []);

    if (allowed === null) return null;

    return allowed ? (
        children
    ) : (
        <DeviceAndBrowserAlert mobile={mobile} chrome={chrome} ua={userA} />
    );
}
