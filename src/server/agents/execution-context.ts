import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import { computeDiffPreview } from "@/lib/diff-utils";
import {
  detectSecretInContent,
  type SourceContextFile,
  validateSafeRepoRelativePath,
} from "@/lib/source-context";
import type { ProviderRetryEvent } from "@/server/ai/types";
import { type AuditRequestContext, recordAuditLog } from "@/server/audit";
import { getDb } from "@/server/db";
import {
  agentMessages,
  agentRuns,
  agentTasks,
  codeReviews,
  generatedPatches,
  projects,
  type ReviewFindingRecord,
  type RunTokenUsage,
  testExecutions,
} from "@/server/db/schema";
import type { AgentRole } from "@/types/platform";
import type {
  DeveloperOutput,
  DeveloperPatch,
  ReviewerFinding,
  ReviewerOutput,
  TesterOutput,
} from "./agent-schemas";
import type { AgentObservabilityMetadata } from "./agent-types";
import { normalizeTesterOutput } from "./tester-agent";

export type AgentRunRecord = typeof agentRuns.$inferSelect;
export type AgentTaskRecord = typeof agentTasks.$inferSelect;
export type AgentMessageRecord = typeof agentMessages.$inferSelect;
export type GeneratedPatchRecord = typeof generatedPatches.$inferSelect;
export type CodeReviewRecord = typeof codeReviews.$inferSelect;
export type SpecialistRole = Extract<
  AgentRole,
  "planner" | "architect" | "developer" | "reviewer" | "tester"
>;

export class RunStateTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunStateTransitionError";
  }
}

/**
 * Creates a new agent_runs row in deterministic `pending` state alongside an atomic audit entry.
 */
export async function createPendingAgentRun(params: {
  userId: string;
  projectId: string;
  title: string;
  prompt: string;
  model: string;
  modelsUsed?: string[];
  modelsByRole?: Record<string, string>;
  provider: "gemini" | "mock";
  auditContext?: AuditRequestContext;
}): Promise<AgentRunRecord> {
  return getDb().transaction(async (tx) => {
    const [created] = await tx
      .insert(agentRuns)
      .values({
        userId: params.userId,
        projectId: params.projectId,
        title: params.title.slice(0, 160),
        prompt: params.prompt,
        status: "pending",
        tokenUsage: {
          inputTokens: null,
          outputTokens: null,
          totalTokens: null,
          model: params.model,
          ...(params.modelsUsed ? { modelsUsed: params.modelsUsed } : {}),
          ...(params.modelsByRole ? { modelsByRole: params.modelsByRole } : {}),
          provider: params.provider,
          isMock: params.provider === "mock",
        },
      })
      .returning();

    if (!created) {
      throw new Error("Failed to insert pending agent_runs row.");
    }

    await recordAuditLog(tx, {
      userId: params.userId,
      projectId: params.projectId,
      action: "agent_run.created",
      resourceType: "agent_run",
      resourceId: created.id,
      metadata: {
        model: params.model,
        provider: params.provider,
      },
      context: params.auditContext,
    });

    return created;
  });
}

/**
 * Transitions an agent run deterministically from `pending` to `running`.
 */
export async function transitionRunToRunning(
  runId: string,
  userId: string,
): Promise<AgentRunRecord> {
  const now = new Date();
  const [updated] = await getDb()
    .update(agentRuns)
    .set({
      status: "running",
      startedAt: now,
      updatedAt: now,
    })
    .where(
      and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.status, "pending")),
    )
    .returning();

  if (!updated) {
    throw new RunStateTransitionError(
      `Cannot transition agent run ${runId} from pending to running.`,
    );
  }

  return updated;
}

export async function getOwnedAgentRunForRetry(
  runId: string,
  userId: string,
): Promise<{
  run: AgentRunRecord;
  tasks: AgentTaskRecord[];
  messages: AgentMessageRecord[];
} | null> {
  const db = getDb();
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
    .limit(1);

  if (!run) {
    return null;
  }

  const [tasks, messages] = await Promise.all([
    db
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.runId, runId), eq(agentTasks.userId, userId)))
      .orderBy(asc(agentTasks.createdAt)),
    db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.runId, runId), eq(agentMessages.userId, userId)))
      .orderBy(asc(agentMessages.createdAt)),
  ]);

  return { run, tasks, messages };
}

/**
 * Transitions a failed agent run deterministically back to `running` without creating duplicate run or audit rows.
 */
