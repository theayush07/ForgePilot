import { generateNormalizedUnifiedDiff, normalizeUnifiedDiff } from "@/lib/diff-utils";
import {
  detectLanguageFromPath,
  measureUtf8Bytes,
  type SourceContextFile,
  validateSafeRepoRelativePath,
} from "@/lib/source-context";
import type {
  DeveloperOutput,
  PlannerOutput,
  ReviewerFinding,
  TesterOutput,
} from "./agent-schemas";
import { detectUnauthorizedRoundingInDeveloperOutput } from "./requirements-traceability";

export interface CoverageGap {
  ruleId: string;
  profileId: string;
  title: string;
  severity: "critical" | "high" | "medium" | "low";
  category: "correctness" | "security";
  filePath: string;
  lineNumber: number | null;
  description: string;
  evidence: string;
  recommendation: string;
}

export interface ReconstructedCodeFile {
  path: string;
  content: string;
  origin: "source" | "developer" | "tester";
}

export interface AnalyzedCall {
  filePath: string;
  lineNumber: number;
  callStartOffset: number;
  callEndOffset: number;
  args: string[];
  callLine: string;
  assignedVar: string | null;
  statementWindow: string;
  tupleLoopVerifiedBothObjectIs?: boolean;
}

export interface AnalyzedFunctionSpec {
  name: string;
  filePath: string;
  bodyText: string;
  params: Array<{ name: string; isNumeric: boolean; lineNumber: number }>;
  finiteParamIndices: number[];
  nonNegativeParamIndices: number[];
  upperBoundedParams: Array<{ index: number; name: string; upperBound: number }>;
  typeCheckedParamIndices: number[];
  normalizesNegativeZero: boolean;
  hasUnroundedFractionDivision: boolean;
  callsInTests: AnalyzedCall[];
}

export interface CoverageRuleContext {
  userPrompt: string;
  plan: PlannerOutput;
  sourceFiles: ReadonlyArray<Pick<SourceContextFile, "path" | "content">>;
  developerOutput: DeveloperOutput;
  testerOutput?: TesterOutput;
  reconstructedFiles: Map<string, ReconstructedCodeFile>;
  implementationFiles: ReconstructedCodeFile[];
  developerTestFiles: ReconstructedCodeFile[];
  testFiles: ReconstructedCodeFile[];
  requirementCorpus: string;
  implementationCorpus: string;
  testCorpus: string;
  primaryTargetFile: string;
  primaryTestFile: string;
  functions: AnalyzedFunctionSpec[];
}

export interface CoverageRule {
  id: string;
  title: string;
  category: "correctness" | "security";
  severity: "critical" | "high" | "medium" | "low";
  appliesTo: (ctx: CoverageRuleContext) => boolean;
  check: (ctx: CoverageRuleContext) => CoverageGap | null;
}

export interface CoverageAuditProfile {
  id: string;
  name: string;
  description: string;
  rules: ReadonlyArray<CoverageRule>;
}

export interface DomainRuleSpec {
  id: string;
  title: string;
  severity: "critical" | "high" | "medium" | "low";
  category: "correctness" | "security";
  requirementKeywords?: ReadonlyArray<string>;
  implementationPatterns?: ReadonlyArray<RegExp>;
  requiredPatterns: ReadonlyArray<{
    label: string;
    regex: RegExp;
  }>;
  recommendation: string;
}

export interface CoverageAuditResult {
  passed: boolean;
  profileIds: string[];
  gaps: CoverageGap[];
  findings: ReviewerFinding[];
  reconstructedTestFiles: Array<{ path: string; content: string }>;
  unbackedTesterClaims: string[];
}

const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function isTestFilePath(filePath: string): boolean {
  return TEST_FILE_RE.test(filePath.trim());
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface TestRegressionReport {
  hasRegression: boolean;
  reasons: string[];
  existingCaseCount: number;
  revisedCaseCount: number;
}

function countTestBlocksInSource(content: string): number {
  const codeOnly = stripCommentsAndStringsForMatch(content);
  const matches = codeOnly.match(/\b(?:it|test)(?:\.(?:only|skip|todo|each))?\s*\(/g);
  return matches ? matches.length : 0;
}

/**
 * Verifies that a revised test file preserves existing valid test cases and verified edge-case
 * checks rather than silently dropping assertions when responding to review feedback.
 */
export function detectSilentTestRegression(
  previousContent: string,
  revisedContent: string,
): TestRegressionReport {
  const existingCaseCount = countTestBlocksInSource(previousContent);
  const revisedCaseCount = countTestBlocksInSource(revisedContent);
  const reasons: string[] = [];

  if (existingCaseCount > 0 && revisedCaseCount < existingCaseCount) {
    reasons.push(
      `Revised test file dropped existing test case(s) (${existingCaseCount} -> ${revisedCaseCount}). Retain all existing valid test blocks.`,
    );
  }

  const prevChecks = [
    {
      label: "literal -0 with Object.is()",
      present: (s: string) =>
        /(?:[\[(\s,])-\s*0(?:\.0+)?(?=[,)\]\s;])/.test(s) && /\bObject\.is\s*\(/.test(s),
    },
    { label: "NaN check", present: (s: string) => /\bNaN\b/.test(s) },
    {
      label: "+Infinity check",
      present: (s: string) => /(?:^|[^\w-])\+?Infinity\b|Number\.POSITIVE_INFINITY/.test(s),
    },
    {
      label: "-Infinity check",
      present: (s: string) => /-\s*Infinity\b|Number\.NEGATIVE_INFINITY/.test(s),
    },
    {
      label: "toBeCloseTo() floating-point tolerance",
      present: (s: string) => /\btoBeCloseTo\s*\(/.test(s),
    },
    { label: "RangeError boundary assertions", present: (s: string) => /\bRangeError\b/.test(s) },
    {
      label: "TypeError runtime validation assertions",
      present: (s: string) => /\bTypeError\b/.test(s),
    },
  ];

  for (const check of prevChecks) {
    if (check.present(previousContent) && !check.present(revisedContent)) {
      reasons.push(`Revised test file silently removed previously verified ${check.label}.`);
    }
  }

  return {
    hasRegression: reasons.length > 0,
    reasons,
    existingCaseCount,
    revisedCaseCount,
  };
}

/**
 * Deterministically reconstructs complete post-Developer file snapshots from supplied source context
 * and Developer patches so TesterAgent receives full files instead of regenerating raw diffs.
 */
export function reconstructPostDeveloperFiles(
  sourceFiles: ReadonlyArray<Pick<SourceContextFile, "path" | "content">>,
  developerOutput: Pick<DeveloperOutput, "patches">,
): SourceContextFile[] {
  const baseFiles = new Map<string, ReconstructedCodeFile>();
  for (const file of sourceFiles) {
    const check = validateSafeRepoRelativePath(file.path);
    if (check.ok) {
      baseFiles.set(check.normalizedPath.toLowerCase(), {
        path: check.normalizedPath,
        content: file.content,
        origin: "source",
      });
    }
  }

  const postDevMap = applyOverlayPatches(baseFiles, developerOutput.patches, "developer");
  return Array.from(postDevMap.values()).map((entry) => ({
    path: entry.path,
    content: entry.content,
    language: detectLanguageFromPath(entry.path),
    sizeBytes: measureUtf8Bytes(entry.content),
  }));
}

function applyOverlayPatches(
  base: Map<string, ReconstructedCodeFile>,
  patches: ReadonlyArray<{
    filePath: string;
    operation: "create" | "update" | "delete";
    fileContent?: string;
    unifiedDiff?: string;
  }>,
  origin: "developer" | "tester",
): Map<string, ReconstructedCodeFile> {
  const next = new Map(base);

  for (const patch of patches) {
    const pathCheck = validateSafeRepoRelativePath(patch.filePath);
    if (!pathCheck.ok) {
      continue;
    }
    const key = pathCheck.normalizedPath.toLowerCase();
    const existing = next.get(key)?.content ?? null;

    if (typeof patch.fileContent === "string" && !patch.unifiedDiff) {
      next.set(key, {
        path: pathCheck.normalizedPath,
        content: patch.fileContent.replace(/\r\n/g, "\n"),
        origin,
      });
      continue;
    }

    const rawDiff = patch.unifiedDiff ?? "";
    if (patch.operation === "create") {
      const normalized = normalizeUnifiedDiff({
        filePath: pathCheck.normalizedPath,
        operation: "create",
        originalContent: null,
        rawUnifiedDiff: rawDiff,
      });
      if (normalized.ok) {
        if (existing !== null && origin === "tester") {
          const updateDiff = generateNormalizedUnifiedDiff({
            filePath: pathCheck.normalizedPath,
            operation: "update",
            originalContent: existing,
            proposedContent: normalized.proposedContent,
          });
          const applied = normalizeUnifiedDiff({
            filePath: pathCheck.normalizedPath,
            operation: "update",
            originalContent: existing,
            rawUnifiedDiff: updateDiff,
          });
          if (applied.ok) {
            next.set(key, {
              path: pathCheck.normalizedPath,
              content: applied.proposedContent,
              origin,
            });
            continue;
          }
        }
        next.set(key, {
          path: pathCheck.normalizedPath,
          content: normalized.proposedContent,
          origin,
        });
      }
      continue;
    }

    if (existing !== null) {
      const normalized = normalizeUnifiedDiff({
        filePath: pathCheck.normalizedPath,
        operation: patch.operation,
        originalContent: existing,
        rawUnifiedDiff: rawDiff,
      });
      if (normalized.ok) {
        if (patch.operation === "delete") {
          next.delete(key);
        } else {
          next.set(key, {
            path: pathCheck.normalizedPath,
            content: normalized.proposedContent,
            origin,
          });
        }
        continue;
      }
    }

    // Fallback for synthetic unit-test patches without full baseline snapshot: extract '+' lines.
    if (patch.operation === "update" && rawDiff) {
      const added = rawDiff
        .replace(/\r\n/g, "\n")
        .split("\n")
        .filter((line) => line.startsWith("+") && !line.startsWith("+++ "))
        .map((line) => line.slice(1))
        .join("\n");
      if (added) {
        next.set(key, {
          path: pathCheck.normalizedPath,
          content: existing ? `${existing}\n${added}` : `${added}\n`,
          origin,
        });
      }
    }
  }

  return next;
}

function stripCommentsAndStringsForMatch(content: string): string {
  // Replace string literals and comments with spaces of identical length so character indices align.
  const chars = content.split("");
  let i = 0;
  let quote: string | null = null;
  let inLineComment = false;
  let inBlockComment = false;

  while (i < chars.length) {
    const ch = chars[i]!;
    const next = chars[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
      } else {
        chars[i] = " ";
      }
      i += 1;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        chars[i] = " ";
        chars[i + 1] = " ";
        inBlockComment = false;
        i += 2;
      } else {
        if (ch !== "\n") {
          chars[i] = " ";
        }
        i += 1;
      }
      continue;
    }

    if (quote !== null) {
      if (ch === "\\") {
        chars[i] = " ";
        if (i + 1 < chars.length && chars[i + 1] !== "\n") {
          chars[i + 1] = " ";
        }
        i += 2;
        continue;
      }
      if (ch === quote) {
        chars[i] = " ";
        quote = null;
      } else if (ch !== "\n") {
        chars[i] = " ";
      }
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      chars[i] = " ";
      chars[i + 1] = " ";
      inLineComment = true;
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      chars[i] = " ";
      chars[i + 1] = " ";
      inBlockComment = true;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      chars[i] = " ";
      quote = ch;
      i += 1;
      continue;
    }

    i += 1;
  }

  return chars.join("");
}

function splitTopLevelArguments(rawArgList: string): string[] {
  const args: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;

  for (let i = 0; i < rawArgList.length; i += 1) {
    const ch = rawArgList[i]!;
    if (quote !== null) {
      current += ch;
      if (ch === "\\") {
        if (i + 1 < rawArgList.length) {
          i += 1;
          current += rawArgList[i]!;
        }
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      current += ch;
      continue;
    }
    if (ch === "," && depth === 0) {
      if (current.trim().length > 0) {
        args.push(current.trim());
      }
      current = "";
      continue;
    }
    current += ch;
  }

  if (current.trim().length > 0) {
    args.push(current.trim());
  }
  return args;
}

function lineNumberAtOffset(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < content.length; i += 1) {
    if (content[i] === "\n") {
      line += 1;
    }
  }
  return line;
}

function extractWindowForLine(lines: readonly string[], lineNumber: number): string {
  const start = Math.max(0, lineNumber - 2);
  const end = Math.min(lines.length, lineNumber + 5);
  return lines.slice(start, end).join("\n");
}

const STANDARD_NUMBER_STATIC_MEMBERS = new Set([
  "EPSILON",
  "MAX_SAFE_INTEGER",
  "MAX_VALUE",
  "MIN_SAFE_INTEGER",
  "MIN_VALUE",
  "NaN",
  "NEGATIVE_INFINITY",
  "POSITIVE_INFINITY",
  "isFinite",
  "isInteger",
  "isNaN",
  "isSafeInteger",
  "parseFloat",
  "parseInt",
]);

const COMPLEX_LOOP_CONTROL_FLOW_RE =
  /\b(?:if|else|switch|case|default|for|while|do|try|catch|finally|throw|break|continue|return|yield|await|function)\b|=>|\.(?:forEach|map|filter|some|every|reduce)\b/;

function findBalancedDelimiterEnd(
  text: string,
  openIdx: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
    } else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function isStrictStaticTupleElement(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^[+-]?\s*(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return true;
  }
  return (
    trimmed === "NaN" ||
    trimmed === "Number.NaN" ||
    trimmed === "Infinity" ||
    trimmed === "+Infinity" ||
    /^\+\s*Infinity$/.test(trimmed) ||
    /^-\s*Infinity$/.test(trimmed) ||
    trimmed === "Number.POSITIVE_INFINITY" ||
    trimmed === "Number.NEGATIVE_INFINITY" ||
    trimmed === "Number.MAX_VALUE" ||
    trimmed === "Number.MIN_VALUE"
  );
}

function findEnclosingScopeRange(codeOnly: string, offset: number): { start: number; end: number } {
  const braceStack: number[] = [];
  for (let i = 0; i < offset && i < codeOnly.length; i += 1) {
    const ch = codeOnly[i]!;
    if (ch === "{") {
      braceStack.push(i);
    } else if (ch === "}" && braceStack.length > 0) {
      braceStack.pop();
    }
  }
  if (braceStack.length === 0) {
    return { start: 0, end: codeOnly.length };
  }
  const scopeStart = braceStack[braceStack.length - 1]!;
  const end = findBalancedDelimiterEnd(codeOnly, scopeStart, "{", "}");
  return { start: scopeStart, end: end > scopeStart ? end + 1 : codeOnly.length };
}

interface ParsedStaticTupleArray {
  varName: string;
  declNameStart: number;
  declNameEnd: number;
  scopeStart: number;
  scopeEnd: number;
  tuples: string[][];
}

function parseStaticTupleArraysInFile(codeOnly: string): ParsedStaticTupleArray[] {
  const results: ParsedStaticTupleArray[] = [];
  const declRe = /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=;]+)?\s*=\s*\[/g;
  declRe.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = declRe.exec(codeOnly)) !== null) {
    const varName = match[1]!;
    const openBracketIdx = match.index + match[0].length - 1;
    const closeBracketIdx = findBalancedDelimiterEnd(codeOnly, openBracketIdx, "[", "]");
    if (closeBracketIdx <= openBracketIdx) {
      continue;
    }

    const innerArray = codeOnly.slice(openBracketIdx + 1, closeBracketIdx);
    const rawItems = splitTopLevelArguments(innerArray);
    if (rawItems.length === 0) {
      continue;
    }

    let validArray = true;
    const tuples: string[][] = [];
    for (const item of rawItems) {
      const trimmed = item.trim();
      if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
        validArray = false;
        break;
      }
      const elements = splitTopLevelArguments(trimmed.slice(1, -1));
      if (elements.length === 0 || elements.some((el) => !isStrictStaticTupleElement(el))) {
        validArray = false;
        break;
      }
      tuples.push(elements.map((el) => el.replace(/^([+-])\s+/, "$1").trim()));
    }
    if (!validArray || tuples.length === 0) {
      continue;
    }

    const expectedArity = tuples[0]!.length;
    if (tuples.some((tuple) => tuple.length !== expectedArity)) {
      continue;
    }

    const declNameStart = codeOnly.indexOf(varName, match.index);
    const declNameEnd = declNameStart + varName.length;
    const { start: scopeStart, end: scopeEnd } = findEnclosingScopeRange(codeOnly, match.index);

    // Ensure variable is never mutated, reassigned, shadowed, or aliased inside its lexical scope.
    const scopeSlice = codeOnly.slice(scopeStart, scopeEnd);
    const forOfHeaderVarRe = new RegExp(
      `\\bfor\\s*\\(\\s*const\\s*\\[[A-Za-z_$][A-Za-z0-9_$]*(?:\\s*,\\s*[A-Za-z_$][A-Za-z0-9_$]*)*\\]\\s+of\\s+(${escapeRegExp(varName)})\\s*\\)`,
      "g",
    );
    const allowedOffsets = new Set<number>([declNameStart]);
    let forHeaderMatch: RegExpExecArray | null;
    while ((forHeaderMatch = forOfHeaderVarRe.exec(scopeSlice)) !== null) {
      const varOffsetInHeader = forHeaderMatch[0].lastIndexOf(varName);
      if (varOffsetInHeader >= 0) {
        allowedOffsets.add(scopeStart + forHeaderMatch.index + varOffsetInHeader);
      }
    }

    const idRe = new RegExp(`\\b${escapeRegExp(varName)}\\b`, "g");
    let hasUnsafeReference = false;
    let idMatch: RegExpExecArray | null;
    while ((idMatch = idRe.exec(scopeSlice)) !== null) {
      const absOffset = scopeStart + idMatch.index;
      if (!allowedOffsets.has(absOffset)) {
        hasUnsafeReference = true;
        break;
      }
    }
    if (hasUnsafeReference) {
      continue;
    }

    results.push({
      varName,
      declNameStart,
      declNameEnd,
      scopeStart,
      scopeEnd,
      tuples,
    });
  }

  return results;
}

