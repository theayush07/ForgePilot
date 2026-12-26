import type { GoogleGenAI } from "@google/genai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockGetUserProjectById,
  mockCreatePendingAgentRun,
  mockTransitionRunToRunning,
  mockResumeFailedRunToRunning,
  mockGetOwnedAgentRunForRetry,
  mockStartAgentTask,
  mockUpdateAgentTaskRetryProgress,
  mockCompleteAgentTaskWithMessage,
  mockFailAgentTaskWithMessage,
  mockPersistGeneratedPatches,
  mockPersistCodeReview,
  mockRecordAgentMessage,
  mockCompleteAgentRun,
  mockFailAgentRun,
} = vi.hoisted(() => ({
  mockGetUserProjectById: vi.fn(),
  mockCreatePendingAgentRun: vi.fn(),
  mockTransitionRunToRunning: vi.fn(),
  mockResumeFailedRunToRunning: vi.fn(),
  mockGetOwnedAgentRunForRetry: vi.fn(),
  mockStartAgentTask: vi.fn(),
  mockUpdateAgentTaskRetryProgress: vi.fn(),
  mockCompleteAgentTaskWithMessage: vi.fn(),
  mockFailAgentTaskWithMessage: vi.fn(),
  mockPersistGeneratedPatches: vi.fn(),
  mockPersistCodeReview: vi.fn(),
  mockRecordAgentMessage: vi.fn(),
  mockCompleteAgentRun: vi.fn(),
  mockFailAgentRun: vi.fn(),
}));

vi.mock("@/server/projects/service", () => ({
  getUserProjectById: mockGetUserProjectById,
}));

vi.mock("@/server/agents/execution-context", () => ({
  createPendingAgentRun: mockCreatePendingAgentRun,
  transitionRunToRunning: mockTransitionRunToRunning,
  resumeFailedRunToRunning: mockResumeFailedRunToRunning,
  getOwnedAgentRunForRetry: mockGetOwnedAgentRunForRetry,
  startAgentTask: mockStartAgentTask,
  updateAgentTaskRetryProgress: mockUpdateAgentTaskRetryProgress,
  completeAgentTaskWithMessage: mockCompleteAgentTaskWithMessage,
  failAgentTaskWithMessage: mockFailAgentTaskWithMessage,
  persistGeneratedPatches: mockPersistGeneratedPatches,
  persistTesterPatches: vi.fn().mockResolvedValue([]),
  persistCodeReview: mockPersistCodeReview,
  recordAgentMessage: mockRecordAgentMessage,
  completeAgentRun: mockCompleteAgentRun,
  failAgentRun: mockFailAgentRun,
  RunStateTransitionError: class RunStateTransitionError extends Error {},
}));

import { getEnvironmentReadiness, getGeminiConfig } from "@/lib/env";
import {
  ARCHITECT_PROVIDER_JSON_SCHEMA,
  ARCHITECT_PROVIDER_SCHEMA_ID,
  architectOutputSchema,
  PLANNER_PROVIDER_JSON_SCHEMA,
  PLANNER_PROVIDER_SCHEMA_ID,
  plannerOutputSchema,
  TESTER_PROVIDER_JSON_SCHEMA,
  TESTER_PROVIDER_SCHEMA_ID,
  testerOutputSchema,
} from "@/server/agents/agent-schemas";
import { CoordinatorAgent } from "@/server/agents/coordinator";
import { summarizeEngineeringRun } from "@/server/agents/summarizer";
import { GeminiProvider } from "@/server/ai/gemini-provider";
import {
  DEFAULT_AGENT_MODELS,
  isValidGeminiModelId,
  resolveAgentModel,
  resolveAllAgentModels,
} from "@/server/ai/model-config";
import { ProviderRequestError } from "@/server/ai/types";

