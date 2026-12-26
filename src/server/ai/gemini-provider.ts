import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import { DEFAULT_GEMINI_MODEL, DEFAULT_GEMINI_TIMEOUT_MS, getGeminiConfig } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import {
  AGENT_MODEL_ROLES,
  type AgentModelRole,
  DEFAULT_AGENT_MODELS,
  isValidGeminiModelId,
  type ResolvedAgentModelMap,
} from "./model-config";
import { calculateEstimatedCost, type ModelPricingTable } from "./pricing";
import {
  AIProviderError,
  type AIUsageMetrics,
  type GenerationMode,
  type LLMProvider,
  ProviderInvalidResponseError,
  ProviderNotConfiguredError,
  ProviderQuotaError,
  ProviderRateLimitError,
  ProviderRequestError,
  ProviderSchemaRejectedError,
  ProviderTimeoutError,
  type StructuredGenerationRequest,
  type StructuredGenerationResult,
} from "./types";

const logger = createLogger("ai.gemini");

export const MAX_GEMINI_RETRIES = 2;
const MAX_RETRY_AFTER_MS = 30_000;

type GeminiRequestStage = "structured_output" | "plain_text_json_fallback";

export interface SchemaSummary {
  schemaId: string;
  topLevelKeys: string[];
  arrayCount: number;
  enumCount: number;
  maxDepth: number;
  hasItemBounds: boolean;
  schemaBytes: number;
}

interface ProviderAttemptContext {
  agentName?: string;
  model: string;
  requestStage: GeminiRequestStage;
  schemaId: string;
  schemaSummary: SchemaSummary;
}

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "$defs",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "additionalProperties",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
]);

function stripUnsupportedJsonSchemaKeys(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(stripUnsupportedJsonSchemaKeys);
  }
  if (!node || typeof node !== "object") {
    return node;
  }

  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) {
      continue;
    }
    cleaned[key] = stripUnsupportedJsonSchemaKeys(value);
  }
  return cleaned;
}

function inspectJsonSchemaNode(
  node: unknown,
  depth: number,
): { arrayCount: number; enumCount: number; maxDepth: number; hasItemBounds: boolean } {
  if (!node || typeof node !== "object") {
    return { arrayCount: 0, enumCount: 0, maxDepth: depth, hasItemBounds: false };
  }
  if (Array.isArray(node)) {
    let arrayCount = 0;
    let enumCount = 0;
    let maxDepth = depth;
    let hasItemBounds = false;
    for (const item of node) {
      const child = inspectJsonSchemaNode(item, depth);
      arrayCount += child.arrayCount;
      enumCount += child.enumCount;
      maxDepth = Math.max(maxDepth, child.maxDepth);
      hasItemBounds = hasItemBounds || child.hasItemBounds;
    }
    return { arrayCount, enumCount, maxDepth, hasItemBounds };
  }

  const record = node as Record<string, unknown>;
  let arrayCount = record.type === "array" ? 1 : 0;
  let enumCount = Array.isArray(record.enum) ? 1 : 0;
  let maxDepth = depth;
  let hasItemBounds = "minItems" in record || "maxItems" in record;

  for (const value of Object.values(record)) {
    if (value && typeof value === "object") {
      const child = inspectJsonSchemaNode(value, depth + 1);
      arrayCount += child.arrayCount;
      enumCount += child.enumCount;
      maxDepth = Math.max(maxDepth, child.maxDepth);
      hasItemBounds = hasItemBounds || child.hasItemBounds;
    }
  }

  return { arrayCount, enumCount, maxDepth, hasItemBounds };
}

/**
 * Produces a compact structural summary of a provider JSON schema for diagnostic logs.
 */
export function summarizeJsonSchema(
  schema: Record<string, unknown>,
  schemaId = "zod.inferred",
): SchemaSummary {
  const properties =
    schema.properties && typeof schema.properties === "object"
      ? Object.keys(schema.properties as Record<string, unknown>)
      : [];
  const stats = inspectJsonSchemaNode(schema, 0);
  return {
    schemaId,
    topLevelKeys: properties,
    arrayCount: stats.arrayCount,
    enumCount: stats.enumCount,
    maxDepth: stats.maxDepth,
    hasItemBounds: stats.hasItemBounds,
    schemaBytes: JSON.stringify(schema).length,
  };
}

