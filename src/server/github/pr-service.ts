import "server-only";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { createLogger, redactSensitiveString } from "@/lib/logger";
import { detectSecretInContent } from "@/lib/source-context";
import type { DeveloperOutput, TesterOutput } from "@/server/agents/agent-schemas";
import { type AuditRequestContext, recordAuditLog } from "@/server/audit";
import { getDb } from "@/server/db";
import {
  agentMessages,
  agentRuns,
  agentTasks,
  codeReviews,
  connectedRepositories,
  generatedPatches,
  testExecutions,
} from "@/server/db/schema";
import { GitHubAuthError } from "@/server/github/auth-service";
import { GitHubApiError, type RawGitHubPullRequest } from "@/server/github/client";
import { extractLatestPublicationFromMessages } from "@/server/github/publish-service";
import {
  getProjectConnectedRepository,
  githubBranchSchema,
  type GitHubRepoServiceDeps,
  GitHubRepoServiceError,
  resolveClientForUser,
  serializeConnectedRepository,
} from "@/server/github/repo-service";
import { getUserProjectById } from "@/server/projects/service";
import { acquireRunPatchLocks } from "@/server/runs/engineering-service";
import type {
  GitHubPublicationRecord,
  GitHubPullRequestOverview,
  GitHubPullRequestRecord,
  GitHubPullRequestStateValue,
  SanitizedConnectedRepository,
} from "@/types/platform";

const logger = createLogger("server.github.pr");

export const GITHUB_PULL_REQUEST_MESSAGE_TYPE = "github_pull_request";

export type GitHubPullRequestErrorCode =
  | "GITHUB_PR_CONFIRMATION_REQUIRED"
  | "RUN_NOT_FOUND"
  | "PROJECT_REPOSITORY_NOT_LINKED"
  | "GITHUB_REPOSITORY_MISMATCH"
  | "RUN_NOT_PUBLISHED"
  | "D4_PUBLISH_FAILED"
  | "INVALID_PR_BRANCH"
  | "GITHUB_BRANCH_MISMATCH"
  | "GITHUB_EMPTY_PR"
  | "GITHUB_PERMISSION_DENIED"
  | "GITHUB_PR_CREATION_IN_PROGRESS"
  | "GITHUB_PR_ALREADY_MERGED"
  | "GITHUB_PR_CLOSED"
  | "SECRET_DETECTED"
  | "GITHUB_PR_FAILED";

export class GitHubPullRequestError extends Error {
  readonly code: GitHubPullRequestErrorCode;
  readonly statusCode: number;

  constructor(code: GitHubPullRequestErrorCode, message: string, statusCode = 409) {
    super(redactSensitiveString(message));
    this.name = "GitHubPullRequestError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export const createPullRequestRequestSchema = z.object({
  confirmCreatePr: z.literal(true, {
    error:
      "Explicit human confirmation (confirmCreatePr: true) is required before creating a GitHub Pull Request.",
  }),
  baseBranch: githubBranchSchema.optional(),
  title: z.string().trim().min(3, "PR title must be at least 3 characters.").max(200).optional(),
  draft: z.boolean().optional().default(false),
});

const persistedPrSchema = z.object({
  prRecordId: z.string().min(1),
  runId: z.string().min(1),
  projectId: z.string().min(1),
  lifecycleStatus: z.enum(["creating", "created", "failed"]),
  provider: z.literal("github"),
  repositoryId: z.string().min(1),
  repositoryFullName: z.string().min(1),
  sourceBranch: z.string().min(1),
  targetBranch: z.string().min(1),
  publishedCommitSha: z.string().min(1),
  bundleDigest: z.string().min(1),
  prNumber: z.number().int().positive().nullable(),
  prUrl: z.string().nullable(),
  prState: z.enum(["open", "closed", "merged"]).nullable(),
  draft: z.boolean(),
  title: z.string().min(1),
  body: z.string(),
  mergedAt: z.string().nullable(),
  closedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
});

function sanitizeTextForPr(raw: string): string {
  const redacted = redactSensitiveString(raw);
  const detected = detectSecretInContent(redacted);
  if (detected) {
    return `[REDACTED: withheld potential ${detected}]`;
  }
  return redacted;
}

export function resolveGitHubPrState(pr: RawGitHubPullRequest): GitHubPullRequestStateValue {
  if (pr.merged === true || Boolean(pr.merged_at)) {
    return "merged";
  }
  return pr.state;
}

export function extractPullRequestRecordsFromMessages(
  messages: ReadonlyArray<{
    messageType: string;
    structuredPayload: Record<string, unknown> | null;
  }>,
): GitHubPullRequestRecord[] {
  const records: GitHubPullRequestRecord[] = [];
  for (const msg of messages) {
    if (msg.messageType !== GITHUB_PULL_REQUEST_MESSAGE_TYPE || !msg.structuredPayload) {
      continue;
    }
    const parsed = persistedPrSchema.safeParse(msg.structuredPayload);
    if (parsed.success) {
      records.push(parsed.data);
    }
  }
  return records;
}

export function extractLatestPullRequestFromMessages(
  messages: ReadonlyArray<{
    messageType: string;
    structuredPayload: Record<string, unknown> | null;
  }>,
): GitHubPullRequestRecord | null {
  const records = extractPullRequestRecordsFromMessages(messages);
  return records[records.length - 1] ?? null;
}

