import { NextResponse } from "next/server";
import { createLogger } from "@/lib/logger";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import { createProjectSchema } from "@/server/projects/schemas";
import {
  createUserProject,
  listUserProjects,
  ProjectConflictError,
} from "@/server/projects/service";

export const dynamic = "force-dynamic";

const logger = createLogger("api.projects");

/**
 * Lists projects belonging to the authenticated user.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  try {
    const projects = await listUserProjects(session.user.id);
    return NextResponse.json(
      { projects },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logger.error("Failed to list user projects", { error, userId: session.user.id });
    return NextResponse.json(
      { error: "Failed to load projects" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

/**
 * Creates a new project owned by the authenticated user.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON request body" }, { status: 400 });
  }

  const parsed = createProjectSchema.safeParse(body);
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
    const project = await createUserProject(
      session.user.id,
      parsed.data,
      extractRequestAuditContext(request),
    );
    return NextResponse.json(
      { project },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    if (error instanceof ProjectConflictError) {
      return NextResponse.json({ error: error.message }, { status: 409 });
    }
    logger.error("Failed to create project", { error, userId: session.user.id });
    return NextResponse.json(
      { error: "Failed to create project" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
