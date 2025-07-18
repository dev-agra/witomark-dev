"use client";

import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import ActiveQRLandingPage from "@/components/ActiveQRLandingPage";
import InActiveQRLandingPage from "@/components/InActiveQRLandingPage";

interface Product {
    productName?: string;
    productDetails?: string;
    productImage?: string;
    status: string;
}

export default function Landing() {
    const params = useParams();
    const [product, setProduct] = useState<Product | null>(null);

    useEffect(() => {
        (async () => {
            const response = await fetch(
                `https://staging-api.witomark.com/api/verify-fingerprint/${params.slug}/`
            );
            const data = await response.json();
            setProduct({
                productName: data.product_name,
                productDetails: data.product_details?.details,
                status: data.status,
                productImage: data.product_image_url,
            });
            console.log(data);
        })();
    }, []);

    return (
        <div className="bg-gray-100 h-screen">
            {product && (
                <div>
                    {product.status === "Active" || product.status === "Compromised" ? (
                        <ActiveQRLandingPage
                            slug={params.slug as string}
                            status={product.status}
                            productName={product.productName}
                            productDetails={product.productDetails}
                            productImage={product.productImage}
                        />
                    ) : (
                        <InActiveQRLandingPage status={product.status} />
                    )}
                </div>
            )}
        </div>
    );
}
