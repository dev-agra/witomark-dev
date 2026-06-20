export interface Coordinates {
    latitude: number;
    longitude: number;
}

type Logger = (msg: string) => void;

const tryGetPosition = (
    enableHighAccuracy: boolean,
    timeout: number,
    maximumAge: number,
    log?: Logger,
): Promise<Coordinates | null> =>
    new Promise((resolve) => {
        if (!navigator.geolocation) {
            log?.("[LOC] navigator.geolocation unavailable");
            resolve(null);
            return;
        }
        navigator.geolocation.getCurrentPosition(
            (pos) => resolve({ latitude: pos.coords.latitude, longitude: pos.coords.longitude }),
            (err) => {
                // err.code: 1=PERMISSION_DENIED 2=POSITION_UNAVAILABLE 3=TIMEOUT
                log?.(`[LOC] failed: highAcc=${enableHighAccuracy} code=${err.code} msg=${err.message}`);
                resolve(null);
            },
            { enableHighAccuracy, timeout, maximumAge },
        );
    });

export const isIOS = (): boolean =>
    typeof navigator !== "undefined" &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

// On iOS, enableHighAccuracy=true forces a GPS fix which can take 30-60s indoors
// and frequently fails, causing no_location errors. We try GPS first with a short
// window, then fall back to WiFi/cellular (still accurate to ~10-50m on iOS).
// On Android, GPS lock is fast so we keep the original high-accuracy-only behavior.
export const getUserLocation = async (
    options: { timeout?: number; maximumAge?: number } = {},
    log?: Logger,
): Promise<Coordinates | null> => {
    const { timeout = 100000, maximumAge = 0 } = options;
    const ios = isIOS();
    log?.(`[LOC] getUserLocation isIOS=${ios} timeout=${timeout} maxAge=${maximumAge}`);

    if (ios) {
        const highAccuracy = await tryGetPosition(true, Math.min(timeout, 8000), maximumAge, log);
        if (highAccuracy) {
            log?.("[LOC] GPS succeeded");
            return highAccuracy;
        }
        log?.("[LOC] GPS failed, trying WiFi/cellular fallback");
        const lowAccuracy = await tryGetPosition(false, 5000, Math.max(maximumAge, 60000), log);
        if (!lowAccuracy) log?.("[LOC] WiFi/cellular fallback also failed");
        return lowAccuracy;
    }

    return tryGetPosition(true, timeout, maximumAge, log);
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

// Returns true if location access is available.
// Always verifies with an actual getCurrentPosition call — the Permissions API
// "granted" state is not reliable on iOS Safari ("Allow Once" can expire or
// site-specific permission can be revoked while the API still reports "granted").
export const checkLocationPermission = async (): Promise<boolean> => {
    try {
        const result = await navigator.permissions.query({ name: "geolocation" });
        // "denied" from the Permissions API is reliable — skip the extra call.
        if (result.state === "denied") return false;
        // For "granted" or "prompt", verify with an actual call to catch iOS edge cases.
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

