import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { computeDiffPreview, type PatchOperation } from "@/lib/diff-utils";
import { detectSecretInContent, validateSafeRepoRelativePath } from "@/lib/source-context";
import type { DeveloperOutput, ReviewerOutput, TesterOutput } from "@/server/agents/agent-schemas";
import { normalizeTesterOutput } from "@/server/agents/tester-agent";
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
  testExecutions,
} from "@/server/db/schema";
import { sha256Hex } from "@/server/execution/workspace-manager";
import type { SourceContextFile } from "@/server/security/source-context";

export class PatchNotModifiableError extends Error {
  readonly statusCode = 409;

  constructor(patchId: string, currentStatus: string) {
    super(`Patch proposal ${patchId} cannot be modified while status is "${currentStatus}".`);
    this.name = "PatchNotModifiableError";
  }
}

export class PatchValidationError extends Error {
  readonly statusCode = 422;

  constructor(patchId: string, reason: string) {
    super(`Patch proposal ${patchId} failed validation and cannot be approved: ${reason}`);
    this.name = "PatchValidationError";
  }
}

export class PatchConflictError extends Error {
  readonly statusCode = 409;

  constructor(patchId: string, detail?: string) {
    super(
      detail ??
        `Patch proposal ${patchId} changed concurrently during validation. Reload and retry.`,
    );
    this.name = "PatchConflictError";
  }
}

export interface RunPatchLockExecutor {
  execute: (query: ReturnType<typeof sql>) => Promise<unknown>;
}

/**
 * Acquires the shared run-scoped PostgreSQL advisory lock (`hashtext(runId)`) followed by
 * canonical `FOR UPDATE` row locks (`agent_runs` -> `agent_tasks` -> `generated_patches`)
 * to serialize patch approvals against concurrent candidate-repair or execution transactions.
 */
