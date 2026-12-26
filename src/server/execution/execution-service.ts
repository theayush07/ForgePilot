import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { computeDiffPreview, type PatchOperation } from "@/lib/diff-utils";
import { getDockerSandboxConfig } from "@/lib/env";
import { createLogger } from "@/lib/logger";
import { detectSecretInContent } from "@/lib/source-context";
import {
  type DeveloperOutput,
  type TesterOutput,
  testerOutputSchema,
} from "@/server/agents/agent-schemas";
import { normalizeTesterOutput } from "@/server/agents/tester-agent";
import { type AuditRequestContext, recordAuditLog } from "@/server/audit";
import { getDb } from "@/server/db";
import {
  agentMessages,
  agentRuns,
  agentTasks,
  generatedPatches,
  projects,
  type SandboxExecutionTelemetry,
  type TestFailureDiagnosis,
  testExecutions,
} from "@/server/db/schema";
import { extractSourceFilesFromMessages } from "@/server/runs/engineering-service";
import {
  ALLOWED_EXECUTION_COMMANDS,
  type AllowedExecutionCommandId,
  getAllowedExecutionCommand,
  parseTestRunnerOutput,
} from "./command-allowlist";
import {
  runDockerSandbox,
  SandboxConfigurationError,
  type SandboxExecutionOptions,
  type SandboxExecutionResult,
} from "./docker-sandbox";
import {
  type DisposableWorkspace,
  prepareDisposableWorkspace,
  sha256Hex,
  type WorkspacePatchInput,
  type WorkspaceSourceInput,
  WorkspaceValidationError,
} from "./workspace-manager";

const logger = createLogger("server.execution.service");

const TEST_FILE_TARGET_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

export class ExecutionPreconditionError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code: string, statusCode: number) {
    super(message);
    this.name = "ExecutionPreconditionError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class ConcurrentExecutionError extends ExecutionPreconditionError {
  constructor(runId: string) {
    super(
      `An active test execution is already pending or running for run ${runId}.`,
      "EXECUTION_ALREADY_RUNNING",
      409,
    );
    this.name = "ConcurrentExecutionError";
  }
}

export interface ExecutionBundleReadiness {
  runId: string;
  ready: boolean;
  blockingReason: string | null;
  developerPatchCount: number;
  developerApprovedCount: number;
  testerProposedFileCount: number;
  testerApprovedCount: number;
  testerVerifiedUnchangedCount?: number;
  testerNoChangesNeeded?: boolean;
  pendingCount: number;
  rejectedCount: number;
  conflictingCount?: number;
  testTargets: string[];
}

export interface SerializedTestExecution {
  id: string;
  runId: string;
  projectId: string;
  projectName?: string;
  runTitle?: string;
  suiteType: string;
  command: string;
  commandId: AllowedExecutionCommandId | null;
  status: "pending" | "running" | "passed" | "failed" | "timed_out" | "error";
  exitCode: number | null;
  passedCount: number;
  failedCount: number;
  skippedCount: number;
  durationMs: number | null;
  outputLog: string | null;
  stdout: string | null;
  stderr: string | null;
  timedOut: boolean;
  oomKilled: boolean;
  truncated: boolean;
  containerImage: string | null;
  bundleDigest: string | null;
  approvedPatchIds: string[];
  failureSummary: string | null;
  failingSpecs: string[];
  startedAt: string | null;
  createdAt: string;
  completedAt: string | null;
}

export interface AssembledExecutionBundle {
  runId: string;
  projectId: string;
  userId: string;
  sourceFiles: WorkspaceSourceInput[];
  orderedPatches: WorkspacePatchInput[];
  approvedPatchIds: string[];
  testTargets: string[];
  readiness: ExecutionBundleReadiness;
}

function normalizeDiffKey(diff: string): string {
  return diff.replace(/\r\n/g, "\n").trimEnd();
}

function parseAllowedCommandId(value: string | null | undefined): AllowedExecutionCommandId | null {
  return value && Object.hasOwn(ALLOWED_EXECUTION_COMMANDS, value)
    ? (value as AllowedExecutionCommandId)
    : null;
}

