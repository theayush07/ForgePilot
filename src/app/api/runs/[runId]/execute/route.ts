import { NextResponse } from "next/server";
import { z } from "zod";
import { createLogger } from "@/lib/logger";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import { SandboxConfigurationError } from "@/server/execution/docker-sandbox";
import {
  ConcurrentExecutionError,
  executeApprovedRunTests,
  ExecutionPreconditionError,
} from "@/server/execution/execution-service";
import { WorkspaceValidationError } from "@/server/execution/workspace-manager";
import { buildRateLimitExceededResponse, buildRateLimitHeaders } from "@/server/runs/http";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

const logger = createLogger("api.runs.execute");

const runIdSchema = z.string().uuid("Invalid run ID format");

const executeRunRequestSchema = z
  .object({
    commandId: z.enum(["vitest_run", "node_test"]).default("vitest_run"),
  })
  .strict();

interface RouteContext {
  params: Promise<{ runId: string }>;
}

/**
 * Executes allowlisted tests inside an isolated, network-disabled Docker sandbox for a fully
 * human-approved Developer + Tester run bundle. Rejects unapproved, rejected, incomplete, or stale bundles.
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

  const rateLimit = await checkUserRateLimit(session.user.id, "test_executions");
  const rateLimitHeaders = buildRateLimitHeaders(rateLimit);
  if (!rateLimit.allowed) {
    return buildRateLimitExceededResponse(
      rateLimit,
      rateLimitHeaders,
      "Rate limit exceeded for sandboxed test executions. Please wait before retrying.",
    );
  }

  let body: unknown = {};
  const rawBodyText = await request.text();
  if (rawBodyText.trim().length > 0) {
    try {
      body = JSON.parse(rawBodyText);
    } catch {
      return NextResponse.json(
        { error: "Invalid JSON request body" },
        { status: 400, headers: rateLimitHeaders },
      );
    }
  }

  const parsedBody = executeRunRequestSchema.safeParse(body);
  if (!parsedBody.success) {
    return NextResponse.json(
      {
        error: "Validation failed: only allowlisted commandId values are accepted.",
        code: "INVALID_EXECUTION_REQUEST",
        issues: parsedBody.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      { status: 400, headers: rateLimitHeaders },
    );
  }

  try {
    const execution = await executeApprovedRunTests({
      runId: parsedId.data,
      userId: session.user.id,
      commandId: parsedBody.data.commandId,
      auditContext: extractRequestAuditContext(request),
    });

    return NextResponse.json({ execution }, { status: 200, headers: rateLimitHeaders });
  } catch (error) {
    if (error instanceof ConcurrentExecutionError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: 409, headers: rateLimitHeaders },
      );
    }

    if (
      error instanceof ExecutionPreconditionError ||
      error instanceof WorkspaceValidationError ||
      error instanceof SandboxConfigurationError
    ) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode, headers: rateLimitHeaders },
      );
    }

    logger.error("Unexpected error executing sandboxed test run", {
      error,
      runId: parsedId.data,
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Failed to execute tests inside isolated Docker sandbox" },
      { status: 500, headers: rateLimitHeaders },
    );
  }
}
