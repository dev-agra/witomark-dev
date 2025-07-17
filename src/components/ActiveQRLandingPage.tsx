import { createEvent, EventType } from "@/lib/events";
import { resetIdleLoopTimer } from "@/lib/idle-tracker";
import { useSession } from "@/lib/session-context";
import { debounce } from "@/utils/debounce";
import Link from "next/link";
import Image from "next/image";

interface Props {
    slug: string;
    status: string;
    productImage?: string;
    productName?: string;
    productDetails?: string;
}

const ActiveQRLandingPage: React.FC<Props> = ({
    slug,
    status,
    productImage,
    productDetails,
    productName,
}) => {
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
            className={` bg-white overflow-hidden w-full text-black
                }`}
        >
            <div className="flex flex-col md:flex-row w-full h-full">
                {/* Left side - Image */}
                <div className="w-full md:w-1/2 flex flex-col items-center justify-center">
                    <div className="w-full md:max-w-none">
                        {productName ? (
                            productImage ? (
                                <div>
                                    {productName && (
                                        <div className="text-black">
                                            <h1>Test Product</h1>
                                            <p>
                                                This saklfhaklhdkljhs ashdkshd kailskhfdjklasds
                                                sklhfah sihdajsh shdfjsh shdhas shdjsh sdhjakshd
                                                hsdhsjdh hsdhajk hsdjhsj shdjs hs h sjdhs sdh shdjhs
                                                shdj{" "}
                                            </p>
                                        </div>
                                    )}
                                    <img
                                        src={productImage}
                                        alt="hero-image"
                                        className="object-cover w-full h-auto md:h-screen "
                                    />
                                </div>
                            ) : null
                        ) : (
                            <div>
                                <img
                                    src={"/witomark-image.jpg"}
                                    alt="hero-image"
                                    className="object-cover w-full h-auto md:h-screen h-300"
                                />
                            </div>
                        )}
                    </div>
                </div>

                {/* Right side - Content */}
                <div className="w-full md:w-1/2 flex flex-col bg-blue-100 items-center md:items-start justify-center">
                    {status === "Compromised" && (
                        <div className="bg-red-600 text-white w-full p-2">
                            <p>
                                <b>Warning!</b> This QR was compromised, be extra <br />
                                cautious. The product could be fake even if <br />
                                verification shows it as genuine
                            </p>
                        </div>
                    )}
                    <div className="flex gap-4 mt-8">
                        <Image src="/witomark-qr.jpg" alt="QR" width={80} height={80} />

                        <p className="text-lg text-[#3D3D3D] text-left md:text-left">
                            Scan the QR Fingerprint and <br className="md:hidden" /> verify whether
                            the product is <br className="md:hidden" /> genuine or not
                        </p>
                    </div>
                    {/* <Link
                        href={`/${slug}/app`}
                        // onClick={handleClick}
                        className="mt-6 w-60 h-12 flex justify-center items-center gap-2 text-sm bg-[#7cb370] 
                        text-white rounded-full hover:bg-[#7ca370] transition-colors"
                    >
                        Scan QR Fingerprint
                    </Link> */}
                    <Link
                        href={`/${slug}/app`}
                        onClick={handleClick}
                        className="mt-6 w-60 h-12 flex justify-center items-center gap-2 text-sm bg-[#7cb370] 
                        text-white rounded-full hover:bg-[#7ca370] transition-colors"
                    >
                        Scan QR Fingerprint
                    </Link>
                </div>
            </div>
        </div>
    );
};

export default ActiveQRLandingPage;
