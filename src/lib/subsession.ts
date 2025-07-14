import cuid from "cuid";
import { baseURL } from "@/utils/constants";

export async function createSubsession(sessionId: string): Promise<string> {
    const subsessionId = cuid();

    const formData = new FormData();
    formData.append("session_id", sessionId);
    formData.append("subsession_id", subsessionId);

    try {
        await fetch(`${baseURL}/analytics/start-subsession/`, {
            method: "POST",
            body: formData,
        });

        console.log("Subsession Created:", subsessionId);
    } catch (err) {
        console.error("Failed to create subsession:", err);
    }

    return subsessionId;
}
