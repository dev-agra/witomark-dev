import type { NextConfig } from "next";

const nextConfig: NextConfig = {
    images: {
        remotePatterns: [
            {
                protocol: "https",
                hostname: "sentinel-core-staging.blr1.digitaloceanspaces.com",
            },
            // TODO: add the production DigitalOcean Spaces hostname here once provisioned
        ],
    },
};

export default nextConfig;
