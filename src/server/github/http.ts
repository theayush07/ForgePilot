import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { createLogger } from "@/lib/logger";
import { GitHubAuthError } from "@/server/github/auth-service";
import { GitHubApiError } from "@/server/github/client";
import { GitHubContextSecurityError } from "@/server/github/context-selector";
import { GitHubPullRequestError } from "@/server/github/pr-service";
import { GitHubPublishError } from "@/server/github/publish-service";
import { GitHubRepoServiceError } from "@/server/github/repo-service";

const logger = createLogger("api.github");

/**
 * Maps D1/D2 GitHub auth, REST API, repo service, and Zod errors to sanitized HTTP responses.
 */
export function handleGitHubRouteError(
  error: unknown,
  context: { userId: string; operation: string; projectId?: string },
): NextResponse {
  const headers: Record<string, string> = { "Cache-Control": "no-store" };

  if (error instanceof ZodError) {
    return NextResponse.json(
      {
        error: "Validation failed",
        issues: error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      { status: 400, headers },
    );
  }

  if (error instanceof GitHubAuthError) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.statusCode, headers },
    );
  }

  if (error instanceof GitHubRepoServiceError) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.statusCode, headers },
    );
  }

  if (error instanceof GitHubContextSecurityError) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.statusCode, headers },
    );
  }

  if (error instanceof GitHubPublishError) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.statusCode, headers },
    );
  }

  if (error instanceof GitHubPullRequestError) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: error.statusCode, headers },
    );
  }

  if (error instanceof GitHubApiError) {
    if (error.retryAfterSeconds !== null) {
      headers["Retry-After"] = String(error.retryAfterSeconds);
    }
    return NextResponse.json(
      {
        error: error.message,
        code: error.code,
        rateLimit: {
          remaining: error.rateLimitRemaining,
          resetAt: error.rateLimitResetAt,
        },
      },
      { status: error.statusCode, headers },
    );
  }

  logger.error(`Unexpected failure during ${context.operation}`, {
    userId: context.userId,
    projectId: context.projectId,
    error,
  });

  return NextResponse.json({ error: `Failed to ${context.operation}.` }, { status: 500, headers });
}
