import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeDiffPreview, normalizeGeneratedTypeScriptEof } from "@/lib/diff-utils";
import type { SourceContextFile } from "@/lib/source-context";
import {
  type ArchitectOutput,
  type DeveloperOutput,
  type PlannerOutput,
  type ReviewerOutput,
  TESTER_PROVIDER_JSON_SCHEMA,
  TESTER_PROVIDER_SCHEMA_ID,
  type TesterOutput,
  testerOutputSchema,
} from "@/server/agents/agent-schemas";
import { ArchitectAgent } from "@/server/agents/architect-agent";
import { AgentExecutionError } from "@/server/agents/base-agent";
import {
  auditProposedTestCoverage,
  CORE_TEST_COVERAGE_PROFILE,
  detectSilentTestRegression,
  reconstructPostDeveloperFiles,
} from "@/server/agents/coverage-audit";
import { DeveloperAgent, normalizeDeveloperOutput } from "@/server/agents/developer-agent";
import { PlannerAgent } from "@/server/agents/planner-agent";
import {
  analyzeRequirementsTraceability,
  detectUnauthorizedRoundingInDeveloperOutput,
} from "@/server/agents/requirements-traceability";
import { ReviewerAgent } from "@/server/agents/reviewer-agent";
import { normalizeTesterOutput, TesterAgent } from "@/server/agents/tester-agent";
import { MockLLMProvider } from "@/server/ai/mock-provider";
import { sha256Hex } from "@/server/execution/workspace-manager";

const {
  mockGetUserProjectById,
  mockCreatePendingAgentRun,
  mockTransitionRunToRunning,
  mockStartAgentTask,
  mockCompleteAgentTaskWithMessage,
  mockFailAgentTaskWithMessage,
  mockPersistGeneratedPatches,
  mockPersistCodeReview,
  mockRecordAgentMessage,
  mockCompleteAgentRun,
  mockFailAgentRun,
} = vi.hoisted(() => ({
  mockGetUserProjectById: vi.fn(),
  mockCreatePendingAgentRun: vi.fn(),
  mockTransitionRunToRunning: vi.fn(),
  mockStartAgentTask: vi.fn(),
  mockCompleteAgentTaskWithMessage: vi.fn(),
  mockFailAgentTaskWithMessage: vi.fn(),
  mockPersistGeneratedPatches: vi.fn(),
  mockPersistCodeReview: vi.fn(),
  mockRecordAgentMessage: vi.fn(),
  mockCompleteAgentRun: vi.fn(),
  mockFailAgentRun: vi.fn(),
}));

vi.mock("@/server/projects/service", () => ({
  getUserProjectById: mockGetUserProjectById,
}));

vi.mock("@/server/agents/execution-context", () => ({
  createPendingAgentRun: mockCreatePendingAgentRun,
  transitionRunToRunning: mockTransitionRunToRunning,
  startAgentTask: mockStartAgentTask,
  completeAgentTaskWithMessage: mockCompleteAgentTaskWithMessage,
  failAgentTaskWithMessage: mockFailAgentTaskWithMessage,
  persistGeneratedPatches: mockPersistGeneratedPatches,
  persistTesterPatches: vi.fn().mockResolvedValue([]),
  persistCodeReview: mockPersistCodeReview,
  recordAgentMessage: mockRecordAgentMessage,
  completeAgentRun: mockCompleteAgentRun,
  failAgentRun: mockFailAgentRun,
  getOwnedAgentRunForRetry: vi.fn(),
  resumeFailedRunToRunning: vi.fn(),
  updateAgentTaskRetryProgress: vi.fn(),
}));

import { CoordinatorAgent } from "@/server/agents/coordinator";

const TAX_RATE_BASELINE = [
  "export function applyTaxRate(",
  "  subtotal: number,",
  "  ratePercent: number",
  "): number {",
  "  return subtotal + subtotal * ratePercent;",
  "}",
  "",
].join("\n");

const TAX_RATE_HARDENED = [
  "export function applyTaxRate(",
  "  subtotal: number,",
  "  ratePercent: number",
  "): number {",
  "  if (typeof subtotal !== 'number' || !Number.isFinite(subtotal)) {",
  "    throw new TypeError('Subtotal must be a finite number');",
  "  }",
  "  if (typeof ratePercent !== 'number' || !Number.isFinite(ratePercent)) {",
  "    throw new TypeError('Rate percent must be a finite number');",
  "  }",
  "  if (subtotal < 0) {",
  "    throw new RangeError('Subtotal cannot be negative');",
  "  }",
  "  if (ratePercent < 0 || ratePercent > 100) {",
  "    throw new RangeError('Rate percent must be between 0 and 100');",
  "  }",
  "  const result = subtotal + subtotal * (ratePercent / 100);",
  "  return result === 0 ? 0 : result;",
  "}",
  "",
].join("\n");

const DEV_INITIAL_TAX_TEST = [
  "import { describe, expect, it } from 'vitest';",
  "import { applyTaxRate } from './tax';",
  "",
  "describe('applyTaxRate', () => {",
  "  it('computes normal and boundary tax rates', () => {",
  "    expect(applyTaxRate(100, 10)).toBe(110);",
  "    expect(applyTaxRate(0, 15)).toBe(0);",
  "    expect(applyTaxRate(100, 0)).toBe(100);",
  "    expect(applyTaxRate(100, 100)).toBe(200);",
  "  });",
  "",
  "  it('rejects negative and invalid inputs', () => {",
  "    expect(() => applyTaxRate(-1, 10)).toThrow(RangeError);",
  "    expect(() => applyTaxRate(100, -1)).toThrow(RangeError);",
  "    expect(() => applyTaxRate(100, 101)).toThrow(RangeError);",
  "    expect(() => applyTaxRate(NaN, 10)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(100, NaN)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(Infinity, 10)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(100, Infinity)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(-Infinity, 10)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(100, -Infinity)).toThrow(TypeError);",
  "    expect(() => applyTaxRate('100' as unknown as number, 10)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(100, null as unknown as number)).toThrow(TypeError);",
  "  });",
  "",
  "  it('normalizes negative zero across combinations', () => {",
  "    expect(Object.is(applyTaxRate(-0, 50), 0)).toBe(true);",
  "    expect(Object.is(applyTaxRate(-0, 0), 0)).toBe(true);",
  "    expect(Object.is(applyTaxRate(0, -0), 0)).toBe(true);",
  "    expect(Object.is(applyTaxRate(-0, 100), 0)).toBe(true);",
  "  });",
  "",
  "  it('handles floating point precision', () => {",
  "    expect(applyTaxRate(19.99, 8.25)).toBe(21.639175);",
  "  });",
  "});",
  "",
].join("\n");