export function buildPullRequestDraft(params: {
  runId: string;
  runTitle: string;
  runPrompt: string;
  publication: GitHubPublicationRecord | null;
  patches: ReadonlyArray<{
    filePath: string;
    operation: string;
    rationale: string | null;
    approvalStatus: string;
    sourceRole: string;
  }>;
  developerOutput: DeveloperOutput | null;
  codeReview: {
    verdict: string;
    highestSeverity: string;
    summary: string;
    findings: ReadonlyArray<{ title?: string; severity: string; origin: string; filePath: string }>;
  } | null;
  testerOutput: TesterOutput | null;
  latestTestExecution: {
    id: string;
    status: string;
    command: string;
    passedCount: number;
    failedCount: number;
    skippedCount: number;
    durationMs: number | null;
  } | null;
  overrideTitle?: string;
}): { title: string; body: string } {
  const safeRunTitle = sanitizeTextForPr(params.runTitle).slice(0, 140);
  const rawTitle = params.overrideTitle
    ? sanitizeTextForPr(params.overrideTitle)
    : `feat(forgepilot): ${safeRunTitle}`;
  const title = rawTitle.slice(0, 200);

  if (detectSecretInContent(title)) {
    throw new GitHubPullRequestError(
      "SECRET_DETECTED",
      "Pull request title contains sensitive credential patterns and was rejected.",
      422,
    );
  }

  const approvedPatches = params.patches.filter((p) => p.approvalStatus === "approved");
  const changedFileLines = (
    params.publication?.changedFiles.map(
      (f) => `- \`${f.operation.toUpperCase()}\` \`${sanitizeTextForPr(f.path)}\``,
    ) ??
    approvedPatches.map(
      (p) =>
        `- \`${p.operation.toUpperCase()}\` \`${sanitizeTextForPr(p.filePath)}\` (${p.sourceRole})`,
    )
  ).slice(0, 30);

  const patchRationaleLines = approvedPatches
    .filter((p) => Boolean(p.rationale))
    .map(
      (p) =>
        `- \`${sanitizeTextForPr(p.filePath)}\`: ${sanitizeTextForPr(p.rationale ?? "").slice(0, 240)}`,
    )
    .slice(0, 15);

  const reviewSection = params.codeReview
    ? [
        `- **Verdict**: \`${params.codeReview.verdict}\` (max severity: \`${params.codeReview.highestSeverity}\`)`,
        `- **Summary**: ${sanitizeTextForPr(params.codeReview.summary).slice(0, 400)}`,
        ...(params.codeReview.findings.length > 0
          ? params.codeReview.findings
              .slice(0, 8)
              .map(
                (f) =>
                  `  - [${f.severity}/${f.origin}] \`${sanitizeTextForPr(f.filePath)}\`: ${sanitizeTextForPr(f.title ?? "Finding")}`,
              )
          : ["  - No blocking findings recorded."]),
      ]
    : ["- **Code Review**: Not persisted for this run."];

  const sandboxSection = params.latestTestExecution
    ? [
        `- **Isolated Docker Sandbox Execution**: **Completed** (\`${params.latestTestExecution.status}\`) — execution \`${params.latestTestExecution.id}\``,
        `  - Command: \`${sanitizeTextForPr(params.latestTestExecution.command)}\``,
        `  - Results: \`${params.latestTestExecution.passedCount} passed\`, \`${params.latestTestExecution.failedCount} failed\`, \`${params.latestTestExecution.skippedCount} skipped\`${typeof params.latestTestExecution.durationMs === "number" ? ` (${params.latestTestExecution.durationMs} ms)` : ""}`,
      ]
    : [
        "- **Isolated Docker Sandbox Execution**: **Not executed** (no sandbox test execution record persisted for this run).",
      ];

  const proposedTestSummary = params.testerOutput
    ? `- **AI-Proposed Test Plan (Authoring Stage)**: ${params.testerOutput.testCases.length} test case(s) authored — ${sanitizeTextForPr(params.testerOutput.testSummary).slice(0, 280)}`
    : "- **AI-Proposed Test Plan**: No Tester output recorded.";

  const devImplSummary = params.developerOutput
    ? sanitizeTextForPr(params.developerOutput.implementationSummary).slice(0, 600)
    : "See approved patches listed below.";

  const regressionLines =
    params.developerOutput && params.developerOutput.potentialRegressions.length > 0
      ? params.developerOutput.potentialRegressions
          .slice(0, 6)
          .map((item) => `- ${sanitizeTextForPr(item).slice(0, 220)}`)
      : ["- None noted."];

  const lines = [
    "## Summary of Changes",
    sanitizeTextForPr(params.runPrompt).slice(0, 500),
    "",
    "## Implementation Details",
    devImplSummary,
    "",
    "### Potential Regressions & Notes",
    ...regressionLines,
    "",
    `## Files Changed (${changedFileLines.length})`,
    ...(changedFileLines.length > 0 ? changedFileLines : ["- No files recorded."]),
    ...(patchRationaleLines.length > 0
      ? ["", "### Approved Patch Rationales", ...patchRationaleLines]
      : []),
    "",
    "## Verification & Checks",
    ...reviewSection,
    ...sandboxSection,
    proposedTestSummary,
    "",
    "## ForgePilot Provenance",
    `- **Run ID**: \`${params.runId}\``,
    `- **Published Feature Branch**: \`${params.publication?.featureBranch ?? `forgepilot/run-${params.runId}`}\``,
    `- **Pinned Base Commit SHA**: \`${params.publication?.pinnedBaseCommitSha ?? "unavailable"}\``,
    `- **Published Commit SHA**: \`${params.publication?.createdCommitSha ?? "unavailable"}\``,
  ];

  const body = sanitizeTextForPr(lines.join("\n"));
  if (detectSecretInContent(body)) {
    throw new GitHubPullRequestError(
      "SECRET_DETECTED",
      "Generated pull request body contains sensitive credential patterns and was blocked.",
      422,
    );
  }
  return { title, body };
}

