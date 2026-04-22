import Image from "next/image";

interface Props {
    status: string;
    productImage?: string;
    productName?: string;
    productDetails?: string;
}

const ActiveQRLandingPage: React.FC<Props> = ({
    status,
    productImage,
    productDetails,
    productName,
}) => {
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
                    <div className="w-full">
                        {productName && (
                            <div
                                className={`text-black bg-white p-4 px-6 border-t-2 border-t-gray-300 ${
                                    !productImage && "border-b-2 border-b-gray-300"
                                }`}
                            >
                                <h1 className="text-xl font-bold mb-1 line-clamp-1">
                                    {productName}
                                </h1>
                                {productDetails && <p className="line-clamp-3">{productDetails}</p>}
                            </div>
                        )}
                        {productName ? (
                            productImage ? (
                                <div>
                                    <Image
                                        src={productImage}
                                        alt="hero-image"
                                        className="object-cover w-full md:h-screen h-[205px]"
                                        width={300}
                                        height={300}
                                        priority
                                    />
                                </div>
                            ) : null
                        ) : (
                            <div>
                                <Image
                                    src={"/witomark-image-optimised.jpg"}
                                    alt="hero-image"
                                    className="object-cover w-full h-auto md:h-screen max-h-[340px]"
                                    width={300}
                                    height={300}
                                    priority
                                />
                            </div>
                        )}
                    </div>
                </div>
                {status === "Compromised" && (
                    <div className="bg-[#ad494b] text-white w-full p-4 py-2">
                        <p>
                            <b>Warning!</b> This QR was compromised, be extra <br />
                            cautious. The product could be fake even if <br />
                            verification shows it as genuine
                        </p>
                    </div>
                )}
                {/* Right side - Content */}
                <div className="w-full flex flex-col">
                    <div className={`flex gap-4 mt-8 px-6`}>
                        <Image src="/placeholder-fingerprint.png" alt="QR" width={70} height={60} />

                        <p className="text-[#3D3D3D] text-left md:text-left">
                            Scan the QR Fingerprint and verify whether the product is genuine or not
                        </p>
                    </div>
                </div>
            </div>
        </div>
    );
};

export default ActiveQRLandingPage;
