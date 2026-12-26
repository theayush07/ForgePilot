import { NextResponse } from "next/server";
import { requireApiSession } from "@/server/auth/session";
import { handleGitHubRouteError } from "@/server/github/http";
import { branchListQuerySchema, listProjectGitHubBranches } from "@/server/github/repo-service";
import { projectIdParamSchema } from "@/server/projects/schemas";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

/**
 * Lists paginated branches for the GitHub repository linked to an owned project.
 */
export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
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

  const rateLimit = await checkUserRateLimit(session.user.id, "github_branch_discovery");
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: rateLimit.unavailable
          ? "Distributed rate limiter is unavailable. Please retry shortly."
          : "Too many branch discovery requests. Please wait before retrying.",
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

  const url = new URL(request.url);
  const parsedQuery = branchListQuerySchema.safeParse({
    page: url.searchParams.get("page") ?? undefined,
    perPage: url.searchParams.get("perPage") ?? undefined,
  });
  if (!parsedQuery.success) {
    return handleGitHubRouteError(parsedQuery.error, {
      userId: session.user.id,
      projectId,
      operation: "validate branch pagination parameters",
    });
  }

  try {
    const result = await listProjectGitHubBranches({
      userId: session.user.id,
      projectId,
      page: parsedQuery.data.page,
      perPage: parsedQuery.data.perPage,
    });
    return NextResponse.json(result, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      projectId,
      operation: "list repository branches",
    });
  }
}
