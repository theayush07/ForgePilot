import { createLogger } from "@/lib/logger";
import { GeminiProvider } from "@/server/ai/gemini-provider";
import {
  type AgentModelRole,
  AIProviderError,
  type AIUsageMetrics,
  type GenerationMode,
  type LLMProvider,
  ProviderNotConfiguredError,
  type ProviderRetryEvent,
} from "@/server/ai/types";
import type { AuditRequestContext } from "@/server/audit";
import type { RunTokenUsage } from "@/server/db/schema";
import { getUserProjectById } from "@/server/projects/service";
import { sanitizeUserPrompt } from "@/server/security/prompt-guard";
import type { SourceContextFile } from "@/server/security/source-context";
import type { PinnedRepositoryContext } from "@/types/platform";
import { getSpecialistAgent } from "./agent-registry";
import {
  type ArchitectOutput,
  architectOutputSchema,
  type DeveloperOutput,
  developerOutputSchema,
  persistedSourceFileInputSchema,
  pinnedRepositoryContextSchema,
  type PlannerOutput,
  plannerOutputSchema,
  type ReviewerOutput,
  reviewerOutputSchema,
  type TesterOutput,
  testerOutputSchema,
} from "./agent-schemas";
import type {
  AgentIdentity,
  AgentObservabilityMetadata,
  CoordinatorRunResult,
} from "./agent-types";
import { AgentExecutionError } from "./base-agent";
import {
  completeAgentRun,
  completeAgentTaskWithMessage,
  createPendingAgentRun,
  failAgentRun,
  failAgentTaskWithMessage,
  getOwnedAgentRunForRetry,
  persistCodeReview,
  persistGeneratedPatches,
  persistTesterPatches,
  recordAgentMessage,
  resumeFailedRunToRunning,
  RunStateTransitionError,
  type SpecialistRole,
  startAgentTask,
  transitionRunToRunning,
  updateAgentTaskRetryProgress,
} from "./execution-context";
import {
  auditProposedTestCoverage,
  CORE_TEST_COVERAGE_PROFILE,
  type CoverageAuditProfile,
  reconstructPostDeveloperFiles,
} from "./coverage-audit";
import { normalizeReviewerOutput, shouldRunCoverageAuditForReviewerInput } from "./reviewer-agent";
import { summarizeEngineeringRun } from "./summarizer";

const logger = createLogger("agent.coordinator");

export class ProjectNotFoundError extends Error {
  constructor(projectId: string) {
    super(`Project ${projectId} was not found or access was denied.`);
    this.name = "ProjectNotFoundError";
  }
}

export class RunNotFoundError extends Error {
  constructor(runId: string) {
    super(`Run ${runId} was not found or access was denied.`);
    this.name = "RunNotFoundError";
  }
}

export class RunNotRetryableError extends Error {
  readonly statusCode = 409;

  constructor(runId: string, currentStatus: string) {
    super(`Run ${runId} cannot be retried while status is "${currentStatus}".`);
    this.name = "RunNotRetryableError";
  }
}

export interface OrchestrationErrorDiagnostics {
  statusCode: number;
  providerErrorCode?: string;
  requestStage?: string;
  schemaId?: string;
  agentName?: string;
}

export class OrchestrationExecutionError extends Error {
  readonly code: string;
  readonly statusCode: number;
  readonly diagnostics?: OrchestrationErrorDiagnostics;
  readonly runResult: CoordinatorRunResult;

  constructor(
    message: string,
    code: string,
    statusCode: number,
    runResult: CoordinatorRunResult,
    cause?: unknown,
    diagnostics?: OrchestrationErrorDiagnostics,
  ) {
    super(message, { cause });
    this.name = "OrchestrationExecutionError";
    this.code = code;
    this.statusCode = statusCode;
    this.diagnostics = diagnostics;
    this.runResult = runResult;
  }
}

function sumNullableNumbers(values: Array<number | null | undefined>): number | null {
  const valid = values.filter((val): val is number => typeof val === "number");
  if (valid.length === 0) {
    return null;
  }
  return valid.reduce((acc, current) => acc + current, 0);
}

type StageModelPlan = Record<AgentModelRole, string>;

function summarizeStageModelPlan(modelPlan: StageModelPlan): {
  model: string;
  modelsUsed: string[];
  modelsByRole: Partial<Record<AgentModelRole, string>>;
} {
  const specialistModels = [
    modelPlan.planner,
    modelPlan.architect,
    modelPlan.developer,
    modelPlan.reviewer,
    modelPlan.tester,
  ];
  const modelsUsed = Array.from(new Set(specialistModels));
  return {
    model: modelsUsed.length === 1 ? modelsUsed[0]! : modelsUsed.join(" + "),
    modelsUsed,
    modelsByRole: {
      planner: modelPlan.planner,
      architect: modelPlan.architect,
      developer: modelPlan.developer,
      reviewer: modelPlan.reviewer,
      tester: modelPlan.tester,
      summarizer: modelPlan.summarizer,
    },
  };
}

function aggregateObservability(
  fallbackModelPlan: StageModelPlan,
  provider: "gemini" | "mock",
  totalDurationMs: number,
  stages: Array<AgentObservabilityMetadata | null>,
  counts: {
    patchCount: number;
    reviewFindingCount: number;
    testProposalCount: number;
    testerNoChangesNeeded?: boolean;
    testerVerifiedUnchangedCount?: number;
  },
): CoordinatorRunResult["observability"] {
  const nonNullStages = stages.filter(
    (stage): stage is AgentObservabilityMetadata => stage !== null,
  );

  const stageUsages = nonNullStages
    .map((stage) => stage.usage)
    .filter((usage): usage is AIUsageMetrics => usage !== null);

  const totalUsage: AIUsageMetrics | null =
    stageUsages.length > 0
      ? {
          inputTokens: sumNullableNumbers(stageUsages.map((usage) => usage.inputTokens)),
          outputTokens: sumNullableNumbers(stageUsages.map((usage) => usage.outputTokens)),
          totalTokens: sumNullableNumbers(stageUsages.map((usage) => usage.totalTokens)),
          thoughtTokens: sumNullableNumbers(stageUsages.map((usage) => usage.thoughtTokens)),
          cachedTokens: sumNullableNumbers(stageUsages.map((usage) => usage.cachedTokens)),
        }
      : null;

  const estimatedCosts = nonNullStages
    .map((stage) => stage.estimatedCost?.estimatedCostUsd ?? null)
    .filter((cost): cost is number => typeof cost === "number");

  const estimatedCostUsd =
    estimatedCosts.length > 0
      ? Number(estimatedCosts.reduce((sum, cost) => sum + cost, 0).toFixed(8))
      : null;

  const totalRetryCount = nonNullStages.reduce((sum, stage) => sum + stage.retryCount, 0);
  const generationModes = Array.from(
    new Set(
      nonNullStages
        .map((stage) => stage.generationMode)
        .filter((mode): mode is GenerationMode => Boolean(mode)),
    ),
  );

  const modelsByRole: Partial<Record<AgentModelRole, string>> = {};
  for (const stage of nonNullStages) {
    if (stage.role !== "coordinator" && stage.model) {
      modelsByRole[stage.role as AgentModelRole] = stage.model;
    }
  }
  const executedModels = Array.from(new Set(Object.values(modelsByRole)));
  const modelsUsed = executedModels.length > 0 ? executedModels : [fallbackModelPlan.planner];
  const model = modelsUsed.length === 1 ? modelsUsed[0]! : modelsUsed.join(" + ");

  return {
    model,
    modelsUsed,
    modelsByRole,
    provider,
    ...(generationModes.length > 0 ? { generationModes } : {}),
    totalDurationMs,
    totalRetryCount,
    totalUsage,
    estimatedCostUsd,
    pricingConfigured: estimatedCosts.length > 0,
    isMock: provider === "mock",
    patchCount: counts.patchCount,
    reviewFindingCount: counts.reviewFindingCount,
    testProposalCount: counts.testProposalCount,
    ...(typeof counts.testerNoChangesNeeded === "boolean"
      ? { testerNoChangesNeeded: counts.testerNoChangesNeeded }
      : {}),
    ...(typeof counts.testerVerifiedUnchangedCount === "number" &&
    counts.testerVerifiedUnchangedCount > 0
      ? { testerVerifiedUnchangedCount: counts.testerVerifiedUnchangedCount }
      : {}),
  };
}

