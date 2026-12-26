import { NextResponse } from "next/server";
import { createLogger } from "@/lib/logger";
import { requireApiSession } from "@/server/auth/session";
import { GitHubAuthError, initiateGitHubOAuth } from "@/server/github/auth-service";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

const logger = createLogger("api.integrations.github.connect");

/**
 * Initiates CSRF + PKCE GitHub App web authorization for the authenticated ForgePilot user.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const rateLimit = await checkUserRateLimit(session.user.id, "github_oauth_connect");
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: rateLimit.unavailable
          ? "Distributed rate limiter is unavailable. Please retry shortly."
          : "Too many GitHub connection attempts. Please wait before retrying.",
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
  const returnTo = url.searchParams.get("returnTo");

  try {
    const initiated = await initiateGitHubOAuth({
      userId: session.user.id,
      returnTo,
    });

    const response = NextResponse.redirect(initiated.authorizeUrl, { status: 302 });
    response.headers.set("Cache-Control", "no-store");
    response.cookies.set(initiated.cookieName, initiated.cookieValue, {
      httpOnly: true,
      sameSite: "lax",
      secure: initiated.secureCookie,
      path: "/api/integrations/github/callback",
      maxAge: initiated.maxAgeSeconds,
    });
    return response;
  } catch (error) {
    if (error instanceof GitHubAuthError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode, headers: { "Cache-Control": "no-store" } },
      );
    }
    logger.error("Failed to initiate GitHub OAuth flow", { userId: session.user.id, error });
    return NextResponse.json(
      { error: "Failed to initiate GitHub OAuth flow." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