export async function resumeFailedRunToRunning(
  runId: string,
  userId: string,
): Promise<AgentRunRecord> {
  const now = new Date();
  const [updated] = await getDb()
    .update(agentRuns)
    .set({
      status: "running",
      errorMessage: null,
      summary: null,
      completedAt: null,
      updatedAt: now,
    })
    .where(
      and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId), eq(agentRuns.status, "failed")),
    )
    .returning();

  if (!updated) {
    throw new RunStateTransitionError(
      `Cannot retry agent run ${runId}: run is not in failed state.`,
    );
  }

  return updated;
}

export const DEFAULT_INTERRUPTED_RUN_REASON =
  "Run interrupted mid-Tester stage before completion due to pooled database connection error; reconciled cleanly for Tester-only resume.";

export type InterruptedRunReconciliationErrorCode =
  | "INVALID_RUN_ID"
  | "RUN_NOT_FOUND"
  | "PROJECT_MISMATCH"
  | "PROJECT_OWNERSHIP_FAILED"
  | "INVALID_RUN_STATUS"
  | "PREREQUISITE_STAGE_INCOMPLETE"
  | "INVALID_TESTER_TASK_STATUS"
  | "UNEXPECTED_TESTER_RESULT"
  | "EXISTING_TEST_EXECUTION"
  | "EXISTING_TESTER_PATCHES"
  | "CONCURRENT_STATE_CHANGE";

export class InterruptedRunReconciliationError extends RunStateTransitionError {
  readonly code: InterruptedRunReconciliationErrorCode;

  constructor(code: InterruptedRunReconciliationErrorCode, message: string) {
    super(message);
    this.name = "InterruptedRunReconciliationError";
    this.code = code;
  }
}

export interface MarkInterruptedRunOptions {
  expectedProjectId?: string;
  reason?: string;
  auditContext?: AuditRequestContext;
}

export interface MarkInterruptedRunResult {
  run: AgentRunRecord;
  testerTask: AgentTaskRecord;
  reconciled: boolean;
  alreadyReconciled: boolean;
  reason: string;
}

function sanitizeInterruptionReason(rawReason?: string): string {
  const trimmed = rawReason?.trim();
  if (!trimmed) {
    return DEFAULT_INTERRUPTED_RUN_REASON;
  }
  return trimmed
    .replace(/(?:postgres(?:ql)?|wss?|https?):\/\/[^\s"'`]+/gi, "[REDACTED_URL]")
    .replace(/[^\s"'`@:/]+:[^\s"'`@]+@[^\s"'`/]+/g, "[REDACTED_HOST]")
    .replace(
      /\b(password|passwd|secret|token|connectionString|database_url)\s*=\s*([^\s"'`&,;)]+)/gi,
      "$1=[REDACTED]",
    )
    .slice(0, 500);
}

const PREREQUISITE_ROLES: ReadonlyArray<Exclude<SpecialistRole, "tester">> = [
  "planner",
  "architect",
  "developer",
  "reviewer",
];

function hasCompletedStageResult(task: AgentTaskRecord): boolean {
  if (
    task.status !== "completed" ||
    !task.outputPayload ||
    typeof task.outputPayload !== "object"
  ) {
    return false;
  }
  return "result" in task.outputPayload && task.outputPayload.result != null;
}

/**
 * Atomically and idempotently reconciles an orphaned in-flight run whose Planner..Reviewer stages
 * completed cleanly while Tester remained `running` with zero test executions or Tester patches.
 * Preserves Tester `attempt` and retry observability so `CoordinatorAgent.retryRun()` can safely resume.
 */
