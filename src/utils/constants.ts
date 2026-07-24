// API base URL is environment-driven so the SAME code can deploy to multiple
// environments (prod / staging) that differ ONLY by configuration. Set the
// NEXT_PUBLIC_API_BASE_URL build-time env var per deployment to override the
// fallback below.
//
// This is the `staging` branch — its fallback (used when that env var isn't
// set, e.g. local dev) points at staging-api so QR/CM/DM/TS all hit staging by
// default here. `main` keeps its own copy of this file with the prod fallback
// — the two branches diverge on this literal, not on the mechanism.
export const baseURL =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "https://staging-api.witomark.com/api";

// The TS Fingerprint backend (ts-authentication, self-decoding marker family —
// see TS_FRONTEND_API.md) is new and, as of this writing, only confirmed
// reachable at this staging-api host. Switch to `baseURL` once ts-authentication
// ships to production.
export const TS_BASE_URL = "https://staging-api.witomark.com/api";
