import { NextResponse } from "next/server";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import {
  resolveProjectGitHubContext,
  resolveRepoContextBodySchema,
} from "@/server/github/context-selector";
import { handleGitHubRouteError } from "@/server/github/http";
import { projectIdParamSchema } from "@/server/projects/schemas";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

/**
 * Resolves explicit paths or deterministically ranked relevant files from a pinned GitHub
 * commit SHA, enforcing MAX_SOURCE_FILES (10) and MAX_TOTAL_SOURCE_BYTES (100 KB).
 */
export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { projectId: rawId } = await context.params;
  const parsedId = projectIdParamSchema.safeParse(rawId);
  if (!parsedId.success) {
    return NextResponse.json({ error: "Invalid project ID" }, { status: 400 });
  }
  const projectId = parsedId.data;

  const rateLimit = await checkUserRateLimit(session.user.id, "github_context_resolve");
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: rateLimit.unavailable
          ? "Distributed rate limiter is unavailable. Please retry shortly."
          : "Too many context selection requests. Please wait before retrying.",
        code: rateLimit.unavailable ? "RATE_LIMITER_UNAVAILABLE" : "RATE_LIMIT_EXCEEDED",
      },
      {
        status: rateLimit.unavailable ? 503 : 429,
        headers: {
          "Cache-Control": "no-store",
          "Retry-After": String(rateLimit.retryAfterSeconds),
        },
      },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }

  const parsedBody = resolveRepoContextBodySchema.safeParse(body);
  if (!parsedBody.success) {
    return handleGitHubRouteError(parsedBody.error, {
      userId: session.user.id,
      projectId,
      operation: "validate repository context selection",
    });
  }

  try {
    const result = await resolveProjectGitHubContext({
      userId: session.user.id,
      projectId,
      input: parsedBody.data,
      auditContext: extractRequestAuditContext(request),
    });
    return NextResponse.json(result, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      projectId,
      operation: "resolve repository context",
    });
  }
}
