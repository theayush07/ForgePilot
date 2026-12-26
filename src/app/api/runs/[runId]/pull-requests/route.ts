import { NextResponse } from "next/server";
import { z } from "zod";
import { requireApiSession } from "@/server/auth/session";
import { handleGitHubRouteError } from "@/server/github/http";
import { listRunGitHubPullRequests } from "@/server/github/pr-service";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ runId: string }>;
}

const runIdParamSchema = z.string().uuid("Invalid run ID");

/**
 * Lists Pull Requests associated with a published ForgePilot run for an authenticated owner.
 */
export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { runId: rawId } = await context.params;
  const parsedId = runIdParamSchema.safeParse(rawId);
  if (!parsedId.success) {
    return NextResponse.json(
      { error: "Invalid run ID" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const syncRemote = new URL(request.url).searchParams.get("sync") === "true";

  try {
    const pullRequests = await listRunGitHubPullRequests(session.user.id, parsedId.data, {
      syncRemote,
    });
    if (!pullRequests) {
      return NextResponse.json(
        { error: "Run not found" },
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    }

    return NextResponse.json(
      { pullRequests },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      operation: "list GitHub pull requests",
    });
  }
}
