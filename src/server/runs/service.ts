import { and, asc, desc, eq } from "drizzle-orm";
import { getDb } from "@/server/db";
import {
  agentMessages,
  agentRuns,
  agentTasks,
  codeReviews,
  generatedPatches,
  type RunTokenUsage,
} from "@/server/db/schema";
import { getUserProjectById } from "@/server/projects/service";
import type {
  ArchitectOutput,
  DeveloperOutput,
  PlannerOutput,
  ReviewerOutput,
  TesterOutput,
} from "@/server/agents/agent-schemas";
import type { AgentObservabilityMetadata } from "@/server/agents/agent-types";
import type { SourceContextFile } from "@/server/security/source-context";
import type { PinnedRepositoryContext } from "@/types/platform";
import {
  buildSerializedPatches,
  extractRepositoryContextFromMessages,
  extractSourceFilesFromMessages,
  type SerializedCodeReview,
  type SerializedGeneratedPatch,
} from "./engineering-service";

export type AnySpecialistOutput =
  PlannerOutput | ArchitectOutput | DeveloperOutput | ReviewerOutput | TesterOutput;

export interface SerializedAgentTask {
  id: string;
  runId: string;
  role: string;
  title: string;
  description: string | null;
  status: string;
  dependsOnTaskIds: string[];
  attempt: number;
  errorDetail: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
  output: AnySpecialistOutput | null;
  observability: AgentObservabilityMetadata | null;
}

export interface SerializedAgentMessage {
  id: string;
  runId: string;
  taskId: string | null;
  senderRole: string;
  recipientRole: string | null;
  messageType: string;
  content: string;
  structuredPayload: Record<string, unknown> | null;
  createdAt: string;
}

export interface SerializedAgentRunSummary {
  id: string;
  projectId: string;
  title: string;
  prompt: string;
  status: string;
  summary: string | null;
  errorMessage: string | null;
  tokenUsage: RunTokenUsage | null;
  startedAt: string | null;
  completedAt: string | null;
  createdAt: string;
}

export interface SerializedAgentRunDetail extends SerializedAgentRunSummary {
  sourceFiles: SourceContextFile[];
  repositoryContext?: PinnedRepositoryContext | null;
  patches: SerializedGeneratedPatch[];
  codeReview: SerializedCodeReview | null;
  tasks: SerializedAgentTask[];
  messages: SerializedAgentMessage[];
}

function serializeRunSummary(row: typeof agentRuns.$inferSelect): SerializedAgentRunSummary {
  return {
    id: row.id,
    projectId: row.projectId,
    title: row.title,
    prompt: row.prompt,
    status: row.status,
    summary: row.summary,
    errorMessage: row.errorMessage,
    tokenUsage: row.tokenUsage ?? null,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

function extractTaskPayload(outputPayload: Record<string, unknown> | null): {
  output: AnySpecialistOutput | null;
  observability: AgentObservabilityMetadata | null;
} {
  if (!outputPayload) {
    return { output: null, observability: null };
  }
  const result = (outputPayload.result ?? null) as AnySpecialistOutput | null;
  const observability = (outputPayload.observability ?? null) as AgentObservabilityMetadata | null;
  return { output: result, observability };
}

/**
 * Lists orchestration runs for a user-owned project (ordered newest first).
 * Returns null if the project does not exist or belongs to a different user.
 */
export async function listProjectRuns(
  userId: string,
  projectId: string,
  limit = 25,
): Promise<SerializedAgentRunSummary[] | null> {
  const project = await getUserProjectById(userId, projectId);
  if (!project) {
    return null;
  }

  const rows = await getDb()
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.projectId, projectId), eq(agentRuns.userId, userId)))
    .orderBy(desc(agentRuns.createdAt))
    .limit(limit);

  return rows.map(serializeRunSummary);
}

/**
 * Lists recent orchestration runs across all projects owned by the authenticated user.
 */
