import { afterEach, describe, expect, it, vi } from "vitest";

const { checkDatabaseConnectionMock } = vi.hoisted(() => ({
  checkDatabaseConnectionMock: vi.fn<() => Promise<boolean>>(),
}));

vi.mock("@/server/db", () => ({
  checkDatabaseConnection: checkDatabaseConnectionMock,
}));

import { GET } from "@/app/api/health/route";
import { getEnvironmentReadiness } from "@/lib/env";

function stubAllEnvBlank(): void {
  const keys = [
    "NODE_ENV",
    "APP_URL",
    "NEXT_PUBLIC_APP_URL",
    "DATABASE_URL",
    "DATABASE_URL_UNPOOLED",
    "BETTER_AUTH_SECRET",
    "BETTER_AUTH_URL",
    "TOKEN_ENCRYPTION_KEY",
    "GEMINI_API_KEY",
    "GITHUB_APP_CLIENT_ID",
    "GITHUB_APP_CLIENT_SECRET",
    "UPSTASH_REDIS_REST_URL",
    "UPSTASH_REDIS_REST_TOKEN",
    "EMAIL_PROVIDER",
    "EMAIL_FROM",
    "RESEND_API_KEY",
    "EMAIL_WEBHOOK_URL",
    "EMAIL_WEBHOOK_SECRET",
    "DOCKER_VITEST_DEPS_VOLUME",
    "DOCKER_WORKER_URL",
    "DOCKER_WORKER_AUTH_SECRET",
  ];
  for (const key of keys) {
    vi.stubEnv(key, "");
  }
}

