export function debounce<A extends unknown[]>(
    fn: (...args: A) => void,
    delay: number
): (...args: A) => void {
    let timeoutId: ReturnType<typeof setTimeout> | null = null;

    return (...args: A) => {
        if (timeoutId) clearTimeout(timeoutId);
        timeoutId = setTimeout(() => fn(...args), delay);
    };
}