const TESTER_REVISED_TAX_TEST = [
  "import { describe, expect, it } from 'vitest';",
  "import { applyTaxRate } from './tax';",
  "",
  "describe('applyTaxRate', () => {",
  "  it('computes normal and boundary tax rates', () => {",
  "    expect(applyTaxRate(100, 10)).toBe(110);",
  "    expect(applyTaxRate(0, 15)).toBe(0);",
  "    expect(applyTaxRate(100, 0)).toBe(100);",
  "    expect(applyTaxRate(100, 100)).toBe(200);",
  "  });",
  "",
  "  it('rejects negative and invalid inputs', () => {",
  "    expect(() => applyTaxRate(-1, 10)).toThrow(RangeError);",
  "    expect(() => applyTaxRate(100, -1)).toThrow(RangeError);",
  "    expect(() => applyTaxRate(100, 101)).toThrow(RangeError);",
  "    expect(() => applyTaxRate(NaN, 10)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(100, NaN)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(Infinity, 10)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(100, Infinity)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(-Infinity, 10)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(100, -Infinity)).toThrow(TypeError);",
  "    expect(() => applyTaxRate('100' as unknown as number, 10)).toThrow(TypeError);",
  "    expect(() => applyTaxRate(100, null as unknown as number)).toThrow(TypeError);",
  "  });",
  "",
  "  it('normalizes negative zero across combinations', () => {",
  "    expect(Object.is(applyTaxRate(-0, 50), 0)).toBe(true);",
  "    expect(Object.is(applyTaxRate(-0, 0), 0)).toBe(true);",
  "    expect(Object.is(applyTaxRate(0, -0), 0)).toBe(true);",
  "    expect(Object.is(applyTaxRate(-0, 100), 0)).toBe(true);",
  "  });",
  "",
  "  it('handles floating point precision', () => {",
  "    expect(applyTaxRate(19.99, 8.25)).toBeCloseTo(21.639175, 4);",
  "  });",
  "});",
  "",
].join("\n");

const SOURCE_FILES: SourceContextFile[] = [
  {
    path: "src/tax.ts",
    content: TAX_RATE_BASELINE,
    language: "typescript",
    sizeBytes: TAX_RATE_BASELINE.length,
  },
];

const PLAN_FIXTURE: PlannerOutput = {
  taskTitle: "Harden applyTaxRate validation without rounding",
  objective:
    "Fix applyTaxRate percentage calculation and validate finite inputs with comprehensive Vitest tests. Do not introduce arbitrary rounding and preserve the existing function signature.",
  complexity: "low",
  requirements: [
    "Fix percentage division by 100",
    "Validate finite non-negative subtotal and 0-100 ratePercent",
    "Do not introduce arbitrary decimal rounding",
    "Preserve the existing function signature",
    "Provide comprehensive Vitest unit tests",
  ],
  subtasks: [
    {
      id: "t1",
      title: "Fix calculation and input guards",
      description: "Divide ratePercent by 100, reject NaN/Infinity/negatives, normalize -0.",
      priority: "high",
    },
    {
      id: "t2",
      title: "Add Vitest tests",
      description:
        "Cover boundaries, NaN, +/-Infinity, -0 combinations, invalid runtime types, float tolerance.",
      priority: "high",
    },
  ],
  risks: [],
  assumptions: [],
  openQuestions: [],
};

const ARCH_WITH_CONFLICTING_ROUNDING: ArchitectOutput = {
  architectureSummary:
    "Harden pure utility function and optionally apply 2-decimal currency rounding before returning.",
  components: [
    {
      name: "applyTaxRate",
      responsibility: "Validates inputs and returns calculated monetary total.",
    },
  ],
  apiChanges: [
    "No breaking signature change required; optional rounding to two decimal places recommended.",
  ],
  databaseChanges: [],
  dataFlows: ["Input validation -> ratePercent / 100 -> currency rounding -> return result."],
  securityConsiderations: ["Reject NaN and Infinity via Number.isFinite."],
  tradeoffs: ["Two-decimal rounding avoids floating-point formatting noise."],
  implementationSteps: [
    "Validate subtotal and ratePercent with Number.isFinite.",
    "Round result to two decimal places with Math.round((total) * 100) / 100.",
  ],
};

function makeDeveloperOutput(implContent: string, testContent?: string): DeveloperOutput {
  const patches: DeveloperOutput["patches"] = [
    {
      filePath: "src/tax.ts",
      operation: "update",
      unifiedDiff: [
        "--- a/src/tax.ts",
        "+++ b/src/tax.ts",
        "@@ -1,6 +1,18 @@",
        " export function applyTaxRate(",
        "   subtotal: number,",
        "   ratePercent: number",
        " ): number {",
        "-  return subtotal + subtotal * ratePercent;",
        "+  if (typeof subtotal !== 'number' || !Number.isFinite(subtotal)) {",
        "+    throw new TypeError('Subtotal must be a finite number');",
        "+  }",
        "+  if (typeof ratePercent !== 'number' || !Number.isFinite(ratePercent)) {",
        "+    throw new TypeError('Rate percent must be a finite number');",
        "+  }",
        "+  if (subtotal < 0) {",
        "+    throw new RangeError('Subtotal cannot be negative');",
        "+  }",
        "+  if (ratePercent < 0 || ratePercent > 100) {",
        "+    throw new RangeError('Rate percent must be between 0 and 100');",
        "+  }",
        "+  const result = subtotal + subtotal * (ratePercent / 100);",
        "+  return result === 0 ? 0 : result;",
        " }",
        "",
      ].join("\n"),
      rationale: "Correct percentage formula and harden finite boundary checks.",
      riskLevel: "low",
      relatedTasks: ["t1"],
    },
  ];

  // If custom implContent (e.g. unauthorized rounding) is passed, synthesize diff simply:
  if (implContent !== TAX_RATE_HARDENED) {
    const implLines = implContent.replace(/\r\n/g, "\n").trimEnd().split("\n");
    const baseLines = TAX_RATE_BASELINE.trimEnd().split("\n");
    patches[0]!.unifiedDiff = [
      "--- a/src/tax.ts",
      "+++ b/src/tax.ts",
      `@@ -1,${baseLines.length} +1,${implLines.length} @@`,
      ...baseLines.map((l) => `-${l}`),
      ...implLines.map((l) => `+${l}`),
      "",
    ].join("\n");
  }

  if (testContent !== undefined) {
    const testLines = testContent.replace(/\r\n/g, "\n").trimEnd().split("\n");
    patches.push({
      filePath: "src/tax.test.ts",
      operation: "create",
      unifiedDiff: [
        "--- /dev/null",
        "+++ b/src/tax.test.ts",
        `@@ -0,0 +1,${testLines.length} @@`,
        ...testLines.map((l) => `+${l}`),
        "",
      ].join("\n"),
      rationale: "Initial Vitest suite for applyTaxRate.",
      riskLevel: "low",
      relatedTasks: ["t2"],
    });
  }

  return {
    implementationSummary: "Fixed applyTaxRate percentage math and added boundary validation.",
    affectedFiles: testContent ? ["src/tax.ts", "src/tax.test.ts"] : ["src/tax.ts"],
    patches,
    potentialRegressions: [],
    recommendedDependencies: [],
    configurationChanges: [],
  };
}

