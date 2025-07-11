"use client";

import React, { createContext, useContext, useEffect, useState } from "react";
import cuid from "cuid";
import { getIpAddress } from "@/utils/ip";
import { reverseGeocode, getUserLocation } from "@/utils/location";

interface SessionContextType {
    sessionId: string | null;
    metadata: {
        userAgent: string;
        latitude: string | null;
        longitude: string | null;
        location: string | null;
        ipAddress: string | null;
    } | null;
}

const SessionContext = createContext<SessionContextType>({
    sessionId: null,
    metadata: null,
});

export const SessionProvider = ({ children }: { children: React.ReactNode }) => {
    const [sessionId, setSessionId] = useState<string | null>(null);
    const [metadata, setMetadata] = useState<SessionContextType["metadata"]>(null);

    useEffect(() => {
        const startSession = async () => {
            const newSessionId = cuid();
            setSessionId(newSessionId);

            const userAgent = navigator.userAgent;
            let latitude: string | null = null;
            let longitude: string | null = null;
            let location: string | null = null;
            let ipAddress: string | null = null;

            const coords = await getUserLocation();
            if (coords) {
                latitude = coords.latitude.toString();
                longitude = coords.longitude.toString();
                location = await reverseGeocode(coords.latitude, coords.longitude);
            }

            ipAddress = await getIpAddress();
            setMetadata({ userAgent, latitude, longitude, location, ipAddress });

            const formData = new FormData();
            formData.append("sessionId", newSessionId);
            formData.append("userAgent", userAgent);
            if (latitude) formData.append("latitude", latitude);
            if (longitude) formData.append("longitude", longitude);
            if (location) formData.append("location", location);
            if (ipAddress) formData.append("ipAddress", ipAddress);

            console.log("Session Created:", newSessionId);

            // await fetch("/api/init-session", {
            //     method: "POST",
            //     body: formData,
            // });
        };

        startSession();
    }, []);

    return (
        <SessionContext.Provider value={{ sessionId, metadata }}>
            {children}
        </SessionContext.Provider>
    );
};

export const useSession = () => useContext(SessionContext);
