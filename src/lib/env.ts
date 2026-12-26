import { z } from "zod";
import {
  extractUniqueConfiguredModels,
  resolveAllAgentModels,
  type ResolvedAgentModelMap,
} from "@/server/ai/model-config";
import { isValidTokenEncryptionKey } from "@/server/security/token-vault";
import type {
  EnvironmentReadinessReport,
  SanitizedGitHubConfigStatus,
  SubsystemReadiness,
} from "@/types/platform";

const optionalNonEmptyString = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value && value.length > 0 ? value : undefined));

const serverEnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_URL: optionalNonEmptyString,
  NEXT_PUBLIC_APP_URL: optionalNonEmptyString,
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).optional(),

  // Phase 2: Database & Authentication
  DATABASE_URL: optionalNonEmptyString,
  DATABASE_URL_UNPOOLED: optionalNonEmptyString,
  BETTER_AUTH_SECRET: optionalNonEmptyString,
  BETTER_AUTH_URL: optionalNonEmptyString,
  TOKEN_ENCRYPTION_KEY: optionalNonEmptyString,

  // Phase 3 & Multi-Model: Google Gemini AI
  GEMINI_API_KEY: optionalNonEmptyString,
  GEMINI_MODEL: optionalNonEmptyString,
  GEMINI_MODEL_DEFAULT: optionalNonEmptyString,
  GEMINI_MODEL_REASONING: optionalNonEmptyString,
  GEMINI_MODEL_PLANNER: optionalNonEmptyString,
  GEMINI_MODEL_ARCHITECT: optionalNonEmptyString,
  GEMINI_MODEL_DEVELOPER: optionalNonEmptyString,
  GEMINI_MODEL_REVIEWER: optionalNonEmptyString,
  GEMINI_MODEL_TESTER: optionalNonEmptyString,
  GEMINI_MODEL_SUMMARIZER: optionalNonEmptyString,
  GEMINI_REQUEST_TIMEOUT_MS: optionalNonEmptyString,
  GEMINI_MAX_OUTPUT_TOKENS: optionalNonEmptyString,
  GEMINI_PRICING_JSON: optionalNonEmptyString,

  // Phase 5: GitHub Integration
  GITHUB_APP_CLIENT_ID: optionalNonEmptyString,
  GITHUB_APP_CLIENT_SECRET: optionalNonEmptyString,
  GITHUB_WEBHOOK_SECRET: optionalNonEmptyString,

  // Phase 6 & D6.1: Security, Rate Limiting, Email Delivery & Docker Execution Sandbox
  RATE_LIMIT_MAX_REQUESTS: optionalNonEmptyString,
  RATE_LIMIT_WINDOW_MS: optionalNonEmptyString,
  UPSTASH_REDIS_REST_URL: optionalNonEmptyString,
  UPSTASH_REDIS_REST_TOKEN: optionalNonEmptyString,
  EMAIL_PROVIDER: z.enum(["resend", "webhook", "console_dev"]).optional(),
  EMAIL_FROM: optionalNonEmptyString,
  RESEND_API_KEY: optionalNonEmptyString,
  EMAIL_WEBHOOK_URL: optionalNonEmptyString,
  EMAIL_WEBHOOK_SECRET: optionalNonEmptyString,
  DOCKER_SANDBOX_IMAGE: optionalNonEmptyString,
  DOCKER_VITEST_DEPS_VOLUME: optionalNonEmptyString,
  DOCKER_SANDBOX_USER: optionalNonEmptyString,
  DOCKER_SANDBOX_MEMORY_MB: optionalNonEmptyString,
  DOCKER_SANDBOX_CPUS: optionalNonEmptyString,
  DOCKER_SANDBOX_PIDS_LIMIT: optionalNonEmptyString,
  DOCKER_SANDBOX_TIMEOUT_MS: optionalNonEmptyString,
  DOCKER_WORKER_URL: optionalNonEmptyString,
  DOCKER_WORKER_AUTH_SECRET: optionalNonEmptyString,
});

