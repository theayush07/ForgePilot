import { beforeEach, describe, expect, it, vi } from "vitest";
import { generateNormalizedUnifiedDiff } from "@/lib/diff-utils";
import type { SourceContextFile } from "@/lib/source-context";
import type { DeveloperOutput, TesterOutput } from "@/server/agents/agent-schemas";
import { normalizeTesterOutput } from "@/server/agents/tester-agent";
import { sha256Hex } from "@/server/execution/workspace-manager";

interface StoredPatchRow {
  id: string;
  runId: string;
  taskId: string | null;
  projectId: string;
  userId: string;
  filePath: string;
  unifiedDiff: string;
  rationale: string | null;
  approvalStatus: "pending" | "approved" | "rejected" | "applied";
  approvedByUserId: string | null;
  approvedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  sourceRole: "developer" | "tester";
  operation: string;
  sequenceOrder: number;
  baseSha256: string | null;
  proposedSha256: string | null;
}

const { storedRows, fakeDb } = vi.hoisted(() => {
  const rows: StoredPatchRow[] = [];
  let idSeq = 1;

  function extractStringParams(
    node: unknown,
    seen = new Set<unknown>(),
    out: string[] = [],
  ): string[] {
    if (!node || typeof node !== "object" || seen.has(node)) {
      return out;
    }
    seen.add(node);
    const obj = node as { value?: unknown; queryChunks?: unknown[] };
    if (typeof obj.value === "string") {
      out.push(obj.value);
    }
    if (Array.isArray(obj.queryChunks)) {
      for (const chunk of obj.queryChunks) {
        if (typeof chunk === "string") {
          out.push(chunk);
        } else {
          extractStringParams(chunk, seen, out);
        }
      }
    }
    return out;
  }

  let activeWhereFilter: { runId?: string; userId?: string; taskId?: string | null } = {};

  const db = {
    transaction: async <T>(cb: (tx: unknown) => Promise<T>) => cb(db),
    select: () => ({
      from: () => ({
        where: (expr: unknown) => {
          const params = extractStringParams(expr);
          activeWhereFilter = {
            runId: params.includes("run-1")
              ? "run-1"
              : params.includes("run-2")
                ? "run-2"
                : undefined,
            userId: params.includes("user-1") ? "user-1" : undefined,
            taskId: params.includes("task-tester-1")
              ? "task-tester-1"
              : params.includes("task-dev-1")
                ? "task-dev-1"
                : undefined,
          };
          return {
            orderBy: async () =>
              rows.filter((r) => {
                if (activeWhereFilter.runId && r.runId !== activeWhereFilter.runId) return false;
                if (activeWhereFilter.userId && r.userId !== activeWhereFilter.userId) return false;
                if (activeWhereFilter.taskId && r.taskId !== activeWhereFilter.taskId) return false;
                return Boolean(r);
              }),
          };
        },
      }),
    }),
    insert: () => ({
      values: (
        vals: Array<
          Omit<StoredPatchRow, "id" | "approvedByUserId" | "approvedAt" | "createdAt" | "updatedAt">
        >,
      ) => ({
        returning: async () => {
          const inserted = vals.map((val, idx) => {
            const now = new Date(1_800_000_000_000 + idSeq * 1000 + idx);
            const row: StoredPatchRow = {
              id: `patch-uuid-${idSeq++}`,
              runId: val.runId,
              taskId: val.taskId,
              projectId: val.projectId,
              userId: val.userId,
              filePath: val.filePath,
              unifiedDiff: val.unifiedDiff,
              rationale: val.rationale,
              approvalStatus: val.approvalStatus,
              approvedByUserId: null,
              approvedAt: null,
              createdAt: now,
              updatedAt: now,
              sourceRole: val.sourceRole ?? "developer",
              operation: val.operation ?? "update",
              sequenceOrder: val.sequenceOrder ?? 0,
              baseSha256: val.baseSha256 ?? null,
              proposedSha256: val.proposedSha256 ?? null,
            };
            rows.push(row);
            return row;
          });
          return inserted;
        },
      }),
    }),
  };

  return { storedRows: rows, fakeDb: db };
});

vi.mock("@/server/audit", () => ({
  recordAuditLog: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  getDb: () => fakeDb,
}));