export function serializeTestExecutionRow(
  row: typeof testExecutions.$inferSelect,
  extras?: { projectName?: string; runTitle?: string },
): SerializedTestExecution {
  const diagnosis = row.failureDiagnosis ?? null;
  const telemetry = diagnosis?.executionTelemetry;
  const timedOut = Boolean(row.timedOut || telemetry?.timedOut);
  const oomKilled = Boolean(row.oomKilled || telemetry?.oomKilled);
  const truncated = Boolean(row.truncated || telemetry?.truncated);
  const displayStatus: SerializedTestExecution["status"] =
    row.status === "timed_out"
      ? "timed_out"
      : (telemetry?.displayStatus ?? (timedOut ? "timed_out" : row.status));

  return {
    id: row.id,
    runId: row.runId,
    projectId: row.projectId,
    ...(extras?.projectName ? { projectName: extras.projectName } : {}),
    ...(extras?.runTitle ? { runTitle: extras.runTitle } : {}),
    suiteType: row.suiteType,
    command: row.command,
    commandId: parseAllowedCommandId(row.commandId) ?? telemetry?.commandId ?? null,
    status: displayStatus,
    exitCode: row.exitCode ?? null,
    passedCount: row.passedCount,
    failedCount: row.failedCount,
    skippedCount: row.skippedCount,
    durationMs: row.durationMs ?? null,
    outputLog: row.outputLog ?? null,
    stdout: row.stdoutLog ?? telemetry?.stdout ?? null,
    stderr: row.stderrLog ?? telemetry?.stderr ?? null,
    timedOut,
    oomKilled,
    truncated,
    containerImage: row.containerImage ?? telemetry?.containerImage ?? null,
    bundleDigest: row.bundleDigest ?? telemetry?.bundleDigest ?? null,
    approvedPatchIds:
      Array.isArray(row.approvedPatchIds) && row.approvedPatchIds.length > 0
        ? row.approvedPatchIds
        : (telemetry?.approvedPatchIds ?? []),
    failureSummary: diagnosis?.summary ?? null,
    failingSpecs: Array.isArray(diagnosis?.failingSpecs) ? diagnosis.failingSpecs : [],
    startedAt: row.startedAt ? row.startedAt.toISOString() : (telemetry?.startedAt ?? null),
    createdAt: row.createdAt.toISOString(),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}

/**
 * Computes complete execution bundle readiness from persisted `generated_patches` + Developer/Tester tasks,
 * NEVER silently dropping Tester changes or implicitly approving historical/partial proposals.
 */
export function evaluateBundleReadiness(params: {
  runId: string;
  expectedProjectId?: string;
  expectedUserId?: string;
  runStatus: string;
  patchRows: ReadonlyArray<typeof generatedPatches.$inferSelect>;
  developerOutput: DeveloperOutput | null;
  testerOutput: TesterOutput | null;
  taskRolesById?: Map<string, string>;
  sourceFiles: ReadonlyArray<{ path: string; content: string }>;
}): {
  readiness: ExecutionBundleReadiness;
  orderedPatches: WorkspacePatchInput[];
  approvedPatchIds: string[];
  expectedTesterProposedSha256ByPatchId: Map<string, string>;
  ownershipMismatch: boolean;
  blockingCode?: string;
} {
  const {
    runId,
    expectedProjectId,
    expectedUserId,
    runStatus,
    patchRows,
    developerOutput,
    testerOutput,
    taskRolesById,
    sourceFiles,
  } = params;

  const devPatchesMeta = developerOutput?.patches ?? [];
  const rawTesterProposed = testerOutput?.proposedTestFiles ?? [];

  let pendingCount = 0;
  let rejectedCount = 0;
  let developerApprovedCount = 0;
  let testerApprovedCount = 0;
  let ownershipMismatch = false;

  for (const row of patchRows) {
    if (
      row.runId !== runId ||
      (expectedProjectId && row.projectId && row.projectId !== expectedProjectId) ||
      (expectedUserId && row.userId && row.userId !== expectedUserId)
    ) {
      ownershipMismatch = true;
    }
    if (row.approvalStatus === "pending") pendingCount += 1;
    if (row.approvalStatus === "rejected") rejectedCount += 1;
  }

  const remainingRows = [...patchRows];
  const devRowMap = new Map<number, typeof generatedPatches.$inferSelect>();

  const rowHasExplicitRole = (
    row: typeof generatedPatches.$inferSelect,
    expectedRole: "developer" | "tester",
  ) => {
    if (!row.taskId || !taskRolesById?.has(row.taskId)) {
      return true;
    }
    return taskRolesById.get(row.taskId) === expectedRole;
  };

  // Match Developer patches strictly (exact diff preferred, filePath fallback for Developer-scoped rows)
  for (let i = 0; i < devPatchesMeta.length; i += 1) {
    const meta = devPatchesMeta[i]!;
    const idx = remainingRows.findIndex(
      (r) =>
        rowHasExplicitRole(r, "developer") &&
        r.filePath.trim().toLowerCase() === meta.filePath.trim().toLowerCase() &&
        normalizeDiffKey(r.unifiedDiff) === normalizeDiffKey(meta.unifiedDiff),
    );
    const fallbackIdx =
      idx >= 0
        ? idx
        : remainingRows.findIndex(
            (r) =>
              rowHasExplicitRole(r, "developer") &&
              r.filePath.trim().toLowerCase() === meta.filePath.trim().toLowerCase(),
          );
    if (fallbackIdx >= 0) {
      const [row] = remainingRows.splice(fallbackIdx, 1);
      if (row) {
        devRowMap.set(i, row);
      }
    }
  }

  const parsedTester = testerOutput !== null ? testerOutputSchema.safeParse(testerOutput) : null;
  const normalizedTesterFiles =
    parsedTester?.success && developerOutput
      ? normalizeTesterOutput(parsedTester.data, {
          developerOutput,
          sourceFiles,
        })
      : null;

  let testerFailureKind: "missing" | "invalid" | "hash_mismatch" | undefined;
  let testerValidationFailureReason: string | null = null;
  if (!testerOutput) {
    testerFailureKind = "missing";
  } else if (parsedTester && !parsedTester.success) {
    testerFailureKind = "invalid";
    testerValidationFailureReason =
      parsedTester.error.issues[0]?.message ?? "Tester output failed validation.";
  } else if (normalizedTesterFiles && !normalizedTesterFiles.ok) {
    testerFailureKind = /hash|sha-256|mismatch/i.test(normalizedTesterFiles.reason)
      ? "hash_mismatch"
      : "invalid";
    testerValidationFailureReason = normalizedTesterFiles.reason;
  }

  const effectiveTesterFiles =
    normalizedTesterFiles && normalizedTesterFiles.ok
      ? normalizedTesterFiles.output.proposedTestFiles
      : parsedTester?.success
        ? parsedTester.data.proposedTestFiles.map((f) => ({
            filePath: f.filePath,
            operation: (f.operation ?? "update") as "create" | "update",
            fileContent: f.fileContent,
            unifiedDiff: f.unifiedDiff ?? "",
          }))
        : rawTesterProposed.map((f) => ({
            filePath: f.filePath,
            operation: (f.operation ?? "update") as "create" | "update",
            fileContent: f.fileContent,
            unifiedDiff: f.unifiedDiff ?? "",
          }));

  const verifiedUnchangedFiles =
    normalizedTesterFiles && normalizedTesterFiles.ok
      ? normalizedTesterFiles.output.verifiedUnchangedFiles
      : parsedTester?.success
        ? (parsedTester.data.verifiedUnchangedFiles ?? [])
        : [];

  if (
    testerOutput &&
    !testerValidationFailureReason &&
    effectiveTesterFiles.length === 0 &&
    verifiedUnchangedFiles.length === 0
  ) {
    testerFailureKind = "invalid";
    testerValidationFailureReason =
      "Tester output must propose test changes or include verified unchanged test file records.";
  }

  // Cryptographically verify persisted Developer patchRows match any verifiedUnchangedFiles snapshot digest.
  let persistedUnchangedMismatchReason: string | null = null;
  if (verifiedUnchangedFiles.length > 0 && developerOutput) {
    const persistedOverlay = new Map<string, string>(
      sourceFiles.map((src) => [src.path.trim().toLowerCase(), src.content.replace(/\r\n/g, "\n")]),
    );
    let devOverlayClean = true;
    for (let i = 0; i < devPatchesMeta.length; i += 1) {
      const meta = devPatchesMeta[i]!;
      const matched = devRowMap.get(i);
      if (!matched) {
        devOverlayClean = false;
        continue;
      }
      const pKey = matched.filePath.trim().toLowerCase();
      const baseContent = meta.operation === "create" ? null : (persistedOverlay.get(pKey) ?? null);
      const preview = computeDiffPreview({
        originalContent: baseContent,
        operation: meta.operation,
        unifiedDiff: matched.unifiedDiff,
      });
      if (!preview.appliedCleanly) {
        devOverlayClean = false;
        continue;
      }
      if (meta.operation === "delete") {
        persistedOverlay.delete(pKey);
      } else {
        persistedOverlay.set(pKey, preview.proposedContent);
      }
    }

    if (devOverlayClean) {
      for (const unchanged of verifiedUnchangedFiles) {
        const uKey = unchanged.filePath.trim().toLowerCase();
        const persistedContent = persistedOverlay.get(uKey) ?? null;
        if (persistedContent === null || sha256Hex(persistedContent) !== unchanged.baseSha256) {
          persistedUnchangedMismatchReason = `Verified unchanged test file "${unchanged.filePath}" does not match persisted Developer/source snapshot digest.`;
          testerFailureKind = "hash_mismatch";
          break;
        }
      }
    }
  }

  const testerMatchedRows: Array<{
    filePath: string;
    operation: PatchOperation;
    unifiedDiff: string;
    expectedProposedSha256?: string;
    row: typeof generatedPatches.$inferSelect | null;
  }> = [];

  if (effectiveTesterFiles.length > 0) {
    for (const tf of effectiveTesterFiles) {
      const rowIdx = remainingRows.findIndex(
        (r) =>
          rowHasExplicitRole(r, "tester") &&
          r.filePath.trim().toLowerCase() === tf.filePath.trim().toLowerCase() &&
          tf.unifiedDiff.length > 0 &&
          normalizeDiffKey(r.unifiedDiff) === normalizeDiffKey(tf.unifiedDiff),
      );
      if (rowIdx >= 0) {
        const [matched] = remainingRows.splice(rowIdx, 1);
        if (matched?.approvalStatus === "approved") {
          testerApprovedCount += 1;
        }
        testerMatchedRows.push({
          filePath: tf.filePath,
          operation: tf.operation ?? "update",
          unifiedDiff: tf.unifiedDiff,
          ...(typeof tf.fileContent === "string"
            ? { expectedProposedSha256: sha256Hex(tf.fileContent) }
            : {}),
          row: matched ?? null,
        });
      } else {
        testerMatchedRows.push({
          filePath: tf.filePath,
          operation: tf.operation ?? "update",
          unifiedDiff: tf.unifiedDiff,
          ...(typeof tf.fileContent === "string"
            ? { expectedProposedSha256: sha256Hex(tf.fileContent) }
            : {}),
          row: null,
        });
      }
    }
  }

  for (const devRow of devRowMap.values()) {
    if (devRow.approvalStatus === "approved") {
      developerApprovedCount += 1;
    }
  }

  const conflictingRows = developerOutput ? remainingRows : [];
  if (!developerOutput) {
    for (const row of remainingRows) {
      if (row.approvalStatus === "approved") {
        developerApprovedCount += 1;
      }
    }
  }

  const orderedPatches: WorkspacePatchInput[] = [];
  const approvedPatchIds: string[] = [];
  const expectedTesterProposedSha256ByPatchId = new Map<string, string>();
  const testTargetSet = new Set<string>();

  for (let i = 0; i < devPatchesMeta.length; i += 1) {
    const meta = devPatchesMeta[i]!;
    const matched = devRowMap.get(i);
    if (matched) {
      orderedPatches.push({
        id: matched.id,
        filePath: matched.filePath,
        operation: meta.operation,
        unifiedDiff: matched.unifiedDiff,
      });
      if (matched.approvalStatus === "approved") {
        approvedPatchIds.push(matched.id);
      }
      if (TEST_FILE_TARGET_RE.test(matched.filePath)) {
        testTargetSet.add(matched.filePath);
      }
    }
  }

  for (const item of testerMatchedRows) {
    if (item.row) {
      orderedPatches.push({
        id: item.row.id,
        filePath: item.row.filePath,
        operation: item.operation,
        unifiedDiff: item.row.unifiedDiff,
        ...(item.expectedProposedSha256
          ? { expectedProposedSha256: item.expectedProposedSha256 }
          : {}),
      });
      if (item.expectedProposedSha256) {
        expectedTesterProposedSha256ByPatchId.set(item.row.id, item.expectedProposedSha256);
      }
      if (item.row.approvalStatus === "approved") {
        approvedPatchIds.push(item.row.id);
      }
    }
    if (TEST_FILE_TARGET_RE.test(item.filePath)) {
      testTargetSet.add(item.filePath);
    }
  }

  for (const unchanged of verifiedUnchangedFiles) {
    if (TEST_FILE_TARGET_RE.test(unchanged.filePath)) {
      testTargetSet.add(unchanged.filePath);
    }
  }

  for (const src of sourceFiles) {
    if (TEST_FILE_TARGET_RE.test(src.path)) {
      testTargetSet.add(src.path);
    }
  }

  const testTargets = Array.from(testTargetSet).sort();
  const missingDevRows = developerOutput !== null && devRowMap.size < devPatchesMeta.length;
  const conflictingCount = conflictingRows.length + (missingDevRows ? 1 : 0);

  let blockingReason: string | null = null;
  let blockingCode: string | undefined;
  if (ownershipMismatch) {
    blockingReason =
      "Execution blocked: bundle contains patch record from a different run, project, or owner.";
    blockingCode = "BUNDLE_OWNERSHIP_MISMATCH";
  } else if (runStatus !== "completed") {
    blockingReason = `Run must complete before sandbox execution (current status: "${runStatus}").`;
    blockingCode = "EXECUTION_PRECONDITION_FAILED";
  } else if (patchRows.length === 0 && effectiveTesterFiles.length === 0) {
    blockingReason = "Run has no persisted patches to execute.";
    blockingCode = "EXECUTION_PRECONDITION_FAILED";
  } else if (!developerOutput && patchRows.length > 0) {
    blockingReason = "Execution blocked: Developer task metadata is missing for persisted patches.";
    blockingCode = "EXECUTION_PRECONDITION_FAILED";
  } else if (conflictingRows.length > 0) {
    blockingReason = `Execution blocked: ${conflictingRows.length} conflicting, modified, or orphaned patch record(s) exist in bundle.`;
    blockingCode = "CONFLICTING_PATCH_IN_BUNDLE";
  } else if (missingDevRows) {
    blockingReason =
      "Execution blocked: persisted Developer patch rows do not account for all Developer proposals.";
    blockingCode = "CONFLICTING_PATCH_IN_BUNDLE";
  } else if (!testerOutput) {
    blockingReason = "Execution blocked: Tester verification output is missing for this run.";
    blockingCode = "TESTER_OUTPUT_MISSING";
  } else if (testerValidationFailureReason !== null) {
    blockingReason = `Tester output verification failed: ${testerValidationFailureReason}`;
    blockingCode =
      testerFailureKind === "hash_mismatch" ? "PROPOSED_HASH_MISMATCH" : "INVALID_TESTER_OUTPUT";
  } else if (persistedUnchangedMismatchReason !== null) {
    blockingReason = `Execution blocked: ${persistedUnchangedMismatchReason}`;
    blockingCode = "PROPOSED_HASH_MISMATCH";
  } else if (rejectedCount > 0) {
    blockingReason = `Execution blocked: ${rejectedCount} patch(es) were rejected by human review.`;
    blockingCode = "REJECTED_PATCH_IN_BUNDLE";
  } else if (pendingCount > 0) {
    blockingReason = `Execution blocked: ${pendingCount} patch(es) are still pending human approval.`;
    blockingCode = "PATCH_APPROVAL_REQUIRED";
  } else if (patchRows.some((p) => p.approvalStatus !== "approved")) {
    blockingReason = 'Execution blocked: all patches must have status "approved".';
    blockingCode = "PATCH_APPROVAL_REQUIRED";
  } else if (effectiveTesterFiles.length > 0 && testerApprovedCount < effectiveTesterFiles.length) {
    const missingFiles = testerMatchedRows
      .filter((t) => !t.row || t.row.approvalStatus !== "approved")
      .map((t) => t.filePath)
      .join(", ");
    blockingReason = `Complete Developer + Tester bundle approval is required: Tester test changes (${missingFiles}) exist without matching approved records in generated_patches.`;
    blockingCode = "BUNDLE_APPROVAL_INCOMPLETE";
  } else if (testTargets.length === 0) {
    blockingReason = "No validated test file targets exist inside this approved patch bundle.";
    blockingCode = "EXECUTION_PRECONDITION_FAILED";
  }

  const testerNoChangesNeeded =
    testerFailureKind === undefined &&
    effectiveTesterFiles.length === 0 &&
    verifiedUnchangedFiles.length > 0;

  const readiness: ExecutionBundleReadiness = {
    runId,
    ready: blockingReason === null,
    blockingReason,
    developerPatchCount: devPatchesMeta.length || patchRows.length,
    developerApprovedCount,
    testerProposedFileCount: effectiveTesterFiles.length,
    testerApprovedCount,
    ...(verifiedUnchangedFiles.length > 0
      ? { testerVerifiedUnchangedCount: verifiedUnchangedFiles.length }
      : {}),
    ...(testerNoChangesNeeded ? { testerNoChangesNeeded: true } : {}),
    pendingCount,
    rejectedCount,
    ...(conflictingCount > 0 ? { conflictingCount } : {}),
    testTargets,
  };

  return {
    readiness,
    orderedPatches,
    approvedPatchIds,
    expectedTesterProposedSha256ByPatchId,
    ownershipMismatch,
    ...(blockingCode ? { blockingCode } : {}),
  };
}

/**
 * Loads owned run data and validates that the full Developer + Tester execution bundle is
 * completely human-approved and free of stale/malformed diffs or secrets.
 */
export async function assembleVerifiedExecutionBundle(
  userId: string,
  runId: string,
): Promise<AssembledExecutionBundle> {
  const db = getDb();
  const [runRow] = await db
    .select({
      run: agentRuns,
      projectOwnerId: projects.userId,
    })
    .from(agentRuns)
    .innerJoin(projects, eq(agentRuns.projectId, projects.id))
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
    .limit(1);

  if (!runRow || runRow.projectOwnerId !== userId) {
    throw new ExecutionPreconditionError("Run not found.", "RUN_NOT_FOUND", 404);
  }

  const [taskRows, messageRows, patchRows] = await Promise.all([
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
  ]);

  const sourceFilesRaw = extractSourceFilesFromMessages(
    messageRows.map((msg) => ({
      messageType: msg.messageType,
      structuredPayload: msg.structuredPayload ?? null,
    })),
  );
  const sourceFiles: WorkspaceSourceInput[] = sourceFilesRaw.map((f) => ({
    path: f.path,
    content: f.content,
    expectedBaseSha256: sha256Hex(f.content),
  }));

  const devTask = taskRows.find((t) => t.role === "developer");
  const testerTask = taskRows.find((t) => t.role === "tester");
  const taskRolesById = new Map(taskRows.map((t) => [t.id, t.role]));
  const developerOutput =
    (devTask?.outputPayload as { result?: DeveloperOutput } | null)?.result ?? null;
  const testerOutput =
    (testerTask?.outputPayload as { result?: TesterOutput } | null)?.result ?? null;

  const {
    readiness,
    orderedPatches,
    approvedPatchIds,
    expectedTesterProposedSha256ByPatchId,
    ownershipMismatch,
    blockingCode,
  } = evaluateBundleReadiness({
    runId,
    expectedProjectId: runRow.run.projectId,
    expectedUserId: userId,
    runStatus: runRow.run.status,
    patchRows,
    developerOutput,
    testerOutput,
    taskRolesById,
    sourceFiles,
  });

  if (!readiness.ready) {
    const code =
      blockingCode ??
      (ownershipMismatch
        ? "BUNDLE_OWNERSHIP_MISMATCH"
        : (readiness.conflictingCount ?? 0) > 0
          ? "CONFLICTING_PATCH_IN_BUNDLE"
          : readiness.rejectedCount > 0
            ? "REJECTED_PATCH_IN_BUNDLE"
            : readiness.pendingCount > 0
              ? "PATCH_APPROVAL_REQUIRED"
              : readiness.testerProposedFileCount > readiness.testerApprovedCount ||
                  readiness.developerPatchCount > readiness.developerApprovedCount
                ? "BUNDLE_APPROVAL_INCOMPLETE"
                : "EXECUTION_PRECONDITION_FAILED");
    const statusCode =
      code === "EXECUTION_PRECONDITION_FAILED" && readiness.testTargets.length === 0 ? 422 : 409;
    throw new ExecutionPreconditionError(readiness.blockingReason!, code, statusCode);
  }

  // Verify sequential diff previews and SHA-256 digests in-memory before claiming an execution row
  const overlay = new Map<string, string>(
    sourceFiles.map((f) => [f.path.trim().toLowerCase(), f.content]),
  );
  const verifiedPatches: WorkspacePatchInput[] = [];
  for (const patch of orderedPatches) {
    const key = patch.filePath.trim().toLowerCase();
    const baseContent = patch.operation === "create" ? null : (overlay.get(key) ?? null);
    if (patch.operation === "create" && overlay.has(key)) {
      throw new ExecutionPreconditionError(
        `Conflicting create patch "${patch.id}" (${patch.filePath}): file already exists in snapshot.`,
        "CONFLICTING_PATCH_IN_BUNDLE",
        409,
      );
    }
    if (patch.operation !== "create" && baseContent === null) {
      throw new ExecutionPreconditionError(
        `Stale patch "${patch.id}" (${patch.filePath}): missing baseline source snapshot.`,
        "STALE_SOURCE_SNAPSHOT",
        409,
      );
    }

    const expectedBaseSha256 = baseContent !== null ? sha256Hex(baseContent) : undefined;
    const preview = computeDiffPreview({
      originalContent: baseContent,
      operation: patch.operation,
      unifiedDiff: patch.unifiedDiff,
    });
    if (!preview.appliedCleanly) {
      throw new ExecutionPreconditionError(
        `Malformed or stale patch "${patch.id}" (${patch.filePath}): ${preview.rejectionReason ?? "hunk mismatch"}.`,
        "STALE_OR_MALFORMED_PATCH",
        422,
      );
    }

    const proposedSecret = detectSecretInContent(preview.proposedContent);
    if (proposedSecret) {
      throw new ExecutionPreconditionError(
        `Patch "${patch.id}" (${patch.filePath}) contains potential ${proposedSecret}.`,
        "SECRET_DETECTED_IN_PATCH",
        422,
      );
    }

    const expectedProposedSha256 =
      patch.operation === "delete" ? undefined : sha256Hex(preview.proposedContent);
    const testerTargetDigest = expectedTesterProposedSha256ByPatchId.get(patch.id);
    if (testerTargetDigest && expectedProposedSha256 !== testerTargetDigest) {
      throw new ExecutionPreconditionError(
        `Modified or stale Tester patch "${patch.id}" (${patch.filePath}): proposed content digest mismatch.`,
        "PROPOSED_HASH_MISMATCH",
        409,
      );
    }

    if (patch.operation === "delete") {
      overlay.delete(key);
    } else {
      overlay.set(key, preview.proposedContent);
    }

    verifiedPatches.push({
      ...patch,
      ...(expectedBaseSha256 ? { expectedBaseSha256 } : {}),
      ...(expectedProposedSha256 ? { expectedProposedSha256 } : {}),
    });
  }

  return {
    runId,
    projectId: runRow.run.projectId,
    userId,
    sourceFiles,
    orderedPatches: verifiedPatches,
    approvedPatchIds,
    testTargets: readiness.testTargets,
    readiness,
  };
}

export async function listUserTestExecutions(
  userId: string,
  limit = 25,
): Promise<SerializedTestExecution[]> {
  const db = getDb();
  const rows = await db
    .select({
      exec: testExecutions,
      projectName: projects.name,
      runTitle: agentRuns.title,
    })
    .from(testExecutions)
    .innerJoin(projects, eq(testExecutions.projectId, projects.id))
    .innerJoin(agentRuns, eq(testExecutions.runId, agentRuns.id))
    .where(eq(testExecutions.userId, userId))
    .orderBy(desc(testExecutions.createdAt))
    .limit(limit);

  return rows.map((row) =>
    serializeTestExecutionRow(row.exec, {
      projectName: row.projectName,
      runTitle: row.runTitle,
    }),
  );
}

/**
 * Computes approval readiness summaries across a set of completed Tester runs (read-only UI helper).
 */
export async function listBundleReadinessByRun(
  userId: string,
  runIds: ReadonlyArray<string>,
): Promise<Map<string, ExecutionBundleReadiness>> {
  const result = new Map<string, ExecutionBundleReadiness>();
  if (runIds.length === 0) {
    return result;
  }

  const db = getDb();
  const [runs, tasks, patches, sourceMsgs] = await Promise.all([
    db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.userId, userId), inArray(agentRuns.id, [...runIds]))),
    db
      .select()
      .from(agentTasks)
      .where(and(eq(agentTasks.userId, userId), inArray(agentTasks.runId, [...runIds]))),
    db
      .select()
      .from(generatedPatches)
      .where(and(eq(generatedPatches.userId, userId), inArray(generatedPatches.runId, [...runIds])))
      .orderBy(asc(generatedPatches.createdAt)),
    db
      .select()
      .from(agentMessages)
      .where(
        and(
          eq(agentMessages.userId, userId),
          eq(agentMessages.messageType, "source_context"),
          inArray(agentMessages.runId, [...runIds]),
        ),
      ),
  ]);

  for (const run of runs) {
    const runPatches = patches.filter((p) => p.runId === run.id);
    const runTasks = tasks.filter((t) => t.runId === run.id);
    const taskRolesById = new Map(runTasks.map((t) => [t.id, t.role]));
    const devTask = runTasks.find((t) => t.role === "developer");
    const testerTask = runTasks.find((t) => t.role === "tester");
    const runSourceMsgs = sourceMsgs.filter((m) => m.runId === run.id);

    const developerOutput =
      (devTask?.outputPayload as { result?: DeveloperOutput } | null)?.result ?? null;
    const testerOutput =
      (testerTask?.outputPayload as { result?: TesterOutput } | null)?.result ?? null;
    const sourceFiles = extractSourceFilesFromMessages(
      runSourceMsgs.map((m) => ({
        messageType: m.messageType,
        structuredPayload: m.structuredPayload ?? null,
      })),
    );

    const { readiness } = evaluateBundleReadiness({
      runId: run.id,
      expectedProjectId: run.projectId,
      expectedUserId: userId,
      runStatus: run.status,
      patchRows: runPatches,
      developerOutput,
      testerOutput,
      taskRolesById,
      sourceFiles,
    });
    result.set(run.id, readiness);
  }

  return result;
}

