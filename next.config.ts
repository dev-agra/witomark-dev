import type { NextConfig } from "next";

const nextConfig: NextConfig = {
    /* config options here */
    eslint: {
        ignoreDuringBuilds: true,
    },
    images: {
        domains: ["sentinel-core-staging.blr1.digitaloceanspaces.com"],
    },
};

export default nextConfig;

