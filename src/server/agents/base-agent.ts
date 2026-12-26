import { z } from "zod";
import { createLogger } from "@/lib/logger";
import {
  type AgentModelRole,
  AIProviderError,
  type LLMProvider,
  type ProviderRetryEvent,
} from "@/server/ai/types";
import type { ProviderJsonSchema } from "./agent-schemas";
import type {
  AgentExecutionResult,
  AgentIdentity,
  AgentObservabilityMetadata,
} from "./agent-types";

export interface AgentExecutionOptions {
  provider: LLMProvider;
  model?: string;
  allowPlainTextFallback?: boolean;
  maxOutputTokens?: number;
  temperature?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  onRetry?: (event: ProviderRetryEvent) => void | Promise<void>;
}

export class AgentExecutionError extends Error {
  readonly metadata: AgentObservabilityMetadata;
  readonly retryable: boolean;

  constructor(
    message: string,
    metadata: AgentObservabilityMetadata,
    retryable: boolean,
    cause?: unknown,
  ) {
    super(message, { cause });
    this.name = "AgentExecutionError";
    this.metadata = metadata;
    this.retryable = retryable;
  }
}

/**
 * Base class for specialized ForgePilot agents enforcing typed input/output Zod validation,
 * dedicated system instructions, execution timing, and structured logging.
 */
export abstract class BaseAgent<TInputSchema extends z.ZodType, TOutputSchema extends z.ZodType> {
  abstract readonly identity: AgentIdentity;
  abstract readonly systemInstruction: string;
  abstract readonly inputSchema: TInputSchema;
  abstract readonly outputSchema: TOutputSchema;
  readonly schemaId?: string;
  readonly providerSchema?: ProviderJsonSchema;

  protected abstract buildUserPrompt(input: z.infer<TInputSchema>): string;
  protected abstract summarizeOutput(output: z.infer<TOutputSchema>): string;

  protected normalizeOutput(params: {
    output: z.infer<TOutputSchema>;
    input: z.infer<TInputSchema>;
    context: {
      model: string;
      attempts: number;
      retryCount: number;
      requestStage: string;
    };
  }): z.infer<TOutputSchema> {
    return params.output;
  }

  async execute(
    rawInput: z.infer<TInputSchema>,
    options: AgentExecutionOptions,
  ): Promise<AgentExecutionResult<z.infer<TOutputSchema>>> {
    const logger = createLogger(`agent.${this.identity.role}`);
    const startedAt = new Date();
    const startMs = Date.now();
    const modelRole: AgentModelRole | undefined =
      this.identity.role === "coordinator" ? undefined : this.identity.role;
    const resolvedModel = options.model ?? options.provider.getConfiguredModel(modelRole);

    const parsedInput = this.inputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      const completedAt = new Date();
      const message = `Invalid input for ${this.identity.name}: ${parsedInput.error.message}`;
      const metadata: AgentObservabilityMetadata = {
        agentId: this.identity.id,
        role: this.identity.role,
        status: "failed",
        model: resolvedModel,
        provider: options.provider.name,
        interactionId: null,
        durationMs: Math.max(1, Date.now() - startMs),
        attempts: 1,
        retryCount: 0,
        usage: null,
        estimatedCost: null,
        retryState: null,
        isMock: options.provider.name === "mock",
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
        errorMessage: message,
      };
      logger.error("Agent input validation failed", { agentId: this.identity.id });
      throw new AgentExecutionError(message, metadata, false, parsedInput.error);
    }

    logger.info("Agent execution started", {
      agentId: this.identity.id,
      model: resolvedModel,
      provider: options.provider.name,
    });