export type ServerEnv = z.infer<typeof serverEnvSchema>;

function assertServerContext(): void {
  if (typeof window !== "undefined") {
    throw new Error("Server environment configuration must never be evaluated in browser code.");
  }
}

/**
 * Parses and validates runtime environment variables using Zod without leaking secret values.
 */
export function getServerEnv(): ServerEnv {
  assertServerContext();
  const parsed = serverEnvSchema.safeParse({
    NODE_ENV: process.env.NODE_ENV,
    APP_URL: process.env.APP_URL,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    LOG_LEVEL: process.env.LOG_LEVEL || undefined,
    DATABASE_URL: process.env.DATABASE_URL,
    DATABASE_URL_UNPOOLED: process.env.DATABASE_URL_UNPOOLED,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    TOKEN_ENCRYPTION_KEY: process.env.TOKEN_ENCRYPTION_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_MODEL: process.env.GEMINI_MODEL,
    GEMINI_MODEL_DEFAULT: process.env.GEMINI_MODEL_DEFAULT,
    GEMINI_MODEL_REASONING: process.env.GEMINI_MODEL_REASONING,
    GEMINI_MODEL_PLANNER: process.env.GEMINI_MODEL_PLANNER,
    GEMINI_MODEL_ARCHITECT: process.env.GEMINI_MODEL_ARCHITECT,
    GEMINI_MODEL_DEVELOPER: process.env.GEMINI_MODEL_DEVELOPER,
    GEMINI_MODEL_REVIEWER: process.env.GEMINI_MODEL_REVIEWER,
    GEMINI_MODEL_TESTER: process.env.GEMINI_MODEL_TESTER,
    GEMINI_MODEL_SUMMARIZER: process.env.GEMINI_MODEL_SUMMARIZER,
    GEMINI_REQUEST_TIMEOUT_MS: process.env.GEMINI_REQUEST_TIMEOUT_MS,
    GEMINI_MAX_OUTPUT_TOKENS: process.env.GEMINI_MAX_OUTPUT_TOKENS,
    GEMINI_PRICING_JSON: process.env.GEMINI_PRICING_JSON,
    GITHUB_APP_CLIENT_ID: process.env.GITHUB_APP_CLIENT_ID,
    GITHUB_APP_CLIENT_SECRET: process.env.GITHUB_APP_CLIENT_SECRET,
    GITHUB_WEBHOOK_SECRET: process.env.GITHUB_WEBHOOK_SECRET,
    RATE_LIMIT_MAX_REQUESTS: process.env.RATE_LIMIT_MAX_REQUESTS,
    RATE_LIMIT_WINDOW_MS: process.env.RATE_LIMIT_WINDOW_MS,
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
    EMAIL_PROVIDER: process.env.EMAIL_PROVIDER || undefined,
    EMAIL_FROM: process.env.EMAIL_FROM,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    EMAIL_WEBHOOK_URL: process.env.EMAIL_WEBHOOK_URL,
    EMAIL_WEBHOOK_SECRET: process.env.EMAIL_WEBHOOK_SECRET,
    DOCKER_SANDBOX_IMAGE: process.env.DOCKER_SANDBOX_IMAGE,
    DOCKER_VITEST_DEPS_VOLUME: process.env.DOCKER_VITEST_DEPS_VOLUME,
    DOCKER_SANDBOX_USER: process.env.DOCKER_SANDBOX_USER,
    DOCKER_SANDBOX_MEMORY_MB: process.env.DOCKER_SANDBOX_MEMORY_MB,
    DOCKER_SANDBOX_CPUS: process.env.DOCKER_SANDBOX_CPUS,
    DOCKER_SANDBOX_PIDS_LIMIT: process.env.DOCKER_SANDBOX_PIDS_LIMIT,
    DOCKER_SANDBOX_TIMEOUT_MS: process.env.DOCKER_SANDBOX_TIMEOUT_MS,
    DOCKER_WORKER_URL: process.env.DOCKER_WORKER_URL,
    DOCKER_WORKER_AUTH_SECRET: process.env.DOCKER_WORKER_AUTH_SECRET,
  });

  if (!parsed.success) {
    throw new Error(`Invalid environment configuration: ${parsed.error.message}`);
  }

  return parsed.data;
}

