import { NextResponse } from "next/server";
import { z } from "zod";
import { createLogger } from "@/lib/logger";
import { CoordinatorAgent } from "@/server/agents/coordinator";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import {
  buildRateLimitExceededResponse,
  buildRateLimitHeaders,
  handleOrchestrationRouteError,
} from "@/server/runs/http";
import { getRunDetailsById } from "@/server/runs/service";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

const logger = createLogger("api.runs.retry");

const runIdSchema = z.string().uuid("Invalid run ID format");

interface RouteContext {
  params: Promise<{ runId: string }>;
}

/**
 * Retries a previously failed orchestration run in place without creating duplicate run, task, or audit rows.
 */
export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { runId: rawId } = await context.params;
  const parsedId = runIdSchema.safeParse(rawId);
  if (!parsedId.success) {
    return NextResponse.json({ error: "Invalid run ID" }, { status: 400 });
  }

  const existingRun = await getRunDetailsById(session.user.id, parsedId.data);
  if (!existingRun) {
    return NextResponse.json({ error: "Run not found" }, { status: 404 });
  }

  if (existingRun.status !== "failed") {
    return NextResponse.json(
      {
        error: `Only failed runs can be retried (current status: ${existingRun.status}).`,
        code: "RUN_NOT_RETRYABLE",
      },
      { status: 409 },
    );
  }

  const rateLimit = await checkUserRateLimit(session.user.id, "project_runs");
  const rateLimitHeaders = buildRateLimitHeaders(rateLimit);

  if (!rateLimit.allowed) {
    return buildRateLimitExceededResponse(
      rateLimit,
      rateLimitHeaders,
      "Rate limit exceeded for AI orchestration retries. Please wait before retrying.",
    );
  }

  try {
    const coordinator = new CoordinatorAgent();
    const result = await coordinator.retryRun({
      userId: session.user.id,
      runId: parsedId.data,
      auditContext: extractRequestAuditContext(request),
    });

    const persistedRun = await getRunDetailsById(session.user.id, result.runId);

    return NextResponse.json(
      {
        run: persistedRun,
        orchestration: result,
      },
      { status: 200, headers: rateLimitHeaders },
    );
  } catch (error) {
    const handled = await handleOrchestrationRouteError(error, session.user.id, rateLimitHeaders);
    if (handled) {
      return handled;
    }

    logger.error("Unexpected failure retrying orchestration run", {
      error,
      runId: parsedId.data,
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Failed to retry orchestration run" },
      { status: 500, headers: rateLimitHeaders },
    );
  }
}
