import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { computeDiffPreview, type PatchOperation } from "@/lib/diff-utils";
import { createLogger, redactSensitiveString } from "@/lib/logger";
import {
  detectSecretInContent,
  validateSafeRepoRelativePath,
  validateSourceFileContent,
} from "@/lib/source-context";
import type { DeveloperOutput, TesterOutput } from "@/server/agents/agent-schemas";
import { type AuditRequestContext, recordAuditLog } from "@/server/audit";
import { getDb } from "@/server/db";
import {
  agentMessages,
  agentRuns,
  agentTasks,
  connectedRepositories,
  generatedPatches,
} from "@/server/db/schema";
import { evaluateBundleReadiness } from "@/server/execution/execution-service";
import { sha256Hex } from "@/server/execution/workspace-manager";
import { GitHubAuthError } from "@/server/github/auth-service";
import {
  GitHubApiError,
  type GitHubCreateTreeEntryInput,
  type GitHubRestClient,
} from "@/server/github/client";
import {
  getProjectConnectedRepository,
  githubBranchSchema,
  type GitHubRepoServiceDeps,
  GitHubRepoServiceError,
  resolveClientForUser,
  serializeConnectedRepository,
} from "@/server/github/repo-service";
import { getUserProjectById } from "@/server/projects/service";
import {
  acquireRunPatchLocks,
  extractRepositoryContextFromMessages,
  extractSourceFilesFromMessages,
} from "@/server/runs/engineering-service";
import type {
  GitHubPublicationRecord,
  GitHubPublishOverview,
  GitHubPublishStep,
  PublishedChangedFile,
  SanitizedConnectedRepository,
} from "@/types/platform";

const logger = createLogger("server.github.publish");

export const GITHUB_PUBLISH_MESSAGE_TYPE = "github_publish";

export type GitHubPublishErrorCode =
  | "GITHUB_PUBLISH_CONFIRMATION_REQUIRED"
  | "RUN_NOT_FOUND"
  | "RUN_NOT_COMPLETED"
  | "PROJECT_REPOSITORY_NOT_LINKED"
  | "GITHUB_REPOSITORY_MISMATCH"
  | "MISSING_PINNED_COMMIT"
  | "NO_PATCHES_TO_PUBLISH"
  | "PATCH_REJECTED"
  | "PATCH_NOT_APPROVED"
  | "PATCH_OWNERSHIP_MISMATCH"
  | "PATCH_VALIDATION_FAILED"
  | "UNSAFE_PATCH_PATH"
  | "SECRET_DETECTED"
  | "GITHUB_STALE_BASE_SHA"
  | "GITHUB_REMOTE_CONFLICT"
  | "GITHUB_BRANCH_CONFLICT"
  | "GITHUB_BRANCH_DELETED"
  | "GITHUB_CONCURRENT_BRANCH_UPDATE"
  | "GITHUB_PUBLISH_IN_PROGRESS"
  | "GITHUB_PERMISSION_DENIED"
  | "GITHUB_PROVENANCE_MISMATCH";

export class GitHubPublishError extends Error {
  readonly code: GitHubPublishErrorCode;
  readonly statusCode: number;

  constructor(code: GitHubPublishErrorCode, message: string, statusCode = 409) {
    super(redactSensitiveString(message));
    this.name = "GitHubPublishError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const publishRunRequestSchema = z.object({
  confirmPublish: z.literal(true, {
    error:
      "Explicit human confirmation (confirmPublish: true) is required before publishing to GitHub.",
  }),
  repositoryId: z.string().uuid("Invalid repository ID.").optional(),
  baseBranch: githubBranchSchema.optional(),
  expectedBaseCommitSha: z
    .string()
    .trim()
    .regex(
      /^[a-f0-9]{40,64}$/i,
      "Expected base commit SHA must be 40-to-64 hexadecimal characters.",
    )
    .optional(),
});

const persistedChangedFileSchema = z.object({
  path: z.string().min(1),
  operation: z.enum(["create", "update", "delete"]),
  blobSha: z.string().min(1).nullable(),
});

const persistedPublicationSchema = z.object({
  publishId: z.string().min(1),
  runId: z.string().min(1),
  projectId: z.string().min(1),
  status: z.enum(["publishing", "published", "failed"]),
  provider: z.literal("github"),
  repositoryId: z.string().min(1),
  repositoryFullName: z.string().min(1),
  baseBranch: z.string().min(1),
  pinnedBaseCommitSha: z.string().min(1),
  remoteBaseHeadSha: z.string().nullable(),
  featureBranch: z.string().min(1),
  branchCreated: z.boolean(),
  approvedPatchIds: z.array(z.string()),
  bundleDigest: z.string().min(1),
  changedFiles: z.array(persistedChangedFileSchema),
  createdTreeSha: z.string().nullable(),
  createdCommitSha: z.string().nullable(),
  commitUrl: z.string().nullable(),
  branchUrl: z.string().nullable(),
  lastCompletedStep: z.enum([
    "validated",
    "branch_verified_or_created",
    "blobs_created",
    "tree_created",
    "commit_created",
    "ref_updated",
    "completed",
  ]),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  startedAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().nullable(),
});

export function buildFeatureBranchName(runId: string): string {
  const safeId = z.string().uuid("Invalid run ID for feature branch name.").parse(runId);
  return `forgepilot/run-${safeId}`;
}

export function extractLatestPublicationFromMessages(
  messages: ReadonlyArray<{
    messageType: string;
    structuredPayload: Record<string, unknown> | null;
  }>,
): GitHubPublicationRecord | null {
  let latest: GitHubPublicationRecord | null = null;
  for (const msg of messages) {
    if (msg.messageType !== GITHUB_PUBLISH_MESSAGE_TYPE || !msg.structuredPayload) {
      continue;
    }
    const parsed = persistedPublicationSchema.safeParse(msg.structuredPayload);
    if (parsed.success) {
      latest = parsed.data;
    }
  }
  return latest;
}

interface NetPublishFileChange {
  path: string;
  operation: PatchOperation;
  proposedContent: string | null;
  contentSha256: string | null;
}

