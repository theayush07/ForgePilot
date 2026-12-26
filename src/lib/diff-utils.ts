import { validateSafeRepoRelativePath } from "./source-context";

export type PatchOperation = "create" | "update" | "delete";

export interface DiffPreviewResult {
  originalLines: string[];
  proposedLines: string[];
  proposedContent: string;
  appliedCleanly: boolean;
  rejectionReason: string | null;
}

export interface FileSnapshot {
  lines: string[];
  hasTrailingNewline: boolean;
}

export type NormalizeDiffResult =
  | {
      ok: true;
      unifiedDiff: string;
      proposedContent: string;
    }
  | {
      ok: false;
      reason: string;
    };

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(?:\s.*)?$/;
const NEW_FILE_MODE_RE = /^new file mode \d+$/;
const DELETED_FILE_MODE_RE = /^deleted file mode \d+$/;

interface ParseOptions {
  strictHeaderCounts: boolean;
  strictEofMarkers: boolean;
}

interface ParsedHunkHeader {
  rawOldStart: number;
  expectedOldCount: number;
  rawNewStart: number;
  expectedNewCount: number;
}

interface LineEditOp {
  type: "equal" | "delete" | "insert";
  text: string;
  oldIdx: number | null;
  newIdx: number | null;
}

/**
 * Splits normalized LF text into logical lines while preserving whether the file ends with `\n`.
 */
export function splitContentPreservingEof(content: string): FileSnapshot {
  const normalized = content.replace(/\r\n/g, "\n");
  if (normalized.length === 0) {
    return { lines: [], hasTrailingNewline: false };
  }
  const hasTrailingNewline = normalized.endsWith("\n");
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized;
  return {
    lines: body.split("\n"),
    hasTrailingNewline,
  };
}

/**
 * Joins logical lines back into a string while preserving EOF newline semantics.
 */
export function joinContentPreservingEof(
  lines: readonly string[],
  hasTrailingNewline: boolean,
): string {
  if (lines.length === 0) {
    return "";
  }
  return `${lines.join("\n")}${hasTrailingNewline ? "\n" : ""}`;
}

const GENERATED_TS_JS_FILE_RE = /\.(?:[cm]?ts|[cm]?js|tsx|jsx)$/i;

/**
 * Normalizes newly generated or modified TypeScript/JavaScript file contents to exact single
 * trailing newline (`\n`) termination, collapsing accidental extra blank lines (`\n\n+`), while
 * preserving an unchanged historical no-newline EOF when the original source lacked one and no
 * trailing newline was added.
 */
export function normalizeGeneratedTypeScriptEof(params: {
  filePath: string;
  content: string;
  operation: PatchOperation;
  originalContent: string | null;
}): string {
  const lf = params.content.replace(/\r\n/g, "\n");
  if (params.operation === "delete" || !GENERATED_TS_JS_FILE_RE.test(params.filePath.trim())) {
    return lf;
  }
  if (lf.length === 0) {
    return lf;
  }

  const trimmedBody = lf.replace(/\n+$/, "");
  if (trimmedBody.length === 0) {
    return "";
  }
  if (params.operation === "create") {
    return `${trimmedBody}\n`;
  }

  const origLf = params.originalContent?.replace(/\r\n/g, "\n") ?? null;
  if (origLf !== null && !origLf.endsWith("\n") && !lf.endsWith("\n")) {
    return trimmedBody;
  }
  return `${trimmedBody}\n`;
}

function toDisplayLines(content: string | null): string[] {
  if (content === null || content.length === 0) {
    return [];
  }
  return content.replace(/\r\n/g, "\n").split("\n");
}

function toProposedLinesArray(proposedContent: string): string[] {
  if (proposedContent.length === 0) {
    return [];
  }
  return proposedContent.split("\n");
}

function failClosedPreview(originalLines: string[], reason: string): DiffPreviewResult {
  return {
    originalLines,
    proposedLines: [],
    proposedContent: "",
    appliedCleanly: false,
    rejectionReason: reason,
  };
}

function parseHunkHeader(line: string): ParsedHunkHeader | null {
  const match = HUNK_HEADER_RE.exec(line);
  if (!match) {
    return null;
  }
  const rawOldStart = Number(match[1]);
  const expectedOldCount = match[2] !== undefined ? Number(match[2]) : 1;
  const rawNewStart = Number(match[3]);
  const expectedNewCount = match[4] !== undefined ? Number(match[4]) : 1;
  if (
    !Number.isInteger(rawOldStart) ||
    !Number.isInteger(expectedOldCount) ||
    !Number.isInteger(rawNewStart) ||
    !Number.isInteger(expectedNewCount)
  ) {
    return null;
  }
  return {
    rawOldStart,
    expectedOldCount,
    rawNewStart,
    expectedNewCount,
  };
}

function isAllowedMetadataHeaderLine(line: string): boolean {
  return (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ") ||
    NEW_FILE_MODE_RE.test(line) ||
    DELETED_FILE_MODE_RE.test(line)
  );
}

