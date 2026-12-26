import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getDistributedRateLimiterConfig, getServerEnv } from "@/lib/env";
import { createLogger, redactSensitiveString } from "@/lib/logger";

const logger = createLogger("server.security.rate-limiter");

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: Date;
  retryAfterSeconds: number;
  provider?: "memory" | "redis" | "unavailable";
  unavailable?: boolean;
  reason?: string;
}

export interface RateLimitCheckParams {
  userId: string;
  scope: string;
  maxRequests: number;
  windowMs: number;
  nowMs: number;
}

export interface RateLimitProvider {
  readonly name: "memory" | "redis";
  checkLimit(params: RateLimitCheckParams): Promise<RateLimitDecision>;
}

const DEFAULT_MAX_REQUESTS = 10;
const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_REDIS_TIMEOUT_MS = 3_000;

/**
 * Atomic Lua sliding-window script for multi-instance Redis consistency (Upstash REST compatible).
 * Returns `{allowed (0|1), countAfterCheck, referenceTimestampMs}`.
 */
export const SLIDING_WINDOW_LUA_SCRIPT = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local maxReq = tonumber(ARGV[3])
local member = ARGV[4]
local windowStart = now - windowMs
redis.call('ZREMRANGEBYSCORE', key, '-inf', windowStart)
local count = redis.call('ZCARD', key)
if count >= maxReq then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldestScore = tonumber(oldest[2]) or now
  return {0, count, oldestScore}
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, windowMs)
return {1, count + 1, now}
`.trim();

const globalRateStore = globalThis as unknown as {
  forgepilotRateLimitBuckets?: Map<string, number[]>;
};

function getBuckets(): Map<string, number[]> {
  if (!globalRateStore.forgepilotRateLimitBuckets) {
    globalRateStore.forgepilotRateLimitBuckets = new Map<string, number[]>();
  }
  return globalRateStore.forgepilotRateLimitBuckets;
}

export class InMemoryRateLimitProvider implements RateLimitProvider {
  readonly name = "memory" as const;

  async checkLimit(params: RateLimitCheckParams): Promise<RateLimitDecision> {
    const windowStart = params.nowMs - params.windowMs;
    const key = `${params.scope}:${params.userId}`;
    const buckets = getBuckets();
    const activeTimestamps = (buckets.get(key) ?? []).filter(
      (timestamp) => timestamp > windowStart,
    );

    if (activeTimestamps.length >= params.maxRequests) {
      const oldest = activeTimestamps[0] ?? params.nowMs;
      const resetMs = oldest + params.windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - params.nowMs) / 1000));
      buckets.set(key, activeTimestamps);
      return {
        allowed: false,
        limit: params.maxRequests,
        remaining: 0,
        resetAt: new Date(resetMs),
        retryAfterSeconds,
        provider: "memory",
      };
    }

    activeTimestamps.push(params.nowMs);
    buckets.set(key, activeTimestamps);

    return {
      allowed: true,
      limit: params.maxRequests,
      remaining: Math.max(0, params.maxRequests - activeTimestamps.length),
      resetAt: new Date(params.nowMs + params.windowMs),
      retryAfterSeconds: 0,
      provider: "memory",
    };
  }
}

const upstashEvalResponseSchema = z.object({
  result: z.tuple([z.coerce.number().int(), z.coerce.number().int(), z.coerce.number()]).optional(),
  error: z.string().optional(),
});

/**
 * Production distributed rate limiter using Upstash-compatible Redis REST `EVAL` for atomic
 * multi-instance sliding-window enforcement across stateless Next.js lambdas or workers.
 */
export class UpstashRedisRateLimitProvider implements RateLimitProvider {
  readonly name = "redis" as const;
  private readonly restUrl: string;
  private readonly restToken: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(params: {
    restUrl: string;
    restToken: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  }) {
    this.restUrl = params.restUrl.replace(/\/+$/, "");
    this.restToken = params.restToken;
    this.fetchFn = params.fetchFn ?? fetch;
    this.timeoutMs = params.timeoutMs ?? DEFAULT_REDIS_TIMEOUT_MS;
  }

  async checkLimit(params: RateLimitCheckParams): Promise<RateLimitDecision> {
    const redisKey = `forgepilot:rl:${params.scope}:${params.userId}`;
    const member = `${params.nowMs}-${randomUUID()}`;

    const response = await this.fetchFn(this.restUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.restToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([
        "EVAL",
        SLIDING_WINDOW_LUA_SCRIPT,
        1,
        redisKey,
        params.nowMs,
        params.windowMs,
        params.maxRequests,
        member,
      ]),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      throw new Error(`Redis REST rate-limit check failed with HTTP ${response.status}`);
    }

    const rawBody = (await response.json()) as unknown;
    const parsed = upstashEvalResponseSchema.safeParse(rawBody);
    if (!parsed.success || parsed.data.error || !parsed.data.result) {
      throw new Error(
        `Invalid Redis REST rate-limit response${parsed.success && parsed.data.error ? `: ${parsed.data.error}` : ""}`,
      );
    }

    const [allowedFlag, currentCount, refTimestampMs] = parsed.data.result;
    if (allowedFlag === 0) {
      const resetMs = refTimestampMs + params.windowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((resetMs - params.nowMs) / 1000));
      return {
        allowed: false,
        limit: params.maxRequests,
        remaining: 0,
        resetAt: new Date(resetMs),
        retryAfterSeconds,
        provider: "redis",
      };
    }

    return {
      allowed: true,
      limit: params.maxRequests,
      remaining: Math.max(0, params.maxRequests - currentCount),
      resetAt: new Date(params.nowMs + params.windowMs),
      retryAfterSeconds: 0,
      provider: "redis",
    };
  }
}

export function resolveRateLimitConfig(): { maxRequests: number; windowMs: number } {
  const env = getServerEnv();
  const parsedMax = Number(env.RATE_LIMIT_MAX_REQUESTS);
  const parsedWindow = Number(env.RATE_LIMIT_WINDOW_MS);

  return {
    maxRequests:
      Number.isFinite(parsedMax) && parsedMax >= 1 ? Math.floor(parsedMax) : DEFAULT_MAX_REQUESTS,
    windowMs:
      Number.isFinite(parsedWindow) && parsedWindow >= 1000
        ? Math.floor(parsedWindow)
        : DEFAULT_WINDOW_MS,
  };
}

function buildFailClosedDecision(params: {
  maxRequests: number;
  windowMs: number;
  nowMs: number;
  reason: string;
}): RateLimitDecision {
  return {
    allowed: false,
    limit: params.maxRequests,
    remaining: 0,
    resetAt: new Date(params.nowMs + params.windowMs),
    retryAfterSeconds: Math.max(1, Math.ceil(params.windowMs / 1000)),
    provider: "unavailable",
    unavailable: true,
    reason: redactSensitiveString(params.reason),
  };
}

/**
 * Enforces a per-user sliding-window rate limit using Upstash Redis REST when configured (or
 * in-memory fallback strictly for local development/tests). Production deployments fail closed if
 * the distributed limiter is missing or unreachable.
 */
export async function checkUserRateLimit(
  userId: string,
  scope: string,
  overrideConfig?: {
    maxRequests?: number;
    windowMs?: number;
    nowMs?: number;
    provider?: RateLimitProvider;
    forceProductionMode?: boolean;
  },
): Promise<RateLimitDecision> {
  const config = resolveRateLimitConfig();
  const maxRequests = overrideConfig?.maxRequests ?? config.maxRequests;
  const windowMs = overrideConfig?.windowMs ?? config.windowMs;
  const nowMs = overrideConfig?.nowMs ?? Date.now();
  const distConfig = getDistributedRateLimiterConfig();
  const isProduction = overrideConfig?.forceProductionMode ?? distConfig.isProduction;

  let provider: RateLimitProvider | null = overrideConfig?.provider ?? null;
  if (!provider) {
    if (distConfig.configured && distConfig.upstashUrl && distConfig.upstashToken) {
      provider = new UpstashRedisRateLimitProvider({
        restUrl: distConfig.upstashUrl,
        restToken: distConfig.upstashToken,
      });
    } else if (isProduction) {
      logger.error("Distributed rate limiter missing in production; failing closed", {
        userId,
        scope,
      });
      return buildFailClosedDecision({
        maxRequests,
        windowMs,
        nowMs,
        reason: "Distributed Redis rate limiter is not configured for production.",
      });
    } else {
      provider = new InMemoryRateLimitProvider();
    }
  }

  try {
    return await provider.checkLimit({
      userId,
      scope,
      maxRequests,
      windowMs,
      nowMs,
    });
  } catch (error) {
    const rawReason =
      error instanceof Error ? error.message : "Distributed rate limiter request failed";
    const tokenScrubbed =
      distConfig.upstashToken && distConfig.upstashToken.length > 0
        ? rawReason.split(distConfig.upstashToken).join("[REDACTED]")
        : rawReason;
    const safeReason = redactSensitiveString(tokenScrubbed);
    logger.error("Distributed rate limiter failed; failing closed", {
      userId,
      scope,
      provider: provider.name,
      reason: safeReason,
    });
    return buildFailClosedDecision({
      maxRequests,
      windowMs,
      nowMs,
      reason: safeReason,
    });
  }
}

/**
 * Clears in-memory rate-limit buckets (for isolated test execution).
 */
export function resetRateLimitBuckets(): void {
  getBuckets().clear();
}
