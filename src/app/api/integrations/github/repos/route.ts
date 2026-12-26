import { NextResponse } from "next/server";
import { requireApiSession } from "@/server/auth/session";
import { handleGitHubRouteError } from "@/server/github/http";
import {
  discoverUserGitHubRepositories,
  listUserConnectedRepositories,
  repoDiscoveryQuerySchema,
} from "@/server/github/repo-service";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

/**
 * Lists GitHub repositories accessible via the authenticated user's connected GitHub account.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const rateLimit = await checkUserRateLimit(session.user.id, "github_repo_discovery");
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: rateLimit.unavailable
          ? "Distributed rate limiter is unavailable. Please retry shortly."
          : "Too many repository discovery requests. Please wait before retrying.",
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
  const parsedQuery = repoDiscoveryQuerySchema.safeParse({
    page: url.searchParams.get("page") ?? undefined,
    perPage: url.searchParams.get("perPage") ?? undefined,
    query: url.searchParams.get("q") ?? url.searchParams.get("query") ?? undefined,
  });

  if (!parsedQuery.success) {
    return handleGitHubRouteError(parsedQuery.error, {
      userId: session.user.id,
      operation: "validate repository discovery parameters",
    });
  }

  try {
    const [discovery, connectedRepositories] = await Promise.all([
      discoverUserGitHubRepositories({
        userId: session.user.id,
        page: parsedQuery.data.page,
        perPage: parsedQuery.data.perPage,
        query: parsedQuery.data.query,
      }),
      listUserConnectedRepositories(session.user.id),
    ]);

    return NextResponse.json(
      {
        repositories: discovery.repositories,
        connectedRepositories,
        pagination: discovery.pagination,
        rateLimit: discovery.rateLimit,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      operation: "discover GitHub repositories",
    });
  }
}