const SAMPLE_PLAN = {
  taskTitle: "Calculate Discount Hardening",
  objective: "Fix percentage math and input guards cleanly.",
  complexity: "low" as const,
  requirements: ["Validate price >= 0", "Validate percent in [0, 100]"],
  subtasks: [
    {
      id: "task-1",
      title: "Fix percentage divisor",
      description: "Divide discountPercent by 100 safely.",
      priority: "high" as const,
    },
  ],
  risks: [],
  assumptions: [],
  openQuestions: [],
};

const SAMPLE_ARCH = {
  architectureSummary: "Pure TypeScript utility function with explicit boundary throws.",
  components: [
    { name: "calculateDiscount", responsibility: "Validates inputs and computes price." },
  ],
  apiChanges: [],
  databaseChanges: [],
  dataFlows: ["Caller passes price and percent -> validator guards -> returns rounded price"],
  securityConsiderations: ["Reject NaN and Infinity numbers."],
  tradeoffs: ["Throwing RangeError vs returning Result tuple"],
  implementationSteps: ["Update src/lib/discount.ts cleanly."],
};

const SAMPLE_DEV = {
  implementationSummary: "Updated discount formula and added finite bounds checks.",
  affectedFiles: ["src/lib/discount.ts"],
  patches: [
    {
      filePath: "src/lib/discount.ts",
      operation: "update" as const,
      unifiedDiff:
        "--- a/src/lib/discount.ts\n+++ b/src/lib/discount.ts\n@@ -1,5 +1,6 @@\n export function calculateDiscount(price: number, discountPercent: number): number {\n-  return price - (price * discountPercent);\n+  if (!Number.isFinite(price) || price < 0) throw new RangeError('Invalid price');\n+  return price * (1 - discountPercent / 100);\n }",
      rationale: "Correct percentage multiplier and reject invalid inputs.",
      riskLevel: "low" as const,
      relatedTasks: ["task-1"],
    },
  ],
  potentialRegressions: ["Callers previously passing decimal fractions must pass 0-100."],
  recommendedDependencies: [],
  configurationChanges: [],
};

const SAMPLE_REV = {
  reviewSummary: "Discount logic and range validation are sound.",
  verdict: "approved" as const,
  findings: [],
  unsupportedAssumptions: [],
};

const SAMPLE_TESTER = {
  testSummary: "Unit tests verify zero, bounds, and NaN rejection.",
  testCases: [
    {
      name: "computes 20% discount accurately",
      testType: "unit" as const,
      description: "Calls calculateDiscount(100, 20) and checks 80.",
      expectedResult: "Returns 80",
      priority: "high" as const,
    },
  ],
  proposedTestFiles: [
    {
      filePath: "src/lib/discount.test.ts",
      operation: "create" as const,
      fileContent:
        "import { describe, expect, it } from 'vitest';\nimport { calculateDiscount } from './discount';\ndescribe('calculateDiscount', () => {\n  it('computes 20% discount accurately', () => {\n    expect(calculateDiscount(100, 20)).toBe(80);\n  });\n});\n",
      rationale: "Creates unit test coverage for calculateDiscount.",
    },
  ],
  edgeCases: ["NaN inputs", "100% discount"],
  regressionRisks: [],
};

const ORIGINAL_ENV = { ...process.env };

