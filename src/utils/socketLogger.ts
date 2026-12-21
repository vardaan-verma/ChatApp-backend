type LogLevel = "info" | "warn" | "error";

interface LogContext {
  [key: string]: string | number | boolean | undefined | null;
}

const REDACTED_KEYS = new Set([
  "password",
  "token",
  "cookie",
  "authorization",
  "secret",
  "content",
]);

function sanitizeContext(ctx?: LogContext): LogContext | undefined {
  if (!ctx) return undefined;
  const clean: LogContext = {};
  for (const [k, v] of Object.entries(ctx)) {
    if (REDACTED_KEYS.has(k.toLowerCase())) {
      clean[k] = "[REDACTED]";
    } else if (v !== undefined) {
      clean[k] = v;
    }
  }
  return clean;
}

function log(level: LogLevel, event: string, context?: LogContext): void {
  const entry = {
    ts: new Date().toISOString(),
    level,
    event,
    ...sanitizeContext(context),
  };
  const line = JSON.stringify(entry);
  if (level === "error") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.info(line);
  }
}

export const socketLogger = {
  info: (event: string, context?: LogContext) => log("info", event, context),
  warn: (event: string, context?: LogContext) => log("warn", event, context),
  error: (event: string, context?: LogContext) => log("error", event, context),
};
