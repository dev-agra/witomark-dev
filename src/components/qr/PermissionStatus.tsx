"use client";

// Permission UI for the QR Fingerprint + Company apps is rendered by CameraView,
// driven by the page's own getUserMedia / geolocation checks. In witomark-testing
// this component additionally fired analytics events, but those are a no-op there
// (no SessionProvider is mounted), so the production version omits the analytics
// wiring entirely and is intentionally a render-nothing placeholder kept for parity
// with the scanner pages that mount <PermissionStatus />.
const PermissionStatus = () => {
  return null;
};

export default PermissionStatus;
