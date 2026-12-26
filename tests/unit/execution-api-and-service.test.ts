import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateNormalizedUnifiedDiff } from "@/lib/diff-utils";
import type { DeveloperOutput, TesterOutput } from "@/server/agents/agent-schemas";
import { normalizeTesterOutput } from "@/server/agents/tester-agent";
import { sha256Hex } from "@/server/execution/workspace-manager";

const { mockRequireApiSession, mockCheckUserRateLimit, mockGetDb, mockRecordAuditLog, mockState } =
  vi.hoisted(() => ({
    mockRequireApiSession: vi.fn(),
    mockCheckUserRateLimit: vi.fn(),
    mockGetDb: vi.fn(),
    mockRecordAuditLog: vi.fn(),
    mockState: {
      runRow: null as Record<string, unknown> | null,
      taskRows: [] as Array<Record<string, unknown>>,
      messageRows: [] as Array<Record<string, unknown>>,
      patchRows: [] as Array<Record<string, unknown>>,
      activeExecutions: [] as Array<{ id: string; status: string }>,
      insertedExecutions: [] as Array<Record<string, unknown>>,
      updatedExecutions: [] as Array<Record<string, unknown>>,
    },
  }));

vi.mock("@/server/auth/session", () => ({
  requireApiSession: mockRequireApiSession,
}));

vi.mock("@/server/security/rate-limiter", () => ({
  checkUserRateLimit: mockCheckUserRateLimit,
}));

vi.mock("@/server/audit", () => ({
  extractRequestAuditContext: vi.fn(() => ({ ipAddress: "127.0.0.1", userAgent: "vitest" })),
  recordAuditLog: mockRecordAuditLog,
}));

vi.mock("@/server/db", () => ({
  getDb: mockGetDb,
}));

import { POST as EXECUTE_RUN_ROUTE } from "@/app/api/runs/[runId]/execute/route";
import {
  assembleVerifiedExecutionBundle,
  ConcurrentExecutionError,
  evaluateBundleReadiness,
  executeApprovedRunTests,
  ExecutionPreconditionError,
} from "@/server/execution/execution-service";

const RUN_UUID = "96c8a0b6-8080-480c-9cbd-d405642dcedd";
const PROJECT_UUID = "064a7d62-e363-444c-8b71-b03c3c823a6c";
const USER_ID = "user-owner-1";

const SRC_CONTENT = "export const fn = (x: number) => x;\n";
const UPDATED_SRC_CONTENT = "export const fn = (x: number) => (x === 0 ? 0 : x);\n";
const DEV_TEST_CONTENT =
  "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { fn } from './fn.ts';\ntest('zero', () => assert.equal(fn(0), 0));\n";
const TESTER_REVISED_TEST_CONTENT = `${DEV_TEST_CONTENT}test('neg zero', () => assert.equal(Object.is(fn(-0), 0), true));\n`;

const DEV_DIFF = generateNormalizedUnifiedDiff({
  filePath: "src/fn.ts",
  operation: "update",
  originalContent: SRC_CONTENT,
  proposedContent: UPDATED_SRC_CONTENT,
});
const DEV_TEST_DIFF = generateNormalizedUnifiedDiff({
  filePath: "src/fn.test.ts",
  operation: "create",
  originalContent: null,
  proposedContent: DEV_TEST_CONTENT,
});
const TESTER_DIFF = generateNormalizedUnifiedDiff({
  filePath: "src/fn.test.ts",
  operation: "update",
  originalContent: DEV_TEST_CONTENT,
  proposedContent: TESTER_REVISED_TEST_CONTENT,
});

