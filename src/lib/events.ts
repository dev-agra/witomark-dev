import { baseURL } from "@/utils/constants";

export enum EventType {
    CTA = "CTA",
    ERROR = "ERROR",
    IDLE = "IDLE",
    REQUEST = "REQUEST",
    RESULT = "RESULT",
}

interface EventPayload {
    session_id: string;
    subsession_id: string;
    event_type: EventType;
    scan_id?: string;
    event_details?: Record<string, any>;
}

export async function createEvent(payload: EventPayload): Promise<void> {
    const formData = new FormData();
    formData.append("session_id", payload.session_id);
    formData.append("subsession_id", payload.subsession_id);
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