    try {
      const userPrompt = this.buildUserPrompt(parsedInput.data);
      const generation = await options.provider.generateStructured({
        role: modelRole,
        model: resolvedModel,
        agentName: this.identity.id,
        schemaId: this.schemaId,
        providerSchema: this.providerSchema,
        systemInstruction: this.systemInstruction,
        input: userPrompt,
        outputSchema: this.outputSchema,
        allowPlainTextFallback: options.allowPlainTextFallback,
        maxOutputTokens: options.maxOutputTokens,
        temperature: options.temperature ?? 0.2,
        maxRetries: options.maxRetries,
        signal: options.signal,
        onRetry: options.onRetry,
      });

      const normalizedOutput = this.normalizeOutput({
        output: generation.output,
        input: parsedInput.data,
        context: {
          model: generation.model,
          attempts: generation.attempts,
          retryCount: generation.retryCount,
          requestStage:
            generation.generationMode === "plain_text_json_fallback"
              ? "plain_text_json_fallback"
              : "structured_output",
        },
      });

      const completedAt = new Date();
      const summary = this.summarizeOutput(normalizedOutput);
      const metadata: AgentObservabilityMetadata = {
        agentId: this.identity.id,
        role: this.identity.role,
        status: "completed",
        model: generation.model,
        provider: generation.provider,
        generationMode: generation.generationMode,
        ...(this.schemaId ? { schemaId: this.schemaId } : {}),
        interactionId: generation.interactionId,
        durationMs: generation.durationMs,
        attempts: generation.attempts,
        retryCount: generation.retryCount,
        usage: generation.usage,
        estimatedCost: generation.estimatedCost,
        retryState: null,
        isMock: generation.isMock,
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
      };

      logger.info("Agent execution completed", {
        agentId: this.identity.id,
        model: generation.model,
        generationMode: generation.generationMode,
        durationMs: generation.durationMs,
        attempts: generation.attempts,
        retryCount: generation.retryCount,
        totalTokens: generation.usage?.totalTokens ?? null,
      });

      return {
        status: "completed",
        output: normalizedOutput,
        summary,
        metadata,
      };
    } catch (error) {
      const completedAt = new Date();
      const durationMs = Math.max(1, Date.now() - startMs);
      const isProviderError = error instanceof AIProviderError;
      const failedModel = isProviderError && error.model ? error.model : resolvedModel;
      const retryCount = isProviderError ? error.retryCount : 0;
      const attempts = isProviderError ? error.attempts : 1;
      const errorMessage =
        error instanceof Error ? error.message : "Unknown agent execution failure.";

      const metadata: AgentObservabilityMetadata = {
        agentId: this.identity.id,
        role: this.identity.role,
        status: "failed",
        model: failedModel,
        provider: options.provider.name,
        interactionId: null,
        durationMs,
        attempts,
        retryCount,
        usage: null,
        estimatedCost: null,
        retryState: null,
        isMock: options.provider.name === "mock",
        startedAt: startedAt.toISOString(),
        completedAt: completedAt.toISOString(),
        ...(isProviderError
          ? {
              errorCode: error.code,
              ...(error.providerErrorCode ? { providerErrorCode: error.providerErrorCode } : {}),
              ...(error.statusCode ? { statusCode: error.statusCode } : {}),
              ...(error.requestStage ? { requestStage: error.requestStage } : {}),
              schemaId: error.schemaId ?? this.schemaId,
            }
          : this.schemaId
            ? { schemaId: this.schemaId }
            : {}),
        errorMessage,
      };

      logger.error("Agent execution failed", {
        agentId: this.identity.id,
        model: failedModel,
        durationMs,
        attempts,
        retryCount,
        errorCode: isProviderError ? error.code : "AGENT_EXECUTION_ERROR",
        statusCode: isProviderError ? (error.statusCode ?? null) : null,
        providerErrorCode: isProviderError ? (error.providerErrorCode ?? null) : null,
        requestStage: isProviderError ? (error.requestStage ?? null) : null,
        schemaId: isProviderError
          ? (error.schemaId ?? this.schemaId ?? null)
          : (this.schemaId ?? null),
        errorMessage,
      });

      throw new AgentExecutionError(
        errorMessage,
        metadata,
        isProviderError ? error.retryable : false,
        error,
      );
    }
  }
}