/**
 * Converts a Zod v4 schema to a JSON Schema compatible with Gemini Interactions API `response_format`.
 */
export function toGeminiJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const rawSchema = z.toJSONSchema(schema);
  return stripUnsupportedJsonSchemaKeys(rawSchema) as Record<string, unknown>;
}

function readNumericField(obj: unknown, key: string): number | undefined {
  if (!obj || typeof obj !== "object" || !(key in obj)) {
    return undefined;
  }
  const value = (obj as Record<string, unknown>)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function getNumericStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }

  const record = error as Record<string, unknown>;
  const directStatus =
    readNumericField(record, "status") ??
    readNumericField(record, "statusCode") ??
    readNumericField(record, "httpStatus") ??
    readNumericField(record.response, "status") ??
    readNumericField(record.rawResponse, "status");

  if (directStatus !== undefined) {
    return directStatus;
  }

  if (record.cause && record.cause !== error) {
    const causeStatus = getNumericStatus(record.cause);
    if (causeStatus !== undefined) {
      return causeStatus;
    }
  }

  const message = error instanceof Error ? error.message : "";
  const leadingStatus = /^\s*(?:HTTP\s+)?(400|401|403|404|408|429|500|502|503|504)\b/i.exec(
    message,
  );
  if (leadingStatus?.[1]) {
    return Number(leadingStatus[1]);
  }

  return undefined;
}

function readHeaderValue(headers: unknown, name: string): string | null {
  if (!headers || typeof headers !== "object") {
    return null;
  }
  if (typeof (headers as Headers).get === "function") {
    return (headers as Headers).get(name);
  }
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === target && typeof val === "string") {
      return val;
    }
  }
  return null;
}

export function extractRetryAfterMs(error: unknown, nowMs = Date.now()): number | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  const headerContainers = [
    record.headers,
    (record.response as Record<string, unknown> | undefined)?.headers,
    (record.rawResponse as Record<string, unknown> | undefined)?.headers,
  ];

  for (const headers of headerContainers) {
    if (!headers) {
      continue;
    }
    const retryAfterMsRaw = readHeaderValue(headers, "retry-after-ms");
    if (retryAfterMsRaw) {
      const parsedMs = Number(retryAfterMsRaw);
      if (Number.isFinite(parsedMs) && parsedMs > 0) {
        return Math.min(Math.ceil(parsedMs), MAX_RETRY_AFTER_MS);
      }
    }

    const retryAfterRaw = readHeaderValue(headers, "retry-after");
    if (retryAfterRaw) {
      const trimmed = retryAfterRaw.trim();
      const parsedSeconds = Number(trimmed);
      if (/^\d+(?:\.\d+)?$/.test(trimmed) && Number.isFinite(parsedSeconds) && parsedSeconds > 0) {
        return Math.min(Math.ceil(parsedSeconds * 1000), MAX_RETRY_AFTER_MS);
      }
      const parsedDateMs = Date.parse(trimmed);
      if (Number.isFinite(parsedDateMs)) {
        const deltaMs = parsedDateMs - nowMs;
        if (deltaMs > 0) {
          return Math.min(Math.ceil(deltaMs), MAX_RETRY_AFTER_MS);
        }
      }
    }
  }

  return undefined;
}

function isTransientNetworkError(error: unknown, safeMessage: string): boolean {
  if (error instanceof Error && error.name === "APIConnectionError") {
    return true;
  }
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code.toUpperCase()
      : "";
  if (
    ["ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "EPIPE"].includes(code) ||
    code.startsWith("UND_ERR_")
  ) {
    return true;
  }
  return /econnreset|etimedout|enotfound|eai_again|econnrefused|epipe|socket hang up|connection error|network|fetch failed/i.test(
    safeMessage,
  );
}

function sanitizeProviderMessage(message: string): string {
  return message
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "[REDACTED_API_KEY]")
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1[REDACTED]");
}

