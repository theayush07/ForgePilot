import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { calculateEstimatedCost, loadConfiguredPricingTable } from "@/server/ai/pricing";
import { buildRateLimitExceededResponse } from "@/server/runs/http";
import {
  SLIDING_WINDOW_LUA_SCRIPT,
  UpstashRedisRateLimitProvider,
  checkUserRateLimit,
  resetRateLimitBuckets,
} from "@/server/security/rate-limiter";

describe("Rate limiting and configurable AI pricing observability", () => {
  beforeEach(() => {
    resetRateLimitBuckets();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("enforces sliding-window per-user rate limits in memory and resets after window expires", async () => {
    const t0 = 1_700_000_000_000;
    const d1 = await checkUserRateLimit("user-1", "runs", {
      maxRequests: 2,
      windowMs: 10_000,
      nowMs: t0,
    });
    const d2 = await checkUserRateLimit("user-1", "runs", {
      maxRequests: 2,
      windowMs: 10_000,
      nowMs: t0 + 1000,
    });
    const d3 = await checkUserRateLimit("user-1", "runs", {
      maxRequests: 2,
      windowMs: 10_000,
      nowMs: t0 + 2000,
    });

    expect(d1.allowed).toBe(true);
    expect(d1.provider).toBe("memory");
    expect(d1.remaining).toBe(1);
    expect(d2.allowed).toBe(true);
    expect(d2.remaining).toBe(0);
    expect(d3.allowed).toBe(false);
    expect(d3.unavailable).toBeUndefined();
    expect(d3.retryAfterSeconds).toBe(8);

    // Different user stays isolated
    const otherUser = await checkUserRateLimit("user-2", "runs", {
      maxRequests: 2,
      windowMs: 10_000,
      nowMs: t0 + 2000,
    });
    expect(otherUser.allowed).toBe(true);

    // Window expires after 10s
    const afterExpiry = await checkUserRateLimit("user-1", "runs", {
      maxRequests: 2,
      windowMs: 10_000,
      nowMs: t0 + 10_500,
    });
    expect(afterExpiry.allowed).toBe(true);
  });

  it("executes atomic Lua sliding-window checks through the Upstash Redis REST adapter", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: [1, 1, 1_700_000_000_000] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ result: [0, 3, 1_700_000_001_000] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      );

    const provider = new UpstashRedisRateLimitProvider({
      restUrl: "https://redis.example.test/",
      restToken: "super-secret-upstash-token",
      fetchFn: fetchMock,
    });

    const allowedDecision = await checkUserRateLimit("user-redis", "project_runs", {
      maxRequests: 3,
      windowMs: 10_000,
      nowMs: 1_700_000_002_000,
      provider,
    });
    expect(allowedDecision).toMatchObject({
      allowed: true,
      limit: 3,
      remaining: 2,
      retryAfterSeconds: 0,
      provider: "redis",
    });

    const [requestUrl, requestInit] = fetchMock.mock.calls[0]!;
    expect(requestUrl).toBe("https://redis.example.test");
    expect(requestInit?.method).toBe("POST");
    expect(requestInit?.headers).toMatchObject({
      Authorization: "Bearer super-secret-upstash-token",
      "Content-Type": "application/json",
    });
    const payload = JSON.parse(String(requestInit?.body)) as unknown[];
    expect(payload[0]).toBe("EVAL");
    expect(payload[1]).toBe(SLIDING_WINDOW_LUA_SCRIPT);
    expect(payload[2]).toBe(1);
    expect(payload[3]).toBe("forgepilot:rl:project_runs:user-redis");
    expect(payload[4]).toBe(1_700_000_002_000);
    expect(payload[5]).toBe(10_000);
    expect(payload[6]).toBe(3);

    const blockedDecision = await checkUserRateLimit("user-redis", "project_runs", {
      maxRequests: 3,
      windowMs: 10_000,
      nowMs: 1_700_000_005_000,
      provider,
    });
    expect(blockedDecision.allowed).toBe(false);
    expect(blockedDecision.provider).toBe("redis");
    expect(blockedDecision.unavailable).toBeUndefined();
    expect(blockedDecision.retryAfterSeconds).toBe(6);

    const blockedResponse = buildRateLimitExceededResponse(
      blockedDecision,
      {},
      "Too many run creation requests.",
    );
    expect(blockedResponse.status).toBe(429);
    const blockedBody = (await blockedResponse.json()) as { code: string; error: string };
    expect(blockedBody.code).toBe("RATE_LIMIT_EXCEEDED");
  });

  it("fails closed in production when distributed limiter is missing or Redis errors", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");

    const missingConfigDecision = await checkUserRateLimit("prod-user", "github_publish", {
      maxRequests: 5,
      windowMs: 60_000,
      nowMs: 1_700_000_000_000,
    });

    expect(missingConfigDecision.allowed).toBe(false);
    expect(missingConfigDecision.unavailable).toBe(true);
    expect(missingConfigDecision.provider).toBe("unavailable");
    expect(missingConfigDecision.retryAfterSeconds).toBe(60);

    const missingResponse = buildRateLimitExceededResponse(
      missingConfigDecision,
      {},
      "Ignored 429 text",
    );
    expect(missingResponse.status).toBe(503);
    const missingBody = (await missingResponse.json()) as { code: string; error: string };
    expect(missingBody.code).toBe("RATE_LIMITER_UNAVAILABLE");

    // When configured in production but Redis returns HTTP 503 or network error, still fail closed cleanly
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.example.test");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "secret-redis-token-value");
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockRejectedValue(new Error("connect ECONNREFUSED secret-redis-token-value")),
    );

    const unreachableDecision = await checkUserRateLimit("prod-user", "github_publish", {
      maxRequests: 5,
      windowMs: 60_000,
      nowMs: 1_700_000_000_000,
    });

    expect(unreachableDecision.allowed).toBe(false);
    expect(unreachableDecision.unavailable).toBe(true);
    expect(unreachableDecision.provider).toBe("unavailable");
    expect(unreachableDecision.reason ?? "").not.toContain("secret-redis-token-value");

    const unreachableResponse = buildRateLimitExceededResponse(
      unreachableDecision,
      {},
      "Too many requests",
    );
    expect(unreachableResponse.status).toBe(503);
  });

  it("never hardcodes assumed model prices and marks configured estimates explicitly", () => {
    expect(loadConfiguredPricingTable("")).toBeNull();
    expect(loadConfiguredPricingTable("{bad-json")).toBeNull();

    const usage = { inputTokens: 1_000_000, outputTokens: 500_000, totalTokens: 1_500_000 };
    expect(calculateEstimatedCost("gemini-3.8-flash", usage, null)).toBeNull();

    const table = loadConfiguredPricingTable(
      JSON.stringify({
        "gemini-3.8-flash": { inputPer1MTokensUsd: 0.1, outputPer1MTokensUsd: 0.4 },
      }),
    );

    const estimate = calculateEstimatedCost("gemini-3.8-flash", usage, table);
    expect(estimate).toEqual({
      isEstimated: true,
      currency: "USD",
      estimatedCostUsd: 0.3,
      pricingSource: "configured_pricing_table",
    });

    // Does not fabricate cost when token usage is unavailable
    expect(calculateEstimatedCost("gemini-3.8-flash", null, table)).toBeNull();
  });
});
