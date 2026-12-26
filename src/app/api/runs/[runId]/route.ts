import { NextResponse } from "next/server";
import { z } from "zod";
import { createLogger } from "@/lib/logger";
import { requireApiSession } from "@/server/auth/session";
import { getRunDetailsById } from "@/server/runs/service";

export const dynamic = "force-dynamic";

const logger = createLogger("api.runs.detail");

const runIdSchema = z.string().uuid("Invalid run ID format");

interface RouteContext {
  params: Promise<{ runId: string }>;
}

/**
 * Returns persisted run details, tasks, and handoff messages for the authenticated owner.
 */
export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { runId: rawId } = await context.params;
  const parsedId = runIdSchema.safeParse(rawId);
  if (!parsedId.success) {
    return NextResponse.json({ error: "Invalid run ID" }, { status: 400 });
  }

  try {
    const run = await getRunDetailsById(session.user.id, parsedId.data);
    if (!run) {
      return NextResponse.json({ error: "Run not found" }, { status: 404 });
    }

    return NextResponse.json({ run }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    logger.error("Failed to fetch run details", {
      error,
      runId: parsedId.data,
      userId: session.user.id,
    });
    return NextResponse.json(
      { error: "Failed to load run details" },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