function toRunTokenUsage(obs: CoordinatorRunResult["observability"]): RunTokenUsage {
  return {
    inputTokens: obs.totalUsage?.inputTokens ?? null,
    outputTokens: obs.totalUsage?.outputTokens ?? null,
    totalTokens: obs.totalUsage?.totalTokens ?? null,
    model: obs.model,
    ...(obs.modelsUsed ? { modelsUsed: obs.modelsUsed } : {}),
    ...(obs.modelsByRole ? { modelsByRole: obs.modelsByRole } : {}),
    provider: obs.provider,
    ...(obs.generationModes ? { generationModes: obs.generationModes } : {}),
    durationMs: obs.totalDurationMs,
    retryCount: obs.totalRetryCount,
    estimatedCostUsd: obs.estimatedCostUsd,
    pricingConfigured: obs.pricingConfigured,
    isMock: obs.isMock,
    patchCount: obs.patchCount,
    reviewFindingCount: obs.reviewFindingCount,
    testProposalCount: obs.testProposalCount,
    ...(typeof obs.testerNoChangesNeeded === "boolean"
      ? { testerNoChangesNeeded: obs.testerNoChangesNeeded }
      : {}),
    ...(typeof obs.testerVerifiedUnchangedCount === "number" && obs.testerVerifiedUnchangedCount > 0
      ? { testerVerifiedUnchangedCount: obs.testerVerifiedUnchangedCount }
      : {}),
  };
}

function buildInitialTitle(prompt: string): string {
  const firstLine = sanitizeUserPrompt(prompt).split("\n")[0] ?? "Engineering Analysis";
  return firstLine.length > 90 ? `${firstLine.slice(0, 87)}...` : firstLine;
}

function resolveErrorDetails(error: unknown): {
  code: string;
  statusCode: number;
  diagnostics?: OrchestrationErrorDiagnostics;
} {
  const providerError =
    error instanceof AgentExecutionError && error.cause instanceof AIProviderError
      ? error.cause
      : error instanceof AIProviderError
        ? error
        : null;

  if (providerError) {
    const statusCode = providerError.statusCode ?? 502;
    return {
      code: providerError.code,
      statusCode,
      diagnostics: {
        statusCode,
        ...(providerError.providerErrorCode
          ? { providerErrorCode: providerError.providerErrorCode }
          : {}),
        ...(providerError.requestStage ? { requestStage: providerError.requestStage } : {}),
        ...(providerError.schemaId ? { schemaId: providerError.schemaId } : {}),
        ...(providerError.agentName ? { agentName: providerError.agentName } : {}),
      },
    };
  }

  return {
    code: "ORCHESTRATION_FAILED",
    statusCode: 500,
  };
}

export interface CoordinatorOrchestrationParams {
  userId: string;
  projectId: string;
  prompt: string;
  sourceFiles?: SourceContextFile[];
  repositoryContext?: PinnedRepositoryContext;
  model?: string;
  modelOverrides?: Partial<Record<AgentModelRole, string>>;
  coverageProfiles?: ReadonlyArray<CoverageAuditProfile>;
  enableAiSummary?: boolean;
  enableFinalCombinedReview?: boolean;
  auditContext?: AuditRequestContext;
  signal?: AbortSignal;
}

export interface CoordinatorRetryParams {
  userId: string;
  runId: string;
  model?: string;
  modelOverrides?: Partial<Record<AgentModelRole, string>>;
  coverageProfiles?: ReadonlyArray<CoverageAuditProfile>;
  enableAiSummary?: boolean;
  enableFinalCombinedReview?: boolean;
  auditContext?: AuditRequestContext;
  signal?: AbortSignal;
}

interface PreservedStage<TOutput> {
  taskId: string;
  output: TOutput;
  metadata: AgentObservabilityMetadata | null;
}

function extractPreservedStage<TOutput>(
  tasks: ReadonlyArray<{
    id: string;
    role: string;
    status: string;
    outputPayload: Record<string, unknown> | null;
  }>,
  role: SpecialistRole,
  schema: { safeParse: (input: unknown) => { success: true; data: TOutput } | { success: false } },
): PreservedStage<TOutput> | undefined {
  const completedTask = tasks.find((task) => task.role === role && task.status === "completed");
  if (!completedTask?.outputPayload || typeof completedTask.outputPayload !== "object") {
    return undefined;
  }

  const rawResult =
    "result" in completedTask.outputPayload ? completedTask.outputPayload.result : null;
  if (!rawResult) {
    return undefined;
  }

  const parsed = schema.safeParse(rawResult);
  if (!parsed.success) {
    return undefined;
  }

  const metadata =
    "observability" in completedTask.outputPayload
      ? (completedTask.outputPayload.observability as AgentObservabilityMetadata | null)
      : null;

  return {
    taskId: completedTask.id,
    output: parsed.data,
    metadata,
  };
}

