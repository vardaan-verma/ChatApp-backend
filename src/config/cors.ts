const PRIVATE_LAN_ORIGIN_REGEX =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})(?::\d{1,5})?$/i;

export function getConfiguredOrigins(): string[] | "*" {
  const raw = (process.env.CLIENT_URL || "http://localhost:3000").trim();
  if (raw === "*") {
    return "*";
  }
  return raw
    .split(",")
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export function isOriginAllowed(origin: string | undefined): boolean {
  // Non-browser clients (no Origin header) handled separately in CSRF middleware
  if (!origin) {
    return true;
  }

  const normalized = origin.trim().replace(/\/+$/, "");
  const configured = getConfiguredOrigins();

  if (configured === "*") {
    return true;
  }

  if (configured.includes(normalized)) {
    return true;
  }

  // In development, permit local-network browser testing (e.g. phone on LAN)
  // without hardcoding any specific developer IP address.
  if (
    process.env.NODE_ENV !== "production" &&
    PRIVATE_LAN_ORIGIN_REGEX.test(normalized)
  ) {
    return true;
  }

  return false;
}

export function corsOriginValidator(
  origin: string | undefined,
  callback: (err: Error | null, allow?: boolean) => void,
): void {
  if (isOriginAllowed(origin)) {
    callback(null, true);
    return;
  }
  callback(new Error(`Origin not allowed by CORS: ${origin || "unknown"}`));
}
