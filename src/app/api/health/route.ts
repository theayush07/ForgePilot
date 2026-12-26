import { NextResponse } from "next/server";
import { getEnvironmentReadiness } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import { checkDatabaseConnection } from "@/server/db";
import type { BuildPhaseNumber, SystemHealthResponse } from "@/types/platform";

export const dynamic = "force-dynamic";

const logger = createLogger("api.health");

export interface SystemHealthErrorResponse {
  status: "error";
  app: "forgepilot";
  phase: BuildPhaseNumber;
  timestamp: string;
  message: string;
}

/**
 * Reports live server liveness, Neon PostgreSQL connectivity, and sanitized subsystem readiness.
 */
export async function GET(): Promise<
  NextResponse<SystemHealthResponse | SystemHealthErrorResponse>
> {
  try {
    const initialReadiness = getEnvironmentReadiness();
    const databaseSubsystem = initialReadiness.subsystems.find((item) => item.id === "database");
    const dbConnected = databaseSubsystem?.configured ? await checkDatabaseConnection() : false;
    const readiness = getEnvironmentReadiness({ databaseConnected: dbConnected });

    const payload: SystemHealthResponse = {
      status: dbConnected ? "ok" : "degraded",
      app: "forgepilot",
      version: "0.1.0",
      phase: readiness.currentPhase,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      database: {
        connected: dbConnected,
      },
      readiness,
    };

    logger.debug("Health check served", {
      currentPhase: payload.phase,
      uptimeSeconds: payload.uptimeSeconds,
      dbConnected,
      productionReady: readiness.productionReady,
    });

    return NextResponse.json(payload, {
      status: 200,
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    logger.error("Health check failed", { error });
    return NextResponse.json(
      {
        status: "error",
        app: "forgepilot",
        phase: 6,
        timestamp: new Date().toISOString(),
        message: "Health check failed",
      },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