function extractProviderErrorCode(
  error: unknown,
  rawMessage: string,
  status?: number,
): string | undefined {
  if (error && typeof error === "object") {
    if ("code" in error && typeof error.code === "string" && error.code.trim().length > 0) {
      return error.code.trim().slice(0, 64);
    }
    if ("error" in error && error.error && typeof error.error === "object") {
      const nested = error.error as Record<string, unknown>;
      if (typeof nested.status === "string" && nested.status.trim().length > 0) {
        return nested.status.trim().slice(0, 64);
      }
    }
  }

  const statusMatch = /"status"\s*:\s*"([A-Z0-9_]+)"/.exec(rawMessage);
  if (statusMatch?.[1]) {
    return statusMatch[1].slice(0, 64);
  }

  return status ? `HTTP_${status}` : undefined;
}

function isQuotaExhaustedMessage(message: string): boolean {
  return /quota|billing|exceeded your current quota|insufficient_quota/i.test(message);
}

function isSchemaRejectionError(
  status: number | undefined,
  message: string,
  providerErrorCode?: string,
): boolean {
  if (status !== 400) {
    return false;
  }
  if (/api.?key|permission|unauthorized/i.test(message)) {
    return false;
  }
  return (
    /schema|constraint|states|response_format|mime_type|invalid_argument|json/i.test(message) ||
    providerErrorCode === "INVALID_ARGUMENT"
  );
}

function classifyProviderError(
  error: unknown,
  context: ProviderAttemptContext & { timedOut?: boolean },
): AIProviderError {
  if (error instanceof AIProviderError) {
    return error;
  }

  const status = getNumericStatus(error);
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = sanitizeProviderMessage(rawMessage).slice(0, 400);
  const providerErrorCode = extractProviderErrorCode(error, rawMessage, status);
  const retryAfterMs = extractRetryAfterMs(error);

  const diagnostics = {
    statusCode: status,
    providerErrorCode,
    agentName: context.agentName,
    model: context.model,
    requestStage: context.requestStage,
    schemaId: context.schemaId,
    retryAfterMs,
    cause: error,
  };

  if (
    context.timedOut ||
    (error instanceof Error && error.name === "AbortError") ||
    /aborted|AbortError/i.test(safeMessage)
  ) {
    return new ProviderTimeoutError("Gemini API request aborted due to timeout.", {
      ...diagnostics,
      statusCode: status ?? 504,
    });
  }

  if (status === 408 || status === 504 || /timeout|timed out/i.test(safeMessage)) {
    return new ProviderTimeoutError("Gemini API request timed out.", {
      ...diagnostics,
      statusCode: status ?? 504,
    });
  }

  if (status === 429 || /rate limit|too many requests|resource_exhausted/i.test(safeMessage)) {
    if (isQuotaExhaustedMessage(safeMessage)) {
      return new ProviderQuotaError(
        "Gemini API quota exhausted. Verify billing or quota limits before retrying.",
        { ...diagnostics, statusCode: status ?? 429 },
      );
    }
    return new ProviderRateLimitError("Gemini API rate limit reached.", {
      ...diagnostics,
      statusCode: status ?? 429,
    });
  }

  if (status === 401 || status === 403 || (status === 400 && /api.?key/i.test(safeMessage))) {
    return new ProviderRequestError(
      "Gemini API authentication failed. Verify GEMINI_API_KEY permissions.",
      { ...diagnostics, retryable: false },
    );
  }

  if (isSchemaRejectionError(status, safeMessage, providerErrorCode)) {
    return new ProviderSchemaRejectedError(`Gemini API rejected request (400): ${safeMessage}`, {
      ...diagnostics,
      retryable: false,
      statusCode: 400,
    });
  }

  if (status === 400 || status === 404) {
    return new ProviderRequestError(`Gemini API rejected request (${status}): ${safeMessage}`, {
      ...diagnostics,
      retryable: false,
    });
  }

  const isTransientHttpStatus =
    status === 500 || status === 502 || status === 503 || (status !== undefined && status >= 500);
  const retryable =
    isTransientHttpStatus || (status === undefined && isTransientNetworkError(error, safeMessage));

  return new ProviderRequestError(
    status ? `Gemini API error (${status}): ${safeMessage}` : `Gemini API error: ${safeMessage}`,
    { ...diagnostics, retryable, statusCode: status ?? 502 },
  );
}

