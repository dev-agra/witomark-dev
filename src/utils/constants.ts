// API base URL is environment-driven so the SAME code can deploy to multiple
// environments (prod / staging) that differ ONLY by configuration. Set the
// NEXT_PUBLIC_API_BASE_URL build-time env var per deployment (staging DO app ->
// staging-api, prod DO app -> prod) to pick the environment.
//
// The fallback below (used only when that env var is unset, e.g. local dev)
// intentionally stays on the PROD url even on this `staging` branch — that way
// an unset env var never silently defaults to staging, whether that's a local
// checkout or this branch getting merged into `main`/`fasiculus` without the
// env var configured on that deployment.
export const baseURL =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "https://api.witomark.com/api";

// The TS Fingerprint backend (ts-authentication, self-decoding marker family —
// see TS_FRONTEND_API.md) is new and, as of this writing, only confirmed
// reachable at this staging-api host. Switch to `baseURL` once ts-authentication
// ships to production.
export const TS_BASE_URL = "https://staging-api.witomark.com/api";
