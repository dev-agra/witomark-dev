"use client";

import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import cuid from "cuid";
import { getIpAddress } from "@/utils/ip";
import { reverseGeocode, getUserLocation } from "@/utils/location";
import { createSubsession } from "./subsession";
import { createIdleLoop } from "./idle-tracker";

interface SessionContextType {
    sessionId: string | null;
    currentSubsessionId: string | null;
    setCurrentSubsessionId: (id: string) => void;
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
    currentSubsessionId: null,
    setCurrentSubsessionId: () => {},
    metadata: null,
});

export const SessionProvider = ({ children }: { children: React.ReactNode }) => {
    const [sessionId, setSessionId] = useState<string | null>(null);
    const [metadata, setMetadata] = useState<SessionContextType["metadata"]>(null);
    const [currentSubsessionId, setCurrentSubsessionId] = useState<string | null>(null);

    const sessionStarted = useRef(false);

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

            const newSubId = await createSubsession(newSessionId);
            setCurrentSubsessionId(newSubId);
            createIdleLoop(newSessionId, newSubId);
        };
        if (sessionStarted.current) return;

        sessionStarted.current = true;
        startSession();
    }, []);

    useEffect(() => {
        const handleEndSession = async () => {
            if (sessionId) {
                try {
                    // await fetch("/api/end-session", {
                    //     method: "POST",
                    //     body: new URLSearchParams({ sessionId }),
                    // });
                    console.log("Session ended:", sessionId);
                } catch (err) {
                    console.error("Failed to end session:", err);
                }
            }
        };

        const handleBeforeUnload = () => {
            navigator.sendBeacon(
                "/api/end-session",
                new URLSearchParams({ sessionId: sessionId || "" })
            );
        };

        const handleVisibilityChange = () => {
            if (document.visibilityState === "hidden") {
                handleEndSession();
            }
        };

        window.addEventListener("beforeunload", handleBeforeUnload);
        document.addEventListener("visibilitychange", handleVisibilityChange);

        return () => {
            window.removeEventListener("beforeunload", handleBeforeUnload);
            document.removeEventListener("visibilitychange", handleVisibilityChange);
        };
    }, [sessionId]);

    return (
        <SessionContext.Provider
            value={{ sessionId, currentSubsessionId, setCurrentSubsessionId, metadata }}
        >
            {children}
        </SessionContext.Provider>
    );
};

export const useSession = () => useContext(SessionContext);
