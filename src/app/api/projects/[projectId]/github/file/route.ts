import { NextResponse } from "next/server";
import { requireApiSession } from "@/server/auth/session";
import {
  fetchSafeProjectGitHubFile,
  singleFileFetchQuerySchema,
} from "@/server/github/context-selector";
import { handleGitHubRouteError } from "@/server/github/http";
import { projectIdParamSchema } from "@/server/projects/schemas";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

/**
 * Safely fetches a single UTF-8 source file from a project's linked GitHub repository,
 * rejecting symlinks, submodules, binaries, oversized files, and credential files.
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

  const rateLimit = await checkUserRateLimit(session.user.id, "github_file_fetch");
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: rateLimit.unavailable
          ? "Distributed rate limiter is unavailable. Please retry shortly."
          : "Too many file preview requests. Please wait before retrying.",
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
  const parsedQuery = singleFileFetchQuerySchema.safeParse({
    path: url.searchParams.get("path") ?? "",
    ref: url.searchParams.get("ref") ?? undefined,
  });

  if (!parsedQuery.success) {
    return handleGitHubRouteError(parsedQuery.error, {
      userId: session.user.id,
      projectId,
      operation: "validate repository file query",
    });
  }

  try {
    const result = await fetchSafeProjectGitHubFile({
      userId: session.user.id,
      projectId,
      path: parsedQuery.data.path,
      ref: parsedQuery.data.ref,
    });
    return NextResponse.json(result, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      projectId,
      operation: "fetch repository file",
    });
  }
}
