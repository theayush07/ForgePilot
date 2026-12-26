export type AgentModelRole =
  "planner" | "architect" | "developer" | "reviewer" | "tester" | "summarizer";

export type ModelResolutionSource =
  "override" | "role_env" | "gemini_model_fallback" | "role_default";

export const AGENT_MODEL_ROLES: readonly AgentModelRole[] = [
  "planner",
  "architect",
  "developer",
  "reviewer",
  "tester",
  "summarizer",
] as const;

export const AGENT_MODEL_ENV_KEYS: Record<AgentModelRole, string> = {
  planner: "GEMINI_MODEL_PLANNER",
  architect: "GEMINI_MODEL_ARCHITECT",
  developer: "GEMINI_MODEL_DEVELOPER",
  reviewer: "GEMINI_MODEL_REVIEWER",
  tester: "GEMINI_MODEL_TESTER",
  summarizer: "GEMINI_MODEL_SUMMARIZER",
};

export const DEFAULT_AGENT_MODELS: Record<AgentModelRole, string> = {
  planner: "gemini-helium",
  architect: "gemini-helium",
  developer: "gemini-helium",
  reviewer: "gemini-helium",
  tester: "gemini-3.5-flash-lite",
  summarizer: "gemini-3.5-flash-lite",
};

export const GEMINI_MODEL_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

export function isValidGeminiModelId(model: string): boolean {
  const trimmed = model.trim();
  return trimmed.length >= 3 && trimmed.length <= 100 && GEMINI_MODEL_ID_PATTERN.test(trimmed);
}

export interface AgentModelEnvInput {
  GEMINI_MODEL?: string;
  GEMINI_MODEL_DEFAULT?: string;
  GEMINI_MODEL_PLANNER?: string;
  GEMINI_MODEL_ARCHITECT?: string;
  GEMINI_MODEL_DEVELOPER?: string;
  GEMINI_MODEL_REVIEWER?: string;
  GEMINI_MODEL_TESTER?: string;
  GEMINI_MODEL_SUMMARIZER?: string;
}

export interface ResolvedAgentModelEntry {
  role: AgentModelRole;
  model: string;
  envKey: string;
  source: ModelResolutionSource;
}

export type ResolvedAgentModelMap = Record<AgentModelRole, ResolvedAgentModelEntry>;

function readNonEmptyModel(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (!isValidGeminiModelId(trimmed)) {
    throw new Error(`Invalid Gemini model identifier configured: "${trimmed}".`);
  }
  return trimmed;
}

/**
 * Resolves the Gemini model for a given role cleanly with precedence:
 * 1. Explicit call override
 * 2. Role-specific environment variable (`GEMINI_MODEL_<ROLE>`)
 * 3. Backward-compatible global `GEMINI_MODEL` (or `GEMINI_MODEL_DEFAULT`) fallback
 * 4. Built-in per-role Free-tier default (`gemini-helium` / `gemini-3.5-flash-lite`)
 */
export function resolveAgentModel(
  role: AgentModelRole,
  env: AgentModelEnvInput,
  explicitOverride?: string,
): ResolvedAgentModelEntry {
  const envKey = AGENT_MODEL_ENV_KEYS[role];

  const overrideModel = readNonEmptyModel(explicitOverride);
  if (overrideModel) {
    return { role, model: overrideModel, envKey, source: "override" };
  }

  const roleEnvRaw = env[envKey as keyof AgentModelEnvInput];
  const roleEnvModel = readNonEmptyModel(roleEnvRaw);
  if (roleEnvModel) {
    return { role, model: roleEnvModel, envKey, source: "role_env" };
  }

  const globalFallbackModel =
    readNonEmptyModel(env.GEMINI_MODEL) ?? readNonEmptyModel(env.GEMINI_MODEL_DEFAULT);
  if (globalFallbackModel) {
    return { role, model: globalFallbackModel, envKey, source: "gemini_model_fallback" };
  }

  return {
    role,
    model: DEFAULT_AGENT_MODELS[role],
    envKey,
    source: "role_default",
  };
}

/**
 * Resolves models across all six ForgePilot AI roles without reading or exposing secrets.
 */
export function resolveAllAgentModels(
  env: AgentModelEnvInput,
  overrides?: Partial<Record<AgentModelRole, string>>,
): ResolvedAgentModelMap {
  return {
    planner: resolveAgentModel("planner", env, overrides?.planner),
    architect: resolveAgentModel("architect", env, overrides?.architect),
    developer: resolveAgentModel("developer", env, overrides?.developer),
    reviewer: resolveAgentModel("reviewer", env, overrides?.reviewer),
    tester: resolveAgentModel("tester", env, overrides?.tester),
    summarizer: resolveAgentModel("summarizer", env, overrides?.summarizer),
  };
}

export function extractUniqueConfiguredModels(agentModels: ResolvedAgentModelMap): string[] {
  return Array.from(new Set(AGENT_MODEL_ROLES.map((role) => agentModels[role].model)));
}
