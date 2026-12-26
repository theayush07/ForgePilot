import { NextResponse } from "next/server";
import { createLogger } from "@/lib/logger";
import { createRunRequestSchema } from "@/server/agents/agent-schemas";
import { CoordinatorAgent } from "@/server/agents/coordinator";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import { verifyPinnedRepositoryRunContext } from "@/server/github/context-selector";
import { handleGitHubRouteError } from "@/server/github/http";
import { projectIdParamSchema } from "@/server/projects/schemas";
import { getUserProjectById } from "@/server/projects/service";
import {
  buildRateLimitExceededResponse,
  buildRateLimitHeaders,
  handleOrchestrationRouteError,
} from "@/server/runs/http";
import { getRunDetailsById, listProjectRuns } from "@/server/runs/service";
import { MAX_RUN_REQUEST_BYTES } from "@/server/security/prompt-guard";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

const logger = createLogger("api.project.runs");

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

function parseProjectId(rawId: string): string | null {
  const parsed = projectIdParamSchema.safeParse(rawId);
  return parsed.success ? parsed.data : null;
}

/**
 * Lists previous orchestration runs for an authenticated user's project.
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
    const runs = await listProjectRuns(session.user.id, projectId);
    if (!runs) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }

    return NextResponse.json({ runs }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.error("Failed to list project runs", { error, projectId, userId: session.user.id });
    return NextResponse.json(
      { error: "Failed to load orchestration runs" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

/**
 * Creates and executes a Phase 3 Planner -> Architect orchestration run for a project.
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

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader);
    if (Number.isFinite(declaredBytes) && declaredBytes > MAX_RUN_REQUEST_BYTES) {
      return NextResponse.json(
        { error: `Request payload exceeds ${MAX_RUN_REQUEST_BYTES} byte limit.` },
        { status: 413 },
      );
    }
  }

  let rawBodyText: string;
  try {
    rawBodyText = await request.text();
  } catch {
    return NextResponse.json({ error: "Unable to read request body" }, { status: 400 });
  }

  if (Buffer.byteLength(rawBodyText, "utf8") > MAX_RUN_REQUEST_BYTES) {
    return NextResponse.json(
      { error: `Request payload exceeds ${MAX_RUN_REQUEST_BYTES} byte limit.` },
      { status: 413 },
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBodyText);
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }

  const parsed = createRunRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Validation failed",
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      { status: 400 },
    );
  }

  // Verify ownership prior to rate-limit and provider invocation
  const project = await getUserProjectById(session.user.id, projectId);
  if (!project) {
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  }

  let effectiveSourceFiles = parsed.data.sourceFiles;
  let effectiveRepositoryContext = parsed.data.repositoryContext;

  if (parsed.data.repositoryContext) {
    try {
      const verified = await verifyPinnedRepositoryRunContext({
        userId: session.user.id,
        projectId,
        repositoryContext: parsed.data.repositoryContext,
        clientSourceFiles: parsed.data.sourceFiles,
      });
      effectiveSourceFiles = verified.sourceFiles;
      effectiveRepositoryContext = verified.repositoryContext;
    } catch (error) {
      return handleGitHubRouteError(error, {
        userId: session.user.id,
        projectId,
        operation: "verify pinned repository context",
      });
    }
  }

  const rateLimit = await checkUserRateLimit(session.user.id, "project_runs");
  const rateLimitHeaders = buildRateLimitHeaders(rateLimit);

  if (!rateLimit.allowed) {
    return buildRateLimitExceededResponse(
      rateLimit,
      rateLimitHeaders,
      "Rate limit exceeded for AI orchestration runs. Please wait before retrying.",
    );
  }

  try {
    const coordinator = new CoordinatorAgent();
    const result = await coordinator.orchestrate({
      userId: session.user.id,
      projectId,
      prompt: parsed.data.prompt,
      model: parsed.data.model,
      sourceFiles: effectiveSourceFiles,
      repositoryContext: effectiveRepositoryContext,
      auditContext: extractRequestAuditContext(request),
    });

    const persistedRun = await getRunDetailsById(session.user.id, result.runId);

    return NextResponse.json(
      {
        run: persistedRun,
        orchestration: result,
      },
      { status: 201, headers: rateLimitHeaders },
    );
  } catch (error) {
    const handled = await handleOrchestrationRouteError(error, session.user.id, rateLimitHeaders);
    if (handled) {
      return handled;
    }

    logger.error("Unexpected failure creating AI orchestration run", {
      error,
      projectId,
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Failed to execute orchestration run" },
      { status: 500, headers: rateLimitHeaders },
    );
  }
}
