import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getGitHubAppConfig } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import {
  completeGitHubOAuthCallback,
  GITHUB_OAUTH_COOKIE_NAME,
  GitHubAuthError,
} from "@/server/github/auth-service";

export const dynamic = "force-dynamic";

const logger = createLogger("api.integrations.github.callback");

function readOAuthCookieFromRequest(
  request: Request,
  cookieStore?: Awaited<ReturnType<typeof cookies>>,
): string | undefined {
  const fromStore = cookieStore?.get(GITHUB_OAUTH_COOKIE_NAME)?.value;
  if (fromStore) {
    return fromStore;
  }
  const cookieHeader = request.headers.get("cookie");
  if (!cookieHeader) {
    return undefined;
  }
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === GITHUB_OAUTH_COOKIE_NAME) {
      return decodeURIComponent(rest.join("="));
    }
  }
  return undefined;
}

/**
 * Completes the single-use GitHub App OAuth callback bound to the authenticated session user.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const url = new URL(request.url);
  let cookieStore: Awaited<ReturnType<typeof cookies>> | undefined;
  try {
    cookieStore = await cookies();
  } catch {
    cookieStore = undefined;
  }
  const cookieToken = readOAuthCookieFromRequest(request, cookieStore);
  const cfg = getGitHubAppConfig();

  try {
    const completed = await completeGitHubOAuthCallback({
      userId: session.user.id,
      code: url.searchParams.get("code"),
      state: url.searchParams.get("state"),
      error: url.searchParams.get("error"),
      errorDescription: url.searchParams.get("error_description"),
      cookieToken,
      auditContext: extractRequestAuditContext(request),
    });

    const redirectBase = cfg.appUrl ?? url.origin;
    const expectedOrigin = new URL(redirectBase).origin;
    const destination = new URL(completed.returnTo, redirectBase);
    if (destination.origin !== expectedOrigin) {
      throw new GitHubAuthError(
        "GITHUB_OAUTH_STATE_INVALID",
        "Refused unsafe post-authentication redirect destination.",
        400,
      );
    }
    destination.searchParams.set("github", "connected");

    const response = NextResponse.redirect(destination, { status: 302 });
    response.headers.set("Cache-Control", "no-store");
    response.cookies.delete({
      name: GITHUB_OAUTH_COOKIE_NAME,
      path: "/api/integrations/github/callback",
    });
    return response;
  } catch (error) {
    if (error instanceof GitHubAuthError) {
      const response = NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.statusCode, headers: { "Cache-Control": "no-store" } },
      );
      response.cookies.delete({
        name: GITHUB_OAUTH_COOKIE_NAME,
        path: "/api/integrations/github/callback",
      });
      return response;
    }

    logger.error("Unexpected error in GitHub OAuth callback", { userId: session.user.id, error });
    return NextResponse.json(
      { error: "Failed to complete GitHub OAuth callback." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
