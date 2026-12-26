import { NextResponse } from "next/server";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import { handleGitHubRouteError } from "@/server/github/http";
import {
  getProjectConnectedRepository,
  linkProjectGitHubRepository,
  linkProjectRepositorySchema,
  unlinkProjectGitHubRepository,
} from "@/server/github/repo-service";
import { projectIdParamSchema } from "@/server/projects/schemas";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

function parseProjectId(rawId: string): string | null {
  const parsed = projectIdParamSchema.safeParse(rawId);
  return parsed.success ? parsed.data : null;
}

/**
 * Returns the linked GitHub repository metadata for a user-owned project.
 */
export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { projectId: rawId } = await context.params;
  const projectId = parseProjectId(rawId);
  if (!projectId) {
    return NextResponse.json({ error: "Invalid project ID" }, { status: 400 });
  }

  try {
    const repository = await getProjectConnectedRepository(session.user.id, projectId);
    return NextResponse.json(
      { repository },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      projectId,
      operation: "load linked repository",
    });
  }
}

/**
 * Validates ownership and binds a discovered GitHub repository + default branch to the project.
 */
export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { projectId: rawId } = await context.params;
  const projectId = parseProjectId(rawId);
  if (!projectId) {
    return NextResponse.json({ error: "Invalid project ID" }, { status: 400 });
  }

  const rateLimit = await checkUserRateLimit(session.user.id, "github_repo_link");
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: rateLimit.unavailable
          ? "Distributed rate limiter is unavailable. Please retry shortly."
          : "Too many repository link requests. Please wait before retrying.",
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

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }

  const parsed = linkProjectRepositorySchema.safeParse(body);
  if (!parsed.success) {
    return handleGitHubRouteError(parsed.error, {
      userId: session.user.id,
      projectId,
      operation: "validate repository link payload",
    });
  }

  try {
    const repository = await linkProjectGitHubRepository({
      userId: session.user.id,
      projectId,
      input: parsed.data,
      auditContext: extractRequestAuditContext(request),
    });
    return NextResponse.json(
      { repository },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      projectId,
      operation: "link GitHub repository",
    });
  }
}

/**
 * Unlinks the active GitHub repository from a user-owned project.
 */
export async function DELETE(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { projectId: rawId } = await context.params;
  const projectId = parseProjectId(rawId);
  if (!projectId) {
    return NextResponse.json({ error: "Invalid project ID" }, { status: 400 });
  }

  try {
    const result = await unlinkProjectGitHubRepository({
      userId: session.user.id,
      projectId,
      auditContext: extractRequestAuditContext(request),
    });
    return NextResponse.json(result, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return handleGitHubRouteError(error, {
      userId: session.user.id,
      projectId,
      operation: "unlink GitHub repository",
    });
  }
}