describe("Multi-model configuration, fallback, and per-agent persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUserProjectById.mockResolvedValue({
      id: "proj-1",
      userId: "user-1",
      name: "ForgePilot",
      slug: "forgepilot",
      description: null,
      defaultBranch: "main",
    });
    mockCreatePendingAgentRun.mockResolvedValue({ id: "run-mm-1", status: "pending" });
    mockTransitionRunToRunning.mockResolvedValue({ id: "run-mm-1", status: "running" });
    mockResumeFailedRunToRunning.mockResolvedValue({ id: "run-mm-failed", status: "running" });
    mockStartAgentTask.mockImplementation(async (p: { role: string }) => ({
      id: `task-${p.role}`,
      role: p.role,
      status: "running",
      attempt: 1,
      startedAt: new Date("2026-12-21T16:00:00.000Z"),
    }));
    mockCompleteAgentTaskWithMessage.mockResolvedValue({ status: "completed" });
    mockPersistGeneratedPatches.mockResolvedValue([]);
    mockPersistCodeReview.mockResolvedValue({ id: "rev-1" });
    mockCompleteAgentRun.mockResolvedValue({ id: "run-mm-1", status: "completed" });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("defaults Planner..Reviewer to gemini-helium and Tester/Summarizer to gemini-3.5-flash-lite", () => {
    const resolved = resolveAllAgentModels({});

    expect(resolved.planner).toMatchObject({ model: "gemini-helium", source: "role_default" });
    expect(resolved.architect).toMatchObject({ model: "gemini-helium", source: "role_default" });
    expect(resolved.developer).toMatchObject({ model: "gemini-helium", source: "role_default" });
    expect(resolved.reviewer).toMatchObject({ model: "gemini-helium", source: "role_default" });
    expect(resolved.tester).toMatchObject({
      model: "gemini-3.5-flash-lite",
      source: "role_default",
    });
    expect(resolved.summarizer).toMatchObject({
      model: "gemini-3.5-flash-lite",
      source: "role_default",
    });
  });

  it("preserves GEMINI_MODEL as a backward-compatible fallback when role env vars are unset", () => {
    const fallbackOnly = resolveAllAgentModels({ GEMINI_MODEL: "gemini-3.8-flash" });
    for (const role of Object.keys(DEFAULT_AGENT_MODELS) as Array<
      keyof typeof DEFAULT_AGENT_MODELS
    >) {
      expect(fallbackOnly[role]).toMatchObject({
        model: "gemini-3.8-flash",
        source: "gemini_model_fallback",
      });
    }

    const mixed = resolveAllAgentModels({
      GEMINI_MODEL: "gemini-3.8-flash",
      GEMINI_MODEL_PLANNER: "gemini-helium",
      GEMINI_MODEL_TESTER: "gemini-3.5-flash-lite",
    });
    expect(mixed.planner).toMatchObject({ model: "gemini-helium", source: "role_env" });
    expect(mixed.architect).toMatchObject({
      model: "gemini-3.8-flash",
      source: "gemini_model_fallback",
    });
    expect(mixed.tester).toMatchObject({ model: "gemini-3.5-flash-lite", source: "role_env" });
  });

  it("reads role environment variables through getGeminiConfig and never exposes API keys", () => {
    process.env.GEMINI_API_KEY = "secret-key-should-never-appear-in-readiness";
    process.env.GEMINI_MODEL = "gemini-3.8-flash";
    process.env.GEMINI_MODEL_PLANNER = "gemini-helium";
    process.env.GEMINI_MODEL_ARCHITECT = "gemini-helium";
    process.env.GEMINI_MODEL_DEVELOPER = "gemini-helium";
    process.env.GEMINI_MODEL_REVIEWER = "gemini-helium";
    process.env.GEMINI_MODEL_TESTER = "gemini-3.5-flash-lite";
    process.env.GEMINI_MODEL_SUMMARIZER = "gemini-3.5-flash-lite";

    const config = getGeminiConfig();
    expect(config.agentModels.planner.model).toBe("gemini-helium");
    expect(config.agentModels.tester.model).toBe("gemini-3.5-flash-lite");
    expect(config.agentModels.summarizer.model).toBe("gemini-3.5-flash-lite");
    expect(config.model).toBe("gemini-3.8-flash");

    const readiness = getEnvironmentReadiness();
    const serialized = JSON.stringify(readiness);
    expect(serialized).not.toContain("secret-key-should-never-appear-in-readiness");
    expect(serialized).toContain("gemini-helium");
    expect(serialized).toContain("gemini-3.5-flash-lite");

    expect(() =>
      resolveAgentModel("planner", { GEMINI_MODEL_PLANNER: "bad model name!" }),
    ).toThrow();
    expect(isValidGeminiModelId("gemini-helium")).toBe(true);
    expect(isValidGeminiModelId("gemini-3.5-flash-lite")).toBe(true);
  });

  it("verifies GeminiProvider and GoogleGenAI Interactions API accept gemini-helium and gemini-3.5-flash-lite", async () => {
    type InteractionModelParam = Extract<
      Parameters<GoogleGenAI["interactions"]["create"]>[0],
      { model: unknown }
    >["model"];
    const heliumSdkModel: InteractionModelParam = "gemini-helium";
    const liteSdkModel: InteractionModelParam = "gemini-3.5-flash-lite";
    expect([heliumSdkModel, liteSdkModel]).toEqual(["gemini-helium", "gemini-3.5-flash-lite"]);

    const createMock = vi
      .fn()
      .mockResolvedValueOnce({
        id: "int-helium",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_PLAN),
        usage: { total_input_tokens: 100, total_output_tokens: 50, total_tokens: 150 },
      })
      .mockResolvedValueOnce({
        id: "int-lite",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_TESTER),
        usage: { total_input_tokens: 60, total_output_tokens: 40, total_tokens: 100 },
      });

    const provider = new GeminiProvider({
      apiKey: "test-key",
      roleModels: {
        planner: heliumSdkModel,
        architect: heliumSdkModel,
        developer: heliumSdkModel,
        reviewer: heliumSdkModel,
        tester: liteSdkModel,
        summarizer: liteSdkModel,
      },
      clientFactory: () => ({ interactions: { create: createMock } }) as never,
    });

    expect(provider.getConfiguredModel("planner")).toBe("gemini-helium");
    expect(provider.getConfiguredModel("architect")).toBe("gemini-helium");
    expect(provider.getConfiguredModel("developer")).toBe("gemini-helium");
    expect(provider.getConfiguredModel("reviewer")).toBe("gemini-helium");
    expect(provider.getConfiguredModel("tester")).toBe("gemini-3.5-flash-lite");
    expect(provider.getConfiguredModel("summarizer")).toBe("gemini-3.5-flash-lite");

    const plannerRes = await provider.generateStructured({
      role: "planner",
      agentName: "forgepilot.planner.v1",
      schemaId: PLANNER_PROVIDER_SCHEMA_ID,
      providerSchema: PLANNER_PROVIDER_JSON_SCHEMA,
      systemInstruction: "Plan the engineering task.",
      input: "Harden calculateDiscount",
      outputSchema: plannerOutputSchema,
    });
    expect(createMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ model: "gemini-helium" }),
      expect.any(Object),
    );
    expect(plannerRes.model).toBe("gemini-helium");

    const testerRes = await provider.generateStructured({
      role: "tester",
      agentName: "forgepilot.tester.v1",
      schemaId: TESTER_PROVIDER_SCHEMA_ID,
      providerSchema: TESTER_PROVIDER_JSON_SCHEMA,
      systemInstruction: "Generate unit tests.",
      input: "Test calculateDiscount",
      outputSchema: testerOutputSchema,
    });
    expect(createMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ model: "gemini-3.5-flash-lite" }),
      expect.any(Object),
    );
    expect(testerRes.model).toBe("gemini-3.5-flash-lite");

    await expect(
      provider.generateStructured({
        model: "invalid model!",
        systemInstruction: "Plan",
        input: "Test",
        outputSchema: architectOutputSchema,
      }),
    ).rejects.toBeInstanceOf(ProviderRequestError);
    expect(ARCHITECT_PROVIDER_SCHEMA_ID).toBeTruthy();
    expect(ARCHITECT_PROVIDER_JSON_SCHEMA).toBeTruthy();
  });

  it("orchestrates per-agent models in Coordinator, records actual model per task, and supports Summarizer", async () => {
    const createMock = vi
      .fn()
      .mockResolvedValueOnce({
        id: "int-1",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_PLAN),
        usage: { total_input_tokens: 100, total_output_tokens: 50, total_tokens: 150 },
      })
      .mockResolvedValueOnce({
        id: "int-2",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_ARCH),
        usage: { total_input_tokens: 120, total_output_tokens: 60, total_tokens: 180 },
      })
      .mockResolvedValueOnce({
        id: "int-3",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_DEV),
        usage: { total_input_tokens: 140, total_output_tokens: 70, total_tokens: 210 },
      })
      .mockResolvedValueOnce({
        id: "int-4",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_REV),
        usage: { total_input_tokens: 90, total_output_tokens: 30, total_tokens: 120 },
      })
      .mockResolvedValueOnce({
        id: "int-5",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_TESTER),
        usage: { total_input_tokens: 80, total_output_tokens: 40, total_tokens: 120 },
      })
      .mockResolvedValueOnce({
        id: "int-6",
        status: "completed",
        output_text: JSON.stringify({
          headline: "Hardened discount helper cleanly",
          summaryText:
            "Generated 1 patch and 1 test proposal across gemini-helium and gemini-3.5-flash-lite.",
        }),
        usage: { total_input_tokens: 30, total_output_tokens: 20, total_tokens: 50 },
      });

    const provider = new GeminiProvider({
      apiKey: "test-key",
      roleModels: {
        planner: "gemini-helium",
        architect: "gemini-helium",
        developer: "gemini-helium",
        reviewer: "gemini-helium",
        tester: "gemini-3.5-flash-lite",
        summarizer: "gemini-3.5-flash-lite",
      },
      clientFactory: () => ({ interactions: { create: createMock } }) as never,
    });

    const coordinator = new CoordinatorAgent({ provider });
    const result = await coordinator.orchestrate({
      userId: "user-1",
      projectId: "proj-1",
      prompt: "Fix calculateDiscount percentage logic cleanly.",
      enableAiSummary: true,
    });

    expect(createMock.mock.calls.map((c) => (c[0] as { model: string }).model)).toEqual([
      "gemini-helium",
      "gemini-helium",
      "gemini-helium",
      "gemini-helium",
      "gemini-3.5-flash-lite",
      "gemini-3.5-flash-lite",
    ]);

    expect(result.planner.metadata?.model).toBe("gemini-helium");
    expect(result.architect.metadata?.model).toBe("gemini-helium");
    expect(result.developer.metadata?.model).toBe("gemini-helium");
    expect(result.reviewer.metadata?.model).toBe("gemini-helium");
    expect(result.tester.metadata?.model).toBe("gemini-3.5-flash-lite");

    expect(result.observability.modelsUsed).toEqual(["gemini-helium", "gemini-3.5-flash-lite"]);
    expect(result.observability.modelsByRole).toEqual({
      planner: "gemini-helium",
      architect: "gemini-helium",
      developer: "gemini-helium",
      reviewer: "gemini-helium",
      tester: "gemini-3.5-flash-lite",
      summarizer: "gemini-3.5-flash-lite",
    });
    expect(result.observability.totalUsage?.totalTokens).toBe(830);

    expect(mockCompleteAgentTaskWithMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "tester",
        metadata: expect.objectContaining({ model: "gemini-3.5-flash-lite" }),
      }),
    );
    expect(mockCompleteAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        tokenUsage: expect.objectContaining({
          modelsUsed: ["gemini-helium", "gemini-3.5-flash-lite"],
          modelsByRole: expect.objectContaining({
            planner: "gemini-helium",
            tester: "gemini-3.5-flash-lite",
            summarizer: "gemini-3.5-flash-lite",
          }),
        }),
      }),
    );
  });

  it("resumes failed run using configured per-agent models instead of legacy run-level gemini-3.8-flash", async () => {
    const createMock = vi
      .fn()
      .mockResolvedValueOnce({
        id: "i-a",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_ARCH),
      })
      .mockResolvedValueOnce({
        id: "i-d",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_DEV),
      })
      .mockResolvedValueOnce({
        id: "i-r",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_REV),
      })
      .mockResolvedValueOnce({
        id: "i-t",
        status: "completed",
        output_text: JSON.stringify(SAMPLE_TESTER),
      });

    const provider = new GeminiProvider({
      apiKey: "test-key",
      roleModels: {
        planner: "gemini-helium",
        architect: "gemini-helium",
        developer: "gemini-helium",
        reviewer: "gemini-helium",
        tester: "gemini-3.5-flash-lite",
        summarizer: "gemini-3.5-flash-lite",
      },
      clientFactory: () => ({ interactions: { create: createMock } }) as never,
    });

    mockGetOwnedAgentRunForRetry.mockResolvedValueOnce({
      run: {
        id: "run-mm-failed",
        projectId: "proj-1",
        userId: "user-1",
        title: "Old run",
        prompt: "Fix calculateDiscount percentage logic cleanly.",
        status: "failed",
        tokenUsage: { model: "gemini-3.8-flash" },
      },
      messages: [],
      tasks: [
        {
          id: "t-plan",
          role: "planner",
          status: "completed",
          attempt: 1,
          outputPayload: {
            result: SAMPLE_PLAN,
            observability: {
              agentId: "forgepilot.planner.v1",
              role: "planner",
              status: "completed",
              model: "gemini-3.8-flash",
              provider: "gemini",
              interactionId: null,
              durationMs: 100,
              attempts: 1,
              retryCount: 0,
              usage: null,
              estimatedCost: null,
              isMock: false,
              startedAt: "2026-12-21T11:16:11.000Z",
              completedAt: "2026-12-21T11:18:32.000Z",
            },
          },
        },
        { id: "t-arch", role: "architect", status: "failed", attempt: 3, outputPayload: null },
      ],
    });

    const coordinator = new CoordinatorAgent({ provider });
    const retried = await coordinator.retryRun({
      userId: "user-1",
      runId: "run-mm-failed",
    });

    expect(createMock.mock.calls.map((c) => (c[0] as { model: string }).model)).toEqual([
      "gemini-helium",
      "gemini-helium",
      "gemini-helium",
      "gemini-3.5-flash-lite",
    ]);
    expect(retried.observability.modelsByRole).toEqual({
      planner: "gemini-3.8-flash",
      architect: "gemini-helium",
      developer: "gemini-helium",
      reviewer: "gemini-helium",
      tester: "gemini-3.5-flash-lite",
    });
  });

  it("invokes standalone lightweight summarizer with gemini-3.5-flash-lite", async () => {
    const createMock = vi.fn().mockResolvedValueOnce({
      id: "int-sum-1",
      status: "completed",
      output_text: JSON.stringify({
        headline: "Completed analysis",
        summaryText: "Generated 2 patches reviewed cleanly.",
      }),
      usage: { total_input_tokens: 40, total_output_tokens: 20, total_tokens: 60 },
    });

    const provider = new GeminiProvider({
      apiKey: "test-key",
      clientFactory: () => ({ interactions: { create: createMock } }) as never,
    });

    const summary = await summarizeEngineeringRun(
      {
        taskTitle: "Auth fix",
        subtaskCount: 3,
        complexity: "low",
        componentCount: 2,
        patchCount: 2,
        reviewVerdict: "approved",
        findingCount: 0,
        testCaseCount: 4,
      },
      { provider },
    );

    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gemini-3.5-flash-lite" }),
      expect.any(Object),
    );
    expect(summary.model).toBe("gemini-3.5-flash-lite");
    expect(summary.usage?.totalTokens).toBe(60);
  });
});