/**
 * Returns required pooled database connection string or throws naming only the missing key.
 */
export function getRequiredDatabaseUrl(): string {
  const env = getServerEnv();
  if (!env.DATABASE_URL) {
    throw new Error("Missing required environment variable: DATABASE_URL");
  }
  return env.DATABASE_URL;
}

/**
 * Returns required Better Auth server configuration or throws naming only missing keys.
 */
export function getRequiredAuthConfig(): {
  secret: string;
  baseUrl: string;
  appUrl: string;
} {
  const env = getServerEnv();
  const missing: string[] = [];

  if (!env.BETTER_AUTH_SECRET) {
    missing.push("BETTER_AUTH_SECRET");
  }
  if (!env.BETTER_AUTH_URL) {
    missing.push("BETTER_AUTH_URL");
  }
  if (!env.APP_URL) {
    missing.push("APP_URL");
  }

  if (missing.length > 0) {
    throw new Error(`Missing required authentication environment variables: ${missing.join(", ")}`);
  }

  return {
    secret: env.BETTER_AUTH_SECRET!,
    baseUrl: env.BETTER_AUTH_URL!,
    appUrl: env.APP_URL!,
  };
}

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
export const DEFAULT_GEMINI_TIMEOUT_MS = 120_000;
export const DEFAULT_GEMINI_MAX_OUTPUT_TOKENS = 4096;

export const DEFAULT_DOCKER_SANDBOX_IMAGE =
  "node@sha256:d113b57989a96e3d0815c7ac54fd3f86d3e65abfb60bba336fd39f9a7db1a31c";
export const DEFAULT_DOCKER_SANDBOX_USER = "1000:1000";
export const DEFAULT_DOCKER_SANDBOX_MEMORY_MB = 512;
export const MAX_DOCKER_SANDBOX_MEMORY_MB = 1024;
export const DEFAULT_DOCKER_SANDBOX_CPUS = 1;
export const MAX_DOCKER_SANDBOX_CPUS = 2;
export const DEFAULT_DOCKER_SANDBOX_PIDS_LIMIT = 128;
export const MAX_DOCKER_SANDBOX_PIDS_LIMIT = 256;
export const DEFAULT_DOCKER_SANDBOX_TIMEOUT_MS = 120_000;
export const MAX_DOCKER_SANDBOX_TIMEOUT_MS = 180_000;

/**
 * Returns server-side bounded configuration for isolated Phase 6 Docker test execution.
 */
export function getDockerSandboxConfig(): {
  image: string;
  vitestDepsVolume: string | undefined;
  nonRootUser: string;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  timeoutMs: number;
} {
  const env = getServerEnv();
  const parsedMemory = Number(env.DOCKER_SANDBOX_MEMORY_MB);
  const parsedCpus = Number(env.DOCKER_SANDBOX_CPUS);
  const parsedPids = Number(env.DOCKER_SANDBOX_PIDS_LIMIT);
  const parsedTimeout = Number(env.DOCKER_SANDBOX_TIMEOUT_MS);

  return {
    image: env.DOCKER_SANDBOX_IMAGE ?? DEFAULT_DOCKER_SANDBOX_IMAGE,
    vitestDepsVolume: env.DOCKER_VITEST_DEPS_VOLUME,
    nonRootUser: env.DOCKER_SANDBOX_USER ?? DEFAULT_DOCKER_SANDBOX_USER,
    memoryMb:
      Number.isFinite(parsedMemory) && parsedMemory >= 128
        ? Math.min(Math.floor(parsedMemory), MAX_DOCKER_SANDBOX_MEMORY_MB)
        : DEFAULT_DOCKER_SANDBOX_MEMORY_MB,
    cpus:
      Number.isFinite(parsedCpus) && parsedCpus >= 0.25
        ? Math.min(parsedCpus, MAX_DOCKER_SANDBOX_CPUS)
        : DEFAULT_DOCKER_SANDBOX_CPUS,
    pidsLimit:
      Number.isFinite(parsedPids) && parsedPids >= 16
        ? Math.min(Math.floor(parsedPids), MAX_DOCKER_SANDBOX_PIDS_LIMIT)
        : DEFAULT_DOCKER_SANDBOX_PIDS_LIMIT,
    timeoutMs:
      Number.isFinite(parsedTimeout) && parsedTimeout >= 1000
        ? Math.min(Math.floor(parsedTimeout), MAX_DOCKER_SANDBOX_TIMEOUT_MS)
        : DEFAULT_DOCKER_SANDBOX_TIMEOUT_MS,
  };
}

