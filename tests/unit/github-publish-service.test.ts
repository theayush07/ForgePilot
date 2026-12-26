import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateNormalizedUnifiedDiff } from "@/lib/diff-utils";
import type { DeveloperOutput, TesterOutput } from "@/server/agents/agent-schemas";
import {
  agentMessages,
  agentRuns,
  agentTasks,
  connectedRepositories,
  generatedPatches,
} from "@/server/db/schema";
import { sha256Hex } from "@/server/execution/workspace-manager";

const { state, mockExecute, mockGetUserProjectById, mockRecordAuditLog } = vi.hoisted(() => ({
  state: {
    runs: [] as Array<Record<string, unknown>>,
    projects: [] as Array<Record<string, unknown>>,
    repos: [] as Array<Record<string, unknown>>,
    tasks: [] as Array<Record<string, unknown>>,
    messages: [] as Array<Record<string, unknown>>,
    patches: [] as Array<Record<string, unknown>>,
    auditEvents: [] as Array<Record<string, unknown>>,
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
    execute: (q: unknown) => mockExecute(q),
    select: () => ({
      from: (table: unknown) => selectByTable(table),
    }),
    insert: (table: unknown) => ({
      values: async (val: Record<string, unknown>) => {
        if (table === agentMessages) {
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
  buildFeatureBranchName,
  getRunGitHubPublishStatus,
  GitHubPublishError,
  publishApprovedRunToGitHub,
} from "@/server/github/publish-service";

const USER_ID = "user-alice";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const REPO_ID = "33333333-3333-4333-8333-333333333333";
const DEV_TASK_ID = "44444444-4444-4444-8444-444444444444";
const TESTER_TASK_ID = "55555555-5555-4555-8555-555555555555";
const PATCH_DEV_UPDATE_ID = "66666666-6666-4666-8666-666666666666";
const PATCH_DEV_CREATE_ID = "77777777-7777-4777-8777-777777777777";
const PATCH_TESTER_UPDATE_ID = "88888888-8888-4888-8888-888888888888";

const BASE_COMMIT_SHA = "a1b2c3d4e5f6789012345678901234567890abcd";
const REMOTE_HEAD_SHA = "b1c2d3e4f5a6789012345678901234567890abcd";
const BASE_TREE_SHA = "c1d2e3f4a5b6789012345678901234567890abcd";
const NEW_TREE_SHA = "d1e2f3a4b5c6789012345678901234567890abcd";
const NEW_COMMIT_SHA = "e1f2a3b4c5d6789012345678901234567890abcd";
const SECRET_TOKEN = "ghu_publishSecretToken1234567890";

const ORIG_DISCOUNT =
  "export function calculateDiscount(price: number, discountPercent: number): number {\n  return price - price * discountPercent;\n}\n";
const NEW_DISCOUNT =
  "export function calculateDiscount(price: number, discountPercent: number): number {\n  return price - price * (discountPercent / 100);\n}\n";
const DEV_TEST_CONTENT =
  'import { expect, it } from "vitest";\nit("computes", () => {\n  expect(1).toBe(1);\n});\n';
const TESTER_TEST_CONTENT =
  'import { expect, it } from "vitest";\nit("computes", () => {\n  expect(1).toBe(1);\n});\nit("checks boundary", () => {\n  expect(2).toBe(2);\n});\n';

const DIFF_DEV_UPDATE = generateNormalizedUnifiedDiff({
  filePath: "src/discount.ts",
  operation: "update",
  originalContent: ORIG_DISCOUNT,
  proposedContent: NEW_DISCOUNT,
});
const DIFF_DEV_CREATE = generateNormalizedUnifiedDiff({
  filePath: "src/discount.test.ts",
  operation: "create",
  originalContent: null,
  proposedContent: DEV_TEST_CONTENT,
});
const DIFF_TESTER_UPDATE = generateNormalizedUnifiedDiff({
  filePath: "src/discount.test.ts",
  operation: "update",
  originalContent: DEV_TEST_CONTENT,
  proposedContent: TESTER_TEST_CONTENT,
});

function seedApprovedFixture() {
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
      permissions: { readContents: true, pullRequests: true },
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
      title: "Fix calculateDiscount math and tests",
      prompt: "Fix discount percentage math and add comprehensive unit tests.",
      status: "completed",
      summary: "Done",
      errorMessage: null,
      tokenUsage: null,
      startedAt: now,
      completedAt: now,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const devOutput: DeveloperOutput = {
    implementationSummary: "Fixed calculateDiscount percentage scaling and added initial test.",
    affectedFiles: ["src/discount.ts", "src/discount.test.ts"],
    patches: [
      {
        filePath: "src/discount.ts",
        operation: "update",
        unifiedDiff: DIFF_DEV_UPDATE,
        rationale: "Divide discountPercent by 100.",
        riskLevel: "low",
        relatedTasks: ["task-1"],
      },
      {
        filePath: "src/discount.test.ts",
        operation: "create",
        unifiedDiff: DIFF_DEV_CREATE,
        rationale: "Add initial unit test.",
        riskLevel: "low",
        relatedTasks: ["task-1"],
      },
    ],
    potentialRegressions: ["None expected."],
    recommendedDependencies: [],
    configurationChanges: [],
  };

  const testerOutput: TesterOutput = {
    testSummary: "Added boundary assertions.",
    testCases: [
      {
        name: "boundary check",
        testType: "unit",
        description: "Checks boundary discount calculation.",
        expectedResult: "Passes cleanly.",
        priority: "high",
      },
    ],
    proposedTestFiles: [
      {
        filePath: "src/discount.test.ts",
        operation: "update",
        fileContent: TESTER_TEST_CONTENT,
        unifiedDiff: DIFF_TESTER_UPDATE,
        rationale: "Extend test assertions.",
        verificationStatus: "changed",
        baseSha256: sha256Hex(DEV_TEST_CONTENT),
        proposedSha256: sha256Hex(TESTER_TEST_CONTENT),
      },
    ],
    verifiedUnchangedFiles: [],
    noChangesNeeded: false,
    verificationOutcome: "changes_proposed",
    edgeCases: ["0% and 100% discount"],
    regressionRisks: ["None"],
  };

  state.tasks = [
    {
      id: DEV_TASK_ID,
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      role: "developer",
      status: "completed",
      outputPayload: { result: devOutput },
    },
    {
      id: TESTER_TASK_ID,
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      role: "tester",
      status: "completed",
      outputPayload: { result: testerOutput },
    },
  ];

  state.messages = [
    {
      id: "msg-src-1",
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      senderRole: "coordinator",
      recipientRole: "developer",
      messageType: "source_context",
      content: "Attached source context.",
      structuredPayload: {
        sourceFiles: [
          {
            path: "src/discount.ts",
            content: ORIG_DISCOUNT,
            language: "typescript",
            sizeBytes: Buffer.byteLength(ORIG_DISCOUNT, "utf8"),
          },
        ],
        repositoryContext: {
          provider: "github",
          repositoryId: REPO_ID,
          fullName: "acme/payments-api",
          branch: "main",
          commitSha: BASE_COMMIT_SHA,
          selectedPaths: ["src/discount.ts"],
        },
      },
      createdAt: now,
    },
  ];

  state.patches = [
    {
      id: PATCH_DEV_UPDATE_ID,
      runId: RUN_ID,
      taskId: DEV_TASK_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      filePath: "src/discount.ts",
      unifiedDiff: DIFF_DEV_UPDATE,
      rationale: "Fix percentage.",
      approvalStatus: "approved",
      approvedByUserId: USER_ID,
      approvedAt: now,
      createdAt: new Date(now.getTime() + 100),
      updatedAt: now,
      sourceRole: "developer",
      operation: "update",
      sequenceOrder: 0,
      baseSha256: sha256Hex(ORIG_DISCOUNT),
      proposedSha256: sha256Hex(NEW_DISCOUNT),
    },
    {
      id: PATCH_DEV_CREATE_ID,
      runId: RUN_ID,
      taskId: DEV_TASK_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      filePath: "src/discount.test.ts",
      unifiedDiff: DIFF_DEV_CREATE,
      rationale: "Create test file.",
      approvalStatus: "approved",
      approvedByUserId: USER_ID,
      approvedAt: now,
      createdAt: new Date(now.getTime() + 200),
      updatedAt: now,
      sourceRole: "developer",
      operation: "create",
      sequenceOrder: 1,
      baseSha256: null,
      proposedSha256: sha256Hex(DEV_TEST_CONTENT),
    },
    {
      id: PATCH_TESTER_UPDATE_ID,
      runId: RUN_ID,
      taskId: TESTER_TASK_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      filePath: "src/discount.test.ts",
      unifiedDiff: DIFF_TESTER_UPDATE,
      rationale: "Extend test assertions.",
      approvalStatus: "approved",
      approvedByUserId: USER_ID,
      approvedAt: now,
      createdAt: new Date(now.getTime() + 300),
      updatedAt: now,
      sourceRole: "tester",
      operation: "update",
      sequenceOrder: 2,
      baseSha256: sha256Hex(DEV_TEST_CONTENT),
      proposedSha256: sha256Hex(TESTER_TEST_CONTENT),
    },
  ];
}

function buildMockGitHubDeps(overrides?: {
  pushPermission?: boolean;
  branchHeadSha?: string;
  compareStatus?: "identical" | "ahead" | "behind" | "diverged";
  remoteDiscountBlobSha?: string;
  existingFeatureBranchSha?: string | null;
  liveRefShaBeforeUpdate?: string | null;
  rateLimitedOnCreateBlob?: boolean;
  failUpdateRefCount?: number;
  serverErrorWithToken?: boolean;
}) {
  const calls: Array<{ method: string; url: string; body?: unknown }> = [];
  const createdCommits: string[] = [];
  const createdBranches: string[] = [];
  let blobIdx = 0;
  let updateRefFailures = overrides?.failUpdateRefCount ?? 0;
  const featureBranch = buildFeatureBranchName(RUN_ID);
  let currentFeatureRefSha: string | null = overrides?.existingFeatureBranchSha ?? null;
  let getRefCount = 0;

  const mockFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url: url.pathname, body });

    if (url.pathname === "/repos/acme/payments-api" && method === "GET") {
      return new Response(
        JSON.stringify({
          id: 99001,
          name: "payments-api",
          full_name: "acme/payments-api",
          private: true,
          default_branch: "main",
          owner: { login: "acme" },
          permissions: {
            pull: true,
            push: overrides?.pushPermission ?? true,
          },
        }),
        { status: 200 },
      );
    }

    if (url.pathname === "/repos/acme/payments-api/branches/main" && method === "GET") {
      return new Response(
        JSON.stringify({
          name: "main",
          protected: true,
          commit: { sha: overrides?.branchHeadSha ?? BASE_COMMIT_SHA },
        }),
        { status: 200 },
      );
    }

    if (url.pathname.startsWith("/repos/acme/payments-api/compare/") && method === "GET") {
      const status = overrides?.compareStatus ?? "identical";
      return new Response(
        JSON.stringify({
          status,
          ahead_by: status === "ahead" ? 1 : 0,
          behind_by: status === "behind" || status === "diverged" ? 1 : 0,
        }),
        { status: 200 },
      );
    }

    if (
      url.pathname === `/repos/acme/payments-api/git/commits/${BASE_COMMIT_SHA}` &&
      method === "GET"
    ) {
      return new Response(
        JSON.stringify({
          sha: BASE_COMMIT_SHA,
          tree: { sha: BASE_TREE_SHA },
          parents: [],
        }),
        { status: 200 },
      );
    }

    if (
      url.pathname === `/repos/acme/payments-api/git/commits/${NEW_COMMIT_SHA}` &&
      method === "GET"
    ) {
      return new Response(
        JSON.stringify({
          sha: NEW_COMMIT_SHA,
          tree: { sha: NEW_TREE_SHA },
          parents: [{ sha: BASE_COMMIT_SHA }],
          html_url: `https://github.com/acme/payments-api/commit/${NEW_COMMIT_SHA}`,
        }),
        { status: 200 },
      );
    }

    if (
      url.pathname === `/repos/acme/payments-api/git/trees/${BASE_COMMIT_SHA}` &&
      method === "GET"
    ) {
      return new Response(
        JSON.stringify({
          sha: BASE_TREE_SHA,
          truncated: false,
          tree: [
            { path: "src/discount.ts", mode: "100644", type: "blob", sha: "blob-orig-discount" },
          ],
        }),
        { status: 200 },
      );
    }

    if (
      url.pathname === `/repos/acme/payments-api/git/trees/${REMOTE_HEAD_SHA}` &&
      method === "GET"
    ) {
      return new Response(
        JSON.stringify({
          sha: "tree-remote-head",
          truncated: false,
          tree: [
            {
              path: "src/discount.ts",
              mode: "100644",
              type: "blob",
              sha: overrides?.remoteDiscountBlobSha ?? "blob-orig-discount",
            },
          ],
        }),
        { status: 200 },
      );
    }

    if (
      url.pathname ===
        `/repos/acme/payments-api/git/ref/heads/${encodeURIComponent("forgepilot")}/${encodeURIComponent(`run-${RUN_ID}`)}` ||
      url.pathname === `/repos/acme/payments-api/git/ref/heads/${featureBranch}`
    ) {
      getRefCount += 1;
      if (getRefCount >= 2 && overrides?.liveRefShaBeforeUpdate !== undefined) {
        if (overrides.liveRefShaBeforeUpdate === null) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(
          JSON.stringify({
            ref: `refs/heads/${featureBranch}`,
            object: { type: "commit", sha: overrides.liveRefShaBeforeUpdate },
          }),
          { status: 200 },
        );
      }

      if (!currentFeatureRefSha) {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      return new Response(
        JSON.stringify({
          ref: `refs/heads/${featureBranch}`,
          object: { type: "commit", sha: currentFeatureRefSha },
        }),
        { status: 200 },
      );
    }

    if (url.pathname === "/repos/acme/payments-api/git/refs" && method === "POST") {
      const payload = body as { ref: string; sha: string };
      createdBranches.push(payload.ref);
      currentFeatureRefSha = payload.sha;
      return new Response(
        JSON.stringify({
          ref: payload.ref,
          object: { type: "commit", sha: payload.sha },
        }),
        { status: 201 },
      );
    }

    if (url.pathname === "/repos/acme/payments-api/git/blobs" && method === "POST") {
      if (overrides?.rateLimitedOnCreateBlob) {
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 429,
          headers: { "retry-after": "30", "x-ratelimit-remaining": "0" },
        });
      }
      blobIdx += 1;
      return new Response(JSON.stringify({ sha: `f${blobIdx}f${blobIdx}`.padEnd(40, "0") }), {
        status: 201,
      });
    }

    if (url.pathname === "/repos/acme/payments-api/git/trees" && method === "POST") {
      if (overrides?.serverErrorWithToken) {
        return new Response(
          JSON.stringify({ message: `GitHub tree write failed with Bearer ${SECRET_TOKEN}` }),
          { status: 500 },
        );
      }
      return new Response(JSON.stringify({ sha: NEW_TREE_SHA, truncated: false }), { status: 201 });
    }

    if (url.pathname === "/repos/acme/payments-api/git/commits" && method === "POST") {
      createdCommits.push(NEW_COMMIT_SHA);
      return new Response(
        JSON.stringify({
          sha: NEW_COMMIT_SHA,
          tree: { sha: NEW_TREE_SHA },
          parents: [{ sha: BASE_COMMIT_SHA }],
          html_url: `https://github.com/acme/payments-api/commit/${NEW_COMMIT_SHA}`,
        }),
        { status: 201 },
      );
    }

    if (
      (url.pathname ===
        `/repos/acme/payments-api/git/refs/heads/${encodeURIComponent("forgepilot")}/${encodeURIComponent(`run-${RUN_ID}`)}` ||
        url.pathname === `/repos/acme/payments-api/git/refs/heads/${featureBranch}`) &&
      method === "PATCH"
    ) {
      if (updateRefFailures > 0) {
        updateRefFailures -= 1;
        return new Response(JSON.stringify({ message: "Transient ref update error" }), {
          status: 502,
        });
      }
      const payload = body as { sha: string; force?: boolean };
      currentFeatureRefSha = payload.sha;
      return new Response(
        JSON.stringify({
          ref: `refs/heads/${featureBranch}`,
          object: { type: "commit", sha: payload.sha },
        }),
        { status: 200 },
      );
    }

    return new Response(JSON.stringify({ message: `Unhandled ${method} ${url.pathname}` }), {
      status: 404,
    });
  }) as unknown as typeof fetch;

  return {
    calls,
    createdCommits,
    createdBranches,
    deps: {
      getAccessTokenFn: vi.fn().mockResolvedValue(SECRET_TOKEN),
      createClientFn: (token: string) =>
        createGitHubRestClient({ accessToken: token, fetchFn: mockFetch }),
    },
  };
}

describe("Phase D4 GitHub Branch & Commit Publishing Service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.runs = [];
    state.projects = [];
    state.repos = [];
    state.tasks = [];
    state.messages = [];
    state.patches = [];
    state.auditEvents = [];

    mockRecordAuditLog.mockImplementation(async (_db: unknown, event: Record<string, unknown>) => {
      state.auditEvents.push(event);
    });
    mockGetUserProjectById.mockImplementation(async (userId: string, projectId: string) => {
      return state.projects.find((p) => p.id === projectId && p.userId === userId) ?? null;
    });
  });

  it("publishes approved patches to a deterministic feature branch without force-pushing, records audit logs, and stays idempotent on retry", async () => {
    seedApprovedFixture();
    const gh = buildMockGitHubDeps();

    const first = await publishApprovedRunToGitHub({
      userId: USER_ID,
      runId: RUN_ID,
      confirmPublish: true,
      deps: gh.deps,
    });

    expect(first.idempotentReused).toBe(false);
    expect(first.publication.status).toBe("published");
    expect(first.publication.featureBranch).toBe(`forgepilot/run-${RUN_ID}`);
    expect(first.publication.createdCommitSha).toBe(NEW_COMMIT_SHA);
    expect(first.publication.commitUrl).toBe(
      `https://github.com/acme/payments-api/commit/${NEW_COMMIT_SHA}`,
    );
    expect(first.publication.approvedPatchIds).toEqual([
      PATCH_DEV_UPDATE_ID,
      PATCH_DEV_CREATE_ID,
      PATCH_TESTER_UPDATE_ID,
    ]);
    expect(first.publication.changedFiles.map((f) => `${f.operation}:${f.path}`)).toEqual([
      "create:src/discount.test.ts",
      "update:src/discount.ts",
    ]);

    // Created branch from pinned BASE_COMMIT_SHA and updated ref with explicit force: false
    const createRefCall = gh.calls.find((c) => c.method === "POST" && c.url.endsWith("/git/refs"));
    expect(createRefCall?.body).toEqual({
      ref: `refs/heads/forgepilot/run-${RUN_ID}`,
      sha: BASE_COMMIT_SHA,
    });
    const updateRefCall = gh.calls.find((c) => c.method === "PATCH");
    expect(updateRefCall?.body).toEqual({
      sha: NEW_COMMIT_SHA,
      force: false,
    });

    // Audit event recorded without tokens
    const audit = state.auditEvents.find((e) => e.action === "github.patches_published");
    expect(audit).toBeDefined();
    expect(JSON.stringify(audit)).not.toContain(SECRET_TOKEN);

    // Duplicate publish attempt returns idempotent result without creating another branch or commit
    const second = await publishApprovedRunToGitHub({
      userId: USER_ID,
      runId: RUN_ID,
      confirmPublish: true,
      deps: gh.deps,
    });
    expect(second.idempotentReused).toBe(true);
    expect(second.publication.createdCommitSha).toBe(NEW_COMMIT_SHA);
    expect(gh.createdCommits).toHaveLength(1);
    expect(gh.createdBranches).toHaveLength(1);
  });

  it("enforces explicit confirmation, approval gates (pending/rejected), ownership, safe paths, and secret blocking", async () => {
    seedApprovedFixture();
    const gh = buildMockGitHubDeps();

    // 1. Missing explicit confirmation
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: false,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_PUBLISH_CONFIRMATION_REQUIRED", statusCode: 400 });

    // 2. Cross-user ownership rejected
    await expect(
      publishApprovedRunToGitHub({
        userId: "user-mallory",
        runId: RUN_ID,
        confirmPublish: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "RUN_NOT_FOUND", statusCode: 404 });

    // 3. Pending patch rejected
    state.patches[2]!.approvalStatus = "pending";
    const statusWhilePending = await getRunGitHubPublishStatus(USER_ID, RUN_ID);
    expect(statusWhilePending?.readyToPublish).toBe(false);
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "PATCH_NOT_APPROVED", statusCode: 409 });

    // 4. Rejected patch rejected
    state.patches[2]!.approvalStatus = "rejected";
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "PATCH_REJECTED", statusCode: 409 });

    // 5. Unsafe path / secret detection inside approved patch rejected
    state.patches[2]!.approvalStatus = "approved";
    state.patches[2]!.unifiedDiff =
      "--- a/src/discount.test.ts\n+++ b/src/discount.test.ts\n@@ -1,3 +1,4 @@\n+const k = 'ghp_123456789012345678901234567890';\n";
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "PATCH_VALIDATION_FAILED", statusCode: 409 });

    state.patches[2]!.filePath = "../.env";
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: gh.deps,
      }),
    ).rejects.toMatchObject({ code: "PATCH_VALIDATION_FAILED" });
    expect(gh.createdCommits).toHaveLength(0);
  });

  it("rejects existing branch conflicts, stale base SHA, remote file conflicts, permission errors, rate limits, and concurrent branch updates", async () => {
    seedApprovedFixture();

    // Existing feature branch conflict
    const existingBranchGh = buildMockGitHubDeps({
      existingFeatureBranchSha: "f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9",
    });
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: existingBranchGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_BRANCH_CONFLICT", statusCode: 409 });

    // Reset failure state for subsequent assertions
    state.messages = state.messages.slice(0, 1);

    // Stale expected base SHA rejected before GitHub calls
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        expectedBaseCommitSha: "0".repeat(40),
        deps: existingBranchGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_STALE_BASE_SHA", statusCode: 409 });

    // Diverged ancestry rejected
    const divergedGh = buildMockGitHubDeps({
      branchHeadSha: REMOTE_HEAD_SHA,
      compareStatus: "diverged",
    });
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: divergedGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_STALE_BASE_SHA", statusCode: 409 });
    state.messages = state.messages.slice(0, 1);

    // Remote head ahead AND modified target file (remote conflict!)
    const remoteConflictGh = buildMockGitHubDeps({
      branchHeadSha: REMOTE_HEAD_SHA,
      compareStatus: "ahead",
      remoteDiscountBlobSha: "blob-changed-by-other-dev",
    });
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: remoteConflictGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_REMOTE_CONFLICT", statusCode: 409 });
    state.messages = state.messages.slice(0, 1);

    // Missing push permission
    const noPushGh = buildMockGitHubDeps({ pushPermission: false });
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: noPushGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_PERMISSION_DENIED", statusCode: 403 });
    state.messages = state.messages.slice(0, 1);

    // GitHub rate limit
    const rateLimitGh = buildMockGitHubDeps({ rateLimitedOnCreateBlob: true });
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: rateLimitGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_RATE_LIMITED", statusCode: 429 });
    state.messages = state.messages.slice(0, 1);

    // Concurrent branch update mid-publish
    const concurrentGh = buildMockGitHubDeps({
      liveRefShaBeforeUpdate: "9999999999999999999999999999999999999999",
    });
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: concurrentGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_CONCURRENT_BRANCH_UPDATE", statusCode: 409 });
  });

  it("recovers safely from partial publishing failure (including mid-publish branch deletion) without creating duplicate commits or leaking tokens", async () => {
    seedApprovedFixture();

    // Token leakage blocked on upstream 500 error
    const leakGh = buildMockGitHubDeps({ serverErrorWithToken: true });
    let capturedErr: unknown;
    try {
      await publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: leakGh.deps,
      });
    } catch (e) {
      capturedErr = e;
    }
    expect(capturedErr).toBeInstanceOf(GitHubPublishError);
    expect((capturedErr as Error).message).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(state.messages)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(state.auditEvents)).not.toContain(SECRET_TOKEN);

    // Reset and test partial failure at updateRef + safe retry without duplicate commit creation
    state.messages = state.messages.slice(0, 1);
    const partialGh = buildMockGitHubDeps({ failUpdateRefCount: 1 });

    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: partialGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_PROVENANCE_MISMATCH" });
    expect(partialGh.createdCommits).toHaveLength(1);
    expect(partialGh.createdBranches).toHaveLength(1);

    // Safe retry reuses checkpointed commit & branch without calling createCommit/createRef a second time
    const resumed = await publishApprovedRunToGitHub({
      userId: USER_ID,
      runId: RUN_ID,
      confirmPublish: true,
      deps: partialGh.deps,
    });
    expect(resumed.idempotentReused).toBe(false);
    expect(resumed.publication.status).toBe("published");
    expect(resumed.publication.createdCommitSha).toBe(NEW_COMMIT_SHA);
    expect(partialGh.createdCommits).toHaveLength(1);
    expect(partialGh.createdBranches).toHaveLength(1);

    // Branch deletion mid-publish stops cleanly and preserves commit SHA in failure checkpoint
    seedApprovedFixture();
    const deletedGh = buildMockGitHubDeps({ liveRefShaBeforeUpdate: null });
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: deletedGh.deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_BRANCH_DELETED", statusCode: 409 });
    const statusAfterDelete = await getRunGitHubPublishStatus(USER_ID, RUN_ID);
    expect(statusAfterDelete?.publication?.status).toBe("failed");
    expect(statusAfterDelete?.publication?.createdCommitSha).toBe(NEW_COMMIT_SHA);
  });
});