function computeLineEditOps(oldSnap: FileSnapshot, newSnap: FileSnapshot): LineEditOp[] {
  const a = oldSnap.lines;
  const b = newSnap.lines;

  const tokensEqual = (i: number, j: number): boolean => {
    if (a[i] !== b[j]) {
      return false;
    }
    const isLastOld = i === a.length - 1;
    const isLastNew = j === b.length - 1;
    if (isLastOld && isLastNew) {
      return oldSnap.hasTrailingNewline === newSnap.hasTrailingNewline;
    }
    if (isLastOld && !oldSnap.hasTrailingNewline && !isLastNew) {
      return false;
    }
    if (isLastNew && !newSnap.hasTrailingNewline && !isLastOld) {
      return false;
    }
    return true;
  };

  let prefixLen = 0;
  while (prefixLen < a.length && prefixLen < b.length && tokensEqual(prefixLen, prefixLen)) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    prefixLen + suffixLen < a.length &&
    prefixLen + suffixLen < b.length &&
    tokensEqual(a.length - 1 - suffixLen, b.length - 1 - suffixLen)
  ) {
    suffixLen += 1;
  }

  const midALen = a.length - prefixLen - suffixLen;
  const midBLen = b.length - prefixLen - suffixLen;
  const midOps: LineEditOp[] = [];

  if (midALen === 0) {
    for (let j = 0; j < midBLen; j += 1) {
      const newIdx = prefixLen + j;
      midOps.push({ type: "insert", text: b[newIdx]!, oldIdx: null, newIdx });
    }
  } else if (midBLen === 0) {
    for (let i = 0; i < midALen; i += 1) {
      const oldIdx = prefixLen + i;
      midOps.push({ type: "delete", text: a[oldIdx]!, oldIdx, newIdx: null });
    }
  } else {
    // Myers shortest edit script bounded safely against pathological 20 KB worst-case inputs.
    const maxD = midALen + midBLen;
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace: Int32Array[] = [];
    let solvedD = -1;

    for (let d = 0; d <= maxD; d += 1) {
      trace.push(v.slice(offset - d, offset + d + 1));
      for (let k = -d; k <= d; k += 2) {
        const down = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!);
        const prevK = down ? k + 1 : k - 1;
        let x = down ? v[offset + prevK]! : v[offset + prevK]! + 1;
        let y = x - k;
        while (x < midALen && y < midBLen && tokensEqual(prefixLen + x, prefixLen + y)) {
          x += 1;
          y += 1;
        }
        v[offset + k] = x;
        if (x >= midALen && y >= midBLen) {
          solvedD = d;
          break;
        }
      }
      if (solvedD !== -1) {
        break;
      }
    }

    let x = midALen;
    let y = midBLen;
    const reversed: LineEditOp[] = [];
    for (let d = solvedD; d >= 0; d -= 1) {
      const snap = trace[d]!;
      const getPrevV = (idxK: number): number => snap[idxK + d] ?? 0;
      const k = x - y;
      const down = k === -d || (k !== d && getPrevV(k - 1) < getPrevV(k + 1));
      const prevK = down ? k + 1 : k - 1;
      const xStart = getPrevV(prevK);
      const yStart = xStart - prevK;
      const xMid = down ? xStart : xStart + 1;
      const yMid = xMid - k;

      while (x > xMid && y > yMid) {
        x -= 1;
        y -= 1;
        const oldIdx = prefixLen + x;
        const newIdx = prefixLen + y;
        reversed.push({ type: "equal", text: a[oldIdx]!, oldIdx, newIdx });
      }

      if (d > 0) {
        if (down) {
          y -= 1;
          const newIdx = prefixLen + y;
          reversed.push({ type: "insert", text: b[newIdx]!, oldIdx: null, newIdx });
        } else {
          x -= 1;
          const oldIdx = prefixLen + x;
          reversed.push({ type: "delete", text: a[oldIdx]!, oldIdx, newIdx: null });
        }
      }
      x = xStart;
      y = yStart;
    }

    for (let idx = reversed.length - 1; idx >= 0; idx -= 1) {
      midOps.push(reversed[idx]!);
    }
  }

  const ops: LineEditOp[] = [];
  for (let i = 0; i < prefixLen; i += 1) {
    ops.push({ type: "equal", text: a[i]!, oldIdx: i, newIdx: i });
  }
  ops.push(...midOps);
  for (let s = 0; s < suffixLen; s += 1) {
    const oldIdx = a.length - suffixLen + s;
    const newIdx = b.length - suffixLen + s;
    ops.push({ type: "equal", text: a[oldIdx]!, oldIdx, newIdx });
  }
  return ops;
}

/**
 * Generates a git-compatible unified diff from exact original and proposed file snapshots,
 * computing exact hunk header counts, multi-hunk grouping, and `\ No newline at end of file` markers.
 */
