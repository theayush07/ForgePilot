import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeveloperOutput } from "@/server/agents/agent-schemas";
import type { SourceContextFile } from "@/lib/source-context";

const {
  mockExecute,
  mockSelectLimit,
  mockUpdateReturning,
  mockUpdateWhere,
  mockRecordAuditLog,
  mockTransaction,
} = vi.hoisted(() => ({
  mockExecute: vi.fn(),
  mockSelectLimit: vi.fn(),
  mockUpdateReturning: vi.fn(),
  mockUpdateWhere: vi.fn(),
  mockRecordAuditLog: vi.fn(),
  mockTransaction: vi.fn(),
}));

vi.mock("@/server/audit", () => ({
  recordAuditLog: mockRecordAuditLog,
}));

vi.mock("@/server/db", () => {
  const buildExecutor = () => ({
    execute: (query: unknown) => mockExecute(query),
    select: () => ({
      from: () => ({
        where: () => ({
          limit: mockSelectLimit,
        }),
      }),
    }),
    update: () => ({
      set: (vals: unknown) => ({
        where: (condition: unknown) => {
          mockUpdateWhere(condition, vals);
          return {
            returning: () => mockUpdateReturning(vals),
          };
        },
      }),
    }),
  });

  mockTransaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
    callback(buildExecutor()),
  );

  return {
    getDb: () => ({
      ...buildExecutor(),
      transaction: mockTransaction,
    }),
  };
});

import {
  acquireRunPatchLocks,
  approveOrRejectPatch,
  buildSerializedPatches,
  PatchConflictError,
  PatchNotModifiableError,
  PatchValidationError,
} from "@/server/runs/engineering-service";

const pgDialect = new PgDialect();

const PATCH_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "user-owner-1";
const NOW = new Date("2026-12-22T00:00:00.000Z");

const SOURCE_FILES: SourceContextFile[] = [
  {
    path: "src/discount.ts",
    content: "export function calculateDiscount(p: number): number {\n  return p;\n}",
    language: "typescript",
    sizeBytes: 68,
  },
];

const CLEAN_DIFF = [
  "--- a/src/discount.ts",
  "+++ b/src/discount.ts",
  "@@ -1,3 +1,3 @@",
  " export function calculateDiscount(p: number): number {",
  "-  return p;",
  "+  return p * 0.9;",
  " }",
  "\\ No newline at end of file",
].join("\n");

const DEV_OUTPUT: DeveloperOutput = {
  implementationSummary: "Apply 10% discount cleanly.",
  affectedFiles: ["src/discount.ts"],
  patches: [
    {
      filePath: "src/discount.ts",
      operation: "update",
      unifiedDiff: CLEAN_DIFF,
      rationale: "Update discount logic.",
      riskLevel: "low",
      relatedTasks: ["t1"],
    },
  ],
  potentialRegressions: [],
  recommendedDependencies: [],
  configurationChanges: [],
};

function makePatchRow(
  overrides?: Partial<{
    filePath: string;
    unifiedDiff: string;
    approvalStatus: "pending" | "approved" | "rejected" | "applied";
    approvedByUserId: string | null;
    approvedAt: Date | null;
  }>,
) {
  return {
    id: PATCH_ID,
    runId: RUN_ID,
    taskId: "task-dev-1",
    projectId: PROJECT_ID,
    userId: USER_ID,
    filePath: overrides?.filePath ?? "src/discount.ts",
    unifiedDiff: overrides?.unifiedDiff ?? CLEAN_DIFF,
    rationale: "Update discount logic.",
    approvalStatus: overrides?.approvalStatus ?? "pending",
    approvedByUserId: overrides?.approvedByUserId ?? null,
    approvedAt: overrides?.approvedAt ?? null,
    createdAt: NOW,
    updatedAt: NOW,
    sourceRole: "developer" as const,
    operation: "update",
    sequenceOrder: 0,
    baseSha256: null,
    proposedSha256: null,
  };
}

