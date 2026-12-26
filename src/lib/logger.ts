type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const SENSITIVE_KEY_PATTERN =
  /(secret|password|api_?key|authorization|database_url|cookie|^token$|^(?:access|refresh|id|session|auth|csrf|bearer|github|oauth)_?token$|encrypted_?(?:access|refresh)?_?token|code_?verifier)/i;

const GITHUB_TOKEN_PATTERN = /\b(?:gh[pousr]_[0-9A-Za-z_]{10,}|github_pat_[0-9A-Za-z_]{10,})/g;
const AUTH_HEADER_PATTERN = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const CLIENT_SECRET_ASSIGNMENT_PATTERN =
  /(client_secret|access_token|refresh_token)(["']?\s*[:=]\s*["']?)[^\s"'&,;}]+/gi;

export function redactSensitiveString(value: string): string {
  return value
    .replace(GITHUB_TOKEN_PATTERN, "[REDACTED_GITHUB_TOKEN]")
    .replace(AUTH_HEADER_PATTERN, "[REDACTED_AUTH_HEADER]")
    .replace(CLIENT_SECRET_ASSIGNMENT_PATTERN, "$1$2[REDACTED]");
}

function resolveConfiguredLevel(): LogLevel {
  const raw = process.env.LOG_LEVEL?.toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") {
    return raw;
  }
  return process.env.NODE_ENV === "production" ? "info" : "debug";
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return "[Truncated]";
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return redactSensitiveString(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveString(value.message),
    };
  }
  if (typeof value === "object") {
    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        sanitized[key] = "[REDACTED]";
      } else {
        sanitized[key] = sanitizeValue(entry, depth + 1);
      }
    }
    return sanitized;
  }
  return value;
}

function emitLog(
  level: LogLevel,
  component: string,
  message: string,
  meta?: Record<string, unknown>,
): void {
  const threshold = LOG_LEVEL_PRIORITY[resolveConfiguredLevel()];
  if (LOG_LEVEL_PRIORITY[level] < threshold) {
    return;
  }

  const entry = {
    timestamp: new Date().toISOString(),
    level,
    app: "forgepilot",
    component,
    message: redactSensitiveString(message),
    ...(meta ? { meta: sanitizeValue(meta) } : {}),
  };

  const serialized = JSON.stringify(entry);
  if (level === "error") {
    console.error(serialized);
  } else if (level === "warn") {
    console.warn(serialized);
  } else {
    console.info(serialized);
  }
}

/**
 * Creates a component-scoped structured JSON logger with automatic secret redaction.
 */
export function createLogger(component: string) {
  return {
    debug: (message: string, meta?: Record<string, unknown>) =>
      emitLog("debug", component, message, meta),
    info: (message: string, meta?: Record<string, unknown>) =>
      emitLog("info", component, message, meta),
    warn: (message: string, meta?: Record<string, unknown>) =>
      emitLog("warn", component, message, meta),
    error: (message: string, meta?: Record<string, unknown>) =>
      emitLog("error", component, message, meta),
  };
}