function hasObjectIsChecksOnExpr(
  loopBodyCodeOnly: string,
  targetExprPattern: string,
): { bothVerified: boolean; inverted: boolean } {
  const invertedRe = new RegExp(
    `\\bObject\\.is\\s*\\(\\s*${targetExprPattern}\\s*,\\s*-\\s*0\\s*\\)\\s*\\)\\s*\\.\\s*(?:toBe|toEqual|toStrictEqual)\\s*\\(\\s*true\\s*\\)|\\bObject\\.is\\s*\\(\\s*${targetExprPattern}\\s*,\\s*\\+?0\\s*\\)\\s*\\)\\s*\\.\\s*(?:toBe|toEqual|toStrictEqual)\\s*\\(\\s*false\\s*\\)`,
  );
  if (invertedRe.test(loopBodyCodeOnly)) {
    return { bothVerified: false, inverted: true };
  }

  const posZeroTrueRe = new RegExp(
    `\\bexpect\\s*\\(\\s*Object\\.is\\s*\\(\\s*${targetExprPattern}\\s*,\\s*\\+?0\\s*\\)\\s*\\)\\s*\\.\\s*(?:toBe|toEqual|toStrictEqual)\\s*\\(\\s*true\\s*\\)`,
  );
  const negZeroFalseRe = new RegExp(
    `\\bexpect\\s*\\(\\s*Object\\.is\\s*\\(\\s*${targetExprPattern}\\s*,\\s*-\\s*0\\s*\\)\\s*\\)\\s*\\.\\s*(?:toBe|toEqual|toStrictEqual)\\s*\\(\\s*false\\s*\\)`,
  );
  return {
    bothVerified: posZeroTrueRe.test(loopBodyCodeOnly) && negZeroFalseRe.test(loopBodyCodeOnly),
    inverted: false,
  };
}