describe("Patch approval state machine, concurrency guard, and strict fail-closed validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockExecute.mockResolvedValue({ rows: [] });
    mockSelectLimit.mockResolvedValue([]);
    mockUpdateReturning.mockResolvedValue([]);
  });

  it("blocks cross-user patch modification cleanly by returning null", async () => {
    mockSelectLimit.mockResolvedValueOnce([]);
    const res = await approveOrRejectPatch({
      patchId: PATCH_ID,
      userId: "attacker-user",
      action: "approve",
    });

    expect(res).toBeNull();
    expect(mockExecute).not.toHaveBeenCalled();
    expect(mockUpdateReturning).not.toHaveBeenCalled();
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("transitions pending -> approved atomically with shared advisory lock, canonical FOR UPDATE order, and optimistic guards", async () => {
    const pendingRow = makePatchRow({ approvalStatus: "pending" });
    const approvedRow = makePatchRow({
      approvalStatus: "approved",
      approvedByUserId: USER_ID,
      approvedAt: NOW,
    });

    const microsecondUpdatedAtText = "2026-12-22 20:23:37.17238+00";

    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }]) // initial lightweight runId lookup
      .mockResolvedValueOnce([{ patch: pendingRow, updatedAtText: microsecondUpdatedAtText }]) // post-lock reload with exact PG microseconds
      .mockResolvedValueOnce([{ outputPayload: { result: DEV_OUTPUT } }]) // pre-validation devTask
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: SOURCE_FILES } },
      ]) // pre-validation sources
      .mockResolvedValueOnce([{ outputPayload: { result: DEV_OUTPUT } }]) // post-update devTask
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: SOURCE_FILES } },
      ]); // post-update sources

    mockUpdateReturning.mockResolvedValueOnce([approvedRow]);

    const result = await approveOrRejectPatch({
      patchId: PATCH_ID,
      userId: USER_ID,
      action: "approve",
    });

    expect(result?.approvalStatus).toBe("approved");
    expect(result?.appliedCleanly).toBe(true);
    expect(mockExecute).toHaveBeenCalledTimes(4);
    const executedQueries = mockExecute.mock.calls.map(([q]) =>
      pgDialect.sqlToQuery(q as Parameters<typeof pgDialect.sqlToQuery>[0]),
    );
    expect(executedQueries[0]?.sql).toContain("pg_advisory_xact_lock(hashtext(");
    expect(executedQueries[0]?.params).toEqual([RUN_ID]);
    expect(executedQueries[1]?.sql).toContain("FROM agent_runs");
    expect(executedQueries[1]?.sql).toContain("FOR UPDATE");
    expect(executedQueries[2]?.sql).toContain("FROM agent_tasks");
    expect(executedQueries[2]?.sql).toContain("ORDER BY created_at ASC FOR UPDATE");
    expect(executedQueries[3]?.sql).toContain("FROM generated_patches");
    expect(executedQueries[3]?.sql).toContain("ORDER BY created_at ASC FOR UPDATE");

    expect(mockUpdateWhere).toHaveBeenCalledTimes(1);
    const whereClause = pgDialect.sqlToQuery(
      mockUpdateWhere.mock.calls[0]?.[0] as Parameters<typeof pgDialect.sqlToQuery>[0],
    );
    expect(whereClause.sql).toContain('"approval_status" = ');
    expect(whereClause.sql).toContain('"unified_diff" = ');
    expect(whereClause.sql).toContain('"updated_at"::text = ');
    expect(whereClause.params).toContain("pending");
    expect(whereClause.params).toContain(CLEAN_DIFF);
    expect(whereClause.params).toContain(microsecondUpdatedAtText);
    expect(whereClause.params).not.toContain("2026-12-22T20:23:37.172Z");

    expect(mockUpdateReturning).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditLog).toHaveBeenCalledTimes(1);
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        action: "patch.approved",
        resourceId: PATCH_ID,
      }),
    );
  });

  it("makes repeated identical decisions idempotent without DB writes or duplicate audit logs", async () => {
    const approvedRow = makePatchRow({
      approvalStatus: "approved",
      approvedByUserId: USER_ID,
      approvedAt: NOW,
    });
    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }])
      .mockResolvedValueOnce([approvedRow])
      .mockResolvedValueOnce([{ outputPayload: { result: DEV_OUTPUT } }])
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: SOURCE_FILES } },
      ]);

    const repeatApprove = await approveOrRejectPatch({
      patchId: PATCH_ID,
      userId: USER_ID,
      action: "approve",
    });
    expect(repeatApprove?.approvalStatus).toBe("approved");
    expect(mockUpdateReturning).not.toHaveBeenCalled();
    expect(mockRecordAuditLog).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockExecute.mockResolvedValue({ rows: [] });
    const rejectedRow = makePatchRow({ approvalStatus: "rejected" });
    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }])
      .mockResolvedValueOnce([rejectedRow])
      .mockResolvedValueOnce([{ outputPayload: { result: DEV_OUTPUT } }])
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: SOURCE_FILES } },
      ]);

    const repeatReject = await approveOrRejectPatch({
      patchId: PATCH_ID,
      userId: USER_ID,
      action: "reject",
    });
    expect(repeatReject?.approvalStatus).toBe("rejected");
    expect(mockUpdateReturning).not.toHaveBeenCalled();
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("blocks approved -> rejected, rejected -> approved, and applied transitions with 409 PatchNotModifiableError", async () => {
    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }])
      .mockResolvedValueOnce([makePatchRow({ approvalStatus: "approved" })]);
    await expect(
      approveOrRejectPatch({ patchId: PATCH_ID, userId: USER_ID, action: "reject" }),
    ).rejects.toBeInstanceOf(PatchNotModifiableError);

    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }])
      .mockResolvedValueOnce([makePatchRow({ approvalStatus: "rejected" })]);
    await expect(
      approveOrRejectPatch({ patchId: PATCH_ID, userId: USER_ID, action: "approve" }),
    ).rejects.toBeInstanceOf(PatchNotModifiableError);

    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }])
      .mockResolvedValueOnce([makePatchRow({ approvalStatus: "applied" })]);
    await expect(
      approveOrRejectPatch({ patchId: PATCH_ID, userId: USER_ID, action: "approve" }),
    ).rejects.toBeInstanceOf(PatchNotModifiableError);

    expect(mockUpdateReturning).not.toHaveBeenCalled();
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("prevents concurrent decision races cleanly via conditional pending update", async () => {
    const pendingRow = makePatchRow({ approvalStatus: "pending" });
    const racingApprovedRow = makePatchRow({ approvalStatus: "approved", approvedAt: NOW });

    // Worker 2 reads "pending", loses conditional UPDATE, re-reads "approved" -> throws 409 when rejecting
    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }]) // initial runId lookup
      .mockResolvedValueOnce([pendingRow]) // post-lock read
      .mockResolvedValueOnce([racingApprovedRow]); // re-read after conditional UPDATE affected 0 rows
    mockUpdateReturning.mockResolvedValueOnce([]); // lost race

    await expect(
      approveOrRejectPatch({ patchId: PATCH_ID, userId: USER_ID, action: "reject" }),
    ).rejects.toBeInstanceOf(PatchNotModifiableError);
    expect(mockRecordAuditLog).not.toHaveBeenCalled();

    // Concurrent same-decision worker loses race to another approve -> returns idempotently with zero duplicate audit log
    vi.clearAllMocks();
    mockExecute.mockResolvedValue({ rows: [] });
    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }])
      .mockResolvedValueOnce([pendingRow])
      .mockResolvedValueOnce([{ outputPayload: { result: DEV_OUTPUT } }])
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: SOURCE_FILES } },
      ])
      .mockResolvedValueOnce([racingApprovedRow])
      .mockResolvedValueOnce([{ outputPayload: { result: DEV_OUTPUT } }])
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: SOURCE_FILES } },
      ]);
    mockUpdateReturning.mockResolvedValueOnce([]);

    const concurrentSame = await approveOrRejectPatch({
      patchId: PATCH_ID,
      userId: USER_ID,
      action: "approve",
    });
    expect(concurrentSame?.approvalStatus).toBe("approved");
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("rejects stale-validation approval via optimistic unifiedDiff/updatedAt guards when a pending patch mutates concurrently", async () => {
    const preRepairRow = makePatchRow({ approvalStatus: "pending" });
    const postRepairPendingRow = {
      ...preRepairRow,
      unifiedDiff: CLEAN_DIFF.replace("0.9", "0.85"),
      updatedAt: new Date("2026-12-22T01:00:00.000Z"),
    };

    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }])
      .mockResolvedValueOnce([preRepairRow])
      .mockResolvedValueOnce([{ outputPayload: { result: DEV_OUTPUT } }])
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: SOURCE_FILES } },
      ])
      .mockResolvedValueOnce([postRepairPendingRow]); // still pending, but diff/updatedAt changed!
    mockUpdateReturning.mockResolvedValueOnce([]); // optimistic unifiedDiff/updatedAt WHERE guard blocks write

    await expect(
      approveOrRejectPatch({ patchId: PATCH_ID, userId: USER_ID, action: "approve" }),
    ).rejects.toBeInstanceOf(PatchConflictError);
    expect(mockRecordAuditLog).not.toHaveBeenCalled();
  });

  it("blocks approval of unclean diffs, missing metadata, unsafe paths, and patches containing secrets", async () => {
    const mismatchedDiff =
      "--- a/src/discount.ts\n+++ b/src/discount.ts\n@@ -1 +1 @@\n-WRONG\n+NEW";
    const uncleanRow = makePatchRow({ unifiedDiff: mismatchedDiff });
    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }])
      .mockResolvedValueOnce([uncleanRow])
      .mockResolvedValueOnce([{ outputPayload: { result: DEV_OUTPUT } }])
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: SOURCE_FILES } },
      ]);

    await expect(
      approveOrRejectPatch({ patchId: PATCH_ID, userId: USER_ID, action: "approve" }),
    ).rejects.toBeInstanceOf(PatchValidationError);
    expect(mockUpdateReturning).not.toHaveBeenCalled();

    // Missing `\ No newline at end of file` marker or bad hunk count also blocks approval cleanly
    const missingEofDiff = [
      "--- a/src/discount.ts",
      "+++ b/src/discount.ts",
      "@@ -1,3 +1,3 @@",
      " export function calculateDiscount(p: number): number {",
      "-  return p;",
      "+  return p * 0.9;",
      " }",
    ].join("\n");
    const [missingEofSerialized] = buildSerializedPatches({
      patchRows: [makePatchRow({ unifiedDiff: missingEofDiff })],
      developerOutput: DEV_OUTPUT,
      sourceFiles: SOURCE_FILES,
    });
    expect(missingEofSerialized?.appliedCleanly).toBe(false);
    expect(missingEofSerialized?.validationError).toContain(
      "Missing '\\ No newline at end of file'",
    );

    const badCountDiff = [
      "--- a/src/discount.ts",
      "+++ b/src/discount.ts",
      "@@ -1,3 +1,99 @@",
      " export function calculateDiscount(p: number): number {",
      "-  return p;",
      "+  return p * 0.9;",
      " }",
      "\\ No newline at end of file",
    ].join("\n");
    const [badCountSerialized] = buildSerializedPatches({
      patchRows: [makePatchRow({ unifiedDiff: badCountDiff })],
      developerOutput: DEV_OUTPUT,
      sourceFiles: SOURCE_FILES,
    });
    expect(badCountSerialized?.appliedCleanly).toBe(false);
    expect(badCountSerialized?.validationError).toContain("count mismatch");

    // Secret scanner + path revalidation on buildSerializedPatches fail closed
    const secretDiff =
      "--- a/src/discount.ts\n+++ b/src/discount.ts\n@@ -1 +1 @@\n-  return p;\n+  const k = 'AIzaSyFakeLeakedKey1234567890'; return p;";
    const [secretSerialized] = buildSerializedPatches({
      patchRows: [makePatchRow({ unifiedDiff: secretDiff })],
      developerOutput: DEV_OUTPUT,
      sourceFiles: SOURCE_FILES,
    });
    expect(secretSerialized?.appliedCleanly).toBe(false);
    expect(secretSerialized?.unifiedDiff).toContain("[REDACTED:");
    expect(secretSerialized?.unifiedDiff).not.toContain("AIzaSyFakeLeakedKey1234567890");
    expect(secretSerialized?.proposedContent).toBe("");
    expect(secretSerialized?.validationError).toContain("Google API key literal");

    const [unsafePathSerialized] = buildSerializedPatches({
      patchRows: [makePatchRow({ filePath: "../../.env.local" })],
      developerOutput: DEV_OUTPUT,
      sourceFiles: SOURCE_FILES,
    });
    expect(unsafePathSerialized?.appliedCleanly).toBe(false);
    expect(unsafePathSerialized?.unifiedDiff).toContain("[WITHHELD:");
    expect(unsafePathSerialized?.validationError).toBeTruthy();

    const [missingMetaSerialized] = buildSerializedPatches({
      patchRows: [makePatchRow()],
      developerOutput: null,
      sourceFiles: SOURCE_FILES,
    });
    expect(missingMetaSerialized?.appliedCleanly).toBe(false);
    expect(missingMetaSerialized?.proposedContent).toBe("");
    expect(missingMetaSerialized?.validationError).toContain("metadata is missing");
  });

  it("serializes mixed Developer and Tester patches sequentially with explicit roles, hashes, and individual approval gating", async () => {
    const devImplUpdated =
      "export function calculateDiscount(p: number): number {\n  return p * 0.9;\n}\n";
    const devTestInitial =
      "import { describe, expect, it } from 'vitest';\nimport { calculateDiscount } from './discount';\ndescribe('calc', () => { it('works', () => expect(calculateDiscount(100)).toBe(90)); });\n";
    const testerTestRevised =
      devTestInitial +
      "describe('edge', () => { it('handles zero', () => expect(calculateDiscount(0)).toBe(0)); });\n";

    const { generateNormalizedUnifiedDiff } = await import("@/lib/diff-utils");
    const { sha256Hex } = await import("@/server/execution/workspace-manager");

    const srcFile: SourceContextFile = {
      path: "src/discount.ts",
      content: "export function calculateDiscount(p: number): number {\n  return p;\n}\n",
      language: "typescript",
      sizeBytes: 69,
    };

    const devImplDiff = generateNormalizedUnifiedDiff({
      filePath: "src/discount.ts",
      operation: "update",
      originalContent: srcFile.content,
      proposedContent: devImplUpdated,
    });
    const devTestDiff = generateNormalizedUnifiedDiff({
      filePath: "src/discount.test.ts",
      operation: "create",
      originalContent: null,
      proposedContent: devTestInitial,
    });
    const testerTestDiff = generateNormalizedUnifiedDiff({
      filePath: "src/discount.test.ts",
      operation: "update",
      originalContent: devTestInitial,
      proposedContent: testerTestRevised,
    });

    const devOutput: DeveloperOutput = {
      implementationSummary: "Updated discount calculation cleanly.",
      affectedFiles: ["src/discount.ts", "src/discount.test.ts"],
      patches: [
        {
          filePath: "src/discount.ts",
          operation: "update",
          unifiedDiff: devImplDiff,
          rationale: "Update calculation.",
          riskLevel: "low",
          relatedTasks: ["t1"],
        },
        {
          filePath: "src/discount.test.ts",
          operation: "create",
          unifiedDiff: devTestDiff,
          rationale: "Create initial unit tests.",
          riskLevel: "low",
          relatedTasks: ["t2"],
        },
      ],
      potentialRegressions: [],
      recommendedDependencies: [],
      configurationChanges: [],
    };

    const testerOutput = {
      testSummary: "Adds zero boundary test cleanly preserving existing tests.",
      testCases: [
        {
          name: "handles zero",
          testType: "unit" as const,
          description: "Checks calculateDiscount(0).",
          expectedResult: "Returns 0.",
          priority: "high" as const,
        },
      ],
      proposedTestFiles: [
        {
          filePath: "src/discount.test.ts",
          operation: "update" as const,
          fileContent: testerTestRevised,
          unifiedDiff: testerTestDiff,
          rationale: "Add zero test case.",
        },
      ],
      edgeCases: ["zero input"],
      regressionRisks: [],
    };

    const taskRolesById = new Map<string, string>([
      ["task-dev-1", "developer"],
      ["task-tester-1", "tester"],
    ]);

    const devRow1 = {
      ...makePatchRow({ unifiedDiff: devImplDiff }),
      id: "p-dev-1",
      taskId: "task-dev-1",
    };
    const devRow2 = {
      ...makePatchRow({ filePath: "src/discount.test.ts", unifiedDiff: devTestDiff }),
      id: "p-dev-2",
      taskId: "task-dev-1",
    };
    const testerRow = {
      ...makePatchRow({ filePath: "src/discount.test.ts", unifiedDiff: testerTestDiff }),
      id: "p-tester-1",
      taskId: "task-tester-1",
    };

    // Pass Tester row first to confirm execution ordering reconstructs Developer -> Tester sequentially
    const serialized = buildSerializedPatches({
      patchRows: [testerRow, devRow2, devRow1],
      developerOutput: devOutput,
      testerOutput,
      taskRolesById,
      sourceFiles: [srcFile],
    });

    const byId = new Map(serialized.map((item) => [item.id, item]));
    const sDev1 = byId.get("p-dev-1")!;
    const sDev2 = byId.get("p-dev-2")!;
    const sTester = byId.get("p-tester-1")!;

    expect(sDev1.sourceRole).toBe("developer");
    expect(sDev1.sequenceOrder).toBe(0);
    expect(sDev1.appliedCleanly).toBe(true);
    expect(sDev1.baseSha256).toBe(sha256Hex(srcFile.content));
    expect(sDev1.proposedSha256).toBe(sha256Hex(devImplUpdated));

    expect(sDev2.sourceRole).toBe("developer");
    expect(sDev2.sequenceOrder).toBe(1);
    expect(sDev2.operation).toBe("create");
    expect(sDev2.baseSha256).toBeNull();
    expect(sDev2.proposedSha256).toBe(sha256Hex(devTestInitial));

    expect(sTester.sourceRole).toBe("tester");
    expect(sTester.sequenceOrder).toBe(2);
    expect(sTester.operation).toBe("update");
    expect(sTester.appliedCleanly).toBe(true);
    expect(sTester.originalContent).toBe(devTestInitial);
    expect(sTester.proposedContent).toBe(testerTestRevised);
    expect(sTester.baseSha256).toBe(sha256Hex(devTestInitial));
    expect(sTester.proposedSha256).toBe(sha256Hex(testerTestRevised));

    // Individual approval of isolated Tester row in approveOrRejectPatch reconstructs post-Developer snapshot
    vi.clearAllMocks();
    mockExecute.mockResolvedValue({ rows: [] });
    mockSelectLimit
      .mockResolvedValueOnce([{ runId: RUN_ID }])
      .mockResolvedValueOnce([testerRow])
      .mockResolvedValueOnce([
        { id: "task-dev-1", role: "developer", outputPayload: { result: devOutput } },
        { id: "task-tester-1", role: "tester", outputPayload: { result: testerOutput } },
      ])
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: [srcFile] } },
      ])
      .mockResolvedValueOnce([
        { id: "task-dev-1", role: "developer", outputPayload: { result: devOutput } },
        { id: "task-tester-1", role: "tester", outputPayload: { result: testerOutput } },
      ])
      .mockResolvedValueOnce([
        { messageType: "source_context", structuredPayload: { sourceFiles: [srcFile] } },
      ]);
    mockUpdateReturning.mockResolvedValueOnce([
      { ...testerRow, approvalStatus: "approved", approvedByUserId: USER_ID, approvedAt: NOW },
    ]);

    const approvedTester = await approveOrRejectPatch({
      patchId: "p-tester-1",
      userId: USER_ID,
      action: "approve",
    });
    expect(approvedTester?.sourceRole).toBe("tester");
    expect(approvedTester?.approvalStatus).toBe("approved");
    expect(approvedTester?.proposedSha256).toBe(sha256Hex(testerTestRevised));
    expect(mockRecordAuditLog).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        action: "patch.approved",
        metadata: expect.objectContaining({
          sourceRole: "tester",
          baseSha256: sha256Hex(devTestInitial),
          proposedSha256: sha256Hex(testerTestRevised),
        }),
      }),
    );
  });

  it("serializes approval against concurrent candidate repair via shared run advisory lock so stale content cannot be validated and committed", async () => {
    const { generateNormalizedUnifiedDiff } = await import("@/lib/diff-utils");
    const { sha256Hex } = await import("@/server/execution/workspace-manager");
    const {
      agentMessages: agentMessagesTable,
      agentTasks: agentTasksTable,
      generatedPatches: generatedPatchesTable,
    } = await import("@/server/db/schema");

    const oldTestContent =
      "import { describe, expect, it } from 'vitest';\nconst x = '100' as any;\ndescribe('d', () => { it('t', () => expect(x).toBe('100')); });\n";
    const repairedTestContent = oldTestContent.replace(/\bas any\b/g, "as unknown as number");

    const oldTestDiff = generateNormalizedUnifiedDiff({
      filePath: "src/discount.test.ts",
      operation: "create",
      originalContent: null,
      proposedContent: oldTestContent,
    });
    const repairedTestDiff = generateNormalizedUnifiedDiff({
      filePath: "src/discount.test.ts",
      operation: "create",
      originalContent: null,
      proposedContent: repairedTestContent,
    });

    const oldDevOutput: DeveloperOutput = {
      ...DEV_OUTPUT,
      affectedFiles: ["src/discount.test.ts"],
      patches: [
        {
          filePath: "src/discount.test.ts",
          operation: "create",
          unifiedDiff: oldTestDiff,
          rationale: "Create test suite.",
          riskLevel: "low",
          relatedTasks: ["t1"],
        },
      ],
    };
    const repairedDevOutput: DeveloperOutput = {
      ...oldDevOutput,
      patches: [{ ...oldDevOutput.patches[0]!, unifiedDiff: repairedTestDiff }],
    };

    // Real stateful FIFO advisory-locked in-memory simulator for Scenario A & B
    const state = {
      patch: {
        ...makePatchRow({ filePath: "src/discount.test.ts", unifiedDiff: oldTestDiff }),
        updatedAt: new Date("2026-12-22T20:23:37.172Z"),
      },
      rawUpdatedAtText: "2026-12-22 20:23:37.17238+00",
      devTask: { id: "task-dev-1", role: "developer", outputPayload: { result: oldDevOutput } },
      sourceMsg: {
        messageType: "source_context",
        structuredPayload: { sourceFiles: SOURCE_FILES },
      },
    };

    let advisoryLockHeld = false;
    const lockWaiters: Array<() => void> = [];
    const acquireAdvisoryMutex = async () => {
      while (advisoryLockHeld) {
        await new Promise<void>((resolve) => lockWaiters.push(resolve));
      }
      advisoryLockHeld = true;
    };
    const releaseAdvisoryMutex = () => {
      advisoryLockHeld = false;
      const next = lockWaiters.shift();
      if (next) next();
    };

    let lookupResolvedSignal!: () => void;
    const lookupDonePromise = new Promise<void>((resolve) => {
      lookupResolvedSignal = resolve;
    });
    let repairLockAcquiredSignal!: () => void;
    const repairLockAcquiredPromise = new Promise<void>((resolve) => {
      repairLockAcquiredSignal = resolve;
    });
    let signalFirstLookup = true;

    const lockOrderPerTx: string[][] = [];

    mockTransaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => {
      let heldInThisTx = false;
      const txLockOrder: string[] = [];
      lockOrderPerTx.push(txLockOrder);

      const tx = {
        execute: async (query: unknown) => {
          const rendered = pgDialect.sqlToQuery(
            query as Parameters<typeof pgDialect.sqlToQuery>[0],
          );
          txLockOrder.push(rendered.sql);
          if (rendered.sql.includes("pg_advisory_xact_lock")) {
            await acquireAdvisoryMutex();
            heldInThisTx = true;
          }
          return { rows: [{ id: RUN_ID }] };
        },
        select: (projection?: Record<string, unknown>) => ({
          from: (table: unknown) => ({
            where: () => ({
              limit: async () => {
                if (table === generatedPatchesTable && projection && "runId" in projection) {
                  const res = [{ runId: state.patch.runId }];
                  if (signalFirstLookup) {
                    signalFirstLookup = false;
                    lookupResolvedSignal();
                    await repairLockAcquiredPromise;
                  }
                  return res;
                }
                if (
                  table === generatedPatchesTable &&
                  projection &&
                  "updatedAtText" in projection
                ) {
                  return [{ patch: { ...state.patch }, updatedAtText: state.rawUpdatedAtText }];
                }
                if (table === generatedPatchesTable) {
                  return [{ ...state.patch }];
                }
                if (table === agentTasksTable) {
                  return [structuredClone(state.devTask)];
                }
                if (table === agentMessagesTable) {
                  return [structuredClone(state.sourceMsg)];
                }
                return [];
              },
            }),
          }),
        }),
        update: () => ({
          set: (vals: Record<string, unknown>) => ({
            where: (condition: unknown) => ({
              returning: async () => {
                const cond = pgDialect.sqlToQuery(
                  condition as Parameters<typeof pgDialect.sqlToQuery>[0],
                );
                // Enforce exact optimistic guards in the simulator (including microsecond updated_at::text)
                const matchesPatch =
                  state.patch.approvalStatus === "pending" &&
                  cond.params.includes(state.patch.unifiedDiff) &&
                  cond.params.includes(state.rawUpdatedAtText);
                if (!matchesPatch) {
                  return [];
                }
                state.patch = {
                  ...state.patch,
                  approvalStatus: vals.approvalStatus as "approved" | "rejected",
                  approvedByUserId: (vals.approvedByUserId as string | null) ?? null,
                  approvedAt: (vals.approvedAt as Date | null) ?? null,
                  updatedAt: vals.updatedAt as Date,
                };
                state.rawUpdatedAtText = (vals.updatedAt as Date).toISOString();
                return [{ ...state.patch }];
              },
            }),
          }),
        }),
      };

      try {
        return await callback(tx);
      } finally {
        if (heldInThisTx) {
          releaseAdvisoryMutex();
        }
      }
    });

    // Scenario A: Approval does lightweight runId lookup on OLD patch; Repair acquires shared run lock first,
    // updates patch + task payloads keeping pending status, commits; Approval then wakes on lock, RELOADS
    // post-repair state, validates NEW content, and commits approval with repaired hash!
    const repairTransaction = async () => {
      await lookupDonePromise;
      await acquireAdvisoryMutex();
      repairLockAcquiredSignal();
      try {
        const repairOrder: string[] = [];
        await acquireRunPatchLocks(
          {
            execute: async (q) => {
              const rendered = pgDialect.sqlToQuery(
                q as Parameters<typeof pgDialect.sqlToQuery>[0],
              );
              repairOrder.push(rendered.sql);
              return { rows: [] };
            },
          },
          { runId: RUN_ID, userId: USER_ID },
        );
        lockOrderPerTx.push(repairOrder);

        state.patch = {
          ...state.patch,
          unifiedDiff: repairedTestDiff,
          updatedAt: new Date("2026-12-22T22:00:00.000Z"),
        };
        state.rawUpdatedAtText = "2026-12-22 22:00:00.000123+00";
        state.devTask = {
          ...state.devTask,
          outputPayload: { result: repairedDevOutput },
        };
      } finally {
        releaseAdvisoryMutex();
      }
    };

    const [approvedAfterRepair] = await Promise.all([
      approveOrRejectPatch({ patchId: PATCH_ID, userId: USER_ID, action: "approve" }),
      repairTransaction(),
    ]);

    expect(approvedAfterRepair?.approvalStatus).toBe("approved");
    expect(approvedAfterRepair?.proposedContent).toBe(repairedTestContent);
    expect(approvedAfterRepair?.proposedSha256).toBe(sha256Hex(repairedTestContent));
    expect(approvedAfterRepair?.proposedSha256).not.toBe(sha256Hex(oldTestContent));

    // Confirm repair & approval used identical advisory lock key and canonical lock ordering
    const approvalLocks = lockOrderPerTx[0]!;
    const repairLocks = lockOrderPerTx[1]!;
    expect(approvalLocks).toEqual(repairLocks);

    // Scenario B: Once approved under shared lock, a subsequent repair seeing approved status must abort
    await acquireAdvisoryMutex();
    try {
      expect(state.patch.approvalStatus).toBe("approved");
    } finally {
      releaseAdvisoryMutex();
    }
  });
});
