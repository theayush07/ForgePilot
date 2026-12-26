import { NextResponse } from "next/server";
import { requireApiSession } from "@/server/auth/session";
import { browseProjectGitHubTree, treeBrowseQuerySchema } from "@/server/github/context-selector";
import { handleGitHubRouteError } from "@/server/github/http";
import { projectIdParamSchema } from "@/server/projects/schemas";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

/**
 * Browses a project's linked GitHub repository tree pinned to the branch head commit SHA.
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

  const rateLimit = await checkUserRateLimit(session.user.id, "github_tree_browse");
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: rateLimit.unavailable
          ? "Distributed rate limiter is unavailable. Please retry shortly."
          : "Too many repository tree requests. Please wait before retrying.",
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
  const parsedQuery = treeBrowseQuerySchema.safeParse({
    branch: url.searchParams.get("branch") ?? undefined,
    path: url.searchParams.get("path") ?? undefined,
    page: url.searchParams.get("page") ?? undefined,
    perPage: url.searchParams.get("perPage") ?? undefined,
    prompt: url.searchParams.get("prompt") ?? undefined,
  });

  if (!parsedQuery.success) {
    return handleGitHubRouteError(parsedQuery.error, {
      userId: session.user.id,
      projectId,
      operation: "validate repository tree parameters",
    });
  }

  try {
    const result = await browseProjectGitHubTree({
      userId: session.user.id,
      projectId,
      ...parsedQuery.data,
    });
    return NextResponse.json(result, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      projectId,
      operation: "browse repository tree",
    });
  }
}