describe("Health endpoint and readiness truthfulness", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("distinguishes implemented, configured, not_probed external services, and production blockers", async () => {
    stubAllEnvBlank();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_URL", "https://forgepilot.example.test");
    vi.stubEnv("DATABASE_URL", "postgres://user:pass@ep.example.test/db");
    vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://user:pass@ep.example.test/db");
    vi.stubEnv("BETTER_AUTH_SECRET", "0123456789abcdef0123456789abcdef");
    vi.stubEnv("BETTER_AUTH_URL", "https://forgepilot.example.test");
    vi.stubEnv(
      "TOKEN_ENCRYPTION_KEY",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    vi.stubEnv("GEMINI_API_KEY", "AIza-fake-test-key");
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "Iv1.testclientid");
    vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "test-github-client-secret");

    checkDatabaseConnectionMock.mockResolvedValue(true);

    const response = await GET();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      phase: number;
      database: { connected: boolean };
      readiness: ReturnType<typeof getEnvironmentReadiness>;
    };

    expect(body.status).toBe("ok");
    expect(body.phase).toBe(6);
    expect(body.database.connected).toBe(true);
    expect(body.readiness.runtime.emailVerificationRequired).toBe(true);
    expect(body.readiness.runtime.distributedRateLimiterConfigured).toBe(false);

    // Probed PostgreSQL reports connected: true; unprobed external services must never claim connected: true
    const dbSubsystem = body.readiness.subsystems.find((s) => s.id === "database");
    const aiSubsystem = body.readiness.subsystems.find((s) => s.id === "ai");
    const githubSubsystem = body.readiness.subsystems.find((s) => s.id === "github");
    const rateLimitSubsystem = body.readiness.subsystems.find((s) => s.id === "rate_limiting");
    const authSubsystem = body.readiness.subsystems.find((s) => s.id === "auth");

    expect(dbSubsystem).toMatchObject({
      implemented: true,
      configured: true,
      connected: true,
      connectionStatus: "connected",
      productionRequirementMet: true,
    });
    expect(aiSubsystem).toMatchObject({
      implemented: true,
      configured: true,
      connected: null,
      connectionStatus: "not_probed",
      productionRequirementMet: true,
    });
    expect(githubSubsystem).toMatchObject({
      implemented: true,
      configured: true,
      connected: null,
      connectionStatus: "not_probed",
    });
    expect(rateLimitSubsystem).toMatchObject({
      implemented: true,
      configured: false,
      connected: null,
      connectionStatus: "not_configured",
      productionRequirementMet: false,
    });
    expect(authSubsystem).toMatchObject({
      implemented: true,
      configured: true,
      connected: null,
      connectionStatus: "not_probed",
      productionRequirementMet: false,
    });

    // Production readiness stays false because Redis, real email, and Docker worker/volume are missing
    expect(body.readiness.productionReady).toBe(false);
    expect((body.readiness.productionBlockers ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it("reports degraded status and disconnected DB when Neon ping fails", async () => {
    stubAllEnvBlank();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_URL", "https://forgepilot.example.test");
    vi.stubEnv("DATABASE_URL", "postgres://user:pass@ep.example.test/db");
    vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://user:pass@ep.example.test/db");
    vi.stubEnv("BETTER_AUTH_SECRET", "0123456789abcdef0123456789abcdef");
    vi.stubEnv("BETTER_AUTH_URL", "https://forgepilot.example.test");
    vi.stubEnv(
      "TOKEN_ENCRYPTION_KEY",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    vi.stubEnv("GEMINI_API_KEY", "AIza-fake-test-key");
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "Iv1.testclientid");
    vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "test-github-client-secret");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.example.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "upstash-token");
    vi.stubEnv("EMAIL_PROVIDER", "resend");
    vi.stubEnv("EMAIL_FROM", "noreply@forgepilot.example.test");
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("DOCKER_WORKER_URL", "https://worker.internal.example.test");
    vi.stubEnv("DOCKER_WORKER_AUTH_SECRET", "worker-secret-min-length");

    checkDatabaseConnectionMock.mockResolvedValue(false);

    const response = await GET();
    const body = (await response.json()) as {
      status: string;
      database: { connected: boolean };
      readiness: ReturnType<typeof getEnvironmentReadiness>;
    };

    expect(response.status).toBe(200);
    expect(body.status).toBe("degraded");
    expect(body.database.connected).toBe(false);
    expect(body.readiness.productionReady).toBe(false);
    expect(body.readiness.productionBlockers).toContain(
      "Neon PostgreSQL connectivity check failed.",
    );

    const dbSubsystem = body.readiness.subsystems.find((s) => s.id === "database");
    expect(dbSubsystem?.connectionStatus).toBe("disconnected");
  });

  it("skips checkDatabaseConnection and reports not_configured when database env vars are absent", async () => {
    stubAllEnvBlank();
    vi.stubEnv("NODE_ENV", "development");

    const response = await GET();
    const body = (await response.json()) as {
      status: string;
      database: { connected: boolean };
      readiness: ReturnType<typeof getEnvironmentReadiness>;
    };

    expect(checkDatabaseConnectionMock).not.toHaveBeenCalled();
    expect(body.status).toBe("degraded");
    expect(body.database.connected).toBe(false);
    const dbSubsystem = body.readiness.subsystems.find((s) => s.id === "database");
    expect(dbSubsystem).toMatchObject({
      implemented: true,
      configured: false,
      connected: false,
      connectionStatus: "not_configured",
    });
  });

  it("never reports productionReady=true when external dependencies remain not_probed despite all credentials existing", async () => {
    stubAllEnvBlank();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_URL", "https://forgepilot.example.test");
    vi.stubEnv("DATABASE_URL", "postgres://user:pass@ep.example.test/db");
    vi.stubEnv("DATABASE_URL_UNPOOLED", "postgres://user:pass@ep.example.test/db");
    vi.stubEnv("BETTER_AUTH_SECRET", "0123456789abcdef0123456789abcdef");
    vi.stubEnv("BETTER_AUTH_URL", "https://forgepilot.example.test");
    vi.stubEnv(
      "TOKEN_ENCRYPTION_KEY",
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    );
    vi.stubEnv("GEMINI_API_KEY", "AIza-fake-test-key");
    vi.stubEnv("GITHUB_APP_CLIENT_ID", "Iv1.testclientid");
    vi.stubEnv("GITHUB_APP_CLIENT_SECRET", "test-github-client-secret");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.example.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "upstash-token");
    vi.stubEnv("EMAIL_PROVIDER", "resend");
    vi.stubEnv("EMAIL_FROM", "noreply@forgepilot.example.test");
    vi.stubEnv("RESEND_API_KEY", "re_test_key");
    vi.stubEnv("DOCKER_WORKER_URL", "https://worker.internal.example.test");
    vi.stubEnv("DOCKER_WORKER_AUTH_SECRET", "worker-secret-min-length");

    checkDatabaseConnectionMock.mockResolvedValue(true);

    const response = await GET();
    const body = (await response.json()) as {
      status: string;
      readiness: ReturnType<typeof getEnvironmentReadiness>;
    };

    expect(response.status).toBe(200);
    expect(body.status).toBe("ok");
    expect(body.readiness.configurationReady).toBe(true);
    expect(body.readiness.liveDependenciesVerified).toBe(false);
    expect(body.readiness.productionReady).toBe(false);
    expect(body.readiness.unverifiedDependencies).toEqual([
      "email_delivery",
      "rate_limiting_redis",
      "ai_gemini",
      "github_api",
      "docker_sandbox_worker",
    ]);
    expect(body.readiness.productionBlockers?.[0]).toContain("not_probed/unverified");

    // Every unprobed external service retains connected: null and connectionStatus: "not_probed"
    for (const id of ["auth", "ai", "github", "rate_limiting"] as const) {
      const subsystem = body.readiness.subsystems.find((s) => s.id === id);
      expect(subsystem?.configured).toBe(true);
      expect(subsystem?.connected).toBeNull();
      expect(subsystem?.connectionStatus).toBe("not_probed");
    }
  });
});