function extractSourceFilesForRetry(
  messages: ReadonlyArray<{
    messageType: string;
    structuredPayload: Record<string, unknown> | null;
  }>,
  tasks: ReadonlyArray<{
    role: string;
    inputPayload: Record<string, unknown> | null;
  }>,
): SourceContextFile[] {
  const sourceMsg = messages.find((msg) => msg.messageType === "source_context");
  const fromMsg = sourceMsg?.structuredPayload?.sourceFiles;
  if (Array.isArray(fromMsg)) {
    const valid = fromMsg
      .map((entry) => persistedSourceFileInputSchema.safeParse(entry))
      .filter((parsed): parsed is { success: true; data: SourceContextFile } => parsed.success)
      .map((parsed) => parsed.data);
    if (valid.length > 0) {
      return valid;
    }
  }

  const devTask = tasks.find((task) => task.role === "developer");
  const fromDevInput = devTask?.inputPayload?.sourceFiles;
  if (Array.isArray(fromDevInput)) {
    return fromDevInput
      .map((entry) => persistedSourceFileInputSchema.safeParse(entry))
      .filter((parsed): parsed is { success: true; data: SourceContextFile } => parsed.success)
      .map((parsed) => parsed.data);
  }

  return [];
}

function extractRepositoryContextForRetry(
  messages: ReadonlyArray<{
    messageType: string;
    structuredPayload: Record<string, unknown> | null;
  }>,
): PinnedRepositoryContext | null {
  const sourceMsg = messages.find((msg) => msg.messageType === "source_context");
  const raw = sourceMsg?.structuredPayload?.repositoryContext;
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const parsed = pinnedRepositoryContextSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function applyAttemptOffset(
  metadata: AgentObservabilityMetadata | null,
  attemptOffset: number,
): AgentObservabilityMetadata | null {
  if (!metadata || attemptOffset <= 0) {
    return metadata;
  }
  const stageAttempts = metadata.attempts ?? 1 + metadata.retryCount;
  return {
    ...metadata,
    attempts: attemptOffset + stageAttempts,
    retryCount: attemptOffset + metadata.retryCount,
  };
}

/**
 * Coordinates the sequential Planner -> Architect -> Developer -> Reviewer -> Tester multi-agent workflow
 * with strict ownership checks, Zod output validation, bounded transient retries, and PostgreSQL persistence.
 */
export class CoordinatorAgent {
  readonly identity: AgentIdentity = {
    id: "forgepilot.coordinator.v2",
    role: "coordinator",
    name: "Coordinator Agent",
    description:
      "Orchestrates authenticated user tasks sequentially across Planner, Architect, Developer, Reviewer, and Tester agents and persists full run state.",
  };

  private readonly provider: LLMProvider;
  private readonly defaultCoverageProfiles: ReadonlyArray<CoverageAuditProfile>;

  constructor(options?: {
    provider?: LLMProvider;
    coverageProfiles?: ReadonlyArray<CoverageAuditProfile>;
  }) {
    this.provider = options?.provider ?? new GeminiProvider();
    this.defaultCoverageProfiles = options?.coverageProfiles ?? [CORE_TEST_COVERAGE_PROFILE];
  }

  private buildModelPlan(
    singleModelOverride?: string,
    roleOverrides?: Partial<Record<AgentModelRole, string>>,
  ): StageModelPlan {
    return {
      planner:
        roleOverrides?.planner ??
        singleModelOverride ??
        this.provider.getConfiguredModel("planner"),
      architect:
        roleOverrides?.architect ??
        singleModelOverride ??
        this.provider.getConfiguredModel("architect"),
      developer:
        roleOverrides?.developer ??
        singleModelOverride ??
        this.provider.getConfiguredModel("developer"),
      reviewer:
        roleOverrides?.reviewer ??
        singleModelOverride ??
        this.provider.getConfiguredModel("reviewer"),
      tester:
        roleOverrides?.tester ?? singleModelOverride ?? this.provider.getConfiguredModel("tester"),
      summarizer:
        roleOverrides?.summarizer ??
        singleModelOverride ??
        this.provider.getConfiguredModel("summarizer"),
    };
  }

  async orchestrate(params: CoordinatorOrchestrationParams): Promise<CoordinatorRunResult> {
    const project = await getUserProjectById(params.userId, params.projectId);
    if (!project) {
      throw new ProjectNotFoundError(params.projectId);
    }

    if (!this.provider.isConfigured()) {
      throw new ProviderNotConfiguredError();
    }

    const sanitizedPrompt = sanitizeUserPrompt(params.prompt);
    const sourceFiles = params.sourceFiles ?? [];
    const effectiveProject = params.repositoryContext
      ? { ...project, defaultBranch: params.repositoryContext.branch }
      : project;
    const modelPlan = this.buildModelPlan(params.model, params.modelOverrides);
    const plannedModels = summarizeStageModelPlan(modelPlan);
    const initialTitle = buildInitialTitle(sanitizedPrompt);

    // 1. Persist pending run and transition deterministically to running
    const pendingRun = await createPendingAgentRun({
      userId: params.userId,
      projectId: project.id,
      title: initialTitle,
      prompt: sanitizedPrompt,
      model: plannedModels.model,
      modelsUsed: plannedModels.modelsUsed,
      modelsByRole: plannedModels.modelsByRole,
      provider: this.provider.name,
      auditContext: params.auditContext,
    });

    await transitionRunToRunning(pendingRun.id, params.userId);

    if (sourceFiles.length > 0 || params.repositoryContext) {
      const repoLabel = params.repositoryContext
        ? ` from ${params.repositoryContext.fullName}@${params.repositoryContext.branch} (${params.repositoryContext.commitSha.slice(0, 7)})`
        : "";
      await recordAgentMessage({
        runId: pendingRun.id,
        projectId: project.id,
        userId: params.userId,
        senderRole: "coordinator",
        recipientRole: "developer",
        messageType: "source_context",
        content: `Attached ${sourceFiles.length} user-supplied source file(s)${repoLabel} (${sourceFiles
          .map((file) => file.path)
          .join(", ")}) as untrusted context.`,
        structuredPayload: {
          sourceFiles,
          ...(params.repositoryContext ? { repositoryContext: params.repositoryContext } : {}),
        },
      });
    }

    logger.info("Coordinator run started", {
      runId: pendingRun.id,
      projectId: project.id,
      userId: params.userId,
      model: plannedModels.model,
      modelsByRole: plannedModels.modelsByRole,
      provider: this.provider.name,
      sourceFileCount: sourceFiles.length,
      pinnedCommitSha: params.repositoryContext?.commitSha ?? null,
    });

    return this.executeWorkflow({
      runId: pendingRun.id,
      userId: params.userId,
      project: effectiveProject,
      sanitizedPrompt,
      sourceFiles,
      initialTitle,
      modelPlan,
      isManualRetry: false,
      coverageProfiles: params.coverageProfiles,
      enableAiSummary: params.enableAiSummary,
      enableFinalCombinedReview: params.enableFinalCombinedReview,
      auditContext: params.auditContext,
      signal: params.signal,
    });
  }

  async retryRun(params: CoordinatorRetryParams): Promise<CoordinatorRunResult> {
    const existing = await getOwnedAgentRunForRetry(params.runId, params.userId);
    if (!existing) {
      throw new RunNotFoundError(params.runId);
    }
    if (existing.run.status !== "failed") {
      throw new RunNotRetryableError(params.runId, existing.run.status);
    }

    const project = await getUserProjectById(params.userId, existing.run.projectId);
    if (!project) {
      throw new ProjectNotFoundError(existing.run.projectId);
    }

    if (!this.provider.isConfigured()) {
      throw new ProviderNotConfiguredError();
    }

    try {
      await resumeFailedRunToRunning(existing.run.id, params.userId);
    } catch (error) {
      if (error instanceof RunStateTransitionError) {
        throw new RunNotRetryableError(params.runId, "non-failed");
      }
      throw error;
    }

    const sanitizedPrompt = sanitizeUserPrompt(existing.run.prompt);
    const modelPlan = this.buildModelPlan(params.model, params.modelOverrides);
    const plannedModels = summarizeStageModelPlan(modelPlan);
    const sourceFiles = extractSourceFilesForRetry(existing.messages ?? [], existing.tasks);
    const repositoryContext = extractRepositoryContextForRetry(existing.messages ?? []);
    const effectiveProject = repositoryContext
      ? { ...project, defaultBranch: repositoryContext.branch }
      : project;

    const preservedPlanner = extractPreservedStage(existing.tasks, "planner", plannerOutputSchema);
    const preservedArchitect = extractPreservedStage(
      existing.tasks,
      "architect",
      architectOutputSchema,
    );
    const preservedDeveloper = extractPreservedStage(
      existing.tasks,
      "developer",
      developerOutputSchema,
    );
    const preservedReviewer = extractPreservedStage(
      existing.tasks,
      "reviewer",
      reviewerOutputSchema,
    );
    const preservedTester = extractPreservedStage(existing.tasks, "tester", testerOutputSchema);

    logger.info("Coordinator manual retry started", {
      runId: existing.run.id,
      projectId: project.id,
      userId: params.userId,
      model: plannedModels.model,
      modelsByRole: plannedModels.modelsByRole,
      reusedCompletedPlanner: Boolean(preservedPlanner),
      reusedCompletedArchitect: Boolean(preservedArchitect),
      reusedCompletedDeveloper: Boolean(preservedDeveloper),
      reusedCompletedReviewer: Boolean(preservedReviewer),
      reusedCompletedTester: Boolean(preservedTester),
    });

    return this.executeWorkflow({
      runId: existing.run.id,
      userId: params.userId,
      project: effectiveProject,
      sanitizedPrompt,
      sourceFiles,
      initialTitle: existing.run.title,
      modelPlan,
      isManualRetry: true,
      preservedPlanner,
      preservedArchitect,
      preservedDeveloper,
      preservedReviewer,
      preservedTester,
      coverageProfiles: params.coverageProfiles,
      enableAiSummary: params.enableAiSummary,
      enableFinalCombinedReview: params.enableFinalCombinedReview,
      auditContext: params.auditContext,
      signal: params.signal,
    });
  }

  private async runManagedStage<TInput extends Record<string, unknown>, TOutput>(params: {
    runId: string;
    userId: string;
    projectId: string;
    role: SpecialistRole;
    title: string;
    description: string;
    dependsOnTaskIds?: string[];
    inputPayload: TInput;
    stageModel: string;
    isManualRetry: boolean;
    handoffContent: string;
    handoffPayload?: Record<string, unknown>;
    messageType: string;
    signal?: AbortSignal;
    onStarted: (taskId: string, attemptOffset: number) => void;
    executeAgent: (options: {
      provider: LLMProvider;
      model: string;
      signal?: AbortSignal;
      onRetry: (event: ProviderRetryEvent) => Promise<void>;
    }) => Promise<{ output: TOutput; metadata: AgentObservabilityMetadata; summary: string }>;
    transformOutput?: (output: TOutput) => TOutput;
    buildMessagePayload?: (
      output: TOutput,
      metadata: AgentObservabilityMetadata,
    ) => Record<string, unknown>;
  }): Promise<{
    taskId: string;
    output: TOutput;
    metadata: AgentObservabilityMetadata;
  }> {
    const agentIdentity = getSpecialistAgent(params.role).identity;
    const task = await startAgentTask({
      runId: params.runId,
      projectId: params.projectId,
      userId: params.userId,
      role: params.role,
      title: params.title,
      description: params.description,
      dependsOnTaskIds: params.dependsOnTaskIds,
      inputPayload: params.inputPayload,
      model: params.stageModel,
      agentId: agentIdentity.id,
      provider: this.provider.name,
    });

    const attemptOffset =
      typeof task.attempt === "number" && task.attempt > 1 ? task.attempt - 1 : 0;
    const startedAtIso = (task.startedAt ?? new Date()).toISOString();
    params.onStarted(task.id, attemptOffset);

    if (!params.isManualRetry || attemptOffset === 0) {
      await recordAgentMessage({
        runId: params.runId,
        taskId: task.id,
        projectId: params.projectId,
        userId: params.userId,
        senderRole: "coordinator",
        recipientRole: params.role,
        messageType: "handoff",
        content: params.handoffContent,
        structuredPayload: {
          stage: params.role,
          model: params.stageModel,
          ...params.handoffPayload,
        },
      });
    }

    const result = await params.executeAgent({
      provider: this.provider,
      model: params.stageModel,
      signal: params.signal,
      onRetry: async (event) => {
        if (typeof updateAgentTaskRetryProgress !== "function") {
          return;
        }
        await updateAgentTaskRetryProgress({
          taskId: task.id,
          userId: params.userId,
          role: params.role,
          agentId: agentIdentity.id,
          attemptOffset,
          startedAtIso,
          event,
        });
      },
    });

    const finalOutput = params.transformOutput
      ? params.transformOutput(result.output)
      : result.output;
    const finalMetadata = applyAttemptOffset(result.metadata, attemptOffset) ?? result.metadata;
    const extraMessagePayload = params.buildMessagePayload?.(finalOutput, finalMetadata);

    await completeAgentTaskWithMessage({
      taskId: task.id,
      runId: params.runId,
      projectId: params.projectId,
      userId: params.userId,
      role: params.role,
      outputPayload: finalOutput as Record<string, unknown>,
      metadata: result.metadata,
      attemptOffset,
      messageContent: result.summary,
      messageType: params.messageType,
      ...(extraMessagePayload
        ? {
            messagePayload: {
              model: finalMetadata.model,
              durationMs: finalMetadata.durationMs,
              attempts: finalMetadata.attempts ?? 1 + finalMetadata.retryCount,
              retryCount: finalMetadata.retryCount,
              usage: finalMetadata.usage,
              ...extraMessagePayload,
            },
          }
        : {}),
    });

    return {
      taskId: task.id,
      output: finalOutput,
      metadata: finalMetadata,
    };
  }

  private async executeWorkflow(params: {
    runId: string;
    userId: string;
    project: {
      id: string;
      name: string;
      description: string | null;
      defaultBranch: string;
    };
    sanitizedPrompt: string;
    sourceFiles: SourceContextFile[];
    initialTitle: string;
    modelPlan: StageModelPlan;
    isManualRetry: boolean;
    coverageProfiles?: ReadonlyArray<CoverageAuditProfile>;
    enableAiSummary?: boolean;
    enableFinalCombinedReview?: boolean;
    preservedPlanner?: PreservedStage<PlannerOutput>;
    preservedArchitect?: PreservedStage<ArchitectOutput>;
    preservedDeveloper?: PreservedStage<DeveloperOutput>;
    preservedReviewer?: PreservedStage<ReviewerOutput>;
    preservedTester?: PreservedStage<TesterOutput>;
    auditContext?: AuditRequestContext;
    signal?: AbortSignal;
  }): Promise<CoordinatorRunResult> {
    const {
      runId,
      userId,
      project,
      sanitizedPrompt,
      sourceFiles,
      initialTitle,
      modelPlan,
      isManualRetry,
    } = params;
    const runStartMs = Date.now();
    const activeCoverageProfiles = params.coverageProfiles ?? this.defaultCoverageProfiles;

    const stages = {
      planner: {
        taskId: params.preservedPlanner?.taskId ?? (null as string | null),
        output: params.preservedPlanner?.output ?? (null as PlannerOutput | null),
        metadata: params.preservedPlanner?.metadata ?? (null as AgentObservabilityMetadata | null),
      },
      architect: {
        taskId: params.preservedArchitect?.taskId ?? (null as string | null),
        output: params.preservedArchitect?.output ?? (null as ArchitectOutput | null),
        metadata:
          params.preservedArchitect?.metadata ?? (null as AgentObservabilityMetadata | null),
      },
      developer: {
        taskId: params.preservedDeveloper?.taskId ?? (null as string | null),
        output: params.preservedDeveloper?.output ?? (null as DeveloperOutput | null),
        metadata:
          params.preservedDeveloper?.metadata ?? (null as AgentObservabilityMetadata | null),
      },
      reviewer: {
        taskId: params.preservedReviewer?.taskId ?? (null as string | null),
        output: params.preservedReviewer?.output ?? (null as ReviewerOutput | null),
        metadata: params.preservedReviewer?.metadata ?? (null as AgentObservabilityMetadata | null),
      },
      tester: {
        taskId: params.preservedTester?.taskId ?? (null as string | null),
        output: params.preservedTester?.output ?? (null as TesterOutput | null),
        metadata: params.preservedTester?.metadata ?? (null as AgentObservabilityMetadata | null),
      },
    };

    let activeStage: { role: SpecialistRole; taskId: string; attemptOffset: number } | null = null;

    try {
      // 2. Planner Agent
      if (!stages.planner.output || !stages.planner.taskId) {
        const plannerAgent = getSpecialistAgent("planner");
        const plannerInput = {
          userPrompt: sanitizedPrompt,
          projectName: project.name,
          projectDescription: project.description,
          defaultBranch: project.defaultBranch,
          ...(sourceFiles.length > 0 ? { sourceFiles } : {}),
        };
        const completed = await this.runManagedStage({
          runId,
          userId,
          projectId: project.id,
          role: "planner",
          title: "Requirements Analysis & Execution Planning",
          description:
            "Decompose engineering request into prioritized subtasks, requirements, and risks.",
          inputPayload: plannerInput,
          stageModel: modelPlan.planner,
          isManualRetry,
          handoffContent:
            sourceFiles.length > 0
              ? `Dispatched engineering task for project "${project.name}" with ${sourceFiles.length} untrusted source file(s) to Planner Agent.`
              : `Dispatched engineering task for project "${project.name}" to Planner Agent.`,
          messageType: "plan_result",
          signal: params.signal,
          onStarted: (taskId, attemptOffset) => {
            stages.planner.taskId = taskId;
            activeStage = { role: "planner", taskId, attemptOffset };
          },
          executeAgent: (opts) => plannerAgent.execute(plannerInput, opts),
        });
        stages.planner.output = completed.output;
        stages.planner.metadata = completed.metadata;
        activeStage = null;
      }

      const plannerOutput = stages.planner.output!;
      const plannerTaskId = stages.planner.taskId!;

      // 3. Architect Agent
      if (!stages.architect.output || !stages.architect.taskId) {
        const architectAgent = getSpecialistAgent("architect");
        const architectInput = {
          userPrompt: sanitizedPrompt,
          projectName: project.name,
          projectDescription: project.description,
          defaultBranch: project.defaultBranch,
          plan: plannerOutput,
          ...(sourceFiles.length > 0 ? { sourceFiles } : {}),
        };

        const completed = await this.runManagedStage({
          runId,
          userId,
          projectId: project.id,
          role: "architect",
          title: "Technical Architecture & Security Design",
          description: "Design logical components, API/DB changes, data flows, and trade-offs.",
          dependsOnTaskIds: [plannerTaskId],
          inputPayload: architectInput,
          stageModel: modelPlan.architect,
          isManualRetry,
          handoffContent: `Forwarded validated plan "${plannerOutput.taskTitle}" (${plannerOutput.subtasks.length} subtasks) to Architect Agent.`,
          handoffPayload: { dependsOnTaskId: plannerTaskId },
          messageType: "architecture_result",
          signal: params.signal,
          onStarted: (taskId, attemptOffset) => {
            stages.architect.taskId = taskId;
            activeStage = { role: "architect", taskId, attemptOffset };
          },
          executeAgent: (opts) => architectAgent.execute(architectInput, opts),
        });
        stages.architect.output = completed.output;
        stages.architect.metadata = completed.metadata;
        activeStage = null;
      }

      const architectOutput = stages.architect.output!;
      const architectTaskId = stages.architect.taskId!;

      // 4. Developer Agent
      if (!stages.developer.output || !stages.developer.taskId) {
        const developerAgent = getSpecialistAgent("developer");
        const developerInput = {
          userPrompt: sanitizedPrompt,
          projectName: project.name,
          projectDescription: project.description,
          defaultBranch: project.defaultBranch,
          plan: plannerOutput,
          architecture: architectOutput,
          sourceFiles,
        };

        const completed = await this.runManagedStage({
          runId,
          userId,
          projectId: project.id,
          role: "developer",
          title: "Patch Proposal & Code Generation",
          description:
            "Generate bounded unified diffs and implementation rationale against user-supplied source context.",
          dependsOnTaskIds: [architectTaskId],
          inputPayload: developerInput,
          stageModel: modelPlan.developer,
          isManualRetry,
          handoffContent: `Forwarded architecture (${architectOutput.components.length} components) and ${sourceFiles.length} source file(s) to Developer Agent.`,
          handoffPayload: {
            dependsOnTaskId: architectTaskId,
            sourceFileCount: sourceFiles.length,
          },
          messageType: "patch_proposal",
          signal: params.signal,
          onStarted: (taskId, attemptOffset) => {
            stages.developer.taskId = taskId;
            activeStage = { role: "developer", taskId, attemptOffset };
          },
          executeAgent: (opts) => developerAgent.execute(developerInput, opts),
        });
        stages.developer.output = completed.output;
        stages.developer.metadata = completed.metadata;
        activeStage = null;

        await persistGeneratedPatches({
          runId,
          taskId: completed.taskId,
          projectId: project.id,
          userId,
          patches: completed.output.patches,
          sourceFiles,
        });
      }

      const developerOutput = stages.developer.output!;
      const developerTaskId = stages.developer.taskId!;

      // 5. Reviewer Agent
      const preTesterCoverageFindingTitles = new Set<string>();
      const computePreTesterAudit = () => {
        const preTesterReviewerInput = {
          userPrompt: sanitizedPrompt,
          projectName: project.name,
          projectDescription: project.description,
          defaultBranch: project.defaultBranch,
          plan: plannerOutput,
          architecture: architectOutput,
          developerOutput,
          sourceFiles,
        };
        return shouldRunCoverageAuditForReviewerInput(preTesterReviewerInput)
          ? auditProposedTestCoverage(
              {
                userPrompt: sanitizedPrompt,
                plan: plannerOutput,
                sourceFiles,
                developerOutput,
              },
              { profiles: activeCoverageProfiles },
            )
          : undefined;
      };

      if (!stages.reviewer.output || !stages.reviewer.taskId) {
        const reviewerAgent = getSpecialistAgent("reviewer");
        const reviewerInput = {
          userPrompt: sanitizedPrompt,
          projectName: project.name,
          projectDescription: project.description,
          defaultBranch: project.defaultBranch,
          plan: plannerOutput,
          architecture: architectOutput,
          developerOutput,
          sourceFiles,
        };

        const completed = await this.runManagedStage({
          runId,
          userId,
          projectId: project.id,
          role: "reviewer",
          title: "Security & Defect Code Review",
          description:
            "Inspect proposed diffs against original code and architecture for bugs, vulnerabilities, and regressions.",
          dependsOnTaskIds: [developerTaskId],
          inputPayload: reviewerInput,
          stageModel: modelPlan.reviewer,
          isManualRetry,
          handoffContent: `Forwarded ${developerOutput.patches.length} proposed patch(es) to Reviewer Agent for verification.`,
          handoffPayload: {
            dependsOnTaskId: developerTaskId,
            patchCount: developerOutput.patches.length,
          },
          messageType: "review_result",
          signal: params.signal,
          onStarted: (taskId, attemptOffset) => {
            stages.reviewer.taskId = taskId;
            activeStage = { role: "reviewer", taskId, attemptOffset };
          },
          executeAgent: (opts) => reviewerAgent.execute(reviewerInput, opts),
          transformOutput: (raw) => {
            const preTesterAudit = computePreTesterAudit();

            for (const finding of preTesterAudit?.findings ?? []) {
              preTesterCoverageFindingTitles.add(finding.title);
            }

            return normalizeReviewerOutput(raw, {
              suppliedPaths: sourceFiles.map((file) => file.path),
              patchedPaths: [
                ...developerOutput.patches.map((patch) => patch.filePath),
                ...(preTesterAudit?.reconstructedTestFiles.map((file) => file.path) ?? []),
              ],
              coverageAudit: preTesterAudit,
            }).output;
          },
        });
        stages.reviewer.output = completed.output;
        stages.reviewer.metadata = completed.metadata;
        activeStage = null;

        await persistCodeReview({
          runId,
          projectId: project.id,
          userId,
          review: completed.output,
        });
      } else {
        // When Reviewer was preserved on retry, reconstruct pre-Tester coverage gaps so resolved ones are dropped post-Tester.
        const preTesterAudit = computePreTesterAudit();
        for (const finding of preTesterAudit?.findings ?? []) {
          preTesterCoverageFindingTitles.add(finding.title);
        }
      }

      const reviewerOutput = stages.reviewer.output!;
      const reviewerTaskId = stages.reviewer.taskId!;

      // 6. Tester Agent (complete post-Developer snapshots handed off; zero test execution)
      if (!stages.tester.output || !stages.tester.taskId) {
        const testerAgent = getSpecialistAgent("tester");
        const postDeveloperFiles = reconstructPostDeveloperFiles(sourceFiles, developerOutput);
        const testerInput = {
          userPrompt: sanitizedPrompt,
          projectName: project.name,
          projectDescription: project.description,
          defaultBranch: project.defaultBranch,
          plan: plannerOutput,
          developerOutput,
          reviewerOutput,
          sourceFiles,
          postDeveloperFiles,
        };

        const completedTester = await this.runManagedStage({
          runId,
          userId,
          projectId: project.id,
          role: "tester",
          title: "Test Strategy & Unexecuted Test Proposals",
          description:
            "Design unit/integration/e2e test cases and test file proposals without executing arbitrary code.",
          dependsOnTaskIds: [reviewerTaskId],
          inputPayload: testerInput,
          stageModel: modelPlan.tester,
          isManualRetry,
          handoffContent: `Forwarded review verdict "${reviewerOutput.verdict}" (${reviewerOutput.findings.length} finding(s)) to Tester Agent.`,
          handoffPayload: {
            dependsOnTaskId: reviewerTaskId,
            verdict: reviewerOutput.verdict,
            findingCount: reviewerOutput.findings.length,
          },
          messageType: "test_proposal",
          signal: params.signal,
          onStarted: (taskId, attemptOffset) => {
            stages.tester.taskId = taskId;
            activeStage = { role: "tester", taskId, attemptOffset };
          },
          executeAgent: (opts) => testerAgent.execute(testerInput, opts),
          buildMessagePayload: (output) => {
            const unchangedFiles = output.verifiedUnchangedFiles ?? [];
            const outcome =
              output.verificationOutcome ??
              (output.proposedTestFiles.length === 0 && unchangedFiles.length > 0
                ? "verified_no_changes"
                : unchangedFiles.length > 0
                  ? "mixed_changes_and_verified_unchanged"
                  : "changes_proposed");
            return {
              verificationOutcome: outcome,
              noChangesNeeded:
                output.noChangesNeeded ??
                (output.proposedTestFiles.length === 0 && unchangedFiles.length > 0),
              changedTestFileCount: output.proposedTestFiles.length,
              verifiedUnchangedFiles: unchangedFiles.map((f) => ({
                filePath: f.filePath,
                baseSha256: f.baseSha256,
              })),
            };
          },
        });
        stages.tester.output = completedTester.output;
        stages.tester.metadata = completedTester.metadata;
        activeStage = null;

        if (typeof persistTesterPatches === "function") {
          await persistTesterPatches({
            runId,
            taskId: completedTester.taskId,
            projectId: project.id,
            userId,
            developerOutput,
            testerOutput: completedTester.output,
            sourceFiles,
          });
        }
      }

      const testerOutput = stages.tester.output!;
      const testerTaskId = stages.tester.taskId!;

      // 6b. Deterministic post-Tester coverage & numeric accuracy gate (audits composed Developer + Tester diffs)
      let finalReviewerOutput = reviewerOutput;
      let finalReviewMetadata: AgentObservabilityMetadata | null = null;
      const shouldAuditPostTester = shouldRunCoverageAuditForReviewerInput({
        userPrompt: sanitizedPrompt,
        projectName: project.name,
        projectDescription: project.description,
        defaultBranch: project.defaultBranch,
        plan: plannerOutput,
        architecture: architectOutput,
        developerOutput,
        testerOutput,
        sourceFiles,
      });

      const postTesterAudit = shouldAuditPostTester
        ? auditProposedTestCoverage(
            {
              userPrompt: sanitizedPrompt,
              plan: plannerOutput,
              sourceFiles,
              developerOutput,
              testerOutput,
            },
            { profiles: activeCoverageProfiles },
          )
        : undefined;

      if (params.enableFinalCombinedReview) {
        // 6c. Live final ReviewerAgent evaluation over the complete combined Developer + Tester changes
        const finalReviewerAgent = getSpecialistAgent("reviewer");
        const finalReviewerInput = {
          userPrompt: sanitizedPrompt,
          projectName: project.name,
          projectDescription: project.description,
          defaultBranch: project.defaultBranch,
          plan: plannerOutput,
          architecture: architectOutput,
          developerOutput,
          testerOutput,
          sourceFiles,
        };
        const combinedReview = await finalReviewerAgent.execute(finalReviewerInput, {
          provider: this.provider,
          model: modelPlan.reviewer,
          signal: params.signal,
        });
        finalReviewMetadata = combinedReview.metadata;

        finalReviewerOutput = normalizeReviewerOutput(combinedReview.output, {
          suppliedPaths: sourceFiles.map((file) => file.path),
          patchedPaths: [
            ...developerOutput.patches.map((patch) => patch.filePath),
            ...testerOutput.proposedTestFiles.map((file) => file.filePath),
            ...(testerOutput.verifiedUnchangedFiles?.map((file) => file.filePath) ?? []),
            ...(postTesterAudit?.reconstructedTestFiles.map((file) => file.path) ?? []),
          ],
          coverageAudit: postTesterAudit && !postTesterAudit.passed ? postTesterAudit : undefined,
        }).output;
        stages.reviewer.output = finalReviewerOutput;

        await recordAgentMessage({
          runId,
          taskId: reviewerTaskId,
          projectId: project.id,
          userId,
          senderRole: "reviewer",
          recipientRole: "coordinator",
          messageType: "review_result",
          content: `Final combined review (${finalReviewerOutput.verdict}, ${finalReviewerOutput.findings.length} finding(s)) over Developer + Tester changes.`,
          structuredPayload: {
            stage: "final_combined_review",
            model: finalReviewMetadata.model,
            durationMs: finalReviewMetadata.durationMs,
            attempts: finalReviewMetadata.attempts,
            retryCount: finalReviewMetadata.retryCount,
            usage: finalReviewMetadata.usage,
            verdict: finalReviewerOutput.verdict,
          },
        });

        await persistCodeReview({
          runId,
          projectId: project.id,
          userId,
          review: finalReviewerOutput,
        });
      } else if (postTesterAudit && !postTesterAudit.passed) {
        const nonStaleFindings = reviewerOutput.findings.filter(
          (finding) => !preTesterCoverageFindingTitles.has(finding.title),
        );
        finalReviewerOutput = normalizeReviewerOutput(
          {
            ...reviewerOutput,
            findings: nonStaleFindings,
          },
          {
            suppliedPaths: sourceFiles.map((file) => file.path),
            patchedPaths: [
              ...developerOutput.patches.map((patch) => patch.filePath),
              ...testerOutput.proposedTestFiles.map((file) => file.filePath),
              ...(testerOutput.verifiedUnchangedFiles?.map((file) => file.filePath) ?? []),
              ...postTesterAudit.reconstructedTestFiles.map((file) => file.path),
            ],
            coverageAudit: postTesterAudit,
          },
        ).output;
        stages.reviewer.output = finalReviewerOutput;

        await persistCodeReview({
          runId,
          projectId: project.id,
          userId,
          review: finalReviewerOutput,
        });
      }

      // 7. Optional lightweight AI summary + aggregate final orchestration report
      const patchCount = developerOutput.patches.length;
      const reviewFindingCount = finalReviewerOutput.findings.length;
      const testProposalCount = testerOutput.testCases.length;
      const testerUnchangedCount = testerOutput.verifiedUnchangedFiles?.length ?? 0;
      const testerNoChangesNeeded =
        testerOutput.noChangesNeeded === true ||
        (testerOutput.proposedTestFiles.length === 0 && testerUnchangedCount > 0);
      const testerSummarySentence = testerNoChangesNeeded
        ? `Tester generated ${testProposalCount} test case proposal(s) and verified ${testerUnchangedCount} existing test file(s) unchanged (no new Tester patch needed).`
        : testerUnchangedCount > 0
          ? `Tester generated ${testProposalCount} unexecuted test case proposal(s), ${testerOutput.proposedTestFiles.length} test patch(es), and verified ${testerUnchangedCount} test file(s) unchanged.`
          : `Tester generated ${testProposalCount} unexecuted test case proposal(s).`;

      let summarizerMetadata: AgentObservabilityMetadata | null = null;
      let finalSummary = [
        `Completed Phase 4 workflow for "${plannerOutput.taskTitle}".`,
        `Planner produced ${plannerOutput.subtasks.length} subtasks (${plannerOutput.complexity} complexity).`,
        `Architect designed ${architectOutput.components.length} components.`,
        `Developer proposed ${patchCount} patch(es).`,
        `Reviewer returned verdict "${finalReviewerOutput.verdict}" with ${reviewFindingCount} finding(s).`,
        testerSummarySentence,
      ].join(" ");

      if (params.enableAiSummary) {
        try {
          const startedSummaryAt = new Date();
          const summaryResult = await summarizeEngineeringRun(
            {
              taskTitle: plannerOutput.taskTitle,
              subtaskCount: plannerOutput.subtasks.length,
              complexity: plannerOutput.complexity,
              componentCount: architectOutput.components.length,
              patchCount,
              reviewVerdict: finalReviewerOutput.verdict,
              findingCount: reviewFindingCount,
              testCaseCount: testProposalCount,
            },
            {
              provider: this.provider,
              model: modelPlan.summarizer,
              signal: params.signal,
            },
          );
          finalSummary = `${summaryResult.headline} — ${summaryResult.summaryText}`;
          summarizerMetadata = {
            agentId: "forgepilot.summarizer.v1",
            role: "coordinator",
            status: "completed",
            model: summaryResult.model,
            provider: summaryResult.provider,
            generationMode: summaryResult.generationMode,
            interactionId: null,
            durationMs: summaryResult.durationMs,
            attempts: summaryResult.attempts,
            retryCount: summaryResult.retryCount,
            usage: summaryResult.usage,
            estimatedCost: summaryResult.estimatedCost,
            isMock: summaryResult.provider === "mock",
            startedAt: startedSummaryAt.toISOString(),
            completedAt: new Date().toISOString(),
          };
        } catch (summaryError) {
          logger.warn("Lightweight AI summary failed; retaining deterministic summary", {
            runId,
            model: modelPlan.summarizer,
            errorMessage:
              summaryError instanceof Error ? summaryError.message : String(summaryError),
          });
        }
      }

      const totalDurationMs = Math.max(1, Date.now() - runStartMs);
      const observability = aggregateObservability(
        modelPlan,
        this.provider.name,
        totalDurationMs,
        [
          stages.planner.metadata,
          stages.architect.metadata,
          stages.developer.metadata,
          stages.reviewer.metadata,
          stages.tester.metadata,
          finalReviewMetadata,
          summarizerMetadata,
        ],
        {
          patchCount,
          reviewFindingCount,
          testProposalCount,
          ...(testerNoChangesNeeded
            ? {
                testerNoChangesNeeded: true,
                testerVerifiedUnchangedCount: testerUnchangedCount,
              }
            : testerUnchangedCount > 0
              ? { testerVerifiedUnchangedCount: testerUnchangedCount }
              : {}),
        },
      );
      if (summarizerMetadata) {
        observability.modelsByRole = {
          ...observability.modelsByRole,
          summarizer: summarizerMetadata.model,
        };
        if (!observability.modelsUsed?.includes(summarizerMetadata.model)) {
          observability.modelsUsed = [
            ...(observability.modelsUsed ?? []),
            summarizerMetadata.model,
          ];
          observability.model = observability.modelsUsed.join(" + ");
        }
      }

      await completeAgentRun({
        runId,
        projectId: project.id,
        userId,
        title: plannerOutput.taskTitle,
        summary: finalSummary,
        tokenUsage: toRunTokenUsage(observability),
        auditContext: params.auditContext,
      });

      logger.info("Coordinator run completed", {
        runId,
        durationMs: totalDurationMs,
        totalRetryCount: observability.totalRetryCount,
        totalTokens: observability.totalUsage?.totalTokens ?? null,
        patchCount,
        reviewFindingCount,
        testProposalCount,
      });

      return {
        runId,
        projectId: project.id,
        status: "completed",
        title: plannerOutput.taskTitle,
        summary: finalSummary,
        errorMessage: null,
        planner: {
          taskId: plannerTaskId,
          status: "completed",
          output: plannerOutput,
          metadata: stages.planner.metadata,
        },
        architect: {
          taskId: architectTaskId,
          status: "completed",
          output: architectOutput,
          metadata: stages.architect.metadata,
        },
        developer: {
          taskId: developerTaskId,
          status: "completed",
          output: developerOutput,
          metadata: stages.developer.metadata,
        },
        reviewer: {
          taskId: reviewerTaskId,
          status: "completed",
          output: finalReviewerOutput,
          metadata: stages.reviewer.metadata,
        },
        tester: {
          taskId: testerTaskId,
          status: "completed",
          output: testerOutput,
          metadata: stages.tester.metadata,
        },
        observability,
      };
    } catch (error) {
      const totalDurationMs = Math.max(1, Date.now() - runStartMs);
      const errorMessage =
        error instanceof Error ? error.message : "Agent orchestration failed unexpectedly.";
      const { code, statusCode, diagnostics } = resolveErrorDetails(error);
      const rawFailedMeta = error instanceof AgentExecutionError ? error.metadata : null;

      if (activeStage !== null) {
        const failedStage = activeStage as {
          role: SpecialistRole;
          taskId: string;
          attemptOffset: number;
        };
        const target = stages[failedStage.role];
        if (!target.output) {
          target.metadata = applyAttemptOffset(rawFailedMeta, failedStage.attemptOffset);
          await failAgentTaskWithMessage({
            taskId: failedStage.taskId,
            runId,
            projectId: project.id,
            userId,
            role: failedStage.role,
            errorDetail: errorMessage,
            metadata: rawFailedMeta,
            attemptOffset: failedStage.attemptOffset,
          });
        }
      }

      const observability = aggregateObservability(
        modelPlan,
        this.provider.name,
        totalDurationMs,
        [
          stages.planner.metadata,
          stages.architect.metadata,
          stages.developer.metadata,
          stages.reviewer.metadata,
          stages.tester.metadata,
        ],
        {
          patchCount: stages.developer.output?.patches.length ?? 0,
          reviewFindingCount: stages.reviewer.output?.findings.length ?? 0,
          testProposalCount: stages.tester.output?.testCases.length ?? 0,
        },
      );

      await failAgentRun({
        runId,
        projectId: project.id,
        userId,
        errorMessage,
        errorCode: code,
        tokenUsage: toRunTokenUsage(observability),
        skipAuditLog: isManualRetry,
        auditContext: params.auditContext,
      });

      const failedResult: CoordinatorRunResult = {
        runId,
        projectId: project.id,
        status: "failed",
        title: stages.planner.output?.taskTitle ?? initialTitle,
        summary: null,
        errorMessage,
        errorCode: code,
        planner: {
          taskId: stages.planner.taskId ?? "",
          status: stages.planner.output ? "completed" : "failed",
          output: stages.planner.output,
          metadata: stages.planner.metadata,
        },
        architect: {
          taskId: stages.architect.taskId,
          status: stages.architect.output
            ? "completed"
            : stages.architect.taskId
              ? "failed"
              : "pending",
          output: stages.architect.output,
          metadata: stages.architect.metadata,
        },
        developer: {
          taskId: stages.developer.taskId,
          status: stages.developer.output
            ? "completed"
            : stages.developer.taskId
              ? "failed"
              : "pending",
          output: stages.developer.output,
          metadata: stages.developer.metadata,
        },
        reviewer: {
          taskId: stages.reviewer.taskId,
          status: stages.reviewer.output
            ? "completed"
            : stages.reviewer.taskId
              ? "failed"
              : "pending",
          output: stages.reviewer.output,
          metadata: stages.reviewer.metadata,
        },
        tester: {
          taskId: stages.tester.taskId,
          status: stages.tester.output ? "completed" : stages.tester.taskId ? "failed" : "pending",
          output: stages.tester.output,
          metadata: stages.tester.metadata,
        },
        observability,
      };

      logger.error("Coordinator run failed", {
        runId,
        errorCode: code,
        statusCode,
        providerErrorCode: diagnostics?.providerErrorCode ?? null,
        requestStage: diagnostics?.requestStage ?? null,
        schemaId: diagnostics?.schemaId ?? null,
        totalRetryCount: observability.totalRetryCount,
        durationMs: totalDurationMs,
        failedStage: (activeStage as { role: SpecialistRole } | null)?.role ?? "unknown",
      });

      throw new OrchestrationExecutionError(
        errorMessage,
        code,
        statusCode,
        failedResult,
        error,
        diagnostics,
      );
    }
  }
}
