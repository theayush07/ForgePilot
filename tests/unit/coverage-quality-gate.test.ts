import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeDiffPreview, generateNormalizedUnifiedDiff } from "@/lib/diff-utils";
import type { SourceContextFile } from "@/lib/source-context";
import type {
  ArchitectOutput,
  DeveloperOutput,
  PlannerOutput,
  TesterOutput,
} from "@/server/agents/agent-schemas";
import {
  auditNumericExpectations,
  auditProposedTestCoverage,
  createDomainCoverageProfile,
  NUMERIC_BOUNDARY_COVERAGE_PROFILE,
} from "@/server/agents/coverage-audit";
import { DeveloperAgent, normalizeDeveloperOutput } from "@/server/agents/developer-agent";
import { ReviewerAgent } from "@/server/agents/reviewer-agent";
import { TesterAgent } from "@/server/agents/tester-agent";
import { MockLLMProvider } from "@/server/ai/mock-provider";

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

const BASELINE_DISCOUNT = [
  "export function calculateDiscount(",
  "  price: number,",
  "  discountPercent: number",
  "): number {",
  "  return price - (price * discountPercent);",
  "}",
].join("\n");

const HARDENED_DISCOUNT = [
  "export function calculateDiscount(",
  "  price: number,",
  "  discountPercent: number",
  "): number {",
  "  if (typeof price !== 'number' || !Number.isFinite(price)) {",
  "    throw new TypeError('Price must be a finite number');",
  "  }",
  "  if (typeof discountPercent !== 'number' || !Number.isFinite(discountPercent)) {",
  "    throw new TypeError('Discount percent must be a finite number');",
  "  }",
  "  if (price < 0) {",
  "    throw new RangeError('Price cannot be negative');",
  "  }",
  "  if (discountPercent < 0 || discountPercent > 100) {",
  "    throw new RangeError('Discount percent must be between 0 and 100');",
  "  }",
  "",
  "  const result = price - (price * (discountPercent / 100));",
  "  return result === 0 ? 0 : result;",
  "}",
  "",
].join("\n");

const PLAN_FIXTURE: PlannerOutput = {
  taskTitle: "Implement robust calculateDiscount validation and comprehensive Vitest tests",
  objective:
    "Add finite input validation, bounds checking, negative zero normalization, and complete Vitest unit test coverage.",
  complexity: "low",
  requirements: [
    "Validate NaN and Infinity for both price and discountPercent with Number.isFinite.",
    "Reject negative prices and percentages outside 0-100.",
    "Normalize negative zero inputs to +0 and verify with Object.is().",
    "Avoid arbitrary rounding and verify floating-point precision tolerance.",
  ],
  subtasks: [
    {
      id: "task-1",
      title: "Harden calculateDiscount",
      description: "Implement validation and normalize -0.",
      priority: "high",
    },
    {
      id: "task-2",
      title: "Write comprehensive Vitest suite",
      description: "Test all numerical edge cases, boundaries, types, -0, and precision.",
      priority: "high",
    },
  ],
  risks: [],
  assumptions: [],
  openQuestions: [],
};

const ARCH_FIXTURE: ArchitectOutput = {
  architectureSummary: "Pure TypeScript utility with defensive runtime guards and Vitest tests.",
  components: [
    { name: "DiscountCalculator", responsibility: "Validates inputs and computes discounts." },
    { name: "DiscountTests", responsibility: "Comprehensive Vitest suite." },
  ],
  apiChanges: [],
  databaseChanges: [],
  dataFlows: [
    "Caller passes numeric arguments -> finite/range checks -> discounted price returned.",
  ],
  securityConsiderations: ["Reject NaN, Infinity, and non-number types cleanly."],
  tradeoffs: [],
  implementationSteps: ["Update src/discount.ts", "Create src/discount.test.ts"],
};

const SOURCE_FILES: SourceContextFile[] = [
  {
    path: "src/discount.ts",
    content: BASELINE_DISCOUNT,
    language: "typescript",
    sizeBytes: BASELINE_DISCOUNT.length,
  },
];

function makeCompleteTestSuite(opts?: {
  omitNegZero?: boolean;
  usePosZeroOnlyForNegZero?: boolean;
  omitSomeInfinity?: boolean;
  omitFloatPrecision?: boolean;
  useStrictToBeFloat?: boolean;
}): string {
  const lines = [
    "import { describe, it, expect } from 'vitest';",
    "import { calculateDiscount } from './discount';",
    "",
    "describe('calculateDiscount', () => {",
    "  it('computes standard and inclusive boundary discounts', () => {",
    "    expect(calculateDiscount(100, 20)).toBe(80);",
    "    expect(calculateDiscount(100, 0)).toBe(100);",
    "    expect(calculateDiscount(100, 100)).toBe(0);",
    "    expect(calculateDiscount(0, 50)).toBe(0);",
    "  });",
    "",
    "  it('rejects negative prices and out-of-range percentages', () => {",
    "    expect(() => calculateDiscount(-10, 20)).toThrow(RangeError);",
    "    expect(() => calculateDiscount(100, -1)).toThrow(RangeError);",
    "    expect(() => calculateDiscount(100, 101)).toThrow(RangeError);",
    "  });",
    "",
    "  it('rejects non-number runtime inputs', () => {",
    "    // @ts-expect-error test invalid runtime type",
    "    expect(() => calculateDiscount('100', 20)).toThrow(TypeError);",
    "    // @ts-expect-error test invalid runtime type",
    "    expect(() => calculateDiscount(100, null)).toThrow(TypeError);",
    "  });",
    "",
    "  it('rejects NaN and +/-Infinity for both parameters', () => {",
    "    expect(() => calculateDiscount(NaN, 20)).toThrow(TypeError);",
    "    expect(() => calculateDiscount(100, NaN)).toThrow(TypeError);",
    "    expect(() => calculateDiscount(Infinity, 20)).toThrow(TypeError);",
    "    expect(() => calculateDiscount(100, -Infinity)).toThrow(TypeError);",
  ];

  if (!opts?.omitSomeInfinity) {
    lines.push(
      "    expect(() => calculateDiscount(-Infinity, 20)).toThrow(TypeError);",
      "    expect(() => calculateDiscount(100, Infinity)).toThrow(TypeError);",
    );
  }
  lines.push("  });");

  if (!opts?.omitNegZero) {
    if (opts?.usePosZeroOnlyForNegZero) {
      lines.push(
        "",
        "  it('claims negative zero handling using positive 0 only', () => {",
        "    expect(Object.is(calculateDiscount(0, 0), 0)).toBe(true);",
        "  });",
      );
    } else {
      lines.push(
        "",
        "  it('normalizes literal -0 inputs to +0 across boundaries', () => {",
        "    expect(Object.is(calculateDiscount(-0, 50), 0)).toBe(true);",
        "    expect(Object.is(calculateDiscount(-0, 0), 0)).toBe(true);",
        "    expect(Object.is(calculateDiscount(0, -0), 0)).toBe(true);",
        "    expect(Object.is(calculateDiscount(-0, 100), 0)).toBe(true);",
        "  });",
      );
    }
  }

  if (opts?.useStrictToBeFloat) {
    lines.push(
      "",
      "  it('uses brittle exact toBe on floating point result', () => {",
      "    const res = calculateDiscount(100, 33.3333);",
      "    expect(res).toBe(66.6667);",
      "  });",
    );
  } else if (!opts?.omitFloatPrecision) {
    lines.push(
      "",
      "  it('checks floating-point precision with tolerance', () => {",
      "    const res = calculateDiscount(100, 33.3333);",
      "    expect(res).toBeCloseTo(66.6667, 4);",
      "  });",
    );
  }

  lines.push("});", "");
  return lines.join("\n");
}