export async function markInterruptedRunAsFailed(
  runId: string,
  userId: string,
  options?: MarkInterruptedRunOptions,
): Promise<MarkInterruptedRunResult> {
  if (!runId.trim() || !userId.trim()) {
    throw new InterruptedRunReconciliationError(
      "INVALID_RUN_ID",
      "Both runId and userId are required to reconcile an interrupted run.",
    );
  }

  const sanitizedReason = sanitizeInterruptionReason(options?.reason);

  return getDb().transaction(async (tx) => {
    const maybeExecutableTx = tx as { execute?: (query: unknown) => Promise<unknown> };
    if (typeof maybeExecutableTx.execute === "function") {
      await maybeExecutableTx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext('forgepilot.reconcile_interrupted_run'), hashtext(${runId}))`,
      );
    }

    const [run] = await tx
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
      .limit(1);

    if (!run) {
      throw new InterruptedRunReconciliationError(
        "RUN_NOT_FOUND",
        `Run ${runId} was not found or ownership check failed.`,
      );
    }

    if (options?.expectedProjectId && run.projectId !== options.expectedProjectId) {
      throw new InterruptedRunReconciliationError(
        "PROJECT_MISMATCH",
        `Run ${runId} does not belong to expected project ${options.expectedProjectId}.`,
      );
    }

    const [ownedProject] = await tx
      .select()
      .from(projects)
      .where(and(eq(projects.id, run.projectId), eq(projects.userId, userId)))
      .limit(1);

    if (!ownedProject) {
      throw new InterruptedRunReconciliationError(
        "PROJECT_OWNERSHIP_FAILED",
        `Project ownership verification failed for run ${runId}.`,
      );
    }

    const tasks = await tx
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.runId, runId), eq(agentTasks.userId, userId)))
      .orderBy(asc(agentTasks.createdAt));

    for (const role of PREREQUISITE_ROLES) {
      const matches = tasks.filter((task) => task.role === role);
      if (matches.length !== 1 || !hasCompletedStageResult(matches[0]!)) {
        throw new InterruptedRunReconciliationError(
          "PREREQUISITE_STAGE_INCOMPLETE",
          `Prerequisite stage "${role}" must be completed with valid output before Tester-only recovery.`,
        );
      }
    }

    const testerMatches = tasks.filter((task) => task.role === "tester");
    if (testerMatches.length !== 1 || tasks.length !== 5) {
      throw new InterruptedRunReconciliationError(
        "INVALID_TESTER_TASK_STATUS",
        `Expected exactly 5 stage tasks including one Tester task for run ${runId}.`,
      );
    }

    const testerTask = testerMatches[0]!;
    const testerHasResult =
      testerTask.outputPayload !== null &&
      typeof testerTask.outputPayload === "object" &&
      "result" in testerTask.outputPayload &&
      testerTask.outputPayload.result != null;
    if (testerHasResult) {
      throw new InterruptedRunReconciliationError(
        "UNEXPECTED_TESTER_RESULT",
        `Tester task ${testerTask.id} already persisted a result payload.`,
      );
    }

    const existingExecution = await tx
      .select({ id: testExecutions.id })
      .from(testExecutions)
      .where(eq(testExecutions.runId, runId))
      .limit(1);

    if (existingExecution.length > 0) {
      throw new InterruptedRunReconciliationError(
        "EXISTING_TEST_EXECUTION",
        `Run ${runId} already has persisted test execution records.`,
      );
    }

    const existingTesterPatches = await tx
      .select({ id: generatedPatches.id })
      .from(generatedPatches)
      .where(and(eq(generatedPatches.runId, runId), eq(generatedPatches.taskId, testerTask.id)))
      .limit(1);

    if (existingTesterPatches.length > 0) {
      throw new InterruptedRunReconciliationError(
        "EXISTING_TESTER_PATCHES",
        `Run ${runId} already has persisted Tester patches.`,
      );
    }

    // Idempotent no-op if this exact interrupted run & Tester task were already reconciled
    if (
      run.status === "failed" &&
      testerTask.status === "failed" &&
      run.errorMessage === sanitizedReason &&
      testerTask.errorDetail === sanitizedReason
    ) {
      return {
        run,
        testerTask,
        reconciled: false,
        alreadyReconciled: true,
        reason: sanitizedReason,
      };
    }

    if (run.status !== "running") {
      throw new InterruptedRunReconciliationError(
        "INVALID_RUN_STATUS",
        `Run ${runId} must be in "running" state to reconcile interruption (actual: "${run.status}").`,
      );
    }

    if (testerTask.status !== "running" || testerTask.errorDetail !== null) {
      throw new InterruptedRunReconciliationError(
        "INVALID_TESTER_TASK_STATUS",
        `Tester task ${testerTask.id} must be in clean "running" state to reconcile interruption (actual: "${testerTask.status}").`,
      );
    }

    const now = new Date();
    const [updatedRun] = await tx
      .update(agentRuns)
      .set({
        status: "failed",
        errorMessage: sanitizedReason,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentRuns.id, runId),
          eq(agentRuns.userId, userId),
          eq(agentRuns.projectId, ownedProject.id),
          eq(agentRuns.status, "running"),
        ),
      )
      .returning();

    if (!updatedRun) {
      throw new InterruptedRunReconciliationError(
        "CONCURRENT_STATE_CHANGE",
        `Run ${runId} changed state concurrently before interruption reconciliation could complete.`,
      );
    }

    const [updatedTesterTask] = await tx
      .update(agentTasks)
      .set({
        status: "failed",
        errorDetail: sanitizedReason,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentTasks.id, testerTask.id),
          eq(agentTasks.runId, runId),
          eq(agentTasks.userId, userId),
          eq(agentTasks.role, "tester"),
          eq(agentTasks.status, "running"),
        ),
      )
      .returning();

    if (!updatedTesterTask) {
      throw new InterruptedRunReconciliationError(
        "CONCURRENT_STATE_CHANGE",
        `Tester task ${testerTask.id} changed state concurrently during interruption reconciliation.`,
      );
    }

    await recordAuditLog(tx, {
      userId,
      projectId: ownedProject.id,
      action: "agent_run.reconciled_interrupted",
      resourceType: "agent_run",
      resourceId: runId,
      metadata: {
        testerTaskId: updatedTesterTask.id,
        testerAttempt: updatedTesterTask.attempt,
        previousRunStatus: "running",
        newRunStatus: "failed",
        previousTesterStatus: "running",
        newTesterStatus: "failed",
        reason: sanitizedReason,
      },
      context: options?.auditContext,
    });

    return {
      run: updatedRun,
      testerTask: updatedTesterTask,
      reconciled: true,
      alreadyReconciled: false,
      reason: sanitizedReason,
    };
  });
}

/**
 * Creates or retrieves a unique agent_tasks row for (runId, role), preventing duplicate task records.
 */
export async function startAgentTask(params: {
  runId: string;
  projectId: string;
  userId: string;
  role: SpecialistRole;
  title: string;
  description: string;
  dependsOnTaskIds?: string[];
  inputPayload: Record<string, unknown>;
  model?: string;
  agentId?: string;
  provider?: "gemini" | "mock";
}): Promise<AgentTaskRecord> {
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const buildRunningObservability = (
      attempt: number,
      startedAt: Date,
    ): Record<string, unknown> | undefined => {
      if (!params.model) {
        return undefined;
      }
      return {
        observability: {
          agentId: params.agentId ?? `forgepilot.${params.role}.v1`,
          role: params.role,
          status: "running",
          model: params.model,
          provider: params.provider ?? "gemini",
          interactionId: null,
          durationMs: 0,
          attempts: attempt,
          retryCount: Math.max(0, attempt - 1),
          usage: null,
          estimatedCost: null,
          retryState: null,
          isMock: params.provider === "mock",
          startedAt: startedAt.toISOString(),
          completedAt: now.toISOString(),
        } satisfies AgentObservabilityMetadata,
      };
    };

    const existing = await tx
      .select()
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.runId, params.runId),
          eq(agentTasks.userId, params.userId),
          eq(agentTasks.role, params.role),
        ),
      )
      .limit(1);

    const existingRow = existing[0];
    if (existingRow) {
      if (existingRow.status === "completed") {
        return existingRow;
      }
      const nextAttempt = existingRow.attempt + 1;
      const startedAt = existingRow.startedAt ?? now;
      const runningPayload = buildRunningObservability(nextAttempt, startedAt);
      const [updated] = await tx
        .update(agentTasks)
        .set({
          status: "running",
          attempt: nextAttempt,
          errorDetail: null,
          ...(runningPayload ? { outputPayload: runningPayload } : {}),
          startedAt,
          updatedAt: now,
        })
        .where(eq(agentTasks.id, existingRow.id))
        .returning();
      return updated ?? existingRow;
    }

    const initialPayload = buildRunningObservability(1, now);
    const [created] = await tx
      .insert(agentTasks)
      .values({
        runId: params.runId,
        projectId: params.projectId,
        userId: params.userId,
        role: params.role,
        title: params.title,
        description: params.description,
        status: "running",
        dependsOnTaskIds: params.dependsOnTaskIds ?? [],
        inputPayload: params.inputPayload,
        ...(initialPayload ? { outputPayload: initialPayload } : {}),
        attempt: 1,
        startedAt: now,
      })
      .returning();

    if (!created) {
      throw new Error(`Failed to insert ${params.role} agent_tasks row.`);
    }

    return created;
  });
}

/**
 * Updates an in-flight agent task in place during bounded transient retries without marking it failed
 * or creating duplicate task, run, or audit rows.
 */
export async function updateAgentTaskRetryProgress(params: {
  taskId: string;
  userId: string;
  role: SpecialistRole;
  agentId: string;
  attemptOffset?: number;
  startedAtIso: string;
  event: ProviderRetryEvent;
}): Promise<void> {
  const offset = params.attemptOffset ?? 0;
  const observability: AgentObservabilityMetadata = {
    agentId: params.agentId,
    role: params.role,
    status: "running",
    model: params.event.model,
    provider: "gemini",
    schemaId: params.event.schemaId,
    interactionId: null,
    durationMs: params.event.delayMs,
    attempts: offset + params.event.attempt,
    retryCount: offset + params.event.retryCount,
    usage: null,
    estimatedCost: null,
    isMock: false,
    startedAt: params.startedAtIso,
    completedAt: new Date().toISOString(),
    errorCode: params.event.code,
    ...(params.event.providerErrorCode
      ? { providerErrorCode: params.event.providerErrorCode }
      : {}),
    ...(params.event.statusCode ? { statusCode: params.event.statusCode } : {}),
    requestStage: params.event.requestStage,
    errorMessage: params.event.errorMessage,
    retryState: {
      retrying: true,
      currentAttempt: params.event.nextAttempt,
      maxAttempts: params.event.maxAttempts,
      lastStatusCode: params.event.statusCode,
      lastErrorCode: params.event.code,
      message: "Gemini temporarily unavailable. Retrying...",
      delayMs: params.event.delayMs,
    },
  };

  await getDb()
    .update(agentTasks)
    .set({
      attempt: offset + params.event.nextAttempt,
      updatedAt: new Date(),
      outputPayload: { observability },
    })
    .where(
      and(
        eq(agentTasks.id, params.taskId),
        eq(agentTasks.userId, params.userId),
        eq(agentTasks.status, "running"),
      ),
    );
}

/**
 * Completes an agent task and records the corresponding handoff/result message transactionally.
 */
export async function completeAgentTaskWithMessage(params: {
  taskId: string;
  runId: string;
  projectId: string;
  userId: string;
  role: SpecialistRole;
  outputPayload: Record<string, unknown>;
  metadata: AgentObservabilityMetadata;
  attemptOffset?: number;
  messageContent: string;
  messageType: string;
  messagePayload?: Record<string, unknown>;
}): Promise<AgentTaskRecord> {
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const offset = params.attemptOffset ?? 0;
    const stageAttempts = params.metadata.attempts ?? 1 + params.metadata.retryCount;
    const totalAttempts = offset + stageAttempts;
    const totalRetries = offset + params.metadata.retryCount;
    const persistedMetadata: AgentObservabilityMetadata = {
      ...params.metadata,
      attempts: totalAttempts,
      retryCount: totalRetries,
      retryState: null,
    };

    const [updated] = await tx
      .update(agentTasks)
      .set({
        status: "completed",
        attempt: totalAttempts,
        errorDetail: null,
        outputPayload: {
          result: params.outputPayload,
          observability: persistedMetadata,
        },
        completedAt: now,
        updatedAt: now,
      })
      .where(and(eq(agentTasks.id, params.taskId), eq(agentTasks.userId, params.userId)))
      .returning();

    if (!updated) {
      throw new Error(`Agent task ${params.taskId} not found during completion.`);
    }

    await tx.insert(agentMessages).values({
      runId: params.runId,
      taskId: params.taskId,
      projectId: params.projectId,
      userId: params.userId,
      senderRole: params.role,
      recipientRole: "coordinator",
      messageType: params.messageType,
      content: params.messageContent,
      structuredPayload: params.messagePayload ?? {
        model: persistedMetadata.model,
        durationMs: persistedMetadata.durationMs,
        attempts: totalAttempts,
        retryCount: totalRetries,
        usage: persistedMetadata.usage,
      },
    });

    return updated;
  });
}

/**
 * Marks an agent task failed and records a diagnostic failure message transactionally.
 */
export async function failAgentTaskWithMessage(params: {
  taskId: string;
  runId: string;
  projectId: string;
  userId: string;
  role: SpecialistRole;
  errorDetail: string;
  metadata: AgentObservabilityMetadata | null;
  attemptOffset?: number;
}): Promise<void> {
  await getDb().transaction(async (tx) => {
    const now = new Date();
    const offset = params.attemptOffset ?? 0;
    const stageAttempts = params.metadata
      ? (params.metadata.attempts ?? 1 + params.metadata.retryCount)
      : 1;
    const totalAttempts = offset + stageAttempts;
    const totalRetries = offset + (params.metadata?.retryCount ?? 0);
    const persistedMetadata: AgentObservabilityMetadata | null = params.metadata
      ? {
          ...params.metadata,
          attempts: totalAttempts,
          retryCount: totalRetries,
          retryState: null,
        }
      : null;

    await tx
      .update(agentTasks)
      .set({
        status: "failed",
        attempt: totalAttempts,
        errorDetail: params.errorDetail,
        ...(persistedMetadata ? { outputPayload: { observability: persistedMetadata } } : {}),
        completedAt: now,
        updatedAt: now,
      })
      .where(and(eq(agentTasks.id, params.taskId), eq(agentTasks.userId, params.userId)));

    await tx.insert(agentMessages).values({
      runId: params.runId,
      taskId: params.taskId,
      projectId: params.projectId,
      userId: params.userId,
      senderRole: params.role,
      recipientRole: "coordinator",
      messageType: "error",
      content: params.errorDetail,
      structuredPayload: persistedMetadata
        ? {
            model: persistedMetadata.model,
            errorCode: persistedMetadata.errorCode ?? "AGENT_EXECUTION_ERROR",
            statusCode: persistedMetadata.statusCode ?? null,
            providerErrorCode: persistedMetadata.providerErrorCode ?? null,
            durationMs: persistedMetadata.durationMs,
            attempts: totalAttempts,
            retryCount: totalRetries,
          }
        : undefined,
    });
  });
}

/**
 * Persists an inter-agent orchestration message.
 */
export async function recordAgentMessage(params: {
  runId: string;
  taskId?: string | null;
  projectId: string;
  userId: string;
  senderRole: AgentRole;
  recipientRole?: AgentRole | null;
  messageType: string;
  content: string;
  structuredPayload?: Record<string, unknown>;
}): Promise<void> {
  await getDb()
    .insert(agentMessages)
    .values({
      runId: params.runId,
      taskId: params.taskId ?? null,
      projectId: params.projectId,
      userId: params.userId,
      senderRole: params.senderRole,
      recipientRole: params.recipientRole ?? null,
      messageType: params.messageType,
      content: params.content,
      structuredPayload: params.structuredPayload,
    });
}

/**
 * Marks a running agent run completed and persists final summary, usage, message, and audit log.
 */
export async function completeAgentRun(params: {
  runId: string;
  projectId: string;
  userId: string;
  title: string;
  summary: string;
  tokenUsage: RunTokenUsage;
  auditContext?: AuditRequestContext;
}): Promise<AgentRunRecord> {
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const [updated] = await tx
      .update(agentRuns)
      .set({
        title: params.title.slice(0, 160),
        status: "completed",
        summary: params.summary,
        tokenUsage: params.tokenUsage,
        completedAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(agentRuns.id, params.runId),
          eq(agentRuns.userId, params.userId),
          eq(agentRuns.status, "running"),
        ),
      )
      .returning();

    if (!updated) {
      throw new RunStateTransitionError(
        `Cannot complete run ${params.runId}: not in running state.`,
      );
    }

    await tx.insert(agentMessages).values({
      runId: params.runId,
      projectId: params.projectId,
      userId: params.userId,
      senderRole: "coordinator",
      recipientRole: null,
      messageType: "summary",
      content: params.summary,
      structuredPayload: {
        status: "completed",
        tokenUsage: params.tokenUsage,
      },
    });

    await recordAuditLog(tx, {
      userId: params.userId,
      projectId: params.projectId,
      action: "agent_run.completed",
      resourceType: "agent_run",
      resourceId: params.runId,
      metadata: {
        model: params.tokenUsage.model,
        durationMs: params.tokenUsage.durationMs,
        totalTokens: params.tokenUsage.totalTokens,
      },
      context: params.auditContext,
    });

    return updated;
  });
}

/**
 * Marks a running/pending agent run failed and persists diagnostics and audit log atomically.
 */
export async function failAgentRun(params: {
  runId: string;
  projectId: string;
  userId: string;
  errorMessage: string;
  errorCode: string;
  tokenUsage: RunTokenUsage;
  skipAuditLog?: boolean;
  auditContext?: AuditRequestContext;
}): Promise<AgentRunRecord> {
  return getDb().transaction(async (tx) => {
    const now = new Date();
    const [updated] = await tx
      .update(agentRuns)
      .set({
        status: "failed",
        errorMessage: params.errorMessage,
        tokenUsage: params.tokenUsage,
        completedAt: now,
        updatedAt: now,
      })
      .where(and(eq(agentRuns.id, params.runId), eq(agentRuns.userId, params.userId)))
      .returning();

    if (!updated) {
      throw new Error(`Agent run ${params.runId} not found during failure update.`);
    }

    await tx.insert(agentMessages).values({
      runId: params.runId,
      projectId: params.projectId,
      userId: params.userId,
      senderRole: "coordinator",
      recipientRole: null,
      messageType: "error",
      content: `Orchestration failed: ${params.errorMessage}`,
      structuredPayload: {
        status: "failed",
        errorCode: params.errorCode,
      },
    });

    if (!params.skipAuditLog) {
      await recordAuditLog(tx, {
        userId: params.userId,
        projectId: params.projectId,
        action: "agent_run.failed",
        resourceType: "agent_run",
        resourceId: params.runId,
        metadata: {
          errorCode: params.errorCode,
          model: params.tokenUsage.model,
          durationMs: params.tokenUsage.durationMs,
        },
        context: params.auditContext,
      });
    }

    return updated;
  });
}

const SEVERITY_RANK: Record<ReviewFindingRecord["severity"], number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

function computeHighestSeverity(
  findings: ReadonlyArray<ReviewerFinding>,
): ReviewFindingRecord["severity"] {
  let highest: ReviewFindingRecord["severity"] = "info";
  for (const finding of findings) {
    if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[highest]) {
      highest = finding.severity;
    }
  }
  return highest;
}

function toReviewFindingRecords(findings: ReadonlyArray<ReviewerFinding>): ReviewFindingRecord[] {
  return findings.map((finding, index) => ({
    id: `finding-${index + 1}`,
    title: finding.title,
    severity: finding.severity,
    category: finding.category,
    origin: finding.origin,
    filePath: finding.filePath,
    ...(typeof finding.lineNumber === "number" ? { lineStart: finding.lineNumber } : {}),
    lineNumber: finding.lineNumber,
    explanation: finding.description,
    description: finding.description,
    evidence: finding.evidence,
    suggestedFix: finding.recommendation,
    recommendation: finding.recommendation,
    confidence: finding.confidence,
  }));
}

function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Persists Developer-generated patch proposals in `generated_patches` without duplicating existing
 * records for the same `(runId, userId, taskId)`.
 */
export async function persistGeneratedPatches(params: {
  runId: string;
  taskId: string;
  projectId: string;
  userId: string;
  patches: ReadonlyArray<DeveloperPatch>;
  sourceFiles?: ReadonlyArray<Pick<SourceContextFile, "path" | "content">>;
}): Promise<GeneratedPatchRecord[]> {
  return getDb().transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(generatedPatches)
      .where(
        and(
          eq(generatedPatches.runId, params.runId),
          eq(generatedPatches.userId, params.userId),
          eq(generatedPatches.taskId, params.taskId),
        ),
      )
      .orderBy(asc(generatedPatches.createdAt));

    if (existing.length > 0) {
      return existing;
    }

    if (params.patches.length === 0) {
      return [];
    }

    const overlay = new Map<string, string | null>();
    if (params.sourceFiles) {
      for (const file of params.sourceFiles) {
        const safePath = validateSafeRepoRelativePath(file.path);
        const key = (safePath.ok ? safePath.normalizedPath : file.path).toLowerCase();
        overlay.set(key, file.content);
      }
    }

    const rows = params.patches.map((patch, index) => {
      const safePath = validateSafeRepoRelativePath(patch.filePath);
      const key = (safePath.ok ? safePath.normalizedPath : patch.filePath).toLowerCase();
      let baseSha256: string | null = null;
      let proposedSha256: string | null = null;

      if (patch.operation === "create") {
        const preview = computeDiffPreview({
          originalContent: null,
          unifiedDiff: patch.unifiedDiff,
          operation: "create",
        });
        if (preview.appliedCleanly) {
          proposedSha256 = sha256Text(preview.proposedContent);
          overlay.set(key, preview.proposedContent);
        }
      } else if (overlay.has(key)) {
        const originalContent = overlay.get(key) ?? null;
        if (originalContent !== null) {
          baseSha256 = sha256Text(originalContent);
          if (patch.operation === "delete") {
            overlay.set(key, null);
          } else {
            const preview = computeDiffPreview({
              originalContent,
              unifiedDiff: patch.unifiedDiff,
              operation: "update",
            });
            if (preview.appliedCleanly) {
              proposedSha256 = sha256Text(preview.proposedContent);
              overlay.set(key, preview.proposedContent);
            }
          }
        }
      }

      return {
        runId: params.runId,
        taskId: params.taskId,
        projectId: params.projectId,
        userId: params.userId,
        filePath: patch.filePath,
        unifiedDiff: patch.unifiedDiff,
        rationale: patch.rationale,
        approvalStatus: "pending" as const,
        sourceRole: "developer" as const,
        operation: patch.operation,
        sequenceOrder: index,
        baseSha256,
        proposedSha256,
      };
    });

    return tx.insert(generatedPatches).values(rows).returning();
  });
}

/**
 * Persists normalized Tester v3 proposed test file diffs in `generated_patches` with explicit
 * `pending` human-approval state and task ownership (`taskId -> tester` task) without duplicating
 * rows across retries.
 */
export async function persistTesterPatches(params: {
  runId: string;
  taskId: string;
  projectId: string;
  userId: string;
  developerOutput: Pick<DeveloperOutput, "patches">;
  testerOutput: TesterOutput;
  sourceFiles: ReadonlyArray<Pick<SourceContextFile, "path" | "content">>;
}): Promise<GeneratedPatchRecord[]> {
  return getDb().transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(generatedPatches)
      .where(
        and(
          eq(generatedPatches.runId, params.runId),
          eq(generatedPatches.userId, params.userId),
          eq(generatedPatches.taskId, params.taskId),
        ),
      )
      .orderBy(asc(generatedPatches.createdAt));

    if (existing.length > 0) {
      return existing;
    }

    const normalized = normalizeTesterOutput(params.testerOutput, {
      developerOutput: params.developerOutput,
      sourceFiles: params.sourceFiles,
    });
    if (!normalized.ok) {
      throw new Error(`Refusing to persist invalid Tester patch proposals: ${normalized.reason}`);
    }

    if (normalized.output.proposedTestFiles.length === 0) {
      return [];
    }

    const validatedRows = normalized.output.proposedTestFiles.map((file, index) => {
      const safePath = validateSafeRepoRelativePath(file.filePath);
      if (!safePath.ok) {
        throw new Error(`Unsafe Tester file path "${file.filePath}": ${safePath.reason}`);
      }
      const diffSecret = detectSecretInContent(file.unifiedDiff);
      if (diffSecret) {
        throw new Error(
          `Tester patch diff for "${safePath.normalizedPath}" contains ${diffSecret}.`,
        );
      }
      return {
        runId: params.runId,
        taskId: params.taskId,
        projectId: params.projectId,
        userId: params.userId,
        filePath: safePath.normalizedPath,
        unifiedDiff: file.unifiedDiff,
        rationale: file.rationale,
        approvalStatus: "pending" as const,
        sourceRole: "tester" as const,
        operation: file.operation,
        sequenceOrder: params.developerOutput.patches.length + index,
        baseSha256: file.baseSha256 ?? null,
        proposedSha256: file.proposedSha256,
      };
    });

    return tx.insert(generatedPatches).values(validatedRows).returning();
  });
}

/**
 * Persists or updates a single run-scoped `code_reviews` row transactionally without creating duplicates.
 */
export async function persistCodeReview(params: {
  runId: string;
  projectId: string;
  userId: string;
  review: ReviewerOutput;
}): Promise<CodeReviewRecord> {
  const highestSeverity = computeHighestSeverity(params.review.findings);
  const findings = toReviewFindingRecords(params.review.findings);
  const now = new Date();

  return getDb().transaction(async (tx) => {
    const existing = await tx
      .select()
      .from(codeReviews)
      .where(and(eq(codeReviews.runId, params.runId), eq(codeReviews.userId, params.userId)))
      .limit(1);

    const existingRow = existing[0];
    if (existingRow) {
      const [updated] = await tx
        .update(codeReviews)
        .set({
          verdict: params.review.verdict,
          highestSeverity,
          summary: params.review.reviewSummary,
          findings,
          updatedAt: now,
        })
        .where(eq(codeReviews.id, existingRow.id))
        .returning();

      if (!updated) {
        throw new Error(`Failed to update code_reviews row ${existingRow.id}.`);
      }
      return updated;
    }

    const [created] = await tx
      .insert(codeReviews)
      .values({
        runId: params.runId,
        projectId: params.projectId,
        userId: params.userId,
        verdict: params.review.verdict,
        highestSeverity,
        summary: params.review.reviewSummary,
        findings,
      })
      .returning();

    if (!created) {
      throw new Error(`Failed to insert code_reviews row for run ${params.runId}.`);
    }
    return created;
  });
}
