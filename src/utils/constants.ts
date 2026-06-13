// API base URL is environment-driven so the SAME code can deploy to multiple
// environments (prod / staging) that differ ONLY by configuration. Set the
// NEXT_PUBLIC_API_BASE_URL build-time env var per deployment (e.g. the staging
// App Platform app points it at the staging API). Falls back to production when
// unset, so the prod build needs no env var.
export const baseURL =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "https://api.witomark.com/api";

export const stagingURL = "https://staging-v3-api.witomark.com/api";