/**
 * Atomically claims an isolated test execution slot for an approved Developer+Tester bundle,
 * prepares a disposable workspace, executes ONLY allowlisted commands inside a locked-down
 * Docker container, and persists real execution results in `test_executions`.
 */
export async function executeApprovedRunTests(
  params: {
    runId: string;
    userId: string;
    commandId: AllowedExecutionCommandId;
    auditContext?: AuditRequestContext;
  },
  deps?: {
    prepareWorkspaceFn?: typeof prepareDisposableWorkspace;
    runSandboxFn?: (opts: SandboxExecutionOptions) => Promise<SandboxExecutionResult>;
    inspectImageAvailability?: boolean;
  },
): Promise<SerializedTestExecution> {
  const commandSpec = getAllowedExecutionCommand(params.commandId);
  const sandboxConfig = getDockerSandboxConfig();

  // Fail closed on vitest execution if verified Linux dependency volume isn't provisioned
  if (
    commandSpec.requiresVitestDepsVolume &&
    !sandboxConfig.vitestDepsVolume &&
    !deps?.runSandboxFn
  ) {
    throw new ExecutionPreconditionError(
      "Vitest execution requires a pre-built ARM64 Linux dependency volume (DOCKER_VITEST_DEPS_VOLUME). Host macOS node_modules cannot be executed safely inside network-isolated Linux containers.",
      "VITEST_LINUX_DEPS_NOT_CONFIGURED",
      503,
    );
  }

  const bundle = await assembleVerifiedExecutionBundle(params.userId, params.runId);
  const containerArgs = commandSpec.buildContainerArgs(bundle.testTargets);

  const prepareWorkspace = deps?.prepareWorkspaceFn ?? prepareDisposableWorkspace;
  const runSandbox = deps?.runSandboxFn ?? runDockerSandbox;

  const startedAtIso = new Date().toISOString();
  const db = getDb();

  // 1. Atomically claim active execution slot before spawning container
  const claimedRow = await db.transaction(async (tx) => {
    const txMaybeRaw = tx as unknown as { execute?: (q: unknown) => Promise<unknown> };
    if (typeof txMaybeRaw.execute === "function") {
      await txMaybeRaw.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${params.runId}))`);
    }

    const active = await tx
      .select({ id: testExecutions.id, status: testExecutions.status })
      .from(testExecutions)
      .where(
        and(
          eq(testExecutions.runId, params.runId),
          eq(testExecutions.userId, params.userId),
          inArray(testExecutions.status, ["pending", "running"]),
        ),
      )
      .limit(1);

    if (active.length > 0) {
      throw new ConcurrentExecutionError(params.runId);
    }

    const initialDiagnosis: TestFailureDiagnosis = {
      summary: `Claimed isolated sandbox execution (${commandSpec.displayCommand}).`,
      failingSpecs: [],
      executionTelemetry: {
        commandId: commandSpec.id,
        displayStatus: "running",
        containerImage: sandboxConfig.image,
        bundleDigest: "pending",
        approvedPatchIds: bundle.approvedPatchIds,
        approvedFileCount: bundle.orderedPatches.length,
        timedOut: false,
        oomKilled: false,
        truncated: false,
        stdout: "",
        stderr: "",
        startedAt: startedAtIso,
        errorCode: null,
      },
    };

    const [inserted] = await tx
      .insert(testExecutions)
      .values({
        runId: bundle.runId,
        projectId: bundle.projectId,
        userId: bundle.userId,
        suiteType: commandSpec.suiteType,
        command: commandSpec.displayCommand,
        commandId: commandSpec.id,
        containerImage: sandboxConfig.image,
        bundleDigest: null,
        approvedPatchIds: bundle.approvedPatchIds,
        status: "running",
        passedCount: 0,
        failedCount: 0,
        skippedCount: 0,
        timedOut: false,
        oomKilled: false,
        truncated: false,
        startedAt: new Date(startedAtIso),
        failureDiagnosis: initialDiagnosis,
      })
      .returning();

    if (!inserted) {
      throw new Error("Failed to claim test execution record.");
    }

    await recordAuditLog(tx, {
      userId: bundle.userId,
      projectId: bundle.projectId,
      action: "test_execution.started",
      resourceType: "test_execution",
      resourceId: inserted.id,
      metadata: {
        runId: bundle.runId,
        commandId: commandSpec.id,
        approvedPatchIds: bundle.approvedPatchIds,
      },
      context: params.auditContext,
    });

    return inserted;
  });

  // 2. Prepare disposable workspace & run container outside DB transaction
  let workspace: DisposableWorkspace | null = null;
  try {
    workspace = await prepareWorkspace({
      sourceFiles: bundle.sourceFiles,
      patches: bundle.orderedPatches,
    });

    const sandboxResult = await runSandbox({
      workspacePath: workspace.workspacePath,
      image: sandboxConfig.image,
      nonRootUser: sandboxConfig.nonRootUser,
      commandArgs: containerArgs,
      vitestDepsVolume: commandSpec.requiresVitestDepsVolume
        ? sandboxConfig.vitestDepsVolume
        : undefined,
      memoryMb: sandboxConfig.memoryMb,
      cpus: sandboxConfig.cpus,
      pidsLimit: sandboxConfig.pidsLimit,
      timeoutMs: sandboxConfig.timeoutMs,
      inspectImageAvailability: deps?.inspectImageAvailability ?? deps?.runSandboxFn === undefined,
    });

    const counts = parseTestRunnerOutput(commandSpec.id, sandboxResult.stdout);
    // Zero trust: only exitCode === 0 without timeout/OOM/process error is considered passed
    const verifiedPassed =
      sandboxResult.status === "passed" &&
      sandboxResult.exitCode === 0 &&
      !sandboxResult.timedOut &&
      !sandboxResult.oomKilled &&
      counts.failedCount === 0;

    const finalDisplayStatus: SerializedTestExecution["status"] = sandboxResult.timedOut
      ? "timed_out"
      : verifiedPassed
        ? "passed"
        : sandboxResult.status === "error"
          ? "error"
          : "failed";

    const dbStatus: "passed" | "failed" | "timed_out" | "error" = finalDisplayStatus;

    const telemetry: SandboxExecutionTelemetry = {
      commandId: commandSpec.id,
      displayStatus: finalDisplayStatus,
      containerImage: sandboxResult.image,
      bundleDigest: workspace.manifest.bundleDigest,
      approvedPatchIds: bundle.approvedPatchIds,
      approvedFileCount: workspace.manifest.appliedPatchCount,
      timedOut: sandboxResult.timedOut,
      oomKilled: sandboxResult.oomKilled,
      truncated: sandboxResult.truncated,
      stdout: sandboxResult.stdout,
      stderr: sandboxResult.stderr,
      startedAt: sandboxResult.startedAt.toISOString(),
      errorCode: sandboxResult.processError ? "DOCKER_PROCESS_ERROR" : null,
    };

    const diagnosis: TestFailureDiagnosis = {
      summary: sandboxResult.timedOut
        ? `Container execution timed out after ${sandboxConfig.timeoutMs}ms.`
        : sandboxResult.oomKilled
          ? "Container execution was terminated by the Linux OOM killer (512MB limit)."
          : verifiedPassed
            ? `Sandbox execution passed (${counts.passedCount} passed, ${counts.skippedCount} skipped).`
            : `Sandbox execution exited with code ${sandboxResult.exitCode ?? "null"} (${counts.failedCount} failed).`,
      failingSpecs: counts.failingSpecs,
      executionTelemetry: telemetry,
    };

    const [updated] = await db
      .update(testExecutions)
      .set({
        status: dbStatus,
        exitCode: sandboxResult.exitCode,
        passedCount: counts.passedCount,
        failedCount: counts.failedCount,
        skippedCount: counts.skippedCount,
        durationMs: sandboxResult.durationMs,
        outputLog: sandboxResult.combinedOutput,
        commandId: commandSpec.id,
        containerImage: sandboxResult.image,
        bundleDigest: workspace.manifest.bundleDigest,
        approvedPatchIds: bundle.approvedPatchIds,
        stdoutLog: sandboxResult.stdout,
        stderrLog: sandboxResult.stderr,
        timedOut: sandboxResult.timedOut,
        oomKilled: sandboxResult.oomKilled,
        truncated: sandboxResult.truncated,
        startedAt: sandboxResult.startedAt,
        failureDiagnosis: diagnosis,
        completedAt: sandboxResult.completedAt,
      })
      .where(and(eq(testExecutions.id, claimedRow.id), eq(testExecutions.userId, bundle.userId)))
      .returning();

    const finalRow = updated ?? claimedRow;

    await recordAuditLog(db, {
      userId: bundle.userId,
      projectId: bundle.projectId,
      action:
        finalDisplayStatus === "passed"
          ? "test_execution.passed"
          : finalDisplayStatus === "timed_out"
            ? "test_execution.timed_out"
            : "test_execution.failed",
      resourceType: "test_execution",
      resourceId: claimedRow.id,
      metadata: {
        runId: bundle.runId,
        commandId: commandSpec.id,
        status: finalDisplayStatus,
        exitCode: sandboxResult.exitCode,
        durationMs: sandboxResult.durationMs,
        passedCount: counts.passedCount,
        failedCount: counts.failedCount,
        bundleDigest: workspace.manifest.bundleDigest,
        timedOut: sandboxResult.timedOut,
        oomKilled: sandboxResult.oomKilled,
        truncated: sandboxResult.truncated,
      },
      context: params.auditContext,
    });

    logger.info("Isolated Docker test execution completed", {
      executionId: claimedRow.id,
      runId: bundle.runId,
      status: finalDisplayStatus,
      exitCode: sandboxResult.exitCode,
      durationMs: sandboxResult.durationMs,
    });

    return serializeTestExecutionRow(finalRow);
  } catch (error) {
    const completedAt = new Date();
    const message =
      error instanceof Error ? error.message : "Sandbox execution failed unexpectedly.";
    const code =
      error instanceof SandboxConfigurationError || error instanceof WorkspaceValidationError
        ? error.code
        : "SANDBOX_EXECUTION_ERROR";

    const errorDiagnosis: TestFailureDiagnosis = {
      summary: message,
      failingSpecs: [],
      executionTelemetry: {
        commandId: commandSpec.id,
        displayStatus: "error",
        containerImage: sandboxConfig.image,
        bundleDigest: workspace?.manifest.bundleDigest ?? sha256Hex(bundle.runId),
        approvedPatchIds: bundle.approvedPatchIds,
        approvedFileCount: bundle.orderedPatches.length,
        timedOut: false,
        oomKilled: false,
        truncated: false,
        stdout: "",
        stderr: message,
        startedAt: startedAtIso,
        errorCode: code,
      },
    };

    await db
      .update(testExecutions)
      .set({
        status: "error",
        exitCode: null,
        durationMs: Math.max(1, completedAt.getTime() - new Date(startedAtIso).getTime()),
        outputLog: message,
        commandId: commandSpec.id,
        containerImage: sandboxConfig.image,
        bundleDigest: workspace?.manifest.bundleDigest ?? null,
        approvedPatchIds: bundle.approvedPatchIds,
        stdoutLog: "",
        stderrLog: message,
        timedOut: false,
        oomKilled: false,
        truncated: false,
        startedAt: new Date(startedAtIso),
        failureDiagnosis: errorDiagnosis,
        completedAt,
      })
      .where(and(eq(testExecutions.id, claimedRow.id), eq(testExecutions.userId, bundle.userId)));

    await recordAuditLog(db, {
      userId: bundle.userId,
      projectId: bundle.projectId,
      action: "test_execution.errored",
      resourceType: "test_execution",
      resourceId: claimedRow.id,
      metadata: {
        runId: bundle.runId,
        commandId: commandSpec.id,
        errorCode: code,
      },
      context: params.auditContext,
    });

    throw error;
  } finally {
    if (workspace) {
      await workspace.cleanup();
    }
  }
}
