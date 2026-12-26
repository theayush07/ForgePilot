import type {
  AgentModelRole,
  AIProviderErrorCode,
  AIUsageMetrics,
  CostEstimate,
  GenerationMode,
} from "@/server/ai/types";
import type { AgentRole } from "@/types/platform";
import type {
  ArchitectOutput,
  DeveloperOutput,
  PlannerOutput,
  ReviewerOutput,
  TesterOutput,
} from "./agent-schemas";

export type AgentStageStatus = "pending" | "running" | "completed" | "failed";

export interface AgentRetryState {
  retrying: boolean;
  currentAttempt: number;
  maxAttempts: number;
  lastStatusCode?: number;
  lastErrorCode?: AIProviderErrorCode;
  message: string;
  delayMs?: number;
}

export interface AgentIdentity {
  id: string;
  role: AgentRole;
  name: string;
  description: string;
}

export interface AgentObservabilityMetadata {
  agentId: string;
  role: AgentIdentity["role"];
  status: AgentStageStatus;
  model: string;
  provider: "gemini" | "mock";
  generationMode?: GenerationMode;
  schemaId?: string;
  interactionId: string | null;
  durationMs: number;
  attempts?: number;
  retryCount: number;
  usage: AIUsageMetrics | null;
  estimatedCost: CostEstimate | null;
  retryState?: AgentRetryState | null;
  isMock: boolean;
  startedAt: string;
  completedAt: string;
  errorCode?: AIProviderErrorCode;
  providerErrorCode?: string;
  statusCode?: number;
  requestStage?: string;
  errorMessage?: string;
}

export interface AgentExecutionResult<TOutput> {
  status: "completed";
  output: TOutput;
  summary: string;
  metadata: AgentObservabilityMetadata;
}

export interface AgentExecutionFailure {
  status: "failed";
  errorCode: AIProviderErrorCode | "AGENT_VALIDATION_ERROR" | "AGENT_EXECUTION_ERROR";
  errorMessage: string;
  retryable: boolean;
  metadata: AgentObservabilityMetadata;
}

export interface CoordinatorRunResult {
  runId: string;
  projectId: string;
  status: "completed" | "failed";
  title: string;
  summary: string | null;
  errorMessage: string | null;
  errorCode?: string;
  planner: {
    taskId: string;
    status: AgentStageStatus;
    output: PlannerOutput | null;
    metadata: AgentObservabilityMetadata | null;
  };
  architect: {
    taskId: string | null;
    status: AgentStageStatus;
    output: ArchitectOutput | null;
    metadata: AgentObservabilityMetadata | null;
  };
  developer: {
    taskId: string | null;
    status: AgentStageStatus;
    output: DeveloperOutput | null;
    metadata: AgentObservabilityMetadata | null;
  };
  reviewer: {
    taskId: string | null;
    status: AgentStageStatus;
    output: ReviewerOutput | null;
    metadata: AgentObservabilityMetadata | null;
  };
  tester: {
    taskId: string | null;
    status: AgentStageStatus;
    output: TesterOutput | null;
    metadata: AgentObservabilityMetadata | null;
  };
  observability: {
    model: string;
    modelsUsed?: string[];
    modelsByRole?: Partial<Record<AgentModelRole, string>>;
    provider: "gemini" | "mock";
    generationModes?: GenerationMode[];
    totalDurationMs: number;
    totalRetryCount: number;
    totalUsage: AIUsageMetrics | null;
    estimatedCostUsd: number | null;
    pricingConfigured: boolean;
    isMock: boolean;
    patchCount: number;
    reviewFindingCount: number;
    testProposalCount: number;
    testerNoChangesNeeded?: boolean;
    testerVerifiedUnchangedCount?: number;
  };
}
