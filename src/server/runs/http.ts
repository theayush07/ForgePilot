import { NextResponse } from "next/server";
import {
  OrchestrationExecutionError,
  ProjectNotFoundError,
  RunNotFoundError,
  RunNotRetryableError,
} from "@/server/agents/coordinator";
import { ProviderNotConfiguredError } from "@/server/ai/types";
import { getRunDetailsById } from "@/server/runs/service";
import type { RateLimitDecision } from "@/server/security/rate-limiter";

export function buildRateLimitHeaders(rateLimit: RateLimitDecision): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "X-RateLimit-Limit": String(rateLimit.limit),
    "X-RateLimit-Remaining": String(rateLimit.remaining),
    "X-RateLimit-Reset": rateLimit.resetAt.toISOString(),
  };
}

export function buildRateLimitExceededResponse(
  rateLimit: RateLimitDecision,
  headers: Record<string, string>,
  message: string,
): NextResponse {
  if (rateLimit.unavailable) {
    return NextResponse.json(
      {
        error:
          "Distributed rate limiting protection is temporarily unavailable; request rejected fail-closed.",
        code: "RATE_LIMITER_UNAVAILABLE",
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      },
      {
        status: 503,
        headers: {
          ...headers,
          "Retry-After": String(rateLimit.retryAfterSeconds),
        },
      },
    );
  }

  return NextResponse.json(
    {
      error: message,
      code: "RATE_LIMIT_EXCEEDED",
      retryAfterSeconds: rateLimit.retryAfterSeconds,
    },
    {
      status: 429,
      headers: {
        ...headers,
        "Retry-After": String(rateLimit.retryAfterSeconds),
      },
    },
  );
}

export async function handleOrchestrationRouteError(
  error: unknown,
  userId: string,
  headers: Record<string, string>,
): Promise<NextResponse | null> {
  if (error instanceof RunNotFoundError) {
    return NextResponse.json({ error: "Run not found" }, { status: 404, headers });
  }

  if (error instanceof ProjectNotFoundError) {
    return NextResponse.json({ error: "Project not found" }, { status: 404, headers });
  }

  if (error instanceof RunNotRetryableError) {
    return NextResponse.json(
      { error: error.message, code: "RUN_NOT_RETRYABLE" },
      { status: 409, headers },
    );
  }

  if (error instanceof ProviderNotConfiguredError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: 503, headers });
  }

  if (error instanceof OrchestrationExecutionError) {
    const persistedRun = await getRunDetailsById(userId, error.runResult.runId);
    return NextResponse.json(
      {
        error: error.message,
        code: error.code,
        statusCode: error.statusCode,
        ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
        runId: error.runResult.runId,
        run: persistedRun,
      },
      { status: error.statusCode, headers },
    );
  }

  return null;
}
