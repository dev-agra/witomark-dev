export async function getIpAddress(): Promise<string | null> {
    try {
        const res = await fetch("https://api64.ipify.org?format=json");
        const data = await res.json();
        return data.ip ?? null;
    } catch (err) {
        console.warn("Error fetching IP address:", err);
        return null;
    }
}
