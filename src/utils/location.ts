export interface Coordinates {
    latitude: number;
    longitude: number;
}

export const getUserLocation = (
    options: { timeout?: number; maximumAge?: number } = {},
): Promise<Coordinates | null> => {
    const { timeout = 100000, maximumAge = 0 } = options;
    return new Promise((resolve) => {
        if (!navigator.geolocation) {
            console.warn("Geolocation is not supported by this browser.");
            resolve(null);
            return;
        }

        navigator.geolocation.getCurrentPosition(
            (position) => {
                resolve({
                    latitude: position.coords.latitude,
                    longitude: position.coords.longitude,
                });
            },
            (error) => {
                console.error("Error fetching location:", error.message);
                resolve(null);
            },
            {
                enableHighAccuracy: true,
                timeout,
                maximumAge,
            }
        );
    });
};

const verifyLocationWithGeolocation = (): Promise<boolean> => {
    return new Promise((resolve) => {
        navigator.geolocation.getCurrentPosition(
            () => resolve(true),
            (error) => resolve(error.code !== 1),
            { timeout: 5000 },
        );
    });
};

// Returns true if location access is available. Handles the iOS-Safari quirk
// where the Permissions API sometimes reports "denied" even when the user has
// actually granted access — in that case we fall back to an actual geolocation call.
export const checkLocationPermission = async (): Promise<boolean> => {
    try {
        const result = await navigator.permissions.query({ name: "geolocation" });

        if (result.state === "granted") {
            // Trust the Permissions API — calling getCurrentPosition again triggers an extra iOS dialog
            return true;
        }

        if (result.state === "denied") {
            // Safari sometimes reports 'denied' incorrectly — verify with actual call
            return await verifyLocationWithGeolocation();
        }

        // 'prompt' — trigger the permission dialog
        return await verifyLocationWithGeolocation();
    } catch {
        return await verifyLocationWithGeolocation();
    }
};

export async function reverseGeocode(lat: number, lon: number): Promise<string | null> {
    try {
        const res = await fetch(
            `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json`
        );
        const data = await res.json();
        // console.log(data.display_name);
        return data?.display_name ?? null;
    } catch (err) {
        console.warn("Error reverse geocoding:", err);
        return null;
    }
}
