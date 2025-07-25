export interface Coordinates {
    latitude: number;
    longitude: number;
}

export const getUserLocation = (): Promise<Coordinates | null> => {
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
                timeout: 100000,
                maximumAge: 0,
            }
        );
    });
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
