import { createLogger } from "@/lib/logger";
import type { AppDatabase } from "@/server/db";
import { auditLogs } from "@/server/db/schema";

const logger = createLogger("server.audit");

export type AuditExecutor = Pick<AppDatabase, "insert">;

export interface AuditRequestContext {
  ipAddress: string | null;
  userAgent: string | null;
}

export interface AuditLogInput {
  userId: string | null;
  projectId?: string | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
  context?: AuditRequestContext;
}

/**
 * Extracts sanitized client metadata for audit logs without retaining auth headers or cookies.
 */
export function extractRequestAuditContext(request?: Request): AuditRequestContext {
  if (!request) {
    return { ipAddress: null, userAgent: null };
  }
  const forwardedFor = request.headers.get("x-forwarded-for");
  const realIp = request.headers.get("x-real-ip");
  const ipAddress = forwardedFor?.split(",")[0]?.trim() || realIp?.trim() || null;
  const userAgent = request.headers.get("user-agent")?.slice(0, 512) || null;
  return {
    ipAddress: ipAddress ? ipAddress.slice(0, 64) : null,
    userAgent,
  };
}

/**
 * Persists an audit event using either the root database client or an active transaction.
 */
export async function recordAuditLog(executor: AuditExecutor, input: AuditLogInput): Promise<void> {
  await executor.insert(auditLogs).values({
    userId: input.userId,
    projectId: input.projectId ?? null,
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId ?? null,
    ipAddress: input.context?.ipAddress ?? null,
    userAgent: input.context?.userAgent ?? null,
    metadata: input.metadata ?? {},
  });

  logger.info("Audit event persisted", {
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId ?? null,
    userId: input.userId,
  });
}