interface ReconstructedPublishPlan {
  approvedPatchIds: string[];
  bundleDigest: string;
  initialOperations: Map<string, { path: string; operation: PatchOperation }>;
  netChanges: NetPublishFileChange[];
}

function reconstructPublishPlan(params: {
  runId: string;
  projectId: string;
  userId: string;
  runStatus: string;
  baseBranch: string;
  pinnedBaseCommitSha: string;
  patchRows: ReadonlyArray<typeof generatedPatches.$inferSelect>;
  developerOutput: DeveloperOutput | null;
  testerOutput: TesterOutput | null;
  taskRolesById: Map<string, string>;
  sourceFiles: ReadonlyArray<{ path: string; content: string }>;
}): ReconstructedPublishPlan {
  const {
    runId,
    projectId,
    userId,
    runStatus,
    baseBranch,
    pinnedBaseCommitSha,
    patchRows,
    developerOutput,
    testerOutput,
    taskRolesById,
    sourceFiles,
  } = params;

  if (patchRows.length === 0) {
    throw new GitHubPublishError(
      "NO_PATCHES_TO_PUBLISH",
      "Run has no persisted patch proposals to publish.",
      409,
    );
  }

  for (const row of patchRows) {
    if (row.runId !== runId || row.projectId !== projectId || row.userId !== userId) {
      throw new GitHubPublishError(
        "PATCH_OWNERSHIP_MISMATCH",
        "Cannot publish patches outside the authenticated user's project run.",
        409,
      );
    }
    if (row.approvalStatus === "rejected") {
      throw new GitHubPublishError(
        "PATCH_REJECTED",
        `Patch "${row.filePath}" was rejected and cannot be published to GitHub.`,
        409,
      );
    }
    if (row.approvalStatus !== "approved") {
      throw new GitHubPublishError(
        "PATCH_NOT_APPROVED",
        `Patch "${row.filePath}" has status "${row.approvalStatus}". Approve every patch before publishing.`,
        409,
      );
    }
  }

  const bundle = evaluateBundleReadiness({
    runId,
    expectedProjectId: projectId,
    expectedUserId: userId,
    runStatus,
    patchRows,
    developerOutput,
    testerOutput,
    taskRolesById,
    sourceFiles,
  });

  if (bundle.ownershipMismatch) {
    throw new GitHubPublishError(
      "PATCH_OWNERSHIP_MISMATCH",
      "Bundle contains a patch record that does not match this run, project, or user.",
      409,
    );
  }

  if (!bundle.readiness.ready) {
    throw new GitHubPublishError(
      "PATCH_VALIDATION_FAILED",
      bundle.readiness.blockingReason ?? "Patch bundle failed readiness verification.",
      409,
    );
  }

  const fileMap = new Map<string, { path: string; content: string }>();
  const initialSourceKeys = new Set<string>();
  for (const src of sourceFiles) {
    const check = validateSafeRepoRelativePath(src.path);
    if (!check.ok) {
      throw new GitHubPublishError("UNSAFE_PATCH_PATH", check.reason, 400);
    }
    const lower = check.normalizedPath.toLowerCase();
    const normalizedContent = src.content.replace(/\r\n/g, "\n");
    fileMap.set(lower, { path: check.normalizedPath, content: normalizedContent });
    initialSourceKeys.add(lower);
  }

  const initialOperations = new Map<string, { path: string; operation: PatchOperation }>();
  const deletedKeys = new Set<string>();
  const touchedPaths = new Map<string, string>();

  for (const patch of bundle.orderedPatches) {
    const pathCheck = validateSafeRepoRelativePath(patch.filePath);
    if (!pathCheck.ok) {
      throw new GitHubPublishError(
        "UNSAFE_PATCH_PATH",
        `Unsafe patch path "${patch.filePath}": ${pathCheck.reason}`,
        400,
      );
    }
    const safePath = pathCheck.normalizedPath;
    const key = safePath.toLowerCase();

    const diffSecret = detectSecretInContent(patch.unifiedDiff);
    if (diffSecret) {
      throw new GitHubPublishError(
        "SECRET_DETECTED",
        `Approved patch for "${safePath}" contains disallowed ${diffSecret} and was blocked from publishing.`,
        422,
      );
    }

    const dbRow = patchRows.find((r) => r.id === patch.id);
    const existing = fileMap.get(key) ?? null;

    if (patch.operation === "create" && existing !== null) {
      throw new GitHubPublishError(
        "PATCH_VALIDATION_FAILED",
        `Patch "${safePath}" is marked "create", but the file already exists in base snapshots.`,
        409,
      );
    }
    if (patch.operation !== "create" && existing === null) {
      throw new GitHubPublishError(
        "PATCH_VALIDATION_FAILED",
        `Patch "${safePath}" (${patch.operation}) is missing its baseline snapshot.`,
        409,
      );
    }

    const expectedBase = patch.expectedBaseSha256 ?? dbRow?.baseSha256 ?? null;
    if (expectedBase && existing) {
      const actualBase = sha256Hex(existing.content);
      if (actualBase !== expectedBase) {
        throw new GitHubPublishError(
          "GITHUB_STALE_BASE_SHA",
          `Stale patch for "${safePath}": persisted base SHA-256 does not match the pinned snapshot.`,
          409,
        );
      }
    }

    const preview = computeDiffPreview({
      originalContent: patch.operation === "create" ? null : existing!.content,
      operation: patch.operation,
      unifiedDiff: patch.unifiedDiff,
    });
    if (!preview.appliedCleanly) {
      throw new GitHubPublishError(
        "PATCH_VALIDATION_FAILED",
        `Patch for "${safePath}" failed unified diff verification: ${preview.rejectionReason ?? "hunk mismatch"}.`,
        409,
      );
    }

    if (!initialOperations.has(key)) {
      initialOperations.set(key, { path: safePath, operation: patch.operation });
    }
    touchedPaths.set(key, safePath);

    if (patch.operation === "delete") {
      fileMap.delete(key);
      deletedKeys.add(key);
    } else {
      const contentCheck = validateSourceFileContent(preview.proposedContent, safePath);
      if (!contentCheck.ok) {
        const isSecret = /secret|key|token|credential/i.test(contentCheck.reason);
        throw new GitHubPublishError(
          isSecret ? "SECRET_DETECTED" : "PATCH_VALIDATION_FAILED",
          contentCheck.reason,
          422,
        );
      }
      const expectedProposed = patch.expectedProposedSha256 ?? dbRow?.proposedSha256 ?? null;
      if (expectedProposed && sha256Hex(preview.proposedContent) !== expectedProposed) {
        throw new GitHubPublishError(
          "PATCH_VALIDATION_FAILED",
          `Patch for "${safePath}" proposed digest does not match persisted SHA-256.`,
          409,
        );
      }
      deletedKeys.delete(key);
      fileMap.set(key, { path: safePath, content: preview.proposedContent });
    }
  }

  const netChanges: NetPublishFileChange[] = [];
  for (const [key, safePath] of Array.from(touchedPaths.entries()).sort((a, b) =>
    a[1].localeCompare(b[1]),
  )) {
    const existedInitially = initialSourceKeys.has(key);
    const finalEntry = fileMap.get(key) ?? null;

    if (!existedInitially && finalEntry === null) {
      // Created and deleted within the same run -> no net remote change
      continue;
    }

    if (deletedKeys.has(key) && finalEntry === null) {
      netChanges.push({
        path: safePath,
        operation: "delete",
        proposedContent: null,
        contentSha256: null,
      });
      continue;
    }

    if (finalEntry) {
      netChanges.push({
        path: finalEntry.path,
        operation: existedInitially ? "update" : "create",
        proposedContent: finalEntry.content,
        contentSha256: sha256Hex(finalEntry.content),
      });
    }
  }

  if (netChanges.length === 0) {
    throw new GitHubPublishError(
      "PATCH_VALIDATION_FAILED",
      "Approved patches produce zero net repository file changes.",
      409,
    );
  }

  const bundleDigest = sha256Hex(
    JSON.stringify({
      runId,
      baseBranch,
      pinnedBaseCommitSha,
      approvedPatchIds: bundle.approvedPatchIds,
      netChanges: netChanges.map((c) => ({
        path: c.path,
        operation: c.operation,
        contentSha256: c.contentSha256,
      })),
    }),
  );

  return {
    approvedPatchIds: bundle.approvedPatchIds,
    bundleDigest,
    initialOperations,
    netChanges,
  };
}

