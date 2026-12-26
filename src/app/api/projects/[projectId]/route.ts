import { NextResponse } from "next/server";
import { createLogger } from "@/lib/logger";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import { projectIdParamSchema, updateProjectSchema } from "@/server/projects/schemas";
import {
  deleteUserProject,
  getUserProjectById,
  updateUserProject,
} from "@/server/projects/service";

export const dynamic = "force-dynamic";

const logger = createLogger("api.projects.detail");

interface RouteContext {
  params: Promise<{ projectId: string }>;
}

function parseProjectId(rawId: string): string | null {
  const parsed = projectIdParamSchema.safeParse(rawId);
  return parsed.success ? parsed.data : null;
}

/**
 * Retrieves a specific project if owned by the authenticated user.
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
    const project = await getUserProjectById(session.user.id, projectId);
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return NextResponse.json(
      { project },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logger.error("Failed to fetch project", { error, projectId, userId: session.user.id });
    return NextResponse.json(
      { error: "Failed to load project" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

/**
 * Updates a specific project if owned by the authenticated user.
 */
export async function PATCH(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { projectId: rawId } = await context.params;
  const projectId = parseProjectId(rawId);
  if (!projectId) {
    return NextResponse.json({ error: "Invalid project ID" }, { status: 400 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }

  const parsed = updateProjectSchema.safeParse(body);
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

  try {
    const project = await updateUserProject(
      session.user.id,
      projectId,
      parsed.data,
      extractRequestAuditContext(request),
    );
    if (!project) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return NextResponse.json(
      { project },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logger.error("Failed to update project", { error, projectId, userId: session.user.id });
    return NextResponse.json(
      { error: "Failed to update project" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

/**
 * Deletes a specific project if owned by the authenticated user.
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
    const deleted = await deleteUserProject(
      session.user.id,
      projectId,
      extractRequestAuditContext(request),
    );
    if (!deleted) {
      return NextResponse.json({ error: "Project not found" }, { status: 404 });
    }
    return NextResponse.json(
      { deleted: true, projectId: deleted.id },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logger.error("Failed to delete project", { error, projectId, userId: session.user.id });
    return NextResponse.json(
      { error: "Failed to delete project" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
