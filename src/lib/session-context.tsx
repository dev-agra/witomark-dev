"use client";

import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import cuid from "cuid";
import { getIpAddress } from "@/utils/ip";
import { reverseGeocode, getUserLocation } from "@/utils/location";
import { createSubsession } from "./subsession";
import { createIdleLoop } from "./idle-tracker";
import { baseURL } from "@/utils/constants";

interface SessionContextType {
    sessionId: string | null;
    currentSubsessionId: string | null;
    setCurrentSubsessionId: (id: string) => void;
    createEvent: (payload: EventPayload) => void;
    metadata: {
        userAgent: string;
        latitude: string | null;
        longitude: string | null;
        location: string | null;
        ipAddress: string | null;
    } | null;
}

export enum EventType {
    CTA = "CTA",
    ERROR = "ERROR",
    IDLE = "IDLE",
    REQUEST = "REQUEST",
    RESULT = "RESULT",
}

interface EventPayload {
    event_type: EventType;
    scan_id?: string;
    event_details?: Record<string, any>;
}

const SessionContext = createContext<SessionContextType>({
    sessionId: null,
    currentSubsessionId: null,
    setCurrentSubsessionId: () => {},
    createEvent: () => {},
    metadata: null,
});

export const SessionProvider = ({ children }: { children: React.ReactNode }) => {
    const [sessionId, setSessionId] = useState<string | null>(null);
    const [currentSubsessionId, setCurrentSubsessionIdState] = useState<string | null>(null);
    const [metadata, setMetadata] = useState<SessionContextType["metadata"]>(null);

    const currentSubsessionIdRef = useRef<string | null>(null);
    const sessionStarted = useRef(false);

    const setCurrentSubsessionId = (id: string) => {
        currentSubsessionIdRef.current = id;
        setCurrentSubsessionIdState(id);
    };

    async function createEvent(payload: EventPayload): Promise<void> {
        const formData = new FormData();
        if (sessionId) {
            formData.append("session_id", sessionId);
        }
        if (currentSubsessionIdRef.current) {
            formData.append("subsession_id", currentSubsessionIdRef.current);
        }
        formData.append("event_type", payload.event_type);

        if (payload.scan_id) {
            formData.append("scan_id", payload.scan_id);
        }

        if (payload.event_details) {
            formData.append("event_details", JSON.stringify(payload.event_details));
        }

        try {
            await fetch(`${baseURL}/analytics/create-event/`, {
                method: "POST",
                body: formData,
            });
            console.log("Event Occured", payload);
        } catch (error) {
            console.error("Failed to log event:", error);
        }
    }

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
            formData.append("session_id", newSessionId);
            formData.append("user_agent", userAgent);
            if (latitude) formData.append("latitude", latitude);
            if (longitude) formData.append("longitude", longitude);
            if (location) formData.append("location", location);
            if (ipAddress) formData.append("ipAddress", ipAddress);

            console.log("Session Created:", newSessionId);

            await fetch(`${baseURL}/analytics/create-session/`, {
                method: "POST",
                body: formData,
            });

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
                    fetch(`${baseURL}/analytics/end-session/`, {
                        method: "POST",
                        body: new URLSearchParams({ session_id: sessionId }),
                    });
                    if (currentSubsessionIdRef.current) {
                        fetch(`${baseURL}/analytics/end-subsession/`, {
                            method: "POST",
                            body: new URLSearchParams({
                                subsession_id: currentSubsessionIdRef.current,
                            }),
                        });
                    }
                    console.log("Session ended:", sessionId);
                } catch (err) {
                    console.error("Failed to end session:", err);
                }
            }
        };

        const handleBeforeUnload = () => {
            if (sessionId) {
                navigator.sendBeacon(
                    `${baseURL}/analytics/end-session/`,
                    new URLSearchParams({ session_id: sessionId })
                );
            }
            if (currentSubsessionIdRef.current) {
                navigator.sendBeacon(
                    `${baseURL}/analytics/end-subsession/`,
                    new URLSearchParams({ subsession_id: currentSubsessionIdRef.current })
                );
            }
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
            value={{
                sessionId,
                currentSubsessionId,
                setCurrentSubsessionId,
                createEvent,
                metadata,
            }}
        >
            {children}
        </SessionContext.Provider>
    );
};

export const useSession = () => useContext(SessionContext);