/**
 * Returns server-side Gemini configuration. Does not throw if GEMINI_API_KEY is absent;
 * callers check `apiKey` to surface an explicit provider-not-configured state.
 */
export function getGeminiConfig(): {
  apiKey: string | undefined;
  model: string;
  agentModels: ResolvedAgentModelMap;
  timeoutMs: number;
  maxOutputTokens: number;
  pricingJson: string | undefined;
} {
  const env = getServerEnv();
  const parsedTimeout = Number(env.GEMINI_REQUEST_TIMEOUT_MS);
  const parsedMaxTokens = Number(env.GEMINI_MAX_OUTPUT_TOKENS);
  const agentModels = resolveAllAgentModels(env);

  return {
    apiKey: env.GEMINI_API_KEY,
    model: env.GEMINI_MODEL ?? env.GEMINI_MODEL_DEFAULT ?? DEFAULT_GEMINI_MODEL,
    agentModels,
    timeoutMs:
      Number.isFinite(parsedTimeout) && parsedTimeout >= 1000
        ? Math.min(parsedTimeout, 180_000)
        : DEFAULT_GEMINI_TIMEOUT_MS,
    maxOutputTokens:
      Number.isFinite(parsedMaxTokens) && parsedMaxTokens >= 256
        ? Math.min(parsedMaxTokens, 16_384)
        : DEFAULT_GEMINI_MAX_OUTPUT_TOKENS,
    pricingJson: env.GEMINI_PRICING_JSON,
  };
}

export interface GitHubAppConfig {
  status: "configured" | "not_configured";
  configured: boolean;
  clientId: string | undefined;
  clientSecret: string | undefined;
  appUrl: string | undefined;
  callbackUrl: string | undefined;
  encryptionKeyConfigured: boolean;
  encryptionKeyValid: boolean;
  missingKeys: string[];
}

export type { SanitizedGitHubConfigStatus };

/**
 * Returns server-side GitHub App OAuth configuration and validation state without ever crashing
 * unrelated ForgePilot routes when GitHub credentials are absent.
 */
