import type { z } from "zod";
import type { ProviderJsonSchema } from "@/server/agents/agent-schemas";
import type { AgentModelRole } from "./model-config";

export type { AgentModelRole } from "./model-config";

export type AIProviderErrorCode =
  | "PROVIDER_NOT_CONFIGURED"
  | "PROVIDER_SCHEMA_REJECTED"
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_RATE_LIMITED"
  | "PROVIDER_QUOTA_EXCEEDED"
  | "PROVIDER_INVALID_RESPONSE"
  | "PROVIDER_REQUEST_FAILED";

export type GenerationMode = "structured" | "plain_text_json_fallback";

export interface AIUsageMetrics {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  thoughtTokens?: number | null;
  cachedTokens?: number | null;
}

export interface CostEstimate {
  isEstimated: true;
  currency: "USD";
  estimatedCostUsd: number;
  pricingSource: "configured_pricing_table";
}

export interface ProviderRetryEvent {
  attempt: number;
  nextAttempt: number;
  maxAttempts: number;
  retryCount: number;
  delayMs: number;
  statusCode?: number;
  code: AIProviderErrorCode;
  providerErrorCode?: string;
  errorMessage: string;
  model: string;
  agentName?: string;
  requestStage: string;
  schemaId?: string;
}

export interface StructuredGenerationRequest<TSchema extends z.ZodType> {
  role?: AgentModelRole;
  model?: string;
  agentName?: string;
  schemaId?: string;
  providerSchema?: ProviderJsonSchema;
  systemInstruction: string;
  input: string;
  outputSchema: TSchema;
  allowPlainTextFallback?: boolean;
  maxOutputTokens?: number;
  temperature?: number;
  maxRetries?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onRetry?: (event: ProviderRetryEvent) => void | Promise<void>;
}

export interface StructuredGenerationResult<TOutput> {
  output: TOutput;
  model: string;
  provider: "gemini" | "mock";
  generationMode: GenerationMode;
  interactionId: string | null;
  usage: AIUsageMetrics | null;
  estimatedCost: CostEstimate | null;
  durationMs: number;
  attempts: number;
  retryCount: number;
  isMock: boolean;
}

export interface LLMProvider {
  readonly name: "gemini" | "mock";
  isConfigured(): boolean;
  getConfiguredModel(role?: AgentModelRole): string;
  generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<StructuredGenerationResult<z.infer<TSchema>>>;
}

export interface AIProviderErrorOptions {
  retryable?: boolean;
  statusCode?: number;
  providerErrorCode?: string;
  agentName?: string;
  model?: string;
  requestStage?: string;
  schemaId?: string;
  attempts?: number;
  retryCount?: number;
  retryAfterMs?: number;
  cause?: unknown;
}

export class AIProviderError extends Error {
  readonly code: AIProviderErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly providerErrorCode?: string;
  readonly agentName?: string;
  readonly model?: string;
  readonly requestStage?: string;
  readonly schemaId?: string;
  readonly retryAfterMs?: number;
  attempts: number;
  retryCount: number;

  constructor(code: AIProviderErrorCode, message: string, options?: AIProviderErrorOptions) {
    super(message, { cause: options?.cause });
    this.name = "AIProviderError";
    this.code = code;
    this.retryable = options?.retryable ?? false;
    this.statusCode = options?.statusCode;
    this.providerErrorCode = options?.providerErrorCode;
    this.agentName = options?.agentName;
    this.model = options?.model;
    this.requestStage = options?.requestStage;
    this.schemaId = options?.schemaId;
    this.retryAfterMs = options?.retryAfterMs;
    this.attempts = options?.attempts ?? 1;
    this.retryCount = options?.retryCount ?? 0;
  }

  setAttemptSummary(attempts: number, retryCount: number): this {
    this.attempts = attempts;
    this.retryCount = retryCount;
    return this;
  }
}

export class ProviderNotConfiguredError extends AIProviderError {
  constructor(
    message = "Gemini API provider is not configured. Set GEMINI_API_KEY on the server.",
  ) {
    super("PROVIDER_NOT_CONFIGURED", message, { retryable: false, statusCode: 503 });
    this.name = "ProviderNotConfiguredError";
  }
}

export class ProviderSchemaRejectedError extends AIProviderError {
  constructor(message: string, options?: AIProviderErrorOptions) {
    super("PROVIDER_SCHEMA_REJECTED", message, {
      ...options,
      retryable: false,
      statusCode: options?.statusCode ?? 400,
    });
    this.name = "ProviderSchemaRejectedError";
  }
}

export class ProviderTimeoutError extends AIProviderError {
  constructor(message = "Gemini API request timed out.", options?: AIProviderErrorOptions) {
    super("PROVIDER_TIMEOUT", message, {
      ...options,
      retryable: true,
      statusCode: options?.statusCode ?? 504,
    });
    this.name = "ProviderTimeoutError";
  }
}

export class ProviderRateLimitError extends AIProviderError {
  constructor(message = "Gemini API rate limit exceeded.", options?: AIProviderErrorOptions) {
    super("PROVIDER_RATE_LIMITED", message, {
      ...options,
      retryable: true,
      statusCode: options?.statusCode ?? 429,
    });
    this.name = "ProviderRateLimitError";
  }
}

export class ProviderQuotaError extends AIProviderError {
  constructor(message = "Gemini API quota exhausted.", options?: AIProviderErrorOptions) {
    super("PROVIDER_QUOTA_EXCEEDED", message, {
      ...options,
      retryable: false,
      statusCode: options?.statusCode ?? 429,
    });
    this.name = "ProviderQuotaError";
  }
}

export class ProviderInvalidResponseError extends AIProviderError {
  constructor(message: string, options?: AIProviderErrorOptions) {
    super("PROVIDER_INVALID_RESPONSE", message, {
      ...options,
      retryable: options?.retryable ?? false,
      statusCode: options?.statusCode ?? 502,
    });
    this.name = "ProviderInvalidResponseError";
  }
}

export class ProviderRequestError extends AIProviderError {
  constructor(message: string, options?: AIProviderErrorOptions) {
    super("PROVIDER_REQUEST_FAILED", message, options);
    this.name = "ProviderRequestError";
  }
}