export async function acquireRunPatchLocks(
  tx: RunPatchLockExecutor,
  params: { runId: string; userId: string },
): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${params.runId}))`);
  await tx.execute(
    sql`SELECT id FROM agent_runs WHERE id = ${params.runId} AND user_id = ${params.userId} FOR UPDATE`,
  );
  await tx.execute(
    sql`SELECT id FROM agent_tasks WHERE run_id = ${params.runId} AND user_id = ${params.userId} ORDER BY created_at ASC FOR UPDATE`,
  );
  await tx.execute(
    sql`SELECT id FROM generated_patches WHERE run_id = ${params.runId} AND user_id = ${params.userId} ORDER BY created_at ASC FOR UPDATE`,
  );
}

export type PatchSourceRole = "developer" | "tester";

export interface SerializedGeneratedPatch {
  id: string;
  runId: string;
  taskId: string | null;
  projectId: string;
  projectName?: string;
  runTitle?: string;
  sourceRole: PatchSourceRole;
  sequenceOrder: number;
  filePath: string;
  operation: PatchOperation;
  riskLevel: "low" | "medium" | "high";
  relatedTasks: string[];
  unifiedDiff: string;
  originalContent: string | null;
  proposedContent: string;
  baseSha256: string | null;
  proposedSha256: string | null;
  appliedCleanly: boolean;
  validationError: string | null;
  rationale: string | null;
  approvalStatus: "pending" | "approved" | "rejected" | "applied";
  approvedByUserId: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SerializedCodeReview {
  id: string;
  runId: string;
  projectId: string;
  projectName?: string;
  runTitle?: string;
  verdict: "approved" | "changes_requested" | "blocked";
  highestSeverity: "critical" | "high" | "medium" | "low" | "info";
  summary: string;
  findings: ReviewFindingRecord[];
  unsupportedAssumptions: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SerializedTestProposalSummary {
  runId: string;
  taskId: string;
  projectId: string;
  projectName?: string;
  runTitle: string;
  runStatus: string;
  taskStatus: string;
  model: string | null;
  durationMs: number | null;
  attempts: number;
  retryCount: number;
  proposal: TesterOutput;
  createdAt: string;
  completedAt: string | null;
}

export function extractSourceFilesFromMessages(
  messages: ReadonlyArray<{
    messageType: string;
    structuredPayload: Record<string, unknown> | null;
  }>,
): SourceContextFile[] {
  const sourceMsg = messages.find((msg) => msg.messageType === "source_context");
  const rawFiles = sourceMsg?.structuredPayload?.sourceFiles;
  if (!Array.isArray(rawFiles)) {
    return [];
  }
  return rawFiles.filter(
    (entry): entry is SourceContextFile =>
      Boolean(entry) &&
      typeof entry === "object" &&
      typeof (entry as SourceContextFile).path === "string" &&
      typeof (entry as SourceContextFile).content === "string",
  );
}

export function extractRepositoryContextFromMessages(
  messages: ReadonlyArray<{
    messageType: string;
    structuredPayload: Record<string, unknown> | null;
  }>,
): {
  provider: "github";
  repositoryId: string;
  fullName: string;
  branch: string;
  commitSha: string;
  selectedPaths: string[];
} | null {
  const sourceMsg = messages.find((msg) => msg.messageType === "source_context");
  const raw = sourceMsg?.structuredPayload?.repositoryContext;
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  if (
    candidate.provider !== "github" ||
    typeof candidate.repositoryId !== "string" ||
    typeof candidate.fullName !== "string" ||
    typeof candidate.branch !== "string" ||
    typeof candidate.commitSha !== "string"
  ) {
    return null;
  }
  return {
    provider: "github",
    repositoryId: candidate.repositoryId,
    fullName: candidate.fullName,
    branch: candidate.branch,
    commitSha: candidate.commitSha,
    selectedPaths: Array.isArray(candidate.selectedPaths)
      ? candidate.selectedPaths.filter((p): p is string => typeof p === "string")
      : [],
  };
}

function normalizeDiffKey(diff: string): string {
  return diff.replace(/\r\n/g, "\n").trimEnd();
}

interface PatchProposalMeta {
  sourceRole: PatchSourceRole;
  orderIndex: number;
  filePath: string;
  operation: PatchOperation;
  riskLevel: "low" | "medium" | "high";
  relatedTasks: string[];
  unifiedDiff: string;
  expectedFileContent?: string;
}

export function buildSerializedPatches(params: {
  patchRows: ReadonlyArray<typeof generatedPatches.$inferSelect>;
  developerOutput: DeveloperOutput | null;
  testerOutput?: TesterOutput | null;
  taskRolesById?: Map<string, string>;
  sourceFiles: ReadonlyArray<SourceContextFile>;
  projectNamesById?: Map<string, string>;
  runTitlesById?: Map<string, string>;
}): SerializedGeneratedPatch[] {
  const snapshotOverlay = new Map<string, string>();
  for (const file of params.sourceFiles) {
    const check = validateSafeRepoRelativePath(file.path);
    if (check.ok) {
      snapshotOverlay.set(check.normalizedPath.toLowerCase(), file.content.replace(/\r\n/g, "\n"));
    }
  }

  const devMetas: PatchProposalMeta[] = (params.developerOutput?.patches ?? []).map(
    (patch, idx) => ({
      sourceRole: "developer",
      orderIndex: idx,
      filePath: patch.filePath,
      operation: patch.operation,
      riskLevel: patch.riskLevel,
      relatedTasks: patch.relatedTasks,
      unifiedDiff: patch.unifiedDiff,
    }),
  );

  const testerNormalized =
    params.testerOutput && params.developerOutput
      ? normalizeTesterOutput(params.testerOutput, {
          developerOutput: params.developerOutput,
          sourceFiles: params.sourceFiles,
        })
      : null;

  const effectiveTesterEntries =
    testerNormalized && testerNormalized.ok
      ? testerNormalized.output.proposedTestFiles
      : (params.testerOutput?.proposedTestFiles ?? []).map((entry) => ({
          filePath: entry.filePath,
          operation: (entry.operation ?? "create") as "create" | "update",
          fileContent: entry.fileContent,
          unifiedDiff: entry.unifiedDiff ?? "",
          rationale: entry.rationale,
        }));

  const testerMetas: PatchProposalMeta[] = effectiveTesterEntries.map((entry, idx) => ({
    sourceRole: "tester",
    orderIndex: idx,
    filePath: entry.filePath,
    operation: entry.operation ?? "update",
    riskLevel: "low",
    relatedTasks: [],
    unifiedDiff: entry.unifiedDiff ?? "",
    ...(typeof entry.fileContent === "string" ? { expectedFileContent: entry.fileContent } : {}),
  }));

  // Track which metadata entries have been claimed per run to avoid duplicate collisions
  const availableDev = new Set(devMetas.map((_, i) => i));
  const availableTester = new Set(testerMetas.map((_, i) => i));

  function claimMeta(
    pool: PatchProposalMeta[],
    available: Set<number>,
    fileKey: string,
    rowDiff: string,
  ): PatchProposalMeta | null {
    const rowNormDiff = normalizeDiffKey(rowDiff);
    for (const i of available) {
      const candidate = pool[i]!;
      const cCheck = validateSafeRepoRelativePath(candidate.filePath);
      const cKey = cCheck.ok
        ? cCheck.normalizedPath.toLowerCase()
        : candidate.filePath.trim().toLowerCase();
      if (cKey === fileKey && normalizeDiffKey(candidate.unifiedDiff) === rowNormDiff) {
        available.delete(i);
        return candidate;
      }
    }
    for (const i of available) {
      const candidate = pool[i]!;
      const cCheck = validateSafeRepoRelativePath(candidate.filePath);
      const cKey = cCheck.ok
        ? cCheck.normalizedPath.toLowerCase()
        : candidate.filePath.trim().toLowerCase();
      if (cKey === fileKey) {
        available.delete(i);
        return candidate;
      }
    }
    return null;
  }

  interface ClassifiedRow {
    row: typeof generatedPatches.$inferSelect;
    originalListIndex: number;
    sourceRole: PatchSourceRole;
    meta: PatchProposalMeta | null;
    sortRank: number;
  }

  const classified: ClassifiedRow[] = params.patchRows.map((row, idx) => {
    const pathCheck = validateSafeRepoRelativePath(row.filePath);
    const key = pathCheck.ok
      ? pathCheck.normalizedPath.toLowerCase()
      : row.filePath.trim().toLowerCase();
    const explicitTaskRole = row.taskId ? params.taskRolesById?.get(row.taskId) : undefined;

    let sourceRole: PatchSourceRole;
    let meta: PatchProposalMeta | null = null;

    if (explicitTaskRole === "tester") {
      sourceRole = "tester";
      meta = claimMeta(testerMetas, availableTester, key, row.unifiedDiff);
    } else if (explicitTaskRole === "developer") {
      sourceRole = "developer";
      meta = claimMeta(devMetas, availableDev, key, row.unifiedDiff);
    } else {
      // Fallback when taskRolesById is omitted (legacy single-row unit test shapes):
      // Match Developer first; fall back to Tester only when an exact diff matches Tester.
      const rowNormDiff = normalizeDiffKey(row.unifiedDiff);
      const exactTesterMatch = testerMetas.some((m, i) => {
        if (!availableTester.has(i)) return false;
        const cCheck = validateSafeRepoRelativePath(m.filePath);
        const cKey = cCheck.ok
          ? cCheck.normalizedPath.toLowerCase()
          : m.filePath.trim().toLowerCase();
        return cKey === key && normalizeDiffKey(m.unifiedDiff) === rowNormDiff;
      });
      const exactDevMatch = devMetas.some((m, i) => {
        if (!availableDev.has(i)) return false;
        const cCheck = validateSafeRepoRelativePath(m.filePath);
        const cKey = cCheck.ok
          ? cCheck.normalizedPath.toLowerCase()
          : m.filePath.trim().toLowerCase();
        return cKey === key && normalizeDiffKey(m.unifiedDiff) === rowNormDiff;
      });

      if (!exactDevMatch && exactTesterMatch) {
        sourceRole = "tester";
        meta = claimMeta(testerMetas, availableTester, key, row.unifiedDiff);
      } else {
        sourceRole = "developer";
        meta = claimMeta(devMetas, availableDev, key, row.unifiedDiff);
      }
    }

    const roleOffset = sourceRole === "tester" ? 10_000 : 0;
    const orderIdx = meta ? meta.orderIndex : 5_000 + idx;
    return {
      row,
      originalListIndex: idx,
      sourceRole,
      meta,
      sortRank: roleOffset + orderIdx,
    };
  });

  // Sort strictly into execution order (Developer patches in sequence, then Tester patches)
  const inExecutionOrder = [...classified].sort((a, b) => a.sortRank - b.sortRank);

  // If caller passed an isolated Tester row (e.g., approveOrRejectPatch), seed the strict
  // Developer baseline snapshot first so Tester diffs validate against post-Developer state.
  const failedKeys = new Set<string>();
  const hasAnyDeveloperRow = inExecutionOrder.some((item) => item.sourceRole === "developer");
  if (
    !hasAnyDeveloperRow &&
    devMetas.length > 0 &&
    inExecutionOrder.some((i) => i.sourceRole === "tester")
  ) {
    for (const devMeta of devMetas) {
      const pCheck = validateSafeRepoRelativePath(devMeta.filePath);
      if (!pCheck.ok) {
        continue;
      }
      const pKey = pCheck.normalizedPath.toLowerCase();
      if (failedKeys.has(pKey)) {
        continue;
      }
      const baseContent =
        devMeta.operation === "create" ? null : (snapshotOverlay.get(pKey) ?? null);
      const preview = computeDiffPreview({
        originalContent: baseContent,
        unifiedDiff: devMeta.unifiedDiff,
        operation: devMeta.operation,
      });
      if (!preview.appliedCleanly) {
        failedKeys.add(pKey);
        continue;
      }
      if (devMeta.operation === "delete") {
        snapshotOverlay.delete(pKey);
      } else {
        snapshotOverlay.set(pKey, preview.proposedContent);
      }
    }
    // Also seed any earlier Tester files prior to the isolated Tester patch being inspected
    const minTesterOrder = Math.min(
      ...inExecutionOrder.filter((i) => i.meta !== null).map((i) => i.meta!.orderIndex),
    );
    for (const tMeta of testerMetas) {
      if (tMeta.orderIndex >= minTesterOrder) {
        break;
      }
      const pCheck = validateSafeRepoRelativePath(tMeta.filePath);
      if (!pCheck.ok) continue;
      const pKey = pCheck.normalizedPath.toLowerCase();
      if (failedKeys.has(pKey)) continue;
      const baseContent = tMeta.operation === "create" ? null : (snapshotOverlay.get(pKey) ?? null);
      const preview = computeDiffPreview({
        originalContent: baseContent,
        unifiedDiff: tMeta.unifiedDiff,
        operation: tMeta.operation,
      });
      if (!preview.appliedCleanly) {
        failedKeys.add(pKey);
        continue;
      }
      snapshotOverlay.set(pKey, preview.proposedContent);
    }
  }

  const serializedByOriginalIdx = new Map<number, SerializedGeneratedPatch>();

  for (let execIdx = 0; execIdx < inExecutionOrder.length; execIdx += 1) {
    const { row, originalListIndex, sourceRole, meta } = inExecutionOrder[execIdx]!;
    const pathCheck = validateSafeRepoRelativePath(row.filePath);
    const key = pathCheck.ok
      ? pathCheck.normalizedPath.toLowerCase()
      : row.filePath.trim().toLowerCase();
    const operation: PatchOperation = meta?.operation ?? "update";
    const riskLevel: "low" | "medium" | "high" = meta?.riskLevel ?? "medium";
    const relatedTasks = meta?.relatedTasks ?? [];
    const originalContent = pathCheck.ok ? (snapshotOverlay.get(key) ?? null) : null;

    let safeUnifiedDiff = row.unifiedDiff;
    let safeOriginalContent = originalContent;
    let proposedContent = "";
    let appliedCleanly = false;
    let validationError: string | null = null;
    let baseSha256: string | null = null;
    let proposedSha256: string | null = null;

    if (!pathCheck.ok) {
      safeUnifiedDiff = "[WITHHELD: Stored patch filePath failed repository path validation.]";
      safeOriginalContent = null;
      validationError = pathCheck.reason;
      failedKeys.add(key);
    } else if (failedKeys.has(key)) {
      validationError =
        "Earlier patch for this file failed strict validation; chained diff preview cannot be trusted.";
    } else {
      const diffSecretLabel = detectSecretInContent(row.unifiedDiff);
      if (diffSecretLabel) {
        safeUnifiedDiff = `[REDACTED: Stored patch rejected because it appears to contain ${diffSecretLabel}.]`;
        safeOriginalContent = null;
        validationError = `Stored patch appears to contain ${diffSecretLabel} and cannot be displayed or approved.`;
        failedKeys.add(key);
      } else if (!meta) {
        validationError =
          sourceRole === "tester"
            ? "Tester patch operation metadata is missing; failing closed."
            : "Developer patch operation metadata is missing; failing closed.";
        failedKeys.add(key);
      } else if (operation === "create" && originalContent !== null) {
        validationError = `Patch targets "${row.filePath}" with operation "create" cleanly blocked because file already exists in sequential snapshot.`;
        failedKeys.add(key);
      } else if (operation !== "create" && originalContent === null) {
        validationError = `Missing baseline snapshot for ${operation} on "${row.filePath}".`;
        failedKeys.add(key);
      } else {
        const preview = computeDiffPreview({
          originalContent: operation === "create" ? null : originalContent,
          unifiedDiff: row.unifiedDiff,
          operation,
        });
        const proposedSecretLabel = preview.proposedContent
          ? detectSecretInContent(preview.proposedContent)
          : null;
        if (proposedSecretLabel) {
          safeUnifiedDiff = `[REDACTED: Proposed patch output appears to contain ${proposedSecretLabel}.]`;
          safeOriginalContent = null;
          validationError = `Proposed patch content appears to contain ${proposedSecretLabel} and cannot be displayed or approved.`;
          failedKeys.add(key);
        } else if (!preview.appliedCleanly) {
          validationError =
            preview.rejectionReason ??
            "Unified diff did not apply cleanly against the original source snapshot.";
          failedKeys.add(key);
        } else if (
          meta.expectedFileContent !== undefined &&
          sha256Hex(preview.proposedContent) !== sha256Hex(meta.expectedFileContent)
        ) {
          validationError =
            "Tester diff output hash does not match validated Tester proposed file snapshot.";
          failedKeys.add(key);
        } else {
          proposedContent = preview.proposedContent;
          appliedCleanly = true;
          baseSha256 = originalContent !== null ? sha256Hex(originalContent) : null;
          proposedSha256 = operation !== "delete" ? sha256Hex(preview.proposedContent) : null;

          if (operation === "delete") {
            snapshotOverlay.delete(key);
          } else {
            snapshotOverlay.set(key, preview.proposedContent);
          }
        }
      }
    }

    serializedByOriginalIdx.set(originalListIndex, {
      id: row.id,
      runId: row.runId,
      taskId: row.taskId,
      projectId: row.projectId,
      ...(params.projectNamesById?.get(row.projectId)
        ? { projectName: params.projectNamesById.get(row.projectId) }
        : {}),
      ...(params.runTitlesById?.get(row.runId)
        ? { runTitle: params.runTitlesById.get(row.runId) }
        : {}),
      sourceRole,
      sequenceOrder:
        meta?.orderIndex !== undefined
          ? sourceRole === "tester"
            ? devMetas.length + meta.orderIndex
            : meta.orderIndex
          : execIdx,
      filePath: row.filePath,
      operation,
      riskLevel,
      relatedTasks,
      unifiedDiff: safeUnifiedDiff,
      originalContent: safeOriginalContent,
      proposedContent,
      baseSha256,
      proposedSha256,
      appliedCleanly,
      validationError,
      rationale: row.rationale,
      approvalStatus: row.approvalStatus,
      approvedByUserId: row.approvedByUserId,
      approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    });
  }

  return params.patchRows.map((_, idx) => serializedByOriginalIdx.get(idx)!);
}

export async function listUserCodeReviews(
  userId: string,
  limit = 25,
): Promise<SerializedCodeReview[]> {
  const db = getDb();
  const rows = await db
    .select({
      review: codeReviews,
      projectName: projects.name,
      runTitle: agentRuns.title,
    })
    .from(codeReviews)
    .innerJoin(projects, eq(codeReviews.projectId, projects.id))
    .innerJoin(agentRuns, eq(codeReviews.runId, agentRuns.id))
    .where(eq(codeReviews.userId, userId))
    .orderBy(desc(codeReviews.createdAt))
    .limit(limit);

  if (rows.length === 0) {
    return [];
  }

  const runIds = rows.map((row) => row.review.runId);
  const reviewerTasks = await db
    .select()
    .from(agentTasks)
    .where(
      and(
        eq(agentTasks.userId, userId),
        eq(agentTasks.role, "reviewer"),
        inArray(agentTasks.runId, runIds),
      ),
    );

  const assumptionsByRun = new Map<string, string[]>();
  for (const task of reviewerTasks) {
    const result = (task.outputPayload as { result?: ReviewerOutput } | null)?.result;
    if (result && Array.isArray(result.unsupportedAssumptions)) {
      assumptionsByRun.set(task.runId, result.unsupportedAssumptions);
    }
  }

  return rows.map(({ review, projectName, runTitle }) => ({
    id: review.id,
    runId: review.runId,
    projectId: review.projectId,
    projectName,
    runTitle,
    verdict: review.verdict,
    highestSeverity: review.highestSeverity,
    summary: review.summary,
    findings: review.findings ?? [],
    unsupportedAssumptions: assumptionsByRun.get(review.runId) ?? [],
    createdAt: review.createdAt.toISOString(),
    updatedAt: review.updatedAt.toISOString(),
  }));
}

export async function listUserGeneratedPatches(
  userId: string,
  limit = 40,
): Promise<SerializedGeneratedPatch[]> {
  const db = getDb();
  const rows = await db
    .select({
      patch: generatedPatches,
      projectName: projects.name,
      runTitle: agentRuns.title,
    })
    .from(generatedPatches)
    .innerJoin(projects, eq(generatedPatches.projectId, projects.id))
    .innerJoin(agentRuns, eq(generatedPatches.runId, agentRuns.id))
    .where(eq(generatedPatches.userId, userId))
    .orderBy(desc(generatedPatches.createdAt))
    .limit(limit);

  if (rows.length === 0) {
    return [];
  }

  const runIds = Array.from(new Set(rows.map((r) => r.patch.runId)));
  const [specialistTasks, sourceMsgs] = await Promise.all([
    db
      .select()
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.userId, userId),
          inArray(agentTasks.role, ["developer", "tester"]),
          inArray(agentTasks.runId, runIds),
        ),
      ),
    db
      .select()
      .from(agentMessages)
      .where(
        and(
          eq(agentMessages.userId, userId),
          eq(agentMessages.messageType, "source_context"),
          inArray(agentMessages.runId, runIds),
        ),
      ),
  ]);

  const devByRun = new Map<string, DeveloperOutput>();
  const testerByRun = new Map<string, TesterOutput>();
  const taskRolesById = new Map<string, string>();
  for (const task of specialistTasks) {
    taskRolesById.set(task.id, task.role);
    if (task.role === "developer") {
      const result = (task.outputPayload as { result?: DeveloperOutput } | null)?.result;
      if (result) {
        devByRun.set(task.runId, result);
      }
    } else if (task.role === "tester") {
      const result = (task.outputPayload as { result?: TesterOutput } | null)?.result;
      if (result) {
        testerByRun.set(task.runId, result);
      }
    }
  }

  const sourcesByRun = new Map<string, SourceContextFile[]>();
  for (const msg of sourceMsgs) {
    sourcesByRun.set(
      msg.runId,
      extractSourceFilesFromMessages([
        { messageType: msg.messageType, structuredPayload: msg.structuredPayload ?? null },
      ]),
    );
  }

  const projectNamesById = new Map<string, string>();
  const runTitlesById = new Map<string, string>();
  const rowsByRun = new Map<string, Array<typeof generatedPatches.$inferSelect>>();
  for (const r of rows) {
    projectNamesById.set(r.patch.projectId, r.projectName);
    runTitlesById.set(r.patch.runId, r.runTitle);
    const group = rowsByRun.get(r.patch.runId) ?? [];
    group.push(r.patch);
    rowsByRun.set(r.patch.runId, group);
  }

  // Group per-run so Developer -> Tester patches in the same run validate sequentially,
  // even when displayed newest-first across runs.
  const serializedByPatchId = new Map<string, SerializedGeneratedPatch>();
  for (const [runId, runPatchRows] of rowsByRun.entries()) {
    const chronological = [...runPatchRows].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
    const serializedGroup = buildSerializedPatches({
      patchRows: chronological,
      developerOutput: devByRun.get(runId) ?? null,
      testerOutput: testerByRun.get(runId) ?? null,
      taskRolesById,
      sourceFiles: sourcesByRun.get(runId) ?? [],
      projectNamesById,
      runTitlesById,
    });
    for (const item of serializedGroup) {
      serializedByPatchId.set(item.id, item);
    }
  }

  return rows
    .map((r) => serializedByPatchId.get(r.patch.id))
    .filter((entry): entry is SerializedGeneratedPatch => Boolean(entry));
}

export async function listUserTestProposals(
  userId: string,
  limit = 25,
): Promise<{ proposals: SerializedTestProposalSummary[]; executedCount: number }> {
  const db = getDb();
  const [taskRows, countRows] = await Promise.all([
    db
      .select({
        task: agentTasks,
        projectName: projects.name,
        runTitle: agentRuns.title,
        runStatus: agentRuns.status,
      })
      .from(agentTasks)
      .innerJoin(projects, eq(agentTasks.projectId, projects.id))
      .innerJoin(agentRuns, eq(agentTasks.runId, agentRuns.id))
      .where(
        and(
          eq(agentTasks.userId, userId),
          eq(agentTasks.role, "tester"),
          eq(agentTasks.status, "completed"),
        ),
      )
      .orderBy(desc(agentTasks.createdAt))
      .limit(limit),
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(testExecutions)
      .where(eq(testExecutions.userId, userId)),
  ]);

  const proposals: SerializedTestProposalSummary[] = [];
  for (const row of taskRows) {
    const payload = row.task.outputPayload as {
      result?: TesterOutput;
      observability?: {
        model?: string;
        durationMs?: number;
        attempts?: number;
        retryCount?: number;
      };
    } | null;
    if (!payload?.result) {
      continue;
    }
    proposals.push({
      runId: row.task.runId,
      taskId: row.task.id,
      projectId: row.task.projectId,
      projectName: row.projectName,
      runTitle: row.runTitle,
      runStatus: row.runStatus,
      taskStatus: row.task.status,
      model: payload.observability?.model ?? null,
      durationMs: payload.observability?.durationMs ?? null,
      attempts: payload.observability?.attempts ?? row.task.attempt,
      retryCount: payload.observability?.retryCount ?? Math.max(0, row.task.attempt - 1),
      proposal: payload.result,
      createdAt: row.task.createdAt.toISOString(),
      completedAt: row.task.completedAt ? row.task.completedAt.toISOString() : null,
    });
  }

  return {
    proposals,
    executedCount: countRows[0]?.count ?? 0,
  };
}

/**
 * Approves or rejects a stored patch proposal in PostgreSQL with shared run-scoped advisory locks,
 * canonical row locking, post-lock revalidation, secret-scan, and optimistic conditional UPDATE
 * guards. Does NOT mutate repository files or GitHub.
 */
export async function approveOrRejectPatch(params: {
  patchId: string;
  userId: string;
  action: "approve" | "reject";
  auditContext?: AuditRequestContext;
}): Promise<SerializedGeneratedPatch | null> {
  return getDb().transaction(async (tx) => {
    // 1. Lightweight initial lookup to obtain the owning runId for this patch and user
    const [initialRow] = await tx
      .select({ runId: generatedPatches.runId })
      .from(generatedPatches)
      .where(
        and(eq(generatedPatches.id, params.patchId), eq(generatedPatches.userId, params.userId)),
      )
      .limit(1);

    if (!initialRow) {
      return null;
    }

    const lockedRunId = initialRow.runId;

    // 2-3. Acquire shared run-scoped advisory lock, then canonical FOR UPDATE row locks
    await acquireRunPatchLocks(tx, { runId: lockedRunId, userId: params.userId });

    // 4. Reload the target patch (with exact PostgreSQL updated_at::text) after acquiring locks
    const [reloaded] = await tx
      .select({
        patch: generatedPatches,
        updatedAtText: sql<string>`${generatedPatches.updatedAt}::text`,
      })
      .from(generatedPatches)
      .where(
        and(
          eq(generatedPatches.id, params.patchId),
          eq(generatedPatches.runId, lockedRunId),
          eq(generatedPatches.userId, params.userId),
        ),
      )
      .limit(1);

    const existing =
      reloaded && "patch" in reloaded
        ? reloaded.patch
        : (reloaded as typeof generatedPatches.$inferSelect | undefined);

    if (!existing) {
      return null;
    }

    const expectedUpdatedAtText =
      reloaded && "updatedAtText" in reloaded && typeof reloaded.updatedAtText === "string"
        ? reloaded.updatedAtText
        : existing.updatedAt.toISOString();

    const nextStatus = params.action === "approve" ? "approved" : "rejected";

    const loadContextForRow = async (patchRow: typeof generatedPatches.$inferSelect) => {
      const [taskRows, sourceMsgs] = await Promise.all([
        tx
          .select()
          .from(agentTasks)
          .where(
            and(
              eq(agentTasks.runId, patchRow.runId),
              eq(agentTasks.userId, params.userId),
              inArray(agentTasks.role, ["developer", "tester"]),
            ),
          )
          .limit(2),
        tx
          .select()
          .from(agentMessages)
          .where(
            and(
              eq(agentMessages.runId, patchRow.runId),
              eq(agentMessages.userId, params.userId),
              eq(agentMessages.messageType, "source_context"),
            ),
          )
          .limit(1),
      ]);

      let devOutput: DeveloperOutput | null = null;
      let testerOutput: TesterOutput | null = null;
      const taskRolesById = new Map<string, string>();

      for (const taskRow of taskRows) {
        const resultObj = (taskRow.outputPayload as { result?: unknown } | null)?.result ?? null;
        if (taskRow.id && taskRow.role) {
          taskRolesById.set(taskRow.id, taskRow.role);
        }
        if (
          taskRow.role === "developer" ||
          (!taskRow.role && resultObj && typeof resultObj === "object" && "patches" in resultObj)
        ) {
          devOutput = resultObj as DeveloperOutput;
        } else if (
          taskRow.role === "tester" ||
          (!taskRow.role &&
            resultObj &&
            typeof resultObj === "object" &&
            "proposedTestFiles" in resultObj)
        ) {
          testerOutput = resultObj as TesterOutput;
        }
      }

      const sourceFiles = extractSourceFilesFromMessages(
        sourceMsgs.map((msg) => ({
          messageType: msg.messageType,
          structuredPayload: msg.structuredPayload ?? null,
        })),
      );

      const [serialized] = buildSerializedPatches({
        patchRows: [patchRow],
        developerOutput: devOutput,
        testerOutput,
        taskRolesById,
        sourceFiles,
      });
      return serialized ?? null;
    };

    if (existing.approvalStatus === nextStatus) {
      return loadContextForRow(existing);
    }

    if (existing.approvalStatus !== "pending") {
      throw new PatchNotModifiableError(existing.id, existing.approvalStatus);
    }

    // 5. Perform all validation, SHA-256, and bundle dependency checks under the transaction locks
    if (params.action === "approve") {
      const preSerialized = await loadContextForRow(existing);
      if (
        !preSerialized ||
        !preSerialized.appliedCleanly ||
        preSerialized.validationError !== null
      ) {
        throw new PatchValidationError(
          existing.id,
          preSerialized?.validationError ?? "Patch failed strict diff or security validation.",
        );
      }
    }

    // 6. Optimistic conditional UPDATE guarding status, unified_diff, and exact PostgreSQL updated_at::text
    const now = new Date();
    const [updated] = await tx
      .update(generatedPatches)
      .set({
        approvalStatus: nextStatus,
        approvedByUserId: params.action === "approve" ? params.userId : null,
        approvedAt: params.action === "approve" ? now : null,
        updatedAt: now,
      })
      .where(
        and(
          eq(generatedPatches.id, existing.id),
          eq(generatedPatches.runId, existing.runId),
          eq(generatedPatches.userId, params.userId),
          eq(generatedPatches.approvalStatus, "pending"),
          eq(generatedPatches.unifiedDiff, existing.unifiedDiff),
          sql`${generatedPatches.updatedAt}::text = ${expectedUpdatedAtText}`,
        ),
      )
      .returning();

    if (!updated) {
      const [current] = await tx
        .select()
        .from(generatedPatches)
        .where(
          and(
            eq(generatedPatches.id, params.patchId),
            eq(generatedPatches.runId, lockedRunId),
            eq(generatedPatches.userId, params.userId),
          ),
        )
        .limit(1);

      if (!current) {
        return null;
      }
      if (current.approvalStatus === "pending") {
        throw new PatchConflictError(
          current.id,
          "Patch proposal content or revision changed concurrently after validation; reload and retry approval.",
        );
      }
      if (current.approvalStatus === nextStatus) {
        return loadContextForRow(current);
      }
      throw new PatchNotModifiableError(current.id, current.approvalStatus);
    }

    const finalSerialized = await loadContextForRow(updated);

    await recordAuditLog(tx, {
      userId: params.userId,
      projectId: existing.projectId,
      action: params.action === "approve" ? "patch.approved" : "patch.rejected",
      resourceType: "generated_patch",
      resourceId: existing.id,
      metadata: {
        runId: existing.runId,
        sourceRole: finalSerialized?.sourceRole ?? "developer",
        filePath: existing.filePath,
        approvalStatus: nextStatus,
        ...(finalSerialized?.baseSha256 ? { baseSha256: finalSerialized.baseSha256 } : {}),
        ...(finalSerialized?.proposedSha256
          ? { proposedSha256: finalSerialized.proposedSha256 }
          : {}),
      },
      context: params.auditContext,
    });

    return finalSerialized;
  });
}