function mapPrGitHubApiError(error: GitHubApiError, actionLabel: string): GitHubPullRequestError {
  if (error.code === "GITHUB_PERMISSION_DENIED") {
    return new GitHubPullRequestError("GITHUB_PERMISSION_DENIED", error.message, 403);
  }
  if (error.code === "GITHUB_NOT_FOUND") {
    return new GitHubPullRequestError(
      "INVALID_PR_BRANCH",
      `Required GitHub resource was missing during ${actionLabel}: ${error.message}`,
      409,
    );
  }
  return new GitHubPullRequestError(
    "GITHUB_PR_FAILED",
    `GitHub API error during ${actionLabel}: ${error.message}`,
    error.statusCode >= 500 ? 502 : error.statusCode,
  );
}

function rawPrToRecord(params: {
  prRecordId?: string;
  runId: string;
  projectId: string;
  repositoryId: string;
  repositoryFullName: string;
  sourceBranch: string;
  targetBranch: string;
  publishedCommitSha: string;
  bundleDigest: string;
  rawPr: RawGitHubPullRequest;
  createdAt?: string;
}): GitHubPullRequestRecord {
  const nowIso = new Date().toISOString();
  return {
    prRecordId: params.prRecordId ?? `gh-pr-${params.rawPr.number}`,
    runId: params.runId,
    projectId: params.projectId,
    lifecycleStatus: "created",
    provider: "github",
    repositoryId: params.repositoryId,
    repositoryFullName: params.repositoryFullName,
    sourceBranch: params.sourceBranch,
    targetBranch: params.targetBranch,
    publishedCommitSha: params.publishedCommitSha,
    bundleDigest: params.bundleDigest,
    prNumber: params.rawPr.number,
    prUrl: params.rawPr.html_url,
    prState: resolveGitHubPrState(params.rawPr),
    draft: Boolean(params.rawPr.draft),
    title: sanitizeTextForPr(params.rawPr.title),
    body: sanitizeTextForPr(params.rawPr.body ?? ""),
    mergedAt: params.rawPr.merged_at ?? null,
    closedAt: params.rawPr.closed_at ?? null,
    createdAt: params.createdAt ?? nowIso,
    updatedAt: nowIso,
    errorCode: null,
    errorMessage: null,
  };
}

async function recordPullRequestStateMessage(params: {
  runId: string;
  projectId: string;
  userId: string;
  record: GitHubPullRequestRecord;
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
      messageType: GITHUB_PULL_REQUEST_MESSAGE_TYPE,
      content: redactSensitiveString(params.content),
      structuredPayload: params.record as unknown as Record<string, unknown>,
    });
}

/**
 * Returns PR readiness, drafted title/body preview, and any existing PR metadata for an owner's run.
 */