export function generateNormalizedUnifiedDiff(params: {
  filePath: string;
  operation: PatchOperation;
  originalContent: string | null;
  proposedContent: string;
  contextLines?: number;
}): string {
  const pathCheck = validateSafeRepoRelativePath(params.filePath);
  if (!pathCheck.ok) {
    throw new Error(`Cannot serialize patch with unsafe path: ${pathCheck.reason}`);
  }
  const safePath = pathCheck.normalizedPath;
  const contextLines = Math.max(0, Math.min(20, params.contextLines ?? 3));

  if (params.operation === "create") {
    if (params.originalContent !== null && params.originalContent.length > 0) {
      throw new Error("Create patch cannot overwrite a non-empty original file snapshot.");
    }
    const newSnap = splitContentPreservingEof(params.proposedContent);
    if (newSnap.lines.length === 0) {
      return `diff --git a/${safePath} b/${safePath}\nnew file mode 100644\n`;
    }
    const lines = [
      `--- /dev/null`,
      `+++ b/${safePath}`,
      `@@ -0,0 +1,${newSnap.lines.length} @@`,
      ...newSnap.lines.map((line) => `+${line}`),
    ];
    if (!newSnap.hasTrailingNewline) {
      lines.push("\\ No newline at end of file");
    }
    return `${lines.join("\n")}\n`;
  }

  if (params.originalContent === null) {
    throw new Error(
      `Original source snapshot missing for ${params.operation} patch serialization.`,
    );
  }
  const oldSnap = splitContentPreservingEof(params.originalContent);

  if (params.operation === "delete") {
    if (params.proposedContent.length > 0) {
      throw new Error("Delete patch cannot specify non-empty proposed content.");
    }
    if (oldSnap.lines.length === 0) {
      return `diff --git a/${safePath} b/${safePath}\ndeleted file mode 100644\n`;
    }
    const lines = [
      `--- a/${safePath}`,
      `+++ /dev/null`,
      `@@ -1,${oldSnap.lines.length} +0,0 @@`,
      ...oldSnap.lines.map((line) => `-${line}`),
    ];
    if (!oldSnap.hasTrailingNewline) {
      lines.push("\\ No newline at end of file");
    }
    return `${lines.join("\n")}\n`;
  }

  const newSnap = splitContentPreservingEof(params.proposedContent);
  const ops = computeLineEditOps(oldSnap, newSnap);

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i]!.type !== "equal") {
      changeIndices.push(i);
    }
  }
  if (changeIndices.length === 0) {
    throw new Error("Proposed content is identical to original content; no changes to serialize.");
  }

  const windows: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = windows[windows.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = end;
    } else {
      windows.push({ start, end });
    }
  }

  const out: string[] = [`--- a/${safePath}`, `+++ b/${safePath}`];

  let opCursor = 0;
  let oldCursor = 0;
  let newCursor = 0;

  for (const win of windows) {
    while (opCursor < win.start) {
      const op = ops[opCursor]!;
      if (op.type === "equal" || op.type === "delete") {
        oldCursor += 1;
      }
      if (op.type === "equal" || op.type === "insert") {
        newCursor += 1;
      }
      opCursor += 1;
    }

    let hOldCount = 0;
    let hNewCount = 0;
    const hunkBody: string[] = [];

    for (let i = win.start; i <= win.end; i += 1) {
      const op = ops[i]!;
      if (op.type === "equal") {
        hOldCount += 1;
        hNewCount += 1;
        hunkBody.push(` ${op.text}`);
        if (
          op.oldIdx === oldSnap.lines.length - 1 &&
          op.newIdx === newSnap.lines.length - 1 &&
          !oldSnap.hasTrailingNewline &&
          !newSnap.hasTrailingNewline
        ) {
          hunkBody.push("\\ No newline at end of file");
        }
      } else if (op.type === "delete") {
        hOldCount += 1;
        hunkBody.push(`-${op.text}`);
        if (op.oldIdx === oldSnap.lines.length - 1 && !oldSnap.hasTrailingNewline) {
          hunkBody.push("\\ No newline at end of file");
        }
      } else {
        hNewCount += 1;
        hunkBody.push(`+${op.text}`);
        if (op.newIdx === newSnap.lines.length - 1 && !newSnap.hasTrailingNewline) {
          hunkBody.push("\\ No newline at end of file");
        }
      }
    }

    const oldStart = hOldCount === 0 ? oldCursor : oldCursor + 1;
    const newStart = hNewCount === 0 ? newCursor : newCursor + 1;
    out.push(`@@ -${oldStart},${hOldCount} +${newStart},${hNewCount} @@`);
    out.push(...hunkBody);

    oldCursor += hOldCount;
    newCursor += hNewCount;
    opCursor = win.end + 1;
  }

  return `${out.join("\n")}\n`;
}

const INDEX_HEADER_RE = /^index\s+\S+(?:\.\.\S+)?(?:\s+\d+)?$/;

function stripDiffTimestampAndQuotes(rawSpec: string): string {
  const tabIdx = rawSpec.indexOf("\t");
  const withoutTimestamp = (tabIdx >= 0 ? rawSpec.slice(0, tabIdx) : rawSpec).trim();
  if (
    withoutTimestamp.length >= 2 &&
    withoutTimestamp.startsWith('"') &&
    withoutTimestamp.endsWith('"')
  ) {
    return withoutTimestamp.slice(1, -1);
  }
  return withoutTimestamp;
}

type ParsedDiffFileHeader =
  | { kind: "dev_null" }
  | { kind: "path"; normalizedPath: string }
  | { kind: "invalid"; reason: string };