function buildDeveloperOutputFixture(): DeveloperOutput {
  return {
    implementationSummary: "Normalized -0 cleanly.",
    affectedFiles: ["src/fn.ts", "src/fn.test.ts"],
    patches: [
      {
        filePath: "src/fn.ts",
        operation: "update",
        unifiedDiff: DEV_DIFF,
        rationale: "Normalize -0.",
        riskLevel: "low",
        relatedTasks: ["task-1"],
      },
      {
        filePath: "src/fn.test.ts",
        operation: "create",
        unifiedDiff: DEV_TEST_DIFF,
        rationale: "Add initial test.",
        riskLevel: "low",
        relatedTasks: ["task-2"],
      },
    ],
    potentialRegressions: [],
    recommendedDependencies: [],
    configurationChanges: [],
  };
}

function buildTesterOutputFixture(): TesterOutput {
  return {
    testSummary: "Added literal -0 check.",
    testCases: [
      {
        name: "neg zero",
        testType: "unit",
        description: "Checks Object.is(fn(-0), 0).",
        expectedResult: "Passes.",
        priority: "high",
      },
    ],
    proposedTestFiles: [
      {
        filePath: "src/fn.test.ts",
        operation: "update",
        fileContent: TESTER_REVISED_TEST_CONTENT,
        unifiedDiff: TESTER_DIFF,
        rationale: "Add negative-zero check cleanly.",
      },
    ],
    edgeCases: ["-0 input"],
    regressionRisks: [],
  };
}

function makeFakeDb() {
  let selectCallIdx = 0;

  const selectChain = (resolveData: () => unknown) => {
    const chain = {
      from: () => chain,
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => Promise.resolve(resolveData()),
      limit: () => Promise.resolve(resolveData()),
    };
    return chain;
  };

  return {
    select: () => {
      const idx = selectCallIdx++;
      if (idx === 0) {
        return selectChain(() =>
          mockState.runRow
            ? [{ run: mockState.runRow, projectOwnerId: mockState.runRow.userId }]
            : [],
        );
      }
      if (idx === 1) return selectChain(() => mockState.taskRows);
      if (idx === 2) return selectChain(() => mockState.messageRows);
      if (idx === 3) return selectChain(() => mockState.patchRows);
      return selectChain(() => mockState.activeExecutions);
    },
    transaction: async <T>(cb: (tx: unknown) => Promise<T>) => {
      const tx = {
        execute: vi.fn().mockResolvedValue(undefined),
        select: () => selectChain(() => mockState.activeExecutions),
        insert: () => ({
          values: (vals: Record<string, unknown>) => ({
            returning: async () => {
              const row = {
                id: "exec-1",
                ...vals,
                createdAt: new Date("2026-12-22T10:00:00.000Z"),
                completedAt: null,
              };
              mockState.insertedExecutions.push(row);
              return [row];
            },
          }),
        }),
      };
      return cb(tx);
    },
    update: () => ({
      set: (vals: Record<string, unknown>) => ({
        where: () => {
          const updatedRow = {
            ...(mockState.insertedExecutions[0] ?? {}),
            ...vals,
            id: "exec-1",
            runId: RUN_UUID,
            projectId: PROJECT_UUID,
            userId: USER_ID,
            suiteType: "unit",
            command: "node --test",
            createdAt: new Date("2026-12-22T10:00:00.000Z"),
          };
          mockState.updatedExecutions.push(updatedRow);
          return {
            returning: async () => [updatedRow],
          };
        },
      }),
    }),
  };
}

