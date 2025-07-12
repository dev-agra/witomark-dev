import { debounce } from "@/utils/debounce";
import { createEvent, EventType } from "./events";

let idleInterval: ReturnType<typeof setInterval> | null = null;
let idleCount = 0;
let sessionIdRef: string = "";
let subsessionIdRef: string = "";
const debouncedCreateEvent = debounce(createEvent, 300);

function clearExistingInterval() {
    if (idleInterval) {
        clearInterval(idleInterval);
        idleInterval = null;
    }
}

function startInterval() {
    idleInterval = setInterval(() => {
        if (idleCount >= 3) {
            clearExistingInterval();
            return;
        }

        debouncedCreateEvent({
            session_id: sessionIdRef,
            subsession_id: subsessionIdRef,
            event_type: EventType.IDLE,
            event_details: { type: "idle", index: idleCount + 1 },
        });

        idleCount += 1;
    }, 15000);
}

export function createIdleLoop(sessionId: string, subsessionId: string) {
    if (idleInterval || !sessionId) return;

    sessionIdRef = sessionId;
    subsessionIdRef = subsessionId;
    idleCount = 0;

    startInterval();
}

export function resetIdleLoopTimer() {
    idleCount = 0;

    // Restart timer from now
    clearExistingInterval();
    startInterval();
}
