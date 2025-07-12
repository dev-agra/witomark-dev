import cuid from "cuid";

export async function createSubsession(sessionId: string): Promise<string> {
    const subsessionId = cuid();

    const formData = new FormData();
    formData.append("sessionId", sessionId);
    formData.append("subsessionId", subsessionId);

    try {
        // await fetch("/api/init-subsesson", {
        //     method: "POST",
        //     body: formData,
        // });

        console.log("Subsession Created:", subsessionId);
    } catch (err) {
        console.error("Failed to create subsession:", err);
    }

    return subsessionId;
}