describe("Phase 6 approval-gated execution service & POST /api/runs/[runId]/execute", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selectCallReset();
    delete process.env.DOCKER_VITEST_DEPS_VOLUME;

    mockRequireApiSession.mockResolvedValue({
      session: { user: { id: USER_ID, name: "Owner", email: "o@example.com" } },
      errorResponse: null,
    });
    mockCheckUserRateLimit.mockReturnValue({
      allowed: true,
      limit: 10,
      remaining: 9,
      resetAt: new Date("2026-12-22T11:00:00.000Z"),
      retryAfterSeconds: 0,
    });

    mockState.runRow = {
      id: RUN_UUID,
      projectId: PROJECT_UUID,
      userId: USER_ID,
      status: "completed",
      title: "Fix fn negative zero",
      prompt: "Normalize -0.",
    };
    mockState.taskRows = [
      {
        id: "task-dev",
        role: "developer",
        status: "completed",
        outputPayload: { result: buildDeveloperOutputFixture() },
      },
      {
        id: "task-tester",
        role: "tester",
        status: "completed",
        outputPayload: { result: buildTesterOutputFixture() },
      },
    ];
    mockState.messageRows = [
      {
        messageType: "source_context",
        structuredPayload: {
          sourceFiles: [
            {
              path: "src/fn.ts",
              content: SRC_CONTENT,
              language: "typescript",
              sizeBytes: SRC_CONTENT.length,
            },
          ],
        },
      },
    ];
    mockState.patchRows = [
      {
        id: "patch-1",
        runId: RUN_UUID,
        filePath: "src/fn.ts",
        unifiedDiff: DEV_DIFF,
        approvalStatus: "approved",
      },
      {
        id: "patch-2",
        runId: RUN_UUID,
        filePath: "src/fn.test.ts",
        unifiedDiff: DEV_TEST_DIFF,
        approvalStatus: "approved",
      },
      {
        id: "patch-3",
        runId: RUN_UUID,
        filePath: "src/fn.test.ts",
        unifiedDiff: TESTER_DIFF,
        approvalStatus: "approved",
      },
    ];
    mockState.activeExecutions = [];
    mockState.insertedExecutions = [];
    mockState.updatedExecutions = [];
    mockGetDb.mockImplementation(() => makeFakeDb());
  });

  function selectCallReset() {
    // Handled cleanly inside makeFakeDb per test call
  }

  it("enforces auth (401), strict schema disallowing arbitrary shell commands (400), and rate limits (429)", async () => {
    mockRequireApiSession.mockResolvedValueOnce({
      session: null,
      errorResponse: NextResponse.json({ error: "Auth required" }, { status: 401 }),
    });
    const unauth = await EXECUTE_RUN_ROUTE(
      new Request(`http://localhost/api/runs/${RUN_UUID}/execute`, {
        method: "POST",
        body: JSON.stringify({ commandId: "node_test" }),
      }),
      { params: Promise.resolve({ runId: RUN_UUID }) },
    );
    expect(unauth.status).toBe(401);

    const arbitraryShell = await EXECUTE_RUN_ROUTE(
      new Request(`http://localhost/api/runs/${RUN_UUID}/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commandId: "node_test", shellCommand: "cat /etc/passwd" }),
      }),
      { params: Promise.resolve({ runId: RUN_UUID }) },
    );
    expect(arbitraryShell.status).toBe(400);

    mockCheckUserRateLimit.mockReturnValueOnce({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetAt: new Date("2026-12-22T11:00:00.000Z"),
      retryAfterSeconds: 30,
    });
    const rateLimited = await EXECUTE_RUN_ROUTE(
      new Request(`http://localhost/api/runs/${RUN_UUID}/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commandId: "node_test" }),
      }),
      { params: Promise.resolve({ runId: RUN_UUID }) },
    );
    expect(rateLimited.status).toBe(429);
  });

  it("blocks pending, rejected, incomplete Tester bundles, stale patches, and duplicate concurrent executions", async () => {
    // 1. Missing Tester approval record (even when Developer patches ARE approved!) fails closed
    const onlyDevRows = mockState.patchRows.slice(0, 2);
    const incompleteBundle = evaluateBundleReadiness({
      runId: RUN_UUID,
      runStatus: "completed",
      patchRows: onlyDevRows as never,
      developerOutput: buildDeveloperOutputFixture(),
      testerOutput: buildTesterOutputFixture(),
      sourceFiles: [{ path: "src/fn.ts", content: SRC_CONTENT }],
    });
    expect(incompleteBundle.readiness.ready).toBe(false);
    expect(incompleteBundle.readiness.blockingReason).toContain(
      "Complete Developer + Tester bundle approval is required",
    );

    // 2. Pending patch fails closed
    mockState.patchRows[2]!.approvalStatus = "pending";
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "PATCH_APPROVAL_REQUIRED",
      statusCode: 409,
    });

    // 3. Rejected patch fails closed
    mockState.patchRows[2]!.approvalStatus = "rejected";
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "REJECTED_PATCH_IN_BUNDLE",
      statusCode: 409,
    });

    // 4. Stale / malformed patch fails closed
    mockState.patchRows[2]!.approvalStatus = "approved";
    mockState.patchRows[0]!.unifiedDiff =
      "--- a/src/fn.ts\n+++ b/src/fn.ts\n@@ -1,1 +1,1 @@\n-stale line\n+new line\n";
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "STALE_OR_MALFORMED_PATCH",
      statusCode: 422,
    });

    // 5. Concurrent active execution blocked atomically
    mockState.patchRows[0]!.unifiedDiff = DEV_DIFF;
    mockState.activeExecutions = [{ id: "exec-running", status: "running" }];
    await expect(
      executeApprovedRunTests({
        runId: RUN_UUID,
        userId: USER_ID,
        commandId: "node_test",
      }),
    ).rejects.toBeInstanceOf(ConcurrentExecutionError);

    // 6. Vitest fails closed when DOCKER_VITEST_DEPS_VOLUME is not provisioned
    mockState.activeExecutions = [];
    await expect(
      executeApprovedRunTests({
        runId: RUN_UUID,
        userId: USER_ID,
        commandId: "vitest_run",
      }),
    ).rejects.toMatchObject({
      code: "VITEST_LINUX_DEPS_NOT_CONFIGURED",
      statusCode: 503,
    });
  });

  it("executes approved complete bundle inside mock Docker sandbox, records real exit code/counts/logs, and cleans up", async () => {
    const mockCleanup = vi.fn().mockResolvedValue(undefined);
    const mockPrepareWorkspaceFn = vi.fn().mockResolvedValue({
      workspacePath: "/tmp/forgepilot-exec-mock",
      manifest: {
        fileCount: 2,
        totalBytes: 240,
        appliedPatchCount: 3,
        baseHashes: { "src/fn.ts": "abc" },
        finalHashes: { "src/fn.ts": "def", "src/fn.test.ts": "ghi" },
        bundleDigest: "feedbeef".repeat(8),
      },
      cleanup: mockCleanup,
    });

    const mockRunSandboxFn = vi.fn().mockResolvedValue({
      containerName: "forgepilot-sandbox-mock",
      image: "node@sha256:d113b57989a96e3d0815c7ac54fd3f86d3e65abfb60bba336fd39f9a7db1a31c",
      nonRootUser: "1000:1000",
      args: ["run", "--network=none"],
      exitCode: 0,
      signal: null,
      stdout: "# tests 2\n# pass 2\n# fail 0\n# skipped 0\n",
      stderr: "",
      combinedOutput: "# tests 2\n# pass 2\n# fail 0\n# skipped 0\n",
      durationMs: 412,
      timedOut: false,
      oomKilled: false,
      truncated: false,
      status: "passed",
      startedAt: new Date("2026-12-22T10:00:00.000Z"),
      completedAt: new Date("2026-12-22T10:00:00.412Z"),
      containerRemoved: true,
      processError: null,
    });

    const execution = await executeApprovedRunTests(
      {
        runId: RUN_UUID,
        userId: USER_ID,
        commandId: "node_test",
      },
      {
        prepareWorkspaceFn: mockPrepareWorkspaceFn,
        runSandboxFn: mockRunSandboxFn,
      },
    );

    expect(execution.status).toBe("passed");
    expect(execution.exitCode).toBe(0);
    expect(execution.passedCount).toBe(2);
    expect(execution.failedCount).toBe(0);
    expect(execution.bundleDigest).toBe("feedbeef".repeat(8));
    expect(execution.approvedPatchIds).toEqual(["patch-1", "patch-2", "patch-3"]);
    expect(mockCleanup).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditLog).toHaveBeenCalledTimes(2);
  });

  it("maps container timeout safely without breaking Neon enum and enforces cross-user 404", async () => {
    const mockCleanup = vi.fn().mockResolvedValue(undefined);
    const timeoutRes = await executeApprovedRunTests(
      {
        runId: RUN_UUID,
        userId: USER_ID,
        commandId: "node_test",
      },
      {
        prepareWorkspaceFn: vi.fn().mockResolvedValue({
          workspacePath: "/tmp/fp-timeout",
          manifest: {
            fileCount: 2,
            totalBytes: 200,
            appliedPatchCount: 3,
            baseHashes: {},
            finalHashes: {},
            bundleDigest: "a".repeat(64),
          },
          cleanup: mockCleanup,
        }),
        runSandboxFn: vi.fn().mockResolvedValue({
          containerName: "forgepilot-sandbox-timeout",
          image: "node@sha256:d113b57989a96e3d0815c7ac54fd3f86d3e65abfb60bba336fd39f9a7db1a31c",
          nonRootUser: "1000:1000",
          args: [],
          exitCode: null,
          signal: "SIGTERM",
          stdout: "",
          stderr: "",
          combinedOutput: "",
          durationMs: 120000,
          timedOut: true,
          oomKilled: false,
          truncated: false,
          status: "timed_out",
          startedAt: new Date("2026-12-22T10:00:00.000Z"),
          completedAt: new Date("2026-12-22T10:02:00.000Z"),
          containerRemoved: true,
          processError: null,
        }),
      },
    );

    expect(timeoutRes.status).toBe("timed_out");
    expect(timeoutRes.timedOut).toBe(true);
    expect(mockState.updatedExecutions[0]?.status).toBe("timed_out");
    expect(mockState.updatedExecutions[0]?.timedOut).toBe(true);
    expect(mockState.updatedExecutions[0]?.commandId).toBe("node_test");
    expect(mockState.updatedExecutions[0]?.startedAt).toEqual(new Date("2026-12-22T10:00:00.000Z"));
    expect(mockState.updatedExecutions[0]?.bundleDigest).toBe("a".repeat(64));
    expect(mockCleanup).toHaveBeenCalledTimes(1);

    mockState.runRow = null;
    await expect(assembleVerifiedExecutionBundle("other-user", RUN_UUID)).rejects.toBeInstanceOf(
      ExecutionPreconditionError,
    );
  });

  it("enforces Phase 6C atomic bundle readiness, project ownership, hash integrity, and historical fail-closed checks", async () => {
    // 1. Historical pre-6C run: Tester proposed files exist in task payload, zero persisted Tester rows -> 409 BUNDLE_APPROVAL_INCOMPLETE
    mockState.patchRows = [
      {
        id: "patch-1",
        runId: RUN_UUID,
        taskId: "task-dev",
        projectId: PROJECT_UUID,
        userId: USER_ID,
        filePath: "src/fn.ts",
        unifiedDiff: DEV_DIFF,
        approvalStatus: "approved",
      },
      {
        id: "patch-2",
        runId: RUN_UUID,
        taskId: "task-dev",
        projectId: PROJECT_UUID,
        userId: USER_ID,
        filePath: "src/fn.test.ts",
        unifiedDiff: DEV_TEST_DIFF,
        approvalStatus: "approved",
      },
    ];
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "BUNDLE_APPROVAL_INCOMPLETE",
      statusCode: 409,
    });

    // 2. Partial approval: Developer approved + Tester pending -> 409 PATCH_APPROVAL_REQUIRED
    mockState.patchRows.push({
      id: "patch-3",
      runId: RUN_UUID,
      taskId: "task-tester",
      projectId: PROJECT_UUID,
      userId: USER_ID,
      filePath: "src/fn.test.ts",
      unifiedDiff: TESTER_DIFF,
      approvalStatus: "pending",
    });
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "PATCH_APPROVAL_REQUIRED",
      statusCode: 409,
    });

    // 3. Cross-project ownership mismatch on a patch row -> 409 BUNDLE_OWNERSHIP_MISMATCH
    mockState.patchRows[2]!.approvalStatus = "approved";
    mockState.patchRows[2]!.projectId = "99999999-9999-4999-8999-999999999999";
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "BUNDLE_OWNERSHIP_MISMATCH",
      statusCode: 409,
    });
    mockState.patchRows[2]!.projectId = PROJECT_UUID;

    // 4. Modified / extra conflicting patch record -> 409 CONFLICTING_PATCH_IN_BUNDLE
    mockState.patchRows.push({
      id: "patch-rogue",
      runId: RUN_UUID,
      taskId: "task-tester",
      projectId: PROJECT_UUID,
      userId: USER_ID,
      filePath: "src/other.test.ts",
      unifiedDiff: DEV_TEST_DIFF,
      approvalStatus: "approved",
    });
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "CONFLICTING_PATCH_IN_BUNDLE",
      statusCode: 409,
    });
    mockState.patchRows.pop();

    // 5. Drifted / modified Tester diff vs task fileContent -> 409 CONFLICTING_PATCH_IN_BUNDLE
    const driftedTesterTask = buildTesterOutputFixture();
    driftedTesterTask.proposedTestFiles[0]!.fileContent = `${TESTER_REVISED_TEST_CONTENT}// extra comment drift\n`;
    mockState.taskRows[1]!.outputPayload = { result: driftedTesterTask };
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      statusCode: 409,
    });

    // 6. Clean complete approved Developer + Tester bundle produces exact base & proposed SHA-256 digests
    mockState.taskRows[1]!.outputPayload = { result: buildTesterOutputFixture() };
    const verified = await assembleVerifiedExecutionBundle(USER_ID, RUN_UUID);

    expect(verified.readiness.ready).toBe(true);
    expect(verified.readiness.developerPatchCount).toBe(2);
    expect(verified.readiness.developerApprovedCount).toBe(2);
    expect(verified.readiness.testerProposedFileCount).toBe(1);
    expect(verified.readiness.testerApprovedCount).toBe(1);
    expect(verified.approvedPatchIds).toEqual(["patch-1", "patch-2", "patch-3"]);

    expect(verified.sourceFiles[0]?.expectedBaseSha256).toBe(sha256Hex(SRC_CONTENT));
    expect(verified.orderedPatches[0]?.expectedBaseSha256).toBe(sha256Hex(SRC_CONTENT));
    expect(verified.orderedPatches[0]?.expectedProposedSha256).toBe(sha256Hex(UPDATED_SRC_CONTENT));
    expect(verified.orderedPatches[1]?.expectedBaseSha256).toBeUndefined();
    expect(verified.orderedPatches[1]?.expectedProposedSha256).toBe(sha256Hex(DEV_TEST_CONTENT));
    expect(verified.orderedPatches[2]?.expectedBaseSha256).toBe(sha256Hex(DEV_TEST_CONTENT));
    expect(verified.orderedPatches[2]?.expectedProposedSha256).toBe(
      sha256Hex(TESTER_REVISED_TEST_CONTENT),
    );
  });

  it("supports verified no-change Tester outcome in bundle readiness while still blocking missing, empty, or hash-mismatched Tester states", async () => {
    const devOutput = buildDeveloperOutputFixture();
    const devShaTest = sha256Hex(DEV_TEST_CONTENT);

    const verifiedUnchangedTester: TesterOutput = {
      testSummary: "Verified Developer unit tests in src/fn.test.ts need no changes.",
      testCases: [
        {
          name: "zero and neg zero suite verified",
          testType: "unit",
          description: "Developer suite already verifies zero and -0.",
          expectedResult: "Unchanged verification passes.",
          priority: "high",
        },
      ],
      proposedTestFiles: [],
      verifiedUnchangedFiles: [
        {
          filePath: "src/fn.test.ts",
          operation: "update",
          baseSha256: devShaTest,
          proposedSha256: devShaTest,
          rationale: "Developer test file already covers all requirements.",
          status: "verified_unchanged",
        },
      ],
      noChangesNeeded: true,
      verificationOutcome: "verified_no_changes",
      edgeCases: ["-0 input"],
      regressionRisks: [],
    };

    // Only the 2 Developer patch rows exist (both approved)
    mockState.patchRows = [
      {
        id: "patch-1",
        runId: RUN_UUID,
        taskId: "task-dev",
        projectId: PROJECT_UUID,
        userId: USER_ID,
        filePath: "src/fn.ts",
        unifiedDiff: DEV_DIFF,
        approvalStatus: "approved",
      },
      {
        id: "patch-2",
        runId: RUN_UUID,
        taskId: "task-dev",
        projectId: PROJECT_UUID,
        userId: USER_ID,
        filePath: "src/fn.test.ts",
        unifiedDiff: DEV_TEST_DIFF,
        approvalStatus: "approved",
      },
    ];
    mockState.taskRows = [
      {
        id: "task-dev",
        role: "developer",
        status: "completed",
        outputPayload: { result: devOutput },
      },
      {
        id: "task-tester",
        role: "tester",
        status: "completed",
        outputPayload: { result: verifiedUnchangedTester },
      },
    ];

    // 1. Approved Developer patches + verified unchanged Tester -> ready === true using Developer test target!
    const readyBundle = await assembleVerifiedExecutionBundle(USER_ID, RUN_UUID);
    expect(readyBundle.readiness.ready).toBe(true);
    expect(readyBundle.readiness.blockingReason).toBeNull();
    expect(readyBundle.readiness.developerPatchCount).toBe(2);
    expect(readyBundle.readiness.developerApprovedCount).toBe(2);
    expect(readyBundle.readiness.testerProposedFileCount).toBe(0);
    expect(readyBundle.readiness.testerApprovedCount).toBe(0);
    expect(readyBundle.readiness.testerVerifiedUnchangedCount).toBe(1);
    expect(readyBundle.readiness.testerNoChangesNeeded).toBe(true);
    expect(readyBundle.testTargets).toEqual(["src/fn.test.ts"]);
    expect(readyBundle.orderedPatches).toHaveLength(2);
    expect(readyBundle.approvedPatchIds).toEqual(["patch-1", "patch-2"]);

    // 2. Also accepts raw pre-normalization byte-identical Tester file in evaluateBundleReadiness
    const rawIdenticalEval = evaluateBundleReadiness({
      runId: RUN_UUID,
      runStatus: "completed",
      patchRows: mockState.patchRows as never,
      developerOutput: devOutput,
      testerOutput: {
        ...verifiedUnchangedTester,
        proposedTestFiles: [
          {
            filePath: "src/fn.test.ts",
            operation: "update",
            fileContent: DEV_TEST_CONTENT,
            rationale: "Identical content.",
          },
        ],
        verifiedUnchangedFiles: undefined,
        noChangesNeeded: undefined,
        verificationOutcome: undefined,
      },
      sourceFiles: [{ path: "src/fn.ts", content: SRC_CONTENT }],
    });
    expect(rawIdenticalEval.readiness.ready).toBe(true);
    expect(rawIdenticalEval.readiness.testerNoChangesNeeded).toBe(true);
    expect(rawIdenticalEval.readiness.testTargets).toEqual(["src/fn.test.ts"]);

    // 3. Mixed changed + unchanged files still requires approval for every changed Tester patch
    const extraTestContent =
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('extra', () => assert.equal(1, 1));\n";
    const mixedTester = normalizeTesterOutput(
      {
        testSummary: "Keep src/fn.test.ts unchanged and create src/fn.extra.test.ts.",
        testCases: verifiedUnchangedTester.testCases,
        proposedTestFiles: [
          {
            filePath: "src/fn.test.ts",
            operation: "update",
            fileContent: DEV_TEST_CONTENT,
            rationale: "Existing suite verified complete.",
          },
          {
            filePath: "src/fn.extra.test.ts",
            operation: "create",
            fileContent: extraTestContent,
            rationale: "Add extra boundary test.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      },
      { developerOutput: devOutput, sourceFiles: [{ path: "src/fn.ts", content: SRC_CONTENT }] },
    );
    expect(mixedTester.ok).toBe(true);
    if (!mixedTester.ok) return;

    const mixedIncomplete = evaluateBundleReadiness({
      runId: RUN_UUID,
      runStatus: "completed",
      patchRows: mockState.patchRows as never,
      developerOutput: devOutput,
      testerOutput: mixedTester.output,
      sourceFiles: [{ path: "src/fn.ts", content: SRC_CONTENT }],
    });
    expect(mixedIncomplete.readiness.ready).toBe(false);
    expect(mixedIncomplete.readiness.testerProposedFileCount).toBe(1);
    expect(mixedIncomplete.readiness.testerVerifiedUnchangedCount).toBe(1);
    expect(mixedIncomplete.readiness.testerNoChangesNeeded).toBeUndefined();

    // 4. Pending Developer patch remains blocked even when Tester verified unchanged
    mockState.patchRows[1]!.approvalStatus = "pending";
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "PATCH_APPROVAL_REQUIRED",
      statusCode: 409,
    });
    mockState.patchRows[1]!.approvalStatus = "approved";

    // 5. Missing Tester output (tester task absent or null result) remains blocked
    mockState.taskRows = [mockState.taskRows[0]!];
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "TESTER_OUTPUT_MISSING",
      statusCode: 409,
    });

    // 6. Invalid empty Tester output remains blocked
    mockState.taskRows = [
      mockState.taskRows[0]!,
      {
        id: "task-tester",
        role: "tester",
        status: "completed",
        outputPayload: {
          result: {
            testSummary: "Invalid empty test response.",
            testCases: [],
            proposedTestFiles: [],
            edgeCases: [],
            regressionRisks: [],
          },
        },
      },
    ];
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "INVALID_TESTER_OUTPUT",
      statusCode: 409,
    });

    // 7. Hash mismatch in verifiedUnchangedFiles remains rejected
    mockState.taskRows = [
      mockState.taskRows[0]!,
      {
        id: "task-tester",
        role: "tester",
        status: "completed",
        outputPayload: {
          result: {
            ...verifiedUnchangedTester,
            verifiedUnchangedFiles: [
              {
                ...verifiedUnchangedTester.verifiedUnchangedFiles![0]!,
                baseSha256: "0".repeat(64),
                proposedSha256: "0".repeat(64),
              },
            ],
          },
        },
      },
    ];
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "PROPOSED_HASH_MISMATCH",
      statusCode: 409,
    });

    // 8. Modified persisted Developer test patchRow that disagrees with verifiedUnchangedFiles SHA-256 is rejected
    mockState.taskRows[1]!.outputPayload = { result: verifiedUnchangedTester };
    const alteredDevTestDiff = generateNormalizedUnifiedDiff({
      filePath: "src/fn.test.ts",
      operation: "create",
      originalContent: null,
      proposedContent: `${DEV_TEST_CONTENT}// drifted persisted row\n`,
    });
    mockState.patchRows[1]!.unifiedDiff = alteredDevTestDiff;
    await expect(assembleVerifiedExecutionBundle(USER_ID, RUN_UUID)).rejects.toMatchObject({
      code: "PROPOSED_HASH_MISMATCH",
      statusCode: 409,
    });
  });
});
