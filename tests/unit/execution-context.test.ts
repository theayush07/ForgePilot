import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockInsertValues,
  mockUpdateSet,
  mockUpdateSetWhereReturning,
  mockSelectLimit,
  mockSelectOrderBy,
  mockTxExecute,
  mockRecordAuditLog,
  mockTransaction,
} = vi.hoisted(() => ({
  mockInsertValues: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockUpdateSetWhereReturning: vi.fn(),
  mockSelectLimit: vi.fn(),
  mockSelectOrderBy: vi.fn(),
  mockTxExecute: vi.fn(),
  mockRecordAuditLog: vi.fn(),
  mockTransaction: vi.fn(),
}));

vi.mock("@/server/audit", () => ({
  recordAuditLog: mockRecordAuditLog,
}));

vi.mock("@/server/db", () => {
  const buildExecutor = () => ({
    execute: mockTxExecute,
    select: () => ({
      from: () => ({
        where: () => ({
          limit: mockSelectLimit,
          orderBy: mockSelectOrderBy,
        }),
      }),
    }),
    insert: (table: unknown) => ({
      values: (vals: unknown) => {
        mockInsertValues(table, vals);
        return {
          returning: async () => [{ id: "created-id", ...(vals as object) }],
        };
      },
    }),
    update: () => ({
      set: (vals: unknown) => {
        mockUpdateSet(vals);
        return {
          where: () => ({
            returning: () => mockUpdateSetWhereReturning(vals),
          }),
        };
      },
    }),
  });

  mockTransaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
    callback(buildExecutor()),
  );

  return {
    getDb: () => ({
      ...buildExecutor(),
      transaction: mockTransaction,
    }),
  };
});

import {
  completeAgentRun,
  createPendingAgentRun,
  DEFAULT_INTERRUPTED_RUN_REASON,
  failAgentRun,
  failAgentTaskWithMessage,
  InterruptedRunReconciliationError,
  markInterruptedRunAsFailed,
  persistCodeReview,
  persistGeneratedPatches,
  resumeFailedRunToRunning,
  RunStateTransitionError,
  startAgentTask,
  transitionRunToRunning,
  updateAgentTaskRetryProgress,
} from "@/server/agents/execution-context";

