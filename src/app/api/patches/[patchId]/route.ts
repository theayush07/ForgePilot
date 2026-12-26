import { NextResponse } from "next/server";
import { z } from "zod";
import { createLogger } from "@/lib/logger";
import { patchApprovalActionSchema } from "@/server/agents/agent-schemas";
import { extractRequestAuditContext } from "@/server/audit";
import { requireApiSession } from "@/server/auth/session";
import {
  approveOrRejectPatch,
  PatchConflictError,
  PatchNotModifiableError,
  PatchValidationError,
} from "@/server/runs/engineering-service";
import { buildRateLimitExceededResponse, buildRateLimitHeaders } from "@/server/runs/http";
import { checkUserRateLimit } from "@/server/security/rate-limiter";

export const dynamic = "force-dynamic";

const logger = createLogger("api.patches.approval");

const patchIdSchema = z.string().uuid("Invalid patch ID format");

interface RouteContext {
  params: Promise<{ patchId: string }>;
}

/**
 * Approves or rejects a stored generated patch proposal in PostgreSQL without modifying files or GitHub.
 */
export async function PATCH(request: Request, context: RouteContext): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  const { patchId: rawId } = await context.params;
  const parsedId = patchIdSchema.safeParse(rawId);
  if (!parsedId.success) {
    return NextResponse.json({ error: "Invalid patch ID" }, { status: 400 });
  }

  const rateLimit = await checkUserRateLimit(session.user.id, "patch_approvals");
  const rateLimitHeaders = buildRateLimitHeaders(rateLimit);
  if (!rateLimit.allowed) {
    return buildRateLimitExceededResponse(
      rateLimit,
      rateLimitHeaders,
      "Rate limit exceeded for patch approval actions.",
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid JSON request body" },
      { status: 400, headers: rateLimitHeaders },
    );
  }

  const parsedBody = patchApprovalActionSchema.safeParse(body);
  if (!parsedBody.success) {
    return NextResponse.json(
      {
        error: "Validation failed",
        issues: parsedBody.error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message,
        })),
      },
      { status: 400, headers: rateLimitHeaders },
    );
  }

  try {
    const updatedPatch = await approveOrRejectPatch({
      patchId: parsedId.data,
      userId: session.user.id,
      action: parsedBody.data.action,
      auditContext: extractRequestAuditContext(request),
    });

    if (!updatedPatch) {
      return NextResponse.json(
        { error: "Patch proposal not found" },
        { status: 404, headers: rateLimitHeaders },
      );
    }

    return NextResponse.json({ patch: updatedPatch }, { status: 200, headers: rateLimitHeaders });
  } catch (error) {
    if (error instanceof PatchNotModifiableError) {
      return NextResponse.json(
        { error: error.message, code: "PATCH_NOT_MODIFIABLE" },
        { status: 409, headers: rateLimitHeaders },
      );
    }

    if (error instanceof PatchConflictError) {
      return NextResponse.json(
        { error: error.message, code: "PATCH_STATE_CONFLICT" },
        { status: 409, headers: rateLimitHeaders },
      );
    }

    if (error instanceof PatchValidationError) {
      return NextResponse.json(
        { error: error.message, code: "PATCH_VALIDATION_FAILED" },
        { status: 422, headers: rateLimitHeaders },
      );
    }

    logger.error("Unexpected failure updating patch approval", {
      error,
      patchId: parsedId.data,
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Failed to update patch approval status" },
      { status: 500, headers: rateLimitHeaders },
    );
  }
}