export async function getRunGitHubPullRequestStatus(
  userId: string,
  runId: string,
  options?: { syncRemote?: boolean; deps?: GitHubRepoServiceDeps },
): Promise<GitHubPullRequestOverview | null> {
  const db = getDb();
  const [runRow] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
    .limit(1);

  if (!runRow) {
    return null;
  }

  const [linkedRepo, taskRows, messageRows, patchRows, reviewRows, execRows] = await Promise.all([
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
    db
      .select()
      .from(codeReviews)
      .where(and(eq(codeReviews.runId, runId), eq(codeReviews.userId, userId)))
      .limit(1),
    db
      .select()
      .from(testExecutions)
      .where(and(eq(testExecutions.runId, runId), eq(testExecutions.userId, userId)))
      .orderBy(desc(testExecutions.createdAt))
      .limit(1),
  ]);

  const publication = extractLatestPublicationFromMessages(messageRows);
  let pullRequest = extractLatestPullRequestFromMessages(messageRows);

  if (
    options?.syncRemote &&
    linkedRepo &&
    publication?.status === "published" &&
    pullRequest?.prNumber
  ) {
    try {
      const client = await resolveClientForUser(userId, options.deps);
      const remotePr = await client.getPullRequest(
        linkedRepo.owner,
        linkedRepo.name,
        pullRequest.prNumber,
      );
      pullRequest = rawPrToRecord({
        prRecordId: pullRequest.prRecordId,
        runId,
        projectId: runRow.projectId,
        repositoryId: linkedRepo.id,
        repositoryFullName: linkedRepo.fullName,
        sourceBranch: pullRequest.sourceBranch,
        targetBranch: pullRequest.targetBranch,
        publishedCommitSha: pullRequest.publishedCommitSha,
        bundleDigest: pullRequest.bundleDigest,
        rawPr: remotePr.pullRequest,
        createdAt: pullRequest.createdAt,
      });
    } catch (error) {
      logger.warn("Remote PR status sync skipped after error", {
        runId,
        userId,
        error,
      });
    }
  }

  const devOutput =
    (taskRows.find((t) => t.role === "developer")?.outputPayload as { result?: DeveloperOutput })
      ?.result ?? null;
  const testerOutput =
    (taskRows.find((t) => t.role === "tester")?.outputPayload as { result?: TesterOutput })
      ?.result ?? null;

  const reviewRow = reviewRows[0] ?? null;
  const execRow = execRows[0] ?? null;

  const draft = buildPullRequestDraft({
    runId,
    runTitle: runRow.title,
    runPrompt: runRow.prompt,
    publication,
    patches: patchRows.map((p) => ({
      filePath: p.filePath,
      operation: p.operation,
      rationale: p.rationale,
      approvalStatus: p.approvalStatus,
      sourceRole: p.sourceRole,
    })),
    developerOutput: devOutput,
    codeReview: reviewRow
      ? {
          verdict: reviewRow.verdict,
          highestSeverity: reviewRow.highestSeverity,
          summary: reviewRow.summary,
          findings: reviewRow.findings ?? [],
        }
      : null,
    testerOutput,
    latestTestExecution: execRow
      ? {
          id: execRow.id,
          status: execRow.status,
          command: execRow.command,
          passedCount: execRow.passedCount,
          failedCount: execRow.failedCount,
          skippedCount: execRow.skippedCount,
          durationMs: execRow.durationMs,
        }
      : null,
  });

  const sourceBranch = publication?.featureBranch ?? `forgepilot/run-${runId}`;
  const targetBranch = publication?.baseBranch ?? linkedRepo?.defaultBranch ?? null;

  let blockingReason: string | null = null;
  if (!linkedRepo) {
    blockingReason = "No GitHub repository is linked to this project.";
  } else if (!publication) {
    blockingReason =
      "Publish approved patches to a GitHub feature branch (Phase D4) before creating a Pull Request.";
  } else if (publication.status === "failed") {
    blockingReason = `D4 branch publishing failed (${publication.errorMessage ?? "unknown error"}). Retry and complete publishing before creating a PR.`;
  } else if (publication.status !== "published" || !publication.createdCommitSha) {
    blockingReason = "D4 branch publishing is still in progress.";
  } else if (
    publication.repositoryId !== linkedRepo.id ||
    publication.repositoryFullName.toLowerCase() !== linkedRepo.fullName.toLowerCase()
  ) {
    blockingReason =
      "Published branch repository does not match the project's active connected repository.";
  }

  return {
    runId,
    projectId: runRow.projectId,
    repository: linkedRepo,
    sourceBranch,
    targetBranch,
    publishedCommitSha: publication?.createdCommitSha ?? null,
    publishStatus: publication?.status ?? null,
    readyToCreatePr:
      blockingReason === null && linkedRepo !== null && publication?.status === "published",
    blockingReason,
    suggestedTitle: draft.title,
    suggestedBody: draft.body,
    pullRequest,
  };
}

/**
 * Lists PR records persisted for an authenticated user's run (optionally syncing against GitHub
 * when `syncRemote` is true).
 */
export async function listRunGitHubPullRequests(
  userId: string,
  runId: string,
  options?: { syncRemote?: boolean; deps?: GitHubRepoServiceDeps },
): Promise<GitHubPullRequestRecord[] | null> {
  const db = getDb();
  const [runRow] = await db
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.userId, userId)))
    .limit(1);

  if (!runRow) {
    return null;
  }

  const [linkedRepo, messageRows] = await Promise.all([
    getProjectConnectedRepository(userId, runRow.projectId),
    db
      .select()
      .from(agentMessages)
      .where(and(eq(agentMessages.runId, runId), eq(agentMessages.userId, userId)))
      .orderBy(asc(agentMessages.createdAt)),
  ]);

  const publication = extractLatestPublicationFromMessages(messageRows);
  const persisted = extractPullRequestRecordsFromMessages(messageRows);

  const byNumber = new Map<number, GitHubPullRequestRecord>();
  for (const item of persisted) {
    if (item.prNumber !== null) {
      byNumber.set(item.prNumber, item);
    }
  }

  if (options?.syncRemote && linkedRepo && publication?.status === "published") {
    const client = await resolveClientForUser(userId, options.deps);
    const listed = await client.listPullRequests(linkedRepo.owner, linkedRepo.name, {
      head: `${linkedRepo.owner}:${publication.featureBranch}`,
      state: "all",
      perPage: 20,
    });
    for (const rawPr of listed.pullRequests) {
      if (rawPr.head.ref === publication.featureBranch) {
        byNumber.set(
          rawPr.number,
          rawPrToRecord({
            runId,
            projectId: runRow.projectId,
            repositoryId: linkedRepo.id,
            repositoryFullName: linkedRepo.fullName,
            sourceBranch: rawPr.head.ref,
            targetBranch: rawPr.base.ref,
            publishedCommitSha: publication.createdCommitSha ?? rawPr.head.sha,
            bundleDigest: publication.bundleDigest,
            rawPr,
          }),
        );
      }
    }
  }

  if (byNumber.size > 0) {
    return Array.from(byNumber.values()).sort((a, b) => (b.prNumber ?? 0) - (a.prNumber ?? 0));
  }
  return persisted;
}

