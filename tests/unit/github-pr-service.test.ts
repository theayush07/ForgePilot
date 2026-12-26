import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentMessages,
  agentRuns,
  agentTasks,
  codeReviews,
  connectedRepositories,
  generatedPatches,
  testExecutions,
} from "@/server/db/schema";
import {
  buildFeatureBranchName,
  GITHUB_PUBLISH_MESSAGE_TYPE,
} from "@/server/github/publish-service";

const { state, mockExecute, mockGetUserProjectById, mockRecordAuditLog } = vi.hoisted(() => ({
  state: {
    runs: [] as Array<Record<string, unknown>>,
    projects: [] as Array<Record<string, unknown>>,
    repos: [] as Array<Record<string, unknown>>,
    tasks: [] as Array<Record<string, unknown>>,
    messages: [] as Array<Record<string, unknown>>,
    patches: [] as Array<Record<string, unknown>>,
    reviews: [] as Array<Record<string, unknown>>,
    executions: [] as Array<Record<string, unknown>>,
    auditEvents: [] as Array<Record<string, unknown>>,
    failOnPrCreatedInsert: false,
  },
  mockExecute: vi.fn(),
  mockGetUserProjectById: vi.fn(),
  mockRecordAuditLog: vi.fn(),
}));

vi.mock("@/server/projects/service", () => ({
  getUserProjectById: mockGetUserProjectById,
}));

vi.mock("@/server/audit", () => ({
  recordAuditLog: mockRecordAuditLog,
}));

vi.mock("@/server/db", () => {
  const selectByTable = (table: unknown) => {
    let rows: Array<Record<string, unknown>> = [];
    if (table === agentRuns) rows = state.runs;
    else if (table === connectedRepositories) rows = state.repos;
    else if (table === agentTasks) rows = state.tasks;
    else if (table === agentMessages) rows = state.messages;
    else if (table === generatedPatches) rows = state.patches;
    else if (table === codeReviews) rows = state.reviews;
    else if (table === testExecutions) rows = state.executions;

    const thenable = {
      orderBy: () => thenable,
      limit: async (n: number) => rows.slice(0, n),
      then: (
        resolve: (value: Array<Record<string, unknown>>) => void,
        reject?: (reason: unknown) => void,
      ) => Promise.resolve(rows).then(resolve, reject),
    };

    return {
      where: () => thenable,
    };
  };

  const executor = {
    execute: mockExecute,
    select: () => ({
      from: (table: unknown) => selectByTable(table),
    }),
    insert: (table: unknown) => ({
      values: async (val: Record<string, unknown>) => {
        if (table === agentMessages) {
          const payload = val.structuredPayload as Record<string, unknown> | undefined;
          if (
            state.failOnPrCreatedInsert &&
            val.messageType === "github_pull_request" &&
            payload?.lifecycleStatus === "created"
          ) {
            state.failOnPrCreatedInsert = false;
            throw new Error("Simulated Neon insert failure after GitHub PR creation");
          }
          state.messages.push({
            id: `msg-${state.messages.length + 1}`,
            createdAt: new Date(Date.now() + state.messages.length * 10),
            ...val,
          });
        }
        return [val];
      },
    }),
  };

  return {
    getDb: () => ({
      ...executor,
      transaction: async (cb: (tx: typeof executor) => Promise<unknown>) => cb(executor),
    }),
  };
});

import { createGitHubRestClient } from "@/server/github/client";
import {
  createPullRequestForPublishedRun,
  getRunGitHubPullRequestStatus,
  GitHubPullRequestError,
  listRunGitHubPullRequests,
} from "@/server/github/pr-service";

const USER_ID = "user-alice";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const REPO_ID = "33333333-3333-4333-8333-333333333333";
const BASE_COMMIT_SHA = "a1b2c3d4e5f6789012345678901234567890abcd";
const PUBLISHED_COMMIT_SHA = "e1f2a3b4c5d6789012345678901234567890abcd";
const BASE_HEAD_SHA = "b1c2d3e4f5a6789012345678901234567890abcd";
const FEATURE_BRANCH = buildFeatureBranchName(RUN_ID);
const SECRET_TOKEN = "ghu_prSecretToken1234567890abcdef";

