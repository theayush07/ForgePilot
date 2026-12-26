import { NextResponse } from "next/server";
import { getSanitizedGitHubConfigStatus } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import { disconnectGitHubConnection, GitHubAuthError } from "@/server/github/auth-service";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

const logger = createLogger("api.integrations.github.disconnect");

/**
 * Revokes the authenticated user's GitHub App token and wipes persisted encrypted credentials.
 */
export async function DELETE(request: Request): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const rateLimit = await checkUserRateLimit(session.user.id, "github_oauth_disconnect");
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: rateLimit.unavailable
          ? "Distributed rate limiter is unavailable. Please retry shortly."
          : "Too many disconnect requests. Please wait before retrying.",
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

  try {
    const result = await disconnectGitHubConnection({
      userId: session.user.id,
      auditContext: extractRequestAuditContext(request),
    });

    return NextResponse.json(
      {
        disconnected: result.disconnected,
        alreadyDisconnected: result.alreadyDisconnected,
        configuration: getSanitizedGitHubConfigStatus(),
        connection: result.status,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof GitHubAuthError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode, headers: { "Cache-Control": "no-store" } },
      );
    }
    logger.error("Failed to disconnect GitHub connection", { userId: session.user.id, error });
    return NextResponse.json(
      { error: "Failed to disconnect GitHub integration." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
