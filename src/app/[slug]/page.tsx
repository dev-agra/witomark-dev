"use client";

import { useSession } from "@/lib/session-context";
import Link from "next/link";
import { useParams } from "next/navigation";
import { createEvent } from "@/lib/events";
import { debounce } from "@/utils/debounce";
import { EventType } from "@/lib/events";
import { resetIdleLoopTimer } from "@/lib/idle-tracker";
import Image from "next/image";

export default function Landing() {
    const params = useParams();
    const { sessionId, currentSubsessionId } = useSession();
    const debouncedCreateEvent = debounce(createEvent, 300);

    const handleClick = async () => {
        if (sessionId && currentSubsessionId) {
            resetIdleLoopTimer();
            debouncedCreateEvent({
                session_id: sessionId,
                subsession_id: currentSubsessionId,
                event_type: EventType.CTA,
                event_details: {
                    action: "moved_to_scan_app",
                    button_id: "scan_button",
                    page: "landing_page",
                },
            });
        }
    };
    return (
        <div
            className={`absolute inset-0 bg-white overflow-hidden 
                }`}
        >
            <div className="w-full flex items-center justify-center p-4">
                <Image src="/witomark-logo.png" alt="sentinel-logo" width={160} height={160} />
            </div>
            <div className="flex flex-col md:flex-row w-full h-full">
                {/* Left side - Image */}
                <div className="w-full md:w-1/2 flex items-center justify-center">
                    <div className="relative w-full md:max-w-none">
                        <img
                            src="/witomark-image.jpg"
                            alt="hero-image"
                            className="object-cover w-full h-auto md:h-screen"
                            loading="eager"
                        />
                    </div>
                </div>

                {/* Right side - Content */}
                <div className="w-full mt-16 md:w-1/2 flex flex-col items-center md:items-start justify-center px-6 md:px-12">
                    <div className="flex gap-4">
                        <Image src="/witomark-qr.jpg" alt="QR" width={80} height={80} />

                        <p className="text-lg text-[#3D3D3D] text-left md:text-left">
                            Scan the QR Fingerprint and <br className="md:hidden" /> verify whether
                            the product is <br className="md:hidden" /> genuine or not
                        </p>
                    </div>
                    <Link
                        href={`${params.slug}/app`}
                        onClick={handleClick}
                        className="mt-6 px-[2rem] py-[1rem] flex justify-center items-center gap-2 text-sm bg-[#7cb370] 
                        text-white rounded-full hover:bg-[#7ca370] transition-colors"
                    >
                        <img src="/camera.png" alt="camera" width="23" height="23" />
                        Scan QR Fingerprint
                    </Link>
                </div>
            </div>
        </div>
    );
}