function seedPublishedFixture(options?: {
  publishStatus?: "published" | "failed" | "none";
  withTestExecution?: boolean;
  pullRequestsPermission?: boolean;
}) {
  const now = new Date("2026-12-26T12:00:00.000Z");
  state.projects = [
    {
      id: PROJECT_ID,
      userId: USER_ID,
      name: "Payments API",
      slug: "payments-api",
      defaultBranch: "main",
    },
  ];
  state.repos = [
    {
      id: REPO_ID,
      userId: USER_ID,
      projectId: PROJECT_ID,
      provider: "github",
      externalRepoId: "99001",
      owner: "acme",
      name: "payments-api",
      fullName: "acme/payments-api",
      defaultBranch: "main",
      isPrivate: true,
      permissions: {
        readContents: true,
        pullRequests: options?.pullRequestsPermission ?? true,
      },
      lastSyncedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ];
  state.runs = [
    {
      id: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      title: "Fix calculateDiscount percentage math",
      prompt: "Fix discount scaling and add boundary tests.",
      status: "completed",
      createdAt: now,
      updatedAt: now,
    },
  ];
  state.tasks = [
    {
      id: "task-dev",
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      role: "developer",
      status: "completed",
      outputPayload: {
        result: {
          implementationSummary: "Updated discount scaling to divide before multiplying.",
          affectedFiles: ["src/discount.ts"],
          patches: [],
          potentialRegressions: ["Preserve floating point precision."],
          recommendedDependencies: [],
          configurationChanges: [],
        },
      },
    },
    {
      id: "task-tester",
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      role: "tester",
      status: "completed",
      outputPayload: {
        result: {
          testSummary: "Proposed 6 boundary unit tests.",
          testCases: [
            {
              name: "boundary",
              testType: "unit",
              description: "0%",
              expectedResult: "0",
              priority: "high",
            },
          ],
          proposedTestFiles: [],
          edgeCases: ["negative zero"],
          regressionRisks: [],
        },
      },
    },
  ];
  state.patches = [
    {
      id: "patch-1",
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      filePath: "src/discount.ts",
      operation: "update",
      rationale: "Avoid overflow and scale percent safely.",
      approvalStatus: "approved",
      sourceRole: "developer",
      createdAt: now,
    },
  ];
  state.reviews = [
    {
      id: "rev-1",
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      verdict: "approved",
      highestSeverity: "info",
      summary: "All numeric invariants and negative-zero checks verified.",
      findings: [],
    },
  ];
  state.executions = options?.withTestExecution
    ? [
        {
          id: "exec-1",
          runId: RUN_ID,
          projectId: PROJECT_ID,
          userId: USER_ID,
          command: "vitest run src/discount.test.ts",
          status: "passed",
          passedCount: 6,
          failedCount: 0,
          skippedCount: 0,
          durationMs: 142,
          createdAt: now,
        },
      ]
    : [];

  state.messages = [];
  const pubMode = options?.publishStatus ?? "published";
  if (pubMode !== "none") {
    state.messages.push({
      id: "msg-pub-1",
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      senderRole: "coordinator",
      recipientRole: null,
      messageType: GITHUB_PUBLISH_MESSAGE_TYPE,
      content: "Published branch.",
      structuredPayload: {
        publishId: "pub-1",
        runId: RUN_ID,
        projectId: PROJECT_ID,
        status: pubMode,
        provider: "github",
        repositoryId: REPO_ID,
        repositoryFullName: "acme/payments-api",
        baseBranch: "main",
        pinnedBaseCommitSha: BASE_COMMIT_SHA,
        remoteBaseHeadSha: BASE_COMMIT_SHA,
        featureBranch: FEATURE_BRANCH,
        branchCreated: true,
        approvedPatchIds: ["patch-1"],
        bundleDigest: "d".repeat(64),
        changedFiles: [{ path: "src/discount.ts", operation: "update", blobSha: "f".repeat(40) }],
        createdTreeSha: "c".repeat(40),
        createdCommitSha: pubMode === "published" ? PUBLISHED_COMMIT_SHA : null,
        commitUrl:
          pubMode === "published"
            ? `https://github.com/acme/payments-api/commit/${PUBLISHED_COMMIT_SHA}`
            : null,
        branchUrl: `https://github.com/acme/payments-api/tree/${FEATURE_BRANCH}`,
        lastCompletedStep: pubMode === "published" ? "completed" : "tree_created",
        errorCode: pubMode === "failed" ? "GITHUB_CONCURRENT_BRANCH_UPDATE" : null,
        errorMessage: pubMode === "failed" ? "Remote branch moved" : null,
        startedAt: now.toISOString(),
        updatedAt: now.toISOString(),
        completedAt: pubMode === "published" ? now.toISOString() : null,
      },
      createdAt: now,
    });
  }
}

function buildMockGitHub(overrides?: {
  missingSourceBranch?: boolean;
  sourceShaMismatch?: boolean;
  missingTargetBranch?: boolean;
  emptyCompare?: boolean;
  existingPrs?: Array<{
    number: number;
    state: "open" | "closed";
    merged?: boolean;
    merged_at?: string | null;
    closed_at?: string | null;
    title?: string;
  }>;
  createPrErrorStatus?: number;
  rateLimitOnList?: boolean;
  permissionDeniedOnRepo?: boolean;
}) {
  const createPrBodies: Array<Record<string, unknown>> = [];
  const serverPrs = [...(overrides?.existingPrs ?? [])];

  const mockFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;

    if (url.pathname === "/repos/acme/payments-api" && method === "GET") {
      if (overrides?.permissionDeniedOnRepo) {
        return new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 });
      }
      return new Response(
        JSON.stringify({
          id: 99001,
          name: "payments-api",
          full_name: "acme/payments-api",
          private: true,
          default_branch: "main",
          owner: { login: "acme" },
          permissions: { pull: true, push: true },
        }),
        { status: 200 },
      );
    }

    if (url.pathname.startsWith("/repos/acme/payments-api/git/ref/heads/") && method === "GET") {
      if (overrides?.missingSourceBranch) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          ref: `refs/heads/${FEATURE_BRANCH}`,
          object: {
            type: "commit",
            sha: overrides?.sourceShaMismatch ? "9".repeat(40) : PUBLISHED_COMMIT_SHA,
          },
        }),
        { status: 200 },
      );
    }

    if (url.pathname === "/repos/acme/payments-api/branches/main" && method === "GET") {
      if (overrides?.missingTargetBranch) {
        return new Response(JSON.stringify({ message: "Branch not found" }), { status: 404 });
      }
      return new Response(
        JSON.stringify({ name: "main", protected: true, commit: { sha: BASE_HEAD_SHA } }),
        { status: 200 },
      );
    }

    if (url.pathname.startsWith("/repos/acme/payments-api/compare/") && method === "GET") {
      if (overrides?.emptyCompare) {
        return new Response(JSON.stringify({ status: "identical", ahead_by: 0, behind_by: 0 }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ status: "ahead", ahead_by: 1, behind_by: 0 }), {
        status: 200,
      });
    }

    if (url.pathname === "/repos/acme/payments-api/pulls" && method === "GET") {
      if (overrides?.rateLimitOnList) {
        return new Response(JSON.stringify({ message: "Rate limit exceeded" }), {
          status: 429,
          headers: { "retry-after": "45", "x-ratelimit-remaining": "0" },
        });
      }
      return new Response(
        JSON.stringify(
          serverPrs.map((p) => ({
            id: 1000 + p.number,
            number: p.number,
            state: p.state,
            title: p.title ?? "feat(forgepilot): Fix calculateDiscount percentage math",
            body: "PR body",
            html_url: `https://github.com/acme/payments-api/pull/${p.number}`,
            draft: false,
            merged_at: p.merged_at ?? (p.merged ? "2026-12-26T12:10:00.000Z" : null),
            closed_at: p.closed_at ?? (p.state === "closed" ? "2026-12-26T12:10:00.000Z" : null),
            head: { ref: FEATURE_BRANCH, sha: PUBLISHED_COMMIT_SHA },
            base: { ref: "main", sha: BASE_HEAD_SHA },
          })),
        ),
        { status: 200 },
      );
    }

    if (url.pathname === "/repos/acme/payments-api/pulls" && method === "POST") {
      if (overrides?.createPrErrorStatus) {
        return new Response(
          JSON.stringify({ message: `GitHub PR error with Bearer ${SECRET_TOKEN}` }),
          { status: overrides.createPrErrorStatus },
        );
      }
      createPrBodies.push(body ?? {});
      const num = 77 + serverPrs.length;
      serverPrs.push({
        number: num,
        state: "open",
        title: String(body?.title ?? ""),
      });
      return new Response(
        JSON.stringify({
          id: 2000 + num,
          number: num,
          state: "open",
          title: String(body?.title ?? ""),
          body: String(body?.body ?? ""),
          html_url: `https://github.com/acme/payments-api/pull/${num}`,
          draft: Boolean(body?.draft),
          merged: false,
          merged_at: null,
          closed_at: null,
          head: { ref: FEATURE_BRANCH, sha: PUBLISHED_COMMIT_SHA },
          base: { ref: "main", sha: BASE_HEAD_SHA },
        }),
        { status: 201 },
      );
    }

    const singlePrMatch = /^\/repos\/acme\/payments-api\/pulls\/(\d+)$/.exec(url.pathname);
    if (singlePrMatch && method === "GET") {
      const targetNum = Number(singlePrMatch[1]);
      const match = serverPrs.find((p) => p.number === targetNum);
      if (!match) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          id: 1000 + match.number,
          number: match.number,
          state: match.state,
          title: match.title ?? "feat(forgepilot): Fix calculateDiscount percentage math",
          body: "PR body",
          html_url: `https://github.com/acme/payments-api/pull/${match.number}`,
          draft: false,
          merged: Boolean(match.merged || match.merged_at),
          merged_at: match.merged_at ?? (match.merged ? "2026-12-26T12:10:00.000Z" : null),
          closed_at:
            match.closed_at ?? (match.state === "closed" ? "2026-12-26T12:10:00.000Z" : null),
          head: { ref: FEATURE_BRANCH, sha: PUBLISHED_COMMIT_SHA },
          base: { ref: "main", sha: BASE_HEAD_SHA },
        }),
        { status: 200 },
      );
    }

    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  }) as unknown as typeof fetch;

  return {
    createPrBodies,
    serverPrs,
    deps: {
      getAccessTokenFn: vi.fn().mockResolvedValue(SECRET_TOKEN),
      createClientFn: (t: string) => createGitHubRestClient({ accessToken: t, fetchFn: mockFetch }),
    },
  };
}

