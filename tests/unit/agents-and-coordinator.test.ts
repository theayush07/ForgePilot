import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateNormalizedUnifiedDiff } from "@/lib/diff-utils";
import { MockLLMProvider } from "@/server/ai/mock-provider";
import { ProviderRateLimitError } from "@/server/ai/types";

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
  mockPersistTesterPatches,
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
  mockPersistTesterPatches: vi.fn(),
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
  persistTesterPatches: mockPersistTesterPatches,
  persistCodeReview: mockPersistCodeReview,
  recordAgentMessage: mockRecordAgentMessage,
  completeAgentRun: mockCompleteAgentRun,
  failAgentRun: mockFailAgentRun,
  RunStateTransitionError: class RunStateTransitionError extends Error {},
}));

import {
  ARCHITECT_PROVIDER_JSON_SCHEMA,
  ARCHITECT_PROVIDER_SCHEMA_ID,
  PLANNER_PROVIDER_JSON_SCHEMA,
  PLANNER_PROVIDER_SCHEMA_ID,
} from "@/server/agents/agent-schemas";
import { ArchitectAgent } from "@/server/agents/architect-agent";
import { AgentExecutionError } from "@/server/agents/base-agent";
import {
  CoordinatorAgent,
  OrchestrationExecutionError,
  ProjectNotFoundError,
} from "@/server/agents/coordinator";
import { PlannerAgent } from "@/server/agents/planner-agent";
import { GeminiProvider } from "@/server/ai/gemini-provider";

const VALID_PLAN = {
  taskTitle: "Password Reset Implementation",
  objective: "Add secure time-limited password reset flow using existing Better Auth setup.",
  complexity: "medium" as const,
  requirements: ["Generate single-use reset token", "Rate limit reset requests"],
  subtasks: [
    {
      id: "task-1",
      title: "Configure reset request endpoint",
      description: "Validate email input and trigger verification token issuance.",
      priority: "high" as const,
    },
    {
      id: "task-2",
      title: "Build password reset UI form",
      description: "Add token submission form with Zod password strength validation.",
      priority: "medium" as const,
    },
  ],
  risks: ["Token replay if expiration or single-use invalidation is missed"],
  assumptions: ["Email delivery provider configured in production"],
  openQuestions: ["Should active sessions be revoked upon password reset?"],
};

const VALID_ARCHITECTURE = {
  architectureSummary: "Layered server-side reset flow backed by Better Auth verification tokens.",
  components: [
    {
      name: "ResetRequestHandler",
      responsibility: "Accepts email, enforces rate limiting, and delegates token creation.",
    },
  ],
  apiChanges: ["POST /api/auth/request-password-reset", "POST /api/auth/reset-password"],
  databaseChanges: ["Uses existing verification table with TTL expiration"],
  dataFlows: ["User submits email -> API rate-limits -> token created -> reset email dispatched"],
  securityConsiderations: [
    "Return constant response regardless of email existence to prevent account enumeration",
  ],
  tradeoffs: ["Short 15-minute token TTL reduces replay window at cost of occasional resend"],
  implementationSteps: [
    "Configure reset callback on auth server",
    "Add Zod-validated UI reset views",
  ],
};

const VALID_DEVELOPER = {
  implementationSummary:
    "Created bounded password reset token helper module and integrated expiry validation.",
  affectedFiles: ["src/lib/reset-token.ts"],
  patches: [
    {
      filePath: "src/lib/reset-token.ts",
      operation: "create" as const,
      unifiedDiff:
        "--- /dev/null\n+++ b/src/lib/reset-token.ts\n@@ -0,0 +1,2 @@\n+export function isTokenFresh(expiresAtMs: number): boolean {\n+  return expiresAtMs > Date.now();\n+}",
      rationale: "Encapsulate single-use token expiration validation.",
      riskLevel: "low" as const,
      relatedTasks: ["task-1"],
    },
  ],
  recommendedDependencies: [],
  configurationChanges: ["Ensure RESET_TOKEN_TTL_MINUTES is configured in production."],
  potentialRegressions: ["Expired tokens must return deterministic HTTP 400 error."],
};

const VALID_REVIEWER = {
  reviewSummary: "Code review found one low-severity hardening opportunity.",
  verdict: "approved" as const,
  findings: [
    {
      title: "Explicit clock injection improves deterministic testing",
      severity: "low" as const,
      category: "maintainability" as const,
      origin: "verified" as const,
      filePath: "src/lib/reset-token.ts",
      lineNumber: 2,
      description:
        "isTokenFresh reads Date.now() directly instead of taking an optional nowMs param.",
      evidence: "return expiresAtMs > Date.now();",
      recommendation: "Accept nowMs = Date.now() parameter for easier unit testing.",
      confidence: "high" as const,
    },
  ],
  unsupportedAssumptions: [],
};

const VALID_TESTER = {
  testSummary:
    "Unit tests verify token expiry boundary conditions without executing generated code.",
  testCases: [
    {
      name: "rejects expired reset token timestamps",
      testType: "unit" as const,
      description: "Pass timestamp in the past to isTokenFresh and assert false.",
      expectedResult: "Returns false for expired timestamps.",
      priority: "high" as const,
    },
  ],
  proposedTestFiles: [
    {
      filePath: "tests/unit/reset-token.test.ts",
      unifiedDiff:
        "--- /dev/null\n+++ b/tests/unit/reset-token.test.ts\n@@ -0,0 +1,4 @@\n+import { expect, it } from 'vitest';\n+it('checks token', () => {\n+  expect(true).toBe(true);\n+});",
      rationale: "Covers expiration check on proposed helper module.",
    },
  ],
  edgeCases: ["Clock skew right on the millisecond boundary (expiresAtMs === nowMs)."],
  regressionRisks: ["Missing negative/NaN timestamp guard."],
};