function makeDeveloperOutput(testSuiteContent: string): DeveloperOutput {
  return {
    implementationSummary: "Added finite bounds validation, -0 normalization, and Vitest suite.",
    affectedFiles: ["src/discount.ts", "src/discount.test.ts"],
    patches: [
      {
        filePath: "src/discount.ts",
        operation: "update",
        unifiedDiff: generateNormalizedUnifiedDiff({
          filePath: "src/discount.ts",
          operation: "update",
          originalContent: BASELINE_DISCOUNT,
          proposedContent: HARDENED_DISCOUNT,
        }),
        rationale: "Harden calculateDiscount.",
        riskLevel: "medium",
        relatedTasks: ["task-1"],
      },
      {
        filePath: "src/discount.test.ts",
        operation: "create",
        unifiedDiff: generateNormalizedUnifiedDiff({
          filePath: "src/discount.test.ts",
          operation: "create",
          originalContent: null,
          proposedContent: testSuiteContent,
        }),
        rationale: "Add Vitest suite.",
        riskLevel: "low",
        relatedTasks: ["task-2"],
      },
    ],
    potentialRegressions: [],
    recommendedDependencies: ["vitest"],
    configurationChanges: [],
  };
}

describe("Reviewer quality gate, programmatic coverage audit, and EOF consistency", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUserProjectById.mockResolvedValue({
      id: "proj-1",
      userId: "user-1",
      name: "ForgePilot",
      slug: "forgepilot",
      description: null,
      defaultBranch: "main",
    });
    mockCreatePendingAgentRun.mockResolvedValue({ id: "run-qg-1", status: "pending" });
    mockTransitionRunToRunning.mockResolvedValue({ id: "run-qg-1", status: "running" });
    mockStartAgentTask.mockImplementation(async (p: { role: string }) => ({
      id: `task-${p.role}`,
      role: p.role,
      status: "running",
    }));
    mockCompleteAgentTaskWithMessage.mockResolvedValue({ status: "completed" });
    mockPersistGeneratedPatches.mockResolvedValue([]);
    mockPersistCodeReview.mockResolvedValue({ id: "rev-qg-1" });
    mockCompleteAgentRun.mockResolvedValue({ id: "run-qg-1", status: "completed" });
  });

  it("Reviewer detects missing negative-zero input tests even if approved by LLM or tested only with positive 0", async () => {
    const reviewer = new ReviewerAgent();
    const devOut = makeDeveloperOutput(makeCompleteTestSuite({ usePosZeroOnlyForNegZero: true }));
    const optimisticProvider = new MockLLMProvider({
      roleModels: { reviewer: "gemini-3.5-flash-lite" },
      handler: () => ({
        reviewSummary: "All validation and tests look good.",
        verdict: "approved",
        findings: [],
        unsupportedAssumptions: [],
      }),
    });

    const result = await reviewer.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        architecture: ARCH_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: devOut,
      },
      { provider: optimisticProvider },
    );

    expect(result.output.verdict).toBe("changes_requested");
    expect(
      result.output.findings.some((f) => f.title.includes("Negative-Zero (-0) Input Assertions")),
    ).toBe(true);
    expect(result.output.findings.every((f) => f.origin === "verified")).toBe(true);
  });

  it("Reviewer detects incomplete +Infinity/-Infinity parameter coverage across parameters", async () => {
    const reviewer = new ReviewerAgent();
    const devOut = makeDeveloperOutput(makeCompleteTestSuite({ omitSomeInfinity: true }));
    const optimisticProvider = new MockLLMProvider({
      roleModels: { reviewer: "gemini-3.5-flash-lite" },
      handler: () => ({
        reviewSummary: "Looks complete.",
        verdict: "approved",
        findings: [],
        unsupportedAssumptions: [],
      }),
    });

    const result = await reviewer.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        architecture: ARCH_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: devOut,
      },
      { provider: optimisticProvider },
    );

    expect(result.output.verdict).toBe("changes_requested");
    const infFinding = result.output.findings.find((f) => f.title.includes("Infinity"));
    expect(infFinding).toBeDefined();
    expect(infFinding?.description).toContain("-Infinity for price");
    expect(infFinding?.description).toContain("+Infinity for discountPercent");
  });

  it("Reviewer detects both missing floating-point precision tolerance and brittle exact decimal .toBe()", async () => {
    const reviewer = new ReviewerAgent();
    const optimisticProvider = new MockLLMProvider({
      roleModels: { reviewer: "gemini-3.5-flash-lite" },
      handler: () => ({
        reviewSummary: "Looks complete.",
        verdict: "approved",
        findings: [],
        unsupportedAssumptions: [],
      }),
    });

    // Missing floating-point precision test altogether
    const missingFloatRes = await reviewer.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        architecture: ARCH_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: makeDeveloperOutput(makeCompleteTestSuite({ omitFloatPrecision: true })),
      },
      { provider: optimisticProvider },
    );
    expect(missingFloatRes.output.verdict).toBe("changes_requested");
    expect(missingFloatRes.output.findings.some((f) => f.title.includes("Floating-Point"))).toBe(
      true,
    );

    // Exact decimal .toBe() without tolerance
    const brittleFloatRes = await reviewer.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        architecture: ARCH_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: makeDeveloperOutput(makeCompleteTestSuite({ useStrictToBeFloat: true })),
      },
      { provider: optimisticProvider },
    );
    expect(brittleFloatRes.output.verdict).toBe("changes_requested");
    expect(
      brittleFloatRes.output.findings.some((f) =>
        f.title.includes("Brittle Exact Equality on Fractional Floating-Point"),
      ),
    ).toBe(true);
  });

  it("prevents Tester from claiming edge-case coverage in prose that is absent from its incremental diff", async () => {
    const reviewer = new ReviewerAgent();
    const incompleteSuite = makeCompleteTestSuite({
      omitSomeInfinity: true,
      omitFloatPrecision: true,
      usePosZeroOnlyForNegZero: true,
    });
    const devOut = makeDeveloperOutput(incompleteSuite);

    // Tester adds one unrelated test while claiming in edgeCases/testSummary that -0, +/-Infinity, and precision are covered.
    const nextSuite = incompleteSuite.replace(
      "expect(() => calculateDiscount(-10, 20)).toThrow(RangeError);",
      "expect(() => calculateDiscount(-10, 20)).toThrow(RangeError);\n    expect(() => calculateDiscount(-0.0001, 20)).toThrow(RangeError);",
    );
    const testerOut: TesterOutput = {
      testSummary:
        "Comprehensive suite verifying negative zero (-0) inputs with Object.is, +Infinity/-Infinity for both params, and floating-point precision tolerance.",
      testCases: [
        {
          name: "negative zero and infinity checks",
          testType: "unit",
          description: "Covers -0, +/-Infinity, and toBeCloseTo precision.",
          expectedResult: "All assertions pass.",
          priority: "high",
        },
      ],
      proposedTestFiles: [
        {
          filePath: "src/discount.test.ts",
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.test.ts",
            operation: "update",
            originalContent: incompleteSuite,
            proposedContent: nextSuite,
          }),
          rationale: "Added small negative decimal check.",
        },
      ],
      edgeCases: [
        "Negative zero (-0) inputs verified with Object.is",
        "NaN, +Infinity, and -Infinity on both parameters",
        "Floating-point precision using toBeCloseTo",
      ],
      regressionRisks: [],
    };

    const optimisticProvider = new MockLLMProvider({
      roleModels: { reviewer: "gemini-3.5-flash-lite" },
      handler: () => ({
        reviewSummary: "Reviewer sees Tester summary claims and optimistically approves.",
        verdict: "approved",
        findings: [],
        unsupportedAssumptions: [],
      }),
    });

    const result = await reviewer.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        architecture: ARCH_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: devOut,
        testerOutput: testerOut,
      },
      { provider: optimisticProvider },
    );

    expect(result.output.verdict).toBe("changes_requested");
    expect(
      result.output.findings.some((f) =>
        f.title.includes("Tester Claim Not Backed by Proposed Test Diff"),
      ),
    ).toBe(true);
    expect(optimisticProvider.calls[0]?.input).toContain("<tester_proposed_changes>");
  });

  it("permits approval when complete numerical and negative-zero coverage exists across Developer + Tester diffs", async () => {
    const completeSuite = makeCompleteTestSuite();
    const devOut = makeDeveloperOutput(completeSuite);
    const audit = auditProposedTestCoverage(
      {
        userPrompt: PLAN_FIXTURE.objective,
        plan: PLAN_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: devOut,
      },
      { profiles: [NUMERIC_BOUNDARY_COVERAGE_PROFILE] },
    );
    expect(audit.passed).toBe(true);
    expect(audit.gaps).toHaveLength(0);

    const reviewer = new ReviewerAgent();
    const cleanProvider = new MockLLMProvider({
      roleModels: { reviewer: "gemini-3.5-flash-lite" },
      handler: () => ({
        reviewSummary:
          "Verified complete guards, -0 Object.is permutations, Infinity, and toBeCloseTo.",
        verdict: "approved",
        findings: [],
        unsupportedAssumptions: [],
      }),
    });

    const res = await reviewer.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        architecture: ARCH_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: devOut,
      },
      { provider: cleanProvider },
    );

    expect(res.output.verdict).toBe("approved");
    expect(res.output.findings).toHaveLength(0);
  });

  it("Coordinator post-Tester quality gate downgrades optimistic approval to changes_requested when composed coverage has material gaps", async () => {
    const incompleteSuite = makeCompleteTestSuite({
      omitSomeInfinity: true,
      omitFloatPrecision: true,
      usePosZeroOnlyForNegZero: true,
    });
    const devOut = makeDeveloperOutput(incompleteSuite);
    const updatedSuite = incompleteSuite.replace(
      "expect(() => calculateDiscount(-10, 20)).toThrow(RangeError);",
      "expect(() => calculateDiscount(-10, 20)).toThrow(RangeError);\n    expect(() => calculateDiscount(-0.01, 20)).toThrow(RangeError);",
    );

    const testerOut: TesterOutput = {
      testSummary: "Added negative boundary check and claims full -0/Infinity/precision coverage.",
      testCases: [
        {
          name: "claims negative zero and precision",
          testType: "unit",
          description: "Claims -0 and floating point tolerance are verified.",
          expectedResult: "Passes.",
          priority: "high",
        },
      ],
      proposedTestFiles: [
        {
          filePath: "src/discount.test.ts",
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.test.ts",
            operation: "update",
            originalContent: incompleteSuite,
            proposedContent: updatedSuite,
          }),
          rationale: "Minor boundary tweak.",
        },
      ],
      edgeCases: ["Negative zero (-0)", "+/-Infinity", "Floating-point precision"],
      regressionRisks: [],
    };

    const provider = new MockLLMProvider({
      roleModels: {
        planner: "gemini-3.5-flash-lite",
        architect: "gemini-3.5-flash-lite",
        developer: "gemini-3.5-flash-lite",
        reviewer: "gemini-3.5-flash-lite",
        tester: "gemini-3.5-flash-lite",
      },
      handler: (_req, idx) => {
        switch (idx) {
          case 0:
            return PLAN_FIXTURE;
          case 1:
            return ARCH_FIXTURE;
          case 2:
            return devOut;
          case 3:
            return {
              reviewSummary: "All requirements appear covered.",
              verdict: "approved",
              findings: [],
              unsupportedAssumptions: [],
            };
          default:
            return testerOut;
        }
      },
    });

    const coordinator = new CoordinatorAgent({ provider });
    const result = await coordinator.orchestrate({
      userId: "user-1",
      projectId: "proj-1",
      prompt: PLAN_FIXTURE.objective,
      sourceFiles: SOURCE_FILES,
    });

    expect(result.reviewer.output?.verdict).toBe("changes_requested");
    expect(result.reviewer.output?.findings.length).toBeGreaterThanOrEqual(4);
    expect(
      result.reviewer.output?.findings.some((f) =>
        f.title.includes("Tester Claim Not Backed by Proposed Test Diff"),
      ),
    ).toBe(true);
    // Initial Reviewer persistence + Post-Tester quality-gate persistence
    expect(mockPersistCodeReview).toHaveBeenCalledTimes(2);
    expect(mockPersistCodeReview).toHaveBeenLastCalledWith(
      expect.objectContaining({
        review: expect.objectContaining({
          verdict: "changes_requested",
        }),
      }),
    );
  });

  it("supports configurable custom domain coverage profiles cleanly without hardcoded coordinator logic", () => {
    const customProfile = createDomainCoverageProfile({
      id: "currency-audit-profile",
      name: "Currency Audit Rule",
      description:
        "Requires explicit currency overflow checks when currency requirement is mentioned.",
      rules: [
        {
          id: "require-safe-integer-check",
          title: "Missing MAX_SAFE_INTEGER Overflow Test",
          severity: "high",
          category: "correctness",
          requirementKeywords: ["currency overflow"],
          requiredPatterns: [{ label: "Number.MAX_SAFE_INTEGER test", regex: /MAX_SAFE_INTEGER/ }],
          recommendation: "Add test passing Number.MAX_SAFE_INTEGER.",
        },
      ],
    });

    const suite = makeCompleteTestSuite();
    const audit = auditProposedTestCoverage(
      {
        userPrompt: "Validate currency overflow limits cleanly.",
        plan: PLAN_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: makeDeveloperOutput(suite),
      },
      { profiles: [customProfile] },
    );

    expect(audit.passed).toBe(false);
    expect(audit.gaps[0]?.ruleId).toBe("require-safe-integer-check");
    expect(audit.findings[0]?.severity).toBe("high");
  });

  it("enforces TypeScript EOF trailing newline instructions and preserves trailing newlines in normalization", () => {
    const devAgent = new DeveloperAgent();
    const testerAgent = new TesterAgent();
    expect(devAgent.systemInstruction).toContain("trailing newline at EOF");
    expect(testerAgent.systemInstruction).toContain("single trailing newline");

    const rawCreateTs = [
      "--- /dev/null",
      "+++ b/src/new-helper.ts",
      "@@ -0,0 +1,2 @@",
      "+export const a = 1;",
      "+export const b = 2;",
    ].join("\n");

    const normalizedDev = normalizeDeveloperOutput(
      {
        implementationSummary: "Created new helper module.",
        affectedFiles: ["src/new-helper.ts"],
        patches: [
          {
            filePath: "src/new-helper.ts",
            operation: "create",
            unifiedDiff: rawCreateTs,
            rationale: "Add helper.",
            riskLevel: "low",
            relatedTasks: ["t1"],
          },
        ],
        potentialRegressions: [],
        recommendedDependencies: [],
        configurationChanges: [],
      },
      [],
    );

    expect(normalizedDev.ok).toBe(true);
    if (!normalizedDev.ok) return;
    const diff = normalizedDev.output.patches[0]!.unifiedDiff;
    expect(diff).not.toContain("\\ No newline at end of file");
    const preview = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: diff,
    });
    expect(preview.appliedCleanly).toBe(true);
    expect(preview.proposedContent.endsWith("\n")).toBe(true);
  });

  it("deterministically flags mathematically incorrect expected literals like 222.224559 vs 222.231111 even if LLM Reviewer approves", async () => {
    const buggySuite = makeCompleteTestSuite().replace(
      "    expect(res).toBeCloseTo(66.6667, 4);",
      [
        "    expect(res).toBeCloseTo(66.6667, 4);",
        "    const result2 = calculateDiscount(333.33, 33.33);",
        "    expect(result2).toBeCloseTo(222.224559, 5);",
        "    expect(calculateDiscount(100, 20)).toBe(85);",
        "    expect(calculateDiscount(10.1, 10)).toBeCloseTo(9.09, 5);",
      ].join("\n"),
    );

    const devWithBuggyExpected = makeDeveloperOutput(buggySuite);
    const audit = auditProposedTestCoverage({
      userPrompt: PLAN_FIXTURE.objective,
      plan: PLAN_FIXTURE,
      sourceFiles: SOURCE_FILES,
      developerOutput: devWithBuggyExpected,
    });

    expect(audit.passed).toBe(false);
    const mathFinding = audit.findings.find(
      (f) => f.title === "Incorrect Numerical Expected Value in Test Assertion",
    );
    expect(mathFinding).toBeDefined();
    expect(mathFinding?.severity).toBe("high");
    expect(mathFinding?.origin).toBe("verified");
    expect(mathFinding?.description).toContain("222.224559");
    expect(mathFinding?.description).toContain("222.231111");
    expect(mathFinding?.description).toContain("85");
    expect(mathFinding?.description).toContain("80");

    // Verify ReviewerAgent overrides optimistic LLM approval when deterministic math error exists
    const reviewer = new ReviewerAgent();
    expect(reviewer.systemInstruction).toContain("Independently calculate step-by-step");

    const blindProvider = new MockLLMProvider({
      roleModels: { reviewer: "gemini-3.5-flash-lite" },
      handler: () => ({
        reviewSummary: "Looks approved.",
        verdict: "approved",
        findings: [],
        unsupportedAssumptions: [],
      }),
    });

    const revResult = await reviewer.execute(
      {
        userPrompt: PLAN_FIXTURE.objective,
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: PLAN_FIXTURE,
        architecture: ARCH_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: devWithBuggyExpected,
      },
      { provider: blindProvider },
    );

    expect(revResult.output.verdict).toBe("changes_requested");
    expect(
      revResult.output.findings.some(
        (f) => f.title === "Incorrect Numerical Expected Value in Test Assertion",
      ),
    ).toBe(true);

    // Corrected literal 222.231111 and fractional case (10.1, 10) -> 9.09 pass cleanly
    const fixedSuite = buggySuite
      .replace("222.224559", "222.231111")
      .replace(
        "expect(calculateDiscount(100, 20)).toBe(85);",
        "expect(calculateDiscount(100, 20)).toBe(80);",
      );
    const cleanAudit = auditProposedTestCoverage({
      userPrompt: PLAN_FIXTURE.objective,
      plan: PLAN_FIXTURE,
      sourceFiles: SOURCE_FILES,
      developerOutput: makeDeveloperOutput(fixedSuite),
    });
    expect(cleanAudit.passed).toBe(true);
    expect(auditNumericExpectations([], [])).toEqual([]);
  });

  it("ignores .not negations, toThrow assertions, and complex unsupported function bodies without false positives", () => {
    const suite = [
      'import { expect, it } from "vitest";',
      "it('negation and error bounds', () => {",
      "  const x = calculateDiscount(100, 20);",
      "  expect(x).not.toBe(85);",
      "  expect(() => calculateDiscount(-10, 20)).toThrow(RangeError);",
      "  expect(complexLookup(100)).toBe(999);",
      "});",
      "",
    ].join("\n");

    const audit = auditNumericExpectations(
      [
        {
          name: "calculateDiscount",
          filePath: "src/discount.ts",
          bodyText:
            "{ if (price < 0) throw new RangeError('neg'); const r = price - (price * discountPercent) / 100; return r === 0 ? 0 : r; }",
          params: [
            { name: "price", isNumeric: true, lineNumber: 1 },
            { name: "discountPercent", isNumeric: true, lineNumber: 1 },
          ],
          finiteParamIndices: [0, 1],
          nonNegativeParamIndices: [0],
          upperBoundedParams: [{ index: 1, name: "discountPercent", upperBound: 100 }],
          typeCheckedParamIndices: [0, 1],
          normalizesNegativeZero: true,
          hasUnroundedFractionDivision: true,
          callsInTests: [
            {
              filePath: "src/discount.test.ts",
              lineNumber: 3,
              callStartOffset: suite.indexOf("calculateDiscount(100, 20)"),
              callEndOffset:
                suite.indexOf("calculateDiscount(100, 20)") + "calculateDiscount(100, 20)".length,
              args: ["100", "20"],
              callLine: "  const x = calculateDiscount(100, 20);",
              assignedVar: "x",
              statementWindow: suite,
            },
            {
              filePath: "src/discount.test.ts",
              lineNumber: 5,
              callStartOffset: suite.indexOf("calculateDiscount(-10, 20)"),
              callEndOffset:
                suite.indexOf("calculateDiscount(-10, 20)") + "calculateDiscount(-10, 20)".length,
              args: ["-10", "20"],
              callLine: "  expect(() => calculateDiscount(-10, 20)).toThrow(RangeError);",
              assignedVar: null,
              statementWindow: suite,
            },
          ],
        },
        {
          name: "complexLookup",
          filePath: "src/discount.ts",
          bodyText: "{ for (let i = 0; i < n; i++) {} return n; }",
          params: [{ name: "n", isNumeric: true, lineNumber: 1 }],
          finiteParamIndices: [],
          nonNegativeParamIndices: [],
          upperBoundedParams: [],
          typeCheckedParamIndices: [],
          normalizesNegativeZero: false,
          hasUnroundedFractionDivision: false,
          callsInTests: [
            {
              filePath: "src/discount.test.ts",
              lineNumber: 6,
              callStartOffset: suite.indexOf("complexLookup(100)"),
              callEndOffset: suite.indexOf("complexLookup(100)") + "complexLookup(100)".length,
              args: ["100"],
              callLine: "  expect(complexLookup(100)).toBe(999);",
              assignedVar: null,
              statementWindow: suite,
            },
          ],
        },
      ],
      [{ path: "src/discount.test.ts", content: suite, origin: "tester" }],
    );

    expect(audit).toHaveLength(0);
  });

  it("detects intermediate multiplication overflow in (price * discountPercent) / 100 and validates overflow-safe price - price * (discountPercent / 100) with large finite tests", () => {
    const devAgent = new DeveloperAgent();
    const reviewerAgent = new ReviewerAgent();
    const testerAgent = new TesterAgent();
    expect(devAgent.systemInstruction).toContain("price - price * (discountPercent / 100)");
    expect(reviewerAgent.systemInstruction).toContain("intermediate multiplication overflow");
    expect(testerAgent.systemInstruction).toContain("1e308");

    const overflowReqPrompt = [
      PLAN_FIXTURE.objective,
      "Use price - price * (discountPercent / 100) to avoid intermediate multiplication overflow.",
      "Cover calculateDiscount(1e308, 50) -> 5e307, calculateDiscount(Number.MAX_VALUE, 50) -> Number.MAX_VALUE / 2,",
      "calculateDiscount(Number.MAX_VALUE, 100) -> positive zero, and verify large discounted outputs remain finite.",
    ].join("\n");

    const overflowProneImpl = [
      "export function calculateDiscount(price: number, discountPercent: number): number {",
      "  if (typeof price !== 'number' || typeof discountPercent !== 'number') throw new TypeError('number');",
      "  if (!Number.isFinite(price) || !Number.isFinite(discountPercent)) throw new RangeError('finite');",
      "  if (price < 0 || discountPercent < 0 || discountPercent > 100) throw new RangeError('bounds');",
      "  const res = price - (price * discountPercent) / 100;",
      "  return res === 0 ? 0 : res;",
      "}",
      "",
    ].join("\n");

    const safeOverflowImpl = overflowProneImpl.replace(
      "const res = price - (price * discountPercent) / 100;",
      "const res = price - price * (discountPercent / 100);",
    );

    const baseSuite = makeCompleteTestSuite().replace(
      "expect(calculateDiscount(19.99, 15)).toBeCloseTo(16.9915, 4);",
      [
        "const r333 = calculateDiscount(333.33, 33.33);",
        "    expect(r333).toBeCloseTo(222.231111, 5);",
        "    expect(calculateDiscount(10.1, 10)).toBeCloseTo(9.09, 5);",
      ].join("\n"),
    );

    const fullOverflowSuite = baseSuite.replace(
      "});\n",
      [
        "  it('prevents intermediate multiplication overflow on large finite prices', () => {",
        "    const r1 = calculateDiscount(1e308, 50);",
        "    expect(Number.isFinite(r1)).toBe(true);",
        "    expect(r1).toBe(5e307);",
        "    const r2 = calculateDiscount(Number.MAX_VALUE, 50);",
        "    expect(Number.isFinite(r2)).toBe(true);",
        "    expect(r2).toBe(Number.MAX_VALUE / 2);",
        "    const r3 = calculateDiscount(Number.MAX_VALUE, 100);",
        "    expect(Object.is(r3, 0)).toBe(true);",
        "    expect(Object.is(r3, -0)).toBe(false);",
        "  });",
        "});\n",
      ].join("\n"),
    );

    // 1. Buggy (price * discountPercent) / 100 triggers both numeric expectation mismatches (-Infinity!)
    //    and high-severity intermediate multiplication overflow findings
    const devOverflowBug: DeveloperOutput = {
      ...makeDeveloperOutput(baseSuite),
      patches: [
        {
          filePath: "src/discount.ts",
          operation: "update",
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.ts",
            operation: "update",
            originalContent: BASELINE_DISCOUNT,
            proposedContent: overflowProneImpl,
          }),
          rationale: "Overflow-prone ordering.",
          riskLevel: "high",
          relatedTasks: ["t1"],
        },
        {
          filePath: "src/discount.test.ts",
          operation: "create",
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.test.ts",
            operation: "create",
            originalContent: "",
            proposedContent: fullOverflowSuite,
          }),
          rationale: "Includes overflow regression assertions.",
          riskLevel: "low",
          relatedTasks: ["t2"],
        },
      ],
    };

    const buggyAudit = auditProposedTestCoverage({
      userPrompt: overflowReqPrompt,
      plan: PLAN_FIXTURE,
      sourceFiles: SOURCE_FILES,
      developerOutput: devOverflowBug,
    });
    expect(buggyAudit.passed).toBe(false);
    const titles = buggyAudit.findings.map((f) => f.title);
    expect(titles).toContain("Intermediate Multiplication Overflow Risk in Percentage Formula");
    expect(titles).toContain("Incorrect Numerical Expected Value in Test Assertion");
    const mathFinding = buggyAudit.findings.find(
      (f) => f.title === "Incorrect Numerical Expected Value in Test Assertion",
    );
    expect(mathFinding?.description).toContain("-Infinity");

    // 2. Missing large-finite tests with safe implementation still flagged by coverage audit
    const devSafeMissingLargeTests: DeveloperOutput = {
      ...devOverflowBug,
      patches: [
        {
          filePath: "src/discount.ts",
          operation: "update",
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.ts",
            operation: "update",
            originalContent: BASELINE_DISCOUNT,
            proposedContent: safeOverflowImpl,
          }),
          rationale: "Overflow-safe scaling.",
          riskLevel: "low",
          relatedTasks: ["t1"],
        },
        {
          filePath: "src/discount.test.ts",
          operation: "create",
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.test.ts",
            operation: "create",
            originalContent: "",
            proposedContent: baseSuite,
          }),
          rationale: "Omits large finite tests.",
          riskLevel: "low",
          relatedTasks: ["t2"],
        },
      ],
    };
    const missingLargeAudit = auditProposedTestCoverage({
      userPrompt: overflowReqPrompt,
      plan: PLAN_FIXTURE,
      sourceFiles: SOURCE_FILES,
      developerOutput: devSafeMissingLargeTests,
    });
    expect(missingLargeAudit.passed).toBe(false);
    expect(
      missingLargeAudit.findings.some(
        (f) => f.title === "Missing Large Finite & Overflow-Safety Regression Tests",
      ),
    ).toBe(true);

    // 3. Overflow-safe price - price * (discountPercent / 100) + full large-finite tests passes cleanly
    const devCleanOverflowSafe: DeveloperOutput = {
      ...devSafeMissingLargeTests,
      patches: [
        devSafeMissingLargeTests.patches[0]!,
        {
          filePath: "src/discount.test.ts",
          operation: "create",
          unifiedDiff: generateNormalizedUnifiedDiff({
            filePath: "src/discount.test.ts",
            operation: "create",
            originalContent: "",
            proposedContent: fullOverflowSuite,
          }),
          rationale: "Full suite including overflow regression checks.",
          riskLevel: "low",
          relatedTasks: ["t2"],
        },
      ],
    };
    const cleanAudit = auditProposedTestCoverage({
      userPrompt: overflowReqPrompt,
      plan: PLAN_FIXTURE,
      sourceFiles: SOURCE_FILES,
      developerOutput: devCleanOverflowSafe,
    });
    expect(cleanAudit.passed).toBe(true);
    expect(cleanAudit.findings).toHaveLength(0);
  });

  it("recognizes static tuple-driven negative-zero loops (assigned and direct calls), fails closed on incomplete/mutated/dynamic/control-flow loops, and bans Number.isEqual", () => {
    const devAgent = new DeveloperAgent();
    const testerAgent = new TesterAgent();
    expect(devAgent.systemInstruction).toContain("Number.isEqual");
    expect(devAgent.systemInstruction).toContain("Object.is(result, -0)");
    expect(testerAgent.systemInstruction).toContain("Number.isEqual");
    expect(testerAgent.systemInstruction).toContain("Object.is(actual, -0)).toBe(false)");

    const makeWithCustomNegZeroBlock = (negZeroBlockLines: string[]): DeveloperOutput => {
      const baseSuite = makeCompleteTestSuite({ omitNegZero: true });
      const revisedSuite = baseSuite.replace("});\n", [...negZeroBlockLines, "});", ""].join("\n"));
      return {
        ...makeDeveloperOutput(revisedSuite),
        patches: [
          makeDeveloperOutput(revisedSuite).patches[0]!,
          {
            filePath: "src/discount.test.ts",
            operation: "create",
            unifiedDiff: generateNormalizedUnifiedDiff({
              filePath: "src/discount.test.ts",
              operation: "create",
              originalContent: "",
              proposedContent: revisedSuite,
            }),
            rationale: "Custom negative-zero verification block.",
            riskLevel: "low",
            relatedTasks: ["task-2"],
          },
        ],
      };
    };

    const runAudit = (devOut: DeveloperOutput) =>
      auditProposedTestCoverage({
        userPrompt: PLAN_FIXTURE.objective,
        plan: PLAN_FIXTURE,
        sourceFiles: SOURCE_FILES,
        developerOutput: devOut,
      });

    // 1. Valid literal tuple array with assigned result and both Object.is(..., 0) & Object.is(..., -0)
    const validAssignedTupleAudit = runAudit(
      makeWithCustomNegZeroBlock([
        "  it('normalizes negative zero across tuple cases', () => {",
        "    const cases: [number, number][] = [",
        "      [-0, 50],",
        "      [-0, 0],",
        "      [0, -0],",
        "      [-0, 100],",
        "      [-0, -0],",
        "    ];",
        "    for (const [price, discountPercent] of cases) {",
        "      const result = calculateDiscount(price, discountPercent);",
        "      expect(Object.is(result, 0)).toBe(true);",
        "      expect(Object.is(result, -0)).toBe(false);",
        "    }",
        "  });",
      ]),
    );
    expect(validAssignedTupleAudit.passed).toBe(true);
    expect(validAssignedTupleAudit.findings).toHaveLength(0);

    // 2. Valid literal tuple array with direct calculateDiscount(p, d) calls inside expect(Object.is(...))
    const validDirectTupleAudit = runAudit(
      makeWithCustomNegZeroBlock([
        "  it('normalizes negative zero via direct calls in tuple loop', () => {",
        "    const cases = [[-0, 50], [-0, 0], [0, -0], [-0, 100]] as const;",
        "    for (const [p, d] of cases) {",
        "      expect(Object.is(calculateDiscount(p, d), 0)).toBe(true);",
        "      expect(Object.is(calculateDiscount(p, d), -0)).toBe(false);",
        "    }",
        "  });",
      ]),
    );
    expect(validDirectTupleAudit.passed).toBe(true);
    expect(validDirectTupleAudit.findings).toHaveLength(0);

    // 3. Every tuple must be checked: omitting (-0, 100) still fails
    const incompleteTupleCoverage = runAudit(
      makeWithCustomNegZeroBlock([
        "  it('omits (-0, 100) tuple', () => {",
        "    const cases: [number, number][] = [[-0, 50], [-0, 0], [0, -0]];",
        "    for (const [p, d] of cases) {",
        "      const res = calculateDiscount(p, d);",
        "      expect(Object.is(res, 0)).toBe(true);",
        "      expect(Object.is(res, -0)).toBe(false);",
        "    }",
        "  });",
      ]),
    );
    expect(incompleteTupleCoverage.passed).toBe(false);
    expect(
      incompleteTupleCoverage.findings.some(
        (f) => f.title === "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
      ),
    ).toBe(true);

    // 4. Missing Object.is(result, -0) === false assertion rejected for tuple loop
    const missingNegZeroFalseAssertion = runAudit(
      makeWithCustomNegZeroBlock([
        "  it('misses Object.is(res, -0).toBe(false)', () => {",
        "    const cases: [number, number][] = [[-0, 50], [-0, 0], [0, -0], [-0, 100]];",
        "    for (const [p, d] of cases) {",
        "      const res = calculateDiscount(p, d);",
        "      expect(Object.is(res, 0)).toBe(true);",
        "    }",
        "  });",
      ]),
    );
    expect(missingNegZeroFalseAssertion.passed).toBe(false);
    expect(
      missingNegZeroFalseAssertion.findings.some(
        (f) => f.title === "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
      ),
    ).toBe(true);

    // 5. Incorrect tuple arguments (non-zero outcome [10, 20] or out-of-domain [-1, 50]) rejected
    const wrongResultTupleAudit = runAudit(
      makeWithCustomNegZeroBlock([
        "  it('contains non-zero tuple [10, 20] under Object.is(0)', () => {",
        "    const cases: [number, number][] = [[-0, 50], [-0, 0], [0, -0], [-0, 100], [10, 20]];",
        "    for (const [p, d] of cases) {",
        "      const res = calculateDiscount(p, d);",
        "      expect(Object.is(res, 0)).toBe(true);",
        "      expect(Object.is(res, -0)).toBe(false);",
        "    }",
        "  });",
      ]),
    );
    expect(wrongResultTupleAudit.passed).toBe(false);
    expect(
      wrongResultTupleAudit.findings.some(
        (f) => f.title === "Incorrect Numerical Expected Value in Test Assertion",
      ),
    ).toBe(true);

    const outOfDomainTupleAudit = runAudit(
      makeWithCustomNegZeroBlock([
        "  it('contains out-of-domain tuple [-1, 50] under Object.is(0)', () => {",
        "    const cases: [number, number][] = [[-0, 50], [-0, 0], [0, -0], [-0, 100], [-1, 50]];",
        "    for (const [p, d] of cases) {",
        "      const res = calculateDiscount(p, d);",
        "      expect(Object.is(res, 0)).toBe(true);",
        "      expect(Object.is(res, -0)).toBe(false);",
        "    }",
        "  });",
      ]),
    );
    expect(outOfDomainTupleAudit.passed).toBe(false);
    expect(
      outOfDomainTupleAudit.findings.some(
        (f) => f.title === "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
      ),
    ).toBe(true);

    // 6. Dynamic tuple arrays fail closed
    const dynamicTupleAudit = runAudit(
      makeWithCustomNegZeroBlock([
        "  it('uses dynamic expression inside tuple array', () => {",
        "    const dynamicPct = 50;",
        "    const cases: [number, number][] = [[-0, dynamicPct], [-0, 0], [0, -0], [-0, 100]];",
        "    for (const [p, d] of cases) {",
        "      const res = calculateDiscount(p, d);",
        "      expect(Object.is(res, 0)).toBe(true);",
        "      expect(Object.is(res, -0)).toBe(false);",
        "    }",
        "  });",
      ]),
    );
    expect(dynamicTupleAudit.passed).toBe(false);
    expect(
      dynamicTupleAudit.findings.some(
        (f) => f.title === "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
      ),
    ).toBe(true);

    // 7. Mutated array fails closed (.push / indexed write) & complex control flow inside loop fails closed
    const mutatedArrayAudit = runAudit(
      makeWithCustomNegZeroBlock([
        "  it('mutates tuple array after declaration', () => {",
        "    const cases: [number, number][] = [[-0, 50], [-0, 0], [0, -0], [-0, 100]];",
        "    cases.push([10, 20]);",
        "    for (const [p, d] of cases) {",
        "      const res = calculateDiscount(p, d);",
        "      expect(Object.is(res, 0)).toBe(true);",
        "      expect(Object.is(res, -0)).toBe(false);",
        "    }",
        "  });",
      ]),
    );
    expect(mutatedArrayAudit.passed).toBe(false);
    expect(
      mutatedArrayAudit.findings.some(
        (f) => f.title === "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
      ),
    ).toBe(true);

    const branchingLoopAudit = runAudit(
      makeWithCustomNegZeroBlock([
        "  it('uses conditional branching inside tuple loop', () => {",
        "    const cases: [number, number][] = [[-0, 50], [-0, 0], [0, -0], [-0, 100]];",
        "    for (const [p, d] of cases) {",
        "      if (p < 0) continue;",
        "      const res = calculateDiscount(p, d);",
        "      expect(Object.is(res, 0)).toBe(true);",
        "      expect(Object.is(res, -0)).toBe(false);",
        "    }",
        "  });",
      ]),
    );
    expect(branchingLoopAudit.passed).toBe(false);

    // 8. Existing direct-call suite continues passing & Number.isEqual is rejected by audit
    const cleanDirectSuite = makeCompleteTestSuite();
    expect(cleanDirectSuite).not.toContain("Number.isEqual");
    const directSuiteAudit = runAudit(makeDeveloperOutput(cleanDirectSuite));
    expect(directSuiteAudit.passed).toBe(true);
    expect(directSuiteAudit.findings).toHaveLength(0);

    const nonStandardNumberMethodAudit = runAudit(
      makeDeveloperOutput(
        cleanDirectSuite.replace(
          "expect(Object.is(calculateDiscount(-0, 0), 0)).toBe(true);",
          "expect(Number.isEqual ? Number.isEqual(calculateDiscount(-0, 0), 0) : Object.is(calculateDiscount(-0, 0), 0)).toBe(true);",
        ),
      ),
    );
    expect(nonStandardNumberMethodAudit.passed).toBe(false);
    expect(
      nonStandardNumberMethodAudit.findings.some(
        (f) =>
          f.title ===
          "Non-Standard NumberConstructor API or Conditional Object.is Fallback in Tests",
      ),
    ).toBe(true);

    // 9. Standalone conditional Object.is fallback (without Number.isEqual) is also flagged
    const conditionalObjectIsOnlyAudit = runAudit(
      makeDeveloperOutput(
        cleanDirectSuite.replace(
          "expect(Object.is(calculateDiscount(-0, 0), 0)).toBe(true);",
          "expect(typeof Object.is === 'function' ? Object.is(calculateDiscount(-0, 0), 0) : true).toBe(true);",
        ),
      ),
    );
    expect(conditionalObjectIsOnlyAudit.passed).toBe(false);
    expect(
      conditionalObjectIsOnlyAudit.findings.some(
        (f) =>
          f.title ===
          "Non-Standard NumberConstructor API or Conditional Object.is Fallback in Tests",
      ),
    ).toBe(true);
  });

  it("enforces type-correct assertion rules across Developer, Reviewer, and Tester instructions and escalates Reviewer verdict on Number.isEqual or conditional Object.is fallbacks", async () => {
    const devAgent = new DeveloperAgent();
    const reviewerAgent = new ReviewerAgent();
    const testerAgent = new TesterAgent();

    for (const instruction of [
      devAgent.systemInstruction,
      reviewerAgent.systemInstruction,
      testerAgent.systemInstruction,
    ]) {
      expect(instruction).toContain("Number.isEqual");
      expect(instruction).toContain("expect(Object.is(value, 0)).toBe(true)");
      expect(instruction).toContain("expect(Object.is(value, -0)).toBe(false)");
    }
    expect(reviewerAgent.systemInstruction).toContain("conditional fallbacks around `Object.is`");

    const cleanSuite = makeCompleteTestSuite();
    const runReviewerWithSuite = async (testSuite: string) => {
      const optimisticProvider = new MockLLMProvider({
        roleModels: { reviewer: "gemini-3.5-flash-lite" },
        handler: () => ({
          reviewSummary: "Looks acceptable.",
          verdict: "approved",
          findings: [],
          unsupportedAssumptions: [],
        }),
      });
      return reviewerAgent.execute(
        {
          userPrompt: PLAN_FIXTURE.objective,
          projectName: "ForgePilot",
          projectDescription: null,
          defaultBranch: "main",
          plan: PLAN_FIXTURE,
          architecture: ARCH_FIXTURE,
          sourceFiles: SOURCE_FILES,
          developerOutput: makeDeveloperOutput(testSuite),
        },
        { provider: optimisticProvider },
      );
    };

    const withNumberIsEqual = await runReviewerWithSuite(
      cleanSuite.replace(
        "expect(Object.is(calculateDiscount(-0, 0), 0)).toBe(true);",
        "expect(Number.isEqual ? Number.isEqual(calculateDiscount(-0, 0), 0) : calculateDiscount(-0, 0) === 0).toBe(true);",
      ),
    );
    expect(withNumberIsEqual.output.verdict).toBe("changes_requested");
    expect(
      withNumberIsEqual.output.findings.some(
        (f) =>
          f.title ===
          "Non-Standard NumberConstructor API or Conditional Object.is Fallback in Tests",
      ),
    ).toBe(true);

    const withConditionalFallback = await runReviewerWithSuite(
      cleanSuite.replace(
        "expect(Object.is(calculateDiscount(-0, 0), 0)).toBe(true);",
        "expect(Object.is ? Object.is(calculateDiscount(-0, 0), 0) : calculateDiscount(-0, 0) === 0).toBe(true);",
      ),
    );
    expect(withConditionalFallback.output.verdict).toBe("changes_requested");
    expect(
      withConditionalFallback.output.findings.some(
        (f) =>
          f.title ===
          "Non-Standard NumberConstructor API or Conditional Object.is Fallback in Tests",
      ),
    ).toBe(true);

    const cleanTupleSuite = makeCompleteTestSuite({ omitNegZero: true }).replace(
      "});\n",
      [
        "  it('handles direct and table-driven -0 inputs strictly with Object.is', () => {",
        "    const cases: [number, number][] = [[-0, 50], [-0, 0], [0, -0], [-0, 100]];",
        "    for (const [p, d] of cases) {",
        "      const value = calculateDiscount(p, d);",
        "      expect(Object.is(value, 0)).toBe(true);",
        "      expect(Object.is(value, -0)).toBe(false);",
        "    }",
        "  });",
        "});",
        "",
      ].join("\n"),
    );
    const cleanReview = await runReviewerWithSuite(cleanTupleSuite);
    expect(cleanReview.output.verdict).toBe("approved");
    expect(cleanReview.output.findings).toHaveLength(0);
  });
});