function extractTupleLoopCallsInFile(params: {
  functionName: string;
  file: ReconstructedCodeFile;
  codeOnly: string;
  lines: readonly string[];
}): { calls: AnalyzedCall[]; coveredSpans: Array<{ start: number; end: number }> } {
  const { functionName, file, codeOnly, lines } = params;
  const parsedArrays = parseStaticTupleArraysInFile(codeOnly);
  if (parsedArrays.length === 0) {
    return { calls: [], coveredSpans: [] };
  }

  const calls: AnalyzedCall[] = [];
  const coveredSpans: Array<{ start: number; end: number }> = [];
  const loopRe =
    /\bfor\s*\(\s*const\s*\[(\s*[A-Za-z_$][A-Za-z0-9_$]*(?:\s*,\s*[A-Za-z_$][A-Za-z0-9_$]*)*\s*)\]\s+of\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*\{/g;
  const fnCallRe = new RegExp(`\\b${escapeRegExp(functionName)}\\s*\\(`, "g");

  let loopMatch: RegExpExecArray | null;
  while ((loopMatch = loopRe.exec(codeOnly)) !== null) {
    const loopVars = loopMatch[1]!
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
    const arrayName = loopMatch[2]!;
    const loopOffset = loopMatch.index;

    const matchingArrays = parsedArrays.filter(
      (arr) =>
        arr.varName === arrayName &&
        arr.declNameEnd < loopOffset &&
        loopOffset >= arr.scopeStart &&
        loopOffset < arr.scopeEnd,
    );
    const targetArray = matchingArrays.sort((a, b) => b.scopeStart - a.scopeStart)[0] ?? null;
    if (!targetArray || targetArray.tuples[0]!.length !== loopVars.length) {
      continue;
    }

    const bodyOpenBrace = loopMatch.index + loopMatch[0].length - 1;
    const bodyCloseBrace = findBalancedDelimiterEnd(codeOnly, bodyOpenBrace, "{", "}");
    if (bodyCloseBrace <= bodyOpenBrace) {
      continue;
    }

    const loopBodyCodeOnly = codeOnly.slice(bodyOpenBrace + 1, bodyCloseBrace);
    if (
      COMPLEX_LOOP_CONTROL_FLOW_RE.test(loopBodyCodeOnly) ||
      /(?:\?|&&|\|\||\?\?)/.test(loopBodyCodeOnly) ||
      /\btoThrow\b/.test(loopBodyCodeOnly)
    ) {
      continue;
    }

    const loopBodyStart = bodyOpenBrace + 1;
    const rawLoopCalls: Array<{
      absStart: number;
      absEnd: number;
      argIdentifiers: string[];
      assignedVar: string | null;
      lineNumber: number;
      callLine: string;
    }> = [];

    fnCallRe.lastIndex = 0;
    let callMatch: RegExpExecArray | null;
    let invalidLoopCall = false;

    while ((callMatch = fnCallRe.exec(loopBodyCodeOnly)) !== null) {
      const relIdx = callMatch.index;
      const before = loopBodyCodeOnly.slice(Math.max(0, relIdx - 16), relIdx);
      if (/(?:function\s+|\.)\s*$/.test(before)) {
        continue;
      }
      const openParen = loopBodyStart + relIdx + callMatch[0].length - 1;
      const closeParen = findBalancedDelimiterEnd(file.content, openParen, "(", ")");
      if (closeParen <= openParen) {
        invalidLoopCall = true;
        break;
      }

      const rawArgs = file.content.slice(openParen + 1, closeParen);
      const argTokens = splitTopLevelArguments(rawArgs).map((a) => a.trim());
      if (argTokens.length !== loopVars.length || argTokens.some((a) => !loopVars.includes(a))) {
        invalidLoopCall = true;
        break;
      }

      const lineNumber = lineNumberAtOffset(file.content, loopBodyStart + relIdx);
      const callLine = lines[lineNumber - 1] ?? "";
      const constAssignMatch = /^\s*const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/.exec(callLine);
      const nonConstAssign = /^\s*(?:let|var)\s+[A-Za-z_$][A-Za-z0-9_$]*\s*=/.test(callLine);
      if (nonConstAssign) {
        invalidLoopCall = true;
        break;
      }

      rawLoopCalls.push({
        absStart: loopBodyStart + relIdx,
        absEnd: closeParen + 1,
        argIdentifiers: argTokens,
        assignedVar: constAssignMatch?.[1] ?? null,
        lineNumber,
        callLine,
      });
    }

    if (invalidLoopCall || rawLoopCalls.length === 0) {
      continue;
    }

    // Require every destructured tuple element variable to actually be passed to the call.
    const usedVars = new Set(rawLoopCalls.flatMap((c) => c.argIdentifiers));
    if (loopVars.some((v) => !usedVars.has(v))) {
      continue;
    }

    const assignedCall = rawLoopCalls.find((c) => c.assignedVar !== null) ?? null;
    let bothObjectIsVerified = false;
    let primaryCall = rawLoopCalls[0]!;

    if (assignedCall && rawLoopCalls.length === 1) {
      const varEsc = escapeRegExp(assignedCall.assignedVar!);
      // Ensure assigned result variable is never reassigned inside the loop body.
      const reassignCount = (loopBodyCodeOnly.match(new RegExp(`\\b${varEsc}\\s*=`, "g")) ?? [])
        .length;
      if (reassignCount === 1) {
        const objCheck = hasObjectIsChecksOnExpr(loopBodyCodeOnly, varEsc);
        bothObjectIsVerified = !objCheck.inverted && objCheck.bothVerified;
        primaryCall = assignedCall;
      }
    } else if (!assignedCall) {
      const sig0 = rawLoopCalls[0]!.argIdentifiers.join(",");
      if (rawLoopCalls.every((c) => c.argIdentifiers.join(",") === sig0)) {
        const callPattern = `${escapeRegExp(functionName)}\\s*\\(\\s*${rawLoopCalls[0]!.argIdentifiers
          .map((v) => escapeRegExp(v))
          .join("\\s*,\\s*")}\\s*\\)`;
        const objCheck = hasObjectIsChecksOnExpr(loopBodyCodeOnly, callPattern);
        bothObjectIsVerified = !objCheck.inverted && objCheck.bothVerified;
        const posZeroCall = rawLoopCalls.find((c) =>
          /\bexpect\s*\(\s*Object\.is\s*\(\s*$/.test(
            file.content.slice(Math.max(0, c.absStart - 24), c.absStart),
          ),
        );
        if (posZeroCall) {
          primaryCall = posZeroCall;
        }
      }
    } else {
      continue;
    }

    const loopWindowOrig = file.content.slice(loopMatch.index, bodyCloseBrace + 1);
    const loopVarIndexByName = new Map(loopVars.map((v, i) => [v, i]));

    for (const tuple of targetArray.tuples) {
      const resolvedArgs = primaryCall.argIdentifiers.map((id) => {
        const idx = loopVarIndexByName.get(id)!;
        return tuple[idx]!;
      });
      calls.push({
        filePath: file.path,
        lineNumber: primaryCall.lineNumber,
        callStartOffset: primaryCall.absStart,
        callEndOffset: primaryCall.absEnd,
        args: resolvedArgs,
        callLine: primaryCall.callLine,
        assignedVar: primaryCall.assignedVar,
        statementWindow: loopWindowOrig,
        tupleLoopVerifiedBothObjectIs: bothObjectIsVerified,
      });
    }

    coveredSpans.push({ start: loopBodyStart, end: bodyCloseBrace });
  }

  return { calls, coveredSpans };
}

function extractCallsToFunction(
  functionName: string,
  testFiles: ReadonlyArray<ReconstructedCodeFile>,
): AnalyzedCall[] {
  const calls: AnalyzedCall[] = [];
  const callRe = new RegExp(`\\b${escapeRegExp(functionName)}\\s*\\(`, "g");

  for (const file of testFiles) {
    const codeOnly = stripCommentsAndStringsForMatch(file.content);
    const lines = file.content.replace(/\r\n/g, "\n").split("\n");
    const tupleLoopResult = extractTupleLoopCallsInFile({
      functionName,
      file,
      codeOnly,
      lines,
    });
    calls.push(...tupleLoopResult.calls);

    callRe.lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = callRe.exec(codeOnly)) !== null) {
      const idx = match.index;
      if (tupleLoopResult.coveredSpans.some((span) => idx >= span.start && idx < span.end)) {
        continue;
      }
      // Ignore function definitions (`function foo(`) or property accesses (`obj.foo(`).
      const before = codeOnly.slice(Math.max(0, idx - 16), idx);
      if (/(?:function\s+|\.)\s*$/.test(before)) {
        continue;
      }

      const openParenIdx = idx + match[0].length - 1;
      let depth = 0;
      let quote: string | null = null;
      let closeParenIdx = -1;

      for (let i = openParenIdx; i < file.content.length; i += 1) {
        const ch = file.content[i]!;
        if (quote !== null) {
          if (ch === "\\") {
            i += 1;
          } else if (ch === quote) {
            quote = null;
          }
          continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
          quote = ch;
          continue;
        }
        if (ch === "(") {
          depth += 1;
        } else if (ch === ")") {
          depth -= 1;
          if (depth === 0) {
            closeParenIdx = i;
            break;
          }
        }
      }

      if (closeParenIdx > openParenIdx) {
        const rawArgs = file.content.slice(openParenIdx + 1, closeParenIdx);
        const lineNumber = lineNumberAtOffset(file.content, idx);
        const callLine = lines[lineNumber - 1] ?? "";
        const assignMatch = /(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/.exec(callLine);
        calls.push({
          filePath: file.path,
          lineNumber,
          callStartOffset: idx,
          callEndOffset: closeParenIdx + 1,
          args: splitTopLevelArguments(rawArgs),
          callLine,
          assignedVar: assignMatch?.[1] ?? null,
          statementWindow: extractWindowForLine(lines, lineNumber),
        });
      }
    }
  }

  return calls;
}

function analyzeFunctionsInImplementations(
  implementationFiles: ReadonlyArray<ReconstructedCodeFile>,
  testFiles: ReadonlyArray<ReconstructedCodeFile>,
): AnalyzedFunctionSpec[] {
  const specs: AnalyzedFunctionSpec[] = [];
  const fnRe =
    /(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(([^)]*)\)/g;

  for (const file of implementationFiles) {
    const content = file.content.replace(/\r\n/g, "\n");
    fnRe.lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = fnRe.exec(content)) !== null) {
      const name = match[1]!;
      const rawParamList = match[2] ?? "";
      const fnLine = lineNumberAtOffset(content, match.index);
      const paramEntries = splitTopLevelArguments(rawParamList).map((paramRaw) => {
        const [lhs, rhs] = paramRaw.split(":");
        const cleanName = (lhs ?? paramRaw).replace(/\?$/, "").trim();
        const typeStr = (rhs ?? "").trim().toLowerCase();
        return {
          name: cleanName,
          isNumeric: typeStr === "number",
          lineNumber: fnLine,
        };
      });

      // Extract function body from opening '{' or analyze file slice safely.
      const bodyStartIdx = content.indexOf("{", match.index + match[0].length);
      let bodyText = content.slice(match.index);
      if (bodyStartIdx >= 0) {
        let depth = 0;
        let quote: string | null = null;
        for (let i = bodyStartIdx; i < content.length; i += 1) {
          const ch = content[i]!;
          if (quote !== null) {
            if (ch === "\\") {
              i += 1;
            } else if (ch === quote) {
              quote = null;
            }
            continue;
          }
          if (ch === "'" || ch === '"' || ch === "`") {
            quote = ch;
            continue;
          }
          if (ch === "{") {
            depth += 1;
          } else if (ch === "}") {
            depth -= 1;
            if (depth === 0) {
              bodyText = content.slice(bodyStartIdx, i + 1);
              break;
            }
          }
        }
      }

      const finiteParamIndices: number[] = [];
      const nonNegativeParamIndices: number[] = [];
      const upperBoundedParams: Array<{ index: number; name: string; upperBound: number }> = [];
      const typeCheckedParamIndices: number[] = [];

      paramEntries.forEach((param, idx) => {
        const idEsc = escapeRegExp(param.name);
        if (new RegExp(`\\bNumber\\.isFinite\\s*\\(\\s*${idEsc}\\s*\\)`).test(bodyText)) {
          finiteParamIndices.push(idx);
        }
        if (new RegExp(`\\btypeof\\s+${idEsc}\\s*!==\\s*['"]number['"]`).test(bodyText)) {
          typeCheckedParamIndices.push(idx);
        }
        if (new RegExp(`\\b${idEsc}\\s*<\\s*0\\b|\\b0\\s*>\\s*${idEsc}\\b`).test(bodyText)) {
          nonNegativeParamIndices.push(idx);
        }
        const upperMatch = new RegExp(`\\b${idEsc}\\s*>\\s*(\\d+(?:\\.\\d+)?)`).exec(bodyText);
        if (upperMatch && upperMatch[1]) {
          const bound = Number(upperMatch[1]);
          if (Number.isFinite(bound) && bound > 0) {
            upperBoundedParams.push({ index: idx, name: param.name, upperBound: bound });
          }
        }
      });

      const normalizesNegativeZero =
        /===\s*0\s*\?\s*0\s*:|===\s*-0|Object\.is\s*\([^)]*,\s*-0\s*\)/.test(bodyText);
      const hasUnroundedFractionDivision =
        /\/\s*100\b/.test(bodyText) && !/\bMath\.(?:round|floor|ceil|trunc)\b/.test(bodyText);

      specs.push({
        name,
        filePath: file.path,
        bodyText,
        params: paramEntries,
        finiteParamIndices,
        nonNegativeParamIndices,
        upperBoundedParams,
        typeCheckedParamIndices,
        normalizesNegativeZero,
        hasUnroundedFractionDivision,
        callsInTests: extractCallsToFunction(name, testFiles),
      });
    }
  }

  return specs;
}

function isNaNArg(arg: string | undefined): boolean {
  if (!arg) return false;
  const trimmed = arg.trim();
  return trimmed === "NaN" || trimmed === "Number.NaN";
}

function isPosInfinityArg(arg: string | undefined): boolean {
  if (!arg) return false;
  const trimmed = arg.trim();
  return (
    trimmed === "Infinity" || trimmed === "+Infinity" || trimmed === "Number.POSITIVE_INFINITY"
  );
}

function isNegInfinityArg(arg: string | undefined): boolean {
  if (!arg) return false;
  const trimmed = arg.trim();
  return /^-\s*Infinity$/.test(trimmed) || trimmed === "Number.NEGATIVE_INFINITY";
}

function isNegativeZeroLiteral(arg: string | undefined): boolean {
  if (!arg) return false;
  return /^-\s*0(?:\.0+)?$/.test(arg.trim());
}

function isPositiveZeroLiteral(arg: string | undefined): boolean {
  if (!arg) return false;
  return /^0(?:\.0+)?$/.test(arg.trim());
}

const KNOWN_NUMERIC_CONSTANTS: Record<string, number> = {
  "Number.MAX_VALUE": Number.MAX_VALUE,
  "Number.MIN_VALUE": Number.MIN_VALUE,
  "Number.MAX_SAFE_INTEGER": Number.MAX_SAFE_INTEGER,
  "Number.MIN_SAFE_INTEGER": Number.MIN_SAFE_INTEGER,
  "Number.EPSILON": Number.EPSILON,
};

function isPositiveNumericLiteral(arg: string | undefined): boolean {
  const val = parseNumericLiteral(arg);
  return val !== null && val > 0;
}

function isNegativeNumericLiteral(arg: string | undefined): boolean {
  const val = parseNumericLiteral(arg);
  return val !== null && val < 0;
}

function parseNumericLiteral(arg: string | undefined): number | null {
  if (!arg) return null;
  const trimmed = arg.trim();
  const compact = trimmed.replace(/\s+/g, "");
  if (/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(compact)) {
    const num = Number(compact);
    return Number.isFinite(num) ? num : null;
  }
  const tokens = tokenizeArithmeticExpression(trimmed);
  if (!tokens) return null;
  const ast = parseArithmeticAst(tokens, (id) =>
    Object.prototype.hasOwnProperty.call(KNOWN_NUMERIC_CONSTANTS, id)
      ? { kind: "num", value: KNOWN_NUMERIC_CONSTANTS[id]! }
      : null,
  );
  if (!ast) return null;
  return evaluateArithmeticAst(ast, []);
}

function isInvalidRuntimeTypeLiteral(arg: string | undefined): boolean {
  if (!arg) return false;
  const trimmed = arg.trim();
  return (
    trimmed.startsWith("'") ||
    trimmed.startsWith('"') ||
    trimmed.startsWith("`") ||
    trimmed === "null" ||
    trimmed === "undefined" ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    /\bas\s+(?:unknown\s+as\s+)?number\b|\bas\s+any\b/.test(trimmed)
  );
}

const INVERTED_NEG_ZERO_ASSERTION_RE =
  /\bObject\.is\s*\((?:[^()]|\([^()]*\))*,\s*-\s*0\s*\)\s*\)?\s*\.toBe\s*\(\s*true\s*\)/;