describe("Planner, Architect, and Coordinator agent workflow", () => {
  const callSequence: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    callSequence.length = 0;

    mockGetUserProjectById.mockResolvedValue({
      id: "proj-1",
      userId: "user-1",
      name: "ForgePilot App",
      slug: "forgepilot-app",
      description: "Next.js SaaS application",
      defaultBranch: "main",
    });

    mockCreatePendingAgentRun.mockImplementation(async () => {
      callSequence.push("createPendingRun");
      return { id: "run-1", status: "pending" };
    });
    mockTransitionRunToRunning.mockImplementation(async () => {
      callSequence.push("transitionRunning");
      return { id: "run-1", status: "running" };
    });
    mockStartAgentTask.mockImplementation(async (params: { role: string }) => {
      callSequence.push(`startTask:${params.role}`);
      return { id: `task-${params.role}`, role: params.role, status: "running" };
    });
    mockCompleteAgentTaskWithMessage.mockImplementation(async (params: { role: string }) => {
      callSequence.push(`completeTask:${params.role}`);
      return { id: `task-${params.role}`, role: params.role, status: "completed" };
    });
    mockFailAgentTaskWithMessage.mockImplementation(async (params: { role: string }) => {
      callSequence.push(`failTask:${params.role}`);
    });
    mockPersistGeneratedPatches.mockImplementation(async () => {
      callSequence.push("persistPatches");
      return [];
    });
    mockPersistTesterPatches.mockImplementation(async () => {
      callSequence.push("persistTesterPatches");
      return [];
    });
    mockPersistCodeReview.mockImplementation(async () => {
      callSequence.push("persistCodeReview");
      return { id: "review-1" };
    });
    mockRecordAgentMessage.mockImplementation(
      async (params: { senderRole: string; recipientRole?: string | null }) => {
        callSequence.push(`message:${params.senderRole}->${params.recipientRole ?? "user"}`);
      },
    );
    mockCompleteAgentRun.mockImplementation(async () => {
      callSequence.push("completeRun");
      return { id: "run-1", status: "completed" };
    });
    mockFailAgentRun.mockImplementation(async () => {
      callSequence.push("failRun");
      return { id: "run-1", status: "failed" };
    });
  });

  it("validates Planner and Architect agents independently and fences untrusted input", async () => {
    const planner = new PlannerAgent();
    const architect = new ArchitectAgent();

    const mockProvider = new MockLLMProvider({
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      handler: (_req, idx) => (idx === 0 ? VALID_PLAN : VALID_ARCHITECTURE),
    });

    const planResult = await planner.execute(
      {
        userPrompt: "Add password reset functionality to my Next.js application.",
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
      },
      { provider: mockProvider },
    );

    expect(planResult.output.taskTitle).toBe("Password Reset Implementation");
    expect(planResult.metadata.schemaId).toBe(PLANNER_PROVIDER_SCHEMA_ID);
    expect(planResult.metadata.generationMode).toBe("structured");
    expect(mockProvider.calls[0]?.providerSchema).toEqual(PLANNER_PROVIDER_JSON_SCHEMA);
    expect(mockProvider.calls[0]?.input).toContain("<untrusted_user_task>");

    const archResult = await architect.execute(
      {
        userPrompt: "Add password reset functionality to my Next.js application.",
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: planResult.output,
      },
      { provider: mockProvider },
    );

    expect(archResult.output.components.length).toBe(1);
    expect(archResult.metadata.schemaId).toBe(ARCHITECT_PROVIDER_SCHEMA_ID);
    expect(mockProvider.calls[1]?.providerSchema).toEqual(ARCHITECT_PROVIDER_JSON_SCHEMA);
    expect(mockProvider.calls[1]?.input).toContain("<validated_planner_output>");
    expect(mockProvider.calls[1]?.systemInstruction).toContain("NEVER invent");
  });

  it("executes Planner, Architect, Developer, Reviewer, and Tester in deterministic order and aggregates real usage", async () => {
    const provider = new MockLLMProvider({
      usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
      handler: (_req, idx) => {
        callSequence.push(`llmCall:${idx}`);
        switch (idx) {
          case 0:
            return VALID_PLAN;
          case 1:
            return VALID_ARCHITECTURE;
          case 2:
            return VALID_DEVELOPER;
          case 3:
            return VALID_REVIEWER;
          default:
            return VALID_TESTER;
        }
      },
    });

    const coordinator = new CoordinatorAgent({ provider });
    const result = await coordinator.orchestrate({
      userId: "user-1",
      projectId: "proj-1",
      prompt: "Add password reset functionality to my Next.js application.",
      sourceFiles: [
        {
          path: "src/lib/reset-token.ts",
          content: "export const existing = true;",
          language: "typescript",
          sizeBytes: 29,
        },
      ],
    });

    expect(result.status).toBe("completed");
    expect(result.title).toBe("Password Reset Implementation");
    expect(result.observability.patchCount).toBe(1);
    expect(result.observability.reviewFindingCount).toBe(1);
    expect(result.observability.testProposalCount).toBe(1);
    expect(result.observability.totalUsage).toEqual({
      inputTokens: 1000,
      outputTokens: 500,
      totalTokens: 1500,
      thoughtTokens: null,
      cachedTokens: null,
    });

    expect(callSequence).toEqual([
      "createPendingRun",
      "transitionRunning",
      "message:coordinator->developer",
      "startTask:planner",
      "message:coordinator->planner",
      "llmCall:0",
      "completeTask:planner",
      "startTask:architect",
      "message:coordinator->architect",
      "llmCall:1",
      "completeTask:architect",
      "startTask:developer",
      "message:coordinator->developer",
      "llmCall:2",
      "completeTask:developer",
      "persistPatches",
      "startTask:reviewer",
      "message:coordinator->reviewer",
      "llmCall:3",
      "completeTask:reviewer",
      "persistCodeReview",
      "startTask:tester",
      "message:coordinator->tester",
      "llmCall:4",
      "completeTask:tester",
      "persistTesterPatches",
      "completeRun",
    ]);
    expect(mockPersistTesterPatches).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        taskId: "task-tester",
        projectId: "proj-1",
        userId: "user-1",
        testerOutput: expect.objectContaining({
          testSummary: VALID_TESTER.testSummary,
        }),
      }),
    );

    // All 5 specialist stages (Planner, Architect, Developer, Reviewer, Tester) receive fetched
    // sourceFiles fenced inside <untrusted_source_files> blocks
    expect(provider.calls).toHaveLength(5);
    for (const call of provider.calls) {
      expect(call.input).toContain('<untrusted_source_files count="1">');
      expect(call.input).toContain('<source_file path="src/lib/reset-token.ts"');
      expect(call.input).toContain("export const existing = true;");
    }
  });

  it("enforces project ownership before creating runs or invoking LLM", async () => {
    mockGetUserProjectById.mockResolvedValueOnce(null);
    const provider = new MockLLMProvider({ handler: () => VALID_PLAN });
    const coordinator = new CoordinatorAgent({ provider });

    await expect(
      coordinator.orchestrate({
        userId: "user-2",
        projectId: "proj-1",
        prompt: "Add password reset functionality to my Next.js application.",
      }),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);

    expect(mockCreatePendingAgentRun).not.toHaveBeenCalled();
    expect(provider.calls).toHaveLength(0);
  });

  it("marks failed task and run explicitly when Architect stage fails", async () => {
    const provider = new MockLLMProvider({
      usage: { inputTokens: 120, outputTokens: 60, totalTokens: 180 },
      handler: (_req, idx) => {
        if (idx === 0) {
          return VALID_PLAN;
        }
        throw new ProviderRateLimitError("Rate limit reached");
      },
    });

    const coordinator = new CoordinatorAgent({ provider });

    await expect(
      coordinator.orchestrate({
        userId: "user-1",
        projectId: "proj-1",
        prompt: "Add password reset functionality to my Next.js application.",
      }),
    ).rejects.toBeInstanceOf(OrchestrationExecutionError);

    expect(mockCompleteAgentTaskWithMessage).toHaveBeenCalledTimes(1);
    expect(mockFailAgentTaskWithMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "architect",
        errorDetail: "Rate limit reached",
      }),
    );
    expect(mockFailAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        errorCode: "PROVIDER_RATE_LIMITED",
      }),
    );
  });

  it("rejects invalid Planner or Architect agent payloads cleanly", async () => {
    const planner = new PlannerAgent();
    const invalidPlannerProvider = new MockLLMProvider({
      handler: () => ({
        taskTitle: "Missing required fields",
        objective: "Short",
        complexity: "extreme",
        requirements: [],
        subtasks: [],
      }),
    });

    await expect(
      planner.execute(
        {
          userPrompt: "Add password reset functionality to my Next.js application.",
          projectName: "ForgePilot",
          projectDescription: null,
          defaultBranch: "main",
        },
        { provider: invalidPlannerProvider },
      ),
    ).rejects.toBeInstanceOf(AgentExecutionError);

    const architect = new ArchitectAgent();
    const invalidArchitectProvider = new MockLLMProvider({
      handler: () => ({
        architectureSummary: "Valid length summary for testing schema validation.",
        components: [],
      }),
    });

    await expect(
      architect.execute(
        {
          userPrompt: "Add password reset functionality to my Next.js application.",
          projectName: "ForgePilot",
          projectDescription: null,
          defaultBranch: "main",
          plan: VALID_PLAN,
        },
        { provider: invalidArchitectProvider },
      ),
    ).rejects.toBeInstanceOf(AgentExecutionError);
  });

  it("preserves HTTP 400 schema rejection diagnostics through Coordinator without retrying", async () => {
    const schemaErr = Object.assign(
      new Error("The specified schema produces a constraint that has too many states for serving."),
      { status: 400 },
    );
    const mockCreate = vi.fn().mockRejectedValue(schemaErr);
    const geminiProvider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 2,
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    const coordinator = new CoordinatorAgent({ provider: geminiProvider });

    let caughtError: unknown;
    try {
      await coordinator.orchestrate({
        userId: "user-1",
        projectId: "proj-1",
        prompt: "Add password reset functionality to my Next.js application.",
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(OrchestrationExecutionError);
    const err = caughtError as OrchestrationExecutionError;
    expect(err.statusCode).toBe(400);
    expect(err.code).toBe("PROVIDER_SCHEMA_REJECTED");
    expect(err.diagnostics).toEqual({
      statusCode: 400,
      providerErrorCode: "HTTP_400",
      requestStage: "structured_output",
      schemaId: PLANNER_PROVIDER_SCHEMA_ID,
      agentName: "forgepilot.planner.v1",
    });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockFailAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        errorCode: "PROVIDER_SCHEMA_REJECTED",
      }),
    );
  });

  it("persists accurate retry counts when HTTP 503 exhausts all bounded retries and updates running task state in place", async () => {
    const unavailableErr = Object.assign(
      new Error("503 gemini-3.8-flash is currently experiencing high demand."),
      { status: 503 },
    );
    const mockCreate = vi.fn().mockRejectedValue(unavailableErr);
    const geminiProvider = new GeminiProvider({
      apiKey: "test-key",
      sleepFn: async () => {},
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    const coordinator = new CoordinatorAgent({ provider: geminiProvider });

    let caughtError: unknown;
    try {
      await coordinator.orchestrate({
        userId: "user-1",
        projectId: "proj-1",
        prompt: "Add password reset functionality to my Next.js application.",
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(OrchestrationExecutionError);
    const err = caughtError as OrchestrationExecutionError;
    expect(err.statusCode).toBe(503);
    expect(err.runResult.observability.totalRetryCount).toBe(2);
    expect(err.runResult.planner.metadata?.retryCount).toBe(2);
    expect(err.runResult.planner.metadata?.attempts).toBe(3);

    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(mockStartAgentTask).toHaveBeenCalledTimes(1);
    expect(mockUpdateAgentTaskRetryProgress).toHaveBeenCalledTimes(2);
    expect(mockUpdateAgentTaskRetryProgress).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        role: "planner",
        event: expect.objectContaining({ nextAttempt: 2, maxAttempts: 3, statusCode: 503 }),
      }),
    );
    expect(mockFailAgentTaskWithMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "planner",
        metadata: expect.objectContaining({ attempts: 3, retryCount: 2, statusCode: 503 }),
      }),
    );
    expect(mockFailAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        tokenUsage: expect.objectContaining({ retryCount: 2 }),
      }),
    );
  });

  it("reuses existing run and completed tasks on manual retry without duplicating runs, tasks, or audit creation logs", async () => {
    const unavailableErr = Object.assign(
      new Error("503 gemini-3.8-flash is currently experiencing high demand."),
      { status: 503 },
    );
    const mockCreate = vi
      .fn()
      .mockRejectedValueOnce(unavailableErr)
      .mockResolvedValueOnce({
        id: "int-arch-recovered",
        status: "completed",
        output_text: JSON.stringify(VALID_ARCHITECTURE),
      })
      .mockResolvedValueOnce({
        id: "int-dev-1",
        status: "completed",
        output_text: JSON.stringify(VALID_DEVELOPER),
      })
      .mockResolvedValueOnce({
        id: "int-rev-1",
        status: "completed",
        output_text: JSON.stringify(VALID_REVIEWER),
      })
      .mockResolvedValueOnce({
        id: "int-test-1",
        status: "completed",
        output_text: JSON.stringify(VALID_TESTER),
      });

    const geminiProvider = new GeminiProvider({
      apiKey: "test-key",
      sleepFn: async () => {},
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    mockGetOwnedAgentRunForRetry.mockResolvedValueOnce({
      run: {
        id: "run-failed-1",
        projectId: "proj-1",
        userId: "user-1",
        title: "Password Reset Implementation",
        prompt: "Add password reset functionality to my Next.js application.",
        status: "failed",
        tokenUsage: { model: "gemini-3.8-flash" },
      },
      messages: [],
      tasks: [
        {
          id: "task-planner",
          role: "planner",
          status: "completed",
          attempt: 1,
          outputPayload: {
            result: VALID_PLAN,
            observability: {
              agentId: "forgepilot.planner.v1",
              role: "planner",
              status: "completed",
              model: "gemini-3.8-flash",
              provider: "gemini",
              interactionId: "int-plan-1",
              durationMs: 500,
              attempts: 1,
              retryCount: 0,
              usage: null,
              estimatedCost: null,
              isMock: false,
              startedAt: "2026-12-19T09:00:00.000Z",
              completedAt: "2026-12-19T09:00:01.000Z",
            },
          },
        },
        {
          id: "task-architect",
          role: "architect",
          status: "failed",
          attempt: 3,
        },
      ],
    });

    mockStartAgentTask
      .mockResolvedValueOnce({
        id: "task-architect",
        role: "architect",
        status: "running",
        attempt: 4,
        startedAt: new Date("2026-12-19T09:00:02.000Z"),
      })
      .mockResolvedValueOnce({
        id: "task-developer",
        role: "developer",
        status: "running",
        attempt: 1,
        startedAt: new Date("2026-12-19T09:00:03.000Z"),
      })
      .mockResolvedValueOnce({
        id: "task-reviewer",
        role: "reviewer",
        status: "running",
        attempt: 1,
        startedAt: new Date("2026-12-19T09:00:04.000Z"),
      })
      .mockResolvedValueOnce({
        id: "task-tester",
        role: "tester",
        status: "running",
        attempt: 1,
        startedAt: new Date("2026-12-19T09:00:05.000Z"),
      });

    const coordinator = new CoordinatorAgent({ provider: geminiProvider });
    const retried = await coordinator.retryRun({
      userId: "user-1",
      runId: "run-failed-1",
    });

    expect(mockResumeFailedRunToRunning).toHaveBeenCalledWith("run-failed-1", "user-1");
    expect(mockCreatePendingAgentRun).not.toHaveBeenCalled();
    expect(mockStartAgentTask).toHaveBeenCalledTimes(4);
    expect(mockStartAgentTask).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ runId: "run-failed-1", role: "architect" }),
    );
    expect(mockCreate).toHaveBeenCalledTimes(5);
    expect(retried.status).toBe("completed");
    expect(retried.observability.totalRetryCount).toBe(4); // 3 prior architect attempts + 1 transient retry
    expect(mockCompleteAgentTaskWithMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-architect",
        attemptOffset: 3,
        metadata: expect.objectContaining({ attempts: 2, retryCount: 1 }),
      }),
    );
  });

  it("preserves persisted Developer patches when Reviewer fails and does not duplicate patches on retry", async () => {
    const provider = new MockLLMProvider({
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      handler: (_req, idx) => {
        if (idx === 0) return VALID_PLAN;
        if (idx === 1) return VALID_ARCHITECTURE;
        if (idx === 2) return VALID_DEVELOPER;
        if (idx === 3) throw new ProviderRateLimitError("Reviewer throttled");
        if (idx === 4) return VALID_REVIEWER;
        return VALID_TESTER;
      },
    });

    const coordinator = new CoordinatorAgent({ provider });

    let caughtError: unknown;
    try {
      await coordinator.orchestrate({
        userId: "user-1",
        projectId: "proj-1",
        prompt: "Add password reset functionality to my Next.js application.",
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(OrchestrationExecutionError);
    const err = caughtError as OrchestrationExecutionError;
    expect(err.runResult.developer.status).toBe("completed");
    expect(err.runResult.reviewer.status).toBe("failed");
    expect(err.runResult.tester.status).toBe("pending");
    expect(err.runResult.observability.patchCount).toBe(1);
    expect(mockPersistGeneratedPatches).toHaveBeenCalledTimes(1);
    expect(mockPersistCodeReview).not.toHaveBeenCalled();

    // Now simulate retrying from failed state with Planner, Architect, Developer already completed
    vi.clearAllMocks();
    mockGetUserProjectById.mockResolvedValue({
      id: "proj-1",
      userId: "user-1",
      name: "ForgePilot App",
      slug: "forgepilot-app",
      description: "Next.js SaaS application",
      defaultBranch: "main",
    });
    mockGetOwnedAgentRunForRetry.mockResolvedValueOnce({
      run: {
        id: "run-partial-1",
        projectId: "proj-1",
        userId: "user-1",
        title: "Password Reset Implementation",
        prompt: "Add password reset functionality to my Next.js application.",
        status: "failed",
        tokenUsage: { model: "gemini-3.8-flash" },
      },
      messages: [
        {
          messageType: "source_context",
          structuredPayload: {
            sourceFiles: [
              {
                path: "src/lib/reset-token.ts",
                content: "export const existing = true;",
                language: "typescript",
                sizeBytes: 29,
              },
            ],
          },
        },
      ],
      tasks: [
        {
          id: "t-plan",
          role: "planner",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_PLAN, observability: null },
        },
        {
          id: "t-arch",
          role: "architect",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_ARCHITECTURE, observability: null },
        },
        {
          id: "t-dev",
          role: "developer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_DEVELOPER, observability: null },
        },
        { id: "t-rev", role: "reviewer", status: "failed", attempt: 1, outputPayload: null },
      ],
    });
    mockStartAgentTask.mockImplementation(async (p: { role: string }) => ({
      id: `task-${p.role}`,
      role: p.role,
      status: "running",
      attempt: 1,
      startedAt: new Date(),
    }));

    const resumed = await coordinator.retryRun({ userId: "user-1", runId: "run-partial-1" });
    expect(resumed.status).toBe("completed");
    expect(mockPersistGeneratedPatches).not.toHaveBeenCalled();
    expect(mockPersistCodeReview).toHaveBeenCalledTimes(1);
    expect(mockStartAgentTask).toHaveBeenCalledTimes(2); // only reviewer & tester
  });

  it("marks Tester failed while preserving completed earlier stages when Tester fails", async () => {
    const unavailableErr = Object.assign(
      new Error("503 gemini-3.5-flash-lite is currently experiencing high demand."),
      { status: 503 },
    );
    const mockCreate = vi
      .fn()
      .mockResolvedValueOnce({
        id: "int-plan-1",
        status: "completed",
        output_text: JSON.stringify(VALID_PLAN),
      })
      .mockResolvedValueOnce({
        id: "int-arch-1",
        status: "completed",
        output_text: JSON.stringify(VALID_ARCHITECTURE),
      })
      .mockResolvedValueOnce({
        id: "int-dev-1",
        status: "completed",
        output_text: JSON.stringify(VALID_DEVELOPER),
      })
      .mockResolvedValueOnce({
        id: "int-rev-1",
        status: "completed",
        output_text: JSON.stringify(VALID_REVIEWER),
      })
      .mockRejectedValue(unavailableErr);

    const geminiProvider = new GeminiProvider({
      apiKey: "test-key",
      sleepFn: async () => {},
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    const coordinator = new CoordinatorAgent({ provider: geminiProvider });

    let caughtError: unknown;
    try {
      await coordinator.orchestrate({
        userId: "user-1",
        projectId: "proj-1",
        prompt: "Add password reset functionality to my Next.js application.",
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(OrchestrationExecutionError);
    const err = caughtError as OrchestrationExecutionError;
    expect(err.statusCode).toBe(503);
    expect(err.runResult.planner.status).toBe("completed");
    expect(err.runResult.architect.status).toBe("completed");
    expect(err.runResult.developer.status).toBe("completed");
    expect(err.runResult.reviewer.status).toBe("completed");
    expect(err.runResult.tester.status).toBe("failed");
    expect(err.runResult.tester.metadata?.attempts).toBe(3);
    expect(err.runResult.tester.metadata?.retryCount).toBe(2);
    expect(err.runResult.observability.patchCount).toBe(1);
    expect(err.runResult.observability.reviewFindingCount).toBe(1);
    expect(err.runResult.observability.testProposalCount).toBe(0);

    expect(mockCreate).toHaveBeenCalledTimes(7); // 4 earlier stages + 3 Tester attempts
    expect(mockPersistGeneratedPatches).toHaveBeenCalledTimes(1);
    expect(mockPersistCodeReview).toHaveBeenCalledTimes(1);
    expect(mockFailAgentTaskWithMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "tester",
        metadata: expect.objectContaining({ attempts: 3, retryCount: 2, statusCode: 503 }),
      }),
    );
    expect(mockFailAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        errorCode: "PROVIDER_REQUEST_FAILED",
      }),
    );
  });

  it("resumes only the Tester stage on retryRun() when Planner through Reviewer already completed", async () => {
    const provider = new MockLLMProvider({
      usage: { inputTokens: 80, outputTokens: 40, totalTokens: 120 },
      handler: () => VALID_TESTER,
    });

    mockGetOwnedAgentRunForRetry.mockResolvedValueOnce({
      run: {
        id: "run-tester-failed",
        projectId: "proj-1",
        userId: "user-1",
        title: "Password Reset Implementation",
        prompt: "Add password reset functionality to my Next.js application.",
        status: "failed",
        tokenUsage: { model: "gemini-3.5-flash-lite" },
      },
      messages: [],
      tasks: [
        {
          id: "t-plan",
          role: "planner",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_PLAN, observability: null },
        },
        {
          id: "t-arch",
          role: "architect",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_ARCHITECTURE, observability: null },
        },
        {
          id: "t-dev",
          role: "developer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_DEVELOPER, observability: null },
        },
        {
          id: "t-rev",
          role: "reviewer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_REVIEWER, observability: null },
        },
        {
          id: "t-test",
          role: "tester",
          status: "failed",
          attempt: 3,
          outputPayload: null,
        },
      ],
    });

    mockStartAgentTask.mockResolvedValueOnce({
      id: "t-test",
      role: "tester",
      status: "running",
      attempt: 4,
      startedAt: new Date("2026-12-21T17:00:00.000Z"),
    });

    const coordinator = new CoordinatorAgent({ provider });
    const retried = await coordinator.retryRun({
      userId: "user-1",
      runId: "run-tester-failed",
    });

    expect(retried.status).toBe("completed");
    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.role).toBe("tester");
    expect(mockStartAgentTask).toHaveBeenCalledTimes(1);
    expect(mockStartAgentTask).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run-tester-failed", role: "tester" }),
    );
    expect(mockRecordAgentMessage).not.toHaveBeenCalled(); // attemptOffset === 3 prevents duplicate handoff
    expect(mockPersistGeneratedPatches).not.toHaveBeenCalled();
    expect(mockPersistCodeReview).not.toHaveBeenCalled();
    expect(mockCompleteAgentTaskWithMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t-test",
        role: "tester",
        attemptOffset: 3,
        messageType: "test_proposal",
      }),
    );
    expect(mockPersistTesterPatches).toHaveBeenCalledTimes(1);
    expect(mockPersistTesterPatches).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-tester-failed",
        taskId: "t-test",
        userId: "user-1",
      }),
    );
  });

  it("preserves already-completed Tester stage on retryRun() without re-executing or duplicating messages if finalization failed", async () => {
    const provider = new MockLLMProvider({
      handler: () => {
        throw new Error("No LLM call should occur when all 5 specialist stages already completed.");
      },
    });

    mockGetOwnedAgentRunForRetry.mockResolvedValueOnce({
      run: {
        id: "run-finalize-failed",
        projectId: "proj-1",
        userId: "user-1",
        title: "Password Reset Implementation",
        prompt: "Add password reset functionality to my Next.js application.",
        status: "failed",
        tokenUsage: { model: "gemini-3.5-flash-lite" },
      },
      messages: [],
      tasks: [
        {
          id: "t-plan",
          role: "planner",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_PLAN, observability: null },
        },
        {
          id: "t-arch",
          role: "architect",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_ARCHITECTURE, observability: null },
        },
        {
          id: "t-dev",
          role: "developer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_DEVELOPER, observability: null },
        },
        {
          id: "t-rev",
          role: "reviewer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_REVIEWER, observability: null },
        },
        {
          id: "t-test",
          role: "tester",
          status: "completed",
          attempt: 2,
          outputPayload: {
            result: VALID_TESTER,
            observability: {
              agentId: "forgepilot.tester.v1",
              role: "tester",
              status: "completed",
              model: "gemini-3.5-flash-lite",
              provider: "gemini",
              interactionId: null,
              durationMs: 1200,
              attempts: 2,
              retryCount: 1,
              usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 },
              estimatedCost: null,
              isMock: false,
              startedAt: "2026-12-21T17:00:00.000Z",
              completedAt: "2026-12-21T17:00:02.000Z",
            },
          },
        },
      ],
    });

    const coordinator = new CoordinatorAgent({ provider });
    const retried = await coordinator.retryRun({
      userId: "user-1",
      runId: "run-finalize-failed",
    });

    expect(retried.status).toBe("completed");
    expect(retried.tester.taskId).toBe("t-test");
    expect(retried.tester.status).toBe("completed");
    expect(retried.tester.output).toEqual(VALID_TESTER);
    expect(retried.observability.testProposalCount).toBe(1);
    expect(retried.observability.totalRetryCount).toBe(1);
    expect(provider.calls).toHaveLength(0);
    expect(mockStartAgentTask).not.toHaveBeenCalled();
    expect(mockRecordAgentMessage).not.toHaveBeenCalled();
    expect(mockCompleteAgentTaskWithMessage).not.toHaveBeenCalled();
    expect(mockPersistGeneratedPatches).not.toHaveBeenCalled();
    expect(mockPersistTesterPatches).not.toHaveBeenCalled();
    expect(mockPersistCodeReview).not.toHaveBeenCalled();
    expect(mockCompleteAgentRun).toHaveBeenCalledTimes(1);
  });

  it("resumes reconciled interrupted Tester stage with cumulative attempts, bounded retry recovery, and no duplicate artifacts", async () => {
    const unavailableErr = Object.assign(
      new Error("503 gemini-3.5-flash-lite is currently experiencing high demand."),
      { status: 503 },
    );
    const mockCreate = vi
      .fn()
      .mockRejectedValueOnce(unavailableErr)
      .mockResolvedValueOnce({
        id: "int-tester-recovered",
        status: "completed",
        output_text: JSON.stringify(VALID_TESTER),
        usage: {
          total_input_tokens: 120,
          total_output_tokens: 60,
          total_tokens: 180,
        },
      });

    const geminiProvider = new GeminiProvider({
      apiKey: "test-key",
      roleModels: {
        planner: "gemini-3.5-flash-lite",
        architect: "gemini-3.5-flash-lite",
        developer: "gemini-3.5-flash-lite",
        reviewer: "gemini-3.5-flash-lite",
        tester: "gemini-3.5-flash-lite",
        summarizer: "gemini-3.5-flash-lite",
      },
      sleepFn: async () => {},
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    mockGetOwnedAgentRunForRetry.mockResolvedValueOnce({
      run: {
        id: "ea113100-1db8-4ba2-aca5-4a5aa073467d",
        projectId: "proj-1",
        userId: "user-1",
        title: "Interrupted Run",
        prompt: "Add password reset functionality to my Next.js application.",
        status: "failed",
        tokenUsage: { model: "gemini-3.5-flash-lite" },
      },
      messages: [],
      tasks: [
        {
          id: "t-plan",
          role: "planner",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_PLAN, observability: null },
        },
        {
          id: "t-arch",
          role: "architect",
          status: "completed",
          attempt: 2,
          outputPayload: { result: VALID_ARCHITECTURE, observability: null },
        },
        {
          id: "t-dev",
          role: "developer",
          status: "completed",
          attempt: 3,
          outputPayload: { result: VALID_DEVELOPER, observability: null },
        },
        {
          id: "t-rev",
          role: "reviewer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_REVIEWER, observability: null },
        },
        {
          id: "t-test",
          role: "tester",
          status: "failed",
          attempt: 2,
          outputPayload: {
            observability: {
              agentId: "forgepilot.tester.v1",
              role: "tester",
              status: "failed",
              attempts: 1,
              retryCount: 1,
            },
          },
        },
      ],
    });

    mockStartAgentTask.mockResolvedValueOnce({
      id: "t-test",
      role: "tester",
      status: "running",
      attempt: 3,
      startedAt: new Date("2026-12-22T14:20:00.000Z"),
    });

    const coordinator = new CoordinatorAgent({ provider: geminiProvider });
    const resumed = await coordinator.retryRun({
      userId: "user-1",
      runId: "ea113100-1db8-4ba2-aca5-4a5aa073467d",
    });

    expect(resumed.runId).toBe("ea113100-1db8-4ba2-aca5-4a5aa073467d");
    expect(resumed.status).toBe("completed");
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(resumed.tester.metadata?.attempts).toBe(4);
    expect(resumed.tester.metadata?.retryCount).toBe(3);
    expect(mockUpdateAgentTaskRetryProgress).toHaveBeenCalledTimes(1);
    expect(mockUpdateAgentTaskRetryProgress).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t-test",
        role: "tester",
        attemptOffset: 2,
      }),
    );
    expect(mockCreatePendingAgentRun).not.toHaveBeenCalled();
    expect(mockPersistGeneratedPatches).not.toHaveBeenCalled();
    expect(mockPersistCodeReview).not.toHaveBeenCalled();
    expect(mockRecordAgentMessage).not.toHaveBeenCalled();
    expect(mockCompleteAgentTaskWithMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t-test",
        runId: "ea113100-1db8-4ba2-aca5-4a5aa073467d",
        attemptOffset: 2,
        role: "tester",
        messageType: "test_proposal",
        metadata: expect.objectContaining({ attempts: 2, retryCount: 1 }),
      }),
    );
    expect(mockPersistTesterPatches).toHaveBeenCalledTimes(1);
    expect(mockCompleteAgentRun).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "ea113100-1db8-4ba2-aca5-4a5aa073467d",
      }),
    );
  });

  it("reconstructs pre-Tester coverage gaps when Reviewer is preserved so resolved gaps are dropped after Tester retry", async () => {
    const origDiscount = [
      "export function calculateDiscount(price: number, discountPercent: number): number {",
      "  return price - price * discountPercent;",
      "}",
      "",
    ].join("\n");
    const fixedDiscount = [
      "export function calculateDiscount(price: number, discountPercent: number): number {",
      '  if (typeof price !== "number" || typeof discountPercent !== "number") throw new TypeError("num");',
      '  if (!Number.isFinite(price) || !Number.isFinite(discountPercent)) throw new RangeError("finite");',
      '  if (price < 0 || discountPercent < 0 || discountPercent > 100) throw new RangeError("range");',
      "  const res = price - (price * discountPercent) / 100;",
      "  return res === 0 ? 0 : res;",
      "}",
      "",
    ].join("\n");
    const devIncompleteTest = [
      'import { describe, expect, it } from "vitest";',
      'import { calculateDiscount } from "./discount";',
      'describe("calculateDiscount", () => {',
      '  it("checks basics", () => {',
      "    expect(calculateDiscount(100, 10)).toBe(90);",
      "    expect(calculateDiscount(0, 50)).toBe(0);",
      "    expect(calculateDiscount(100, 0)).toBe(100);",
      "    expect(calculateDiscount(100, 100)).toBe(0);",
      "    expect(() => calculateDiscount(-1, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(10, -1)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(10, 101)).toThrow(RangeError);",
      '    expect(() => calculateDiscount("10" as unknown as number, 10)).toThrow(TypeError);',
      "    expect(calculateDiscount(19.99, 15)).toBeCloseTo(16.9915, 6);",
      "    expect(() => calculateDiscount(NaN, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(10, NaN)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(Infinity, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(10, -Infinity)).toThrow(RangeError);",
      "    const z = calculateDiscount(-0, 50);",
      "    expect(Object.is(z, 0)).toBe(true);",
      "  });",
      "});",
      "",
    ].join("\n");
    const testerFixedInfinityStillMissingNegZero = [
      'import { describe, expect, it } from "vitest";',
      'import { calculateDiscount } from "./discount";',
      'describe("calculateDiscount", () => {',
      '  it("checks basics", () => {',
      "    expect(calculateDiscount(100, 10)).toBe(90);",
      "    expect(calculateDiscount(0, 50)).toBe(0);",
      "    expect(calculateDiscount(100, 0)).toBe(100);",
      "    expect(calculateDiscount(100, 100)).toBe(0);",
      "    expect(() => calculateDiscount(-1, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(10, -1)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(10, 101)).toThrow(RangeError);",
      '    expect(() => calculateDiscount("10" as unknown as number, 10)).toThrow(TypeError);',
      "    expect(calculateDiscount(19.99, 15)).toBeCloseTo(16.9915, 6);",
      "    expect(() => calculateDiscount(NaN, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(10, NaN)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(Infinity, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(-Infinity, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(10, Infinity)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(10, -Infinity)).toThrow(RangeError);",
      "    const z = calculateDiscount(-0, 50);",
      "    expect(Object.is(z, 0)).toBe(true);",
      "  });",
      "});",
      "",
    ].join("\n");

    const devOutWithDiscount = {
      implementationSummary: "Implemented calculateDiscount guards and initial tests.",
      affectedFiles: ["src/discount.ts", "src/discount.test.ts"],
      patches: [
        {
          filePath: "src/discount.ts",
          operation: "update" as const,
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.ts",
            operation: "update",
            originalContent: origDiscount,
            proposedContent: fixedDiscount,
          }),
          rationale: "Validate finite bounds and normalize -0.",
          riskLevel: "low" as const,
          relatedTasks: ["task-1"],
        },
        {
          filePath: "src/discount.test.ts",
          operation: "create" as const,
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.test.ts",
            operation: "create",
            originalContent: "",
            proposedContent: devIncompleteTest,
          }),
          rationale: "Add Vitest suite.",
          riskLevel: "low" as const,
          relatedTasks: ["task-2"],
        },
      ],
      potentialRegressions: [],
      recommendedDependencies: [],
      configurationChanges: [],
    };

    const preservedReviewerWithTwoGaps = {
      reviewSummary: "Implementation is solid; two test coverage gaps remain.",
      verdict: "changes_requested" as const,
      findings: [
        {
          title: "Incomplete NaN / +Infinity / -Infinity Parameter Coverage",
          severity: "medium" as const,
          category: "correctness" as const,
          origin: "verified" as const,
          filePath: "src/discount.test.ts",
          lineNumber: 12,
          description: "Missing -Infinity price and +Infinity discountPercent.",
          evidence: "expect(() => calculateDiscount(Infinity, 10)).toThrow(RangeError);",
          recommendation: "Add missing Infinity assertions.",
          confidence: "high" as const,
        },
        {
          title: "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
          severity: "medium" as const,
          category: "correctness" as const,
          origin: "verified" as const,
          filePath: "src/discount.test.ts",
          lineNumber: 17,
          description: "Missing remaining -0 combinations.",
          evidence: "const z = calculateDiscount(-0, 50);",
          recommendation: "Add calculateDiscount(-0, 0), (0, -0), (-0, 100).",
          confidence: "high" as const,
        },
      ],
      unsupportedAssumptions: [],
    };

    const provider = new MockLLMProvider({
      roleModels: {
        planner: "gemini-3.5-flash-lite",
        architect: "gemini-3.5-flash-lite",
        developer: "gemini-3.5-flash-lite",
        reviewer: "gemini-3.5-flash-lite",
        tester: "gemini-3.5-flash-lite",
      },
      handler: () => ({
        testSummary: "Added -Infinity price and +Infinity discountPercent tests.",
        testCases: [
          {
            name: "covers all NaN and Infinity cases",
            testType: "unit" as const,
            description: "Covers -Infinity price and +Infinity discountPercent.",
            expectedResult: "Throws RangeError",
            priority: "high" as const,
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/discount.test.ts",
            operation: "update" as const,
            fileContent: testerFixedInfinityStillMissingNegZero,
            rationale: "Add missing Infinity cases.",
          },
        ],
        edgeCases: ["NaN", "Infinity"],
        regressionRisks: [],
      }),
    });

    mockGetOwnedAgentRunForRetry.mockResolvedValueOnce({
      run: {
        id: "run-coverage-retry",
        projectId: "proj-1",
        userId: "user-1",
        title: "calculateDiscount Validation",
        prompt:
          "Fix calculateDiscount with finite validation, -0 canonical zero normalization, floating precision, and Vitest tests.",
        status: "failed",
        tokenUsage: { model: "gemini-3.5-flash-lite" },
      },
      messages: [
        {
          messageType: "source_context",
          structuredPayload: {
            sourceFiles: [
              {
                path: "src/discount.ts",
                content: origDiscount,
                language: "typescript",
                sizeBytes: Buffer.byteLength(origDiscount, "utf8"),
              },
            ],
          },
        },
      ],
      tasks: [
        {
          id: "t-plan",
          role: "planner",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_PLAN, observability: null },
        },
        {
          id: "t-arch",
          role: "architect",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_ARCHITECTURE, observability: null },
        },
        {
          id: "t-dev",
          role: "developer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: devOutWithDiscount, observability: null },
        },
        {
          id: "t-rev",
          role: "reviewer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: preservedReviewerWithTwoGaps, observability: null },
        },
        {
          id: "t-test",
          role: "tester",
          status: "failed",
          attempt: 2,
          outputPayload: null,
        },
      ],
    });

    mockStartAgentTask.mockResolvedValueOnce({
      id: "t-test",
      role: "tester",
      status: "running",
      attempt: 3,
      startedAt: new Date("2026-12-22T14:25:00.000Z"),
    });

    const coordinator = new CoordinatorAgent({ provider });
    const retried = await coordinator.retryRun({
      userId: "user-1",
      runId: "run-coverage-retry",
    });

    expect(retried.status).toBe("completed");
    const titles = retried.reviewer.output?.findings.map((f) => f.title) ?? [];
    // Resolved Infinity finding must NOT be retained from preserved pre-Tester review
    expect(titles).not.toContain("Incomplete NaN / +Infinity / -Infinity Parameter Coverage");
    // Unresolved -0 finding must still be flagged and persisted once via persistCodeReview
    expect(titles).toContain(
      "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
    );
    expect(mockPersistCodeReview).toHaveBeenCalledTimes(1);
  });

  it("evaluates final combined Developer + Tester changes via live ReviewerAgent when enableFinalCombinedReview is enabled", async () => {
    const provider = new MockLLMProvider({
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      handler: (_req, idx) => {
        if (idx === 0) return VALID_PLAN;
        if (idx === 1) return VALID_ARCHITECTURE;
        if (idx === 2) return VALID_DEVELOPER;
        if (idx === 3) {
          return {
            reviewSummary: "Initial Developer review complete.",
            verdict: "changes_requested" as const,
            findings: [],
            unsupportedAssumptions: [],
          };
        }
        if (idx === 4) return VALID_TESTER;
        if (idx === 5) {
          return {
            reviewSummary: "Final combined Developer and Tester changes verified.",
            verdict: "approved" as const,
            findings: [],
            unsupportedAssumptions: [],
          };
        }
        throw new Error(`Unexpected extra LLM call index ${idx}`);
      },
    });

    const coordinator = new CoordinatorAgent({ provider });
    const result = await coordinator.orchestrate({
      userId: "user-1",
      projectId: "proj-1",
      prompt: "Add password reset functionality to my Next.js application.",
      enableFinalCombinedReview: true,
    });

    expect(result.status).toBe("completed");
    expect(provider.calls).toHaveLength(6);
    expect(provider.calls[5]?.agentName).toBe("forgepilot.reviewer.v1");
    expect(provider.calls[5]?.input).toContain("<developer_generated_patches>");
    expect(provider.calls[5]?.input).toContain("<tester_proposed_changes>");
    expect(result.reviewer.output?.verdict).toBe("approved");
    expect(result.observability.totalUsage?.totalTokens).toBe(900);
    expect(mockPersistCodeReview).toHaveBeenCalledTimes(2);
    expect(mockPersistCodeReview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        review: expect.objectContaining({ verdict: "approved" }),
      }),
    );
  });

  it("handles legitimate Tester verified_no_changes cleanly, passes both outputs to final combined Reviewer, and avoids duplicate records on retry", async () => {
    const origDiscount = [
      "export function calculateDiscount(price: number, discountPercent: number): number {",
      "  return price - (price * discountPercent);",
      "}",
      "",
    ].join("\n");
    const fixedDiscount = [
      "export function calculateDiscount(price: number, discountPercent: number): number {",
      "  if (typeof price !== 'number') throw new TypeError('Invalid price');",
      "  if (typeof discountPercent !== 'number') throw new TypeError('Invalid discount');",
      "  if (!Number.isFinite(price)) throw new RangeError('Non-finite price');",
      "  if (!Number.isFinite(discountPercent)) throw new RangeError('Non-finite discount');",
      "  if (price < 0 || discountPercent < 0 || discountPercent > 100) {",
      "    throw new RangeError('Out of range');",
      "  }",
      "  const result = price - (price * discountPercent) / 100;",
      "  return result === 0 ? 0 : result;",
      "}",
      "",
    ].join("\n");
    const completeDevTest = [
      "import { describe, expect, it } from 'vitest';",
      "import { calculateDiscount } from './discount';",
      "describe('calculateDiscount', () => {",
      "  it('handles normal, 0%/100%/0-price, floats, types, NaN, Infinity, bounds, and -0', () => {",
      "    expect(calculateDiscount(100, 20)).toBe(80);",
      "    expect(calculateDiscount(0, 20)).toBe(0);",
      "    expect(calculateDiscount(100, 0)).toBe(100);",
      "    expect(calculateDiscount(100, 100)).toBe(0);",
      "    expect(calculateDiscount(333.33, 33.33)).toBeCloseTo(222.231111, 5);",
      "    expect(calculateDiscount(10.1, 10)).toBeCloseTo(9.09, 5);",
      "    expect(() => calculateDiscount('100' as never, 10)).toThrow(TypeError);",
      "    expect(() => calculateDiscount(100, '10' as never)).toThrow(TypeError);",
      "    expect(() => calculateDiscount(NaN, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(100, NaN)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(Infinity, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(100, Infinity)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(-Infinity, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(100, -Infinity)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(-1, 10)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(100, -1)).toThrow(RangeError);",
      "    expect(() => calculateDiscount(100, 101)).toThrow(RangeError);",
      "    expect(Object.is(calculateDiscount(-0, 50), 0)).toBe(true);",
      "    expect(Object.is(calculateDiscount(-0, 50), -0)).toBe(false);",
      "    expect(Object.is(calculateDiscount(-0, 0), 0)).toBe(true);",
      "    expect(Object.is(calculateDiscount(0, -0), 0)).toBe(true);",
      "    expect(Object.is(calculateDiscount(-0, 100), 0)).toBe(true);",
      "  });",
      "});",
      "",
    ].join("\n");

    const completeDevOutput = {
      implementationSummary: "Complete implementation and test suite.",
      affectedFiles: ["src/discount.ts", "src/discount.test.ts"],
      patches: [
        {
          filePath: "src/discount.ts",
          operation: "update" as const,
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.ts",
            operation: "update",
            originalContent: origDiscount,
            proposedContent: fixedDiscount,
          }),
          rationale: "Validate inputs and fix discount calculation.",
          riskLevel: "low" as const,
          relatedTasks: ["task-1"],
        },
        {
          filePath: "src/discount.test.ts",
          operation: "create" as const,
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.test.ts",
            operation: "create",
            originalContent: "",
            proposedContent: completeDevTest,
          }),
          rationale: "Complete Vitest suite.",
          riskLevel: "low" as const,
          relatedTasks: ["task-2"],
        },
      ],
      potentialRegressions: [],
      recommendedDependencies: [],
      configurationChanges: [],
    };

    const approvedInitialReview = {
      reviewSummary: "All implementation and test requirements verified complete.",
      verdict: "approved" as const,
      findings: [],
      unsupportedAssumptions: [],
    };

    const provider = new MockLLMProvider({
      roleModels: {
        planner: "gemini-3.5-flash-lite",
        architect: "gemini-3.5-flash-lite",
        developer: "gemini-3.5-flash-lite",
        reviewer: "gemini-3.5-flash-lite",
        tester: "gemini-3.5-flash-lite",
      },
      handler: (_req, idx) => {
        if (idx === 0) {
          return {
            testSummary: "Verified Developer suite in src/discount.test.ts requires no edits.",
            testCases: [
              {
                name: "verified complete calculateDiscount test suite",
                testType: "unit" as const,
                description: "Matches post-Developer snapshot byte-for-byte.",
                expectedResult: "All requirements covered without redundant patch.",
                priority: "high" as const,
              },
            ],
            proposedTestFiles: [
              {
                filePath: "src/discount.test.ts",
                operation: "update" as const,
                fileContent: completeDevTest,
                rationale: "No changes needed; Developer test suite already covers all cases.",
              },
            ],
            edgeCases: [
              "NaN inputs",
              "Infinity inputs",
              "literal -0 inputs",
              "toBeCloseTo(222.231111, 5)",
            ],
            regressionRisks: [],
          };
        }
        if (idx === 1) {
          return {
            reviewSummary:
              "Final combined review confirmed zero findings and unchanged verified suite.",
            verdict: "approved" as const,
            findings: [],
            unsupportedAssumptions: [],
          };
        }
        throw new Error(`Unexpected extra LLM call index ${idx}`);
      },
    });

    mockGetOwnedAgentRunForRetry.mockResolvedValueOnce({
      run: {
        id: "cb2d1f50-8af5-4a07-a998-49d684f05da6",
        projectId: "proj-1",
        userId: "user-1",
        title: "calculateDiscount Follow-Up",
        prompt:
          "Fix calculateDiscount with finite validation, -0 canonical zero normalization, 222.231111 precision, and Vitest tests.",
        status: "failed",
        tokenUsage: { model: "gemini-3.5-flash-lite" },
      },
      messages: [
        {
          messageType: "source_context",
          structuredPayload: {
            sourceFiles: [
              {
                path: "src/discount.ts",
                content: origDiscount,
                language: "typescript",
                sizeBytes: Buffer.byteLength(origDiscount, "utf8"),
              },
            ],
          },
        },
      ],
      tasks: [
        {
          id: "t-plan",
          role: "planner",
          status: "completed",
          attempt: 1,
          outputPayload: { result: VALID_PLAN, observability: null },
        },
        {
          id: "t-arch",
          role: "architect",
          status: "completed",
          attempt: 2,
          outputPayload: { result: VALID_ARCHITECTURE, observability: null },
        },
        {
          id: "t-dev",
          role: "developer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: completeDevOutput, observability: null },
        },
        {
          id: "t-rev",
          role: "reviewer",
          status: "completed",
          attempt: 1,
          outputPayload: { result: approvedInitialReview, observability: null },
        },
        {
          id: "t-test",
          role: "tester",
          status: "failed",
          attempt: 1,
          outputPayload: null,
        },
      ],
    });

    mockStartAgentTask.mockResolvedValueOnce({
      id: "t-test",
      role: "tester",
      status: "running",
      attempt: 2,
      startedAt: new Date("2026-12-22T15:00:00.000Z"),
    });

    const coordinator = new CoordinatorAgent({ provider });
    const recovered = await coordinator.retryRun({
      userId: "user-1",
      runId: "cb2d1f50-8af5-4a07-a998-49d684f05da6",
      enableFinalCombinedReview: true,
    });

    expect(recovered.status).toBe("completed");
    expect(recovered.runId).toBe("cb2d1f50-8af5-4a07-a998-49d684f05da6");
    // Only Tester + final combined Reviewer ran (Planner..Developer were reused)
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[0]?.agentName).toBe("forgepilot.tester.v1");
    expect(provider.calls[1]?.agentName).toBe("forgepilot.reviewer.v1");
    expect(provider.calls[1]?.input).toContain("<developer_generated_patches>");
    expect(provider.calls[1]?.input).toContain("<tester_proposed_changes>");
    expect(provider.calls[1]?.input).toContain('"verificationOutcome": "verified_no_changes"');

    // Tester outcome classified cleanly without duplicate Developer/Tester patches or handoffs
    expect(recovered.tester.output?.proposedTestFiles).toEqual([]);
    expect(recovered.tester.output?.noChangesNeeded).toBe(true);
    expect(recovered.tester.output?.verificationOutcome).toBe("verified_no_changes");
    expect(recovered.tester.output?.verifiedUnchangedFiles).toHaveLength(1);
    expect(recovered.tester.output?.verifiedUnchangedFiles?.[0]?.filePath).toBe(
      "src/discount.test.ts",
    );
    expect(recovered.summary).toContain("verified 1 existing test file(s) unchanged");
    expect(recovered.observability.testerNoChangesNeeded).toBe(true);
    expect(recovered.observability.testerVerifiedUnchangedCount).toBe(1);

    expect(mockCreatePendingAgentRun).not.toHaveBeenCalled();
    expect(mockPersistGeneratedPatches).not.toHaveBeenCalled();
    expect(mockStartAgentTask).toHaveBeenCalledTimes(1);
    expect(mockStartAgentTask).toHaveBeenCalledWith(expect.objectContaining({ role: "tester" }));
    expect(mockPersistTesterPatches).toHaveBeenCalledTimes(1);
    expect(mockPersistCodeReview).toHaveBeenCalledTimes(1);
    expect(mockCompleteAgentTaskWithMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "tester",
        attemptOffset: 1,
        messagePayload: expect.objectContaining({
          verificationOutcome: "verified_no_changes",
          noChangesNeeded: true,
          changedTestFileCount: 0,
        }),
      }),
    );
    // Only final_combined_review message emitted via recordAgentMessage (no duplicate Tester handoff)
    expect(mockRecordAgentMessage).toHaveBeenCalledTimes(1);
    expect(mockRecordAgentMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        messageType: "review_result",
        senderRole: "reviewer",
      }),
    );
  });
});