function parseCreateFileHeader(line: string, prefix: "--- " | "+++ "): ParsedDiffFileHeader {
  const spec = stripDiffTimestampAndQuotes(line.slice(prefix.length));
  if (spec === "/dev/null") {
    return { kind: "dev_null" };
  }
  if (spec.length === 0) {
    return {
      kind: "invalid",
      reason: `Malformed '${prefix.trim()}' header: missing file path.`,
    };
  }
  if (prefix === "--- " && spec.startsWith("b/")) {
    return {
      kind: "invalid",
      reason: "Malformed '---' header uses destination prefix 'b/'.",
    };
  }
  if (prefix === "+++ " && spec.startsWith("a/")) {
    return {
      kind: "invalid",
      reason: "Malformed '+++' destination header uses source prefix 'a/'.",
    };
  }
  const relCandidate =
    prefix === "--- " && spec.startsWith("a/")
      ? spec.slice(2)
      : prefix === "+++ " && spec.startsWith("b/")
        ? spec.slice(2)
        : spec;
  const pathCheck = validateSafeRepoRelativePath(relCandidate);
  if (!pathCheck.ok) {
    return {
      kind: "invalid",
      reason: `Invalid path in '${prefix.trim()}' header ("${relCandidate}"): ${pathCheck.reason}`,
    };
  }
  return { kind: "path", normalizedPath: pathCheck.normalizedPath };
}