/**
 * Creates (or reuses an active open) approval-gated GitHub Pull Request from a completed D4
 * published branch, requiring explicit human confirmation, run-scoped locking, non-empty diff
 * validation, duplicate/merged/closed PR checks, and checkpointed error recovery.
 */
export async function createPullRequestForPublishedRun(params: {
  userId: string;
  runId: string;
  confirmCreatePr: boolean;
  baseBranch?: string;
  title?: string;
  draft?: boolean;
  auditContext?: AuditRequestContext;
  deps?: GitHubRepoServiceDeps;
}): Promise<{
  pullRequest: GitHubPullRequestRecord;
  reused: boolean;
}> {
  if (params.confirmCreatePr !== true) {
    throw new GitHubPullRequestError(
      "GITHUB_PR_CONFIRMATION_REQUIRED",
      "Explicit user confirmation (confirmCreatePr: true) is required before creating a Pull Request.",
      400,
    );
  }

  const nowIso = new Date().toISOString();

  // Phase 1: Locked DB preflight — prevent concurrent duplicate PR creation under shared run lock
  const preflight = await getDb().transaction(async (tx) => {
    const [initialRun] = await tx
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.id, params.runId), eq(agentRuns.userId, params.userId)))
      .limit(1);

    if (!initialRun) {
      throw new GitHubPullRequestError("RUN_NOT_FOUND", "Orchestration run not found.", 404);
    }

    await acquireRunPatchLocks(tx, { runId: params.runId, userId: params.userId });

    const [
      runRow,
      project,
      linkedRepoRows,
      taskRows,
      messageRows,
      patchRows,
      reviewRows,
      execRows,
    ] = await Promise.all([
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
      tx
        .select()
        .from(codeReviews)
        .where(and(eq(codeReviews.runId, params.runId), eq(codeReviews.userId, params.userId)))
        .limit(1),
      tx
        .select()
        .from(testExecutions)
        .where(
          and(eq(testExecutions.runId, params.runId), eq(testExecutions.userId, params.userId)),
        )
        .orderBy(desc(testExecutions.createdAt))
        .limit(1),
    ]);

    if (!runRow || !project) {
      throw new GitHubPullRequestError(
        "RUN_NOT_FOUND",
        "Orchestration run or project not found.",
        404,
      );
    }

    const linkedRow = linkedRepoRows[0] ?? null;
    if (!linkedRow) {
      throw new GitHubPullRequestError(
        "PROJECT_REPOSITORY_NOT_LINKED",
        "No GitHub repository is linked to this project.",
        404,
      );
    }
    const linkedRepo: SanitizedConnectedRepository = serializeConnectedRepository(linkedRow);

    if (linkedRepo.permissions.pullRequests === false) {
      throw new GitHubPullRequestError(
        "GITHUB_PERMISSION_DENIED",
        "Linked GitHub repository permissions do not include pull request creation.",
        403,
      );
    }

    const publication = extractLatestPublicationFromMessages(messageRows);
    if (!publication) {
      throw new GitHubPullRequestError(
        "RUN_NOT_PUBLISHED",
        "Publish approved patches to a GitHub feature branch (Phase D4) before creating a Pull Request.",
        409,
      );
    }

    if (publication.status === "failed") {
      throw new GitHubPullRequestError(
        "D4_PUBLISH_FAILED",
        `Cannot create Pull Request because D4 branch publishing failed: ${publication.errorMessage ?? "unknown error"}.`,
        409,
      );
    }

    if (publication.status !== "published" || !publication.createdCommitSha) {
      throw new GitHubPullRequestError(
        "D4_PUBLISH_FAILED",
        "Cannot create Pull Request while D4 branch publishing is still in progress or missing commit SHA.",
        409,
      );
    }

    if (
      publication.repositoryId !== linkedRepo.id ||
      publication.repositoryFullName.toLowerCase() !== linkedRepo.fullName.toLowerCase()
    ) {
      throw new GitHubPullRequestError(
        "GITHUB_REPOSITORY_MISMATCH",
        "D4 published repository does not match the project's active connected repository.",
        409,
      );
    }

    const sourceBranch = publication.featureBranch;
    const targetBranch = params.baseBranch ?? publication.baseBranch;
    const branchCheck = githubBranchSchema.safeParse(targetBranch);
    if (!branchCheck.success) {
      throw new GitHubPullRequestError(
        "INVALID_PR_BRANCH",
        branchCheck.error.issues[0]?.message ?? "Invalid target branch name.",
        400,
      );
    }

    if (sourceBranch === branchCheck.data) {
      throw new GitHubPullRequestError(
        "INVALID_PR_BRANCH",
        "Source branch and target base branch cannot be the same branch.",
        400,
      );
    }

    const latestPr = extractLatestPullRequestFromMessages(messageRows);
    if (latestPr?.lifecycleStatus === "creating") {
      throw new GitHubPullRequestError(
        "GITHUB_PR_CREATION_IN_PROGRESS",
        "A GitHub Pull Request creation operation is already in progress for this run.",
        409,
      );
    }

    if (
      latestPr &&
      latestPr.lifecycleStatus === "created" &&
      latestPr.prState === "open" &&
      latestPr.prNumber !== null &&
      latestPr.repositoryId === linkedRepo.id &&
      latestPr.sourceBranch === sourceBranch &&
      latestPr.targetBranch === branchCheck.data &&
      latestPr.publishedCommitSha.toLowerCase() === publication.createdCommitSha.toLowerCase()
    ) {
      return {
        reused: true as const,
        pullRequest: latestPr,
      };
    }

    const devOutput =
      (
        taskRows.find((t) => t.role === "developer")?.outputPayload as {
          result?: DeveloperOutput;
        }
      )?.result ?? null;
    const testerOutput =
      (taskRows.find((t) => t.role === "tester")?.outputPayload as { result?: TesterOutput })
        ?.result ?? null;
    const reviewRow = reviewRows[0] ?? null;
    const execRow = execRows[0] ?? null;

    const draft = buildPullRequestDraft({
      runId: params.runId,
      runTitle: runRow.title,
      runPrompt: runRow.prompt,
      publication,
      patches: patchRows.map((p) => ({
        filePath: p.filePath,
        operation: p.operation,
        rationale: p.rationale,
        approvalStatus: p.approvalStatus,
        sourceRole: p.sourceRole,
      })),
      developerOutput: devOutput,
      codeReview: reviewRow
        ? {
            verdict: reviewRow.verdict,
            highestSeverity: reviewRow.highestSeverity,
            summary: reviewRow.summary,
            findings: reviewRow.findings ?? [],
          }
        : null,
      testerOutput,
      latestTestExecution: execRow
        ? {
            id: execRow.id,
            status: execRow.status,
            command: execRow.command,
            passedCount: execRow.passedCount,
            failedCount: execRow.failedCount,
            skippedCount: execRow.skippedCount,
            durationMs: execRow.durationMs,
          }
        : null,
      overrideTitle: params.title,
    });

    const creatingRecord: GitHubPullRequestRecord = {
      prRecordId: randomUUID(),
      runId: params.runId,
      projectId: runRow.projectId,
      lifecycleStatus: "creating",
      provider: "github",
      repositoryId: linkedRepo.id,
      repositoryFullName: linkedRepo.fullName,
      sourceBranch,
      targetBranch: branchCheck.data,
      publishedCommitSha: publication.createdCommitSha,
      bundleDigest: publication.bundleDigest,
      prNumber: null,
      prUrl: null,
      prState: null,
      draft: Boolean(params.draft),
      title: draft.title,
      body: draft.body,
      mergedAt: null,
      closedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      errorCode: null,
      errorMessage: null,
    };

    await tx.insert(agentMessages).values({
      runId: params.runId,
      projectId: runRow.projectId,
      userId: params.userId,
      senderRole: "coordinator",
      recipientRole: null,
      messageType: GITHUB_PULL_REQUEST_MESSAGE_TYPE,
      content: `Started Pull Request creation for ${linkedRepo.fullName} (${sourceBranch} -> ${branchCheck.data}).`,
      structuredPayload: creatingRecord as unknown as Record<string, unknown>,
    });

    return {
      reused: false as const,
      linkedRepo,
      owner: linkedRow.owner,
      name: linkedRow.name,
      projectId: runRow.projectId,
      publication,
      sourceBranch,
      targetBranch: branchCheck.data,
      creatingRecord,
    };
  });

  if (preflight.reused) {
    return {
      pullRequest: preflight.pullRequest,
      reused: true,
    };
  }

  const {
    linkedRepo,
    owner,
    name,
    projectId,
    publication,
    sourceBranch,
    targetBranch,
    creatingRecord,
  } = preflight;

  const publishedCommitSha = publication.createdCommitSha!;

  // Phase 2: Validate remote branches/diff, prevent duplicates across open/closed/merged, create PR
  let createdRawPr: RawGitHubPullRequest | null = null;
  try {
    const client = await resolveClientForUser(params.userId, params.deps);

    const repoInfo = await client.getRepository(owner, name).catch((err) => {
      if (err instanceof GitHubApiError) {
        if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
        throw mapPrGitHubApiError(err, `repository verification '${linkedRepo.fullName}'`);
      }
      throw err;
    });
    if (repoInfo.repository.permissions?.pull === false) {
      throw new GitHubPullRequestError(
        "GITHUB_PERMISSION_DENIED",
        `Your GitHub token lacks read access on '${linkedRepo.fullName}'.`,
        403,
      );
    }

    // 2a. Verify published feature branch exists and still points to the published commit SHA
    const sourceRef = await client.getRef(owner, name, `heads/${sourceBranch}`).catch((err) => {
      if (err instanceof GitHubApiError) {
        if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
        throw new GitHubPullRequestError(
          "INVALID_PR_BRANCH",
          `Published source branch '${sourceBranch}' does not exist on '${linkedRepo.fullName}'.`,
          409,
        );
      }
      throw err;
    });

    if (sourceRef.ref.object.sha.toLowerCase() !== publishedCommitSha.toLowerCase()) {
      throw new GitHubPullRequestError(
        "GITHUB_BRANCH_MISMATCH",
        `Source branch '${sourceBranch}' currently points to '${sourceRef.ref.object.sha.slice(0, 7)}' instead of expected D4 commit '${publishedCommitSha.slice(0, 7)}'.`,
        409,
      );
    }

    // 2b. Verify target base branch exists
    const targetBranchRes = await client.getBranch(owner, name, targetBranch).catch((err) => {
      if (err instanceof GitHubApiError) {
        if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
        throw new GitHubPullRequestError(
          "INVALID_PR_BRANCH",
          `Target base branch '${targetBranch}' was not found or is inaccessible on '${linkedRepo.fullName}'.`,
          409,
        );
      }
      throw err;
    });

    // 2c. Verify non-empty diff before creating or searching PR
    const compareRes = await client
      .compareCommits(owner, name, {
        base: targetBranchRes.branch.commit.sha,
        head: sourceRef.ref.object.sha,
      })
      .catch((err) => {
        if (err instanceof GitHubApiError) {
          if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
          throw mapPrGitHubApiError(err, `comparing '${targetBranch}'...${sourceBranch}`);
        }
        throw err;
      });

    // Check existing PRs FIRST when empty compare might be because PR was already merged!
    const existingList = await client
      .listPullRequests(owner, name, {
        head: `${owner}:${sourceBranch}`,
        base: targetBranch,
        state: "all",
        perPage: 20,
      })
      .catch((err) => {
        if (err instanceof GitHubApiError) {
          if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
          throw mapPrGitHubApiError(err, "searching existing pull requests");
        }
        throw err;
      });

    const matchingPrs = existingList.pullRequests.filter(
      (pr) => pr.head.ref === sourceBranch && pr.base.ref === targetBranch,
    );

    const openMatch = matchingPrs.find((pr) => resolveGitHubPrState(pr) === "open");
    if (openMatch) {
      const reusedRecord = rawPrToRecord({
        prRecordId: creatingRecord.prRecordId,
        runId: params.runId,
        projectId,
        repositoryId: linkedRepo.id,
        repositoryFullName: linkedRepo.fullName,
        sourceBranch,
        targetBranch,
        publishedCommitSha,
        bundleDigest: publication.bundleDigest,
        rawPr: openMatch,
        createdAt: creatingRecord.createdAt,
      });

      await Promise.all([
        recordPullRequestStateMessage({
          runId: params.runId,
          projectId,
          userId: params.userId,
          record: reusedRecord,
          content: `Reused existing open GitHub Pull Request #${openMatch.number} (${openMatch.html_url}).`,
        }),
        recordAuditLog(getDb(), {
          userId: params.userId,
          projectId,
          action: "github.pull_request_reused",
          resourceType: "agent_run",
          resourceId: params.runId,
          metadata: {
            repositoryId: linkedRepo.id,
            fullName: linkedRepo.fullName,
            sourceBranch,
            targetBranch,
            prNumber: openMatch.number,
            prState: "open",
          },
          context: params.auditContext,
        }),
      ]);

      return { pullRequest: reusedRecord, reused: true };
    }

    const mergedMatch = matchingPrs.find((pr) => resolveGitHubPrState(pr) === "merged");
    if (mergedMatch) {
      const mergedRecord = rawPrToRecord({
        prRecordId: creatingRecord.prRecordId,
        runId: params.runId,
        projectId,
        repositoryId: linkedRepo.id,
        repositoryFullName: linkedRepo.fullName,
        sourceBranch,
        targetBranch,
        publishedCommitSha,
        bundleDigest: publication.bundleDigest,
        rawPr: mergedMatch,
        createdAt: creatingRecord.createdAt,
      });
      await recordPullRequestStateMessage({
        runId: params.runId,
        projectId,
        userId: params.userId,
        record: mergedRecord,
        content: `Detected already-merged GitHub Pull Request #${mergedMatch.number}.`,
      });
      throw new GitHubPullRequestError(
        "GITHUB_PR_ALREADY_MERGED",
        `Pull Request #${mergedMatch.number} for '${sourceBranch}' -> '${targetBranch}' was already merged on GitHub.`,
        409,
      );
    }

    const closedMatch = matchingPrs.find((pr) => resolveGitHubPrState(pr) === "closed");
    if (closedMatch) {
      const closedRecord = rawPrToRecord({
        prRecordId: creatingRecord.prRecordId,
        runId: params.runId,
        projectId,
        repositoryId: linkedRepo.id,
        repositoryFullName: linkedRepo.fullName,
        sourceBranch,
        targetBranch,
        publishedCommitSha,
        bundleDigest: publication.bundleDigest,
        rawPr: closedMatch,
        createdAt: creatingRecord.createdAt,
      });
      await recordPullRequestStateMessage({
        runId: params.runId,
        projectId,
        userId: params.userId,
        record: closedRecord,
        content: `Detected previously closed Pull Request #${closedMatch.number}. Refusing duplicate PR creation.`,
      });
      throw new GitHubPullRequestError(
        "GITHUB_PR_CLOSED",
        `A closed Pull Request (#${closedMatch.number}) already exists for '${sourceBranch}' -> '${targetBranch}'. Reopen it on GitHub rather than creating a duplicate.`,
        409,
      );
    }

    if (
      compareRes.comparison.status === "identical" ||
      compareRes.comparison.status === "behind" ||
      compareRes.comparison.ahead_by === 0
    ) {
      throw new GitHubPullRequestError(
        "GITHUB_EMPTY_PR",
        `No commits exist on '${sourceBranch}' ahead of '${targetBranch}'. Cannot create an empty Pull Request.`,
        409,
      );
    }

    // 2d. Create Pull Request on GitHub
    const created = await client
      .createPullRequest(owner, name, {
        title: creatingRecord.title,
        head: sourceBranch,
        base: targetBranch,
        body: creatingRecord.body,
        draft: creatingRecord.draft,
      })
      .catch((err) => {
        if (err instanceof GitHubApiError) {
          if (err.code === "GITHUB_TOKEN_INVALID" || err.code === "GITHUB_RATE_LIMITED") throw err;
          throw mapPrGitHubApiError(err, "creating pull request");
        }
        throw err;
      });

    createdRawPr = created.pullRequest;
  } catch (error) {
    // Only record "failed" if this wasn't already a structured merged/closed checkpoint saved above
    const alreadyRecordedTerminalState =
      error instanceof GitHubPullRequestError &&
      (error.code === "GITHUB_PR_ALREADY_MERGED" || error.code === "GITHUB_PR_CLOSED");

    if (!alreadyRecordedTerminalState) {
      const errorCode =
        error instanceof GitHubPullRequestError ||
        error instanceof GitHubApiError ||
        error instanceof GitHubAuthError ||
        error instanceof GitHubRepoServiceError
          ? error.code
          : "GITHUB_PR_FAILED";
      const safeMessage =
        error instanceof Error
          ? redactSensitiveString(error.message)
          : "GitHub PR creation failed.";

      const failedRecord: GitHubPullRequestRecord = {
        ...creatingRecord,
        lifecycleStatus: "failed",
        errorCode,
        errorMessage: safeMessage,
        updatedAt: new Date().toISOString(),
      };

      await Promise.all([
        recordPullRequestStateMessage({
          runId: params.runId,
          projectId,
          userId: params.userId,
          record: failedRecord,
          content: `GitHub Pull Request creation failed (${errorCode}): ${safeMessage}`,
        }),
        recordAuditLog(getDb(), {
          userId: params.userId,
          projectId,
          action: "github.pull_request_failed",
          resourceType: "agent_run",
          resourceId: params.runId,
          metadata: {
            repositoryId: linkedRepo.id,
            fullName: linkedRepo.fullName,
            sourceBranch,
            targetBranch,
            errorCode,
          },
          context: params.auditContext,
        }),
      ]).catch((persistErr) => {
        logger.error("Failed persisting PR failure checkpoint", {
          runId: params.runId,
          userId: params.userId,
          error: persistErr,
        });
      });
    }

    throw error;
  }

  // Phase 3: Persist created PR metadata; NEVER swallow DB persistence errors as false success.
  // If persistence fails here, retrying will safely recover via `listPullRequests` in Step 2c!
  const finalRecord = rawPrToRecord({
    prRecordId: creatingRecord.prRecordId,
    runId: params.runId,
    projectId,
    repositoryId: linkedRepo.id,
    repositoryFullName: linkedRepo.fullName,
    sourceBranch,
    targetBranch,
    publishedCommitSha,
    bundleDigest: publication.bundleDigest,
    rawPr: createdRawPr,
    createdAt: creatingRecord.createdAt,
  });

  try {
    await Promise.all([
      recordPullRequestStateMessage({
        runId: params.runId,
        projectId,
        userId: params.userId,
        record: finalRecord,
        content: `Created GitHub Pull Request #${finalRecord.prNumber} (${finalRecord.prUrl}).`,
      }),
      recordAuditLog(getDb(), {
        userId: params.userId,
        projectId,
        action: "github.pull_request_created",
        resourceType: "agent_run",
        resourceId: params.runId,
        metadata: {
          repositoryId: linkedRepo.id,
          fullName: linkedRepo.fullName,
          sourceBranch,
          targetBranch,
          publishedCommitSha,
          prNumber: finalRecord.prNumber,
          prUrl: finalRecord.prUrl,
          prState: finalRecord.prState,
        },
        context: params.auditContext,
      }),
    ]);
  } catch (persistError) {
    logger.error("PR created on GitHub, but persistence failed; retry will recover via PR lookup", {
      runId: params.runId,
      projectId,
      prNumber: finalRecord.prNumber,
      error: persistError,
    });
    // Record best-effort failure status so subsequent retries are not stuck in "creating"
    await recordPullRequestStateMessage({
      runId: params.runId,
      projectId,
      userId: params.userId,
      record: {
        ...creatingRecord,
        lifecycleStatus: "failed",
        errorCode: "PR_PERSISTENCE_FAILED",
        errorMessage:
          "Pull Request was created on GitHub, but local persistence failed. Retry to sync.",
        updatedAt: new Date().toISOString(),
      },
      content: "PR created on GitHub but local persistence failed.",
    }).catch(() => {});

    throw persistError;
  }

  return {
    pullRequest: finalRecord,
    reused: false,
  };
}