function extractInteractionUsage(
  usage:
    | {
        total_input_tokens?: number;
        total_output_tokens?: number;
        total_tokens?: number;
        total_thought_tokens?: number;
        total_cached_tokens?: number;
      }
    | undefined,
): AIUsageMetrics | null {
  if (!usage) {
    return null;
  }

  const inputTokens =
    typeof usage.total_input_tokens === "number" ? usage.total_input_tokens : null;
  const outputTokens =
    typeof usage.total_output_tokens === "number" ? usage.total_output_tokens : null;
  const totalTokens = typeof usage.total_tokens === "number" ? usage.total_tokens : null;

  if (inputTokens === null && outputTokens === null && totalTokens === null) {
    return null;
  }

  return {
    inputTokens,
    outputTokens,
    totalTokens,
    thoughtTokens:
      typeof usage.total_thought_tokens === "number" ? usage.total_thought_tokens : null,
    cachedTokens: typeof usage.total_cached_tokens === "number" ? usage.total_cached_tokens : null,
  };
}

function extractInteractionText(interaction: {
  output_text?: string;
  outputs?: Array<{ type?: string; text?: string }>;
}): string | null {
  if (typeof interaction.output_text === "string" && interaction.output_text.trim().length > 0) {
    return interaction.output_text.trim();
  }
  if (Array.isArray(interaction.outputs)) {
    const joined = interaction.outputs
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("")
      .trim();
    if (joined.length > 0) {
      return joined;
    }
  }
  return null;
}

function parseJsonResponseText(rawText: string, stage: GeminiRequestStage): unknown {
  const trimmed = rawText.trim();
  const candidate =
    stage === "plain_text_json_fallback"
      ? (() => {
          const fenceMatch = /^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/i.exec(trimmed);
          return fenceMatch?.[1] ? fenceMatch[1].trim() : trimmed;
        })()
      : trimmed;

  return JSON.parse(candidate);
}

function buildPlainTextJsonPrompt(input: string, schema: Record<string, unknown>): string {
  return [
    input,
    "",
    "CRITICAL OUTPUT FORMAT REQUIREMENT:",
    "Respond with ONLY a single valid JSON object (no markdown fences or explanatory prose) conforming strictly to this JSON structure:",
    JSON.stringify(schema),
  ].join("\n");
}

export function computeRetryDelayMs(
  attemptIndex: number,
  retryAfterMs?: number,
  randomFn: () => number = Math.random,
): number {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(Math.ceil(retryAfterMs), MAX_RETRY_AFTER_MS);
  }
  const baseMs = 1000 * 2 ** Math.max(0, attemptIndex);
  const jitterMs = Math.floor(Math.max(0, Math.min(1, randomFn())) * (baseMs + 1));
  return Math.min(baseMs + jitterMs, 4000);
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new ProviderTimeoutError("Request aborted before retry.");
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new ProviderTimeoutError("Request aborted while waiting to retry."));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface GeminiProviderOptions {
  apiKey?: string;
  defaultModel?: string;
  roleModels?: Partial<Record<AgentModelRole, string>>;
  timeoutMs?: number;
  maxOutputTokens?: number;
  maxRetries?: number;
  enablePlainTextFallback?: boolean;
  pricingTable?: ModelPricingTable | null;
  clientFactory?: (apiKey: string) => Pick<GoogleGenAI, "interactions">;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  randomFn?: () => number;
}