export function getGitHubAppConfig(): GitHubAppConfig {
  const env = getServerEnv();
  const resolvedAppUrl = env.APP_URL ?? env.BETTER_AUTH_URL;
  const encryptionKeyConfigured = Boolean(env.TOKEN_ENCRYPTION_KEY);
  const encryptionKeyValid = encryptionKeyConfigured
    ? isValidTokenEncryptionKey(env.TOKEN_ENCRYPTION_KEY)
    : false;

  const missingKeys: string[] = [];
  if (!env.GITHUB_APP_CLIENT_ID) {
    missingKeys.push("GITHUB_APP_CLIENT_ID");
  }
  if (!env.GITHUB_APP_CLIENT_SECRET) {
    missingKeys.push("GITHUB_APP_CLIENT_SECRET");
  }
  if (!encryptionKeyValid) {
    missingKeys.push("TOKEN_ENCRYPTION_KEY");
  }
  if (!resolvedAppUrl) {
    missingKeys.push("APP_URL");
  }

  let normalizedBaseUrl: string | undefined;
  if (resolvedAppUrl) {
    try {
      const parsed = new URL(resolvedAppUrl);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        normalizedBaseUrl = parsed.toString().replace(/\/+$/, "");
      } else {
        missingKeys.push("APP_URL");
      }
    } catch {
      missingKeys.push("APP_URL");
    }
  }

  const configured = Boolean(
    env.GITHUB_APP_CLIENT_ID &&
    env.GITHUB_APP_CLIENT_SECRET &&
    encryptionKeyValid &&
    normalizedBaseUrl,
  );

  return {
    status: configured ? "configured" : "not_configured",
    configured,
    clientId: env.GITHUB_APP_CLIENT_ID,
    clientSecret: env.GITHUB_APP_CLIENT_SECRET,
    appUrl: normalizedBaseUrl,
    callbackUrl: normalizedBaseUrl
      ? `${normalizedBaseUrl}/api/integrations/github/callback`
      : undefined,
    encryptionKeyConfigured,
    encryptionKeyValid,
    missingKeys: Array.from(new Set(missingKeys)),
  };
}

/**
 * Returns non-secret GitHub configuration metadata safe for UI components and status routes.
 */
export function getSanitizedGitHubConfigStatus(): SanitizedGitHubConfigStatus {
  const cfg = getGitHubAppConfig();
  return {
    status: cfg.status,
    configured: cfg.configured,
    callbackUrl: cfg.callbackUrl,
    encryptionKeyConfigured: cfg.encryptionKeyConfigured,
    encryptionKeyValid: cfg.encryptionKeyValid,
    missingKeys: cfg.missingKeys,
  };
}

/**
 * Returns distributed Redis/Upstash rate-limiter REST settings without exposing credentials.
 */
export function getDistributedRateLimiterConfig(): {
  configured: boolean;
  upstashUrl: string | undefined;
  upstashToken: string | undefined;
  isProduction: boolean;
} {
  const env = getServerEnv();
  const hasUrl = Boolean(env.UPSTASH_REDIS_REST_URL);
  const hasToken = Boolean(env.UPSTASH_REDIS_REST_TOKEN);
  let validUrl = false;
  if (env.UPSTASH_REDIS_REST_URL) {
    try {
      const parsed = new URL(env.UPSTASH_REDIS_REST_URL);
      validUrl = parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      validUrl = false;
    }
  }
  return {
    configured: Boolean(hasUrl && hasToken && validUrl),
    upstashUrl: validUrl ? env.UPSTASH_REDIS_REST_URL?.replace(/\/+$/, "") : undefined,
    upstashToken: env.UPSTASH_REDIS_REST_TOKEN,
    isProduction: env.NODE_ENV === "production",
  };
}

/**
 * Returns provider-independent email delivery settings for authentication verification.
 */
export function getEmailDeliveryConfig(): {
  isProduction: boolean;
  requireEmailVerification: boolean;
  provider: "resend" | "webhook" | "console_dev";
  configured: boolean;
  from: string | undefined;
  resendApiKey: string | undefined;
  webhookUrl: string | undefined;
  webhookSecret: string | undefined;
} {
  const env = getServerEnv();
  const isProduction = env.NODE_ENV === "production";
  const resolvedProvider =
    env.EMAIL_PROVIDER ??
    (env.RESEND_API_KEY ? "resend" : env.EMAIL_WEBHOOK_URL ? "webhook" : "console_dev");

  const hasValidWebhook = Boolean(
    env.EMAIL_WEBHOOK_URL &&
    (() => {
      try {
        const u = new URL(env.EMAIL_WEBHOOK_URL);
        return u.protocol === "https:" || (!isProduction && u.protocol === "http:");
      } catch {
        return false;
      }
    })(),
  );

  const configured =
    resolvedProvider === "resend"
      ? Boolean(env.RESEND_API_KEY && env.EMAIL_FROM)
      : resolvedProvider === "webhook"
        ? Boolean(hasValidWebhook && env.EMAIL_FROM)
        : !isProduction;

  return {
    isProduction,
    requireEmailVerification: isProduction,
    provider: resolvedProvider,
    configured,
    from: env.EMAIL_FROM,
    resendApiKey: env.RESEND_API_KEY,
    webhookUrl: env.EMAIL_WEBHOOK_URL,
    webhookSecret: env.EMAIL_WEBHOOK_SECRET,
  };
}