describe("Phase D5 GitHub Pull Request Service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.runs = [];
    state.projects = [];
    state.repos = [];
    state.tasks = [];
    state.messages = [];
    state.patches = [];
    state.reviews = [];
    state.executions = [];
    state.auditEvents = [];
    state.failOnPrCreatedInsert = false;

    mockRecordAuditLog.mockImplementation(async (_db: unknown, event: Record<string, unknown>) => {
      state.auditEvents.push(event);
    });
    mockGetUserProjectById.mockImplementation(async (userId: string, projectId: string) => {
      return state.projects.find((p) => p.id === projectId && p.userId === userId) ?? null;
    });
  });

  it("creates an approval-gated Pull Request with sanitized description, test distinction, and duplicate prevention", async () => {
    seedPublishedFixture({ withTestExecution: true });
    const gh = buildMockGitHub();

    const created = await createPullRequestForPublishedRun({
      userId: USER_ID,
      runId: RUN_ID,
      confirmCreatePr: true,
      deps: gh.deps,
    });

    expect(created.reused).toBe(false);
    expect(created.pullRequest.prNumber).toBe(77);
    expect(created.pullRequest.prState).toBe("open");
    expect(created.pullRequest.prUrl).toBe("https://github.com/acme/payments-api/pull/77");
    expect(created.pullRequest.body).toContain("Completed");
    expect(created.pullRequest.body).toContain("6 passed");
    expect(created.pullRequest.body).toContain(PUBLISHED_COMMIT_SHA);
    expect(gh.createPrBodies).toHaveLength(1);
    expect(state.auditEvents.some((e) => e.action === "github.pull_request_created")).toBe(true);

    // Duplicate call reuses persisted open PR without hitting POST /pulls again
    const reused = await createPullRequestForPublishedRun({
      userId: USER_ID,
      runId: RUN_ID,
      confirmCreatePr: true,
      deps: gh.deps,
    });
    expect(reused.reused).toBe(true);
    expect(reused.pullRequest.prNumber).toBe(77);
    expect(gh.createPrBodies).toHaveLength(1);

    // Remote PR merge status sync accurately updates open -> merged in status overview & listing
    gh.serverPrs[0]!.state = "closed";
    gh.serverPrs[0]!.merged = true;
    const syncedOverview = await getRunGitHubPullRequestStatus(USER_ID, RUN_ID, {
      syncRemote: true,
      deps: gh.deps,
    });
    expect(syncedOverview?.pullRequest?.prState).toBe("merged");

    const listed = await listRunGitHubPullRequests(USER_ID, RUN_ID, {
      syncRemote: true,
      deps: gh.deps,
    });
    expect(listed?.[0]?.prState).toBe("merged");
  });

  it("distinguishes unexecuted sandbox tests vs completed runs and redacts secrets in PR descriptions", async () => {
    seedPublishedFixture({ withTestExecution: false });
    state.runs[0]!.prompt = `Fix endpoint leak ghp_123456789012345678901234567890 safely`;
    const gh = buildMockGitHub();

    const result = await createPullRequestForPublishedRun({
      userId: USER_ID,
      runId: RUN_ID,
      confirmCreatePr: true,
      deps: gh.deps,
    });
    expect(result.pullRequest.body).toContain("Not executed");
    expect(result.pullRequest.body).toContain("Proposed 6 boundary unit tests");
    expect(result.pullRequest.body).not.toContain("ghp_123456789012345678901234567890");
    expect(result.pullRequest.body).toContain("[REDACTED_GITHUB_TOKEN]");
  });

  it("reuses existing open PR on GitHub and blocks creating duplicates for closed or merged PRs", async () => {
    // 1. Existing open PR on GitHub (not yet in DB messages) is reused cleanly
    seedPublishedFixture();
    const openGh = buildMockGitHub({
      existingPrs: [{ number: 42, state: "open", title: "Existing PR" }],
    });
    const openRes = await createPullRequestForPublishedRun({
      userId: USER_ID,
      runId: RUN_ID,
      confirmCreatePr: true,
      deps: openGh.deps,
    });
    expect(openRes.reused).toBe(true);
    expect(openRes.pullRequest.prNumber).toBe(42);
    expect(openGh.createPrBodies).toHaveLength(0);

    // 2. Existing merged PR rejects with 409 GITHUB_PR_ALREADY_MERGED and preserves merged status
    seedPublishedFixture();
    const mergedGh = buildMockGitHub({
      existingPrs: [{ number: 55, state: "closed", merged: true }],
    });
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: mergedGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_PR_ALREADY_MERGED", statusCode: 409 });
    expect(mergedGh.createPrBodies).toHaveLength(0);

    // 3. Existing closed unmerged PR rejects with 409 GITHUB_PR_CLOSED without duplicate
    seedPublishedFixture();
    const closedGh = buildMockGitHub({
      existingPrs: [{ number: 56, state: "closed", merged: false }],
    });
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: closedGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_PR_CLOSED", statusCode: 409 });
    expect(closedGh.createPrBodies).toHaveLength(0);
  });

  it("enforces confirmation, D4 publish gate, ownership, concurrency lock, invalid/empty branches, permissions, and rate limits", async () => {
    seedPublishedFixture();
    const gh = buildMockGitHub();

    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: false,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_PR_CONFIRMATION_REQUIRED", statusCode: 400 });

    await expect(
      createPullRequestForPublishedRun({
        userId: "user-mallory",
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "RUN_NOT_FOUND", statusCode: 404 });

    // Unpublished D4 run rejected
    seedPublishedFixture({ publishStatus: "none" });
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "RUN_NOT_PUBLISHED", statusCode: 409 });

    // Failed D4 run rejected
    seedPublishedFixture({ publishStatus: "failed" });
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "D4_PUBLISH_FAILED", statusCode: 409 });

    // Missing pullRequests permission
    seedPublishedFixture({ pullRequestsPermission: false });
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_PERMISSION_DENIED", statusCode: 403 });

    // Concurrent PR creation already in progress rejected
    seedPublishedFixture();
    state.messages.push({
      id: "msg-creating",
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      senderRole: "coordinator",
      messageType: "github_pull_request",
      content: "Creating",
      structuredPayload: {
        prRecordId: "pr-inflight",
        runId: RUN_ID,
        projectId: PROJECT_ID,
        lifecycleStatus: "creating",
        provider: "github",
        repositoryId: REPO_ID,
        repositoryFullName: "acme/payments-api",
        sourceBranch: FEATURE_BRANCH,
        targetBranch: "main",
        publishedCommitSha: PUBLISHED_COMMIT_SHA,
        bundleDigest: "d".repeat(64),
        prNumber: null,
        prUrl: null,
        prState: null,
        draft: false,
        title: "WIP",
        body: "",
        mergedAt: null,
        closedAt: null,
        createdAt: "2026-12-26T12:00:00.000Z",
        updatedAt: "2026-12-26T12:00:00.000Z",
        errorCode: null,
        errorMessage: null,
      },
    });
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_PR_CREATION_IN_PROGRESS", statusCode: 409 });

    // Missing source branch, missing target branch, empty PR compare, rate limit, repo permission
    seedPublishedFixture();
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: buildMockGitHub({ missingSourceBranch: true }).deps,
      }),
    ).rejects.toMatchObject({ code: "INVALID_PR_BRANCH", statusCode: 409 });

    seedPublishedFixture();
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: buildMockGitHub({ missingTargetBranch: true }).deps,
      }),
    ).rejects.toMatchObject({ code: "INVALID_PR_BRANCH", statusCode: 409 });

    seedPublishedFixture();
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: buildMockGitHub({ emptyCompare: true }).deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_EMPTY_PR", statusCode: 409 });

    seedPublishedFixture();
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: buildMockGitHub({ rateLimitOnList: true }).deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED", statusCode: 429 });
  });

  it("handles GitHub API errors and persistence failures cleanly without false success, leaking tokens, or duplicate PRs on retry", async () => {
    seedPublishedFixture();
    const errGh = buildMockGitHub({ createPrErrorStatus: 500 });
    let capturedErr: unknown;
    try {
      await createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: errGh.deps,
      });
    } catch (e) {
      capturedErr = e;
    }
    expect(capturedErr).toBeInstanceOf(GitHubPullRequestError);
    expect((capturedErr as Error).message).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(state.messages)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(state.auditEvents)).not.toContain(SECRET_TOKEN);

    // Persistence failure AFTER GitHub PR creation fails closed (never reports false success),
    // and retry safely finds + persists the created PR #77 without opening PR #78!
    seedPublishedFixture();
    state.failOnPrCreatedInsert = true;
    const partialGh = buildMockGitHub();

    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: partialGh.deps,
      }),
    ).rejects.toThrow("Simulated Neon insert failure");
    expect(partialGh.createPrBodies).toHaveLength(1);

    const recovered = await createPullRequestForPublishedRun({
      userId: USER_ID,
      runId: RUN_ID,
      confirmCreatePr: true,
      deps: partialGh.deps,
    });
    expect(recovered.reused).toBe(true);
    expect(recovered.pullRequest.prNumber).toBe(77);
    expect(recovered.pullRequest.lifecycleStatus).toBe("created");
    expect(partialGh.createPrBodies).toHaveLength(1);
  });
});