function hasInvertedNegativeZeroAssertion(call: AnalyzedCall): boolean {
  const windowText = call.assignedVar ? call.statementWindow : call.callLine;
  return INVERTED_NEG_ZERO_ASSERTION_RE.test(windowText);
}

function hasObjectIsVerification(call: AnalyzedCall): boolean {
  if (hasInvertedNegativeZeroAssertion(call)) {
    return false;
  }
  if (call.tupleLoopVerifiedBothObjectIs !== undefined) {
    return call.tupleLoopVerifiedBothObjectIs;
  }
  const windowText = call.assignedVar ? call.statementWindow : call.callLine;
  const hasPositiveZeroCheck =
    /\bObject\.is\s*\((?:[^()]|\([^()]*\))*,\s*\+?0\s*\)/.test(call.callLine) ||
    Boolean(
      call.assignedVar &&
      new RegExp(
        `\\bObject\\.is\\s*\\(\\s*${escapeRegExp(call.assignedVar)}\\s*,\\s*\\+?0\\s*\\)`,
      ).test(call.statementWindow),
    );
  const hasExplicitNegZeroFalseCheck =
    /\bObject\.is\s*\((?:[^()]|\([^()]*\))*,\s*-\s*0\s*\)\s*\)?\s*\.toBe\s*\(\s*false\s*\)/.test(
      windowText,
    );
  return hasPositiveZeroCheck || hasExplicitNegZeroFalseCheck;
}

function firstTestSnippetLine(
  testCorpus: string,
  fallback = "No matching test assertion found.",
): string {
  const firstNonEmpty = testCorpus
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.length >= 8);
  return firstNonEmpty ? firstNonEmpty.slice(0, 300) : fallback;
}

type ArithAst =
  | { kind: "num"; value: number }
  | { kind: "param"; index: number }
  | { kind: "unary"; op: "+" | "-"; arg: ArithAst }
  | { kind: "bin"; op: "+" | "-" | "*" | "/"; left: ArithAst; right: ArithAst };

interface ArithToken {
  kind: "num" | "id" | "op" | "paren";
  value: string;
}

function tokenizeArithmeticExpression(raw: string): ArithToken[] | null {
  const tokens: ArithToken[] = [];
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/\d/.test(ch) || (ch === "." && /\d/.test(raw[i + 1] ?? ""))) {
      const slice = raw.slice(i);
      const match = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(slice);
      if (!match) return null;
      tokens.push({ kind: "num", value: match[0] });
      i += match[0].length;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const slice = raw.slice(i);
      const match = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*/.exec(slice);
      if (!match) return null;
      tokens.push({ kind: "id", value: match[0] });
      i += match[0].length;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ kind: "paren", value: ch });
      i += 1;
      continue;
    }
    return null;
  }

  return tokens;
}

