import { describe, expect, it } from "vitest";
import {
  computeDiffPreview,
  generateNormalizedUnifiedDiff,
  normalizeUnifiedDiff,
} from "@/lib/diff-utils";
import { AgentExecutionError } from "@/server/agents/base-agent";
import { DeveloperAgent, normalizeDeveloperOutput } from "@/server/agents/developer-agent";
import { normalizeTesterOutput, TesterAgent } from "@/server/agents/tester-agent";
import { MockLLMProvider } from "@/server/ai/mock-provider";
import { ProviderInvalidResponseError } from "@/server/ai/types";

describe("Unified diff normalization, strict hunk/EOF validation, and negative-zero test hardening", () => {
  it("serializes and validates create, update, and delete diffs for files with and without trailing newlines", () => {
    const createWithNl = generateNormalizedUnifiedDiff({
      filePath: "src/with-nl.ts",
      operation: "create",
      originalContent: null,
      proposedContent: "export const a = 1;\nexport const b = 2;\n",
    });
    expect(createWithNl).not.toContain("\\ No newline at end of file");
    expect(createWithNl.endsWith("\n")).toBe(true);
    expect(createWithNl).toContain("@@ -0,0 +1,2 @@");
    const checkCreateNl = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: createWithNl,
    });
    expect(checkCreateNl.appliedCleanly).toBe(true);
    expect(checkCreateNl.proposedContent).toBe("export const a = 1;\nexport const b = 2;\n");

    const createWithoutNl = generateNormalizedUnifiedDiff({
      filePath: "src/no-nl.ts",
      operation: "create",
      originalContent: null,
      proposedContent: "export const a = 1;\nexport const b = 2;",
    });
    expect(createWithoutNl).toContain("\\ No newline at end of file\n");
    const checkCreateNoNl = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: createWithoutNl,
    });
    expect(checkCreateNoNl.appliedCleanly).toBe(true);
    expect(checkCreateNoNl.proposedContent).toBe("export const a = 1;\nexport const b = 2;");

    // Transition: no trailing newline -> trailing newline
    const origNoNl = "1\n2\n3";
    const nextWithNl = "1\n2\n3\n";
    const addEofDiff = generateNormalizedUnifiedDiff({
      filePath: "src/eof.ts",
      operation: "update",
      originalContent: origNoNl,
      proposedContent: nextWithNl,
    });
    expect(addEofDiff).toContain("-3\n\\ No newline at end of file\n+3\n");
    const addEofPreview = computeDiffPreview({
      originalContent: origNoNl,
      operation: "update",
      unifiedDiff: addEofDiff,
    });
    expect(addEofPreview.appliedCleanly).toBe(true);
    expect(addEofPreview.proposedContent).toBe(nextWithNl);

    // Transition: trailing newline -> no trailing newline
    const removeEofDiff = generateNormalizedUnifiedDiff({
      filePath: "src/eof.ts",
      operation: "update",
      originalContent: nextWithNl,
      proposedContent: origNoNl,
    });
    expect(removeEofDiff).toContain("-3\n+3\n\\ No newline at end of file\n");
    const removeEofPreview = computeDiffPreview({
      originalContent: nextWithNl,
      operation: "update",
      unifiedDiff: removeEofDiff,
    });
    expect(removeEofPreview.appliedCleanly).toBe(true);
    expect(removeEofPreview.proposedContent).toBe(origNoNl);

    // Both without trailing newline when editing middle line with untouched EOF context
    const midNoNlDiff = generateNormalizedUnifiedDiff({
      filePath: "src/eof.ts",
      operation: "update",
      originalContent: "1\n2\n3",
      proposedContent: "1\n2b\n3",
    });
    expect(midNoNlDiff).toContain(" 3\n\\ No newline at end of file\n");
    const midNoNlPreview = computeDiffPreview({
      originalContent: "1\n2\n3",
      operation: "update",
      unifiedDiff: midNoNlDiff,
    });
    expect(midNoNlPreview.appliedCleanly).toBe(true);
    expect(midNoNlPreview.proposedContent).toBe("1\n2b\n3");

    // Appending after an existing EOF line without trailing newline cannot use it as context
    const appendAfterNoNl = generateNormalizedUnifiedDiff({
      filePath: "src/eof.ts",
      operation: "update",
      originalContent: "1\n2",
      proposedContent: "1\n2\n3\n",
    });
    expect(appendAfterNoNl).toContain("-2\n\\ No newline at end of file\n+2\n+3\n");
    expect(
      computeDiffPreview({
        originalContent: "1\n2",
        operation: "update",
        unifiedDiff: appendAfterNoNl,
      }),
    ).toMatchObject({
      appliedCleanly: true,
      proposedContent: "1\n2\n3\n",
    });

    // Delete with and without trailing newlines
    const delWithNl = generateNormalizedUnifiedDiff({
      filePath: "src/del.ts",
      operation: "delete",
      originalContent: "a\nb\n",
      proposedContent: "",
    });
    expect(delWithNl).not.toContain("\\ No newline at end of file");
    expect(
      computeDiffPreview({
        originalContent: "a\nb\n",
        operation: "delete",
        unifiedDiff: delWithNl,
      }),
    ).toMatchObject({ appliedCleanly: true, proposedContent: "" });

    const delWithoutNl = generateNormalizedUnifiedDiff({
      filePath: "src/del.ts",
      operation: "delete",
      originalContent: "a\nb",
      proposedContent: "",
    });
    expect(delWithoutNl).toContain("\\ No newline at end of file");
    expect(
      computeDiffPreview({
        originalContent: "a\nb",
        operation: "delete",
        unifiedDiff: delWithoutNl,
      }),
    ).toMatchObject({ appliedCleanly: true, proposedContent: "" });
  });

  it("handles empty files across create, update, and delete cleanly", () => {
    const emptyCreate = generateNormalizedUnifiedDiff({
      filePath: "src/empty.ts",
      operation: "create",
      originalContent: null,
      proposedContent: "",
    });
    expect(emptyCreate).toBe("diff --git a/src/empty.ts b/src/empty.ts\nnew file mode 100644\n");
    expect(
      computeDiffPreview({ originalContent: null, operation: "create", unifiedDiff: emptyCreate }),
    ).toMatchObject({ appliedCleanly: true, proposedContent: "", proposedLines: [] });

    const emptyToContent = generateNormalizedUnifiedDiff({
      filePath: "src/empty.ts",
      operation: "update",
      originalContent: "",
      proposedContent: "export const ready = true;\n",
    });
    expect(emptyToContent).toContain("@@ -0,0 +1,1 @@");
    expect(
      computeDiffPreview({
        originalContent: "",
        operation: "update",
        unifiedDiff: emptyToContent,
      }),
    ).toMatchObject({ appliedCleanly: true, proposedContent: "export const ready = true;\n" });

    const contentToEmpty = generateNormalizedUnifiedDiff({
      filePath: "src/empty.ts",
      operation: "update",
      originalContent: "export const ready = true;\n",
      proposedContent: "",
    });
    expect(contentToEmpty).toContain("@@ -1,1 +0,0 @@");
    expect(
      computeDiffPreview({
        originalContent: "export const ready = true;\n",
        operation: "update",
        unifiedDiff: contentToEmpty,
      }),
    ).toMatchObject({ appliedCleanly: true, proposedContent: "" });

    const emptyDelete = generateNormalizedUnifiedDiff({
      filePath: "src/empty.ts",
      operation: "delete",
      originalContent: "",
      proposedContent: "",
    });
    expect(emptyDelete).toBe(
      "diff --git a/src/empty.ts b/src/empty.ts\ndeleted file mode 100644\n",
    );
    expect(
      computeDiffPreview({ originalContent: "", operation: "delete", unifiedDiff: emptyDelete }),
    ).toMatchObject({ appliedCleanly: true, proposedContent: "" });
  });

  it("serializes multi-hunk diffs accurately and validates round-trip preview", () => {
    const lines = Array.from(
      { length: 24 },
      (_, idx) => `export const line${idx + 1} = ${idx + 1};`,
    );
    const original = `${lines.join("\n")}\n`;
    const updatedLines = [...lines];
    updatedLines[1] = "export const line2 = 200;\nexport const line2b = 201;";
    updatedLines[21] = "export const line22 = 2200;";
    const proposed = `${updatedLines.join("\n")}\n`;

    const multiHunkDiff = generateNormalizedUnifiedDiff({
      filePath: "src/multi.ts",
      operation: "update",
      originalContent: original,
      proposedContent: proposed,
    });

    const hunkHeaders = multiHunkDiff.split("\n").filter((line) => line.startsWith("@@ "));
    expect(hunkHeaders).toHaveLength(2);
    expect(hunkHeaders[0]).toBe("@@ -1,5 +1,6 @@");
    expect(hunkHeaders[1]).toBe("@@ -19,6 +20,6 @@");

    const preview = computeDiffPreview({
      originalContent: original,
      operation: "update",
      unifiedDiff: multiHunkDiff,
    });
    expect(preview.appliedCleanly).toBe(true);
    expect(preview.proposedContent).toBe(proposed);
  });

  it("rejects incorrect hunk counts, missing EOF markers, overlapping hunks, and mismatched hunks in strict computeDiffPreview", () => {
    // 1. Incorrect hunk count on create (+1,50 instead of +1,2)
    const badCreateCount = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff:
        "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,50 @@\n+const a = 1;\n+const b = 2;\n",
    });
    expect(badCreateCount.appliedCleanly).toBe(false);
    expect(badCreateCount.rejectionReason).toContain("count mismatch");

    // 2. Incorrect hunk count on update (-1,4 +1,4 instead of -1,3 +1,3)
    const badUpdateCount = computeDiffPreview({
      originalContent: "a\nb\nc\n",
      operation: "update",
      unifiedDiff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,4 +1,4 @@\n a\n-b\n+B\n c\n",
    });
    expect(badUpdateCount.appliedCleanly).toBe(false);
    expect(badUpdateCount.rejectionReason).toContain("count mismatch");

    // 3. Missing `\ No newline at end of file` when original has no trailing newline and EOF is consumed
    const missingOldEofMarker = computeDiffPreview({
      originalContent: "line1\nline2",
      operation: "update",
      unifiedDiff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-line1\n+LINE1\n line2\n",
    });
    expect(missingOldEofMarker.appliedCleanly).toBe(false);
    expect(missingOldEofMarker.rejectionReason).toContain("Missing '\\ No newline at end of file'");

    // 4. Contradictory `\ No newline at end of file` when original DOES end with newline
    const bogusNoNlMarker = computeDiffPreview({
      originalContent: "line1\nline2\n",
      operation: "update",
      unifiedDiff:
        "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n line1\n-line2\n\\ No newline at end of file\n+line2\n",
    });
    expect(bogusNoNlMarker.appliedCleanly).toBe(false);
    expect(bogusNoNlMarker.rejectionReason).toContain("Invalid '\\ No newline at end of file'");

    // 5. Overlapping / out-of-order hunks
    const overlapping = computeDiffPreview({
      originalContent: "1\n2\n3\n4\n5\n",
      operation: "update",
      unifiedDiff: [
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1,3 +1,3 @@",
        " 1",
        "-2",
        "+2b",
        " 3",
        "@@ -3,2 +3,2 @@",
        " 3",
        "-4",
        "+4b",
        "",
      ].join("\n"),
    });
    expect(overlapping.appliedCleanly).toBe(false);
    expect(overlapping.rejectionReason).toContain("Overlapping or out-of-order");

    // 6. Mismatched context
    const mismatched = computeDiffPreview({
      originalContent: "alpha\nbeta\n",
      operation: "update",
      unifiedDiff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-wrong\n+next\n beta\n",
    });
    expect(mismatched.appliedCleanly).toBe(false);
    expect(mismatched.rejectionReason).toContain("mismatch");

    // 7. Missing EOF marker on delete of file without trailing newline
    const missingDeleteEof = computeDiffPreview({
      originalContent: "alpha\nbeta",
      operation: "delete",
      unifiedDiff: "--- a/src/a.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-alpha\n-beta\n",
    });
    expect(missingDeleteEof.appliedCleanly).toBe(false);
    expect(missingDeleteEof.rejectionReason).toContain("Missing '\\ No newline at end of file'");

    // 8. Mismatched new-file start line offset
    const badNewStart = computeDiffPreview({
      originalContent: "1\n2\n3\n",
      operation: "update",
      unifiedDiff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +99,3 @@\n 1\n-2\n+2b\n 3\n",
    });
    expect(badNewStart.appliedCleanly).toBe(false);
    expect(badNewStart.rejectionReason).toContain("new-file start");
  });

  it("normalizes sequential Run 07e16fcf Developer and Tester diffs cleanly and passes strict computeDiffPreview", () => {
    const baselineDiscount = [
      "export function calculateDiscount(",
      "  price: number,",
      "  discountPercent: number",
      "): number {",
      "  return price - (price * discountPercent);",
      "}",
    ].join("\n"); // Intentionally NO trailing newline

    // Raw Stage 1 Developer update diff: omits `\ No newline at end of file`
    const rawDevSrcDiff = [
      "--- a/src/discount.ts",
      "+++ b/src/discount.ts",
      "@@ -1,6 +1,24 @@",
      " export function calculateDiscount(",
      "   price: number,",
      "   discountPercent: number",
      " ): number {",
      "-  return price - (price * discountPercent);",
      "+  if (",
      "+    typeof price !== 'number' ||",
      "+    !Number.isFinite(price) ||",
      "+    typeof discountPercent !== 'number' ||",
      "+    !Number.isFinite(discountPercent)",
      "+  ) {",
      "+    throw new TypeError('Price and discountPercent must be finite numbers');",
      "+  }",
      "+",
      "+  if (price < 0) {",
      "+    throw new RangeError('Price cannot be negative');",
      "+  }",
      "+",
      "+  if (discountPercent < 0 || discountPercent > 100) {",
      "+    throw new RangeError('Discount percent must be between 0 and 100');",
      "+  }",
      "+",
      "+  const result = price - (price * (discountPercent / 100));",
      "+  return result === 0 ? 0 : result;",
      " }",
    ].join("\n");

    // Raw Stage 2 Developer create diff: wrong count (`+1,50` for 49 lines)
    const rawDevTestDiff = [
      "--- /dev/null",
      "+++ b/src/discount.test.ts",
      "@@ -0,0 +1,50 @@",
      "+import { describe, it, expect } from 'vitest';",
      "+import { calculateDiscount } from './discount';",
      "+",
      "+describe('calculateDiscount', () => {",
      "+  it('should calculate discount correctly for valid inputs', () => {",
      "+    expect(calculateDiscount(100, 20)).toBe(80);",
      "+    expect(calculateDiscount(50, 50)).toBe(25);",
      "+    expect(calculateDiscount(200, 0)).toBe(200);",
      "+    expect(calculateDiscount(150, 100)).toBe(0);",
      "+  });",
      "+",
      "+  it('should handle negative zero consistently', () => {",
      "+    expect(Object.is(calculateDiscount(0, 50), 0)).toBe(true);",
      "+    expect(calculateDiscount(0, 50)).toBe(0);",
      "+  });",
      "+",
      "+  it('should reject negative prices', () => {",
      "+    expect(() => calculateDiscount(-10, 20)).toThrow(RangeError);",
      "+  });",
      "+",
      "+  it('should reject discount percentages out of range (0-100)', () => {",
      "+    expect(() => calculateDiscount(100, -1)).toThrow(RangeError);",
      "+    expect(() => calculateDiscount(100, 101)).toThrow(RangeError);",
      "+  });",
      "+",
      "+  it('should reject non-finite prices', () => {",
      "+    expect(() => calculateDiscount(NaN, 10)).toThrow(TypeError);",
      "+    expect(() => calculateDiscount(Infinity, 10)).toThrow(TypeError);",
      "+    expect(() => calculateDiscount(-Infinity, 10)).toThrow(TypeError);",
      "+  });",
      "+",
      "+  it('should reject non-finite discount percentages', () => {",
      "+    expect(() => calculateDiscount(100, NaN)).toThrow(TypeError);",
      "+    expect(() => calculateDiscount(100, Infinity)).toThrow(TypeError);",
      "+    expect(() => calculateDiscount(100, -Infinity)).toThrow(TypeError);",
      "+  });",
      "+",
      "+  it('should reject non-number types passed as inputs', () => {",
      "+    // @ts-expect-error testing invalid type",
      "+    expect(() => calculateDiscount('100', 10)).toThrow(TypeError);",
      "+    // @ts-expect-error testing invalid type",
      "+    expect(() => calculateDiscount(100, '10')).toThrow(TypeError);",
      "+  });",
      "+",
      "+  it('should maintain floating-point precision without arbitrary rounding', () => {",
      "+    const result = calculateDiscount(100, 33.3333);",
      "+    expect(result).toBe(66.6667);",
      "+  });",
      "+});",
    ].join("\n");

    // Raw Stage 3 Tester incremental update diff: wrong hunk count (`-43,8 +43,8` for 7 lines)
    const rawTesterDiff = [
      "--- a/src/discount.test.ts",
      "+++ b/src/discount.test.ts",
      "@@ -43,8 +43,8 @@",
      "   });",
      " ",
      "-  it('should maintain floating-point precision without arbitrary rounding', () => {",
      "+  it('should maintain floating-point precision using toBeCloseTo', () => {",
      "     const result = calculateDiscount(100, 33.3333);",
      "-    expect(result).toBe(66.6667);",
      "+    expect(result).toBeCloseTo(66.6667, 4);",
      "   });",
      " });",
    ].join("\n");

    // Confirm raw diffs fail strict validation before normalization
    expect(
      computeDiffPreview({
        originalContent: baselineDiscount,
        operation: "update",
        unifiedDiff: rawDevSrcDiff,
      }).appliedCleanly,
    ).toBe(false);
    expect(
      computeDiffPreview({
        originalContent: null,
        operation: "create",
        unifiedDiff: rawDevTestDiff,
      }).appliedCleanly,
    ).toBe(false);

    // Run through DeveloperAgent & TesterAgent normalizers
    const normalizedDev = normalizeDeveloperOutput(
      {
        implementationSummary: "Harden calculateDiscount and add Vitest tests.",
        affectedFiles: ["src/discount.ts", "src/discount.test.ts"],
        patches: [
          {
            filePath: "src/discount.ts",
            operation: "update",
            unifiedDiff: rawDevSrcDiff,
            rationale: "Validate finite numbers and normalize -0.",
            riskLevel: "low",
            relatedTasks: ["t1"],
          },
          {
            filePath: "src/discount.test.ts",
            operation: "create",
            unifiedDiff: rawDevTestDiff,
            rationale: "Initial unit test suite.",
            riskLevel: "low",
            relatedTasks: ["t2"],
          },
        ],
        potentialRegressions: [],
        recommendedDependencies: [],
        configurationChanges: [],
      },
      [{ path: "src/discount.ts", content: baselineDiscount }],
    );

    expect(normalizedDev.ok).toBe(true);
    if (!normalizedDev.ok) return;

    const devSrcNormalized = normalizedDev.output.patches[0]!.unifiedDiff;
    const devTestNormalized = normalizedDev.output.patches[1]!.unifiedDiff;

    expect(devSrcNormalized).toContain("\\ No newline at end of file\n");
    expect(devTestNormalized).toContain("@@ -0,0 +1,49 @@");
    expect(devTestNormalized.endsWith("\n")).toBe(true);

    const previewDevSrc = computeDiffPreview({
      originalContent: baselineDiscount,
      operation: "update",
      unifiedDiff: devSrcNormalized,
    });
    expect(previewDevSrc.appliedCleanly).toBe(true);

    const previewDevTest = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: devTestNormalized,
    });
    expect(previewDevTest.appliedCleanly).toBe(true);

    // Raw Tester diff still fails strict validation against stage1 before normalization
    expect(
      computeDiffPreview({
        originalContent: previewDevTest.proposedContent,
        operation: "update",
        unifiedDiff: rawTesterDiff,
      }).appliedCleanly,
    ).toBe(false);

    const normalizedTester = normalizeTesterOutput(
      {
        testSummary: "Fix IEEE-754 floating-point test assertion with toBeCloseTo.",
        testCases: [
          {
            name: "floating point precision",
            testType: "unit",
            description: "Asserts toBeCloseTo(66.6667, 4) for 33.3333% discount.",
            expectedResult: "Passes reliably.",
            priority: "high",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/discount.test.ts",
            unifiedDiff: rawTesterDiff,
            rationale: "Update assertion from toBe to toBeCloseTo.",
          },
        ],
        edgeCases: ["IEEE 754 float precision"],
        regressionRisks: [],
      },
      {
        developerOutput: normalizedDev.output,
        sourceFiles: [{ path: "src/discount.ts", content: baselineDiscount }],
      },
    );

    expect(normalizedTester.ok).toBe(true);
    if (!normalizedTester.ok) return;

    const testerDiffNormalized = normalizedTester.output.proposedTestFiles[0]!.unifiedDiff;
    expect(testerDiffNormalized).toContain("@@ -42,8 +42,8 @@");
    expect(testerDiffNormalized.endsWith("\n")).toBe(true);

    const finalTestPreview = computeDiffPreview({
      originalContent: previewDevTest.proposedContent,
      operation: "update",
      unifiedDiff: testerDiffNormalized,
    });
    expect(finalTestPreview.appliedCleanly).toBe(true);
    expect(finalTestPreview.proposedContent).toContain("expect(result).toBeCloseTo(66.6667, 4);");
  });

  it("rejects ambiguous or mismatched diffs inside DeveloperAgent and TesterAgent execution cleanly", async () => {
    const devAgent = new DeveloperAgent();
    const mismatchProvider = new MockLLMProvider({
      roleModels: { developer: "gemini-helium" },
      handler: () => ({
        implementationSummary: "Broken hunk attempting update against wrong snapshot lines.",
        affectedFiles: ["src/discount.ts"],
        patches: [
          {
            filePath: "src/discount.ts",
            operation: "update",
            unifiedDiff:
              "--- a/src/discount.ts\n+++ b/src/discount.ts\n@@ -1 +1 @@\n-nonExistentLine();\n+fixed();",
            rationale: "Broken diff.",
            riskLevel: "low",
            relatedTasks: ["t1"],
          },
        ],
        potentialRegressions: [],
        recommendedDependencies: [],
        configurationChanges: [],
      }),
    });

    let err: unknown;
    try {
      await devAgent.execute(
        {
          userPrompt: "Update discount logic safely.",
          projectName: "ForgePilot",
          projectDescription: null,
          defaultBranch: "main",
          plan: {
            taskTitle: "Discount Update",
            objective: "Fix discount helper.",
            complexity: "low",
            requirements: ["Validate"],
            subtasks: [
              { id: "t1", title: "Fix", description: "Fix discount logic.", priority: "high" },
            ],
            risks: [],
            assumptions: [],
            openQuestions: [],
          },
          architecture: {
            architectureSummary: "Pure TypeScript utility.",
            components: [{ name: "Discount", responsibility: "Calculates discounts." }],
            apiChanges: [],
            databaseChanges: [],
            dataFlows: ["Input -> validation -> return"],
            securityConsiderations: ["Reject NaN/Infinity"],
            tradeoffs: [],
            implementationSteps: ["Patch src/discount.ts"],
          },
          sourceFiles: [
            {
              path: "src/discount.ts",
              content: "export function calculateDiscount() { return 0; }\n",
              language: "typescript",
              sizeBytes: 49,
            },
          ],
        },
        { provider: mismatchProvider },
      );
    } catch (caught) {
      err = caught;
    }

    expect(err).toBeInstanceOf(AgentExecutionError);
    expect((err as AgentExecutionError).cause).toBeInstanceOf(ProviderInvalidResponseError);
    expect((err as AgentExecutionError).retryable).toBe(false);
    expect((err as AgentExecutionError).metadata.statusCode).toBe(502);

    const testerAgent = new TesterAgent();
    const mismatchTesterProvider = new MockLLMProvider({
      roleModels: { tester: "gemini-3.5-flash-lite" },
      handler: () => ({
        testSummary: "Malformed context in proposed incremental test update.",
        testCases: [
          {
            name: "checks negative zero",
            testType: "unit",
            description: "Asserts negative zero normalization.",
            expectedResult: "Returns +0.",
            priority: "high",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "tests/unit/discount.test.ts",
            unifiedDiff:
              "--- a/tests/unit/discount.test.ts\n+++ b/tests/unit/discount.test.ts\n@@ -1 +1 @@\n-MISSING LINE\n+ADDED LINE",
            rationale: "Malformed incremental patch.",
          },
        ],
        edgeCases: ["-0 inputs"],
        regressionRisks: [],
      }),
    });

    await expect(
      testerAgent.execute(
        {
          userPrompt: "Add negative-zero assertions to existing test file.",
          projectName: "ForgePilot",
          projectDescription: null,
          defaultBranch: "main",
          plan: {
            taskTitle: "Add -0 tests",
            objective: "Ensure negative zero assertions exist.",
            complexity: "low",
            requirements: ["Literal -0 tests"],
            subtasks: [
              { id: "t1", title: "Test -0", description: "Add -0 assertions.", priority: "high" },
            ],
            risks: [],
            assumptions: [],
            openQuestions: [],
          },
          developerOutput: {
            implementationSummary: "Updated discount implementation.",
            affectedFiles: ["src/discount.ts"],
            patches: [
              {
                filePath: "src/discount.ts",
                operation: "update",
                unifiedDiff:
                  "--- a/src/discount.ts\n+++ b/src/discount.ts\n@@ -1 +1 @@\n-export const v = 1;\n+export const v = 2;\n",
                rationale: "Mock patch.",
                riskLevel: "low",
                relatedTasks: ["t1"],
              },
            ],
            potentialRegressions: [],
            recommendedDependencies: [],
            configurationChanges: [],
          },
          reviewerOutput: {
            reviewSummary: "Verified negative zero requirement.",
            verdict: "approved",
            findings: [],
            unsupportedAssumptions: [],
          },
          sourceFiles: [
            {
              path: "src/discount.ts",
              content: "export const v = 1;\n",
              language: "typescript",
              sizeBytes: 20,
            },
            {
              path: "tests/unit/discount.test.ts",
              content: "import { it, expect } from 'vitest';\n",
              language: "typescript",
              sizeBytes: 38,
            },
          ],
        },
        { provider: mismatchTesterProvider },
      ),
    ).rejects.toBeInstanceOf(AgentExecutionError);
  });

  it("enforces explicit literal -0 input instructions and validates negative-zero test normalization in TesterAgent", async () => {
    const testerAgent = new TesterAgent();
    expect(testerAgent.systemInstruction).toContain("(-0, 50)");
    expect(testerAgent.systemInstruction).toContain("(-0, 0)");
    expect(testerAgent.systemInstruction).toContain("(0, -0)");
    expect(testerAgent.systemInstruction).toContain("(-0, 100)");
    expect(testerAgent.systemInstruction).toContain("Object.is(");
    expect(testerAgent.systemInstruction).not.toContain("calculateDiscount");

    const existingSuite = [
      "import { describe, it, expect } from 'vitest';",
      "import { calculateDiscount } from './discount';",
      "",
      "describe('calculateDiscount', () => {",
      "  it('should handle negative zero consistently', () => {",
      "    expect(Object.is(calculateDiscount(0, 50), 0)).toBe(true);",
      "  });",
      "});",
      "",
    ].join("\n");

    const provider = new MockLLMProvider({
      roleModels: { tester: "gemini-3.5-flash-lite" },
      handler: () => ({
        testSummary:
          "Added explicit literal -0 input checks with Object.is across parameter positions.",
        testCases: [
          {
            name: "normalizes literal negative zero inputs to +0",
            testType: "unit",
            description:
              "Tests calculateDiscount(-0, 50), calculateDiscount(-0, 0), calculateDiscount(0, -0), and calculateDiscount(-0, 100) using Object.is.",
            expectedResult: "Returns positive zero (+0) for every combination.",
            priority: "high",
          },
        ],
        proposedTestFiles: [
          {
            filePath: "src/discount.test.ts",
            // Intentionally wrong LLM hunk count `99` to verify normalization fixes it
            unifiedDiff: [
              "--- a/src/discount.test.ts",
              "+++ b/src/discount.test.ts",
              "@@ -4,99 +4,99 @@",
              " describe('calculateDiscount', () => {",
              "   it('should handle negative zero consistently', () => {",
              "     expect(Object.is(calculateDiscount(0, 50), 0)).toBe(true);",
              "+    expect(Object.is(calculateDiscount(-0, 50), 0)).toBe(true);",
              "+    expect(Object.is(calculateDiscount(-0, 0), 0)).toBe(true);",
              "+    expect(Object.is(calculateDiscount(0, -0), 0)).toBe(true);",
              "+    expect(Object.is(calculateDiscount(-0, 100), 0)).toBe(true);",
              "   });",
              " });",
            ].join("\n"),
            rationale: "Cover literal -0 inputs across both parameters.",
          },
        ],
        edgeCases: ["Literal -0 in price and discountPercent"],
        regressionRisks: ["Using toBe(0) instead of Object.is(val, 0) masks -0"],
      }),
    });

    const result = await testerAgent.execute(
      {
        userPrompt: "Verify negative zero inputs normalize to positive zero.",
        projectName: "ForgePilot",
        projectDescription: null,
        defaultBranch: "main",
        plan: {
          taskTitle: "Negative zero coverage",
          objective: "Add explicit literal -0 tests.",
          complexity: "low",
          requirements: ["Test -0 inputs with Object.is"],
          subtasks: [
            {
              id: "t1",
              title: "Add -0 assertions",
              description: "Cover all -0 inputs.",
              priority: "high",
            },
          ],
          risks: [],
          assumptions: [],
          openQuestions: [],
        },
        developerOutput: {
          implementationSummary: "Normalized -0 cleanly.",
          affectedFiles: ["src/discount.ts"],
          patches: [
            {
              filePath: "src/discount.ts",
              operation: "update",
              unifiedDiff:
                "--- a/src/discount.ts\n+++ b/src/discount.ts\n@@ -1 +1 @@\n-export const x = -0;\n+export const x = 0;\n",
              rationale: "Normalize -0.",
              riskLevel: "low",
              relatedTasks: ["t1"],
            },
          ],
          potentialRegressions: [],
          recommendedDependencies: [],
          configurationChanges: [],
        },
        reviewerOutput: {
          reviewSummary: "Requested literal -0 assertions.",
          verdict: "changes_requested",
          findings: [],
          unsupportedAssumptions: [],
        },
        sourceFiles: [
          {
            path: "src/discount.ts",
            content: "export const x = -0;\n",
            language: "typescript",
            sizeBytes: 20,
          },
          {
            path: "src/discount.test.ts",
            content: existingSuite,
            language: "typescript",
            sizeBytes: existingSuite.length,
          },
        ],
      },
      { provider },
    );

    const normalizedDiff = result.output.proposedTestFiles[0]!.unifiedDiff ?? "";
    expect(result.output.proposedTestFiles[0]!.unifiedDiff).toBeDefined();
    expect(normalizedDiff).toContain("@@ -4,5 +4,9 @@");
    expect(normalizedDiff).toContain("calculateDiscount(-0, 50)");
    expect(normalizedDiff).toContain("calculateDiscount(-0, 0)");
    expect(normalizedDiff).toContain("calculateDiscount(0, -0)");
    expect(normalizedDiff).toContain("calculateDiscount(-0, 100)");
    expect(
      computeDiffPreview({
        originalContent: existingSuite,
        operation: "update",
        unifiedDiff: normalizedDiff,
      }).appliedCleanly,
    ).toBe(true);
  });

  it("rejects path traversal and hardcoded secrets inside diff generation/normalization", () => {
    expect(() =>
      generateNormalizedUnifiedDiff({
        filePath: "../.env.local",
        operation: "create",
        originalContent: null,
        proposedContent: "SECRET=1\n",
      }),
    ).toThrow();

    const rawSecretUpdate = normalizeUnifiedDiff({
      filePath: "src/discount.ts",
      operation: "update",
      originalContent: "const k = '';\n",
      rawUnifiedDiff:
        "--- a/src/discount.ts\n+++ b/src/discount.ts\n@@ -1 +1 @@\n-const k = '';\n+const k = 'AIzaSyFakeSecretGoogleKeyValue12345';\n",
    });
    // Low-level normalizeUnifiedDiff produces diff; agent normalizer rejects secrets
    expect(rawSecretUpdate.ok).toBe(true);

    const rejectedByDevNormalizer = normalizeDeveloperOutput(
      {
        implementationSummary: "Leaks key.",
        affectedFiles: ["src/discount.ts"],
        patches: [
          {
            filePath: "src/discount.ts",
            operation: "update",
            unifiedDiff:
              "--- a/src/discount.ts\n+++ b/src/discount.ts\n@@ -1 +1 @@\n-const k = '';\n+const k = 'AIzaSyFakeSecretGoogleKeyValue12345';\n",
            rationale: "Leak test.",
            riskLevel: "high",
            relatedTasks: ["t1"],
          },
        ],
        potentialRegressions: [],
        recommendedDependencies: [],
        configurationChanges: [],
      },
      [{ path: "src/discount.ts", content: "const k = '';\n" }],
    );
    expect(rejectedByDevNormalizer.ok).toBe(false);
    if (!rejectedByDevNormalizer.ok) {
      expect(rejectedByDevNormalizer.reason).toContain("Google API key literal");
    }

    expect(
      normalizeTesterOutput(
        {
          testSummary: "Rejects traversal paths.",
          testCases: [
            {
              name: "valid case",
              testType: "unit",
              description: "Valid test description.",
              expectedResult: "Passes cleanly.",
              priority: "low",
            },
          ],
          proposedTestFiles: [
            {
              filePath: "../outside.test.ts",
              unifiedDiff: "--- /dev/null\n+++ b/outside.test.ts\n@@ -0,0 +1,1 @@\n+export {};\n",
              rationale: "Unsafe traversal.",
            },
          ],
          edgeCases: [],
          regressionRisks: [],
        },
        {
          developerOutput: { patches: [] },
          sourceFiles: [],
        },
      ).ok,
    ).toBe(false);
  });

  it("reconstructs create-file patches byte-for-byte across ordinary, multiple blank, leading/trailing blank, and single-trailing-newline cases", () => {
    // 1. Ordinary additions with single trailing newline
    const ordinaryExpected =
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n";
    const ordinaryDiff = [
      "--- /dev/null",
      "+++ b/src/add.ts",
      "@@ -0,0 +1,3 @@",
      "+export function add(a: number, b: number): number {",
      "+  return a + b;",
      "+}",
      "",
    ].join("\n");
    const ordinaryPreview = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: ordinaryDiff,
      expectedFilePath: "src/add.ts",
    });
    expect(ordinaryPreview.appliedCleanly).toBe(true);
    expect(ordinaryPreview.proposedContent).toBe(ordinaryExpected);

    // 2. Multiple blank lines represented by bare '+' prefixes
    const multiBlankExpected = [
      "import { describe, expect, it } from 'vitest';",
      "",
      "",
      "describe('suite', () => {",
      "  it('works', () => {",
      "    expect(1).toBe(1);",
      "  });",
      "",
      "});",
      "",
    ].join("\n");
    const multiBlankDiff = [
      "diff --git a/src/multi-blank.test.ts b/src/multi-blank.test.ts",
      "new file mode 100644",
      "index 0000000..1111111",
      "--- /dev/null\t2026-12-23 00:00:00",
      "+++ b/src/multi-blank.test.ts\t2026-12-23 00:00:00",
      "@@ -0,0 +1,9 @@",
      "+import { describe, expect, it } from 'vitest';",
      "+",
      "+",
      "+describe('suite', () => {",
      "+  it('works', () => {",
      "+    expect(1).toBe(1);",
      "+  });",
      "+",
      "+});",
      "",
    ].join("\n");
    const multiBlankPreview = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: multiBlankDiff,
      expectedFilePath: "src/multi-blank.test.ts",
    });
    expect(multiBlankPreview.appliedCleanly).toBe(true);
    expect(multiBlankPreview.proposedContent).toBe(multiBlankExpected);

    // Also validates through DeveloperAgent with '+' blank lines intact
    const devMultiBlankNormalized = normalizeDeveloperOutput(
      {
        implementationSummary: "Creates test file with '+' blank separators.",
        affectedFiles: ["src/multi-blank.test.ts"],
        patches: [
          {
            filePath: "src/multi-blank.test.ts",
            operation: "create",
            unifiedDiff: multiBlankDiff,
            rationale: "New test file.",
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
    expect(devMultiBlankNormalized.ok).toBe(true);
    if (devMultiBlankNormalized.ok) {
      const roundTrip = computeDiffPreview({
        originalContent: null,
        operation: "create",
        unifiedDiff: devMultiBlankNormalized.output.patches[0]!.unifiedDiff,
      });
      expect(roundTrip.appliedCleanly).toBe(true);
      expect(roundTrip.proposedContent).toBe(multiBlankExpected);
    }

    // 3. Leading and trailing blank lines preserved byte-for-byte in diff parser
    const leadingTrailingBlankExpected = "\nconst first = 1;\n\nconst second = 2;\n\n";
    const leadingTrailingBlankDiff = [
      "--- /dev/null",
      "+++ b/src/leading-trailing.ts",
      "@@ -0,0 +1,5 @@",
      "+",
      "+const first = 1;",
      "+",
      "+const second = 2;",
      "+",
      "",
    ].join("\n");
    const leadingTrailingPreview = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: leadingTrailingBlankDiff,
    });
    expect(leadingTrailingPreview.appliedCleanly).toBe(true);
    expect(leadingTrailingPreview.proposedContent).toBe(leadingTrailingBlankExpected);

    // File containing only a single blank line ending in '\n'
    const singleBlankLinePreview = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ b/src/only-blank.txt\n@@ -0,0 +1,1 @@\n+\n",
    });
    expect(singleBlankLinePreview.appliedCleanly).toBe(true);
    expect(singleBlankLinePreview.proposedContent).toBe("\n");

    // 4. Create file with exactly one trailing newline (single line and multi-line)
    const singleLineExpected = "export const version = 1;\n";
    const singleLineDiff = generateNormalizedUnifiedDiff({
      filePath: "src/version.ts",
      operation: "create",
      originalContent: null,
      proposedContent: singleLineExpected,
    });
    expect(singleLineDiff).toContain("@@ -0,0 +1,1 @@");
    const singleLinePreview = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: singleLineDiff,
    });
    expect(singleLinePreview.appliedCleanly).toBe(true);
    expect(singleLinePreview.proposedContent).toBe(singleLineExpected);
    expect(singleLinePreview.proposedContent.endsWith("\n")).toBe(true);
    expect(singleLinePreview.proposedContent.endsWith("\n\n")).toBe(false);
  });

  it("rejects context lines, deletion lines, unprefixed blank lines, bad hunk counts, malformed headers, unsafe paths, and truncated/empty create patches", () => {
    // Unprefixed blank line mid-hunk (genuinely malformed — blank lines in create hunks must begin with '+')
    const unprefixedMidBlank = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: [
        "--- /dev/null",
        "+++ b/src/discount.test.ts",
        "@@ -0,0 +1,3 @@",
        "+import { expect } from 'vitest';",
        "",
        "+expect(true).toBe(true);",
        "",
      ].join("\n"),
    });
    expect(unprefixedMidBlank.appliedCleanly).toBe(false);
    expect(unprefixedMidBlank.rejectionReason).toContain(
      "Create patch hunks may only contain added '+' lines.",
    );

    // Extra trailing unprefixed blank line at end of hunk
    const trailingUnprefixedBlank = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,1 @@\n+export const a = 1;\n\n",
    });
    expect(trailingUnprefixedBlank.appliedCleanly).toBe(false);
    expect(trailingUnprefixedBlank.rejectionReason).toContain(
      "Create patch hunks may only contain added '+' lines.",
    );

    // 5. Context lines inside create hunks
    const contextInCreate = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,2 @@\n line1\n+line2\n",
    });
    expect(contextInCreate.appliedCleanly).toBe(false);
    expect(contextInCreate.rejectionReason).toContain(
      "Create patch hunks may only contain added '+' lines.",
    );

    // 6. Deletion lines inside create hunks
    const deleteInCreate = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,2 @@\n-old line\n+new line\n",
    });
    expect(deleteInCreate.appliedCleanly).toBe(false);
    expect(deleteInCreate.rejectionReason).toContain(
      "Create patch hunks may only contain added '+' lines.",
    );

    // 7. Incorrect hunk line counts
    const wrongCountCreate = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,4 @@\n+line1\n+line2\n",
    });
    expect(wrongCountCreate.appliedCleanly).toBe(false);
    expect(wrongCountCreate.rejectionReason).toContain("count mismatch");

    const invalidOldStart = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n+line1\n",
    });
    expect(invalidOldStart.appliedCleanly).toBe(false);
    expect(invalidOldStart.rejectionReason).toContain("-0,0");

    // 8. Empty, truncated, malformed-header, conflicting, and unexpected-path create patches
    const zeroAddedLines = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +0,0 @@\n",
    });
    expect(zeroAddedLines.appliedCleanly).toBe(false);
    expect(zeroAddedLines.rejectionReason).toContain("produced no added lines");

    const missingHunkCreate = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ b/src/a.ts\n",
    });
    expect(missingHunkCreate.appliedCleanly).toBe(false);
    expect(missingHunkCreate.rejectionReason).toContain("missing valid unified diff hunk");

    const nonDevNullSource = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1,1 @@\n+export const x = 1;\n",
    });
    expect(nonDevNullSource.appliedCleanly).toBe(false);
    expect(nonDevNullSource.rejectionReason).toContain("--- /dev/null");

    const devNullDestination = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ /dev/null\n@@ -0,0 +1,1 @@\n+export const x = 1;\n",
    });
    expect(devNullDestination.appliedCleanly).toBe(false);
    expect(devNullDestination.rejectionReason).toContain("cannot be '/dev/null'");

    const missingFileHeaders = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "@@ -0,0 +1,1 @@\n+export const x = 1;\n",
    });
    expect(missingFileHeaders.appliedCleanly).toBe(false);
    expect(missingFileHeaders.rejectionReason).toContain("--- /dev/null");

    const deletedModeInCreate = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "diff --git a/src/a.ts b/src/a.ts\ndeleted file mode 100644\n",
    });
    expect(deletedModeInCreate.appliedCleanly).toBe(false);

    const traversalInHeader = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff: "--- /dev/null\n+++ b/../../.env.local\n@@ -0,0 +1,1 @@\n+BAD=1\n",
    });
    expect(traversalInHeader.appliedCleanly).toBe(false);

    const unexpectedPathInNormalizer = normalizeUnifiedDiff({
      filePath: "src/discount.test.ts",
      operation: "create",
      originalContent: null,
      rawUnifiedDiff: "--- /dev/null\n+++ b/src/other.ts\n@@ -0,0 +1,1 @@\n+export const x = 1;\n",
    });
    expect(unexpectedPathInNormalizer.ok).toBe(false);
    if (!unexpectedPathInNormalizer.ok) {
      expect(unexpectedPathInNormalizer.reason).toContain("does not match");
    }

    const truncatedEofMarker = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff:
        "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,1 @@\n+export const x = 1;\n\\ No newline\n",
    });
    expect(truncatedEofMarker.appliedCleanly).toBe(false);
    expect(truncatedEofMarker.rejectionReason).toContain("Malformed or truncated");

    const contradictingBlankNoNewline = computeDiffPreview({
      originalContent: null,
      operation: "create",
      unifiedDiff:
        "--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,2 @@\n+export const x = 1;\n+\n\\ No newline at end of file\n",
    });
    expect(contradictingBlankNoNewline.appliedCleanly).toBe(false);
    expect(contradictingBlankNoNewline.rejectionReason).toContain("blank '+' line");

    // DeveloperAgent still rejects unprefixed blank lines cleanly without persisting patches
    const rejectedUnprefixedDev = normalizeDeveloperOutput(
      {
        implementationSummary: "Malformed unprefixed blank line in create diff.",
        affectedFiles: ["src/discount.test.ts"],
        patches: [
          {
            filePath: "src/discount.test.ts",
            operation: "create",
            unifiedDiff: [
              "--- /dev/null",
              "+++ b/src/discount.test.ts",
              "@@ -0,0 +1,3 @@",
              "+import { expect } from 'vitest';",
              "",
              "+expect(true).toBe(true);",
            ].join("\n"),
            rationale: "Malformed create diff.",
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
    expect(rejectedUnprefixedDev.ok).toBe(false);
    if (!rejectedUnprefixedDev.ok) {
      expect(rejectedUnprefixedDev.reason).toContain(
        "Create patch hunks may only contain added '+' lines.",
      );
    }
  });
});