function parseCreateDiffGitHeader(
  line: string,
): { ok: true; normalizedPath: string } | { ok: false; reason: string } {
  const rest = line.slice("diff --git ".length).trim();
  const quotedMatch = /^"a\/([^"]+)"\s+"b\/([^"]+)"$/.exec(rest);
  const plainMatch = /^a\/(\S+)\s+b\/(\S+)$/.exec(rest);
  const match = quotedMatch ?? plainMatch;
  if (!match) {
    return {
      ok: false,
      reason: "Malformed 'diff --git' header in create patch.",
    };
  }

  const oldPathCheck = validateSafeRepoRelativePath(match[1]!);
  const newPathCheck = validateSafeRepoRelativePath(match[2]!);
  if (!newPathCheck.ok) {
    return {
      ok: false,
      reason: `Unsafe path in 'diff --git' header: ${newPathCheck.reason}`,
    };
  }
  if (!oldPathCheck.ok) {
    return {
      ok: false,
      reason: `Unsafe path in 'diff --git' header: ${oldPathCheck.reason}`,
    };
  }
  if (oldPathCheck.normalizedPath.toLowerCase() !== newPathCheck.normalizedPath.toLowerCase()) {
    return {
      ok: false,
      reason: "Conflicting source and destination paths in 'diff --git' create header.",
    };
  }
  return { ok: true, normalizedPath: newPathCheck.normalizedPath };
}

function parseCreatePatch(params: {
  originalContent: string | null;
  diffLines: string[];
  originalLines: string[];
  expectedFilePath?: string;
  options: ParseOptions;
}): DiffPreviewResult {
  const { originalContent, diffLines, originalLines, expectedFilePath, options } = params;
  if (originalContent !== null && originalContent.length > 0) {
    return failClosedPreview(
      originalLines,
      "Create patch conflicts with an already-existing non-empty original file.",
    );
  }

  const hunkIndices = diffLines
    .map((line, idx) => (HUNK_HEADER_RE.test(line) ? idx : -1))
    .filter((idx) => idx >= 0);

  if (hunkIndices.length > 1) {
    return failClosedPreview(originalLines, "Create patch cannot contain multiple diff hunks.");
  }

  const metadataEndIdx = hunkIndices.length === 1 ? hunkIndices[0]! : diffLines.length;
  let diffGitPath: string | null = null;
  let hasNewFileMode = false;
  let hasSourceDevNull = false;
  let destPath: string | null = null;
  let sawIndexHeader = false;

  for (let idx = 0; idx < metadataEndIdx; idx += 1) {
    const line = diffLines[idx] ?? "";
    if (line === "") {
      if (hunkIndices.length === 0 && idx === diffLines.length - 1) {
        continue;
      }
      if (!diffGitPath && !hasNewFileMode && !hasSourceDevNull && !destPath && !sawIndexHeader) {
        continue;
      }
      return failClosedPreview(originalLines, "Unexpected blank line in create patch headers.");
    }
    if (DELETED_FILE_MODE_RE.test(line)) {
      return failClosedPreview(
        originalLines,
        "Deleted file mode metadata is not valid inside a create patch.",
      );
    }
    if (NEW_FILE_MODE_RE.test(line)) {
      if (hasNewFileMode) {
        return failClosedPreview(
          originalLines,
          "Duplicate 'new file mode' header in create patch.",
        );
      }
      hasNewFileMode = true;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      if (diffGitPath !== null) {
        return failClosedPreview(
          originalLines,
          "Multiple file sections inside a single patch diff are not supported.",
        );
      }
      if (hasSourceDevNull || destPath !== null || hasNewFileMode || sawIndexHeader) {
        return failClosedPreview(
          originalLines,
          "Malformed create header order: 'diff --git' must precede file metadata headers.",
        );
      }
      const parsedGit = parseCreateDiffGitHeader(line);
      if (!parsedGit.ok) {
        return failClosedPreview(originalLines, parsedGit.reason);
      }
      diffGitPath = parsedGit.normalizedPath;
      continue;
    }
    if (line.startsWith("index ")) {
      if (sawIndexHeader || !INDEX_HEADER_RE.test(line)) {
        return failClosedPreview(
          originalLines,
          "Malformed or duplicate index header in create patch.",
        );
      }
      sawIndexHeader = true;
      continue;
    }
    if (line.startsWith("--- ")) {
      if (hasSourceDevNull) {
        return failClosedPreview(originalLines, "Duplicate '---' header in create patch.");
      }
      if (destPath !== null) {
        return failClosedPreview(
          originalLines,
          "Malformed create header order: '--- /dev/null' must precede '+++' destination header.",
        );
      }
      const parsedSrc = parseCreateFileHeader(line, "--- ");
      if (parsedSrc.kind !== "dev_null") {
        return failClosedPreview(
          originalLines,
          parsedSrc.kind === "invalid"
            ? parsedSrc.reason
            : "Create patch source header must be '--- /dev/null'.",
        );
      }
      hasSourceDevNull = true;
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (destPath !== null) {
        return failClosedPreview(originalLines, "Duplicate '+++' header in create patch.");
      }
      if (!hasSourceDevNull) {
        return failClosedPreview(
          originalLines,
          "Create patch destination header must be preceded by '--- /dev/null'.",
        );
      }
      const parsedDest = parseCreateFileHeader(line, "+++ ");
      if (parsedDest.kind === "dev_null") {
        return failClosedPreview(
          originalLines,
          "Create patch destination header cannot be '/dev/null'.",
        );
      }
      if (parsedDest.kind === "invalid") {
        return failClosedPreview(originalLines, parsedDest.reason);
      }
      if (
        diffGitPath !== null &&
        parsedDest.normalizedPath.toLowerCase() !== diffGitPath.toLowerCase()
      ) {
        return failClosedPreview(
          originalLines,
          `Conflicting file paths between 'diff --git' ("${diffGitPath}") and '+++' ("${parsedDest.normalizedPath}") headers.`,
        );
      }
      destPath = parsedDest.normalizedPath;
      continue;
    }
    return failClosedPreview(originalLines, "Unexpected content outside create diff hunk.");
  }

  if (expectedFilePath) {
    const expectedLower = expectedFilePath.toLowerCase();
    if (destPath !== null && destPath.toLowerCase() !== expectedLower) {
      return failClosedPreview(
        originalLines,
        `Create patch destination path "${destPath}" does not match expected target "${expectedFilePath}".`,
      );
    }
    if (diffGitPath !== null && diffGitPath.toLowerCase() !== expectedLower) {
      return failClosedPreview(
        originalLines,
        `Create patch 'diff --git' path "${diffGitPath}" does not match expected target "${expectedFilePath}".`,
      );
    }
  }

  if (hunkIndices.length === 0) {
    if (hasSourceDevNull && destPath === null) {
      return failClosedPreview(
        originalLines,
        "Truncated create patch: '--- /dev/null' is missing destination '+++' header.",
      );
    }
    if (hasNewFileMode && (diffGitPath !== null || destPath !== null)) {
      return {
        originalLines,
        proposedLines: [],
        proposedContent: "",
        appliedCleanly: true,
        rejectionReason: null,
      };
    }
    return failClosedPreview(
      originalLines,
      "Patch (create) is missing valid unified diff hunk headers.",
    );
  }

  if (!hasSourceDevNull || destPath === null) {
    return failClosedPreview(
      originalLines,
      "Create patch must declare both '--- /dev/null' source and '+++ b/<path>' destination headers.",
    );
  }

  const headerIdx = hunkIndices[0]!;
  const header = parseHunkHeader(diffLines[headerIdx]!);
  if (!header) {
    return failClosedPreview(originalLines, "Invalid create hunk header.");
  }
  if (header.rawOldStart !== 0 || header.expectedOldCount !== 0) {
    return failClosedPreview(
      originalLines,
      `Create patch hunk must start at -0,0 (received -${header.rawOldStart},${header.expectedOldCount}).`,
    );
  }
  if (header.expectedNewCount === 0 ? header.rawNewStart !== 0 : header.rawNewStart !== 1) {
    return failClosedPreview(
      originalLines,
      `Create patch hunk has invalid new-file start (+${header.rawNewStart},${header.expectedNewCount}).`,
    );
  }

  const addedLines: string[] = [];
  let sawNoNewlineMarker = false;
  let lastLineWasAdd = false;

  for (let idx = headerIdx + 1; idx < diffLines.length; idx += 1) {
    const line = diffLines[idx] ?? "";
    if (line === "" && idx === diffLines.length - 1) {
      continue;
    }
    if (line.startsWith("\\")) {
      if (line.trimEnd() !== "\\ No newline at end of file") {
        return failClosedPreview(
          originalLines,
          "Malformed or truncated '\\ No newline at end of file' marker in create patch.",
        );
      }
      if (!lastLineWasAdd || sawNoNewlineMarker) {
        return failClosedPreview(
          originalLines,
          "Misplaced or duplicate '\\ No newline at end of file' marker in create patch.",
        );
      }
      if (addedLines[addedLines.length - 1] === "") {
        return failClosedPreview(
          originalLines,
          "Invalid '\\ No newline at end of file' marker following a blank '+' line in create patch.",
        );
      }
      sawNoNewlineMarker = true;
      lastLineWasAdd = false;
      continue;
    }
    if (line.startsWith("+")) {
      if (sawNoNewlineMarker) {
        return failClosedPreview(
          originalLines,
          "Added lines cannot follow '\\ No newline at end of file' marker.",
        );
      }
      addedLines.push(line.slice(1));
      lastLineWasAdd = true;
      continue;
    }
    if (line.startsWith("diff --git ")) {
      return failClosedPreview(
        originalLines,
        "Multiple file sections inside a single patch diff are not supported.",
      );
    }
    return failClosedPreview(originalLines, "Create patch hunks may only contain added '+' lines.");
  }

  if (addedLines.length === 0) {
    return failClosedPreview(originalLines, "Create patch produced no added lines.");
  }

  if (addedLines.length > 0 && header.rawNewStart === 0) {
    return failClosedPreview(
      originalLines,
      "Create patch hunk header +0,0 conflicts with non-empty added lines.",
    );
  }

  if (options.strictHeaderCounts && addedLines.length !== header.expectedNewCount) {
    return failClosedPreview(
      originalLines,
      `Hunk header count mismatch in create patch: expected +${header.expectedNewCount} line(s), found ${addedLines.length}.`,
    );
  }

  const proposedHasTrailingNewline = !sawNoNewlineMarker;
  const proposedContent = joinContentPreservingEof(addedLines, proposedHasTrailingNewline);

  return {
    originalLines,
    proposedLines: toProposedLinesArray(proposedContent),
    proposedContent,
    appliedCleanly: true,
    rejectionReason: null,
  };
}

function parseUpdateOrDeletePatch(params: {
  originalContent: string;
  operation: "update" | "delete";
  diffLines: string[];
  originalLines: string[];
  options: ParseOptions;
}): DiffPreviewResult {
  const { originalContent, operation, diffLines, originalLines, options } = params;
  const origSnap = splitContentPreservingEof(originalContent);
  const origLines = origSnap.lines;
  const origHasNl = origSnap.hasTrailingNewline;

  if (operation === "delete" && origLines.length === 0) {
    const hasDeletedMode = diffLines.some((line) => DELETED_FILE_MODE_RE.test(line));
    const hasHunks = diffLines.some((line) => HUNK_HEADER_RE.test(line));
    if (
      hasDeletedMode &&
      !hasHunks &&
      diffLines.every((line) => line === "" || isAllowedMetadataHeaderLine(line))
    ) {
      return {
        originalLines,
        proposedLines: [],
        proposedContent: "",
        appliedCleanly: true,
        rejectionReason: null,
      };
    }
    return failClosedPreview(
      originalLines,
      "Cannot validate non-empty delete patch against an empty original file.",
    );
  }

  const allowAdditions = operation === "update";
  const result: string[] = [];
  let origCursor = 0;
  let i = 0;
  let parsedHunkCount = 0;
  let seenHeaderFileSection = false;
  let touchedOrigEnd = false;
  let sawOldNoNewlineMarker = false;
  let oldEofClosed = false;
  let newEofClosed = false;
  let eofNoNewlineOnContext = false;
  let lastAddNoNewline = false;
  let lastResultSource: "context" | "add" | "untouched" | null = null;

  while (i < diffLines.length) {
    const line = diffLines[i] ?? "";
    if (line === "" && (parsedHunkCount === 0 || i === diffLines.length - 1)) {
      i += 1;
      continue;
    }

    const header = parseHunkHeader(line);
    if (!header) {
      if (isAllowedMetadataHeaderLine(line)) {
        if (line.startsWith("diff --git ")) {
          if (seenHeaderFileSection || parsedHunkCount > 0) {
            return failClosedPreview(
              originalLines,
              "Multiple file sections inside a single patch diff are not supported.",
            );
          }
          seenHeaderFileSection = true;
        }
        i += 1;
        continue;
      }
      return failClosedPreview(originalLines, "Unexpected content outside unified diff hunks.");
    }

    parsedHunkCount += 1;
    if (header.rawOldStart === 0 && header.expectedOldCount > 0) {
      return failClosedPreview(
        originalLines,
        `Invalid hunk header -${header.rawOldStart},${header.expectedOldCount}: start line 0 cannot consume existing lines.`,
      );
    }
    if (header.rawNewStart === 0 && header.expectedNewCount > 0) {
      return failClosedPreview(
        originalLines,
        `Invalid hunk header +${header.rawNewStart},${header.expectedNewCount}: start line 0 cannot emit lines.`,
      );
    }

    const oldStart =
      header.expectedOldCount === 0
        ? Math.max(0, header.rawOldStart)
        : Math.max(0, header.rawOldStart - 1);
    if (oldStart < origCursor) {
      return failClosedPreview(
        originalLines,
        "Overlapping or out-of-order unified diff hunks detected.",
      );
    }
    if (oldStart > origLines.length) {
      return failClosedPreview(
        originalLines,
        `Hunk references line ${header.rawOldStart}, which exceeds original file length (${origLines.length}).`,
      );
    }

    while (origCursor < oldStart && origCursor < origLines.length) {
      if (newEofClosed || oldEofClosed) {
        return failClosedPreview(
          originalLines,
          "'\\ No newline at end of file' marker appeared before the end of the file.",
        );
      }
      result.push(origLines[origCursor]!);
      lastResultSource = "untouched";
      origCursor += 1;
    }

    if (
      options.strictHeaderCounts &&
      header.expectedNewCount > 0 &&
      header.rawNewStart !== result.length + 1
    ) {
      return failClosedPreview(
        originalLines,
        `Hunk new-file start (+${header.rawNewStart},${header.expectedNewCount}) disagrees with reconstructed line offset (${result.length + 1}).`,
      );
    }

    i += 1;
    let hunkOldCount = 0;
    let hunkNewCount = 0;
    let prevLineType: "context" | "delete" | "add" | null = null;

    while (i < diffLines.length) {
      const hunkLine = diffLines[i] ?? "";
      if (HUNK_HEADER_RE.test(hunkLine)) {
        break;
      }
      if (hunkLine.startsWith("diff --git ")) {
        return failClosedPreview(
          originalLines,
          "Multiple file sections inside a single patch diff are not supported.",
        );
      }
      if (hunkLine === "" && i === diffLines.length - 1) {
        i += 1;
        continue;
      }

      if (hunkLine.startsWith("\\ No newline")) {
        if (prevLineType === null) {
          return failClosedPreview(
            originalLines,
            "Misplaced or duplicate '\\ No newline at end of file' marker inside hunk.",
          );
        }
        if (prevLineType === "delete" || prevLineType === "context") {
          if (origCursor !== origLines.length || origHasNl) {
            return failClosedPreview(
              originalLines,
              "Invalid '\\ No newline at end of file' marker: original file ends with a newline or has remaining lines.",
            );
          }
          sawOldNoNewlineMarker = true;
          oldEofClosed = true;
          if (prevLineType === "context") {
            eofNoNewlineOnContext = true;
            newEofClosed = true;
          }
        } else {
          lastAddNoNewline = true;
          newEofClosed = true;
        }
        prevLineType = null;
        i += 1;
        continue;
      }

      if (hunkLine.startsWith("+")) {
        if (!allowAdditions) {
          return failClosedPreview(
            originalLines,
            "Delete patch cannot contain '+' line additions.",
          );
        }
        if (newEofClosed) {
          return failClosedPreview(
            originalLines,
            "Added '+' line cannot follow '\\ No newline at end of file' marker.",
          );
        }
        result.push(hunkLine.slice(1));
        lastResultSource = "add";
        lastAddNoNewline = false;
        hunkNewCount += 1;
        prevLineType = "add";
      } else if (hunkLine.startsWith("-")) {
        if (oldEofClosed) {
          return failClosedPreview(
            originalLines,
            "Removed '-' line cannot follow '\\ No newline at end of file' marker on original file.",
          );
        }
        const expected = hunkLine.slice(1);
        if (origCursor >= origLines.length || origLines[origCursor] !== expected) {
          return failClosedPreview(
            originalLines,
            `Hunk removal mismatch at original line ${origCursor + 1}: source snapshot does not match patch.`,
          );
        }
        origCursor += 1;
        if (origCursor === origLines.length) {
          touchedOrigEnd = true;
        }
        hunkOldCount += 1;
        prevLineType = "delete";
      } else if (hunkLine.startsWith(" ")) {
        if (oldEofClosed || newEofClosed) {
          return failClosedPreview(
            originalLines,
            "Context ' ' line cannot follow '\\ No newline at end of file' marker.",
          );
        }
        const expected = hunkLine.slice(1);
        if (origCursor >= origLines.length || origLines[origCursor] !== expected) {
          return failClosedPreview(
            originalLines,
            `Hunk context mismatch at original line ${origCursor + 1}: source snapshot does not match patch.`,
          );
        }
        result.push(origLines[origCursor]!);
        lastResultSource = "context";
        lastAddNoNewline = false;
        origCursor += 1;
        if (origCursor === origLines.length) {
          touchedOrigEnd = true;
        }
        hunkOldCount += 1;
        hunkNewCount += 1;
        prevLineType = "context";
      } else {
        return failClosedPreview(
          originalLines,
          "Malformed line encountered inside unified diff hunk.",
        );
      }

      i += 1;
    }

    if (hunkOldCount === 0 && hunkNewCount === 0) {
      return failClosedPreview(originalLines, "Empty unified diff hunk is not permitted.");
    }

    if (
      options.strictHeaderCounts &&
      (hunkOldCount !== header.expectedOldCount || hunkNewCount !== header.expectedNewCount)
    ) {
      return failClosedPreview(
        originalLines,
        `Hunk header count mismatch at @@ -${header.rawOldStart},${header.expectedOldCount} +${header.rawNewStart},${header.expectedNewCount} @@: expected ${header.expectedOldCount} old / ${header.expectedNewCount} new lines, found ${hunkOldCount} old / ${hunkNewCount} new lines.`,
      );
    }
  }

  if (parsedHunkCount === 0) {
    return failClosedPreview(originalLines, "Patch does not contain valid unified diff hunks.");
  }

  while (origCursor < origLines.length) {
    if (newEofClosed || oldEofClosed) {
      return failClosedPreview(
        originalLines,
        "'\\ No newline at end of file' marker appeared before the end of the file.",
      );
    }
    result.push(origLines[origCursor]!);
    lastResultSource = "untouched";
    origCursor += 1;
  }

  if (
    options.strictEofMarkers &&
    origLines.length > 0 &&
    touchedOrigEnd &&
    !origHasNl &&
    !sawOldNoNewlineMarker
  ) {
    return failClosedPreview(
      originalLines,
      "Missing '\\ No newline at end of file' marker for original file without trailing newline.",
    );
  }

  if (operation === "delete" && result.length > 0) {
    return failClosedPreview(
      originalLines,
      "Delete patch did not remove the full contents of the original file.",
    );
  }

  let proposedHasTrailingNewline = false;
  if (result.length > 0) {
    if (lastResultSource === "untouched") {
      proposedHasTrailingNewline = origHasNl;
    } else if (lastResultSource === "context") {
      proposedHasTrailingNewline = eofNoNewlineOnContext ? false : origHasNl;
    } else if (lastResultSource === "add") {
      proposedHasTrailingNewline = !lastAddNoNewline;
    }
  }

  const proposedContent = joinContentPreservingEof(result, proposedHasTrailingNewline);
  return {
    originalLines,
    proposedLines: toProposedLinesArray(proposedContent),
    proposedContent,
    appliedCleanly: true,
    rejectionReason: null,
  };
}

function executeDiffParser(
  params: {
    originalContent: string | null;
    unifiedDiff: string;
    operation: PatchOperation;
    expectedFilePath?: string;
  },
  options: ParseOptions,
): DiffPreviewResult {
  const originalLines = toDisplayLines(params.originalContent);
  const diffLines = params.unifiedDiff.replace(/\r\n/g, "\n").split("\n");

  if (params.operation === "create") {
    return parseCreatePatch({
      originalContent: params.originalContent,
      diffLines,
      originalLines,
      expectedFilePath: params.expectedFilePath,
      options,
    });
  }

  if (params.originalContent === null) {
    return failClosedPreview(
      originalLines,
      `Original source file snapshot is missing; cannot validate ${params.operation} patch cleanly.`,
    );
  }

  return parseUpdateOrDeletePatch({
    originalContent: params.originalContent,
    operation: params.operation,
    diffLines,
    originalLines,
    options,
  });
}

/**
 * Pure TypeScript helper that strictly validates hunk header counts, EOF newline semantics,
 * context lines, and reconstructs proposed file content, failing closed whenever anything disagrees.
 */
export function computeDiffPreview(params: {
  originalContent: string | null;
  unifiedDiff: string;
  operation: PatchOperation;
  expectedFilePath?: string;
}): DiffPreviewResult {
  return executeDiffParser(params, {
    strictHeaderCounts: true,
    strictEofMarkers: true,
  });
}

/**
 * Reconstructs proposed content from an LLM-supplied unified diff (ignoring buggy LLM hunk counts
 * while still strictly verifying context lines, removals, ordering, and EOF consistency) and
 * serializes a canonical, `git apply`-compatible unified diff from original and proposed snapshots.
 */
export function normalizeUnifiedDiff(params: {
  filePath: string;
  operation: PatchOperation;
  originalContent: string | null;
  rawUnifiedDiff: string;
  contextLines?: number;
}): NormalizeDiffResult {
  const pathCheck = validateSafeRepoRelativePath(params.filePath);
  if (!pathCheck.ok) {
    return { ok: false, reason: pathCheck.reason };
  }

  const reconstructed = executeDiffParser(
    {
      originalContent: params.originalContent,
      unifiedDiff: params.rawUnifiedDiff,
      operation: params.operation,
      expectedFilePath: pathCheck.normalizedPath,
    },
    {
      strictHeaderCounts: false,
      strictEofMarkers: false,
    },
  );

  if (!reconstructed.appliedCleanly) {
    return {
      ok: false,
      reason: reconstructed.rejectionReason ?? "Failed to reconstruct proposed file content.",
    };
  }

  try {
    const normalizedDiff = generateNormalizedUnifiedDiff({
      filePath: pathCheck.normalizedPath,
      operation: params.operation,
      originalContent: params.originalContent,
      proposedContent: reconstructed.proposedContent,
      contextLines: params.contextLines,
    });

    const verified = computeDiffPreview({
      originalContent: params.originalContent,
      unifiedDiff: normalizedDiff,
      operation: params.operation,
    });

    if (!verified.appliedCleanly) {
      return {
        ok: false,
        reason:
          verified.rejectionReason ??
          "Normalized unified diff failed strict verification round-trip.",
      };
    }

    return {
      ok: true,
      unifiedDiff: normalizedDiff,
      proposedContent: verified.proposedContent,
    };
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Error ? error.message : "Failed to serialize normalized unified diff.",
    };
  }
}
