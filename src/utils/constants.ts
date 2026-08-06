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

// NOTE: TS Fingerprint (ts-authentication) used to have its own TS_BASE_URL
// hardcoded to staging-api, because that backend only existed there at first.
// It has since shipped to production, so TS now uses `baseURL` like every
// other API call and the separate constant is gone. Don't reintroduce one:
// the hardcode made PROD authenticate TS scans against the STAGING backend,
// and left /ts/[companyId] split-brained — pulling company branding from one
// environment while authenticating against another.