/**
 * Returns publishing readiness, target repository/branch/commit provenance, and any existing or
 * partial GitHub publication state for an authenticated owner's run. Never exposes tokens.
 */
export async function getRunGitHubPublishStatus(
  userId: string,
  runId: string,
): Promise<GitHubPublishOverview | null> {
  const db = getDb();
  const [runRow] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
    .limit(1);

  if (!runRow) {
    return null;
  }

  const [project, linkedRepo, taskRows, messageRows, patchRows] = await Promise.all([
    getUserProjectById(userId, runRow.projectId),
    getProjectConnectedRepository(userId, runRow.projectId),
    db
      .select()
      .from(agentTasks)
      .where(
        and(
          eq(agentTasks.runId, runId),
          eq(agentTasks.userId, userId),
          inArray(agentTasks.role, ["developer", "tester"]),
        ),
      ),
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

  if (!project) {
    return null;
  }

  const sourceFiles = extractSourceFilesFromMessages(messageRows);
  const repositoryContext = extractRepositoryContextFromMessages(messageRows);
  const publication = extractLatestPublicationFromMessages(messageRows);

  const taskRolesById = new Map(taskRows.map((t) => [t.id, t.role]));
  const devOutput =
    (taskRows.find((t) => t.role === "developer")?.outputPayload as { result?: DeveloperOutput })
      ?.result ?? null;
  const testerOutput =
    (taskRows.find((t) => t.role === "tester")?.outputPayload as { result?: TesterOutput })
      ?.result ?? null;

  const bundle = evaluateBundleReadiness({
    runId,
    expectedProjectId: runRow.projectId,
    expectedUserId: userId,
    runStatus: runRow.status,
    patchRows,
    developerOutput: devOutput,
    testerOutput,
    taskRolesById,
    sourceFiles,
  });

  const approvedPatchCount = patchRows.filter((p) => p.approvalStatus === "approved").length;
  const pendingPatchCount = patchRows.filter((p) => p.approvalStatus === "pending").length;
  const rejectedPatchCount = patchRows.filter((p) => p.approvalStatus === "rejected").length;
  const featureBranch = buildFeatureBranchName(runId);

  const baseBranch =
    repositoryContext?.branch ?? linkedRepo?.defaultBranch ?? project.defaultBranch ?? null;
  const pinnedBaseCommitSha = repositoryContext?.commitSha ?? null;

  let blockingReason: string | null = null;
  if (runRow.status !== "completed") {
    blockingReason = `Run must be completed before publishing (current status: "${runRow.status}").`;
  } else if (!linkedRepo) {
    blockingReason = "Link a GitHub repository to this project before publishing patches.";
  } else if (
    repositoryContext &&
    (repositoryContext.repositoryId !== linkedRepo.id ||
      repositoryContext.fullName.toLowerCase() !== linkedRepo.fullName.toLowerCase())
  ) {
    blockingReason =
      "Run's pinned repository does not match the project's currently linked GitHub repository.";
  } else if (!pinnedBaseCommitSha) {
    blockingReason =
      "Run does not have a verified pinned GitHub base commit SHA. Re-run with GitHub repository context selected.";
  } else if (patchRows.length === 0) {
    blockingReason = "Run has no persisted patches to publish.";
  } else if (rejectedPatchCount > 0) {
    blockingReason = `${rejectedPatchCount} patch proposal(s) were rejected. All patches must be approved before publishing.`;
  } else if (pendingPatchCount > 0) {
    blockingReason = `${pendingPatchCount} patch proposal(s) are still pending human approval.`;
  } else if (!bundle.readiness.ready) {
    blockingReason = bundle.readiness.blockingReason ?? "Patch bundle is not ready.";
  }

  let changedFiles: Array<{ path: string; operation: "create" | "update" | "delete" }> = [];
  if (pinnedBaseCommitSha && baseBranch && !blockingReason) {
    try {
      const plan = reconstructPublishPlan({
        runId,
        projectId: runRow.projectId,
        userId,
        runStatus: runRow.status,
        baseBranch,
        pinnedBaseCommitSha,
        patchRows,
        developerOutput: devOutput,
        testerOutput,
        taskRolesById,
        sourceFiles,
      });
      changedFiles = plan.netChanges.map((c) => ({ path: c.path, operation: c.operation }));
    } catch (error) {
      if (error instanceof GitHubPublishError) {
        blockingReason = error.message;
      }
    }
  } else {
    changedFiles = bundle.orderedPatches.map((p) => ({
      path: p.filePath,
      operation: p.operation,
    }));
  }

  return {
    runId,
    projectId: runRow.projectId,
    runStatus: runRow.status,
    repository: linkedRepo,
    baseBranch,
    pinnedBaseCommitSha,
    featureBranch,
    approvedPatchCount,
    pendingPatchCount,
    rejectedPatchCount,
    readyToPublish: blockingReason === null && approvedPatchCount > 0 && linkedRepo !== null,
    blockingReason,
    changedFiles,
    publication,
  };
}

async function recordPublishStateMessage(params: {
  runId: string;
  projectId: string;
  userId: string;
  state: GitHubPublicationRecord;
  content: string;
}): Promise<void> {
  await getDb()
    .insert(agentMessages)
    .values({
      runId: params.runId,
      projectId: params.projectId,
      userId: params.userId,
      senderRole: "coordinator",
      recipientRole: null,
      messageType: GITHUB_PUBLISH_MESSAGE_TYPE,
      content: redactSensitiveString(params.content),
      structuredPayload: params.state as unknown as Record<string, unknown>,
    });
}

function mapPublishGitHubApiError(error: GitHubApiError, contextLabel: string): GitHubPublishError {
  if (error.code === "GITHUB_PERMISSION_DENIED") {
    return new GitHubPublishError("GITHUB_PERMISSION_DENIED", error.message, 403);
  }
  if (error.code === "GITHUB_CONFLICT" || error.code === "GITHUB_VALIDATION_ERROR") {
    return new GitHubPublishError(
      "GITHUB_CONCURRENT_BRANCH_UPDATE",
      `GitHub rejected ${contextLabel} due to a concurrent branch or reference conflict: ${error.message}`,
      409,
    );
  }
  if (error.code === "GITHUB_NOT_FOUND") {
    return new GitHubPublishError(
      "GITHUB_PROVENANCE_MISMATCH",
      `Required GitHub resource was missing during ${contextLabel}: ${error.message}`,
      409,
    );
  }
  return new GitHubPublishError(
    "GITHUB_PROVENANCE_MISMATCH",
    `GitHub API failure during ${contextLabel}: ${error.message}`,
    error.statusCode >= 500 ? 502 : error.statusCode,
  );
}

/**
 * Publishes exclusively human-approved persisted patches of a completed run to a deterministic
 * GitHub feature branch (`forgepilot/run-{runId}`), enforcing strict approval rechecks, ancestry
 * & file-SHA validation, optimistic concurrency checks, zero force-push, and safe retry checkpoints.
 */
export async function publishApprovedRunToGitHub(params: {
  userId: string;
  runId: string;
  confirmPublish: boolean;
  repositoryId?: string;
  baseBranch?: string;
  expectedBaseCommitSha?: string;
  auditContext?: AuditRequestContext;
  deps?: GitHubRepoServiceDeps;
}): Promise<{
  publication: GitHubPublicationRecord;
  idempotentReused: boolean;
}> {
  if (params.confirmPublish !== true) {
    throw new GitHubPublishError(
      "GITHUB_PUBLISH_CONFIRMATION_REQUIRED",
      "Explicit human confirmation (confirmPublish: true) is required before publishing patches to GitHub.",
      400,
    );
  }

  const featureBranch = buildFeatureBranchName(params.runId);
  const nowIso = new Date().toISOString();

  // Phase 1: Locked DB preflight — acquire run advisory lock, verify ownership, recheck every patch
  // approval & SHA-256 digest, guard concurrent/idempotent publishes, and persist `publishing` checkpoint.
  const preflight = await getDb().transaction(async (tx) => {
    const [initialRun] = await tx
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, params.runId), eq(agentRuns.userId, params.userId)))
      .limit(1);

    if (!initialRun) {
      throw new GitHubPublishError("RUN_NOT_FOUND", "Orchestration run not found.", 404);
    }

    await acquireRunPatchLocks(tx, { runId: params.runId, userId: params.userId });

    const [runRow, project, linkedRepoRows, taskRows, messageRows, patchRows] = await Promise.all([
      tx
        .select()
        .from(agentRuns)
        .where(and(eq(agentRuns.id, params.runId), eq(agentRuns.userId, params.userId)))
        .limit(1)
        .then((rows) => rows[0] ?? null),
      getUserProjectById(params.userId, initialRun.projectId),
      tx
        .select()
        .from(connectedRepositories)
        .where(
          and(
            eq(connectedRepositories.projectId, initialRun.projectId),
            eq(connectedRepositories.userId, params.userId),
          ),
        )
        .limit(1),
      tx
        .select()
        .from(agentTasks)
        .where(
          and(
            eq(agentTasks.runId, params.runId),
            eq(agentTasks.userId, params.userId),
            inArray(agentTasks.role, ["developer", "tester"]),
          ),
        ),
      tx
        .select()
        .from(agentMessages)
        .where(and(eq(agentMessages.runId, params.runId), eq(agentMessages.userId, params.userId)))
        .orderBy(asc(agentMessages.createdAt)),
      tx
        .select()
        .from(generatedPatches)
        .where(
          and(eq(generatedPatches.runId, params.runId), eq(generatedPatches.userId, params.userId)),
        )
        .orderBy(asc(generatedPatches.createdAt)),
    ]);

    if (!runRow || !project) {
      throw new GitHubPublishError("RUN_NOT_FOUND", "Orchestration run or project not found.", 404);
    }

    if (runRow.status !== "completed") {
      throw new GitHubPublishError(
        "RUN_NOT_COMPLETED",
        `Run must complete before publishing patches to GitHub (status: "${runRow.status}").`,
        409,
      );
    }

    const linkedRow = linkedRepoRows[0] ?? null;
    if (!linkedRow) {
      throw new GitHubPublishError(
        "PROJECT_REPOSITORY_NOT_LINKED",
        "No GitHub repository is linked to this project.",
        404,
      );
    }
    const linkedRepo: SanitizedConnectedRepository = serializeConnectedRepository(linkedRow);

    if (params.repositoryId && params.repositoryId !== linkedRepo.id) {
      throw new GitHubPublishError(
        "GITHUB_REPOSITORY_MISMATCH",
        "Requested repository does not match the project's active linked GitHub repository.",
        409,
      );
    }

    const sourceFiles = extractSourceFilesFromMessages(messageRows);
    const repositoryContext = extractRepositoryContextFromMessages(messageRows);

    if (
      repositoryContext &&
      (repositoryContext.repositoryId !== linkedRepo.id ||
        repositoryContext.fullName.toLowerCase() !== linkedRepo.fullName.toLowerCase())
    ) {
      throw new GitHubPublishError(
        "GITHUB_REPOSITORY_MISMATCH",
        "Run's pinned repository context does not match the project's active linked GitHub repository.",
        409,
      );
    }

    const pinnedBaseCommitSha = repositoryContext?.commitSha ?? null;
    if (!pinnedBaseCommitSha) {
      throw new GitHubPublishError(
        "MISSING_PINNED_COMMIT",
        "Run is missing a pinned GitHub base commit SHA; start a run with linked repository context before publishing.",
        409,
      );
    }

    if (
      params.expectedBaseCommitSha &&
      params.expectedBaseCommitSha.toLowerCase() !== pinnedBaseCommitSha.toLowerCase()
    ) {
      throw new GitHubPublishError(
        "GITHUB_STALE_BASE_SHA",
        `Pinned commit SHA mismatch: expected '${params.expectedBaseCommitSha.slice(0, 7)}' but run is pinned to '${pinnedBaseCommitSha.slice(0, 7)}'.`,
        409,
      );
    }

    const targetBaseBranch =
      params.baseBranch ?? repositoryContext?.branch ?? linkedRepo.defaultBranch;
    const branchCheck = githubBranchSchema.safeParse(targetBaseBranch);
    if (!branchCheck.success) {
      throw new GitHubPublishError(
        "GITHUB_PROVENANCE_MISMATCH",
        branchCheck.error.issues[0]?.message ?? "Invalid target base branch.",
        400,
      );
    }

    const taskRolesById = new Map(taskRows.map((t) => [t.id, t.role]));
    const devOutput =
      (
        taskRows.find((t) => t.role === "developer")?.outputPayload as {
          result?: DeveloperOutput;
        }
      )?.result ?? null;
    const testerOutput =
      (taskRows.find((t) => t.role === "tester")?.outputPayload as { result?: TesterOutput })
        ?.result ?? null;

    const plan = reconstructPublishPlan({
      runId: params.runId,
      projectId: runRow.projectId,
      userId: params.userId,
      runStatus: runRow.status,
      baseBranch: branchCheck.data,
      pinnedBaseCommitSha,
      patchRows,
      developerOutput: devOutput,
      testerOutput,
      taskRolesById,
      sourceFiles,
    });

    const latestPub = extractLatestPublicationFromMessages(messageRows);
    if (
      latestPub &&
      latestPub.status === "published" &&
      latestPub.repositoryId === linkedRepo.id &&
      latestPub.baseBranch === branchCheck.data &&
      latestPub.pinnedBaseCommitSha.toLowerCase() === pinnedBaseCommitSha.toLowerCase() &&
      latestPub.featureBranch === featureBranch &&
      latestPub.bundleDigest === plan.bundleDigest
    ) {
      return {
        reused: true as const,
        publication: latestPub,
      };
    }

    if (latestPub?.status === "publishing") {
      throw new GitHubPublishError(
        "GITHUB_PUBLISH_IN_PROGRESS",
        "A GitHub publish operation is already in progress for this run.",
        409,
      );
    }

    const canResumeFailed =
      latestPub !== null &&
      latestPub.status === "failed" &&
      latestPub.repositoryId === linkedRepo.id &&
      latestPub.baseBranch === branchCheck.data &&
      latestPub.pinnedBaseCommitSha.toLowerCase() === pinnedBaseCommitSha.toLowerCase() &&
      latestPub.featureBranch === featureBranch &&
      latestPub.bundleDigest === plan.bundleDigest;

    const resumedBlobsByPath = new Map<string, string>();
    if (canResumeFailed && latestPub) {
      for (const cf of latestPub.changedFiles) {
        if (cf.blobSha) {
          resumedBlobsByPath.set(cf.path, cf.blobSha);
        }
      }
    }

    const checkpointState: GitHubPublicationRecord = {
      publishId: canResumeFailed && latestPub ? latestPub.publishId : randomUUID(),
      runId: params.runId,
      projectId: runRow.projectId,
      status: "publishing",
      provider: "github",
      repositoryId: linkedRepo.id,
      repositoryFullName: linkedRepo.fullName,
      baseBranch: branchCheck.data,
      pinnedBaseCommitSha,
      remoteBaseHeadSha: canResumeFailed && latestPub ? latestPub.remoteBaseHeadSha : null,
      featureBranch,
      branchCreated: canResumeFailed && latestPub ? latestPub.branchCreated : false,
      approvedPatchIds: plan.approvedPatchIds,
      bundleDigest: plan.bundleDigest,
      changedFiles: plan.netChanges.map((change) => ({
        path: change.path,
        operation: change.operation,
        blobSha: resumedBlobsByPath.get(change.path) ?? null,
      })),
      createdTreeSha: canResumeFailed && latestPub ? latestPub.createdTreeSha : null,
      createdCommitSha: canResumeFailed && latestPub ? latestPub.createdCommitSha : null,
      commitUrl: null,
      branchUrl: null,
      lastCompletedStep: canResumeFailed && latestPub ? latestPub.lastCompletedStep : "validated",
      errorCode: null,
      errorMessage: null,
      startedAt: canResumeFailed && latestPub ? latestPub.startedAt : nowIso,
      updatedAt: nowIso,
      completedAt: null,
    };

    await tx.insert(agentMessages).values({
      runId: params.runId,
      projectId: runRow.projectId,
      userId: params.userId,
      senderRole: "coordinator",
      recipientRole: null,
      messageType: GITHUB_PUBLISH_MESSAGE_TYPE,
      content: `Started publishing ${plan.approvedPatchIds.length} approved patch(es) to ${linkedRepo.fullName}:${featureBranch}.`,
      structuredPayload: checkpointState as unknown as Record<string, unknown>,
    });

    return {
      reused: false as const,
      linkedRepo,
      owner: linkedRow.owner,
      name: linkedRow.name,
      projectId: runRow.projectId,
      runTitle: runRow.title,
      baseBranch: branchCheck.data,
      pinnedBaseCommitSha,
      plan,
      checkpointState,
      resumedBlobsByPath,
    };
  });

  if (preflight.reused) {
    return {
      publication: preflight.publication,
      idempotentReused: true,
    };
  }

  const {
    linkedRepo,
    owner,
    name,
    projectId,
    runTitle,
    baseBranch,
    pinnedBaseCommitSha,
    plan,
    checkpointState,
    resumedBlobsByPath,
  } = preflight;

  const state: GitHubPublicationRecord = {
    ...checkpointState,
    changedFiles: checkpointState.changedFiles.map((cf) => ({ ...cf })),
  };

  const updateCheckpoint = (
    step: GitHubPublishStep,
    patch?: Partial<GitHubPublicationRecord>,
  ): void => {
    Object.assign(state, patch, {
      lastCompletedStep: step,
      updatedAt: new Date().toISOString(),
    });
  };

  // Phase 2: Perform GitHub REST Database API writes outside DB locks with full checkpoints
  try {
    const client: GitHubRestClient = await resolveClientForUser(params.userId, params.deps);

    // 2a. Verify push permission & base branch commit ancestry
    const repoInfo = await client.getRepository(owner, name).catch((err) => {
      if (err instanceof GitHubApiError) {
        if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
        throw mapPublishGitHubApiError(err, `repository lookup for '${linkedRepo.fullName}'`);
      }
      throw err;
    });
    if (repoInfo.repository.permissions?.push === false) {
      throw new GitHubPublishError(
        "GITHUB_PERMISSION_DENIED",
        `Your GitHub token does not have push permission to '${linkedRepo.fullName}'.`,
        403,
      );
    }

    const branchInfo = await client.getBranch(owner, name, baseBranch).catch((err) => {
      if (err instanceof GitHubApiError) {
        if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
        throw mapPublishGitHubApiError(err, `base branch lookup '${baseBranch}'`);
      }
      throw err;
    });
    const remoteBaseHeadSha = branchInfo.branch.commit.sha;
    state.remoteBaseHeadSha = remoteBaseHeadSha;

    const comparison = await client
      .compareCommits(owner, name, {
        base: pinnedBaseCommitSha,
        head: remoteBaseHeadSha,
      })
      .catch((err) => {
        if (err instanceof GitHubApiError) {
          if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
          throw mapPublishGitHubApiError(
            err,
            `ancestry check for '${pinnedBaseCommitSha.slice(0, 7)}'`,
          );
        }
        throw err;
      });

    if (
      (comparison.comparison.status !== "ahead" && comparison.comparison.status !== "identical") ||
      comparison.comparison.behind_by !== 0
    ) {
      throw new GitHubPublishError(
        "GITHUB_STALE_BASE_SHA",
        `Pinned commit '${pinnedBaseCommitSha.slice(0, 7)}' is not an ancestor of '${baseBranch}' (${comparison.comparison.status}). Create a new run against the updated branch.`,
        409,
      );
    }

    // 2b. Verify pinned commit tree and check remote base branch for file conflicts
    const baseCommit = await client.getCommit(owner, name, pinnedBaseCommitSha).catch((err) => {
      if (err instanceof GitHubApiError) {
        if (
          err instanceof GitHubApiError &&
          (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED")
        ) {
          throw err;
        }
        throw mapPublishGitHubApiError(err, `base commit '${pinnedBaseCommitSha.slice(0, 7)}'`);
      }
      throw err;
    });

    const pinnedTree = await client
      .getGitTree(owner, name, pinnedBaseCommitSha, { recursive: true })
      .catch((err) => {
        if (err instanceof GitHubApiError) {
          if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
          throw mapPublishGitHubApiError(
            err,
            `pinned commit tree '${pinnedBaseCommitSha.slice(0, 7)}'`,
          );
        }
        throw err;
      });

    const pinnedTreeByPath = new Map(
      pinnedTree.entries.map((entry) => [entry.path.toLowerCase(), entry] as const),
    );

    if (!pinnedTree.truncated) {
      for (const [, initOp] of plan.initialOperations) {
        const entry = pinnedTreeByPath.get(initOp.path.toLowerCase()) ?? null;
        if (initOp.operation === "create" && entry !== null) {
          throw new GitHubPublishError(
            "GITHUB_REMOTE_CONFLICT",
            `Cannot create '${initOp.path}': file already exists at pinned commit '${pinnedBaseCommitSha.slice(0, 7)}'.`,
            409,
          );
        }
        if (initOp.operation !== "create" && (!entry || entry.type !== "blob")) {
          throw new GitHubPublishError(
            "GITHUB_REMOTE_CONFLICT",
            `Cannot ${initOp.operation} '${initOp.path}': baseline blob is missing at pinned commit '${pinnedBaseCommitSha.slice(0, 7)}'.`,
            409,
          );
        }
      }
    }

    if (remoteBaseHeadSha.toLowerCase() !== pinnedBaseCommitSha.toLowerCase()) {
      const remoteHeadTree = await client
        .getGitTree(owner, name, remoteBaseHeadSha, { recursive: true })
        .catch((err) => {
          if (err instanceof GitHubApiError) {
            if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED")
              throw err;
            throw mapPublishGitHubApiError(
              err,
              `remote head tree '${remoteBaseHeadSha.slice(0, 7)}'`,
            );
          }
          throw err;
        });

      const remoteHeadTreeByPath = new Map(
        remoteHeadTree.entries.map((entry) => [entry.path.toLowerCase(), entry] as const),
      );

      for (const [, initOp] of plan.initialOperations) {
        const key = initOp.path.toLowerCase();
        const pinnedEntry = pinnedTreeByPath.get(key) ?? null;
        const remoteEntry = remoteHeadTreeByPath.get(key) ?? null;
        const changedOnRemote =
          (pinnedEntry?.sha ?? null) !== (remoteEntry?.sha ?? null) ||
          (pinnedEntry?.type ?? null) !== (remoteEntry?.type ?? null);
        if (changedOnRemote) {
          throw new GitHubPublishError(
            "GITHUB_REMOTE_CONFLICT",
            `Remote branch '${baseBranch}' modified '${initOp.path}' after pinned commit '${pinnedBaseCommitSha.slice(0, 7)}'. Create a new run to avoid overwriting contributor changes.`,
            409,
          );
        }
      }
    }

    // 2c. Check feature branch ref and create deterministically from pinnedBaseCommitSha if absent
    let branchAlreadyAtCommittedHead = false;
    let existingRefSha: string | null = null;
    try {
      const existingRef = await client.getRef(owner, name, `heads/${featureBranch}`);
      existingRefSha = existingRef.ref.object.sha;
    } catch (err) {
      if (err instanceof GitHubApiError && err.code === "GITHUB_NOT_FOUND") {
        existingRefSha = null;
      } else if (err instanceof GitHubApiError) {
        if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
        throw mapPublishGitHubApiError(err, `feature branch lookup '${featureBranch}'`);
      } else {
        throw err;
      }
    }

    if (existingRefSha !== null) {
      if (
        state.createdCommitSha &&
        existingRefSha.toLowerCase() === state.createdCommitSha.toLowerCase()
      ) {
        branchAlreadyAtCommittedHead = true;
      } else if (
        state.branchCreated &&
        existingRefSha.toLowerCase() === pinnedBaseCommitSha.toLowerCase()
      ) {
        // Safe resume of an interrupted attempt where our created branch is still at base commit
      } else {
        throw new GitHubPublishError(
          "GITHUB_BRANCH_CONFLICT",
          `Feature branch '${featureBranch}' already exists at commit '${existingRefSha.slice(0, 7)}'. ForgePilot will not overwrite existing branches.`,
          409,
        );
      }
    } else {
      await client
        .createRef(owner, name, {
          ref: `refs/heads/${featureBranch}`,
          sha: pinnedBaseCommitSha,
        })
        .catch((err) => {
          if (err instanceof GitHubApiError) {
            if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") {
              throw err;
            }
            if (err.code === "GITHUB_CONFLICT" || err.code === "GITHUB_VALIDATION_ERROR") {
              throw new GitHubPublishError(
                "GITHUB_BRANCH_CONFLICT",
                `Feature branch '${featureBranch}' already exists or was created concurrently.`,
                409,
              );
            }
            throw mapPublishGitHubApiError(err, `creating branch '${featureBranch}'`);
          }
          throw err;
        });

      updateCheckpoint("branch_verified_or_created", { branchCreated: true });
    }

    // 2d. Build blobs, tree, and commit cleanly if commit doesn't already exist on recovery
    let finalCommitSha = state.createdCommitSha;
    let commitUrl: string | null = state.createdCommitSha
      ? `https://github.com/${linkedRepo.fullName}/commit/${state.createdCommitSha}`
      : null;

    if (!branchAlreadyAtCommittedHead) {
      if (finalCommitSha) {
        // Verify checkpointed commit still exists on repo with expected parent before reusing
        try {
          const existingCommitRes = await client.getCommit(owner, name, finalCommitSha);
          const matchesParent = existingCommitRes.commit.parents.some(
            (p) => p.sha.toLowerCase() === pinnedBaseCommitSha.toLowerCase(),
          );
          if (!matchesParent) {
            finalCommitSha = null;
          } else {
            commitUrl =
              existingCommitRes.commit.html_url ??
              `https://github.com/${linkedRepo.fullName}/commit/${finalCommitSha}`;
          }
        } catch {
          finalCommitSha = null;
        }
      }

      if (!finalCommitSha) {
        const treeEntries: GitHubCreateTreeEntryInput[] = [];
        const updatedChangedFiles: PublishedChangedFile[] = [];

        for (const change of plan.netChanges) {
          if (change.operation === "delete") {
            treeEntries.push({
              path: change.path,
              mode: "100644",
              type: "blob",
              sha: null,
            });
            updatedChangedFiles.push({
              path: change.path,
              operation: "delete",
              blobSha: null,
            });
            continue;
          }

          let blobSha = resumedBlobsByPath.get(change.path) ?? null;
          if (!blobSha) {
            const blobRes = await client
              .createBlob(owner, name, {
                content: change.proposedContent ?? "",
                encoding: "utf-8",
              })
              .catch((err) => {
                if (err instanceof GitHubApiError) {
                  if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") {
                    throw err;
                  }
                  throw mapPublishGitHubApiError(err, `creating blob for '${change.path}'`);
                }
                throw err;
              });
            blobSha = blobRes.sha;
          }

          treeEntries.push({
            path: change.path,
            mode: "100644",
            type: "blob",
            sha: blobSha,
          });
          updatedChangedFiles.push({
            path: change.path,
            operation: change.operation,
            blobSha,
          });
        }

        updateCheckpoint("blobs_created", { changedFiles: updatedChangedFiles });

        let treeSha = state.createdTreeSha;
        if (!treeSha) {
          const createdTree = await client
            .createTree(owner, name, {
              base_tree: baseCommit.commit.tree.sha,
              tree: treeEntries,
            })
            .catch((err) => {
              if (err instanceof GitHubApiError) {
                if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") {
                  throw err;
                }
                throw mapPublishGitHubApiError(err, "creating Git tree");
              }
              throw err;
            });
          treeSha = createdTree.sha;
          updateCheckpoint("tree_created", { createdTreeSha: treeSha });
        }

        const commitMessage = [
          `feat(forgepilot): ${runTitle.slice(0, 72)}`,
          "",
          `Run ID: ${params.runId}`,
          `Approved Patches: ${plan.approvedPatchIds.join(", ")}`,
        ].join("\n");

        const createdCommit = await client
          .createCommit(owner, name, {
            message: commitMessage,
            tree: treeSha,
            parents: [pinnedBaseCommitSha],
          })
          .catch((err) => {
            if (err instanceof GitHubApiError) {
              if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") {
                throw err;
              }
              throw mapPublishGitHubApiError(err, "creating Git commit");
            }
            throw err;
          });

        finalCommitSha = createdCommit.commit.sha;
        commitUrl =
          createdCommit.commit.html_url ??
          `https://github.com/${linkedRepo.fullName}/commit/${finalCommitSha}`;
        updateCheckpoint("commit_created", {
          createdCommitSha: finalCommitSha,
          commitUrl,
        });
      }

      // 2e. Optimistic concurrency check on feature branch immediately before fast-forward ref update
      let liveRefSha: string;
      try {
        const liveRef = await client.getRef(owner, name, `heads/${featureBranch}`);
        liveRefSha = liveRef.ref.object.sha;
      } catch (err) {
        if (err instanceof GitHubApiError && err.code === "GITHUB_NOT_FOUND") {
          throw new GitHubPublishError(
            "GITHUB_BRANCH_DELETED",
            `Feature branch '${featureBranch}' was deleted externally before updating ref. Retry safely to link existing commit '${finalCommitSha.slice(0, 7)}'.`,
            409,
          );
        }
        if (err instanceof GitHubApiError) {
          if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
          throw mapPublishGitHubApiError(err, `re-verifying branch '${featureBranch}'`);
        }
        throw err;
      }

      if (liveRefSha.toLowerCase() !== pinnedBaseCommitSha.toLowerCase()) {
        throw new GitHubPublishError(
          "GITHUB_CONCURRENT_BRANCH_UPDATE",
          `Feature branch '${featureBranch}' changed concurrently to '${liveRefSha.slice(0, 7)}'. Refusing to force-push.`,
          409,
        );
      }

      await client
        .updateRef(owner, name, `heads/${featureBranch}`, {
          sha: finalCommitSha,
        })
        .catch((err) => {
          if (err instanceof GitHubApiError) {
            if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") {
              throw err;
            }
            throw mapPublishGitHubApiError(err, `updating branch ref '${featureBranch}'`);
          }
          throw err;
        });

      updateCheckpoint("ref_updated", {});
    }

    const completedAt = new Date().toISOString();
    const branchUrl = `https://github.com/${linkedRepo.fullName}/tree/${featureBranch}`;
    updateCheckpoint("completed", {
      status: "published",
      createdCommitSha: finalCommitSha,
      commitUrl:
        commitUrl ??
        (finalCommitSha
          ? `https://github.com/${linkedRepo.fullName}/commit/${finalCommitSha}`
          : null),
      branchUrl,
      completedAt,
      errorCode: null,
      errorMessage: null,
    });

    await Promise.all([
      recordPublishStateMessage({
        runId: params.runId,
        projectId,
        userId: params.userId,
        state,
        content: `Published ${plan.approvedPatchIds.length} approved patch(es) to ${linkedRepo.fullName}:${featureBranch} (${finalCommitSha?.slice(0, 7) ?? ""}).`,
      }),
      recordAuditLog(getDb(), {
        userId: params.userId,
        projectId,
        action: "github.patches_published",
        resourceType: "agent_run",
        resourceId: params.runId,
        metadata: {
          repositoryId: linkedRepo.id,
          fullName: linkedRepo.fullName,
          baseBranch,
          pinnedBaseCommitSha,
          featureBranch,
          createdCommitSha: finalCommitSha,
          approvedPatchIds: plan.approvedPatchIds,
          bundleDigest: plan.bundleDigest,
          fileCount: state.changedFiles.length,
        },
        context: params.auditContext,
      }),
    ]);

    logger.info("Published approved ForgePilot patches to GitHub branch", {
      runId: params.runId,
      projectId,
      userId: params.userId,
      fullName: linkedRepo.fullName,
      featureBranch,
      createdCommitSha: finalCommitSha,
      patchCount: plan.approvedPatchIds.length,
    });

    return {
      publication: state,
      idempotentReused: false,
    };
  } catch (error) {
    const errorCode =
      error instanceof GitHubPublishError ||
      error instanceof GitHubApiError ||
      error instanceof GitHubAuthError ||
      error instanceof GitHubRepoServiceError
        ? error.code
        : "GITHUB_PUBLISH_FAILED";
    const safeErrorMessage =
      error instanceof Error ? redactSensitiveString(error.message) : "GitHub publish failed.";

    state.status = "failed";
    state.errorCode = errorCode;
    state.errorMessage = safeErrorMessage;
    state.updatedAt = new Date().toISOString();

    await Promise.all([
      recordPublishStateMessage({
        runId: params.runId,
        projectId,
        userId: params.userId,
        state,
        content: `GitHub branch publish failed at step "${state.lastCompletedStep}": ${safeErrorMessage}`,
      }),
      recordAuditLog(getDb(), {
        userId: params.userId,
        projectId,
        action: "github.publish_failed",
        resourceType: "agent_run",
        resourceId: params.runId,
        metadata: {
          repositoryId: linkedRepo.id,
          fullName: linkedRepo.fullName,
          baseBranch,
          featureBranch,
          lastCompletedStep: state.lastCompletedStep,
          errorCode,
        },
        context: params.auditContext,
      }),
    ]).catch((persistErr) => {
      logger.error("Failed persisting publish failure checkpoint", {
        runId: params.runId,
        userId: params.userId,
        error: persistErr,
      });
    });

    throw error;
  }
}
