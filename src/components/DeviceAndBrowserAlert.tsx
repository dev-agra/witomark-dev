/* eslint-disable react-hooks/exhaustive-deps */
import { useEffect, useState } from "react";

interface AlertPropsType {
    mobile: boolean;
    chrome: boolean;
    ua: string;
}

export default function DeviceAndBrowserAlert({ mobile, chrome, ua }: AlertPropsType) {
    const [showAlert, setShowAlert] = useState(false);
    const [alertMessage, setAlertMessage] = useState("");
    const [platform, setPlatform] = useState<"android" | "ios" | "other">("other");

    useEffect(() => {
        if (!mobile && !chrome) {
            setAlertMessage(
                "This is a mobile app and works best with Google Chrome browser. Please open it on your mobile using Chrome."
            );
            setShowAlert(true);
        } else if (!mobile) {
            setAlertMessage(
                "This is a mobile app and works best with Google Chrome browser. Please open it on your mobile using Chrome."
            );
            setShowAlert(true);
        } else if (!chrome) {
            setAlertMessage(
                "This app demo works best with Google Chrome browser. Please open it on Chrome."
            );
            setShowAlert(true);
        }

        if (/android/i.test(ua)) setPlatform("android");
        else if (/iPad|iPhone|iPod/.test(ua)) setPlatform("ios");
        else setPlatform("other");
    }, []);

    const openInChrome = () => {
        if (platform === "android") {
            const currentUrl = window.location.href;
            const intentUrl = `intent://${currentUrl.replace(
                /^https?:\/\//,
                ""
            )}#Intent;scheme=https;package=com.android.chrome;end`;
            window.location.href = intentUrl;
        }
    };

    const downloadChromeLink =
        platform === "android"
            ? "https://play.google.com/store/apps/details?id=com.android.chrome"
            : platform === "ios"
            ? "https://apps.apple.com/app/id535886823"
            : "https://www.google.com/chrome/";

    if (!showAlert) return null;

    return (
        <div className="fixed inset-0 bg-white text-black flex flex-col gap-2 items-center justify-center text-center px-6 py-4 z-[9999]">
            <div className="max-w-md text-2xl font-semibold">{alertMessage}</div>
            {mobile && !chrome && (
                <div className="flex flex-col gap-4 mt-4">
                    {platform === "android" && (
                        <button
                            onClick={openInChrome}
                            className="px-4 py-2 bg-[#4553ED] text-white rounded-lg hover:bg-blue-700"
                        >
                            Open in Chrome
                        </button>
                    )}

                    <div className="flex flex-col text-sm">
                        If you don't have Chrome installed, you can{" "}
                        <a
                            href={downloadChromeLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-blue-600"
                        >
                            download it here
                        </a>
                    </div>
                </div>
            )}
            {/* <div>{ua}</div> */}
        </div>
    );
}