import { persistGeneratedPatches, persistTesterPatches } from "@/server/agents/execution-context";

const SOURCE_FILE: SourceContextFile = {
  path: "src/calc.ts",
  content: "export function add(a: number, b: number): number {\n  return a - b;\n}\n",
  language: "typescript",
  sizeBytes: 69,
};

const UPDATED_SRC = "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
const DEV_TEST =
  "import { describe, expect, it } from 'vitest';\nimport { add } from './calc';\ndescribe('add', () => {\n  it('adds positive numbers', () => expect(add(2, 3)).toBe(5));\n});\n";
const TESTER_REVISED =
  DEV_TEST +
  "describe('add edge cases', () => {\n  it('normalizes negative zero', () => expect(Object.is(add(-0, 0), 0)).toBe(true));\n});\n";

const DEV_DIFF = generateNormalizedUnifiedDiff({
  filePath: "src/calc.ts",
  operation: "update",
  originalContent: SOURCE_FILE.content,
  proposedContent: UPDATED_SRC,
});

const DEV_TEST_DIFF = generateNormalizedUnifiedDiff({
  filePath: "src/calc.test.ts",
  operation: "create",
  originalContent: null,
  proposedContent: DEV_TEST,
});

const DEV_OUTPUT: DeveloperOutput = {
  implementationSummary: "Fix addition.",
  affectedFiles: ["src/calc.ts", "src/calc.test.ts"],
  patches: [
    {
      filePath: "src/calc.ts",
      operation: "update",
      unifiedDiff: DEV_DIFF,
      rationale: "Use addition instead of subtraction.",
      riskLevel: "low",
      relatedTasks: ["t1"],
    },
    {
      filePath: "src/calc.test.ts",
      operation: "create",
      unifiedDiff: DEV_TEST_DIFF,
      rationale: "Initial unit tests.",
      riskLevel: "low",
      relatedTasks: ["t2"],
    },
  ],
  potentialRegressions: [],
  recommendedDependencies: [],
  configurationChanges: [],
};

const TESTER_OUTPUT: TesterOutput = {
  testSummary: "Preserve existing tests and verify negative-zero behavior.",
  testCases: [
    {
      name: "normalizes negative zero",
      testType: "unit",
      description: "Verifies Object.is(add(-0, 0), 0).",
      expectedResult: "Returns +0.",
      priority: "high",
    },
  ],
  proposedTestFiles: [
    {
      filePath: "src/calc.test.ts",
      operation: "update",
      fileContent: TESTER_REVISED,
      rationale: "Append negative-zero edge test over Developer snapshot.",
    },
  ],
  edgeCases: ["-0 input"],
  regressionRisks: [],
};

