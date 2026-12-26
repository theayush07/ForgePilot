import { NextResponse } from "next/server";
import { z } from "zod";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import { handleGitHubRouteError } from "@/server/github/http";
import {
  getRunGitHubPublishStatus,
  publishApprovedRunToGitHub,
  publishRunRequestSchema,
} from "@/server/github/publish-service";
import { buildRateLimitExceededResponse, buildRateLimitHeaders } from "@/server/runs/http";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ runId: string }>;
}

const runIdParamSchema = z.string().uuid("Invalid run ID");

function parseRunId(rawId: string): string | null {
  const parsed = runIdParamSchema.safeParse(rawId);
  return parsed.success ? parsed.data : null;
}

/**
 * Returns publishing readiness, target repository/branch provenance, and any resulting GitHub
 * branch/commit metadata for an authenticated user's run.
 */
export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { runId: rawId } = await context.params;
  const runId = parseRunId(rawId);
  if (!runId) {
    return NextResponse.json(
      { error: "Invalid run ID" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  try {
    const overview = await getRunGitHubPublishStatus(session.user.id, runId);
    if (!overview) {
      return NextResponse.json(
        { error: "Run not found" },
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    }

    return NextResponse.json(
      { overview },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      operation: "load GitHub publish status",
    });
  }
}

/**
 * Publishes exclusively human-approved patches of an authenticated user's completed run to a
 * dedicated GitHub feature branch (`forgepilot/run-{runId}`), requiring explicit confirmation.
 */
export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { runId: rawId } = await context.params;
  const runId = parseRunId(rawId);
  if (!runId) {
    return NextResponse.json(
      { error: "Invalid run ID" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const parsedBody = publishRunRequestSchema.safeParse(body);
  if (!parsedBody.success) {
    return NextResponse.json(
      {
        error: "Validation failed",
        issues: parsedBody.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const rateLimit = await checkUserRateLimit(session.user.id, "github_publish");
  const rateLimitHeaders = {
    ...buildRateLimitHeaders(rateLimit),
    "Cache-Control": "no-store",
  };
  if (!rateLimit.allowed) {
    return buildRateLimitExceededResponse(
      rateLimit,
      rateLimitHeaders,
      "Rate limit exceeded for GitHub branch publishing. Please wait before retrying.",
    );
  }

  try {
    const result = await publishApprovedRunToGitHub({
      userId: session.user.id,
      runId,
      confirmPublish: parsedBody.data.confirmPublish,
      repositoryId: parsedBody.data.repositoryId,
      baseBranch: parsedBody.data.baseBranch,
      expectedBaseCommitSha: parsedBody.data.expectedBaseCommitSha,
      auditContext: extractRequestAuditContext(request),
    });

    return NextResponse.json(
      {
        publication: result.publication,
        idempotentReused: result.idempotentReused,
      },
      { status: result.idempotentReused ? 200 : 201, headers: rateLimitHeaders },
    );
  } catch (error) {
    const errRes = handleGitHubRouteError(error, {
      userId: session.user.id,
      operation: "publish approved patches to GitHub",
    });
    for (const [k, v] of Object.entries(rateLimitHeaders)) {
      errRes.headers.set(k, v);
    }
    return errRes;
  }
}