describe("Tester full-file architecture, context-drift elimination, and requirements traceability", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUserProjectById.mockResolvedValue({
      id: "proj-1",
      userId: "user-1",
      name: "ForgePilot",
      description: "Financial tax utility",
      defaultBranch: "main",
    });
    mockCreatePendingAgentRun.mockResolvedValue("run-1");
    mockTransitionRunToRunning.mockResolvedValue(undefined);
    let taskCounter = 0;
    mockStartAgentTask.mockImplementation(async () => `task-${++taskCounter}`);
    mockCompleteAgentTaskWithMessage.mockResolvedValue(undefined);
    mockPersistGeneratedPatches.mockResolvedValue(undefined);
    mockPersistCodeReview.mockResolvedValue(undefined);
    mockRecordAgentMessage.mockResolvedValue("msg-1");
    mockCompleteAgentRun.mockResolvedValue(undefined);
    mockFailAgentTaskWithMessage.mockResolvedValue(undefined);
    mockFailAgentRun.mockResolvedValue(undefined);
  });

  it("uses v3 full-file schema without raw diff fields in provider schema and avoids calculateDiscount hardcoding", () => {
    expect(TESTER_PROVIDER_SCHEMA_ID).toBe("forgepilot.tester.v3");
    const proposedProps =
      TESTER_PROVIDER_JSON_SCHEMA.properties?.proposedTestFiles?.items?.properties ?? {};
    expect(Object.keys(proposedProps)).toEqual([
      "filePath",
      "operation",
      "fileContent",
      "rationale",
    ]);
    expect(TESTER_PROVIDER_JSON_SCHEMA.properties?.proposedTestFiles?.items?.required).toEqual([
      "filePath",
      "operation",
      "fileContent",
      "rationale",
    ]);

    const tester = new TesterAgent();
    expect(tester.schemaId).toBe("forgepilot.tester.v3");
    expect(tester.systemInstruction).not.toContain("calculateDiscount");
    expect(tester.systemInstruction).toContain("Full-File Output Contract");
    expect(tester.systemInstruction).toContain("Regression Preservation");
  });

  it("converts Tester full-file create and update outputs into clean incremental unified diffs passing computeDiffPreview", async () => {
    const devOut = makeDeveloperOutput(TAX_RATE_HARDENED, DEV_INITIAL_TAX_TEST);
    const postDevSnapshots = reconstructPostDeveloperFiles(SOURCE_FILES, devOut);

    expect(postDevSnapshots.map((f) => f.path)).toEqual(["src/tax.ts", "src/tax.test.ts"]);

    const provider = new MockLLMProvider({
      roleModels: { tester: "gemini-3.5-flash-lite" },
      handler: (req) => {
        expect(req.input).toContain("<post_developer_file_snapshots>");
        expect(req.input).toContain("src/tax.test.ts");
        return {
          testSummary:
            "Updated src/tax.test.ts with toBeCloseTo() and added new e2e integration scenario file.",
          testCases: [
            {
              name: "uses toBeCloseTo for fractional tax result",
              testType: "unit",
              description: "Replaces strict decimal equality with toBeCloseTo(21.639175, 4).",
              expectedResult: "Passes reliably.",
              priority: "high",
            },
            {
              name: "integration smoke suite for billing pipeline",
              testType: "integration",
              description: "Exercises applyTaxRate in multi-item invoice calculation.",
              expectedResult: "Invoice totals match exact expected values.",
              priority: "medium",
            },
          ],
          proposedTestFiles: [
            {
              filePath: "src/tax.test.ts",
              operation: "update",
              // Note: omit trailing newline intentionally here to test TypeScript EOF normalization!
              fileContent: TESTER_REVISED_TAX_TEST.trimEnd(),
              rationale:
                "Preserve all existing cases and switch fractional assertion to toBeCloseTo.",
            },
            {
              filePath: "tests/integration/tax-invoice.test.ts",
              operation: "create",
              fileContent: [
                "import { describe, expect, it } from 'vitest';",
                "import { applyTaxRate } from '../../src/tax';",
                "",
                "describe('invoice tax integration', () => {",
                "  it('aggregates multiple taxed line items accurately', () => {",
                "    const total = applyTaxRate(50, 10) + applyTaxRate(25, 20);",
                "    expect(total).toBeCloseTo(85, 6);",
                "  });",
                "});",
              ].join("\n"),
              rationale: "Add new integration test file for invoice composition.",
            },
          ],
          edgeCases: [
            "Negative zero combinations (-0, 50), (-0, 0), (0, -0), (-0, 100) with Object.is",
            "NaN and +/-Infinity on both parameters",
            "IEEE-754 precision tolerance via toBeCloseTo()",
          ],
          regressionRisks: [],
        } satisfies TesterOutput;
      },
    });

    const testerAgent = new TesterAgent();
    const res = await testerAgent.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: devOut,
        postDeveloperFiles: postDevSnapshots,
        reviewerOutput: {
          reviewSummary: "Use toBeCloseTo for fractional tax result.",
          verdict: "changes_requested",
          findings: [],
          unsupportedAssumptions: [],
        },
      },
      { provider },
    );

    expect(res.output.proposedTestFiles).toHaveLength(2);

    const updatedTestPatch = res.output.proposedTestFiles[0]!;
    expect(updatedTestPatch.operation).toBe("update");
    expect(updatedTestPatch.fileContent?.endsWith("\n")).toBe(true);
    expect(updatedTestPatch.unifiedDiff).toBeDefined();
    expect(updatedTestPatch.unifiedDiff).toContain("--- a/src/tax.test.ts");
    expect(updatedTestPatch.unifiedDiff).toContain("+++ b/src/tax.test.ts");
    expect(updatedTestPatch.unifiedDiff).toContain(
      "-    expect(applyTaxRate(19.99, 8.25)).toBe(21.639175);",
    );
    expect(updatedTestPatch.unifiedDiff).toContain(
      "+    expect(applyTaxRate(19.99, 8.25)).toBeCloseTo(21.639175, 4);",
    );
    // Incremental diff should be small (~7-12 lines), NOT rewriting unchanged earlier tests!
    expect(updatedTestPatch.unifiedDiff!.split("\n").length).toBeLessThan(18);

    const previewUpdated = computeDiffPreview({
      originalContent: DEV_INITIAL_TAX_TEST,
      operation: "update",
      unifiedDiff: updatedTestPatch.unifiedDiff!,
    });
    expect(previewUpdated.appliedCleanly).toBe(true);
    expect(previewUpdated.proposedContent).toBe(TESTER_REVISED_TAX_TEST);

    const createdTestPatch = res.output.proposedTestFiles[1]!;
    expect(createdTestPatch.operation).toBe("create");
    expect(createdTestPatch.fileContent?.endsWith("\n")).toBe(true);
    expect(createdTestPatch.unifiedDiff).toContain("--- /dev/null");
    expect(createdTestPatch.unifiedDiff).toContain("+++ b/tests/integration/tax-invoice.test.ts");
    const previewCreated = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: createdTestPatch.unifiedDiff!,
    });
    expect(previewCreated.appliedCleanly).toBe(true);
    expect(previewCreated.proposedContent).toBe(createdTestPatch.fileContent);
  });

  it("prevents context drift even in long multi-block files because ForgePilot computes hunks deterministically", () => {
    const devLongTest = [
      "import { describe, expect, it } from 'vitest';",
      "import { applyTaxRate } from './tax';",
      "",
      "describe('applyTaxRate extended suite', () => {",
      ...Array.from(
        { length: 45 },
        (_, i) =>
          `  it('case ${i + 1}', () => { expect(applyTaxRate(${i + 1}, 10)).toBeCloseTo(${((i + 1) * 1.1).toFixed(4)}, 4); });`,
      ),
      "  it('normalizes -0 across all spots', () => {",
      "    expect(Object.is(applyTaxRate(-0, 50), 0)).toBe(true);",
      "    expect(Object.is(applyTaxRate(-0, 0), 0)).toBe(true);",
      "    expect(Object.is(applyTaxRate(0, -0), 0)).toBe(true);",
      "    expect(Object.is(applyTaxRate(-0, 100), 0)).toBe(true);",
      "  });",
      "  it('legacy line to fix', () => {",
      "    expect(applyTaxRate(19.99, 8.25)).toBe(21.639175);",
      "  });",
      "});",
      "",
    ].join("\n");

    const testerEditedLongTest = devLongTest.replace(
      "expect(applyTaxRate(19.99, 8.25)).toBe(21.639175);",
      "expect(applyTaxRate(19.99, 8.25)).toBeCloseTo(21.639175, 4);",
    );

    const devOut = makeDeveloperOutput(TAX_RATE_HARDENED, devLongTest);
    const normalized = normalizeTesterOutput(
      {
        testSummary: "Fixed distant assertion line cleanly without hand-written line numbers.",
        testCases: [
          {
            name: "precision tolerance fix",
            testType: "unit",
            description: "Updates distant line 56 assertion cleanly.",
            expectedResult: "Diff applies cleanly.",
            priority: "high",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            fileContent: testerEditedLongTest,
            rationale: "Avoid brittle line-number math by supplying complete revised file.",
          },
        ],
        edgeCases: ["IEEE-754 floating point tolerance"],
        regressionRisks: [],
      },
      {
        developerOutput: devOut,
        sourceFiles: SOURCE_FILES,
      },
    );

    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;

    const preview = computeDiffPreview({
      originalContent: devLongTest,
      operation: "update",
      unifiedDiff: normalized.output.proposedTestFiles[0]!.unifiedDiff,
    });
    expect(preview.appliedCleanly).toBe(true);
    expect(preview.proposedContent).toBe(testerEditedLongTest);
    expect(normalized.output.proposedTestFiles[0]!.unifiedDiff).toContain("@@ -54,6 +54,6 @@");
  });

  it("rejects silent test removals, capability regressions, missing snapshots, conflicts, malformed content, and secrets", () => {
    const devOut = makeDeveloperOutput(TAX_RATE_HARDENED, DEV_INITIAL_TAX_TEST);

    // 1. Dropping existing negative-zero / Object.is check
    const droppedNegZero = DEV_INITIAL_TAX_TEST.replace(
      /\s*expect\(Object\.is\(applyTaxRate\([^;]+;\n/g,
      "\n    expect(applyTaxRate(0, 50)).toBe(0);\n",
    );
    const reg1 = detectSilentTestRegression(DEV_INITIAL_TAX_TEST, droppedNegZero);
    expect(reg1.hasRegression).toBe(true);
    const resDroppedNegZero = normalizeTesterOutput(
      {
        testSummary: "Dropped -0 check.",
        testCases: [
          {
            name: "basic",
            testType: "unit",
            description: "Basic test case.",
            expectedResult: "Passes.",
            priority: "medium",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            fileContent: droppedNegZero,
            rationale: "Replaces negative zero checks silently.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(resDroppedNegZero.ok).toBe(false);
    if (!resDroppedNegZero.ok) {
      expect(resDroppedNegZero.reason).toContain("Silent test regression");
    }

    // 2. Dropping an entire `it(...)` block
    const droppedTestBlock = DEV_INITIAL_TAX_TEST.replace(
      /\n\s*it\('handles floating point precision'[\s\S]*?\n\s*\}\);\n/,
      "\n",
    );
    const resDroppedBlock = normalizeTesterOutput(
      {
        testSummary: "Drops test block.",
        testCases: [
          {
            name: "basic",
            testType: "unit",
            description: "Basic test case.",
            expectedResult: "Passes.",
            priority: "medium",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            fileContent: droppedTestBlock,
            rationale: "Removes precision block.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(resDroppedBlock.ok).toBe(false);

    // 3. Missing snapshot for `operation: "update"` fails closed
    const missingSnapshot = normalizeTesterOutput(
      {
        testSummary: "Update non-existent file.",
        testCases: [
          {
            name: "missing snapshot",
            testType: "unit",
            description: "Tries to update missing file.",
            expectedResult: "Should fail.",
            priority: "medium",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/does-not-exist.test.ts",
            operation: "update",
            fileContent: TESTER_REVISED_TAX_TEST,
            rationale: "Invalid update target.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(missingSnapshot.ok).toBe(false);
    if (!missingSnapshot.ok) {
      expect(missingSnapshot.reason).toContain("Missing snapshot");
    }

    // 4. Conflicting `operation: "create"` when file already exists in post-Developer snapshot
    const conflictingCreate = normalizeTesterOutput(
      {
        testSummary: "Conflicting create.",
        testCases: [
          {
            name: "conflicting create",
            testType: "unit",
            description: "Creates already existing file.",
            expectedResult: "Should fail.",
            priority: "medium",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "create",
            fileContent: TESTER_REVISED_TAX_TEST,
            rationale: "Wrong operation for existing snapshot.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(conflictingCreate.ok).toBe(false);
    if (!conflictingCreate.ok) {
      expect(conflictingCreate.reason).toContain("Conflicting output");
    }

    // 5. Raw diff headers or merge conflict markers pasted inside fileContent fail closed
    const malformedConflictMarkers = normalizeTesterOutput(
      {
        testSummary: "Contains conflict markers.",
        testCases: [
          {
            name: "malformed",
            testType: "unit",
            description: "Conflict markers inside fileContent.",
            expectedResult: "Rejected.",
            priority: "medium",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            fileContent: `${TESTER_REVISED_TAX_TEST}\n<<<<<<< HEAD\n=======\n>>>>>>> main\n`,
            rationale: "Conflict marker injection.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(malformedConflictMarkers.ok).toBe(false);
    if (!malformedConflictMarkers.ok) {
      expect(malformedConflictMarkers.reason).toContain("merge conflict markers");
    }

    const malformedEmbeddedDiff = normalizeTesterOutput(
      {
        testSummary: "Contains embedded unified diff.",
        testCases: [
          {
            name: "malformed diff",
            testType: "unit",
            description: "Raw diff pasted into fileContent.",
            expectedResult: "Rejected.",
            priority: "medium",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            fileContent: [
              "--- a/src/tax.test.ts",
              "+++ b/src/tax.test.ts",
              "@@ -1,2 +1,2 @@",
              "-old",
              "+new",
              DEV_INITIAL_TAX_TEST,
            ].join("\n"),
            rationale: "Raw diff headers pasted into fileContent.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(malformedEmbeddedDiff.ok).toBe(false);
    if (!malformedEmbeddedDiff.ok) {
      expect(malformedEmbeddedDiff.reason).toContain("raw unified diff");
    }

    // 6. Duplicate filePath rejected
    const duplicatePaths = normalizeTesterOutput(
      {
        testSummary: "Duplicate test paths.",
        testCases: [
          {
            name: "duplicate",
            testType: "unit",
            description: "Tries specifying same file twice.",
            expectedResult: "Rejected.",
            priority: "medium",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "tests/a.test.ts",
            operation: "create",
            fileContent: "export const a = 1;\n",
            rationale: "First entry.",
          },
          {
            filePath: "tests/a.test.ts",
            operation: "create",
            fileContent: "export const a = 2;\n",
            rationale: "Conflicting duplicate entry.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(duplicatePaths.ok).toBe(false);

    // 7. Traversal path & secret rejected at schema / normalizer boundary
    expect(
      testerOutputSchema.safeParse({
        testSummary: "Unsafe secret in fileContent.",
        testCases: [
          {
            name: "secret leak",
            testType: "unit",
            description: "Embeds key literal.",
            expectedResult: "Rejected.",
            priority: "high",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/secret.test.ts",
            operation: "create",
            fileContent: "export const key = 'AIzaSyFakeSecretValue1234567890abcd';\n",
            rationale: "Leaks API key.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      }).success,
    ).toBe(false);
  });

  it("preserves full compatibility with historical persisted unifiedDiff-only Tester outputs", () => {
    const legacyPayload = {
      testSummary: "Legacy persisted incremental Tester diff from earlier run.",
      testCases: [
        {
          name: "toBeCloseTo float assertion",
          testType: "unit",
          description: "Validates historical schema compatibility.",
          expectedResult: "Parses cleanly.",
          priority: "high",
        },
      ],
      proposedTestFiles: [
        {
          filePath: "src/tax.test.ts",
          unifiedDiff: [
            "--- a/src/tax.test.ts",
            "+++ b/src/tax.test.ts",
            "@@ -31,6 +31,6 @@",
            "   });",
            " ",
            "   it('handles floating point precision', () => {",
            "-    expect(applyTaxRate(19.99, 8.25)).toBe(21.639175);",
            "+    expect(applyTaxRate(19.99, 8.25)).toBeCloseTo(21.639175, 4);",
            "   });",
            " });",
          ].join("\n"),
          rationale: "Historical diff-only payload.",
        },
      ],
      edgeCases: ["IEEE-754 precision"],
      regressionRisks: [],
    };

    const parsed = testerOutputSchema.safeParse(legacyPayload);
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const devOut = makeDeveloperOutput(TAX_RATE_HARDENED, DEV_INITIAL_TAX_TEST);
    const normalized = normalizeTesterOutput(parsed.data, {
      developerOutput: devOut,
      sourceFiles: SOURCE_FILES,
    });
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;
    expect(normalized.output.proposedTestFiles[0]!.unifiedDiff).toContain("toBeCloseTo");
  });

  it("enforces requirements traceability precedence: overrides conflicting Architect rounding in Developer & Reviewer", async () => {
    const planner = new PlannerAgent();
    const architect = new ArchitectAgent();
    expect(planner.systemInstruction).toContain("openQuestions");
    expect(planner.systemInstruction).toContain("negative constraints");
    expect(architect.systemInstruction).toContain("strict precedence");
    expect(architect.systemInstruction).toContain("monetary rounding");

    // 1. Analyze traceability when Architect recommends 2-decimal rounding despite explicit user prohibition
    const analysis = analyzeRequirementsTraceability({
      userPrompt: PLAN_FIXTURE.objective,
      plan: PLAN_FIXTURE,
      architecture: ARCH_WITH_CONFLICTING_ROUNDING,
    });
    expect(analysis.userForbidsRounding).toBe(true);
    expect(analysis.archSuggestsRounding).toBe(true);
    expect(analysis.conflicts.some((c) => c.id === "architect-rounding-contradicts-user")).toBe(
      true,
    );
    expect(analysis.traceabilityGuidance.join("\n")).toContain("PRECEDENCE ORDER");

    // 2. DeveloperAgent surfaces conflict guidance and preserves unrounded formula cleanly
    const compliantProvider = new MockLLMProvider({
      roleModels: { developer: "gemini-helium" },
      handler: (req) => {
        expect(req.input).toContain("<requirements_traceability_conflicts>");
        expect(req.input).toContain("Do NOT implement Math.round");
        return makeDeveloperOutput(TAX_RATE_HARDENED, DEV_INITIAL_TAX_TEST);
      },
    });
    const devAgent = new DeveloperAgent();
    const compliantDev = await devAgent.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        architecture: ARCH_WITH_CONFLICTING_ROUNDING,
        sourceFiles: SOURCE_FILES,
      },
      { provider: compliantProvider },
    );
    expect(compliantDev.output.patches[0]!.unifiedDiff).not.toContain("Math.round");

    // 3. If an unaligned LLM still injects Math.round from Architect suggestion, DeveloperAgent fails closed
    const unauthorizedRoundedImpl = TAX_RATE_HARDENED.replace(
      "  const result = subtotal + subtotal * (ratePercent / 100);\n  return result === 0 ? 0 : result;",
      "  const result = Math.round((subtotal + subtotal * (ratePercent / 100)) * 100) / 100;\n  return result === 0 ? 0 : result;",
    );
    const nonCompliantProvider = new MockLLMProvider({
      roleModels: { developer: "gemini-helium" },
      handler: () => makeDeveloperOutput(unauthorizedRoundedImpl, DEV_INITIAL_TAX_TEST),
    });
    await expect(
      devAgent.execute(
        {
          userPrompt: PLAN_FIXTURE.objective,
          projectName: "ForgePilot",
          projectDescription: null,
          defaultBranch: "main",
          plan: PLAN_FIXTURE,
          architecture: ARCH_WITH_CONFLICTING_ROUNDING,
          sourceFiles: SOURCE_FILES,
        },
        { provider: nonCompliantProvider },
      ),
    ).rejects.toBeInstanceOf(AgentExecutionError);

    // 4. ReviewerAgent + auditProposedTestCoverage also catches unauthorized rounding & escalates verdict
    const roundingDevOut = makeDeveloperOutput(unauthorizedRoundedImpl, DEV_INITIAL_TAX_TEST);
    expect(
      detectUnauthorizedRoundingInDeveloperOutput({
        userPrompt: PLAN_FIXTURE.objective,
        plan: PLAN_FIXTURE,
        developerOutput: roundingDevOut,
      }).hasViolation,
    ).toBe(true);

    const reviewer = new ReviewerAgent({ coverageProfiles: [CORE_TEST_COVERAGE_PROFILE] });
    const revResult = await reviewer.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        architecture: ARCH_WITH_CONFLICTING_ROUNDING,
        developerOutput: roundingDevOut,
        sourceFiles: SOURCE_FILES,
      },
      {
        provider: new MockLLMProvider({
          roleModels: { reviewer: "gemini-3.5-flash-lite" },
          handler: () => ({
            reviewSummary: "Rounded total looks tidy.",
            verdict: "approved",
            findings: [],
            unsupportedAssumptions: [],
          }),
        }),
      },
    );
    expect(revResult.output.verdict).toBe("changes_requested");
    expect(revResult.output.findings.some((f) => f.title.includes("Unauthorized Rounding"))).toBe(
      true,
    );
  });

  it("orchestrates end-to-end 5-agent workflow with post-Developer snapshots and passes audit when Tester full-file fixes precision", async () => {
    const devOut = makeDeveloperOutput(TAX_RATE_HARDENED, DEV_INITIAL_TAX_TEST);
    const optimisticReviewer: ReviewerOutput = {
      reviewSummary: "Initial tests look complete.",
      verdict: "approved",
      findings: [],
      unsupportedAssumptions: [],
    };
    const testerOut: TesterOutput = {
      testSummary:
        "Preserved all Developer tests including -0/Object.is/NaN/+Infinity/-Infinity and updated float tolerance.",
      testCases: [
        {
          name: "comprehensive boundary and float precision checks",
          testType: "unit",
          description: "Exercises finite bounds, -0 combinations, and toBeCloseTo precision.",
          expectedResult: "All assertions pass cleanly.",
          priority: "high",
        },
      ],
      proposedTestFiles: [
        {
          filePath: "src/tax.test.ts",
          operation: "update",
          fileContent: TESTER_REVISED_TAX_TEST,
          rationale: "Preserve existing tests while using toBeCloseTo for fractional float check.",
        },
      ],
      edgeCases: [
        "Negative zero (-0) across parameters with Object.is",
        "NaN, +Infinity, and -Infinity on both parameters",
        "Floating-point precision using toBeCloseTo",
      ],
      regressionRisks: [],
    };

    const seenPrompts: string[] = [];
    const provider = new MockLLMProvider({
      roleModels: {
        planner: "gemini-3.5-flash-lite",
        architect: "gemini-3.5-flash-lite",
        developer: "gemini-3.5-flash-lite",
        reviewer: "gemini-3.5-flash-lite",
        tester: "gemini-3.5-flash-lite",
      },
      handler: (req, idx) => {
        seenPrompts.push(req.input);
        switch (idx) {
          case 0:
            return PLAN_FIXTURE;
          case 1:
            return ARCH_WITH_CONFLICTING_ROUNDING;
          case 2:
            return devOut;
          case 3:
            return optimisticReviewer;
          default:
            return testerOut;
        }
      },
    });

    const coordinator = new CoordinatorAgent({ provider });
    const run = await coordinator.orchestrate({
      userId: "user-1",
      projectId: "proj-1",
      prompt: PLAN_FIXTURE.objective,
      sourceFiles: SOURCE_FILES,
    });

    expect(run.status).toBe("completed");
    // Prompt 2 (Developer) and 3 (Reviewer) received traceability conflict guidance; Prompt 4 (Tester) received post-Developer snapshots.
    expect(seenPrompts[2]).toContain("<requirements_traceability_conflicts>");
    expect(seenPrompts[3]).toContain("<requirements_traceability_conflicts>");
    expect(seenPrompts[4]).toContain("<post_developer_file_snapshots>");
    expect(seenPrompts[4]).toContain("src/tax.test.ts");

    expect(run.tester.output?.proposedTestFiles[0]?.unifiedDiff).toContain("toBeCloseTo");
    const finalAudit = auditProposedTestCoverage({
      userPrompt: PLAN_FIXTURE.objective,
      plan: PLAN_FIXTURE,
      sourceFiles: SOURCE_FILES,
      developerOutput: run.developer.output!,
      testerOutput: run.tester.output!,
    });
    expect(finalAudit.passed).toBe(true);
    expect(finalAudit.findings).toHaveLength(0);
    // Initial Reviewer flagged strict float equality (1 call), and post-Tester audit passed cleanly so no 2nd failure overwrite was needed!
    expect(mockPersistCodeReview).toHaveBeenCalledTimes(1);
  });

  it("normalizes extra trailing blank lines in TypeScript files to single newline while preserving historical no-newline snapshots", () => {
    // 1. Direct helper checks
    expect(
      normalizeGeneratedTypeScriptEof({
        filePath: "src/discount.ts",
        content: "export const a = 1;\n\n\n",
        operation: "create",
        originalContent: null,
      }),
    ).toBe("export const a = 1;\n");

    expect(
      normalizeGeneratedTypeScriptEof({
        filePath: "src/discount.ts",
        content: "export const a = 2;\n\n",
        operation: "update",
        originalContent: "export const a = 1;\n",
      }),
    ).toBe("export const a = 2;\n");

    // Preserve intentional no-newline EOF on unchanged historical source snapshot
    expect(
      normalizeGeneratedTypeScriptEof({
        filePath: "src/legacy.ts",
        content: "export const a = 2;",
        operation: "update",
        originalContent: "export const a = 1;",
      }),
    ).toBe("export const a = 2;");

    // Non-TypeScript files remain untouched
    expect(
      normalizeGeneratedTypeScriptEof({
        filePath: "README.md",
        content: "# Title\n\n",
        operation: "update",
        originalContent: "# Title\n",
      }),
    ).toBe("# Title\n\n");

    // 2. Developer normalizer collapses accidental \n\n at EOF (like Run 96c8a0b6)
    const devWithExtraBlank = normalizeDeveloperOutput(
      {
        implementationSummary: "Updated logic cleanly.",
        affectedFiles: ["src/tax.ts"],
        patches: [
          {
            filePath: "src/tax.ts",
            operation: "update",
            unifiedDiff: [
              "--- a/src/tax.ts",
              "+++ b/src/tax.ts",
              "@@ -1,6 +1,7 @@",
              " export function applyTaxRate(",
              "   subtotal: number,",
              "   ratePercent: number",
              " ): number {",
              "-  return subtotal + subtotal * ratePercent;",
              "+  const result = subtotal + subtotal * (ratePercent / 100);",
              "+  return result === 0 ? 0 : result;",
              " }",
              "+",
            ].join("\n"),
            rationale: "Normalized math with accidental trailing blank line in raw LLM diff.",
            riskLevel: "low",
            relatedTasks: ["t1"],
          },
        ],
        potentialRegressions: [],
        recommendedDependencies: [],
        configurationChanges: [],
      },
      SOURCE_FILES,
    );
    expect(devWithExtraBlank.ok).toBe(true);
    if (!devWithExtraBlank.ok) return;

    const cleanDevDiff = devWithExtraBlank.output.patches[0]!.unifiedDiff;
    const cleanDevPreview = computeDiffPreview({
      originalContent: TAX_RATE_BASELINE,
      operation: "update",
      unifiedDiff: cleanDevDiff,
    });
    expect(cleanDevPreview.appliedCleanly).toBe(true);
    expect(cleanDevPreview.proposedContent.endsWith("\n")).toBe(true);
    expect(cleanDevPreview.proposedContent.endsWith("\n\n")).toBe(false);

    // 3. Tester normalizer collapses extra \n\n\n in full-file output cleanly
    const testerWithExtraBlank = normalizeTesterOutput(
      {
        testSummary: "Updated precision tolerance assertion.",
        testCases: [
          {
            name: "precision check",
            testType: "unit",
            description: "Asserts fractional accuracy with toBeCloseTo.",
            expectedResult: "Passes reliably.",
            priority: "high",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            fileContent: `${TESTER_REVISED_TAX_TEST}\n\n`,
            rationale: "LLM added extra blank lines after closing brace.",
          },
        ],
        edgeCases: ["IEEE-754 precision"],
        regressionRisks: [],
      },
      {
        developerOutput: makeDeveloperOutput(TAX_RATE_HARDENED, DEV_INITIAL_TAX_TEST),
        sourceFiles: SOURCE_FILES,
      },
    );
    expect(testerWithExtraBlank.ok).toBe(true);
    if (!testerWithExtraBlank.ok) return;

    const proposedTest = testerWithExtraBlank.output.proposedTestFiles[0]!;
    expect(proposedTest.fileContent?.endsWith("\n")).toBe(true);
    expect(proposedTest.fileContent?.endsWith("\n\n")).toBe(false);
    const previewTester = computeDiffPreview({
      originalContent: DEV_INITIAL_TAX_TEST,
      operation: "update",
      unifiedDiff: proposedTest.unifiedDiff,
    });
    expect(previewTester.appliedCleanly).toBe(true);
    expect(previewTester.proposedContent).toBe(TESTER_REVISED_TAX_TEST);
  });

  it("enforces explicit positive-zero negative-zero semantics across Developer, Reviewer, Tester, and coverage audit", () => {
    const devAgent = new DeveloperAgent();
    const reviewerAgent = new ReviewerAgent();
    const testerAgent = new TesterAgent();

    expect(devAgent.systemInstruction).toContain("Object.is(result, 0)");
    expect(devAgent.systemInstruction).toContain("Object.is(result, -0)");
    expect(reviewerAgent.systemInstruction).toContain("canonical positive-zero normalization");
    expect(reviewerAgent.systemInstruction).toContain("Object.is(result, -0) === false");
    expect(testerAgent.systemInstruction).toContain("Object.is(actual, -0)).toBe(false)");

    // Inverted test asserting Object.is(..., -0).toBe(true) contradicts positive-zero contract and fails audit
    const invertedNegZeroSuite = DEV_INITIAL_TAX_TEST.replace(
      "expect(Object.is(applyTaxRate(-0, 50), 0)).toBe(true);",
      "expect(Object.is(applyTaxRate(-0, 50), -0)).toBe(true);",
    ).replace(
      "expect(applyTaxRate(19.99, 8.25)).toBe(21.639175);",
      "expect(applyTaxRate(19.99, 8.25)).toBeCloseTo(21.639175, 4);",
    );

    const devOutInverted = makeDeveloperOutput(TAX_RATE_HARDENED, invertedNegZeroSuite);
    const auditInverted = auditProposedTestCoverage({
      userPrompt: PLAN_FIXTURE.objective,
      plan: PLAN_FIXTURE,
      sourceFiles: SOURCE_FILES,
      developerOutput: devOutInverted,
    });
    expect(auditInverted.passed).toBe(false);
    expect(auditInverted.findings.some((f) => f.title.includes("Negative-Zero"))).toBe(true);

    // Explicit positive-zero + non-negative-zero dual assertions satisfy coverage audit cleanly
    const dualVerifiedSuite = TESTER_REVISED_TAX_TEST.replace(
      "expect(Object.is(applyTaxRate(-0, 50), 0)).toBe(true);",
      [
        "expect(Object.is(applyTaxRate(-0, 50), 0)).toBe(true);",
        "    expect(Object.is(applyTaxRate(-0, 50), -0)).toBe(false);",
      ].join("\n"),
    );
    const auditDual = auditProposedTestCoverage({
      userPrompt: PLAN_FIXTURE.objective,
      plan: PLAN_FIXTURE,
      sourceFiles: SOURCE_FILES,
      developerOutput: makeDeveloperOutput(TAX_RATE_HARDENED, dualVerifiedSuite),
    });
    expect(auditDual.passed).toBe(true);
    expect(auditDual.findings).toHaveLength(0);
  });

  it("classifies byte-identical Tester file as verified unchanged, supports mixed sets, and rejects invalid empty, secret, path, or hash-tampered outputs", async () => {
    const devOut = makeDeveloperOutput(TAX_RATE_HARDENED, TESTER_REVISED_TAX_TEST);
    const expectedSha = sha256Hex(TESTER_REVISED_TAX_TEST);

    // 1. Byte-identical Tester file is accepted as verified_no_changes with SHA-256 verification
    const agent = new TesterAgent();
    const identicalProvider = new MockLLMProvider({
      roleModels: { tester: "gemini-3.5-flash-lite" },
      handler: () => ({
        testSummary:
          "Verified Developer test suite in src/tax.test.ts covers all requirements and boundaries.",
        testCases: [
          {
            name: "existing calculateDiscount and applyTaxRate suite complete",
            testType: "unit",
            description: "Verifies existing assertions already match all boundaries.",
            expectedResult: "All assertions match post-Developer snapshot.",
            priority: "high",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            fileContent: TESTER_REVISED_TAX_TEST,
            rationale: "Developer test file already covers every requirement byte-for-byte.",
          },
        ],
        edgeCases: ["0% boundary", "100% boundary", "literal -0", "NaN input", "Infinity input"],
        regressionRisks: [],
      }),
    });

    const identicalResult = await agent.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "TaxService",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: devOut,
        reviewerOutput: {
          reviewSummary: "Approved with no findings.",
          verdict: "approved",
          findings: [],
          unsupportedAssumptions: [],
        },
      },
      { provider: identicalProvider },
    );

    expect(identicalResult.output.proposedTestFiles).toEqual([]);
    expect(identicalResult.output.noChangesNeeded).toBe(true);
    expect(identicalResult.output.verificationOutcome).toBe("verified_no_changes");
    expect(identicalResult.output.verifiedUnchangedFiles).toEqual([
      {
        filePath: "src/tax.test.ts",
        operation: "update",
        baseSha256: expectedSha,
        proposedSha256: expectedSha,
        rationale: "Developer test file already covers every requirement byte-for-byte.",
        status: "verified_unchanged",
      },
    ]);
    expect(identicalResult.summary).toContain("Verified 1 existing test file(s) unchanged");
    expect(testerOutputSchema.safeParse(identicalResult.output).success).toBe(true);

    // 2. Mixed changed + unchanged files: changed file keeps unifiedDiff while unchanged stays in verifiedUnchangedFiles
    const newBoundaryTestContent =
      "import { describe, expect, it } from 'vitest';\nimport { applyTaxRate } from './tax';\ndescribe('integration', () => {\n  it('handles zero', () => expect(Object.is(applyTaxRate(-0, 50), 0)).toBe(true));\n});\n";
    const mixed = normalizeTesterOutput(
      {
        testSummary: "Keep src/tax.test.ts unchanged and add dedicated integration test file.",
        testCases: [
          {
            name: "integration boundary suite",
            testType: "integration",
            description: "Adds new integration test file alongside unchanged unit suite.",
            expectedResult: "Mixed classification succeeds cleanly.",
            priority: "high",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            fileContent: TESTER_REVISED_TAX_TEST,
            rationale: "Unit test file already complete.",
          },
          {
            filePath: "tests/integration/tax.integration.test.ts",
            operation: "create",
            fileContent: newBoundaryTestContent,
            rationale: "Add new integration test file.",
          },
        ],
        edgeCases: ["-0 boundary"],
        regressionRisks: [],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(mixed.ok).toBe(true);
    if (mixed.ok) {
      expect(mixed.output.noChangesNeeded).toBe(false);
      expect(mixed.output.verificationOutcome).toBe("mixed_changes_and_verified_unchanged");
      expect(mixed.output.proposedTestFiles).toHaveLength(1);
      expect(mixed.output.proposedTestFiles[0]?.filePath).toBe(
        "tests/integration/tax.integration.test.ts",
      );
      expect(mixed.output.verifiedUnchangedFiles).toHaveLength(1);
      expect(mixed.output.verifiedUnchangedFiles[0]?.filePath).toBe("src/tax.test.ts");
    }

    // 3. Invalid empty Tester outputs remain blocked at schema and normalizer boundaries
    const emptyNoVerification = {
      testSummary: "Tester returned nothing.",
      testCases: [
        {
          name: "claims verified",
          testType: "unit" as const,
          description: "Missing files and missing verification.",
          expectedResult: "Rejected.",
          priority: "high" as const,
        },
      ],
      proposedTestFiles: [],
      edgeCases: [],
      regressionRisks: [],
    };
    expect(testerOutputSchema.safeParse(emptyNoVerification).success).toBe(false);
    expect(
      normalizeTesterOutput(emptyNoVerification, {
        developerOutput: devOut,
        sourceFiles: SOURCE_FILES,
      }).ok,
    ).toBe(false);

    // Claiming noChangesNeeded: true without verifiedUnchangedFiles is rejected
    expect(
      testerOutputSchema.safeParse({
        ...emptyNoVerification,
        noChangesNeeded: true,
      }).success,
    ).toBe(false);

    // 4. Tampered hash or missing snapshot in verifiedUnchangedFiles is rejected
    const badHash = normalizeTesterOutput(
      {
        ...emptyNoVerification,
        verifiedUnchangedFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            baseSha256: "f".repeat(64),
            proposedSha256: "f".repeat(64),
            rationale: "Forged SHA-256 digest.",
            status: "verified_unchanged",
          },
        ],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(badHash.ok).toBe(false);
    if (!badHash.ok) {
      expect(badHash.reason).toContain("Hash mismatch");
    }

    const unsafeUnchangedPath = testerOutputSchema.safeParse({
      ...emptyNoVerification,
      verifiedUnchangedFiles: [
        {
          filePath: "../../.env.local",
          operation: "update",
          baseSha256: expectedSha,
          proposedSha256: expectedSha,
          rationale: "Traversal attempt inside verifiedUnchangedFiles.",
          status: "verified_unchanged",
        },
      ],
    });
    expect(unsafeUnchangedPath.success).toBe(false);

    const conflictingDiffWithUnchangedContent = normalizeTesterOutput(
      {
        testSummary: "Supplies conflicting non-empty diff alongside unchanged fileContent.",
        testCases: emptyNoVerification.testCases,
        proposedTestFiles: [
          {
            filePath: "src/tax.test.ts",
            operation: "update",
            fileContent: TESTER_REVISED_TAX_TEST,
            unifiedDiff:
              "--- a/src/tax.test.ts\n+++ b/src/tax.test.ts\n@@ -1,1 +1,2 @@\n+import { extra } from 'vitest';\n",
            rationale: "Conflicting diff vs fileContent.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      },
      { developerOutput: devOut, sourceFiles: SOURCE_FILES },
    );
    expect(conflictingDiffWithUnchangedContent.ok).toBe(false);

    // 5. Secret inside an unchanged source snapshot referenced by verifiedUnchangedFiles is rejected
    const secretContent = "export const leaked = 'sk-proj-secret1234567890abcdefghij';\n";
    expect(
      testerOutputSchema.safeParse({
        testSummary: "Attempts sending secret literal inside unchanged test fileContent.",
        testCases: emptyNoVerification.testCases,
        proposedTestFiles: [
          {
            filePath: "src/secret.test.ts",
            operation: "update",
            fileContent: secretContent,
            rationale: "Contains secret literal.",
          },
        ],
        edgeCases: [],
        regressionRisks: [],
      }).success,
    ).toBe(false);
  });
});
