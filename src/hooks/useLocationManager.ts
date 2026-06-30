"use client";

import { useCallback, useRef } from "react";
import { getUserLocation, type Coordinates } from "@/utils/location";

type Logger = (msg: string) => void;

/**
 * Single source of truth for the scanner location flow, shared by every scan
 * route (QR, DM, CM, and the company variants) so they can't drift apart.
 *
 * The flow mirrors the hardened QR/DM behaviour:
 *  1. `prefetch()` — kick off a background fix and cache it. Call when the
 *     scanner opens (and optionally earlier, on the landing page). It stores the
 *     in-flight promise so `ensure()` can await it.
 *  2. `ensure()` — call right before sending frames. Awaits the prefetch, then
 *     tries a quick *fresh* fix, falling back to the cached one. Returns null
 *     only when location is genuinely unavailable — so callers can show a clear
 *     "location needed" message instead of firing a request the backend will
 *     reject with "latitude is required".
 *
 * This guarantees a route never sends a locationless request just because the
 * GPS fix hadn't resolved yet (the race that broke the CM route).
 */
export interface LocationManager {
  prefetch: (log?: Logger) => Promise<void>;
  ensure: (log?: Logger) => Promise<Coordinates | null>;
  current: () => Coordinates | null;
}

export function useLocationManager(): LocationManager {
  const locationRef = useRef<Coordinates | null>(null);
  const cachedRef = useRef<Coordinates | null>(null);
  const readyRef = useRef<Promise<void>>(Promise.resolve());

  const fetchAndStore = useCallback(async (log?: Logger) => {
    const loc = await getUserLocation({}, log);
    if (loc) {
      locationRef.current = loc;
      cachedRef.current = loc;
    }
  }, []);

  const prefetch = useCallback(
    (log?: Logger) => {
      readyRef.current = fetchAndStore(log);
      return readyRef.current;
    },
    [fetchAndStore],
  );

  const ensure = useCallback(async (log?: Logger): Promise<Coordinates | null> => {
    await readyRef.current;
    // Quick fresh fix, accepting a ~1-min-old cached browser fix; fall back to
    // whatever we captured earlier so a slow/late GPS lock doesn't dead-end.
    const fresh = await getUserLocation({ timeout: 4000, maximumAge: 60000 }, log);
    if (fresh) {
      locationRef.current = fresh;
      cachedRef.current = fresh;
    }
    const coords = fresh ?? locationRef.current ?? cachedRef.current;
    log?.(
      `[LOC] ensure: fresh=${fresh ? "ok" : "null"} cached=${cachedRef.current ? "ok" : "null"} -> ${coords ? "ok" : "NULL"}`,
    );
    return coords;
  }, []);

  const current = useCallback(() => cachedRef.current, []);

  return { prefetch, ensure, current };
}
