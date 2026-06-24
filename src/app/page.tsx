"use client";

import Footer from "../components/Footer";
import Header from "../components/Header";
import SplitScreenCarousel from "../components/SplitScreenCarousel";
import Image from "next/image";

// Main Home Component
const Home = () => {
    if (process.env.NEXT_PUBLIC_HIDE_CONTACT === "true") {
        return (
            <div className="min-h-screen bg-white flex items-center justify-center">
                <Image
                    src="/fasiculus-logo.png"
                    alt="Fasiculus"
                    width={360}
                    height={75}
                    priority
                    style={{ width: "min(360px, 80vw)", height: "auto" }}
                />
            </div>
        );
    }

    return (
        <div className="min-h-screen bg-white w-full font-roboto">
            <Header />
            <SplitScreenCarousel />
            <Footer />
        </div>
    );
};

export default Home;
