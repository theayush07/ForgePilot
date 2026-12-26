import { validateSafeRepoRelativePath } from "@/lib/source-context";

export type AllowedExecutionCommandId = "vitest_run" | "node_test";

export interface AllowedExecutionCommand {
  id: AllowedExecutionCommandId;
  suiteType: "unit";
  displayCommand: string;
  requiresVitestDepsVolume: boolean;
  buildContainerArgs: (testFiles: ReadonlyArray<string>) => string[];
}

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function validateTestFileTargets(testFiles: ReadonlyArray<string>): string[] {
  const safeTargets: string[] = [];
  for (const rawPath of testFiles) {
    const checked = validateSafeRepoRelativePath(rawPath);
    if (!checked.ok) {
      throw new Error(`Unsafe test target path "${rawPath}": ${checked.reason}`);
    }
    if (!TEST_FILE_PATTERN.test(checked.normalizedPath)) {
      throw new Error(`Execution test target "${checked.normalizedPath}" is not a test file.`);
    }
    // Disallow leading dashes or shell meta inside path even under execFile/spawn
    if (checked.normalizedPath.startsWith("-") || /[;&|`$<>]/.test(checked.normalizedPath)) {
      throw new Error(`Rejected invalid characters in test path "${checked.normalizedPath}".`);
    }
    safeTargets.push(checked.normalizedPath);
  }
  return safeTargets;
}

export const ALLOWED_EXECUTION_COMMANDS: Readonly<
  Record<AllowedExecutionCommandId, AllowedExecutionCommand>
> = {
  vitest_run: {
    id: "vitest_run",
    suiteType: "unit",
    displayCommand: "vitest run --reporter=json",
    requiresVitestDepsVolume: true,
    buildContainerArgs: (testFiles) => {
      const targets = validateTestFileTargets(testFiles);
      return [
        "node",
        "/workspace/node_modules/vitest/vitest.mjs",
        "run",
        "--reporter=json",
        "--outputFile=/dev/stdout",
        "--no-color",
        "--no-cache",
        "--no-fsModuleCache",
        ...targets,
      ];
    },
  },
  node_test: {
    id: "node_test",
    suiteType: "unit",
    displayCommand: "node --test",
    requiresVitestDepsVolume: false,
    buildContainerArgs: (testFiles) => {
      const targets = validateTestFileTargets(testFiles);
      if (targets.length === 0) {
        throw new Error("At least one validated test file target is required for node_test.");
      }
      return ["node", "--test", ...targets];
    },
  },
};

export function getAllowedExecutionCommand(
  commandId: AllowedExecutionCommandId,
): AllowedExecutionCommand {
  return ALLOWED_EXECUTION_COMMANDS[commandId];
}

export interface ParsedTestCounts {
  passedCount: number;
  failedCount: number;
  skippedCount: number;
  failingSpecs: string[];
  reliablyParsed: boolean;
}

/**
 * Extracts verified passed/failed/skipped test counts ONLY from genuine structured output
 * (`vitest --reporter=json` or Node TAP summary), never inferring success without exitCode === 0.
 */
export function parseTestRunnerOutput(
  commandId: AllowedExecutionCommandId,
  stdout: string,
): ParsedTestCounts {
  if (commandId === "vitest_run") {
    const trimmed = stdout.trim();
    const lastBrace = trimmed.lastIndexOf("}");
    const candidateStarts = [
      trimmed.lastIndexOf('{"numTotalTestSuites":'),
      trimmed.indexOf("{"),
    ].filter((idx, i, arr) => idx >= 0 && idx < lastBrace && arr.indexOf(idx) === i);

    for (const startIdx of candidateStarts) {
      try {
        const parsed = JSON.parse(trimmed.slice(startIdx, lastBrace + 1)) as {
          numPassedTests?: unknown;
          numFailedTests?: unknown;
          numPendingTests?: unknown;
          testResults?: Array<{
            assertionResults?: Array<{ status?: string; fullName?: string; title?: string }>;
          }>;
        };
        if (
          typeof parsed.numPassedTests === "number" &&
          typeof parsed.numFailedTests === "number"
        ) {
          const failingSpecs: string[] = [];
          for (const suite of parsed.testResults ?? []) {
            for (const assertion of suite.assertionResults ?? []) {
              if (assertion.status === "failed") {
                failingSpecs.push(
                  (assertion.fullName ?? assertion.title ?? "Unnamed test").slice(0, 200),
                );
              }
            }
          }
          return {
            passedCount: Math.max(0, Math.floor(parsed.numPassedTests)),
            failedCount: Math.max(0, Math.floor(parsed.numFailedTests)),
            skippedCount:
              typeof parsed.numPendingTests === "number"
                ? Math.max(0, Math.floor(parsed.numPendingTests))
                : 0,
            failingSpecs: failingSpecs.slice(0, 25),
            reliablyParsed: true,
          };
        }
      } catch {
        // Try next candidate JSON boundary
      }
    }
    return {
      passedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      failingSpecs: [],
      reliablyParsed: false,
    };
  }

  // `node --test` TAP / spec summary: `# pass N`, `# fail N`, `# skipped N`
  const passMatch = /^#\s*pass\s+(\d+)\s*$/m.exec(stdout);
  const failMatch = /^#\s*fail\s+(\d+)\s*$/m.exec(stdout);
  const skipMatch = /^#\s*skipped\s+(\d+)\s*$/m.exec(stdout);
  if (passMatch || failMatch) {
    const notOkLines = stdout
      .split("\n")
      .filter((line) => /^not ok\s+\d+\s+-/i.test(line.trim()))
      .map((line) => line.trim().slice(0, 200))
      .slice(0, 25);
    return {
      passedCount: passMatch ? Number(passMatch[1]) : 0,
      failedCount: failMatch ? Number(failMatch[1]) : 0,
      skippedCount: skipMatch ? Number(skipMatch[1]) : 0,
      failingSpecs: notOkLines,
      reliablyParsed: true,
    };
  }

  return {
    passedCount: 0,
    failedCount: 0,
    skippedCount: 0,
    failingSpecs: [],
    reliablyParsed: false,
  };
}
