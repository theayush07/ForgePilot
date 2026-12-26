import { Pool } from "@neondatabase/serverless";
import { sql } from "drizzle-orm";
import { drizzle, type NeonDatabase } from "drizzle-orm/neon-serverless";
import { getRequiredDatabaseUrl } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import * as schema from "./schema";

export type DatabaseSchema = typeof schema;
export type AppDatabase = NeonDatabase<DatabaseSchema>;

const logger = createLogger("server.db");

export interface SanitizedPoolError {
  errorName: string;
  errorMessage: string;
  errorCode?: string;
}

const URI_WITH_SCHEME_RE = /(?:postgres(?:ql)?|wss?|https?):\/\/[^\s"'`]+/gi;
const BASIC_AUTH_AUTHORITY_RE = /[^\s"'`@:/]+:[^\s"'`@]+@[^\s"'`/]+/g;
const KEY_VALUE_SECRET_RE =
  /\b(password|passwd|secret|token|connectionString|database_url)\s*=\s*([^\s"'`&,;)]+)/gi;

function redactConnectionSecrets(rawText: string): string {
  return rawText
    .replace(URI_WITH_SCHEME_RE, "[REDACTED_URL]")
    .replace(BASIC_AUTH_AUTHORITY_RE, "[REDACTED_HOST]")
    .replace(KEY_VALUE_SECRET_RE, "$1=[REDACTED]");
}

/**
 * Extracts bounded scalar diagnostics from pooled client errors without leaking URIs, passwords,
 * or internal Neon client/socket metadata.
 */
export function sanitizePoolError(error: unknown): SanitizedPoolError {
  if (error instanceof Error) {
    const codeRaw = (error as { code?: unknown }).code;
    const errorCode =
      typeof codeRaw === "string" || typeof codeRaw === "number" ? String(codeRaw) : undefined;
    return {
      errorName: error.name || "Error",
      errorMessage: redactConnectionSecrets(error.message || "Pooled database client error"),
      ...(errorCode ? { errorCode } : {}),
    };
  }

  if (typeof error === "object" && error !== null) {
    const record = error as {
      type?: unknown;
      message?: unknown;
      code?: unknown;
      error?: unknown;
      context?: unknown;
    };

    const innerError = record.error instanceof Error ? record.error : null;
    const contextType =
      typeof record.context === "object" &&
      record.context !== null &&
      "type" in record.context &&
      typeof (record.context as { type?: unknown }).type === "string"
        ? (record.context as { type: string }).type
        : null;
    const eventType =
      typeof record.type === "string" && record.type.length > 0 ? record.type : contextType;
    const rawCode = record.code ?? (innerError as { code?: unknown } | null)?.code;
    const errorCode =
      typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : undefined;

    const rawMessage =
      typeof record.message === "string" && record.message.trim().length > 0
        ? record.message
        : innerError?.message && innerError.message.trim().length > 0
          ? innerError.message
          : eventType
            ? `Idle pooled WebSocket/client emitted ${eventType} event`
            : "Idle pooled database client emitted non-Error failure";

    return {
      errorName: innerError?.name || (eventType ? `PoolEvent(${eventType})` : "UnknownPoolError"),
      errorMessage: redactConnectionSecrets(rawMessage),
      ...(errorCode ? { errorCode } : {}),
    };
  }

  return {
    errorName: typeof error,
    errorMessage: redactConnectionSecrets(String(error ?? "Unknown pooled database client error")),
  };
}

const globalForDb = globalThis as unknown as {
  forgepilotPool?: Pool;
  forgepilotDb?: AppDatabase;
};

function createDatabaseClient(): { pool: Pool; db: AppDatabase } {
  const connectionString = getRequiredDatabaseUrl();
  const pool = new Pool({ connectionString });
  pool.on("error", (error: unknown) => {
    const diagnostics = sanitizePoolError(error);
    logger.error(
      "Idle pooled Neon client error caught; subsequent queries must verify connectivity",
      {
        event: "pool.error",
        errorName: diagnostics.errorName,
        errorMessage: diagnostics.errorMessage,
        ...(diagnostics.errorCode ? { errorCode: diagnostics.errorCode } : {}),
      },
    );
  });
  const db = drizzle({ client: pool, schema });
  return { pool, db };
}

/**
 * Returns the pooled Neon PostgreSQL Drizzle client (process singleton).
 */
export function getDb(): AppDatabase {
  if (!globalForDb.forgepilotDb) {
    const created = createDatabaseClient();
    globalForDb.forgepilotPool = created.pool;
    globalForDb.forgepilotDb = created.db;
  }
  return globalForDb.forgepilotDb;
}

/**
 * Gracefully closes the underlying Neon connection pool (useful for test cleanup).
 */
export async function closeDatabasePool(): Promise<void> {
  if (globalForDb.forgepilotPool) {
    await globalForDb.forgepilotPool.end();
    globalForDb.forgepilotPool = undefined;
    globalForDb.forgepilotDb = undefined;
  }
}

/**
 * Convenience getter that initializes the pooled Drizzle client on demand.
 */
export const db: AppDatabase = new Proxy({} as AppDatabase, {
  get(_target, prop, receiver) {
    const instance = getDb();
    const value = Reflect.get(instance, prop, receiver);
    return typeof value === "function" ? value.bind(instance) : value;
  },
});

/**
 * Verifies live Neon PostgreSQL connectivity with a minimal read-only SELECT 1 probe.
 */
export async function checkDatabaseConnection(): Promise<boolean> {
  try {
    await getDb().execute(sql`SELECT 1`);
    return true;
  } catch {
    return false;
  }
}
