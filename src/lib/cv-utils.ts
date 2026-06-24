/**
 * Returns a { track, cleanup } pair for safely managing OpenCV WASM objects.
 *
 * The OpenCV WASM heap is invisible to the JS garbage collector. Every cv.Mat,
 * cv.Size, cv.TermCriteria, cv.MatVector, etc. must be explicitly .delete()d or
 * those bytes are permanently lost — the heap never reclaims them on its own.
 *
 * Usage:
 *   const { track, cleanup } = cvTracker();
 *   try {
 *     const src = track(cv.matFromImageData(imgData));   // stored, will be deleted
 *     cv.resize(src, dst, track(new cv.Size(w, h)));     // inline is fine too
 *   } finally {
 *     cleanup(); // deletes every tracked object, skipping nulls and errors
 *   }
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function cvTracker(): { track: <T>(obj: T) => T; cleanup: () => void } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tracked: any[] = [];

  function track<T>(obj: T): T {
    tracked.push(obj);
    return obj;
  }

  function cleanup(): void {
    for (const m of tracked) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (m as any)?.delete();
      } catch {
        // One failure must not block the rest
      }
    }
  }

  return { track, cleanup };
}
