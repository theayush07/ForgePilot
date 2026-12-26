import { NextResponse } from "next/server";
import { z } from "zod";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import { handleGitHubRouteError } from "@/server/github/http";
import {
  createPullRequestForPublishedRun,
  createPullRequestRequestSchema,
  getRunGitHubPullRequestStatus,
} from "@/server/github/pr-service";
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
 * Returns Pull Request readiness, title/description preview, and persisted/synced PR status
 * for an authenticated owner's run.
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

  const syncRemote = new URL(request.url).searchParams.get("sync") === "true";

  try {
    const overview = await getRunGitHubPullRequestStatus(session.user.id, runId, { syncRemote });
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
      operation: "load GitHub pull request status",
    });
  }
}

/**
 * Creates (or reuses an active open) GitHub Pull Request for a completed D4 published run,
 * enforcing explicit human confirmation (`confirmCreatePr: true`) and ownership verification.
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

  const parsed = createPullRequestRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Validation failed",
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const rateLimit = await checkUserRateLimit(session.user.id, "github_pull_request");
  const rateLimitHeaders = {
    ...buildRateLimitHeaders(rateLimit),
    "Cache-Control": "no-store",
  };
  if (!rateLimit.allowed) {
    return buildRateLimitExceededResponse(
      rateLimit,
      rateLimitHeaders,
      "Rate limit exceeded for GitHub Pull Request creation. Please wait before retrying.",
    );
  }

  try {
    const result = await createPullRequestForPublishedRun({
      userId: session.user.id,
      runId,
      confirmCreatePr: parsed.data.confirmCreatePr,
      baseBranch: parsed.data.baseBranch,
      title: parsed.data.title,
      draft: parsed.data.draft,
      auditContext: extractRequestAuditContext(request),
    });

    return NextResponse.json(
      {
        pullRequest: result.pullRequest,
        reused: result.reused,
      },
      { status: result.reused ? 200 : 201, headers: rateLimitHeaders },
    );
  } catch (error) {
    const errRes = handleGitHubRouteError(error, {
      userId: session.user.id,
      operation: "create GitHub pull request",
    });
    for (const [k, v] of Object.entries(rateLimitHeaders)) {
      errRes.headers.set(k, v);
    }
    return errRes;
  }
}
