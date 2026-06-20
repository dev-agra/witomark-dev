export interface Coordinates {
    latitude: number;
    longitude: number;
}

const tryGetPosition = (
    enableHighAccuracy: boolean,
    timeout: number,
    maximumAge: number,
): Promise<Coordinates | null> =>
    new Promise((resolve) => {
        if (!navigator.geolocation) { resolve(null); return; }
        navigator.geolocation.getCurrentPosition(
            (pos) => resolve({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }),
            () => resolve(null),
            { enableHighAccuracy, timeout, maximumAge },
        );
    });

const isIOS = (): boolean =>
    typeof navigator !== "undefined" &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

// On iOS, enableHighAccuracy=true forces a GPS fix which can take 30-60s indoors
// and frequently fails, causing no_location errors. We try GPS first with a short
// window, then fall back to WiFi/cellular (still accurate to ~10-50m on iOS).
// On Android, GPS lock is fast so we keep the original high-accuracy-only behavior.
export const getUserLocation = async (
    options: { timeout?: number; maximumAge?: number } = {},
): Promise<Coordinates | null> => {
    const { timeout = 100000, maximumAge = 0 } = options;

    if (isIOS()) {
        const highAccuracy = await tryGetPosition(true, Math.min(timeout, 8000), maximumAge);
        if (highAccuracy) return highAccuracy;
        return tryGetPosition(false, 5000, Math.max(maximumAge, 60000));
    }

    return tryGetPosition(true, timeout, maximumAge);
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
