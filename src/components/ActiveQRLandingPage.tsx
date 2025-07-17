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
            className={`bg-gray-100 overflow-hidden w-full text-black max-h-screen
                }`}
        >
            <div className="flex flex-col md:flex-row w-full h-full">
                <div className="w-full flex items-center justify-center p-4">
                    <Image src="/witomark-logo.png" alt="sentinel-logo" width={160} height={160} />
                </div>

                {/* Left side - Image */}
                <div className="w-full md:w-1/2 flex flex-col items-center justify-center">
                    <div className="w-full max-h-[350px]">
                        {productName && (
                            <div
                                className={`text-black bg-white p-4 px-6 border-t-2 border-t-gray-300 ${
                                    !productImage && "border-b-2 border-b-gray-300"
                                }`}
                            >
                                <h1 className="text-xl font-bold mb-1 line-clamp-1">
                                    Test Product
                                </h1>
                                {productDetails && (
                                    <p className="line-clamp-3">
                                        This saklfhaklhdkljhs ashdkshd kailskhfdjklasds sklhfah
                                        sihdajsh shdfjsh shdhas shdjsh sdhjakshd hsdhsjdh hsdhajk
                                        hsdjhsj shdjs hs h sjdhs sdh shdjhs shdj This
                                        saklfhaklhdkljhs ashdkshd kailskhfdjklasds sklhfah sihdajsh
                                        shdfjsh shdhas shdjsh sdhjakshd hsdhsjdh hsdhajk hsdjhsj
                                        shdjs hs h sjdhs sdh shdjhs shdj This saklfhaklhdkljhs
                                        ashdkshd kailskhfdjklasds sklhfah sihdajsh shdfjsh shdhas
                                        shdjsh sdhjakshd hsdhsjdh hsdhajk hsdjhsj shdjs hs h sjdhs
                                        sdh shdjhs shdj{" "}
                                    </p>
                                )}
                            </div>
                        )}
                        {productName ? (
                            productImage ? (
                                <div>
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
                <div className="w-full md:w-1/2 flex flex-col items-center md:items-start justify-center">
                    {status === "Compromised" && (
                        <div className="bg-red-600 text-white w-full p-2">
                            <p>
                                <b>Warning!</b> This QR was compromised, be extra <br />
                                cautious. The product could be fake even if <br />
                                verification shows it as genuine
                            </p>
                        </div>
                    )}
                    <div className={`flex gap-4 ${status === "Active" ? "mt-15" : "mt-8"}`}>
                        <Image src="/witomark-qr.jpg" alt="QR" width={70} height={60} />

                        <p className="text-[#3D3D3D] text-left md:text-left">
                            Scan the QR Fingerprint and <br className="md:hidden" /> verify whether
                            the product is <br className="md:hidden" /> genuine or not
                        </p>
                    </div>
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
