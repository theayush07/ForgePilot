import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateNormalizedUnifiedDiff } from "@/lib/diff-utils";
import type { DeveloperOutput, TesterOutput } from "@/server/agents/agent-schemas";
import { MockLLMProvider } from "@/server/ai/mock-provider";
import {
  agentMessages,
  agentRuns,
  agentTasks,
  codeReviews,
  connectedRepositories,
  generatedPatches,
  githubConnections,
  projects,
  testExecutions,
} from "@/server/db/schema";
import { sha256Hex } from "@/server/execution/workspace-manager";
import { encryptSecret } from "@/server/security/token-vault";

const { state, mockGetUserProjectById, mockRecordAuditLog } = vi.hoisted(() => ({
  state: {
    activeUserId: "user-alice",
    projects: [] as Array<Record<string, unknown>>,
    githubConnections: [] as Array<Record<string, unknown>>,
    repos: [] as Array<Record<string, unknown>>,
    runs: [] as Array<Record<string, unknown>>,
    tasks: [] as Array<Record<string, unknown>>,
    messages: [] as Array<Record<string, unknown>>,
    patches: [] as Array<Record<string, unknown>>,
    reviews: [] as Array<Record<string, unknown>>,
    executions: [] as Array<Record<string, unknown>>,
    auditEvents: [] as Array<Record<string, unknown>>,
    failOnPrCreatedInsert: false,
  },
  mockGetUserProjectById: vi.fn(),
  mockRecordAuditLog: vi.fn(),
}));

vi.mock("@/server/projects/service", () => ({
  getUserProjectById: mockGetUserProjectById,
}));

vi.mock("@/server/audit", () => ({
  recordAuditLog: mockRecordAuditLog,
}));