export class GeminiProvider implements LLMProvider {
  readonly name = "gemini" as const;
  private readonly apiKey?: string;
  private readonly defaultModel: string;
  private readonly hasExplicitDefaultModel: boolean;
  private readonly roleModels?: Partial<Record<AgentModelRole, string>>;
  private readonly envAgentModels?: ResolvedAgentModelMap;
  private readonly timeoutMs: number;
  private readonly maxOutputTokens: number;
  private readonly defaultMaxRetries: number;
  private readonly enablePlainTextFallback: boolean;
  private readonly pricingTable?: ModelPricingTable | null;
  private readonly clientFactory: (apiKey: string) => Pick<GoogleGenAI, "interactions">;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly randomFn: () => number;
  private client: Pick<GoogleGenAI, "interactions"> | null = null;

  constructor(options?: GeminiProviderOptions) {
    const envConfig = options?.apiKey !== undefined ? null : getGeminiConfig();
    this.apiKey = options?.apiKey ?? envConfig?.apiKey;
    this.hasExplicitDefaultModel = Boolean(options?.defaultModel);
    this.defaultModel = options?.defaultModel ?? envConfig?.model ?? DEFAULT_GEMINI_MODEL;
    this.roleModels = options?.roleModels;
    this.envAgentModels = envConfig?.agentModels;
    if (this.roleModels) {
      for (const role of AGENT_MODEL_ROLES) {
        const candidate = this.roleModels[role];
        if (candidate && !isValidGeminiModelId(candidate)) {
          throw new ProviderRequestError(
            `Invalid Gemini model configured for role "${role}": "${candidate}".`,
            {
              agentName: role,
              model: candidate,
              statusCode: 400,
              retryable: false,
            },
          );
        }
      }
    }
    this.timeoutMs = options?.timeoutMs ?? envConfig?.timeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;
    this.maxOutputTokens = options?.maxOutputTokens ?? envConfig?.maxOutputTokens ?? 4096;
    this.defaultMaxRetries = Math.min(
      Math.max(options?.maxRetries ?? MAX_GEMINI_RETRIES, 0),
      MAX_GEMINI_RETRIES,
    );
    this.enablePlainTextFallback = options?.enablePlainTextFallback ?? false;
    this.pricingTable = options?.pricingTable;
    this.clientFactory =
      options?.clientFactory ?? ((key: string) => new GoogleGenAI({ apiKey: key }));
    this.sleepFn = options?.sleepFn ?? sleep;
    this.randomFn = options?.randomFn ?? Math.random;
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim().length > 0);
  }

  getConfiguredModel(role?: AgentModelRole): string {
    if (!role) {
      return this.defaultModel;
    }
    const override = this.roleModels?.[role];
    if (override) {
      return override;
    }
    if (this.hasExplicitDefaultModel) {
      return this.defaultModel;
    }
    if (this.envAgentModels?.[role]) {
      return this.envAgentModels[role].model;
    }
    return DEFAULT_AGENT_MODELS[role];
  }

  private getClient(): Pick<GoogleGenAI, "interactions"> {
    if (!this.isConfigured() || !this.apiKey) {
      throw new ProviderNotConfiguredError();
    }
    if (!this.client) {
      this.client = this.clientFactory(this.apiKey);
    }
    return this.client;
  }

  private async executeInteractionStage<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
    params: {
      client: Pick<GoogleGenAI, "interactions">;
      context: ProviderAttemptContext;
      jsonSchema: Record<string, unknown>;
      timeoutMs: number;
      maxRetries: number;
      maxOutputTokens: number;
      overallStartedAt: number;
    },
  ): Promise<StructuredGenerationResult<z.infer<TSchema>>> {
    const {
      client,
      context,
      jsonSchema,
      timeoutMs,
      maxRetries,
      maxOutputTokens,
      overallStartedAt,
    } = params;
    const isStructuredStage = context.requestStage === "structured_output";
    const generationMode: GenerationMode = isStructuredStage
      ? "structured"
      : "plain_text_json_fallback";

    let attempts = 0;
    let retryCount = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts += 1;
      const attemptController = new AbortController();
      const timeoutHandle = setTimeout(() => attemptController.abort(), timeoutMs);
      const onExternalAbort = () => attemptController.abort();
      request.signal?.addEventListener("abort", onExternalAbort, { once: true });

      try {
        const promptInput = isStructuredStage
          ? request.input
          : buildPlainTextJsonPrompt(request.input, jsonSchema);

        const interaction = await client.interactions.create(
          {
            model: context.model,
            system_instruction: request.systemInstruction,
            input: promptInput,
            stream: false,
            store: false,
            ...(isStructuredStage
              ? {
                  response_format: {
                    type: "text",
                    mime_type: "application/json",
                    schema: jsonSchema,
                  },
                }
              : {}),
            generation_config: {
              max_output_tokens: maxOutputTokens,
              temperature: request.temperature ?? 0.2,
            },
          },
          {
            timeout_ms: timeoutMs,
            maxRetries: 0,
            signal: attemptController.signal,
          },
        );

        const errorDiagnostics = {
          agentName: context.agentName,
          model: context.model,
          requestStage: context.requestStage,
          schemaId: context.schemaId,
        };

        if (interaction.status === "failed") {
          const errorSummary =
            interaction.errors
              ?.map((err) => err.message)
              .filter(Boolean)
              .join("; ") || "Gemini interaction returned failed status.";
          throw new ProviderRequestError(sanitizeProviderMessage(errorSummary), {
            ...errorDiagnostics,
            retryable: true,
            statusCode: 502,
          });
        }

        const rawText = extractInteractionText(
          interaction as {
            output_text?: string;
            outputs?: Array<{ type?: string; text?: string }>;
          },
        );

        if (!rawText) {
          throw new ProviderInvalidResponseError(
            "Gemini response did not include structured JSON text.",
            { ...errorDiagnostics, retryable: false },
          );
        }

        let parsedJson: unknown;
        try {
          parsedJson = parseJsonResponseText(rawText, context.requestStage);
        } catch (parseError) {
          throw new ProviderInvalidResponseError("Gemini returned malformed JSON.", {
            ...errorDiagnostics,
            retryable: false,
            cause: parseError,
          });
        }

        const validated = request.outputSchema.safeParse(parsedJson);
        if (!validated.success) {
          const issueText = validated.error.issues
            .slice(0, 5)
            .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
            .join("; ");
          throw new ProviderInvalidResponseError(
            `Gemini JSON failed Zod schema validation: ${issueText}`,
            { ...errorDiagnostics, retryable: false, cause: validated.error },
          );
        }

        const usage = extractInteractionUsage(interaction.usage);
        const estimatedCost = calculateEstimatedCost(context.model, usage, this.pricingTable);
        const durationMs = Date.now() - overallStartedAt;

        logger.info("Gemini interaction completed", {
          agentName: context.agentName ?? "unknown",
          model: context.model,
          requestStage: context.requestStage,
          generationMode,
          schemaId: context.schemaId,
          interactionId: interaction.id,
          durationMs,
          attempts,
          retryCount,
          totalTokens: usage?.totalTokens ?? null,
        });

        return {
          output: validated.data,
          model: context.model,
          provider: "gemini",
          generationMode,
          interactionId: interaction.id ?? null,
          usage,
          estimatedCost,
          durationMs,
          attempts,
          retryCount,
          isMock: false,
        };
      } catch (rawError) {
        const timedOut = attemptController.signal.aborted && !request.signal?.aborted;
        const classified = classifyProviderError(rawError, { ...context, timedOut });
        classified.setAttemptSummary(attempts, retryCount);
        const canRetry = classified.retryable && attempt < maxRetries && !request.signal?.aborted;

        logger.warn("Gemini interaction attempt failed", {
          agentName: context.agentName ?? "unknown",
          model: context.model,
          requestStage: context.requestStage,
          schemaId: context.schemaId,
          schemaSummary: context.schemaSummary,
          statusCode: classified.statusCode ?? null,
          providerErrorCode: classified.providerErrorCode ?? null,
          attempt: attempts,
          maxAttempts: maxRetries + 1,
          attempts,
          retryCount,
          code: classified.code,
          retryable: classified.retryable,
          willRetry: canRetry,
        });

        if (!canRetry) {
          throw classified;
        }

        retryCount += 1;
        const delayMs = computeRetryDelayMs(attempt, classified.retryAfterMs, this.randomFn);

        if (request.onRetry) {
          await Promise.resolve(
            request.onRetry({
              attempt: attempts,
              nextAttempt: attempts + 1,
              maxAttempts: maxRetries + 1,
              retryCount,
              delayMs,
              statusCode: classified.statusCode,
              code: classified.code,
              providerErrorCode: classified.providerErrorCode,
              errorMessage: classified.message,
              model: context.model,
              agentName: context.agentName,
              requestStage: context.requestStage,
              schemaId: context.schemaId,
            }),
          ).catch((hookError) => {
            logger.warn("onRetry progress callback failed", {
              agentName: context.agentName ?? "unknown",
              model: context.model,
              errorMessage: hookError instanceof Error ? hookError.message : String(hookError),
            });
          });
        }

        await this.sleepFn(delayMs, request.signal);
      } finally {
        clearTimeout(timeoutHandle);
        request.signal?.removeEventListener("abort", onExternalAbort);
      }
    }

    throw new ProviderRequestError("Gemini request exhausted bounded retry budget.", {
      agentName: context.agentName,
      model: context.model,
      requestStage: context.requestStage,
      schemaId: context.schemaId,
      attempts,
      retryCount,
    });
  }

  async generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<StructuredGenerationResult<z.infer<TSchema>>> {
    const client = this.getClient();
    const model =
      request.model ?? (request.role ? this.getConfiguredModel(request.role) : this.defaultModel);
    const schemaId = request.schemaId ?? "zod.inferred";
    if (!isValidGeminiModelId(model)) {
      throw new ProviderRequestError(`Invalid Gemini model identifier: "${model}".`, {
        agentName: request.agentName,
        model,
        requestStage: "structured_output",
        schemaId,
        statusCode: 400,
        retryable: false,
      });
    }
    const timeoutMs = request.timeoutMs ?? this.timeoutMs;
    const maxRetries = Math.min(
      Math.max(request.maxRetries ?? this.defaultMaxRetries, 0),
      MAX_GEMINI_RETRIES,
    );
    const maxOutputTokens = request.maxOutputTokens ?? this.maxOutputTokens;
    const jsonSchema = request.providerSchema
      ? (stripUnsupportedJsonSchemaKeys(request.providerSchema) as Record<string, unknown>)
      : toGeminiJsonSchema(request.outputSchema);
    const schemaSummary = summarizeJsonSchema(jsonSchema, schemaId);
    const overallStartedAt = Date.now();
    const allowFallback = request.allowPlainTextFallback ?? this.enablePlainTextFallback;

    const structuredContext: ProviderAttemptContext = {
      agentName: request.agentName,
      model,
      requestStage: "structured_output",
      schemaId,
      schemaSummary,
    };

    try {
      return await this.executeInteractionStage(request, {
        client,
        context: structuredContext,
        jsonSchema,
        timeoutMs,
        maxRetries,
        maxOutputTokens,
        overallStartedAt,
      });
    } catch (error) {
      if (
        allowFallback &&
        error instanceof ProviderSchemaRejectedError &&
        !request.signal?.aborted
      ) {
        logger.warn("Structured output rejected by Gemini; retrying with strict JSON fallback", {
          agentName: request.agentName ?? "unknown",
          model,
          requestStage: "structured_output",
          schemaId,
          statusCode: error.statusCode ?? 400,
          providerErrorCode: error.providerErrorCode ?? null,
        });

        return await this.executeInteractionStage(request, {
          client,
          context: {
            agentName: request.agentName,
            model,
            requestStage: "plain_text_json_fallback",
            schemaId,
            schemaSummary,
          },
          jsonSchema,
          timeoutMs,
          maxRetries: 0,
          maxOutputTokens,
          overallStartedAt,
        });
      }

      throw error;
    }
  }
}