/**
 * Returns sanitized, non-secret status for each platform subsystem, distinguishing implementation,
 * configuration, probed external connectivity, and production-readiness blockers.
 * Safe to serialize to Server Component props and /api/health responses.
 */
export function getEnvironmentReadiness(options?: {
  databaseConnected?: boolean | null;
}): EnvironmentReadinessReport {
  const env = getServerEnv();
  const isProduction = env.NODE_ENV === "production";
  const dbConfigured = Boolean(env.DATABASE_URL && env.DATABASE_URL_UNPOOLED);
  const authBaseConfigured = Boolean(
    env.BETTER_AUTH_SECRET && env.BETTER_AUTH_URL && env.TOKEN_ENCRYPTION_KEY,
  );
  const emailCfg = getEmailDeliveryConfig();
  const rateLimitCfg = getDistributedRateLimiterConfig();
  const ghCfg = getGitHubAppConfig();
  const aiConfigured = Boolean(env.GEMINI_API_KEY);
  const workerConfigured = Boolean(env.DOCKER_WORKER_URL && env.DOCKER_WORKER_AUTH_SECRET);

  const dbConnected = options?.databaseConnected;
  const dbConnectionStatus = !dbConfigured
    ? "not_configured"
    : dbConnected === true
      ? "connected"
      : dbConnected === false
        ? "disconnected"
        : "not_probed";

  const configBlockers: string[] = [];
  if (!dbConfigured) {
    configBlockers.push("DATABASE_URL or DATABASE_URL_UNPOOLED is missing.");
  } else if (dbConnected === false) {
    configBlockers.push("Neon PostgreSQL connectivity check failed.");
  }
  if (!authBaseConfigured) {
    configBlockers.push("BETTER_AUTH_SECRET, BETTER_AUTH_URL, or TOKEN_ENCRYPTION_KEY is missing.");
  }
  if (!emailCfg.configured || emailCfg.provider === "console_dev") {
    configBlockers.push(
      "Production email verification delivery provider (EMAIL_FROM + RESEND_API_KEY or EMAIL_WEBHOOK_URL) is not configured.",
    );
  }
  if (!rateLimitCfg.configured) {
    configBlockers.push(
      "Distributed Redis rate limiter (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN) is not configured.",
    );
  }
  if (!aiConfigured) {
    configBlockers.push("GEMINI_API_KEY is missing.");
  }
  if (!ghCfg.configured) {
    configBlockers.push("GitHub App OAuth credentials or APP_URL are incomplete.");
  }
  if (!workerConfigured && !env.DOCKER_VITEST_DEPS_VOLUME) {
    configBlockers.push(
      "Dedicated Docker execution worker (DOCKER_WORKER_URL + DOCKER_WORKER_AUTH_SECRET) or DOCKER_VITEST_DEPS_VOLUME is not configured.",
    );
  }

  // Credentials existing never proves live external functionality: track unprobed critical
  // dependencies explicitly so `/api/health` never reports `productionReady: true` without verification.
  const unverifiedDependencies: string[] = [];
  if (dbConfigured && dbConnected !== true) {
    unverifiedDependencies.push("database");
  }
  if (emailCfg.configured && emailCfg.provider !== "console_dev") {
    unverifiedDependencies.push("email_delivery");
  }
  if (rateLimitCfg.configured) {
    unverifiedDependencies.push("rate_limiting_redis");
  }
  if (aiConfigured) {
    unverifiedDependencies.push("ai_gemini");
  }
  if (ghCfg.configured) {
    unverifiedDependencies.push("github_api");
  }
  if (workerConfigured || env.DOCKER_VITEST_DEPS_VOLUME) {
    unverifiedDependencies.push("docker_sandbox_worker");
  }

  const productionBlockers: string[] = [...configBlockers];
  if (unverifiedDependencies.length > 0) {
    productionBlockers.push(
      `Configured critical dependencies remain not_probed/unverified (${unverifiedDependencies.join(", ")}); credentials alone do not verify live external functionality.`,
    );
  }

  const subsystems: SubsystemReadiness[] = [
    {
      id: "foundation",
      label: "Core Workspace & UI Shell",
      phase: 1,
      configured: true,
      implementationState: "implemented",
      implemented: true,
      connected: true,
      connectionStatus: "connected",
      productionRequirementMet: true,
      productionGap: null,
      detail:
        "Next.js App Router, strict TypeScript, Tailwind v4, local system fonts, shadcn/ui, and /api/health active.",
      requiredEnvKeys: ["APP_URL", "LOG_LEVEL"],
    },
    {
      id: "database",
      label: "Neon PostgreSQL & Drizzle ORM",
      phase: 2,
      configured: dbConfigured,
      implementationState: "implemented",
      implemented: true,
      connected: dbConfigured ? (dbConnected ?? null) : false,
      connectionStatus: dbConnectionStatus,
      productionRequirementMet: dbConfigured && dbConnected !== false,
      productionGap: !dbConfigured
        ? "DATABASE_URL or DATABASE_URL_UNPOOLED is not configured."
        : dbConnected === false
          ? "Live Neon database ping failed."
          : null,
      detail: dbConfigured
        ? dbConnected === true
          ? "Pooled Neon PostgreSQL client verified connected; migration 0002_phase_d1_github_connections.sql remains unapplied and requires explicit authorization."
          : "Database environment configured; connectivity not yet verified or unreachable."
        : "Missing DATABASE_URL or DATABASE_URL_UNPOOLED.",
      requiredEnvKeys: ["DATABASE_URL", "DATABASE_URL_UNPOOLED"],
    },
    {
      id: "auth",
      label: "Better Auth & Session Protection",
      phase: 2,
      configured: authBaseConfigured,
      implementationState: "implemented",
      implemented: true,
      connected: null,
      connectionStatus: authBaseConfigured ? "not_probed" : "not_configured",
      productionRequirementMet:
        authBaseConfigured && Boolean(emailCfg.configured && emailCfg.provider !== "console_dev"),
      productionGap: !authBaseConfigured
        ? "Missing BETTER_AUTH_SECRET, BETTER_AUTH_URL, or TOKEN_ENCRYPTION_KEY."
        : !emailCfg.configured || emailCfg.provider === "console_dev"
          ? "Production email verification requires a real delivery provider (EMAIL_FROM + RESEND_API_KEY or EMAIL_WEBHOOK_URL)."
          : null,
      detail: authBaseConfigured
        ? `Better Auth configured (requireEmailVerification=${emailCfg.requireEmailVerification}, emailProvider=${emailCfg.provider}).`
        : "Missing BETTER_AUTH_SECRET, BETTER_AUTH_URL, or TOKEN_ENCRYPTION_KEY.",
      requiredEnvKeys: [
        "BETTER_AUTH_SECRET",
        "BETTER_AUTH_URL",
        "TOKEN_ENCRYPTION_KEY",
        "APP_URL",
        "EMAIL_FROM",
      ],
    },
    {
      id: "ai",
      label: "Google Gemini Multi-Agent Engine",
      phase: 4,
      configured: aiConfigured,
      implementationState: "implemented",
      implemented: true,
      connected: null,
      connectionStatus: aiConfigured ? "not_probed" : "not_configured",
      productionRequirementMet: aiConfigured,
      productionGap: aiConfigured ? null : "Missing GEMINI_API_KEY.",
      detail: aiConfigured
        ? `Gemini credentials configured (${extractUniqueConfiguredModels(resolveAllAgentModels(env)).join(", ")}); external API connectivity not probed on /api/health.`
        : "Provider not configured: set GEMINI_API_KEY in .env.local to execute AI agents.",
      requiredEnvKeys: [
        "GEMINI_API_KEY",
        "GEMINI_MODEL",
        "GEMINI_MODEL_PLANNER",
        "GEMINI_MODEL_ARCHITECT",
        "GEMINI_MODEL_DEVELOPER",
        "GEMINI_MODEL_REVIEWER",
        "GEMINI_MODEL_TESTER",
        "GEMINI_MODEL_SUMMARIZER",
      ],
    },
    {
      id: "github",
      label: "GitHub Repository Integration",
      phase: 5,
      configured: ghCfg.configured,
      implementationState: "implemented",
      implemented: true,
      connected: null,
      connectionStatus: ghCfg.configured ? "not_probed" : "not_configured",
      productionRequirementMet: ghCfg.configured,
      productionGap: ghCfg.configured
        ? null
        : `Missing GitHub App keys: ${ghCfg.missingKeys.join(", ")}.`,
      detail: ghCfg.configured
        ? "GitHub App OAuth, token vault, discovery, pinned context, publishing, and PR routes implemented; external GitHub API not probed on /api/health."
        : "GitHub App OAuth not configured: set GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET, TOKEN_ENCRYPTION_KEY, and APP_URL.",
      requiredEnvKeys: [
        "GITHUB_APP_CLIENT_ID",
        "GITHUB_APP_CLIENT_SECRET",
        "TOKEN_ENCRYPTION_KEY",
        "APP_URL",
      ],
    },
    {
      id: "rate_limiting",
      label: "Rate Limiting & Security Hardening",
      phase: 6,
      configured: rateLimitCfg.configured,
      implementationState: "implemented",
      implemented: true,
      connected: null,
      connectionStatus: rateLimitCfg.configured ? "not_probed" : "not_configured",
      productionRequirementMet: rateLimitCfg.configured,
      productionGap: rateLimitCfg.configured
        ? null
        : "Distributed Redis rate limiter (UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN) not configured; production requests fail closed.",
      detail: rateLimitCfg.configured
        ? "Upstash Redis distributed rate limiter configured (external connection not probed on /api/health)."
        : isProduction
          ? "Distributed Redis rate limiter missing: production routes fail closed."
          : "Local in-memory rate limiter active for development; configure Upstash Redis REST credentials for production.",
      requiredEnvKeys: [
        "RATE_LIMIT_MAX_REQUESTS",
        "RATE_LIMIT_WINDOW_MS",
        "UPSTASH_REDIS_REST_URL",
        "UPSTASH_REDIS_REST_TOKEN",
      ],
    },
  ];

  return {
    currentPhase: 6,
    runtime: {
      nodeEnv: env.NODE_ENV,
      logLevel: env.LOG_LEVEL ?? (isProduction ? "info" : "debug"),
      appUrlConfigured: Boolean(env.APP_URL ?? env.NEXT_PUBLIC_APP_URL),
      emailVerificationRequired: emailCfg.requireEmailVerification,
      distributedRateLimiterConfigured: rateLimitCfg.configured,
    },
    configurationReady: configBlockers.length === 0,
    liveDependenciesVerified:
      configBlockers.length === 0 && dbConnected === true && unverifiedDependencies.length === 0,
    unverifiedDependencies,
    productionReady:
      configBlockers.length === 0 && dbConnected === true && unverifiedDependencies.length === 0,
    productionBlockers,
    subsystems,
  };
}