describe("ExecutionContext deterministic transitions and duplicate prevention", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("creates a pending agent run and persists an atomic audit log", async () => {
    const run = await createPendingAgentRun({
      userId: "user-1",
      projectId: "proj-1",
      title: "Auth Design",
      prompt: "Add password reset",
      model: "gemini-3.8-flash",
      provider: "gemini",
    });

    expect(run.status).toBe("pending");
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        action: "agent_run.created",
        resourceType: "agent_run",
        userId: "user-1",
      }),
    );
  });

  it("rejects invalid run state transition when run is not pending", async () => {
    mockUpdateSetWhereReturning.mockResolvedValueOnce([]);

    await expect(transitionRunToRunning("run-1", "user-1")).rejects.toBeInstanceOf(
      RunStateTransitionError,
    );
  });

  it("prevents duplicate agent_tasks rows when task already exists for (runId, role)", async () => {
    mockSelectLimit.mockResolvedValueOnce([
      {
        id: "existing-task-1",
        runId: "run-1",
        role: "planner",
        status: "completed",
        attempt: 1,
      },
    ]);

    const task = await startAgentTask({
      runId: "run-1",
      projectId: "proj-1",
      userId: "user-1",
      role: "planner",
      title: "Planning",
      description: "Plan task",
      inputPayload: {},
    });

    expect(task.id).toBe("existing-task-1");
    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it("persists completion summary, summary message, and audit log inside a transaction", async () => {
    mockUpdateSetWhereReturning.mockResolvedValueOnce([
      { id: "run-1", status: "completed", title: "Done" },
    ]);

    const completed = await completeAgentRun({
      runId: "run-1",
      projectId: "proj-1",
      userId: "user-1",
      title: "Done",
      summary: "All stages succeeded",
      tokenUsage: {
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        model: "gemini-3.8-flash",
        provider: "gemini",
        durationMs: 1200,
        retryCount: 0,
      },
    });

    expect(completed.status).toBe("completed");
    expect(mockInsertValues).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ action: "agent_run.completed" }),
    );
  });

  it("updates running tasks in place during retries and persists exhausted retry counts without duplicating rows", async () => {
    await updateAgentTaskRetryProgress({
      taskId: "task-1",
      userId: "user-1",
      role: "planner",
      agentId: "forgepilot.planner.v1",
      startedAtIso: "2026-12-19T09:00:00.000Z",
      event: {
        attempt: 1,
        nextAttempt: 2,
        maxAttempts: 3,
        retryCount: 1,
        delayMs: 1200,
        statusCode: 503,
        code: "PROVIDER_REQUEST_FAILED",
        providerErrorCode: "HTTP_503",
        errorMessage: "503 high demand",
        model: "gemini-3.8-flash",
        agentName: "forgepilot.planner.v1",
        requestStage: "structured_output",
        schemaId: "forgepilot.planner.v2",
      },
    });

    expect(mockInsertValues).not.toHaveBeenCalled();
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        attempt: 2,
        outputPayload: expect.objectContaining({
          observability: expect.objectContaining({
            status: "running",
            retryCount: 1,
            retryState: expect.objectContaining({
              retrying: true,
              currentAttempt: 2,
              maxAttempts: 3,
              message: "Gemini temporarily unavailable. Retrying...",
            }),
          }),
        }),
      }),
    );

    vi.clearAllMocks();

    await failAgentTaskWithMessage({
      taskId: "task-1",
      runId: "run-1",
      projectId: "proj-1",
      userId: "user-1",
      role: "planner",
      errorDetail: "503 high demand",
      metadata: {
        agentId: "forgepilot.planner.v1",
        role: "planner",
        status: "failed",
        model: "gemini-3.8-flash",
        provider: "gemini",
        interactionId: null,
        durationMs: 4500,
        attempts: 3,
        retryCount: 2,
        usage: null,
        estimatedCost: null,
        retryState: null,
        isMock: false,
        startedAt: "2026-12-19T09:00:00.000Z",
        completedAt: "2026-12-19T09:00:05.000Z",
        errorCode: "PROVIDER_REQUEST_FAILED",
        statusCode: 503,
        errorMessage: "503 high demand",
      },
    });

    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "failed",
        attempt: 3,
      }),
    );
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("resumes failed runs in place and suppresses duplicate audit logs on retry failure", async () => {
    mockUpdateSetWhereReturning.mockResolvedValueOnce([{ id: "run-1", status: "running" }]);

    const resumed = await resumeFailedRunToRunning("run-1", "user-1");
    expect(resumed.status).toBe("running");
    expect(mockInsertValues).not.toHaveBeenCalled();

    mockUpdateSetWhereReturning.mockResolvedValueOnce([{ id: "run-1", status: "failed" }]);
    await failAgentRun({
      runId: "run-1",
      projectId: "proj-1",
      userId: "user-1",
      errorMessage: "503 exhausted",
      errorCode: "PROVIDER_REQUEST_FAILED",
      skipAuditLog: true,
      tokenUsage: {
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
        retryCount: 5,
      },
    });

    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("persists generated patches idempotently without duplicating rows on retry", async () => {
    mockSelectOrderBy.mockResolvedValueOnce([]);
    const created = await persistGeneratedPatches({
      runId: "run-1",
      taskId: "task-dev",
      projectId: "proj-1",
      userId: "user-1",
      patches: [
        {
          filePath: "src/lib/reset.ts",
          operation: "create",
          unifiedDiff:
            "--- /dev/null\n+++ b/src/lib/reset.ts\n@@ -0,0 +1,1 @@\n+export const x = 1;",
          rationale: "Add password reset helper.",
          riskLevel: "low",
          relatedTasks: ["task-1"],
        },
      ],
    });
    expect(created).toHaveLength(1);
    expect(mockInsertValues).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    mockSelectOrderBy.mockResolvedValueOnce([
      { id: "patch-existing", filePath: "src/lib/reset.ts", approvalStatus: "pending" },
    ]);
    const existing = await persistGeneratedPatches({
      runId: "run-1",
      taskId: "task-dev",
      projectId: "proj-1",
      userId: "user-1",
      patches: [
        {
          filePath: "src/lib/reset.ts",
          operation: "create",
          unifiedDiff:
            "--- /dev/null\n+++ b/src/lib/reset.ts\n@@ -0,0 +1,1 @@\n+export const x = 1;",
          rationale: "Add password reset helper.",
          riskLevel: "low",
          relatedTasks: ["task-1"],
        },
      ],
    });
    expect(existing[0]?.id).toBe("patch-existing");
    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it("persists or updates a single run-scoped code_reviews row with highest severity", async () => {
    mockSelectLimit.mockResolvedValueOnce([]);
    const review = {
      reviewSummary: "Identified one high-severity missing rate limit.",
      verdict: "changes_requested" as const,
      findings: [
        {
          title: "Missing token expiration check",
          severity: "high" as const,
          category: "security" as const,
          origin: "verified" as const,
          filePath: "src/lib/reset.ts",
          lineNumber: 1,
          description: "Reset token expiration timestamp is never checked before accepting reset.",
          evidence: "export const x = 1;",
          recommendation: "Enforce expiresAt > Date.now() cleanly.",
          confidence: "high" as const,
        },
      ],
      unsupportedAssumptions: [],
    };

    const inserted = await persistCodeReview({
      runId: "run-1",
      projectId: "proj-1",
      userId: "user-1",
      review,
    });
    expect(inserted.verdict).toBe("changes_requested");
    expect(mockInsertValues).toHaveBeenCalledTimes(1);

    vi.clearAllMocks();
    mockSelectLimit.mockResolvedValueOnce([{ id: "review-existing" }]);
    mockUpdateSetWhereReturning.mockResolvedValueOnce([
      { id: "review-existing", verdict: "approved", highestSeverity: "info" },
    ]);

    const updated = await persistCodeReview({
      runId: "run-1",
      projectId: "proj-1",
      userId: "user-1",
      review: {
        reviewSummary: "All defects remediated cleanly.",
        verdict: "approved",
        findings: [],
        unsupportedAssumptions: [],
      },
    });
    expect(updated.id).toBe("review-existing");
    expect(mockInsertValues).not.toHaveBeenCalled();
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({
        verdict: "approved",
        highestSeverity: "info",
      }),
    );
  });
});

describe("markInterruptedRunAsFailed orphaned-run reconciliation", () => {
  const RUN_ID = "ea113100-1db8-4ba2-aca5-4a5aa073467d";
  const USER_ID = "user-owner-1";
  const PROJECT_ID = "proj-owner-1";
  const TESTER_TASK_ID = "task-tester-1";

  function makeCompletedTask(role: "planner" | "architect" | "developer" | "reviewer") {
    return {
      id: `task-${role}`,
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      role,
      status: "completed" as const,
      attempt: 1,
      errorDetail: null,
      outputPayload: { result: { ok: true }, observability: { role } },
    };
  }

  function makeTesterTask(overrides?: Record<string, unknown>) {
    return {
      id: TESTER_TASK_ID,
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      role: "tester" as const,
      status: "running" as const,
      attempt: 2,
      errorDetail: null,
      outputPayload: {
        observability: {
          role: "tester",
          status: "running",
          attempts: 1,
          retryCount: 1,
          retryState: { retrying: true, currentAttempt: 2, maxAttempts: 3 },
        },
      },
      ...overrides,
    };
  }

  function queueValidInterruptedSelects(overrides?: {
    run?: Record<string, unknown> | null;
    project?: Record<string, unknown> | null;
    tasks?: Array<Record<string, unknown>>;
    executions?: Array<{ id: string }>;
    testerPatches?: Array<{ id: string }>;
  }) {
    const runRow =
      overrides && "run" in overrides
        ? overrides.run
        : {
            id: RUN_ID,
            projectId: PROJECT_ID,
            userId: USER_ID,
            status: "running",
            errorMessage: null,
            prompt:
              "Execution-Idempotency-Marker: forgepilot-phase6d-controlled-run-marker-2026-v1",
          };
    mockSelectLimit.mockResolvedValueOnce(runRow ? [runRow] : []);

    const projectRow =
      overrides && "project" in overrides ? overrides.project : { id: PROJECT_ID, userId: USER_ID };
    mockSelectLimit.mockResolvedValueOnce(projectRow ? [projectRow] : []);

    mockSelectOrderBy.mockResolvedValueOnce(
      overrides?.tasks ?? [
        makeCompletedTask("planner"),
        makeCompletedTask("architect"),
        makeCompletedTask("developer"),
        makeCompletedTask("reviewer"),
        makeTesterTask(),
      ],
    );

    mockSelectLimit.mockResolvedValueOnce(overrides?.executions ?? []);
    mockSelectLimit.mockResolvedValueOnce(overrides?.testerPatches ?? []);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockSelectLimit.mockReset();
    mockSelectOrderBy.mockReset();
    mockUpdateSetWhereReturning.mockReset();
    mockTxExecute.mockReset().mockResolvedValue({ rows: [] });
  });

  it("atomically reconciles an interrupted run and Tester task while preserving attempt history, credentials redaction, and audit logging", async () => {
    queueValidInterruptedSelects();
    mockUpdateSetWhereReturning
      .mockResolvedValueOnce([
        {
          id: RUN_ID,
          projectId: PROJECT_ID,
          userId: USER_ID,
          status: "failed",
          errorMessage:
            "Reconciled after idle WebSocket disconnect on [REDACTED_URL] (password=[REDACTED])",
        },
      ])
      .mockResolvedValueOnce([
        makeTesterTask({
          status: "failed",
          attempt: 2,
          errorDetail:
            "Reconciled after idle WebSocket disconnect on [REDACTED_URL] (password=[REDACTED])",
        }),
      ]);

    const res = await markInterruptedRunAsFailed(RUN_ID, USER_ID, {
      expectedProjectId: PROJECT_ID,
      reason:
        "Reconciled after idle WebSocket disconnect on postgresql://owner:secretpw@ep-host/neondb (password=supersecret)",
    });

    expect(mockTxExecute).toHaveBeenCalledTimes(1);
    expect(res.reconciled).toBe(true);
    expect(res.alreadyReconciled).toBe(false);
    expect(res.reason).not.toContain("secretpw");
    expect(res.reason).not.toContain("supersecret");
    expect(res.reason).toContain("[REDACTED_URL]");
    expect(res.testerTask.attempt).toBe(2);

    // Only agent_runs and tester agent_tasks updated; Tester attempt/outputPayload remain preserved
    expect(mockUpdateSet).toHaveBeenCalledTimes(2);
    expect(mockUpdateSet.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        status: "failed",
        errorMessage: res.reason,
      }),
    );
    expect(mockUpdateSet.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        status: "failed",
        errorDetail: res.reason,
      }),
    );
    expect(mockUpdateSet.mock.calls[1]?.[0]).not.toHaveProperty("attempt");
    expect(mockUpdateSet.mock.calls[1]?.[0]).not.toHaveProperty("outputPayload");

    expect(mockInsertValues).not.toHaveBeenCalled();
    expect(mockRecordAuditLog).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        action: "agent_run.reconciled_interrupted",
        resourceType: "agent_run",
        resourceId: RUN_ID,
        userId: USER_ID,
        projectId: PROJECT_ID,
      }),
    );
  });

  it("fails closed on missing run, wrong project ID, or wrong project ownership without mutating state", async () => {
    mockSelectLimit.mockResolvedValueOnce([]);
    await expect(markInterruptedRunAsFailed("wrong-run", USER_ID)).rejects.toMatchObject({
      code: "RUN_NOT_FOUND",
    });

    vi.clearAllMocks();
    mockSelectLimit.mockReset();
    mockSelectOrderBy.mockReset();
    mockSelectLimit.mockResolvedValueOnce([
      { id: RUN_ID, projectId: PROJECT_ID, userId: USER_ID, status: "running" },
    ]);
    await expect(
      markInterruptedRunAsFailed(RUN_ID, USER_ID, { expectedProjectId: "other-project" }),
    ).rejects.toMatchObject({ code: "PROJECT_MISMATCH" });

    vi.clearAllMocks();
    mockSelectLimit.mockReset();
    mockSelectOrderBy.mockReset();
    mockSelectLimit
      .mockResolvedValueOnce([
        { id: RUN_ID, projectId: PROJECT_ID, userId: USER_ID, status: "running" },
      ])
      .mockResolvedValueOnce([]);
    await expect(markInterruptedRunAsFailed(RUN_ID, USER_ID)).rejects.toMatchObject({
      code: "PROJECT_OWNERSHIP_FAILED",
    });

    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("fails closed when parent run status is not running", async () => {
    for (const status of ["pending", "completed", "cancelled", "failed"] as const) {
      vi.clearAllMocks();
      mockSelectLimit.mockReset();
      mockSelectOrderBy.mockReset();
      queueValidInterruptedSelects({
        run: {
          id: RUN_ID,
          projectId: PROJECT_ID,
          userId: USER_ID,
          status,
          errorMessage: status === "failed" ? "Different unrelated failure" : null,
        },
      });
      await expect(markInterruptedRunAsFailed(RUN_ID, USER_ID)).rejects.toMatchObject({
        code: "INVALID_RUN_STATUS",
      });
      expect(mockUpdateSet).not.toHaveBeenCalled();
      expect(mockRecordAuditLog).not.toHaveBeenCalled();
    }
  });

  it("fails closed when Tester task is not cleanly running or already produced output", async () => {
    for (const status of ["pending", "completed", "failed"] as const) {
      vi.clearAllMocks();
      mockSelectLimit.mockReset();
      mockSelectOrderBy.mockReset();
      queueValidInterruptedSelects({
        tasks: [
          makeCompletedTask("planner"),
          makeCompletedTask("architect"),
          makeCompletedTask("developer"),
          makeCompletedTask("reviewer"),
          makeTesterTask({ status }),
        ],
      });
      await expect(markInterruptedRunAsFailed(RUN_ID, USER_ID)).rejects.toMatchObject({
        code: "INVALID_TESTER_TASK_STATUS",
      });
      expect(mockUpdateSet).not.toHaveBeenCalled();
    }

    vi.clearAllMocks();
    mockSelectLimit.mockReset();
    mockSelectOrderBy.mockReset();
    queueValidInterruptedSelects({
      tasks: [
        makeCompletedTask("planner"),
        makeCompletedTask("architect"),
        makeCompletedTask("developer"),
        makeCompletedTask("reviewer"),
        makeTesterTask({ outputPayload: { result: { testCases: [] }, observability: {} } }),
      ],
    });
    await expect(markInterruptedRunAsFailed(RUN_ID, USER_ID)).rejects.toMatchObject({
      code: "UNEXPECTED_TESTER_RESULT",
    });
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it("fails closed when any preceding specialist stage is incomplete", async () => {
    for (const incompleteRole of ["planner", "architect", "developer", "reviewer"] as const) {
      vi.clearAllMocks();
      mockSelectLimit.mockReset();
      mockSelectOrderBy.mockReset();
      queueValidInterruptedSelects({
        tasks: [
          makeCompletedTask("planner"),
          makeCompletedTask("architect"),
          makeCompletedTask("developer"),
          makeCompletedTask("reviewer"),
          makeTesterTask(),
        ].map((t) => (t.role === incompleteRole ? { ...t, status: "failed" } : t)),
      });

      await expect(markInterruptedRunAsFailed(RUN_ID, USER_ID)).rejects.toMatchObject({
        code: "PREREQUISITE_STAGE_INCOMPLETE",
      });
      expect(mockUpdateSet).not.toHaveBeenCalled();
    }
  });

  it("fails closed when existing test executions or Tester patches already exist", async () => {
    queueValidInterruptedSelects({ executions: [{ id: "exec-1" }] });
    await expect(markInterruptedRunAsFailed(RUN_ID, USER_ID)).rejects.toMatchObject({
      code: "EXISTING_TEST_EXECUTION",
    });

    vi.clearAllMocks();
    mockSelectLimit.mockReset();
    mockSelectOrderBy.mockReset();
    queueValidInterruptedSelects({ testerPatches: [{ id: "tester-patch-1" }] });
    await expect(markInterruptedRunAsFailed(RUN_ID, USER_ID)).rejects.toMatchObject({
      code: "EXISTING_TESTER_PATCHES",
    });

    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("fails closed on concurrent state mutation when conditional UPDATE returns 0 rows", async () => {
    queueValidInterruptedSelects();
    mockUpdateSetWhereReturning.mockResolvedValueOnce([]);

    await expect(markInterruptedRunAsFailed(RUN_ID, USER_ID)).rejects.toBeInstanceOf(
      InterruptedRunReconciliationError,
    );
    expect(mockRecordAuditLog).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockSelectLimit.mockReset();
    mockSelectOrderBy.mockReset();
    mockUpdateSetWhereReturning.mockReset();
    queueValidInterruptedSelects();
    mockUpdateSetWhereReturning
      .mockResolvedValueOnce([{ id: RUN_ID, status: "failed" }])
      .mockResolvedValueOnce([]);

    await expect(markInterruptedRunAsFailed(RUN_ID, USER_ID)).rejects.toMatchObject({
      code: "CONCURRENT_STATE_CHANGE",
    });
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("is idempotent on repeated calls after exact interruption reconciliation without duplicate writes or audits", async () => {
    queueValidInterruptedSelects({
      run: {
        id: RUN_ID,
        projectId: PROJECT_ID,
        userId: USER_ID,
        status: "failed",
        errorMessage: DEFAULT_INTERRUPTED_RUN_REASON,
      },
      tasks: [
        makeCompletedTask("planner"),
        makeCompletedTask("architect"),
        makeCompletedTask("developer"),
        makeCompletedTask("reviewer"),
        makeTesterTask({
          status: "failed",
          errorDetail: DEFAULT_INTERRUPTED_RUN_REASON,
        }),
      ],
    });

    const repeat = await markInterruptedRunAsFailed(RUN_ID, USER_ID);

    expect(repeat.reconciled).toBe(false);
    expect(repeat.alreadyReconciled).toBe(true);
    expect(repeat.run.status).toBe("failed");
    expect(repeat.testerTask.status).toBe("failed");
    expect(repeat.testerTask.attempt).toBe(2);
    expect(mockUpdateSet).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });
});
