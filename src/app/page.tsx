"use client";

import Footer from "../components/Footer";
import Header from "../components/Header";
import SplitScreenCarousel from "../components/SplitScreenCarousel";

// Main Home Component
const Home = () => {
    return (
        <div className="min-h-screen bg-white w-full font-roboto">
            <Header />
            <SplitScreenCarousel />
            <Footer />
        </div>
    );
};

export default Home;