function parseArithmeticAst(
  tokens: ReadonlyArray<ArithToken>,
  resolveIdentifier: (id: string, depth: number) => ArithAst | null,
  depth = 0,
): ArithAst | null {
  if (depth > 8 || tokens.length === 0) {
    return null;
  }
  let pos = 0;

  function parseExpression(): ArithAst | null {
    let left = parseTerm();
    if (!left) return null;
    while (pos < tokens.length) {
      const tok = tokens[pos]!;
      if (tok.kind === "op" && (tok.value === "+" || tok.value === "-")) {
        pos += 1;
        const right = parseTerm();
        if (!right) return null;
        left = { kind: "bin", op: tok.value, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  function parseTerm(): ArithAst | null {
    let left = parseUnary();
    if (!left) return null;
    while (pos < tokens.length) {
      const tok = tokens[pos]!;
      if (tok.kind === "op" && (tok.value === "*" || tok.value === "/")) {
        pos += 1;
        const right = parseUnary();
        if (!right) return null;
        left = { kind: "bin", op: tok.value, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(): ArithAst | null {
    const tok = tokens[pos];
    if (tok?.kind === "op" && (tok.value === "+" || tok.value === "-")) {
      pos += 1;
      const inner = parseUnary();
      if (!inner) return null;
      return { kind: "unary", op: tok.value, arg: inner };
    }
    return parsePrimary();
  }

  function parsePrimary(): ArithAst | null {
    const tok = tokens[pos];
    if (!tok) return null;
    if (tok.kind === "num") {
      pos += 1;
      const num = Number(tok.value);
      return Number.isFinite(num) ? { kind: "num", value: num } : null;
    }
    if (tok.kind === "id") {
      pos += 1;
      return resolveIdentifier(tok.value, depth + 1);
    }
    if (tok.kind === "paren" && tok.value === "(") {
      pos += 1;
      const inner = parseExpression();
      if (!inner || tokens[pos]?.kind !== "paren" || tokens[pos]?.value !== ")") {
        return null;
      }
      pos += 1;
      return inner;
    }
    return null;
  }

  const root = parseExpression();
  return root && pos === tokens.length ? root : null;
}

function evaluateArithmeticAstRaw(ast: ArithAst, args: readonly number[]): number | null {
  switch (ast.kind) {
    case "num":
      return ast.value;
    case "param":
      return args[ast.index] ?? null;
    case "unary": {
      const val = evaluateArithmeticAstRaw(ast.arg, args);
      if (val === null) return null;
      return ast.op === "-" ? -val : +val;
    }
    case "bin": {
      const left = evaluateArithmeticAstRaw(ast.left, args);
      const right = evaluateArithmeticAstRaw(ast.right, args);
      if (left === null || right === null) return null;
      if (ast.op === "/" && right === 0) return null;
      return ast.op === "+"
        ? left + right
        : ast.op === "-"
          ? left - right
          : ast.op === "*"
            ? left * right
            : left / right;
    }
  }
}

function evaluateArithmeticAst(ast: ArithAst, args: readonly number[]): number | null {
  const evaluated = evaluateArithmeticAstRaw(ast, args);
  return evaluated !== null && Number.isFinite(evaluated) ? evaluated : null;
}

function stripEarlyThrowIfGuards(body: string): string {
  // Remove top-level `if (<balanced>) { throw ... }` or `if (<balanced>) throw ...;` guards safely
  // even when guard conditions contain nested calls like `!Number.isFinite(price)`.
  let out = "";
  let i = 0;

  while (i < body.length) {
    const prevCh = i > 0 ? body[i - 1]! : " ";
    if (
      body.startsWith("if", i) &&
      !/[A-Za-z0-9_$]/.test(prevCh) &&
      /[\s(]/.test(body[i + 2] ?? "")
    ) {
      let cursor = i + 2;
      while (cursor < body.length && /\s/.test(body[cursor]!)) {
        cursor += 1;
      }
      if (body[cursor] === "(") {
        let parenDepth = 0;
        while (cursor < body.length) {
          const ch = body[cursor]!;
          if (ch === "(") parenDepth += 1;
          else if (ch === ")") {
            parenDepth -= 1;
            if (parenDepth === 0) {
              cursor += 1;
              break;
            }
          }
          cursor += 1;
        }
        while (cursor < body.length && /\s/.test(body[cursor]!)) {
          cursor += 1;
        }
        if (body[cursor] === "{") {
          const blockStart = cursor + 1;
          let braceDepth = 0;
          let blockEnd = -1;
          while (cursor < body.length) {
            const ch = body[cursor]!;
            if (ch === "{") braceDepth += 1;
            else if (ch === "}") {
              braceDepth -= 1;
              if (braceDepth === 0) {
                blockEnd = cursor;
                cursor += 1;
                break;
              }
            }
            cursor += 1;
          }
          if (blockEnd >= blockStart) {
            const inner = body.slice(blockStart, blockEnd).trim();
            if (/^throw\b/.test(inner) && !/\breturn\b/.test(inner)) {
              i = cursor;
              continue;
            }
          }
        } else if (body.startsWith("throw", cursor)) {
          const semiIdx = body.indexOf(";", cursor);
          if (semiIdx >= 0) {
            i = semiIdx + 1;
            continue;
          }
        }
      }
    }

    out += body[i]!;
    i += 1;
  }

  return out;
}

function compileSupportedFunctionEvaluator(
  fn: AnalyzedFunctionSpec,
): ((args: readonly number[]) => number | null) | null {
  const code = stripCommentsAndStringsForMatch(fn.bodyText);
  // Strip outer function body braces if present
  const trimmed = code.trim();
  const innerBody =
    trimmed.startsWith("{") && trimmed.endsWith("}") ? trimmed.slice(1, -1) : trimmed;

  // Strip balanced early `if (...) { throw ... }` validation guards before scanning return formula
  const withoutThrowGuards = stripEarlyThrowIfGuards(innerBody);
  if (/\b(?:if|else|for|while|switch|try|catch)\b/.test(withoutThrowGuards)) {
    return null;
  }

  const paramIndexByName = new Map(fn.params.map((p, idx) => [p.name, idx]));
  const localConstExprs = new Map<string, string>();
  const constRe = /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*([^;]+);/g;
  let constMatch: RegExpExecArray | null;
  while ((constMatch = constRe.exec(withoutThrowGuards)) !== null) {
    if (localConstExprs.has(constMatch[1]!)) {
      return null;
    }
    localConstExprs.set(constMatch[1]!, constMatch[2]!.trim());
  }

  // Extract pure return expression, unwrapping zero-canonicalization ternaries cleanly
  const returnMatches = Array.from(withoutThrowGuards.matchAll(/\breturn\s+([^;]+);/g));
  if (returnMatches.length !== 1) {
    return null;
  }

  let returnExpr = returnMatches[0]![1]!.trim();
  let normalizesZero = fn.normalizesNegativeZero;
  const zeroTernaryVar = /^([A-Za-z_$][A-Za-z0-9_$]*)\s*===\s*-?\s*0\s*\?\s*0\s*:\s*\1$/.exec(
    returnExpr,
  );
  const negZeroIsTernary =
    /^Object\.is\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*,\s*-\s*0\s*\)\s*\?\s*0\s*:\s*\1$/.exec(
      returnExpr,
    );
  if (zeroTernaryVar?.[1]) {
    returnExpr = zeroTernaryVar[1];
    normalizesZero = true;
  } else if (negZeroIsTernary?.[1]) {
    returnExpr = negZeroIsTernary[1];
    normalizesZero = true;
  }

  const resolveIdentifier = (id: string, depth: number): ArithAst | null => {
    const paramIdx = paramIndexByName.get(id);
    if (paramIdx !== undefined) {
      return { kind: "param", index: paramIdx };
    }
    if (Object.prototype.hasOwnProperty.call(KNOWN_NUMERIC_CONSTANTS, id)) {
      return { kind: "num", value: KNOWN_NUMERIC_CONSTANTS[id]! };
    }
    const localRaw = localConstExprs.get(id);
    if (!localRaw) {
      return null;
    }
    const localTokens = tokenizeArithmeticExpression(localRaw);
    if (!localTokens) {
      return null;
    }
    return parseArithmeticAst(localTokens, resolveIdentifier, depth);
  };

  const retTokens = tokenizeArithmeticExpression(returnExpr);
  if (!retTokens) {
    return null;
  }
  const ast = parseArithmeticAst(retTokens, resolveIdentifier, 0);
  if (!ast) {
    return null;
  }

  return (args: readonly number[]) => {
    const evaluated = evaluateArithmeticAstRaw(ast, args);
    if (evaluated === null) return null;
    return normalizesZero && evaluated === 0 ? 0 : evaluated;
  };
}

function isCallWithinDeclaredDomain(
  fn: AnalyzedFunctionSpec,
  numericArgs: readonly number[],
): boolean {
  for (const idx of fn.nonNegativeParamIndices) {
    if ((numericArgs[idx] ?? -1) < 0) {
      return false;
    }
  }
  for (const bounded of fn.upperBoundedParams) {
    if ((numericArgs[bounded.index] ?? Number.POSITIVE_INFINITY) > bounded.upperBound) {
      return false;
    }
  }
  return true;
}

export interface NumericAssertionMismatch {
  filePath: string;
  lineNumber: number;
  functionName: string;
  argsText: string;
  matcher: "toBeCloseTo" | "toBe" | "toEqual" | "toStrictEqual";
  expectedValue: number;
  actualValue: number;
  precisionDigits?: number;
  tolerance: number;
  difference: number;
  evidence: string;
}

function formatReadableNumber(num: number): string {
  if (!Number.isFinite(num)) return String(num);
  if (Object.is(num, -0)) return "-0";
  if (Object.is(num, 0)) return "0";
  return Number(num.toPrecision(12)).toString();
}

function scanScopedAssertionsForCall(
  call: AnalyzedCall,
  testFilesByPath: Map<string, ReconstructedCodeFile>,
): Array<{
  matcher: "toBeCloseTo" | "toBe" | "toEqual" | "toStrictEqual";
  expected: number;
  precisionDigits?: number;
  lineNumber: number;
  evidence: string;
}> {
  const file = testFilesByPath.get(call.filePath.toLowerCase());
  if (!file) {
    return [];
  }
  const normalizedContent = file.content.replace(/\r\n/g, "\n");
  const lines = normalizedContent.split("\n");
  const results: Array<{
    matcher: "toBeCloseTo" | "toBe" | "toEqual" | "toStrictEqual";
    expected: number;
    precisionDigits?: number;
    lineNumber: number;
    evidence: string;
  }> = [];

  // 1. Direct inline `expect(<fn>(...)).toBeCloseTo(...)` / `.toBe(...)`
  const beforeCall = normalizedContent.slice(
    Math.max(0, call.callStartOffset - 24),
    call.callStartOffset,
  );
  if (/\bexpect\s*\(\s*$/.test(beforeCall)) {
    const afterCall = normalizedContent.slice(call.callEndOffset, call.callEndOffset + 120);
    const directMatcher =
      /^\s*\)\s*(?:\.resolves)?\s*\.\s*(toBeCloseTo|toBe|toEqual|toStrictEqual)\s*\(([^)]+)\)/.exec(
        afterCall,
      );
    const negated = /^\s*\)\s*\.not\s*\./.test(afterCall);
    if (directMatcher && !negated) {
      const matcher = directMatcher[1]! as "toBeCloseTo" | "toBe" | "toEqual" | "toStrictEqual";
      const matcherArgs = splitTopLevelArguments(directMatcher[2]!);
      const expected = parseNumericLiteral(matcherArgs[0]);
      if (expected !== null) {
        const digits =
          matcher === "toBeCloseTo"
            ? matcherArgs[1] !== undefined
              ? parseNumericLiteral(matcherArgs[1])
              : 2
            : undefined;
        if (matcher !== "toBeCloseTo" || digits !== null) {
          results.push({
            matcher,
            expected,
            ...(typeof digits === "number" ? { precisionDigits: digits } : {}),
            lineNumber: call.lineNumber,
            evidence: call.callLine.trim().slice(0, 300),
          });
        }
      }
    }
  } else if (/\bexpect\s*\(\s*Object\.is\s*\(\s*$/.test(beforeCall)) {
    const afterCall = normalizedContent.slice(call.callEndOffset, call.callEndOffset + 120);
    const objectIsMatch =
      /^\s*,\s*([^)]+)\)\s*\)\s*\.\s*(toBe|toEqual|toStrictEqual)\s*\(\s*true\s*\)/.exec(afterCall);
    if (objectIsMatch) {
      const expected = parseNumericLiteral(objectIsMatch[1]);
      if (expected !== null) {
        results.push({
          matcher: objectIsMatch[2]! as "toBe" | "toEqual" | "toStrictEqual",
          expected,
          lineNumber: call.lineNumber,
          evidence: call.callLine.trim().slice(0, 300),
        });
      }
    }
  }

  // 2. Variable-bound assertions (`const res = fn(...); expect(res).toBeCloseTo(...)` or `expect(Object.is(res, 0)).toBe(true)`)
  if (call.assignedVar) {
    const startIdx = call.lineNumber; // 0-based index of the line right after the assignment
    const forwardLines: string[] = [];
    const varEsc = escapeRegExp(call.assignedVar);
    for (let i = startIdx; i < Math.min(lines.length, startIdx + 8); i += 1) {
      const lineText = lines[i]!;
      if (
        /\b(?:it|test|describe)\s*\(/.test(lineText) ||
        new RegExp(`\\b(?:const|let|var)\\s+${varEsc}\\b|\\b${varEsc}\\s*=`).test(lineText)
      ) {
        break;
      }
      forwardLines.push(lineText);
      const matchRe = new RegExp(
        `\\bexpect\\s*\\(\\s*${varEsc}\\s*\\)\\s*(?:(\\.not)\\s*)?\\.\\s*(toBeCloseTo|toBe|toEqual|toStrictEqual)\\s*\\(([^)]+)\\)`,
      );
      const m = matchRe.exec(lineText);
      if (m && !m[1]) {
        const matcher = m[2]! as "toBeCloseTo" | "toBe" | "toEqual" | "toStrictEqual";
        const matcherArgs = splitTopLevelArguments(m[3]!);
        const expected = parseNumericLiteral(matcherArgs[0]);
        if (expected === null) continue;
        const digits =
          matcher === "toBeCloseTo"
            ? matcherArgs[1] !== undefined
              ? parseNumericLiteral(matcherArgs[1])
              : 2
            : undefined;
        if (matcher === "toBeCloseTo" && digits === null) continue;
        results.push({
          matcher,
          expected,
          ...(typeof digits === "number" ? { precisionDigits: digits } : {}),
          lineNumber: i + 1,
          evidence: lineText.trim().slice(0, 300),
        });
        continue;
      }
      const objectIsVarRe = new RegExp(
        `\\bexpect\\s*\\(\\s*Object\\.is\\s*\\(\\s*${varEsc}\\s*,\\s*([^)]+)\\)\\s*\\)\\s*\\.\\s*(toBe|toEqual|toStrictEqual)\\s*\\(\\s*true\\s*\\)`,
      );
      const objMatch = objectIsVarRe.exec(lineText);
      if (objMatch) {
        const expected = parseNumericLiteral(objMatch[1]);
        if (expected !== null) {
          results.push({
            matcher: objMatch[2]! as "toBe" | "toEqual" | "toStrictEqual",
            expected,
            lineNumber: i + 1,
            evidence: lineText.trim().slice(0, 300),
          });
        }
      }
    }
  }

  return results;
}

/**
 * Deterministically evaluates pure arithmetic implementations against literal inputs in supported
 * Vitest assertions (`toBeCloseTo`, `toBe`, `toEqual`, `toStrictEqual`) to catch incorrect literals.
 */
export function auditNumericExpectations(
  functions: ReadonlyArray<AnalyzedFunctionSpec>,
  testFiles: ReadonlyArray<ReconstructedCodeFile>,
): NumericAssertionMismatch[] {
  const mismatches: NumericAssertionMismatch[] = [];
  const testFilesByPath = new Map(testFiles.map((f) => [f.path.toLowerCase(), f]));

  for (const fn of functions) {
    const evaluator = compileSupportedFunctionEvaluator(fn);
    if (!evaluator) {
      continue;
    }

    for (const call of fn.callsInTests) {
      if (call.args.length !== fn.params.length) {
        continue;
      }
      if (/\btoThrow\b/.test(call.callLine)) {
        continue;
      }

      const numericArgs: number[] = [];
      let allNumericLiterals = true;
      for (const arg of call.args) {
        const parsed = parseNumericLiteral(arg);
        if (parsed === null) {
          allNumericLiterals = false;
          break;
        }
        numericArgs.push(parsed);
      }
      if (!allNumericLiterals || !isCallWithinDeclaredDomain(fn, numericArgs)) {
        continue;
      }

      const computed = evaluator(numericArgs);
      if (computed === null) {
        continue;
      }

      const assertions = scanScopedAssertionsForCall(call, testFilesByPath);
      for (const assertion of assertions) {
        if (!Number.isFinite(computed)) {
          mismatches.push({
            filePath: call.filePath,
            lineNumber: assertion.lineNumber,
            functionName: fn.name,
            argsText: call.args.join(", "),
            matcher: assertion.matcher,
            expectedValue: assertion.expected,
            actualValue: computed,
            ...(typeof assertion.precisionDigits === "number"
              ? { precisionDigits: assertion.precisionDigits }
              : {}),
            tolerance: 0,
            difference: Number.POSITIVE_INFINITY,
            evidence: assertion.evidence,
          });
          continue;
        }
        if (assertion.matcher === "toBeCloseTo") {
          const digits = assertion.precisionDigits ?? 2;
          const tolerance = Math.pow(10, -digits) / 2;
          const difference = Math.abs(computed - assertion.expected);
          if (difference >= tolerance) {
            mismatches.push({
              filePath: call.filePath,
              lineNumber: assertion.lineNumber,
              functionName: fn.name,
              argsText: call.args.join(", "),
              matcher: assertion.matcher,
              expectedValue: assertion.expected,
              actualValue: computed,
              precisionDigits: digits,
              tolerance,
              difference,
              evidence: assertion.evidence,
            });
          }
        } else {
          const sameZero =
            computed === 0 || assertion.expected === 0
              ? Object.is(computed, assertion.expected)
              : computed === assertion.expected;
          if (!sameZero) {
            mismatches.push({
              filePath: call.filePath,
              lineNumber: assertion.lineNumber,
              functionName: fn.name,
              argsText: call.args.join(", "),
              matcher: assertion.matcher,
              expectedValue: assertion.expected,
              actualValue: computed,
              tolerance: 0,
              difference: Math.abs(computed - assertion.expected),
              evidence: assertion.evidence,
            });
          }
        }
      }
    }
  }

  return mismatches;
}

/**
 * Built-in generic test-coverage rules verifying parameter-by-parameter parity between
 * requirements, TypeScript implementation guards, and actual reconstructed test assertions.
 */
export const CORE_TEST_COVERAGE_PROFILE: CoverageAuditProfile = {
  id: "core-structural-coverage",
  name: "Core Structural Coverage & Claim Parity",
  description:
    "Generic TypeScript rule set auditing finite input guards, negative-zero Object.is checks, numeric boundaries, runtime type guards, floating-point precision tolerance, and Tester claim-vs-diff parity.",
  rules: [
    {
      id: "finite-number-parameter-matrix",
      title: "Incomplete NaN / +Infinity / -Infinity Parameter Coverage",
      category: "correctness",
      severity: "medium",
      appliesTo: (ctx) =>
        ctx.functions.some((f) => f.finiteParamIndices.length > 0) ||
        /\b(?:Number\.isFinite|non-finite|infinity|nan)\b/i.test(ctx.requirementCorpus),
      check: (ctx) => {
        const targetFns = ctx.functions.filter((f) => f.finiteParamIndices.length > 0);
        if (targetFns.length === 0) {
          const missing: string[] = [];
          if (!/\bNaN\b/.test(ctx.testCorpus)) missing.push("NaN");
          if (!/(?:^|[^\w-])\+?Infinity\b|Number\.POSITIVE_INFINITY/.test(ctx.testCorpus)) {
            missing.push("+Infinity");
          }
          if (!/-\s*Infinity\b|Number\.NEGATIVE_INFINITY/.test(ctx.testCorpus)) {
            missing.push("-Infinity");
          }
          if (missing.length === 0) return null;
          return {
            ruleId: "finite-number-parameter-matrix",
            profileId: "core-structural-coverage",
            title: "Incomplete NaN / +Infinity / -Infinity Test Coverage",
            severity: "medium",
            category: "correctness",
            filePath: ctx.primaryTestFile,
            lineNumber: 1,
            description: `Requirements/implementation guard against non-finite inputs, but proposed test diffs are missing: ${missing.join(", ")}.`,
            evidence: firstTestSnippetLine(ctx.testCorpus),
            recommendation: `Add explicit assertions passing ${missing.join(", ")} and asserting the expected error (e.g., TypeError).`,
          };
        }

        const missingDetails: string[] = [];
        let evidenceLine: number | null = null;
        let evidenceSnippet = firstTestSnippetLine(ctx.testCorpus);

        for (const fn of targetFns) {
          for (const idx of fn.finiteParamIndices) {
            const pName = fn.params[idx]?.name ?? `param${idx + 1}`;
            const hasNaN = fn.callsInTests.some((c) => isNaNArg(c.args[idx]));
            const hasPosInf = fn.callsInTests.some((c) => isPosInfinityArg(c.args[idx]));
            const hasNegInf = fn.callsInTests.some((c) => isNegInfinityArg(c.args[idx]));
            if (!hasNaN) missingDetails.push(`NaN for ${pName}`);
            if (!hasPosInf) missingDetails.push(`+Infinity for ${pName}`);
            if (!hasNegInf) missingDetails.push(`-Infinity for ${pName}`);
            const sampleCall = fn.callsInTests.find(
              (c) =>
                isNaNArg(c.args[idx]) ||
                isPosInfinityArg(c.args[idx]) ||
                isNegInfinityArg(c.args[idx]),
            );
            if (sampleCall && evidenceLine === null) {
              evidenceLine = sampleCall.lineNumber;
              evidenceSnippet = sampleCall.statementWindow.slice(0, 400);
            }
          }
        }

        if (missingDetails.length === 0) {
          return null;
        }

        return {
          ruleId: "finite-number-parameter-matrix",
          profileId: "core-structural-coverage",
          title: "Incomplete NaN / +Infinity / -Infinity Parameter Coverage",
          severity: "medium",
          category: "correctness",
          filePath: ctx.primaryTestFile,
          lineNumber: evidenceLine ?? 1,
          description: `Implementation enforces Number.isFinite() on all numeric parameters, but the proposed test files omit: ${missingDetails.join("; ")}.`,
          evidence: evidenceSnippet,
          recommendation: `Add test assertions covering every missing non-finite input (${missingDetails.join(", ")}).`,
        };
      },
    },
    {
      id: "negative-zero-literal-and-object-is",
      title: "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
      category: "correctness",
      severity: "medium",
      appliesTo: (ctx) =>
        ctx.functions.some((f) => f.normalizesNegativeZero) ||
        /\bnegative zero\b|\s-0\b/i.test(ctx.requirementCorpus),
      check: (ctx) => {
        const targetFns = ctx.functions.filter(
          (f) => f.normalizesNegativeZero || f.params.length > 0,
        );
        const primaryFn = targetFns.find((f) => f.normalizesNegativeZero) ?? targetFns[0];

        if (!primaryFn) {
          const hasNegZero = /(?:[(,\s])-\s*0(?:\.0+)?(?=[,)\s;])/.test(ctx.testCorpus);
          const hasObjectIs = /\bObject\.is\s*\(/.test(ctx.testCorpus);
          if (hasNegZero && hasObjectIs) return null;
          return {
            ruleId: "negative-zero-literal-and-object-is",
            profileId: "core-structural-coverage",
            title: "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
            severity: "medium",
            category: "correctness",
            filePath: ctx.primaryTestFile,
            lineNumber: 1,
            description:
              "Negative-zero handling is specified, but tests lack literal -0 inputs verified via Object.is(..., 0).",
            evidence: firstTestSnippetLine(ctx.testCorpus),
            recommendation:
              "Pass literal -0 inputs directly and verify positive-zero (+0) normalization with expect(Object.is(result, 0)).toBe(true).",
          };
        }

        const zeroAcceptingIndices =
          primaryFn.nonNegativeParamIndices.length > 0
            ? primaryFn.nonNegativeParamIndices
            : primaryFn.params.map((_, i) => i);

        const missing: string[] = [];
        let evidenceLine: number | null = null;
        let evidenceSnippet = firstTestSnippetLine(ctx.testCorpus);

        const invertedCall = primaryFn.normalizesNegativeZero
          ? primaryFn.callsInTests.find((c) => hasInvertedNegativeZeroAssertion(c))
          : undefined;
        if (invertedCall) {
          evidenceLine = invertedCall.lineNumber;
          evidenceSnippet = invertedCall.statementWindow.slice(0, 400);
          missing.push(
            `inverted Object.is(..., -0).toBe(true) assertion contradicts positive-zero normalization on ${primaryFn.name}()`,
          );
        }

        const allNegZeroCalls = primaryFn.callsInTests.filter((c) =>
          c.args.some((arg) => isNegativeZeroLiteral(arg)),
        );

        const badTupleCall = primaryFn.callsInTests.find((c) => {
          if (c.tupleLoopVerifiedBothObjectIs === undefined) {
            return false;
          }
          const parsedArgs = c.args.map((arg) => parseNumericLiteral(arg));
          if (parsedArgs.some((v) => v === null)) {
            return true;
          }
          return !isCallWithinDeclaredDomain(primaryFn, parsedArgs as number[]);
        });
        if (badTupleCall) {
          missing.push(
            `tuple loop contains invalid or out-of-domain arguments (${badTupleCall.args.join(", ")}) under Object.is(..., 0) assertions`,
          );
          evidenceLine = badTupleCall.lineNumber;
          evidenceSnippet = badTupleCall.statementWindow.slice(0, 400);
        }

        if (allNegZeroCalls.length === 0) {
          const posZeroCall = primaryFn.callsInTests.find((c) =>
            c.args.some((arg) => isPositiveZeroLiteral(arg)),
          );
          if (posZeroCall) {
            evidenceLine = posZeroCall.lineNumber;
            evidenceSnippet = posZeroCall.statementWindow.slice(0, 400);
          }
          missing.push(`no calls pass literal -0 to ${primaryFn.name}()`);
        } else {
          // Verify each zero-accepting parameter actually receives literal -0 AND Object.is()
          for (const idx of zeroAcceptingIndices) {
            const paramName = primaryFn.params[idx]?.name ?? `param${idx + 1}`;
            const matchingCalls = primaryFn.callsInTests.filter((c) =>
              isNegativeZeroLiteral(c.args[idx]),
            );
            if (matchingCalls.length === 0) {
              missing.push(`literal -0 missing for ${paramName} (param ${idx + 1})`);
              continue;
            }
            const verifiedWithObjectIs = matchingCalls.some((c) => hasObjectIsVerification(c));
            if (!verifiedWithObjectIs) {
              evidenceLine = matchingCalls[0]!.lineNumber;
              evidenceSnippet = matchingCalls[0]!.statementWindow.slice(0, 400);
              missing.push(`literal -0 test for ${paramName} lacks Object.is(..., 0) assertion`);
            }
          }

          // For 2-param functions with upper-bounded 2nd param (e.g. [0, 100]), verify boundary matrix:
          // (-0, >0), (-0, 0), (0, -0), and (-0, upperBound).
          if (
            primaryFn.params.length >= 2 &&
            zeroAcceptingIndices.includes(0) &&
            zeroAcceptingIndices.includes(1)
          ) {
            const boundedSecond = primaryFn.upperBoundedParams.find((u) => u.index === 1);
            const hasNegZeroAndPositive = primaryFn.callsInTests.some(
              (c) =>
                isNegativeZeroLiteral(c.args[0]) &&
                isPositiveNumericLiteral(c.args[1]) &&
                hasObjectIsVerification(c),
            );
            const hasNegZeroAndZero = primaryFn.callsInTests.some(
              (c) =>
                isNegativeZeroLiteral(c.args[0]) &&
                isPositiveZeroLiteral(c.args[1]) &&
                hasObjectIsVerification(c),
            );
            const hasZeroAndNegZero = primaryFn.callsInTests.some(
              (c) =>
                isPositiveZeroLiteral(c.args[0]) &&
                isNegativeZeroLiteral(c.args[1]) &&
                hasObjectIsVerification(c),
            );

            if (!hasNegZeroAndPositive) missing.push(`${primaryFn.name}(-0, >0) with Object.is`);
            if (!hasNegZeroAndZero) missing.push(`${primaryFn.name}(-0, 0) with Object.is`);
            if (!hasZeroAndNegZero) missing.push(`${primaryFn.name}(0, -0) with Object.is`);
            if (boundedSecond) {
              const hasNegZeroAndUpper = primaryFn.callsInTests.some(
                (c) =>
                  isNegativeZeroLiteral(c.args[0]) &&
                  parseNumericLiteral(c.args[1]) === boundedSecond.upperBound &&
                  hasObjectIsVerification(c),
              );
              if (!hasNegZeroAndUpper) {
                missing.push(`${primaryFn.name}(-0, ${boundedSecond.upperBound}) with Object.is`);
              }
            }

            if (evidenceLine === null && allNegZeroCalls[0]) {
              evidenceLine = allNegZeroCalls[0].lineNumber;
              evidenceSnippet = allNegZeroCalls[0].statementWindow.slice(0, 400);
            }
          }
        }

        if (missing.length === 0) {
          return null;
        }

        return {
          ruleId: "negative-zero-literal-and-object-is",
          profileId: "core-structural-coverage",
          title: "Missing Literal Negative-Zero (-0) Input Assertions with Object.is()",
          severity: "medium",
          category: "correctness",
          filePath: ctx.primaryTestFile,
          lineNumber: evidenceLine ?? 1,
          description: `Implementation/requirements specify negative-zero normalization, but proposed tests are incomplete: ${missing.join("; ")}.`,
          evidence: evidenceSnippet,
          recommendation:
            "Test literal -0 across every zero-accepting parameter and boundary combination and verify +0 results strictly with expect(Object.is(result, 0)).toBe(true).",
        };
      },
    },
    {
      id: "numeric-range-and-zero-boundaries",
      title: "Missing Zero or Inclusive Numeric Boundary Tests",
      category: "correctness",
      severity: "medium",
      appliesTo: (ctx) =>
        ctx.functions.some(
          (f) => f.nonNegativeParamIndices.length > 0 || f.upperBoundedParams.length > 0,
        ),
      check: (ctx) => {
        const missing: string[] = [];
        for (const fn of ctx.functions) {
          for (const idx of fn.nonNegativeParamIndices) {
            const pName = fn.params[idx]?.name ?? `param${idx + 1}`;
            const hasZero = fn.callsInTests.some((c) => isPositiveZeroLiteral(c.args[idx]));
            const hasNegative = fn.callsInTests.some((c) => isNegativeNumericLiteral(c.args[idx]));
            if (!hasZero) missing.push(`zero input (0) for ${pName}`);
            if (!hasNegative) missing.push(`negative input (< 0) for ${pName}`);
          }
          for (const bounded of fn.upperBoundedParams) {
            const hasUpper = fn.callsInTests.some(
              (c) => parseNumericLiteral(c.args[bounded.index]) === bounded.upperBound,
            );
            const hasAboveUpper = fn.callsInTests.some((c) => {
              const val = parseNumericLiteral(c.args[bounded.index]);
              return val !== null && val > bounded.upperBound;
            });
            if (!hasUpper) {
              missing.push(`inclusive upper bound (${bounded.upperBound}) for ${bounded.name}`);
            }
            if (!hasAboveUpper) {
              missing.push(`out-of-range (> ${bounded.upperBound}) error case for ${bounded.name}`);
            }
          }
        }

        if (missing.length === 0) return null;

        return {
          ruleId: "numeric-range-and-zero-boundaries",
          profileId: "core-structural-coverage",
          title: "Missing Zero or Inclusive Numeric Boundary Tests",
          severity: "medium",
          category: "correctness",
          filePath: ctx.primaryTestFile,
          lineNumber: 1,
          description: `Numeric range guards exist in implementation, but proposed tests omit: ${missing.join("; ")}.`,
          evidence: firstTestSnippetLine(ctx.testCorpus),
          recommendation: `Add test cases for every missing boundary (${missing.join(", ")}).`,
        };
      },
    },
    {
      id: "runtime-invalid-type-guards",
      title: "Missing Runtime Invalid-Type Test Coverage",
      category: "correctness",
      severity: "medium",
      appliesTo: (ctx) => ctx.functions.some((f) => f.typeCheckedParamIndices.length > 0),
      check: (ctx) => {
        const missing: string[] = [];
        for (const fn of ctx.functions) {
          for (const idx of fn.typeCheckedParamIndices) {
            const pName = fn.params[idx]?.name ?? `param${idx + 1}`;
            const hasInvalidType = fn.callsInTests.some((c) =>
              isInvalidRuntimeTypeLiteral(c.args[idx]),
            );
            if (!hasInvalidType) {
              missing.push(`non-number runtime input for ${pName}`);
            }
          }
        }
        if (missing.length === 0) return null;
        return {
          ruleId: "runtime-invalid-type-guards",
          profileId: "core-structural-coverage",
          title: "Missing Runtime Invalid-Type Test Coverage",
          severity: "medium",
          category: "correctness",
          filePath: ctx.primaryTestFile,
          lineNumber: 1,
          description: `Implementation enforces typeof === 'number' guards, but tests omit: ${missing.join("; ")}.`,
          evidence: firstTestSnippetLine(ctx.testCorpus),
          recommendation: `Pass invalid runtime values (e.g., string, null, undefined) for ${missing.join(", ")} and assert TypeError.`,
        };
      },
    },
    {
      id: "floating-point-precision-and-tolerance",
      title: "Missing Floating-Point Precision / Tolerance Test Coverage",
      category: "correctness",
      severity: "medium",
      appliesTo: (ctx) =>
        ctx.functions.some((f) => f.hasUnroundedFractionDivision) ||
        /\b(?:floating[- ]point|precision|tolerance|toBeCloseTo|unrounded)\b/i.test(
          ctx.requirementCorpus,
        ),
      check: (ctx) => {
        const hasToleranceAssertion = /\btoBeCloseTo\s*\(/.test(ctx.testCorpus);
        const fractionalStrictMatch = /\.toBe\s*\(\s*\d+\.\d{2,}\s*\)/.exec(ctx.testCorpus);

        if (fractionalStrictMatch) {
          const line = lineNumberAtOffset(ctx.testCorpus, fractionalStrictMatch.index);
          return {
            ruleId: "floating-point-precision-and-tolerance",
            profileId: "core-structural-coverage",
            title: "Brittle Exact Equality on Fractional Floating-Point Result",
            severity: "medium",
            category: "correctness",
            filePath: ctx.primaryTestFile,
            lineNumber: line,
            description:
              "Proposed test asserts exact decimal equality (.toBe) on unrounded IEEE-754 floating-point arithmetic, risking flaky precision failure.",
            evidence: fractionalStrictMatch[0],
            recommendation:
              "Use approximate tolerance matching such as expect(result).toBeCloseTo(expected, 4) for non-exact IEEE-754 floating-point results.",
          };
        }

        if (!hasToleranceAssertion) {
          return {
            ruleId: "floating-point-precision-and-tolerance",
            profileId: "core-structural-coverage",
            title: "Missing Floating-Point Precision Tolerance Test",
            severity: "medium",
            category: "correctness",
            filePath: ctx.primaryTestFile,
            lineNumber: 1,
            description:
              "Implementation performs unrounded fractional arithmetic (/ 100) or requires floating-point precision handling, but no test exercises fractional decimal inputs with tolerance assertions such as toBeCloseTo().",
            evidence: firstTestSnippetLine(ctx.testCorpus),
            recommendation:
              "Add a fractional floating-point test case (e.g., 33.33% or 19.99 * 0.85) asserting precision within tolerance via expect(result).toBeCloseTo(expected, 4).",
          };
        }

        return null;
      },
    },
    {
      id: "test-regression-preservation",
      title: "Revised Test File Silently Removed Existing Tests or Coverage",
      category: "correctness",
      severity: "high",
      appliesTo: (ctx) => Boolean(ctx.testerOutput && ctx.developerTestFiles.length > 0),
      check: (ctx) => {
        for (const devTest of ctx.developerTestFiles) {
          const finalTest = ctx.testFiles.find(
            (f) => f.path.toLowerCase() === devTest.path.toLowerCase(),
          );
          if (!finalTest) {
            return {
              ruleId: "test-regression-preservation",
              profileId: "core-structural-coverage",
              title: "Revised Test File Silently Removed Existing Tests or Coverage",
              severity: "high",
              category: "correctness",
              filePath: devTest.path,
              lineNumber: 1,
              description: `Tester output removed or omitted Developer test file "${devTest.path}".`,
              evidence: firstTestSnippetLine(devTest.content),
              recommendation: `Retain "${devTest.path}" and preserve all existing valid tests.`,
            };
          }
          const regression = detectSilentTestRegression(devTest.content, finalTest.content);
          if (regression.hasRegression) {
            return {
              ruleId: "test-regression-preservation",
              profileId: "core-structural-coverage",
              title: "Revised Test File Silently Removed Existing Tests or Coverage",
              severity: "high",
              category: "correctness",
              filePath: finalTest.path,
              lineNumber: 1,
              description: regression.reasons.join(" "),
              evidence: firstTestSnippetLine(finalTest.content),
              recommendation:
                "Preserve all existing valid test blocks and assertions when adding or fixing test cases.",
            };
          }
        }
        return null;
      },
    },
    {
      id: "numeric-arithmetic-expectation-accuracy",
      title: "Incorrect Numerical Expected Value in Test Assertion",
      category: "correctness",
      severity: "high",
      appliesTo: (ctx) => ctx.functions.length > 0 && ctx.testFiles.length > 0,
      check: (ctx) => {
        const mismatches = auditNumericExpectations(ctx.functions, ctx.testFiles);
        if (mismatches.length === 0) {
          return null;
        }
        const primary = mismatches[0]!;
        const details = mismatches
          .map((m) =>
            m.matcher === "toBeCloseTo"
              ? `${m.filePath}:${m.lineNumber} expects ${m.functionName}(${m.argsText}) to equal ${m.expectedValue} via toBeCloseTo(..., ${m.precisionDigits ?? 2}) (tolerance ${m.tolerance}), but evaluating the implementation yields ${formatReadableNumber(m.actualValue)} (diff ${formatReadableNumber(m.difference)}).`
              : `${m.filePath}:${m.lineNumber} expects ${m.functionName}(${m.argsText}) to equal ${formatReadableNumber(m.expectedValue)} via ${m.matcher}(), but evaluating the implementation yields ${formatReadableNumber(m.actualValue)}.`,
          )
          .join(" ");
        return {
          ruleId: "numeric-arithmetic-expectation-accuracy",
          profileId: "core-structural-coverage",
          title: "Incorrect Numerical Expected Value in Test Assertion",
          severity: "high",
          category: "correctness",
          filePath: primary.filePath,
          lineNumber: primary.lineNumber,
          description: details,
          evidence: primary.evidence,
          recommendation: `Replace incorrect expected literal ${formatReadableNumber(primary.expectedValue)} with the mathematically computed result ${formatReadableNumber(primary.actualValue)}.`,
        };
      },
    },
    {
      id: "requirements-traceability-rounding",
      title: "Implementation Violates Requirements Traceability (Unauthorized Rounding)",
      category: "correctness",
      severity: "high",
      appliesTo: (ctx) =>
        detectUnauthorizedRoundingInDeveloperOutput({
          userPrompt: ctx.userPrompt,
          plan: ctx.plan,
          developerOutput: ctx.developerOutput,
        }).hasViolation,
      check: (ctx) => {
        const violation = detectUnauthorizedRoundingInDeveloperOutput({
          userPrompt: ctx.userPrompt,
          plan: ctx.plan,
          developerOutput: ctx.developerOutput,
        });
        if (!violation.hasViolation) return null;
        return {
          ruleId: "requirements-traceability-rounding",
          profileId: "core-structural-coverage",
          title: "Implementation Violates Requirements Traceability (Unauthorized Rounding)",
          severity: "high",
          category: "correctness",
          filePath: ctx.primaryTargetFile,
          lineNumber: 1,
          description: violation.reason ?? "Unrequested rounding violates requirements precedence.",
          evidence: violation.evidence ?? firstTestSnippetLine(ctx.implementationCorpus),
          recommendation:
            "Follow user and Planner requirements over unrequested Architect recommendations; remove arbitrary rounding.",
        };
      },
    },
    {
      id: "overflow-safe-scaling-and-large-finite-coverage",
      title: "Intermediate Multiplication Overflow or Missing Large Finite Regression Tests",
      category: "correctness",
      severity: "high",
      appliesTo: (ctx) =>
        /\b(?:Number\.MAX_VALUE|1e308)\b|overflow.*(?:multiplication|division)|divide\s+before\s+multiply|\*\s*\([^)]+\/\s*100\)/i.test(
          ctx.requirementCorpus,
        ),
      check: (ctx) => {
        const preDivOverflowMatch =
          /\(\s*[A-Za-z_$][A-Za-z0-9_$]*\s*\*\s*[A-Za-z_$][A-Za-z0-9_$]*\s*\)\s*\/\s*100\b/.exec(
            ctx.implementationCorpus,
          );
        const safePostDivPattern = /\*\s*\(\s*[A-Za-z_$][A-Za-z0-9_$]*\s*\/\s*100\s*\)/.test(
          ctx.implementationCorpus,
        );

        if (preDivOverflowMatch && !safePostDivPattern) {
          return {
            ruleId: "overflow-safe-scaling-and-large-finite-coverage",
            profileId: "core-structural-coverage",
            title: "Intermediate Multiplication Overflow Risk in Percentage Formula",
            severity: "high",
            category: "correctness",
            filePath: ctx.primaryTargetFile,
            lineNumber: 1,
            description:
              "Implementation multiplies large finite inputs before dividing by 100 (`(a * b) / 100`), causing valid finite inputs near `1e308` or `Number.MAX_VALUE` to overflow to `Infinity` mid-expression.",
            evidence: preDivOverflowMatch[0],
            recommendation:
              "Compute `price - price * (discountPercent / 100)` so division scales `discountPercent` into `[0, 1]` before multiplying.",
          };
        }

        const missingLargeTests: string[] = [];
        if (/\b1e308\b/i.test(ctx.requirementCorpus) && !/\b1e\+?308\b/i.test(ctx.testCorpus)) {
          missingLargeTests.push("1e308 large finite input assertion");
        }
        if (
          /\bNumber\.MAX_VALUE\b/.test(ctx.requirementCorpus) &&
          !/\bNumber\.MAX_VALUE\b/.test(ctx.testCorpus)
        ) {
          missingLargeTests.push("Number.MAX_VALUE large finite assertions");
        }
        if (
          /\bNumber\.MAX_VALUE\b/.test(ctx.requirementCorpus) &&
          /\b100\b/.test(ctx.requirementCorpus)
        ) {
          const hasMaxHundredZero = ctx.functions.some((fn) =>
            fn.callsInTests.some(
              (c) =>
                c.args[0]?.trim() === "Number.MAX_VALUE" && parseNumericLiteral(c.args[1]) === 100,
            ),
          );
          if (!hasMaxHundredZero) {
            missingLargeTests.push("calculateDiscount(Number.MAX_VALUE, 100) positive-zero test");
          }
        }
        if (
          /\bremain\s+finite\b|\bNumber\.isFinite\b/i.test(ctx.requirementCorpus) &&
          !/\bNumber\.isFinite\b|\btoBeFinite\b/.test(ctx.testCorpus)
        ) {
          missingLargeTests.push("Number.isFinite(...) finite-output check on large values");
        }

        if (missingLargeTests.length > 0) {
          return {
            ruleId: "overflow-safe-scaling-and-large-finite-coverage",
            profileId: "core-structural-coverage",
            title: "Missing Large Finite & Overflow-Safety Regression Tests",
            severity: "medium",
            category: "correctness",
            filePath: ctx.primaryTestFile,
            lineNumber: 1,
            description: `Overflow-safe arithmetic requirements omit required large finite test cases: ${missingLargeTests.join("; ")}.`,
            evidence: firstTestSnippetLine(ctx.testCorpus),
            recommendation:
              "Add regression assertions for (1e308, 50) -> 5e307, (Number.MAX_VALUE, 50) -> Number.MAX_VALUE / 2, (Number.MAX_VALUE, 100) -> +0, and explicit Number.isFinite(...) checks.",
          };
        }

        return null;
      },
    },
    {
      id: "non-standard-number-method-or-conditional-object-is",
      title: "Non-Standard NumberConstructor API or Conditional Object.is Fallback in Tests",
      category: "correctness",
      severity: "high",
      appliesTo: (ctx) => ctx.testFiles.length > 0,
      check: (ctx) => {
        for (const file of ctx.testFiles) {
          const codeOnly = stripCommentsAndStringsForMatch(file.content);
          const numberMemberRe = /\bNumber\.([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
          let memberMatch: RegExpExecArray | null;
          while ((memberMatch = numberMemberRe.exec(codeOnly)) !== null) {
            const member = memberMatch[1]!;
            if (!STANDARD_NUMBER_STATIC_MEMBERS.has(member)) {
              const lineNumber = lineNumberAtOffset(file.content, memberMatch.index);
              const lineText = (
                file.content.replace(/\r\n/g, "\n").split("\n")[lineNumber - 1] ?? ""
              ).trim();
              return {
                ruleId: "non-standard-number-method-or-conditional-object-is",
                profileId: "core-structural-coverage",
                title:
                  "Non-Standard NumberConstructor API or Conditional Object.is Fallback in Tests",
                severity: "high",
                category: "correctness",
                filePath: file.path,
                lineNumber,
                description: `Test uses non-standard NumberConstructor member "Number.${member}", which fails TypeScript type checking.`,
                evidence: lineText.slice(0, 300),
                recommendation:
                  "Remove non-standard NumberConstructor methods such as Number.isEqual and assert strictly via expect(Object.is(value, 0)).toBe(true) and expect(Object.is(value, -0)).toBe(false).",
              };
            }
          }

          const conditionalFallbackMatch =
            /(?:\?[^;\n]*\bObject\.is\b|\bObject\.is\b[^;\n]*\?)/.exec(codeOnly);
          if (conditionalFallbackMatch) {
            const lineNumber = lineNumberAtOffset(file.content, conditionalFallbackMatch.index);
            const lineText = (
              file.content.replace(/\r\n/g, "\n").split("\n")[lineNumber - 1] ?? ""
            ).trim();
            return {
              ruleId: "non-standard-number-method-or-conditional-object-is",
              profileId: "core-structural-coverage",
              title:
                "Non-Standard NumberConstructor API or Conditional Object.is Fallback in Tests",
              severity: "medium",
              category: "correctness",
              filePath: file.path,
              lineNumber,
              description:
                "Test wraps Object.is zero verification inside a conditional ternary fallback expression.",
              evidence: lineText.slice(0, 300),
              recommendation:
                "Assert directly without conditional fallbacks using expect(Object.is(value, 0)).toBe(true) and expect(Object.is(value, -0)).toBe(false).",
            };
          }
        }
        return null;
      },
    },
  ],
};

function findUnbackedTesterClaims(
  testerOutput: TesterOutput | undefined,
  ctx: CoverageRuleContext,
  gapRuleIds: Set<string>,
): string[] {
  if (!testerOutput) return [];
  const claimTexts = [
    testerOutput.testSummary,
    ...testerOutput.edgeCases,
    ...testerOutput.testCases.map((tc) => `${tc.name}: ${tc.description}`),
  ].join("\n");

  const unbacked: string[] = [];
  if (
    (/\bnegative[- ]zero\b|(?<![A-Za-z0-9_])-0\b/i.test(claimTexts) ||
      /\bObject\.is\b/.test(claimTexts)) &&
    gapRuleIds.has("negative-zero-literal-and-object-is")
  ) {
    unbacked.push(
      "Tester claimed complete negative-zero (-0) / Object.is() coverage missing from the reconstructed diff",
    );
  }
  if (
    /\b(?:Infinity|NaN|non-finite)\b/i.test(claimTexts) &&
    gapRuleIds.has("finite-number-parameter-matrix")
  ) {
    unbacked.push(
      "Tester claimed NaN/+Infinity/-Infinity coverage across inputs that is incomplete in the reconstructed diff",
    );
  }
  if (
    /\b(?:floating[- ]point|precision|toBeCloseTo|tolerance)\b/i.test(claimTexts) &&
    gapRuleIds.has("floating-point-precision-and-tolerance")
  ) {
    unbacked.push(
      "Tester claimed floating-point precision coverage missing from the reconstructed diff",
    );
  }
  if (
    /\b(?:0%|100%|negative price|out-of-range|boundary)\b/i.test(claimTexts) &&
    gapRuleIds.has("numeric-range-and-zero-boundaries")
  ) {
    unbacked.push("Tester claimed boundary coverage that is incomplete in the reconstructed diff");
  }
  if (
    /\b(?:non-numeric|invalid type|string|null|undefined|runtime type)\b/i.test(claimTexts) &&
    gapRuleIds.has("runtime-invalid-type-guards")
  ) {
    unbacked.push(
      "Tester claimed invalid runtime-type coverage missing from the reconstructed diff",
    );
  }

  return unbacked;
}

/**
 * Factory allowing callers or workspace policies to define declarative, configurable domain
 * coverage profiles without modifying agent orchestration internals.
 */
export function createDomainCoverageProfile(params: {
  id: string;
  name: string;
  description: string;
  rules: ReadonlyArray<DomainRuleSpec>;
}): CoverageAuditProfile {
  return {
    id: params.id,
    name: params.name,
    description: params.description,
    rules: params.rules.map((spec) => ({
      id: spec.id,
      title: spec.title,
      category: spec.category,
      severity: spec.severity,
      appliesTo: (ctx) => {
        const keywordHit =
          spec.requirementKeywords?.some((kw) =>
            ctx.requirementCorpus.toLowerCase().includes(kw.toLowerCase()),
          ) ?? false;
        const implHit =
          spec.implementationPatterns?.some((re) => re.test(ctx.implementationCorpus)) ?? false;
        return keywordHit || implHit;
      },
      check: (ctx) => {
        const missingLabels = spec.requiredPatterns
          .filter((req) => !req.regex.test(ctx.testCorpus))
          .map((req) => req.label);
        if (missingLabels.length === 0) {
          return null;
        }
        return {
          ruleId: spec.id,
          profileId: params.id,
          title: spec.title,
          severity: spec.severity,
          category: spec.category,
          filePath: ctx.primaryTestFile,
          lineNumber: 1,
          description: `Configurable coverage profile "${params.name}" detected missing assertions for: ${missingLabels.join("; ")}.`,
          evidence: firstTestSnippetLine(ctx.testCorpus),
          recommendation: spec.recommendation,
        };
      },
    })),
  };
}

/**
 * Configurable domain profile covering the complete numerical boundary matrix without hardcoding
 * rules inside CoordinatorAgent orchestration.
 */
export const NUMERIC_BOUNDARY_COVERAGE_PROFILE = createDomainCoverageProfile({
  id: "configurable-numeric-boundary-matrix",
  name: "Configurable Numerical Validation Matrix",
  description:
    "Configurable assertion profile for finite numeric functions checking both parameters across NaN, +/-Infinity, literal -0 combos with Object.is(), bounds, invalid runtime types, and floating-point tolerance.",
  rules: [
    {
      id: "numeric-matrix-negative-zero-permutations",
      title: "Incomplete Negative-Zero Input Combination Matrix",
      severity: "medium",
      category: "correctness",
      requirementKeywords: ["negative zero", "-0", "discount"],
      implementationPatterns: [/===\s*0\s*\?\s*0\s*:/, /Object\.is\([^)]*,\s*-0\)/],
      requiredPatterns: [
        { label: "literal (-0, 50) check", regex: /\(\s*-\s*0(?:\.0+)?\s*,\s*50\s*\)/ },
        { label: "literal (-0, 0) check", regex: /\(\s*-\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\)/ },
        { label: "literal (0, -0) check", regex: /\(\s*0(?:\.0+)?\s*,\s*-\s*0(?:\.0+)?\s*\)/ },
        { label: "literal (-0, 100) check", regex: /\(\s*-\s*0(?:\.0+)?\s*,\s*100\s*\)/ },
        { label: "Object.is(..., 0) assertion", regex: /\bObject\.is\s*\(/ },
      ],
      recommendation:
        "Include explicit Object.is() assertions for (-0, 50), (-0, 0), (0, -0), and (-0, 100).",
    },
  ],
});

/**
 * Deterministically reconstructs all proposed files (Developer patches overlaid with Tester
 * incremental diffs) and audits requirement-to-test coverage independently of LLM prose claims.
 */
export function auditProposedTestCoverage(
  params: {
    userPrompt: string;
    plan: PlannerOutput;
    sourceFiles: ReadonlyArray<Pick<SourceContextFile, "path" | "content">>;
    developerOutput: DeveloperOutput;
    testerOutput?: TesterOutput;
  },
  options?: {
    profiles?: ReadonlyArray<CoverageAuditProfile>;
  },
): CoverageAuditResult {
  const profiles =
    options?.profiles && options.profiles.length > 0
      ? options.profiles
      : [CORE_TEST_COVERAGE_PROFILE];

  const baseFiles = new Map<string, ReconstructedCodeFile>();
  for (const file of params.sourceFiles) {
    const check = validateSafeRepoRelativePath(file.path);
    if (check.ok) {
      baseFiles.set(check.normalizedPath.toLowerCase(), {
        path: check.normalizedPath,
        content: file.content,
        origin: "source",
      });
    }
  }

  const postDevFiles = applyOverlayPatches(baseFiles, params.developerOutput.patches, "developer");

  const testerPatches = (params.testerOutput?.proposedTestFiles ?? []).map((file) => {
    const key = file.filePath.trim().toLowerCase();
    const rawDiff = file.unifiedDiff ?? "";
    const isCreate =
      file.operation === "create" ||
      !postDevFiles.has(key) ||
      (rawDiff.length > 0 && /^---\s+\/dev\/null$/m.test(rawDiff.replace(/\r\n/g, "\n")));
    return {
      filePath: file.filePath,
      operation: (isCreate ? "create" : "update") as "create" | "update",
      fileContent: file.fileContent,
      unifiedDiff: file.unifiedDiff,
    };
  });

  const postTesterFiles =
    testerPatches.length > 0
      ? applyOverlayPatches(postDevFiles, testerPatches, "tester")
      : postDevFiles;

  const allFiles = Array.from(postTesterFiles.values());
  const implementationFiles = allFiles.filter((f) => !isTestFilePath(f.path));
  const developerTestFiles = Array.from(postDevFiles.values()).filter((f) =>
    isTestFilePath(f.path),
  );
  const testFiles = allFiles.filter((f) => isTestFilePath(f.path));

  const requirementCorpus = [
    params.userPrompt,
    params.plan.objective,
    ...params.plan.requirements,
    ...params.plan.subtasks.map((s) => `${s.title} ${s.description}`),
  ].join("\n");

  const implementationCorpus = implementationFiles.map((f) => f.content).join("\n");
  const testCorpus = testFiles.map((f) => f.content).join("\n");
  const primaryTargetFile =
    implementationFiles[0]?.path ?? params.developerOutput.affectedFiles[0] ?? "src/index.ts";
  const primaryTestFile =
    testFiles[0]?.path ??
    params.testerOutput?.proposedTestFiles[0]?.filePath ??
    params.testerOutput?.verifiedUnchangedFiles?.[0]?.filePath ??
    params.developerOutput.patches.find((p) => isTestFilePath(p.filePath))?.filePath ??
    primaryTargetFile;

  const functions = analyzeFunctionsInImplementations(implementationFiles, testFiles);

  const ctx: CoverageRuleContext = {
    userPrompt: params.userPrompt,
    plan: params.plan,
    sourceFiles: params.sourceFiles,
    developerOutput: params.developerOutput,
    testerOutput: params.testerOutput,
    reconstructedFiles: postTesterFiles,
    implementationFiles,
    developerTestFiles,
    testFiles,
    requirementCorpus,
    implementationCorpus,
    testCorpus,
    primaryTargetFile,
    primaryTestFile,
    functions,
  };

  const gaps: CoverageGap[] = [];
  for (const profile of profiles) {
    for (const rule of profile.rules) {
      if (!rule.appliesTo(ctx)) {
        continue;
      }
      const gap = rule.check(ctx);
      if (gap) {
        gaps.push(gap);
      }
    }
  }

  const gapRuleIds = new Set(gaps.map((g) => g.ruleId));
  const unbackedTesterClaims = findUnbackedTesterClaims(params.testerOutput, ctx, gapRuleIds);

  if (unbackedTesterClaims.length > 0) {
    gaps.push({
      ruleId: "tester-claim-vs-diff-parity",
      profileId: "core-structural-coverage",
      title: "Tester Claim Not Backed by Proposed Test Diff",
      severity: "medium",
      category: "correctness",
      filePath: primaryTestFile,
      lineNumber: 1,
      description: unbackedTesterClaims.join("; "),
      evidence:
        params.testerOutput?.edgeCases.join("; ").slice(0, 400) ||
        params.testerOutput?.testSummary.slice(0, 400) ||
        "Tester claimed coverage in summary/edgeCases.",
      recommendation:
        "Update the proposed test unified diff so every claimed test case and edge case is concretely asserted in executable test code.",
    });
  }

  const findings: ReviewerFinding[] = gaps.map((gap) => ({
    title: gap.title,
    severity: gap.severity,
    category: gap.category,
    origin: "verified",
    filePath: gap.filePath,
    lineNumber: gap.lineNumber,
    description: gap.description,
    evidence: gap.evidence,
    recommendation: gap.recommendation,
    confidence: "high",
  }));

  return {
    passed: findings.length === 0,
    profileIds: profiles.map((p) => p.id),
    gaps,
    findings,
    reconstructedTestFiles: testFiles.map((f) => ({ path: f.path, content: f.content })),
    unbackedTesterClaims,
  };
}
