import { NextResponse } from "next/server";
import { getSanitizedGitHubConfigStatus } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import { requireApiSession } from "@/server/auth/session";
import { getSanitizedGitHubConnectionStatus } from "@/server/github/auth-service";

export const dynamic = "force-dynamic";

const logger = createLogger("api.integrations.github.status");

/**
 * Returns non-secret GitHub App configuration and user connection status.
 */
export async function GET(request: Request): Promise<NextResponse> {
  const { session, errorResponse } = await requireApiSession(request);
  if (errorResponse) {
    return errorResponse;
  }

  try {
    const configuration = getSanitizedGitHubConfigStatus();
    const connection = await getSanitizedGitHubConnectionStatus(session.user.id);

    return NextResponse.json(
      { configuration, connection },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    logger.error("Failed to retrieve GitHub integration status", {
      userId: session.user.id,
      error,
    });
    return NextResponse.json(
      { error: "Failed to load GitHub integration status." },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