describe("Phase 6C persistTesterPatches & Developer/Tester patch coexistence", () => {
  beforeEach(() => {
    storedRows.length = 0;
  });

  it("persists Tester v3 proposedTestFiles alongside existing Developer patches as separate pending generated_patches rows", async () => {
    const devRows = await persistGeneratedPatches({
      runId: "run-1",
      taskId: "task-dev-1",
      projectId: "proj-1",
      userId: "user-1",
      patches: DEV_OUTPUT.patches,
      sourceFiles: [SOURCE_FILE],
    });
    expect(devRows).toHaveLength(2);
    expect(devRows[0]).toMatchObject({
      sourceRole: "developer",
      operation: "update",
      sequenceOrder: 0,
      baseSha256: sha256Hex(SOURCE_FILE.content),
      proposedSha256: sha256Hex(UPDATED_SRC),
    });
    expect(devRows[1]).toMatchObject({
      sourceRole: "developer",
      operation: "create",
      sequenceOrder: 1,
      baseSha256: null,
      proposedSha256: sha256Hex(DEV_TEST),
    });

    // Calling Developer persistence again for same taskId stays idempotent
    const repeatDev = await persistGeneratedPatches({
      runId: "run-1",
      taskId: "task-dev-1",
      projectId: "proj-1",
      userId: "user-1",
      patches: DEV_OUTPUT.patches,
    });
    expect(repeatDev).toHaveLength(2);

    // Persist Tester v3 proposals (only fileContent supplied; diff generated against post-Developer snapshot)
    const testerRows = await persistTesterPatches({
      runId: "run-1",
      taskId: "task-tester-1",
      projectId: "proj-1",
      userId: "user-1",
      developerOutput: DEV_OUTPUT,
      testerOutput: TESTER_OUTPUT,
      sourceFiles: [SOURCE_FILE],
    });

    expect(testerRows).toHaveLength(1);
    expect(testerRows[0]?.taskId).toBe("task-tester-1");
    expect(testerRows[0]?.projectId).toBe("proj-1");
    expect(testerRows[0]?.userId).toBe("user-1");
    expect(testerRows[0]?.filePath).toBe("src/calc.test.ts");
    expect(testerRows[0]?.approvalStatus).toBe("pending");
    expect(testerRows[0]?.unifiedDiff).toContain("--- a/src/calc.test.ts");
    expect(testerRows[0]?.unifiedDiff).toContain("+describe('add edge cases'");
    expect(testerRows[0]).toMatchObject({
      sourceRole: "tester",
      operation: "update",
      sequenceOrder: 2,
      baseSha256: sha256Hex(DEV_TEST),
      proposedSha256: sha256Hex(TESTER_REVISED),
    });

    // Total persisted rows in generated_patches = 2 Developer + 1 Tester
    expect(storedRows).toHaveLength(3);

    // Retry persistence for Tester taskId is strictly idempotent
    const repeatTester = await persistTesterPatches({
      runId: "run-1",
      taskId: "task-tester-1",
      projectId: "proj-1",
      userId: "user-1",
      developerOutput: DEV_OUTPUT,
      testerOutput: TESTER_OUTPUT,
      sourceFiles: [SOURCE_FILE],
    });
    expect(repeatTester).toHaveLength(1);
    expect(storedRows).toHaveLength(3);
  });

  it("fails closed without inserting Tester rows if proposedTestFiles contains unsafe paths, secrets, or silent test regressions", async () => {
    await expect(
      persistTesterPatches({
        runId: "run-2",
        taskId: "task-tester-1",
        projectId: "proj-1",
        userId: "user-1",
        developerOutput: DEV_OUTPUT,
        testerOutput: {
          ...TESTER_OUTPUT,
          proposedTestFiles: [
            {
              filePath: "src/calc.test.ts",
              operation: "update",
              // Reduces existing test cases (1 -> 0 `it` blocks) silently
              fileContent: "import { describe } from 'vitest';\ndescribe('empty', () => {});\n",
              rationale: "Drops existing test blocks.",
            },
          ],
        },
        sourceFiles: [SOURCE_FILE],
      }),
    ).rejects.toThrow(/Silent test regression rejected/i);

    await expect(
      persistTesterPatches({
        runId: "run-2",
        taskId: "task-tester-1",
        projectId: "proj-1",
        userId: "user-1",
        developerOutput: DEV_OUTPUT,
        testerOutput: {
          ...TESTER_OUTPUT,
          proposedTestFiles: [
            {
              filePath: "src/secret.test.ts",
              operation: "create",
              fileContent: "export const leaked = 'AIzaSyFakeSecretValue1234567890';\n",
              rationale: "Secret leak attempt.",
            },
          ],
        },
        sourceFiles: [SOURCE_FILE],
      }),
    ).rejects.toThrow(/secret/i);

    await expect(
      persistTesterPatches({
        runId: "run-2",
        taskId: "task-tester-1",
        projectId: "proj-1",
        userId: "user-1",
        developerOutput: DEV_OUTPUT,
        testerOutput: {
          ...TESTER_OUTPUT,
          proposedTestFiles: [
            {
              filePath: "../../.env.local",
              operation: "create",
              fileContent: "export const bad = true;\n",
              rationale: "Escape.",
            },
          ],
        },
        sourceFiles: [SOURCE_FILE],
      }),
    ).rejects.toThrow(/Unsafe test file path/i);

    expect(storedRows).toHaveLength(0);
  });

  it("creates zero generated_patches rows for verified unchanged Tester files and persists only changed files in mixed sets", async () => {
    await persistGeneratedPatches({
      runId: "run-1",
      taskId: "task-dev-1",
      projectId: "proj-1",
      userId: "user-1",
      patches: DEV_OUTPUT.patches,
    });
    expect(storedRows).toHaveLength(2);

    // 1. Raw byte-identical Tester file creates 0 Tester patch rows
    const rawUnchangedTester: TesterOutput = {
      ...TESTER_OUTPUT,
      testSummary: "Verified Developer tests are already complete; no changes needed.",
      proposedTestFiles: [
        {
          filePath: "src/calc.test.ts",
          operation: "update",
          fileContent: DEV_TEST,
          rationale: "Matches Developer test snapshot byte-for-byte.",
        },
      ],
    };
    const normalizedUnchanged = normalizeTesterOutput(rawUnchangedTester, {
      developerOutput: DEV_OUTPUT,
      sourceFiles: [SOURCE_FILE],
    });
    expect(normalizedUnchanged.ok).toBe(true);
    if (!normalizedUnchanged.ok) return;

    const insertedUnchanged = await persistTesterPatches({
      runId: "run-1",
      taskId: "task-tester-1",
      projectId: "proj-1",
      userId: "user-1",
      developerOutput: DEV_OUTPUT,
      testerOutput: normalizedUnchanged.output,
      sourceFiles: [SOURCE_FILE],
    });
    expect(insertedUnchanged).toEqual([]);
    expect(storedRows).toHaveLength(2); // Only the 2 Developer patches exist!

    // 2. Mixed output (1 unchanged + 1 new changed file) persists ONLY the changed file
    const extraTestFileContent =
      "import { describe, expect, it } from 'vitest';\nimport { add } from './calc';\ndescribe('add boundary', () => {\n  it('handles zero', () => expect(Object.is(add(-0, 0), 0)).toBe(true));\n});\n";
    const mixedTesterRows = await persistTesterPatches({
      runId: "run-1",
      taskId: "task-tester-1",
      projectId: "proj-1",
      userId: "user-1",
      developerOutput: DEV_OUTPUT,
      testerOutput: {
        ...TESTER_OUTPUT,
        proposedTestFiles: [
          {
            filePath: "src/calc.test.ts",
            operation: "update",
            fileContent: DEV_TEST,
            rationale: "Unchanged unit suite.",
          },
          {
            filePath: "src/calc.boundary.test.ts",
            operation: "create",
            fileContent: extraTestFileContent,
            rationale: "Create additional boundary suite.",
          },
        ],
      },
      sourceFiles: [SOURCE_FILE],
    });
    expect(mixedTesterRows).toHaveLength(1);
    expect(mixedTesterRows[0]?.filePath).toBe("src/calc.boundary.test.ts");
    expect(mixedTesterRows[0]?.approvalStatus).toBe("pending");
    expect(storedRows).toHaveLength(3);
  });

  it("fails closed in persistTesterPatches for empty unverified output or hash mismatches on verifiedUnchangedFiles", async () => {
    await expect(
      persistTesterPatches({
        runId: "run-2",
        taskId: "task-tester-1",
        projectId: "proj-1",
        userId: "user-1",
        developerOutput: DEV_OUTPUT,
        testerOutput: {
          ...TESTER_OUTPUT,
          proposedTestFiles: [],
          verifiedUnchangedFiles: [],
        },
        sourceFiles: [SOURCE_FILE],
      }),
    ).rejects.toThrow(/propose at least one valid test file change|verify at least one/i);

    await expect(
      persistTesterPatches({
        runId: "run-2",
        taskId: "task-tester-1",
        projectId: "proj-1",
        userId: "user-1",
        developerOutput: DEV_OUTPUT,
        testerOutput: {
          ...TESTER_OUTPUT,
          proposedTestFiles: [],
          noChangesNeeded: true,
          verificationOutcome: "verified_no_changes",
          verifiedUnchangedFiles: [
            {
              filePath: "src/calc.test.ts",
              operation: "update",
              baseSha256: sha256Hex("tampered content\n"),
              proposedSha256: sha256Hex("tampered content\n"),
              rationale: "Tampered hash claim.",
              status: "verified_unchanged",
            },
          ],
        },
        sourceFiles: [SOURCE_FILE],
      }),
    ).rejects.toThrow(/Hash mismatch/i);

    expect(storedRows).toHaveLength(0);
  });
});
