import { z } from "zod";
import { getGeminiConfig } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import type { AIUsageMetrics, CostEstimate } from "./types";

const logger = createLogger("ai.pricing");

const modelPricingSchema = z.object({
  inputPer1MTokensUsd: z.number().nonnegative(),
  outputPer1MTokensUsd: z.number().nonnegative(),
});

const pricingMapSchema = z.record(z.string(), modelPricingSchema);

export type ModelPricingTable = z.infer<typeof pricingMapSchema>;

/**
 * Parses optional GEMINI_PRICING_JSON into a validated model pricing lookup table.
 * Returns null if no pricing configuration is provided (never hardcodes assumed prices).
 */
export function loadConfiguredPricingTable(rawPricingJson?: string): ModelPricingTable | null {
  const source = rawPricingJson ?? getGeminiConfig().pricingJson;
  if (!source) {
    return null;
  }

  try {
    const parsedJson: unknown = JSON.parse(source);
    const validated = pricingMapSchema.safeParse(parsedJson);
    if (!validated.success) {
      logger.warn("Ignoring invalid GEMINI_PRICING_JSON configuration", {
        issues: validated.error.issues.map((issue) => issue.message),
      });
      return null;
    }
    return validated.data;
  } catch {
    logger.warn("Ignoring malformed GEMINI_PRICING_JSON JSON string");
    return null;
  }
}

/**
 * Calculates an explicitly marked estimated USD cost only when both actual token counts
 * and a configured model pricing entry exist. Never fabricates pricing or token figures.
 */
export function calculateEstimatedCost(
  model: string,
  usage: AIUsageMetrics | null,
  pricingTable?: ModelPricingTable | null,
): CostEstimate | null {
  if (!usage || usage.inputTokens === null || usage.outputTokens === null) {
    return null;
  }

  const resolvedTable = pricingTable === undefined ? loadConfiguredPricingTable() : pricingTable;
  if (!resolvedTable) {
    return null;
  }

  const modelRate = resolvedTable[model];
  if (!modelRate) {
    return null;
  }

  const inputCost = (usage.inputTokens / 1_000_000) * modelRate.inputPer1MTokensUsd;
  const outputCost = (usage.outputTokens / 1_000_000) * modelRate.outputPer1MTokensUsd;
  const estimatedCostUsd = Number((inputCost + outputCost).toFixed(8));

  return {
    isEstimated: true,
    currency: "USD",
    estimatedCostUsd,
    pricingSource: "configured_pricing_table",
  };
}
