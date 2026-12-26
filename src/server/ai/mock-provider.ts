import { z } from "zod";
import {
  type AgentModelRole,
  type AIUsageMetrics,
  type GenerationMode,
  type LLMProvider,
  ProviderInvalidResponseError,
  type StructuredGenerationRequest,
  type StructuredGenerationResult,
} from "./types";

export type MockResponseFactory = (
  request: StructuredGenerationRequest<z.ZodType>,
  callIndex: number,
) => unknown | Promise<unknown>;

export interface MockProviderOptions {
  model?: string;
  roleModels?: Partial<Record<AgentModelRole, string>>;
  configured?: boolean;
  generationMode?: GenerationMode;
  usage?: AIUsageMetrics | null;
  handler: MockResponseFactory;
}

/**
 * Deterministic test-only LLMProvider implementation.
 * Explicitly sets `isMock: true` and must never be used as live AI output in production routes.
 */
export class MockLLMProvider implements LLMProvider {
  readonly name = "mock" as const;
  private readonly model: string;
  private readonly roleModels?: Partial<Record<AgentModelRole, string>>;
  private readonly configured: boolean;
  private readonly generationMode: GenerationMode;
  private readonly usage: AIUsageMetrics | null;
  private readonly handler: MockResponseFactory;
  calls: Array<StructuredGenerationRequest<z.ZodType>> = [];

  constructor(options: MockProviderOptions) {
    this.model = options.model ?? "mock-gemini-test";
    this.roleModels = options.roleModels;
    this.configured = options.configured ?? true;
    this.generationMode = options.generationMode ?? "structured";
    this.usage = options.usage ?? null;
    this.handler = options.handler;
  }

  isConfigured(): boolean {
    return this.configured;
  }

  getConfiguredModel(role?: AgentModelRole): string {
    if (role && this.roleModels?.[role]) {
      return this.roleModels[role]!;
    }
    return this.model;
  }

  async generateStructured<TSchema extends z.ZodType>(
    request: StructuredGenerationRequest<TSchema>,
  ): Promise<StructuredGenerationResult<z.infer<TSchema>>> {
    const callIndex = this.calls.length;
    this.calls.push(request);
    const startedAt = Date.now();
    const resolvedModel =
      request.model ?? (request.role ? this.getConfiguredModel(request.role) : this.model);

    const schemaId = request.schemaId ?? "zod.inferred";
    const requestStage =
      this.generationMode === "structured" ? "structured_output" : "plain_text_json_fallback";
    const rawOutput = await this.handler(request, callIndex);
    const validated = request.outputSchema.safeParse(rawOutput);
    if (!validated.success) {
      throw new ProviderInvalidResponseError(
        `Mock provider response failed schema validation: ${validated.error.message}`,
        {
          agentName: request.agentName,
          model: resolvedModel,
          requestStage,
          schemaId,
          attempts: 1,
          retryCount: 0,
          retryable: false,
          cause: validated.error,
        },
      );
    }

    return {
      output: validated.data,
      model: resolvedModel,
      provider: "mock",
      generationMode: this.generationMode,
      interactionId: `mock-interaction-${callIndex + 1}`,
      usage: this.usage,
      estimatedCost: null,
      durationMs: Math.max(1, Date.now() - startedAt),
      attempts: 1,
      retryCount: 0,
      isMock: true,
    };
  }
}