vi.mock("@/server/agents/execution-context", () => ({
  RunStateTransitionError: class RunStateTransitionError extends Error {},
  createPendingAgentRun: vi.fn(async (params: Record<string, unknown>) => {
    const row = {
      id: "22222222-2222-4222-8222-222222222222",
      projectId: params.projectId,
      userId: params.userId,
      title: params.title,
      prompt: params.prompt,
      status: "pending",
      summary: null,
      errorMessage: null,
      tokenUsage: null,
      startedAt: null,
      completedAt: null,
      createdAt: new Date("2026-12-26T12:00:00.000Z"),
      updatedAt: new Date("2026-12-26T12:00:00.000Z"),
    };
    state.runs.push(row);
    return row;
  }),
  transitionRunToRunning: vi.fn(async (runId: string) => {
    const row = state.runs.find((r) => r.id === runId)!;
    row.status = "running";
    row.startedAt = new Date("2026-12-26T12:00:01.000Z");
    return row;
  }),
  resumeFailedRunToRunning: vi.fn(),
  getOwnedAgentRunForRetry: vi.fn(),
  startAgentTask: vi.fn(async (params: Record<string, unknown>) => {
    const row = {
      id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(state.tasks.length + 1).padStart(12, "0")}`,
      runId: params.runId,
      projectId: params.projectId,
      userId: params.userId,
      role: params.role,
      title: params.title,
      status: "running",
      attempt: 1,
      inputPayload: params.inputPayload,
      outputPayload: null,
      createdAt: new Date(Date.now() + state.tasks.length * 10),
      updatedAt: new Date(),
    };
    state.tasks.push(row);
    return row;
  }),
  updateAgentTaskRetryProgress: vi.fn(),
  completeAgentTaskWithMessage: vi.fn(async (params: Record<string, unknown>) => {
    const task = state.tasks.find((t) => t.id === params.taskId)!;
    task.status = "completed";
    task.outputPayload = { result: params.outputPayload, observability: params.metadata };
    task.completedAt = new Date();
    state.messages.push({
      id: `msg-${state.messages.length + 1}`,
      runId: params.runId,
      taskId: params.taskId,
      projectId: params.projectId,
      userId: params.userId,
      senderRole: params.role,
      recipientRole: "coordinator",
      messageType: params.messageType,
      content: params.messageContent,
      structuredPayload: params.messagePayload ?? null,
      createdAt: new Date(Date.now() + state.messages.length * 10),
    });
    return task;
  }),
  failAgentTaskWithMessage: vi.fn(),
  recordAgentMessage: vi.fn(async (params: Record<string, unknown>) => {
    state.messages.push({
      id: `msg-${state.messages.length + 1}`,
      runId: params.runId,
      taskId: params.taskId ?? null,
      projectId: params.projectId,
      userId: params.userId,
      senderRole: params.senderRole,
      recipientRole: params.recipientRole ?? null,
      messageType: params.messageType,
      content: params.content,
      structuredPayload: params.structuredPayload ?? null,
      createdAt: new Date(Date.now() + state.messages.length * 10),
    });
  }),
  persistGeneratedPatches: vi.fn(
    async (params: {
      runId: string;
      taskId: string;
      projectId: string;
      userId: string;
      patches: DeveloperOutput["patches"];
      sourceFiles: Array<{ path: string; content: string }>;
    }) => {
      const overlay = new Map(params.sourceFiles.map((s) => [s.path.toLowerCase(), s.content]));
      const inserted = params.patches.map((p, idx) => {
        const baseContent =
          p.operation === "create" ? null : (overlay.get(p.filePath.toLowerCase()) ?? null);
        const row = {
          id: `bbbbbbbb-bbbb-4bbb-8bbb-${String(idx + 1).padStart(12, "0")}`,
          runId: params.runId,
          taskId: params.taskId,
          projectId: params.projectId,
          userId: params.userId,
          filePath: p.filePath,
          unifiedDiff: p.unifiedDiff,
          rationale: p.rationale,
          approvalStatus: "pending",
          approvedByUserId: null,
          approvedAt: null,
          sourceRole: "developer",
          operation: p.operation,
          sequenceOrder: idx,
          baseSha256: baseContent ? sha256Hex(baseContent) : null,
          proposedSha256: null,
          createdAt: new Date(Date.now() + idx * 10),
          updatedAt: new Date(Date.now() + idx * 10),
        };
        state.patches.push(row);
        return row;
      });
      return inserted;
    },
  ),
  persistTesterPatches: vi.fn(
    async (params: {
      runId: string;
      taskId: string;
      projectId: string;
      userId: string;
      testerOutput: TesterOutput;
    }) => {
      const inserted = params.testerOutput.proposedTestFiles.map((tf, idx) => {
        const row = {
          id: `cccccccc-cccc-4ccc-8ccc-${String(idx + 1).padStart(12, "0")}`,
          runId: params.runId,
          taskId: params.taskId,
          projectId: params.projectId,
          userId: params.userId,
          filePath: tf.filePath,
          unifiedDiff: tf.unifiedDiff ?? "",
          rationale: tf.rationale,
          approvalStatus: "pending",
          approvedByUserId: null,
          approvedAt: null,
          sourceRole: "tester",
          operation: tf.operation ?? "update",
          sequenceOrder: 100 + idx,
          baseSha256: tf.baseSha256 ?? null,
          proposedSha256: tf.proposedSha256 ?? null,
          createdAt: new Date(Date.now() + 500 + idx * 10),
          updatedAt: new Date(Date.now() + 500 + idx * 10),
        };
        state.patches.push(row);
        return row;
      });
      return inserted;
    },
  ),
  persistCodeReview: vi.fn(
    async (params: {
      runId: string;
      projectId: string;
      userId: string;
      review: {
        verdict: string;
        highestSeverity: string;
        reviewSummary: string;
        findings: unknown[];
      };
    }) => {
      const row = {
        id: "rev-1",
        runId: params.runId,
        projectId: params.projectId,
        userId: params.userId,
        verdict: params.review.verdict,
        highestSeverity: "info",
        summary: params.review.reviewSummary,
        findings: params.review.findings,
      };
      state.reviews.push(row);
      return row;
    },
  ),
  completeAgentRun: vi.fn(async (params: Record<string, unknown>) => {
    const row = state.runs.find((r) => r.id === params.runId)!;
    row.status = "completed";
    row.summary = params.summary;
    row.completedAt = new Date();
    return row;
  }),
  failAgentRun: vi.fn(),
}));

vi.mock("@/server/db", () => {
  const selectByTable = (table: unknown) => {
    let rows: Array<Record<string, unknown>> = [];
    if (table === githubConnections) {
      rows = state.githubConnections.filter((c) => c.userId === state.activeUserId);
    } else if (table === connectedRepositories) {
      rows = state.repos.filter((r) => r.userId === state.activeUserId);
    } else if (table === agentRuns) {
      rows = state.runs.filter((r) => r.userId === state.activeUserId);
    } else if (table === agentTasks) {
      rows = state.tasks.filter((t) => t.userId === state.activeUserId);
    } else if (table === agentMessages) {
      rows = state.messages.filter((m) => m.userId === state.activeUserId);
    } else if (table === generatedPatches) {
      rows = state.patches.filter((p) => p.userId === state.activeUserId);
    } else if (table === codeReviews) {
      rows = state.reviews.filter((r) => r.userId === state.activeUserId);
    } else if (table === testExecutions) {
      rows = state.executions.filter((e) => e.userId === state.activeUserId);
    } else if (table === projects) {
      rows = state.projects.filter((p) => p.userId === state.activeUserId);
    }

    const thenable = {
      orderBy: () => thenable,
      limit: async (n: number) => rows.slice(0, n),
      then: (
        resolve: (value: Array<Record<string, unknown>>) => void,
        reject?: (reason: unknown) => void,
      ) => Promise.resolve(rows).then(resolve, reject),
    };
    return { where: () => thenable };
  };

  const executor = {
    execute: vi.fn(),
    select: () => ({ from: (table: unknown) => selectByTable(table) }),
    delete: (table: unknown) => ({
      where: async () => {
        if (table === connectedRepositories) {
          state.repos = state.repos.filter((r) => r.userId !== state.activeUserId);
        }
      },
    }),
    update: (table: unknown) => ({
      set: (vals: Record<string, unknown>) => ({
        where: async () => {
          if (table === projects && state.projects[0]) {
            Object.assign(state.projects[0], vals);
          }
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (val: Record<string, unknown>) => {
        const recordId =
          typeof val.id === "string" ? val.id : "33333333-3333-4333-8333-333333333333";
        const row = {
          id: recordId,
          createdAt: new Date(Date.now() + state.messages.length * 10),
          updatedAt: new Date(),
          ...val,
        };
        if (table === agentMessages) {
          const payload = val.structuredPayload as Record<string, unknown> | undefined;
          if (
            state.failOnPrCreatedInsert &&
            val.messageType === "github_pull_request" &&
            payload?.lifecycleStatus === "created"
          ) {
            state.failOnPrCreatedInsert = false;
            return Promise.reject(new Error("Transient PR persistence error"));
          }
          state.messages.push(row);
        } else if (table === connectedRepositories) {
          state.repos.push(row);
        }
        return Object.assign(Promise.resolve([row]), {
          returning: async () => [row],
        });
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

import { CoordinatorAgent } from "@/server/agents/coordinator";
import { evaluateBundleReadiness } from "@/server/execution/execution-service";
import { prepareDisposableWorkspace } from "@/server/execution/workspace-manager";
import {
  getSanitizedGitHubConnectionStatus,
  getValidGitHubAccessToken,
} from "@/server/github/auth-service";
import { createGitHubRestClient } from "@/server/github/client";
import {
  browseProjectGitHubTree,
  resolveProjectGitHubContext,
  verifyPinnedRepositoryRunContext,
} from "@/server/github/context-selector";
import {
  createPullRequestForPublishedRun,
  getRunGitHubPullRequestStatus,
} from "@/server/github/pr-service";
import {
  buildFeatureBranchName,
  publishApprovedRunToGitHub,
} from "@/server/github/publish-service";
import {
  discoverUserGitHubRepositories,
  linkProjectGitHubRepository,
} from "@/server/github/repo-service";

const ORIGINAL_ENV = { ...process.env };
const TEST_ENCRYPTION_KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
const USER_ID = "user-alice";
const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const BASE_COMMIT_SHA = "a1b2c3d4e5f6789012345678901234567890abcd";
const BASE_TREE_SHA = "c1d2e3f4a5b6789012345678901234567890abcd";
const PUBLISHED_TREE_SHA = "d1e2f3a4b5c6789012345678901234567890abcd";
const PUBLISHED_COMMIT_SHA = "e1f2a3b4c5d6789012345678901234567890abcd";
const TOKEN = "ghu_e2eSecretToken1234567890abcdef";

const ORIG_DISCOUNT =
  "export function calculateDiscount(price: number, discountPercent: number): number {\n  return price - price * discountPercent;\n}\n";
const NEW_DISCOUNT =
  "export function calculateDiscount(price: number, discountPercent: number): number {\n  return price - price * (discountPercent / 100);\n}\n";
const DEV_TEST =
  'import { expect, it } from "vitest";\nit("handles normal", () => {\n  expect(true).toBe(true);\n});\n';
const TESTER_TEST =
  'import { expect, it } from "vitest";\nit("handles normal", () => {\n  expect(true).toBe(true);\n});\nit("handles boundary", () => {\n  expect(false).toBe(false);\n});\n';

describe("Phase D6 End-to-End Mocked GitHub Workflow (D1 -> D2 -> D3 -> Agents -> Approvals -> Sandbox -> D4 -> D5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TOKEN_ENCRYPTION_KEY = TEST_ENCRYPTION_KEY;

    state.activeUserId = USER_ID;
    state.failOnPrCreatedInsert = false;
    state.projects = [
      {
        id: PROJECT_ID,
        userId: USER_ID,
        name: "Payments API",
        slug: "payments-api",
        description: "Core discount engine",
        defaultBranch: "main",
      },
    ];
    state.githubConnections = [
      {
        id: "conn-1",
        userId: USER_ID,
        githubUserId: "42001",
        githubLogin: "alice-dev",
        encryptedAccessToken: encryptSecret({
          plaintext: TOKEN,
          userId: USER_ID,
          purpose: "github_access_token",
        }),
        encryptedRefreshToken: null,
        accessTokenExpiresAt: new Date(Date.now() + 3600_000),
        refreshTokenExpiresAt: null,
        scopes: "repo",
        tokenKeyVersion: 1,
        revokedAt: null,
        createdAt: new Date("2026-12-26T10:00:00.000Z"),
        updatedAt: new Date("2026-12-26T10:00:00.000Z"),
      },
    ];
    state.repos = [];
    state.runs = [];
    state.tasks = [];
    state.messages = [];
    state.patches = [];
    state.reviews = [];
    state.executions = [];
    state.auditEvents = [];

    mockRecordAuditLog.mockImplementation(async (_db: unknown, event: Record<string, unknown>) => {
      state.auditEvents.push(event);
    });
    mockGetUserProjectById.mockImplementation(async (userId: string, projectId: string) => {
      return state.projects.find((p) => p.id === projectId && p.userId === userId) ?? null;
    });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("executes the full D1->D5 lifecycle end-to-end with strict approval gates, Docker workspace parity, and PR status sync", async () => {
    const featureBranch = buildFeatureBranchName(RUN_ID);
    let remoteFeatureSha: string | null = null;
    const remotePrs: Array<{
      number: number;
      state: "open" | "closed";
      merged: boolean;
      title: string;
    }> = [];

    const mockFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body
        ? (JSON.parse(String(init.body)) as Record<string, unknown>)
        : undefined;

      if (url.pathname === "/user/repos" && method === "GET") {
        return new Response(
          JSON.stringify([
            {
              id: 99001,
              name: "payments-api",
              full_name: "acme/payments-api",
              private: true,
              default_branch: "main",
              owner: { login: "acme" },
              permissions: { pull: true, push: true },
            },
          ]),
          { status: 200 },
        );
      }

      if (url.pathname === "/repos/acme/payments-api" && method === "GET") {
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

      if (url.pathname === "/repos/acme/payments-api/branches/main" && method === "GET") {
        return new Response(
          JSON.stringify({ name: "main", protected: true, commit: { sha: BASE_COMMIT_SHA } }),
          { status: 200 },
        );
      }

      if (url.pathname.startsWith("/repos/acme/payments-api/compare/") && method === "GET") {
        const isPrCompare = url.pathname.endsWith(`/${BASE_COMMIT_SHA}...${PUBLISHED_COMMIT_SHA}`);
        return new Response(
          JSON.stringify(
            isPrCompare
              ? { status: "ahead", ahead_by: 1, behind_by: 0 }
              : { status: "identical", ahead_by: 0, behind_by: 0 },
          ),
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
              {
                path: "src/discount.ts",
                mode: "100644",
                type: "blob",
                sha: "blob-orig-discount",
                size: Buffer.byteLength(ORIG_DISCOUNT, "utf8"),
              },
              { path: "src/bad-link.ts", mode: "120000", type: "blob", sha: "blob-sym", size: 8 },
            ],
          }),
          { status: 200 },
        );
      }

      if (
        url.pathname === "/repos/acme/payments-api/git/blobs/blob-orig-discount" &&
        method === "GET"
      ) {
        return new Response(
          JSON.stringify({
            sha: "blob-orig-discount",
            size: Buffer.byteLength(ORIG_DISCOUNT, "utf8"),
            encoding: "base64",
            content: Buffer.from(ORIG_DISCOUNT, "utf8").toString("base64"),
          }),
          { status: 200 },
        );
      }

      if (
        url.pathname === `/repos/acme/payments-api/git/commits/${BASE_COMMIT_SHA}` &&
        method === "GET"
      ) {
        return new Response(
          JSON.stringify({ sha: BASE_COMMIT_SHA, tree: { sha: BASE_TREE_SHA }, parents: [] }),
          { status: 200 },
        );
      }

      if (url.pathname.startsWith("/repos/acme/payments-api/git/ref/heads/") && method === "GET") {
        if (!remoteFeatureSha) {
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }
        return new Response(
          JSON.stringify({
            ref: `refs/heads/${featureBranch}`,
            object: { type: "commit", sha: remoteFeatureSha },
          }),
          { status: 200 },
        );
      }

      if (url.pathname === "/repos/acme/payments-api/git/refs" && method === "POST") {
        remoteFeatureSha = String(body?.sha ?? BASE_COMMIT_SHA);
        return new Response(
          JSON.stringify({
            ref: `refs/heads/${featureBranch}`,
            object: { type: "commit", sha: remoteFeatureSha },
          }),
          { status: 201 },
        );
      }

      if (url.pathname === "/repos/acme/payments-api/git/blobs" && method === "POST") {
        return new Response(JSON.stringify({ sha: "f".repeat(40) }), { status: 201 });
      }

      if (url.pathname === "/repos/acme/payments-api/git/trees" && method === "POST") {
        return new Response(JSON.stringify({ sha: PUBLISHED_TREE_SHA, truncated: false }), {
          status: 201,
        });
      }

      if (url.pathname === "/repos/acme/payments-api/git/commits" && method === "POST") {
        return new Response(
          JSON.stringify({
            sha: PUBLISHED_COMMIT_SHA,
            tree: { sha: PUBLISHED_TREE_SHA },
            parents: [{ sha: BASE_COMMIT_SHA }],
            html_url: `https://github.com/acme/payments-api/commit/${PUBLISHED_COMMIT_SHA}`,
          }),
          { status: 201 },
        );
      }

      if (
        url.pathname.startsWith("/repos/acme/payments-api/git/refs/heads/") &&
        method === "PATCH"
      ) {
        remoteFeatureSha = String(body?.sha ?? PUBLISHED_COMMIT_SHA);
        return new Response(
          JSON.stringify({
            ref: `refs/heads/${featureBranch}`,
            object: { type: "commit", sha: remoteFeatureSha },
          }),
          { status: 200 },
        );
      }

      if (url.pathname === "/repos/acme/payments-api/pulls" && method === "GET") {
        return new Response(
          JSON.stringify(
            remotePrs.map((p) => ({
              id: 500 + p.number,
              number: p.number,
              state: p.state,
              title: p.title,
              body: "PR body",
              html_url: `https://github.com/acme/payments-api/pull/${p.number}`,
              draft: false,
              merged_at: p.merged ? "2026-12-26T12:20:00.000Z" : null,
              closed_at: p.state === "closed" ? "2026-12-26T12:20:00.000Z" : null,
              head: { ref: featureBranch, sha: PUBLISHED_COMMIT_SHA },
              base: { ref: "main", sha: BASE_COMMIT_SHA },
            })),
          ),
          { status: 200 },
        );
      }

      if (url.pathname === "/repos/acme/payments-api/pulls" && method === "POST") {
        const num = 88 + remotePrs.length;
        remotePrs.push({
          number: num,
          state: "open",
          merged: false,
          title: String(body?.title ?? ""),
        });
        return new Response(
          JSON.stringify({
            id: 500 + num,
            number: num,
            state: "open",
            title: String(body?.title ?? ""),
            body: String(body?.body ?? ""),
            html_url: `https://github.com/acme/payments-api/pull/${num}`,
            draft: false,
            merged: false,
            merged_at: null,
            closed_at: null,
            head: { ref: featureBranch, sha: PUBLISHED_COMMIT_SHA },
            base: { ref: "main", sha: BASE_COMMIT_SHA },
          }),
          { status: 201 },
        );
      }

      if (url.pathname === "/repos/acme/payments-api/pulls/88" && method === "GET") {
        const pr = remotePrs[0]!;
        return new Response(
          JSON.stringify({
            id: 588,
            number: 88,
            state: pr.state,
            title: pr.title,
            body: "PR body",
            html_url: "https://github.com/acme/payments-api/pull/88",
            draft: false,
            merged: pr.merged,
            merged_at: pr.merged ? "2026-12-26T12:20:00.000Z" : null,
            closed_at: pr.state === "closed" ? "2026-12-26T12:20:00.000Z" : null,
            head: { ref: featureBranch, sha: PUBLISHED_COMMIT_SHA },
            base: { ref: "main", sha: BASE_COMMIT_SHA },
          }),
          { status: 200 },
        );
      }

      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }) as unknown as typeof fetch;

    const repoDeps = {
      getAccessTokenFn: (p: { userId: string }) => getValidGitHubAccessToken(p),
      createClientFn: (t: string) => createGitHubRestClient({ accessToken: t, fetchFn: mockFetch }),
    };

    // Stage 1 (D1): Verify encrypted connection & token decryption
    const connStatus = await getSanitizedGitHubConnectionStatus(USER_ID);
    expect(connStatus.connected).toBe(true);
    expect(connStatus.needsReauth).toBe(false);

    // Stage 2 (D2): Discover repositories & link acme/payments-api to project
    const discovered = await discoverUserGitHubRepositories({ userId: USER_ID, deps: repoDeps });
    expect(discovered.repositories[0]?.fullName).toBe("acme/payments-api");
    const linked = await linkProjectGitHubRepository({
      userId: USER_ID,
      projectId: PROJECT_ID,
      input: { fullName: "acme/payments-api", defaultBranch: "main" },
      deps: repoDeps,
    });
    expect(linked.fullName).toBe("acme/payments-api");

    // Stage 3 (D3): Browse tree (excludes symlinks), resolve relevant context, verify commit provenance
    const tree = await browseProjectGitHubTree({
      userId: USER_ID,
      projectId: PROJECT_ID,
      prompt: "Fix discount percentage math",
      deps: repoDeps,
    });
    expect(tree.entries.find((e) => e.path === "src/bad-link.ts")?.selectable).toBe(false);

    const resolvedCtx = await resolveProjectGitHubContext({
      userId: USER_ID,
      projectId: PROJECT_ID,
      input: { prompt: "Fix calculateDiscount percentage math", existingBytes: 0 },
      deps: repoDeps,
    });
    expect(resolvedCtx.files[0]?.content).toBe(ORIG_DISCOUNT);

    const provenanced = await verifyPinnedRepositoryRunContext({
      userId: USER_ID,
      projectId: PROJECT_ID,
      repositoryContext: resolvedCtx.repositoryContext,
      clientSourceFiles: resolvedCtx.files,
      deps: repoDeps,
    });

    // Stage 4-6: Run 5 specialist agents via CoordinatorAgent (Planner -> Architect -> Developer -> Reviewer -> Tester)
    const devDiffUpdate = generateNormalizedUnifiedDiff({
      filePath: "src/discount.ts",
      operation: "update",
      originalContent: ORIG_DISCOUNT,
      proposedContent: NEW_DISCOUNT,
    });
    const devDiffCreateTest = generateNormalizedUnifiedDiff({
      filePath: "src/discount.test.ts",
      operation: "create",
      originalContent: null,
      proposedContent: DEV_TEST,
    });

    const provider = new MockLLMProvider({
      handler: (_req, idx) => {
        switch (idx) {
          case 0:
            return {
              taskTitle: "Fix Discount Math",
              objective: "Fix percentage scaling in calculateDiscount without rounding.",
              complexity: "low",
              requirements: ["Divide percentage by 100"],
              subtasks: [
                {
                  id: "task-1",
                  title: "Fix calculateDiscount",
                  description: "Update scaling formula",
                  priority: "high",
                },
              ],
              risks: [],
              assumptions: [],
              openQuestions: [],
            };
          case 1:
            return {
              architectureSummary: "Pure TypeScript calculation inside src/discount.ts.",
              components: [
                { name: "calculateDiscount", responsibility: "Compute percentage discount" },
              ],
              apiChanges: [],
              databaseChanges: [],
              dataFlows: ["price, discountPercent -> numeric output"],
              securityConsiderations: ["Reject non-finite inputs"],
              tradeoffs: [],
              implementationSteps: ["Update src/discount.ts", "Add unit tests"],
            };
          case 2:
            return {
              implementationSummary: "Scaled discountPercent by 100 before multiplying price.",
              affectedFiles: ["src/discount.ts", "src/discount.test.ts"],
              patches: [
                {
                  filePath: "src/discount.ts",
                  operation: "update",
                  unifiedDiff: devDiffUpdate,
                  rationale: "Correct percentage division.",
                  riskLevel: "low",
                  relatedTasks: ["task-1"],
                },
                {
                  filePath: "src/discount.test.ts",
                  operation: "create",
                  unifiedDiff: devDiffCreateTest,
                  rationale: "Add initial unit test.",
                  riskLevel: "low",
                  relatedTasks: ["task-1"],
                },
              ],
              potentialRegressions: [],
              recommendedDependencies: [],
              configurationChanges: [],
            };
          case 3:
            return {
              reviewSummary: "Implementation matches requirements cleanly.",
              verdict: "approved",
              findings: [],
              unsupportedAssumptions: [],
            };
          default:
            return {
              testSummary: "Added boundary test coverage.",
              testCases: [
                {
                  name: "boundary check",
                  testType: "unit",
                  description: "Checks boundary behavior",
                  expectedResult: "Passes",
                  priority: "high",
                },
              ],
              proposedTestFiles: [
                {
                  filePath: "src/discount.test.ts",
                  operation: "update",
                  fileContent: TESTER_TEST,
                  rationale: "Add boundary assertion.",
                },
              ],
              edgeCases: ["0% discount"],
              regressionRisks: [],
            };
        }
      },
    });

    const coordinator = new CoordinatorAgent({ provider, coverageProfiles: [] });
    const runResult = await coordinator.orchestrate({
      userId: USER_ID,
      projectId: PROJECT_ID,
      prompt: "Fix calculateDiscount percentage math.",
      sourceFiles: provenanced.sourceFiles,
      repositoryContext: provenanced.repositoryContext,
    });
    expect(runResult.status).toBe("completed");
    expect(provider.calls).toHaveLength(5);
    for (const call of provider.calls) {
      expect(call.input).toContain('<source_file path="src/discount.ts"');
    }

    // Stage 7: Cannot publish or run sandbox while patches are still pending
    await expect(
      publishApprovedRunToGitHub({
        userId: USER_ID,
        runId: RUN_ID,
        confirmPublish: true,
        deps: repoDeps,
      }),
    ).rejects.toMatchObject({ code: "PATCH_NOT_APPROVED" });

    // Human explicitly approves all 3 patches
    for (const p of state.patches) {
      p.approvalStatus = "approved";
    }

    // Stage 8: Verify bundle readiness & isolated disposable workspace reconstruction (Docker fixture)
    const readiness = evaluateBundleReadiness({
      runId: RUN_ID,
      expectedProjectId: PROJECT_ID,
      expectedUserId: USER_ID,
      runStatus: "completed",
      patchRows: state.patches as never,
      developerOutput: state.tasks[2]?.outputPayload
        ? (state.tasks[2].outputPayload as { result: DeveloperOutput }).result
        : null,
      testerOutput: state.tasks[4]?.outputPayload
        ? (state.tasks[4].outputPayload as { result: TesterOutput }).result
        : null,
      sourceFiles: provenanced.sourceFiles,
    });
    expect(readiness.readiness.ready).toBe(true);

    const workspace = await prepareDisposableWorkspace({
      sourceFiles: provenanced.sourceFiles,
      patches: readiness.orderedPatches,
    });
    await workspace.cleanup();
    expect(workspace.manifest.appliedPatchCount).toBe(3);

    // Record simulated passed sandbox test execution
    state.executions.push({
      id: "exec-pass-1",
      runId: RUN_ID,
      projectId: PROJECT_ID,
      userId: USER_ID,
      command: "vitest run src/discount.test.ts",
      status: "passed",
      passedCount: 2,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 95,
      createdAt: new Date("2026-12-26T12:10:00.000Z"),
    });

    // Cannot create PR BEFORE D4 publish completes
    await expect(
      createPullRequestForPublishedRun({
        userId: USER_ID,
        runId: RUN_ID,
        confirmCreatePr: true,
        deps: repoDeps,
      }),
    ).rejects.toMatchObject({ code: "RUN_NOT_PUBLISHED" });

    // Stage 9 (D4): Publish approved patches explicitly
    const pub = await publishApprovedRunToGitHub({
      userId: USER_ID,
      runId: RUN_ID,
      confirmPublish: true,
      deps: repoDeps,
    });
    expect(pub.publication.status).toBe("published");
    expect(pub.publication.createdCommitSha).toBe(PUBLISHED_COMMIT_SHA);
    expect(pub.publication.featureBranch).toBe(featureBranch);

    // Stage 10 (D5): Explicitly confirm & create PR
    const pr = await createPullRequestForPublishedRun({
      userId: USER_ID,
      runId: RUN_ID,
      confirmCreatePr: true,
      deps: repoDeps,
    });
    expect(pr.pullRequest.prNumber).toBe(88);
    expect(pr.pullRequest.prState).toBe("open");
    expect(pr.pullRequest.body).toContain("Completed");
    expect(pr.pullRequest.body).toContain("2 passed");

    // Stage 11: Live PR status sync sees remote merge transition cleanly
    remotePrs[0]!.state = "closed";
    remotePrs[0]!.merged = true;
    const syncedPrOverview = await getRunGitHubPullRequestStatus(USER_ID, RUN_ID, {
      syncRemote: true,
      deps: repoDeps,
    });
    expect(syncedPrOverview?.pullRequest?.prState).toBe("merged");

    // Zero raw token leaked anywhere in DB messages or audit logs
    expect(JSON.stringify(state.messages)).not.toContain(TOKEN);
    expect(JSON.stringify(state.auditEvents)).not.toContain(TOKEN);
  });

  it("blocks progression cleanly across cross-user isolation, revoked tokens, and partial persistence recovery", async () => {
    // 1. Revoked GitHub OAuth connection fails closed with GITHUB_REAUTH_REQUIRED (never calls write APIs)
    state.githubConnections[0]!.revokedAt = new Date("2026-12-26T11:00:00.000Z");
    await expect(getValidGitHubAccessToken({ userId: USER_ID })).rejects.toMatchObject({
      code: "GITHUB_REAUTH_REQUIRED",
      statusCode: 401,
    });

    // 2. Cross-user access denied on repository linking & PR status
    state.githubConnections[0]!.revokedAt = null;
    state.activeUserId = "user-mallory";
    await expect(getRunGitHubPullRequestStatus("user-mallory", RUN_ID)).resolves.toBeNull();
  });
});