export async function listUserRecentRuns(
  userId: string,
  limit = 20,
): Promise<SerializedAgentRunSummary[]> {
  const rows = await getDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.userId, userId))
    .orderBy(desc(agentRuns.createdAt))
    .limit(limit);

  return rows.map(serializeRunSummary);
}

/**
 * Fetches full persisted run details, tasks, and handoff messages for an owner-scoped run ID.
 */
export async function getRunDetailsById(
  userId: string,
  runId: string,
): Promise<SerializedAgentRunDetail | null> {
  const db = getDb();
  const [runRow] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
    .limit(1);

  if (!runRow) {
    return null;
  }

  const [taskRows, messageRows, patchRows, reviewRows] = await Promise.all([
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
    db
      .select()
      .from(generatedPatches)
      .where(and(eq(generatedPatches.runId, runId), eq(generatedPatches.userId, userId)))
      .orderBy(asc(generatedPatches.createdAt)),
    db
      .select()
      .from(codeReviews)
      .where(and(eq(codeReviews.runId, runId), eq(codeReviews.userId, userId)))
      .limit(1),
  ]);

  const serializedTasks: SerializedAgentTask[] = taskRows.map((task) => {
    const extracted = extractTaskPayload(task.outputPayload);
    return {
      id: task.id,
      runId: task.runId,
      role: task.role,
      title: task.title,
      description: task.description,
      status: task.status,
      dependsOnTaskIds: task.dependsOnTaskIds,
      attempt: task.attempt,
      errorDetail: task.errorDetail,
      startedAt: task.startedAt ? task.startedAt.toISOString() : null,
      completedAt: task.completedAt ? task.completedAt.toISOString() : null,
      createdAt: task.createdAt.toISOString(),
      output: extracted.output,
      observability: extracted.observability,
    };
  });

  const sourceFiles = extractSourceFilesFromMessages(messageRows);
  const repositoryContext = extractRepositoryContextFromMessages(messageRows);
  const devTask = serializedTasks.find((task) => task.role === "developer");
  const developerOutput = (devTask?.output ?? null) as DeveloperOutput | null;
  const reviewerTask = serializedTasks.find((task) => task.role === "reviewer");
  const reviewerOutput = (reviewerTask?.output ?? null) as ReviewerOutput | null;
  const testerTask = serializedTasks.find((task) => task.role === "tester");
  const testerOutput = (testerTask?.output ?? null) as TesterOutput | null;
  const taskRolesById = new Map(taskRows.map((task) => [task.id, task.role]));

  const patches = buildSerializedPatches({
    patchRows,
    developerOutput,
    testerOutput,
    taskRolesById,
    sourceFiles,
  });

  const reviewRow = reviewRows[0] ?? null;
  const codeReview: SerializedCodeReview | null = reviewRow
    ? {
        id: reviewRow.id,
        runId: reviewRow.runId,
        projectId: reviewRow.projectId,
        verdict: reviewRow.verdict,
        highestSeverity: reviewRow.highestSeverity,
        summary: reviewRow.summary,
        findings: reviewRow.findings ?? [],
        unsupportedAssumptions: reviewerOutput?.unsupportedAssumptions ?? [],
        createdAt: reviewRow.createdAt.toISOString(),
        updatedAt: reviewRow.updatedAt.toISOString(),
      }
    : null;

  return {
    ...serializeRunSummary(runRow),
    sourceFiles,
    repositoryContext,
    patches,
    codeReview,
    tasks: serializedTasks,
    messages: messageRows.map((msg) => ({
      id: msg.id,
      runId: msg.runId,
      taskId: msg.taskId,
      senderRole: msg.senderRole,
      recipientRole: msg.recipientRole,
      messageType: msg.messageType,
      content: msg.content,
      structuredPayload: msg.structuredPayload ?? null,
      createdAt: msg.createdAt.toISOString(),
    })),
  };
}
