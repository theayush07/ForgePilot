import { createLogger } from "@/lib/logger";
import type { AIUsageMetrics, CostEstimate, GenerationMode, LLMProvider } from "@/server/ai/types";
import {
  SUMMARIZER_PROVIDER_JSON_SCHEMA,
  SUMMARIZER_PROVIDER_SCHEMA_ID,
  summarizerOutputSchema,
} from "./agent-schemas";

const logger = createLogger("agent.summarizer");

export interface SummarizeEngineeringRunInput {
  taskTitle: string;
  subtaskCount: number;
  complexity: string;
  componentCount: number;
  patchCount: number;
  reviewVerdict: string;
  findingCount: number;
  testCaseCount: number;
}

export interface SummarizerResult {
  headline: string;
  summaryText: string;
  model: string;
  provider: "gemini" | "mock";
  generationMode: GenerationMode;
  durationMs: number;
  attempts: number;
  retryCount: number;
  usage: AIUsageMetrics | null;
  estimatedCost: CostEstimate | null;
}

/**
 * Generates a lightweight engineering run summary using the dedicated `summarizer` model
 * (defaulting to `gemini-3.5-flash-lite`) via Interactions API and strict Zod validation.
 */
export async function summarizeEngineeringRun(
  input: SummarizeEngineeringRunInput,
  options: {
    provider: LLMProvider;
    model?: string;
    signal?: AbortSignal;
  },
): Promise<SummarizerResult> {
  const model = options.model ?? options.provider.getConfiguredModel("summarizer");

  const generation = await options.provider.generateStructured({
    role: "summarizer",
    model,
    agentName: "forgepilot.summarizer.v1",
    schemaId: SUMMARIZER_PROVIDER_SCHEMA_ID,
    providerSchema: SUMMARIZER_PROVIDER_JSON_SCHEMA,
    systemInstruction: [
      "You are the ForgePilot Lightweight Run Summarizer.",
      "Produce a concise, accurate executive headline and a 1-2 sentence factual summary strictly from the provided counts and verdict.",
      "Never invent unverified metrics, test passes, or repository paths.",
    ].join("\n"),
    input: JSON.stringify(input, null, 2),
    outputSchema: summarizerOutputSchema,
    maxOutputTokens: 512,
    temperature: 0.1,
    signal: options.signal,
  });

  logger.info("Lightweight run summary generated", {
    model: generation.model,
    generationMode: generation.generationMode,
    durationMs: generation.durationMs,
    attempts: generation.attempts,
    retryCount: generation.retryCount,
    totalTokens: generation.usage?.totalTokens ?? null,
  });

  return {
    headline: generation.output.headline,
    summaryText: generation.output.summaryText,
    model: generation.model,
    provider: generation.provider,
    generationMode: generation.generationMode,
    durationMs: generation.durationMs,
    attempts: generation.attempts,
    retryCount: generation.retryCount,
    usage: generation.usage,
    estimatedCost: generation.estimatedCost,
  };
}
