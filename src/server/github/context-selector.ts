import "server-only";
import { z } from "zod";
import { redactSensitiveString } from "@/lib/logger";
import {
  detectLanguageFromPath,
  MAX_SOURCE_FILE_BYTES,
  MAX_SOURCE_FILES,
  MAX_TOTAL_SOURCE_BYTES,
  measureUtf8Bytes,
  type SourceContextFile,
  validateSafeRepoRelativePath,
  validateSourceFileContent,
} from "@/lib/source-context";
import { type AuditRequestContext, recordAuditLog } from "@/server/audit";
import { getDb } from "@/server/db";
import { sha256Hex } from "@/server/execution/workspace-manager";
import {
  GitHubApiError,
  type GitHubRateLimitMeta,
  type GitHubRestClient,
  type RawGitHubTreeEntry,
} from "@/server/github/client";
import {
  getProjectConnectedRepository,
  githubBranchSchema,
  GitHubRepoServiceError,
  type GitHubRepoServiceDeps,
  resolveClientForUser,
} from "@/server/github/repo-service";
import type {
  GitHubPaginationInfo,
  GitHubTreeEntry,
  PinnedRepositoryContext,
  SanitizedConnectedRepository,
} from "@/types/platform";

export const GIT_MODE_SYMLINK = "120000";
export const GIT_MODE_SUBMODULE = "160000";
const STRICT_BASE64_STRIP_WS_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "add",
  "fix",
  "update",
  "create",
  "implement",
  "improve",
  "code",
  "file",
  "files",
  "function",
  "using",
  "ensure",
  "should",
  "when",
  "make",
  "have",
  "will",
  "only",
]);

export const githubRefSchema = z
  .string()
  .trim()
  .min(1, "Git ref cannot be empty.")
  .max(120, "Git ref cannot exceed 120 characters.")
  .refine(
    (ref) =>
      /^[A-Za-z0-9._/-]+$/.test(ref) &&
      !ref.startsWith("/") &&
      !ref.endsWith("/") &&
      !ref.includes("//") &&
      !ref.includes(".."),
    { message: "Git ref contains invalid characters or traversal sequences." },
  );

export const treeBrowseQuerySchema = z.object({
  branch: githubBranchSchema.optional(),
  path: z.string().trim().max(240).optional(),
  page: z.coerce.number().int().min(1).max(200).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(50),
  prompt: z.string().trim().max(2000).optional(),
});

export const singleFileFetchQuerySchema = z.object({
  path: z.string().trim().min(1, "File path is required.").max(240),
  ref: githubRefSchema.optional(),
});

export const resolveRepoContextBodySchema = z
  .object({
    branch: githubBranchSchema.optional(),
    commitSha: z
      .string()
      .trim()
      .regex(/^[a-f0-9]{7,64}$/i, "Commit SHA must be hexadecimal.")
      .optional(),
    paths: z
      .array(z.string().trim().min(1).max(240))
      .max(MAX_SOURCE_FILES, `Cannot select more than ${MAX_SOURCE_FILES} files.`)
      .optional(),
    prompt: z.string().trim().max(8000).optional(),
    existingPaths: z.array(z.string().trim().min(1).max(240)).max(MAX_SOURCE_FILES).optional(),
    existingBytes: z.coerce.number().int().min(0).max(MAX_TOTAL_SOURCE_BYTES).optional().default(0),
  })
  .refine(
    (data) =>
      (Array.isArray(data.paths) && data.paths.length > 0) ||
      (typeof data.prompt === "string" && data.prompt.length >= 3),
    {
      message: "Provide either explicit file paths or a task prompt to select relevant files.",
    },
  );

export type ContextSecurityErrorCode =
  | "GITHUB_UNSAFE_FILE_TYPE"
  | "GITHUB_UNSAFE_PATH"
  | "GITHUB_BINARY_FILE"
  | "GITHUB_FILE_TOO_LARGE"
  | "GITHUB_SECRET_DETECTED"
  | "GITHUB_CONTEXT_LIMIT_EXCEEDED"
  | "GITHUB_PROVENANCE_MISMATCH";

export class GitHubContextSecurityError extends Error {
  readonly code: ContextSecurityErrorCode;
  readonly statusCode: number;

  constructor(code: ContextSecurityErrorCode, message: string, statusCode = 422) {
    super(redactSensitiveString(message));
    this.name = "GitHubContextSecurityError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Normalizes optional directory browse prefixes while rejecting traversal or forbidden folders.
 */
export function normalizeOptionalTreePrefix(
  rawPrefix?: string,
): { ok: true; prefix: string } | { ok: false; reason: string } {
  if (!rawPrefix) {
    return { ok: true, prefix: "" };
  }
  const trimmed = rawPrefix.trim().replace(/\/+$/, "");
  if (!trimmed) {
    return { ok: true, prefix: "" };
  }
  const checked = validateSafeRepoRelativePath(trimmed);
  if (!checked.ok) {
    return checked;
  }
  return { ok: true, prefix: checked.normalizedPath };
}

function classifyTreeEntry(entry: RawGitHubTreeEntry): GitHubTreeEntry {
  const name = entry.path.split("/").pop() ?? entry.path;

  if (entry.mode === GIT_MODE_SYMLINK) {
    return {
      path: entry.path,
      name,
      type: "symlink",
      mode: entry.mode,
      sha: entry.sha,
      sizeBytes: entry.size ?? null,
      selectable: false,
      exclusionReason: "Symlinks (mode 120000) are blocked for security.",
    };
  }

  if (entry.mode === GIT_MODE_SUBMODULE || entry.type === "commit") {
    return {
      path: entry.path,
      name,
      type: "submodule",
      mode: entry.mode,
      sha: entry.sha,
      sizeBytes: entry.size ?? null,
      selectable: false,
      exclusionReason: "Git submodules (mode 160000) are excluded.",
    };
  }

  if (entry.type === "tree") {
    const pathCheck = validateSafeRepoRelativePath(entry.path);
    return {
      path: entry.path,
      name,
      type: "tree",
      mode: entry.mode,
      sha: entry.sha,
      sizeBytes: null,
      selectable: false,
      exclusionReason: pathCheck.ok ? null : pathCheck.reason,
    };
  }

  const pathCheck = validateSafeRepoRelativePath(entry.path);
  if (!pathCheck.ok) {
    return {
      path: entry.path,
      name,
      type: "blob",
      mode: entry.mode,
      sha: entry.sha,
      sizeBytes: entry.size ?? null,
      selectable: false,
      exclusionReason: pathCheck.reason,
    };
  }

  if (typeof entry.size === "number" && entry.size > MAX_SOURCE_FILE_BYTES) {
    return {
      path: pathCheck.normalizedPath,
      name,
      type: "blob",
      mode: entry.mode,
      sha: entry.sha,
      sizeBytes: entry.size,
      selectable: false,
      exclusionReason: `Exceeds ${MAX_SOURCE_FILE_BYTES / 1024} KB per-file context limit.`,
    };
  }

  if (entry.size === 0) {
    return {
      path: pathCheck.normalizedPath,
      name,
      type: "blob",
      mode: entry.mode,
      sha: entry.sha,
      sizeBytes: 0,
      selectable: false,
      exclusionReason: "Empty file.",
    };
  }

  return {
    path: pathCheck.normalizedPath,
    name,
    type: "blob",
    mode: entry.mode,
    sha: entry.sha,
    sizeBytes: entry.size ?? null,
    selectable: true,
    exclusionReason: null,
  };
}

function tokenizeTaskPrompt(prompt: string): string[] {
  const tokens = prompt
    .toLowerCase()
    .split(/[^a-z0-9_.-]+/)
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !STOPWORDS.has(token));

  const expanded = new Set<string>();
  for (const token of tokens) {
    expanded.add(token);
    for (const sub of token.split(/[._-]/)) {
      if (sub.length >= 2 && !STOPWORDS.has(sub)) {
        expanded.add(sub);
      }
    }
  }
  return Array.from(expanded);
}

/**
 * Deterministic relevance scorer for selecting repository files without AI calls.
 */
export function scoreTreeEntryRelevance(entry: GitHubTreeEntry, taskPrompt: string): number {
  if (!entry.selectable || entry.type !== "blob") {
    return Number.NEGATIVE_INFINITY;
  }

  const lowerPath = entry.path.toLowerCase();
  const baseName = entry.name.toLowerCase();
  const stem = baseName.replace(/\.[^.]+$/, "");
  const keywords = tokenizeTaskPrompt(taskPrompt);

  let score = 0;

  for (const kw of keywords) {
    if (stem === kw) {
      score += 60;
    } else if (baseName.includes(kw)) {
      score += 40;
    } else if (lowerPath.includes(kw)) {
      score += 20;
    }
  }

  if (/\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(baseName)) {
    score += 15;
  } else if (/\.(?:sql|prisma|json|ya?ml)$/.test(baseName)) {
    score += 8;
  }

  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(baseName) && keywords.some((kw) => stem.includes(kw))) {
    score += 25;
  }

  if (lowerPath.startsWith("src/")) {
    score += 8;
  }

  if (baseName === "package.json" || baseName === "tsconfig.json") {
    score += 6;
  }

  // Prefer shallower paths when keyword relevance ties
  const depth = entry.path.split("/").length - 1;
  score -= depth;

  return score;
}

/**
 * Deterministically selects up to `maxFiles` relevant blobs fitting strictly within `maxTotalBytes`.
 */
export function selectRelevantFilesFromTree(params: {
  entries: ReadonlyArray<GitHubTreeEntry>;
  taskPrompt: string;
  maxFiles?: number;
  maxTotalBytes?: number;
}): GitHubTreeEntry[] {
  const maxFiles = Math.min(params.maxFiles ?? MAX_SOURCE_FILES, MAX_SOURCE_FILES);
  const maxTotalBytes = Math.min(
    params.maxTotalBytes ?? MAX_TOTAL_SOURCE_BYTES,
    MAX_TOTAL_SOURCE_BYTES,
  );

  const ranked = params.entries
    .filter((entry) => entry.selectable && entry.type === "blob")
    .map((entry) => ({
      entry,
      score: scoreTreeEntryRelevance(entry, params.taskPrompt),
    }))
    .sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return a.entry.path.localeCompare(b.entry.path);
    });

  const selected: GitHubTreeEntry[] = [];
  let runningBytes = 0;

  for (const candidate of ranked) {
    if (selected.length >= maxFiles) {
      break;
    }
    const estimatedBytes = candidate.entry.sizeBytes ?? 1024;
    if (estimatedBytes > MAX_SOURCE_FILE_BYTES) {
      continue;
    }
    if (runningBytes + estimatedBytes > maxTotalBytes) {
      continue;
    }
    selected.push(candidate.entry);
    runningBytes += estimatedBytes;
  }

  return selected;
}

/**
 * Decodes base64 GitHub blob/content bytes and rejects binary, invalid UTF-8, oversized, or secret payloads.
 */
export function decodeAndValidateGitHubTextFile(params: {
  filePath: string;
  base64Content: string;
  encoding?: string;
}): SourceContextFile {
  const pathCheck = validateSafeRepoRelativePath(params.filePath);
  if (!pathCheck.ok) {
    throw new GitHubContextSecurityError("GITHUB_UNSAFE_PATH", pathCheck.reason, 400);
  }

  if (params.encoding && params.encoding !== "base64") {
    throw new GitHubContextSecurityError(
      "GITHUB_BINARY_FILE",
      `Unsupported encoding '${params.encoding}' for '${pathCheck.normalizedPath}'.`,
      422,
    );
  }

  const compactBase64 = params.base64Content.replace(/[\r\n\s]/g, "");
  if (compactBase64.length === 0 || !STRICT_BASE64_STRIP_WS_RE.test(compactBase64)) {
    throw new GitHubContextSecurityError(
      "GITHUB_BINARY_FILE",
      `File '${pathCheck.normalizedPath}' is empty or not valid base64-encoded content.`,
      422,
    );
  }

  const rawBuffer = Buffer.from(compactBase64, "base64");
  if (rawBuffer.byteLength === 0) {
    throw new GitHubContextSecurityError(
      "GITHUB_BINARY_FILE",
      `File '${pathCheck.normalizedPath}' cannot be empty.`,
      422,
    );
  }
  if (rawBuffer.byteLength > MAX_SOURCE_FILE_BYTES) {
    throw new GitHubContextSecurityError(
      "GITHUB_FILE_TOO_LARGE",
      `File '${pathCheck.normalizedPath}' exceeds the ${MAX_SOURCE_FILE_BYTES / 1024} KB per-file limit.`,
      422,
    );
  }

  let utf8Text: string;
  try {
    utf8Text = new TextDecoder("utf-8", { fatal: true }).decode(rawBuffer);
  } catch {
    throw new GitHubContextSecurityError(
      "GITHUB_BINARY_FILE",
      `File '${pathCheck.normalizedPath}' is binary or not valid UTF-8 text.`,
      422,
    );
  }

  const contentCheck = validateSourceFileContent(utf8Text, pathCheck.normalizedPath);
  if (!contentCheck.ok) {
    const code: ContextSecurityErrorCode = contentCheck.reason.includes("exceeds")
      ? "GITHUB_FILE_TOO_LARGE"
      : contentCheck.reason.includes("secret") ||
          contentCheck.reason.includes("key") ||
          contentCheck.reason.includes("token") ||
          contentCheck.reason.includes("credential")
        ? "GITHUB_SECRET_DETECTED"
        : "GITHUB_BINARY_FILE";
    throw new GitHubContextSecurityError(code, contentCheck.reason, 422);
  }

  const normalizedContent = utf8Text.replace(/\r\n/g, "\n");
  return {
    path: pathCheck.normalizedPath,
    content: normalizedContent,
    language: detectLanguageFromPath(pathCheck.normalizedPath),
    sizeBytes: measureUtf8Bytes(normalizedContent),
  };
}

async function fetchSingleVerifiedFile(params: {
  client: GitHubRestClient;
  owner: string;
  repo: string;
  commitSha: string;
  filePath: string;
  knownTreeEntry?: GitHubTreeEntry;
}): Promise<{ file: SourceContextFile; rateLimit: GitHubRateLimitMeta }> {
  const pathCheck = validateSafeRepoRelativePath(params.filePath);
  if (!pathCheck.ok) {
    throw new GitHubContextSecurityError("GITHUB_UNSAFE_PATH", pathCheck.reason, 400);
  }
  const safePath = pathCheck.normalizedPath;

  // Reject symlinks, submodules, and oversized blobs before downloading content when tree metadata exists
  if (params.knownTreeEntry) {
    if (params.knownTreeEntry.type === "symlink" || params.knownTreeEntry.type === "submodule") {
      throw new GitHubContextSecurityError(
        "GITHUB_UNSAFE_FILE_TYPE",
        params.knownTreeEntry.exclusionReason ?? `Unsafe Git object type for '${safePath}'.`,
        422,
      );
    }
    if (params.knownTreeEntry.type === "tree") {
      throw new GitHubContextSecurityError(
        "GITHUB_UNSAFE_FILE_TYPE",
        `'${safePath}' is a directory, not a file.`,
        400,
      );
    }
    if (
      typeof params.knownTreeEntry.sizeBytes === "number" &&
      params.knownTreeEntry.sizeBytes > MAX_SOURCE_FILE_BYTES
    ) {
      throw new GitHubContextSecurityError(
        "GITHUB_FILE_TOO_LARGE",
        `File '${safePath}' exceeds the ${MAX_SOURCE_FILE_BYTES / 1024} KB per-file limit.`,
        422,
      );
    }
    const blobResult = await params.client.getBlob(
      params.owner,
      params.repo,
      params.knownTreeEntry.sha,
    );
    if (blobResult.blob.size > MAX_SOURCE_FILE_BYTES) {
      throw new GitHubContextSecurityError(
        "GITHUB_FILE_TOO_LARGE",
        `File '${safePath}' exceeds the ${MAX_SOURCE_FILE_BYTES / 1024} KB per-file limit.`,
        422,
      );
    }
    return {
      file: decodeAndValidateGitHubTextFile({
        filePath: safePath,
        base64Content: blobResult.blob.content,
        encoding: blobResult.blob.encoding,
      }),
      rateLimit: blobResult.rateLimit,
    };
  }

  // Fallback via /contents/{path}?ref={commitSha} (used when recursive tree truncated or direct lookup)
  const contentResult = await params.client.getContent(
    params.owner,
    params.repo,
    safePath,
    params.commitSha,
  );
  if (contentResult.kind === "dir") {
    throw new GitHubContextSecurityError(
      "GITHUB_UNSAFE_FILE_TYPE",
      `'${safePath}' is a directory, not a file.`,
      400,
    );
  }

  const item = contentResult.item;
  if (item.type === "symlink") {
    throw new GitHubContextSecurityError(
      "GITHUB_UNSAFE_FILE_TYPE",
      `Symlink '${safePath}' is rejected for security.`,
      422,
    );
  }
  if (item.type === "submodule") {
    throw new GitHubContextSecurityError(
      "GITHUB_UNSAFE_FILE_TYPE",
      `Submodule '${safePath}' is excluded from repository context.`,
      422,
    );
  }
  if (item.size > MAX_SOURCE_FILE_BYTES) {
    throw new GitHubContextSecurityError(
      "GITHUB_FILE_TOO_LARGE",
      `File '${safePath}' exceeds the ${MAX_SOURCE_FILE_BYTES / 1024} KB per-file limit.`,
      422,
    );
  }

  if (typeof item.content === "string" && item.content.trim().length > 0) {
    return {
      file: decodeAndValidateGitHubTextFile({
        filePath: safePath,
        base64Content: item.content,
        encoding: item.encoding,
      }),
      rateLimit: contentResult.rateLimit,
    };
  }

  const blobResult = await params.client.getBlob(params.owner, params.repo, item.sha);
  return {
    file: decodeAndValidateGitHubTextFile({
      filePath: safePath,
      base64Content: blobResult.blob.content,
      encoding: blobResult.blob.encoding,
    }),
    rateLimit: blobResult.rateLimit,
  };
}

/**
 * Browses a project's linked GitHub repository tree pinned to a resolved branch commit SHA,
 * filtering unsafe entries and surfacing deterministic relevance suggestions when `prompt` is given.
 */
export async function browseProjectGitHubTree(params: {
  userId: string;
  projectId: string;
  branch?: string;
  path?: string;
  page?: number;
  perPage?: number;
  prompt?: string;
  deps?: GitHubRepoServiceDeps;
}): Promise<{
  repository: SanitizedConnectedRepository;
  branch: string;
  commitSha: string;
  truncated: boolean;
  entries: GitHubTreeEntry[];
  suggestedPaths: string[];
  pagination: GitHubPaginationInfo;
  rateLimit: GitHubRateLimitMeta;
}> {
  const validated = treeBrowseQuerySchema.parse({
    branch: params.branch,
    path: params.path,
    page: params.page,
    perPage: params.perPage,
    prompt: params.prompt,
  });

  const prefixCheck = normalizeOptionalTreePrefix(validated.path);
  if (!prefixCheck.ok) {
    throw new GitHubContextSecurityError("GITHUB_UNSAFE_PATH", prefixCheck.reason, 400);
  }
  const prefix = prefixCheck.prefix;

  const linked = await getProjectConnectedRepository(params.userId, params.projectId);
  if (!linked) {
    throw new GitHubRepoServiceError(
      "PROJECT_REPOSITORY_NOT_LINKED",
      "No GitHub repository is linked to this project.",
      404,
    );
  }

  const targetBranch = validated.branch ?? linked.defaultBranch;
  const client = await resolveClientForUser(params.userId, params.deps);
  const branchInfo = await client.getBranch(linked.owner, linked.name, targetBranch);
  const commitSha = branchInfo.branch.commit.sha;

  const treeRes = await client.getGitTree(linked.owner, linked.name, commitSha, {
    recursive: true,
  });

  let allEntries: GitHubTreeEntry[];
  if (treeRes.truncated && prefix) {
    const dirRes = await client.getContent(linked.owner, linked.name, prefix, commitSha);
    if (dirRes.kind !== "dir") {
      throw new GitHubContextSecurityError(
        "GITHUB_UNSAFE_FILE_TYPE",
        `Path '${prefix}' is not a directory.`,
        400,
      );
    }
    allEntries = dirRes.items.map((item) =>
      classifyTreeEntry({
        path: item.path,
        mode:
          item.type === "symlink"
            ? GIT_MODE_SYMLINK
            : item.type === "submodule"
              ? GIT_MODE_SUBMODULE
              : item.type === "dir"
                ? "040000"
                : "100644",
        type: item.type === "dir" ? "tree" : item.type === "submodule" ? "commit" : "blob",
        sha: item.sha,
        size: item.type === "file" ? item.size : undefined,
      }),
    );
  } else {
    allEntries = treeRes.entries
      .map(classifyTreeEntry)
      .filter((entry) => !prefix || entry.path === prefix || entry.path.startsWith(`${prefix}/`));
  }

  const suggestedPaths = validated.prompt
    ? selectRelevantFilesFromTree({
        entries: allEntries,
        taskPrompt: validated.prompt,
      }).map((entry) => entry.path)
    : [];

  const totalCount = allEntries.length;
  const start = (validated.page - 1) * validated.perPage;
  const pagedEntries = allEntries.slice(start, start + validated.perPage);
  const hasNextPage = start + validated.perPage < totalCount;

  return {
    repository: linked,
    branch: targetBranch,
    commitSha,
    truncated: treeRes.truncated,
    entries: pagedEntries,
    suggestedPaths,
    pagination: {
      page: validated.page,
      perPage: validated.perPage,
      hasNextPage,
      nextPage: hasNextPage ? validated.page + 1 : null,
    },
    rateLimit: treeRes.rateLimit,
  };
}

/**
 * Fetches and validates a single repository file at a pinned branch or commit SHA for preview.
 */
export async function fetchSafeProjectGitHubFile(params: {
  userId: string;
  projectId: string;
  path: string;
  ref?: string;
  deps?: GitHubRepoServiceDeps;
}): Promise<{
  repository: SanitizedConnectedRepository;
  commitSha: string;
  file: SourceContextFile;
  rateLimit: GitHubRateLimitMeta;
}> {
  const validated = singleFileFetchQuerySchema.parse({
    path: params.path,
    ref: params.ref,
  });

  const pathCheck = validateSafeRepoRelativePath(validated.path);
  if (!pathCheck.ok) {
    throw new GitHubContextSecurityError("GITHUB_UNSAFE_PATH", pathCheck.reason, 400);
  }

  const linked = await getProjectConnectedRepository(params.userId, params.projectId);
  if (!linked) {
    throw new GitHubRepoServiceError(
      "PROJECT_REPOSITORY_NOT_LINKED",
      "No GitHub repository is linked to this project.",
      404,
    );
  }

  const client = await resolveClientForUser(params.userId, params.deps);
  const targetRef = validated.ref ?? linked.defaultBranch;
  let commitSha = targetRef;
  if (!/^[a-f0-9]{40,64}$/i.test(targetRef)) {
    const branchInfo = await client.getBranch(linked.owner, linked.name, targetRef);
    commitSha = branchInfo.branch.commit.sha;
  }

  const treeRes = await client.getGitTree(linked.owner, linked.name, commitSha, {
    recursive: true,
  });
  const matchingEntry = treeRes.entries.find((e) => e.path === pathCheck.normalizedPath);
  const knownTreeEntry = matchingEntry ? classifyTreeEntry(matchingEntry) : undefined;

  const fetched = await fetchSingleVerifiedFile({
    client,
    owner: linked.owner,
    repo: linked.name,
    commitSha,
    filePath: pathCheck.normalizedPath,
    knownTreeEntry,
  });

  return {
    repository: linked,
    commitSha,
    file: fetched.file,
    rateLimit: fetched.rateLimit,
  };
}

/**
 * Resolves either explicitly chosen paths or deterministically ranked relevant files from a pinned
 * commit SHA, enforcing all file-count, byte-quota, UTF-8, symlink, submodule, and secret limits.
 */
export async function resolveProjectGitHubContext(params: {
  userId: string;
  projectId: string;
  input: z.input<typeof resolveRepoContextBodySchema>;
  auditContext?: AuditRequestContext;
  deps?: GitHubRepoServiceDeps;
}): Promise<{
  files: SourceContextFile[];
  repositoryContext: PinnedRepositoryContext;
  rateLimit: GitHubRateLimitMeta;
}> {
  const parsed = resolveRepoContextBodySchema.parse(params.input);

  const linked = await getProjectConnectedRepository(params.userId, params.projectId);
  if (!linked) {
    throw new GitHubRepoServiceError(
      "PROJECT_REPOSITORY_NOT_LINKED",
      "No GitHub repository is linked to this project.",
      404,
    );
  }

  const branch = parsed.branch ?? linked.defaultBranch;
  const client = await resolveClientForUser(params.userId, params.deps);
  let commitSha = parsed.commitSha;
  if (!commitSha) {
    const branchInfo = await client.getBranch(linked.owner, linked.name, branch);
    commitSha = branchInfo.branch.commit.sha;
  }

  const existingSet = new Set((parsed.existingPaths ?? []).map((p) => p.trim().toLowerCase()));
  const remainingFileBudget = MAX_SOURCE_FILES - existingSet.size;
  const remainingByteBudget = MAX_TOTAL_SOURCE_BYTES - (parsed.existingBytes ?? 0);

  if (remainingFileBudget <= 0 || remainingByteBudget <= 0) {
    throw new GitHubContextSecurityError(
      "GITHUB_CONTEXT_LIMIT_EXCEEDED",
      `Source context limit already reached (${MAX_SOURCE_FILES} files / ${MAX_TOTAL_SOURCE_BYTES / 1024} KB).`,
      422,
    );
  }

  const treeRes = await client.getGitTree(linked.owner, linked.name, commitSha, {
    recursive: true,
  });
  const classifiedTree = treeRes.entries.map(classifyTreeEntry);
  const treeByPath = new Map(classifiedTree.map((e) => [e.path, e]));

  let targetPaths: string[];
  if (parsed.paths && parsed.paths.length > 0) {
    const deduped: string[] = [];
    const seen = new Set<string>();
    for (const rawPath of parsed.paths) {
      const check = validateSafeRepoRelativePath(rawPath);
      if (!check.ok) {
        throw new GitHubContextSecurityError("GITHUB_UNSAFE_PATH", check.reason, 400);
      }
      const lower = check.normalizedPath.toLowerCase();
      if (!seen.has(lower) && !existingSet.has(lower)) {
        seen.add(lower);
        deduped.push(check.normalizedPath);
      }
    }
    if (deduped.length > remainingFileBudget) {
      throw new GitHubContextSecurityError(
        "GITHUB_CONTEXT_LIMIT_EXCEEDED",
        `Selection exceeds maximum of ${MAX_SOURCE_FILES} source files.`,
        422,
      );
    }
    targetPaths = deduped;
  } else {
    const filteredTree = classifiedTree.filter(
      (entry) => !existingSet.has(entry.path.toLowerCase()),
    );
    targetPaths = selectRelevantFilesFromTree({
      entries: filteredTree,
      taskPrompt: parsed.prompt!,
      maxFiles: remainingFileBudget,
      maxTotalBytes: remainingByteBudget,
    }).map((entry) => entry.path);
  }

  const resolvedFiles: SourceContextFile[] = [];
  let runningBytes = 0;
  let lastRateLimit = treeRes.rateLimit;

  for (const targetPath of targetPaths) {
    const fetched = await fetchSingleVerifiedFile({
      client,
      owner: linked.owner,
      repo: linked.name,
      commitSha,
      filePath: targetPath,
      knownTreeEntry: treeByPath.get(targetPath),
    });
    lastRateLimit = fetched.rateLimit;

    if (runningBytes + fetched.file.sizeBytes > remainingByteBudget) {
      if (parsed.paths && parsed.paths.length > 0) {
        throw new GitHubContextSecurityError(
          "GITHUB_CONTEXT_LIMIT_EXCEEDED",
          `Selected files exceed the ${MAX_TOTAL_SOURCE_BYTES / 1024} KB total source context quota.`,
          422,
        );
      }
      break;
    }

    resolvedFiles.push(fetched.file);
    runningBytes += fetched.file.sizeBytes;
  }

  await recordAuditLog(getDb(), {
    userId: params.userId,
    projectId: params.projectId,
    action: "github.context_selected",
    resourceType: "connected_repository",
    resourceId: linked.id,
    metadata: {
      fullName: linked.fullName,
      branch,
      commitSha,
      fileCount: resolvedFiles.length,
      totalBytes: runningBytes,
      selectedPaths: resolvedFiles.map((f) => f.path),
    },
    context: params.auditContext,
  });

  return {
    files: resolvedFiles,
    repositoryContext: {
      provider: "github",
      repositoryId: linked.id,
      fullName: linked.fullName,
      branch,
      commitSha,
      selectedPaths: resolvedFiles.map((f) => f.path),
    },
    rateLimit: lastRateLimit,
  };
}

/**
 * Verifies pinned repository provenance for run creation so client metadata cannot forge repo IDs,
 * branches, commit SHAs, or substitute arbitrary source bytes under GitHub-claimed file paths.
 */
export async function verifyPinnedRepositoryRunContext(params: {
  userId: string;
  projectId: string;
  repositoryContext: PinnedRepositoryContext;
  clientSourceFiles: SourceContextFile[];
  deps?: GitHubRepoServiceDeps;
}): Promise<{
  sourceFiles: SourceContextFile[];
  repositoryContext: PinnedRepositoryContext;
}> {
  const { repositoryContext } = params;
  const linked = await getProjectConnectedRepository(params.userId, params.projectId);
  if (
    !linked ||
    linked.id !== repositoryContext.repositoryId ||
    linked.fullName.toLowerCase() !== repositoryContext.fullName.toLowerCase()
  ) {
    throw new GitHubContextSecurityError(
      "GITHUB_PROVENANCE_MISMATCH",
      "Pinned repositoryContext does not match the project's active connected GitHub repository.",
      409,
    );
  }

  const normalizedSelectedPaths: string[] = [];
  const selectedKeySet = new Set<string>();
  for (const rawPath of repositoryContext.selectedPaths) {
    const check = validateSafeRepoRelativePath(rawPath);
    if (!check.ok) {
      throw new GitHubContextSecurityError("GITHUB_UNSAFE_PATH", check.reason, 400);
    }
    const lower = check.normalizedPath.toLowerCase();
    if (selectedKeySet.has(lower)) {
      throw new GitHubContextSecurityError(
        "GITHUB_PROVENANCE_MISMATCH",
        `Duplicate selectedPath '${check.normalizedPath}' in repositoryContext is not permitted.`,
        400,
      );
    }
    selectedKeySet.add(lower);
    normalizedSelectedPaths.push(check.normalizedPath);
  }

  const client = await resolveClientForUser(params.userId, params.deps);
  let branchHeadSha: string;
  try {
    const branchInfo = await client.getBranch(linked.owner, linked.name, repositoryContext.branch);
    branchHeadSha = branchInfo.branch.commit.sha;
  } catch (error) {
    if (error instanceof GitHubApiError) {
      if (error.code === "GITHUB_TOKEN_INVALID" || error.code === "GITHUB_RATE_LIMITED") {
        throw error;
      }
      throw new GitHubContextSecurityError(
        "GITHUB_PROVENANCE_MISMATCH",
        `Branch '${repositoryContext.branch}' could not be verified on '${linked.fullName}': ${error.message}`,
        error.code === "GITHUB_API_ERROR" ? error.statusCode : 409,
      );
    }
    throw error;
  }

  let compareStatus: "diverged" | "ahead" | "behind" | "identical";
  let compareBehindBy: number;
  try {
    const compareRes = await client.compareCommits(linked.owner, linked.name, {
      base: repositoryContext.commitSha,
      head: branchHeadSha,
    });
    compareStatus = compareRes.comparison.status;
    compareBehindBy = compareRes.comparison.behind_by;
  } catch (error) {
    if (error instanceof GitHubApiError) {
      if (error.code === "GITHUB_TOKEN_INVALID" || error.code === "GITHUB_RATE_LIMITED") {
        throw error;
      }
      throw new GitHubContextSecurityError(
        "GITHUB_PROVENANCE_MISMATCH",
        `Pinned commit '${repositoryContext.commitSha.slice(0, 7)}' ancestry could not be verified against branch '${repositoryContext.branch}' on '${linked.fullName}': ${error.message}`,
        error.code === "GITHUB_API_ERROR" ? 502 : 409,
      );
    }
    throw error;
  }

  if ((compareStatus !== "ahead" && compareStatus !== "identical") || compareBehindBy !== 0) {
    throw new GitHubContextSecurityError(
      "GITHUB_PROVENANCE_MISMATCH",
      `Pinned commit '${repositoryContext.commitSha.slice(0, 7)}' does not belong to branch '${repositoryContext.branch}' history on '${linked.fullName}' (compare status: ${compareStatus}).`,
      409,
    );
  }

  let treeRes: Awaited<ReturnType<GitHubRestClient["getGitTree"]>>;
  try {
    treeRes = await client.getGitTree(linked.owner, linked.name, repositoryContext.commitSha, {
      recursive: true,
    });
  } catch (error) {
    if (
      error instanceof GitHubApiError &&
      (error.code === "GITHUB_NOT_FOUND" || error.code === "GITHUB_VALIDATION_ERROR")
    ) {
      throw new GitHubContextSecurityError(
        "GITHUB_PROVENANCE_MISMATCH",
        `Commit '${repositoryContext.commitSha}' could not be verified on '${linked.fullName}'.`,
        409,
      );
    }
    throw error;
  }

  const treeByPath = new Map(
    treeRes.entries.map((entry) => {
      const classified = classifyTreeEntry(entry);
      return [classified.path.toLowerCase(), classified] as const;
    }),
  );

  const clientFilesByLower = new Map<string, SourceContextFile>();
  const manualOnlyFiles: SourceContextFile[] = [];
  for (const file of params.clientSourceFiles) {
    const check = validateSafeRepoRelativePath(file.path);
    if (!check.ok) {
      throw new GitHubContextSecurityError("GITHUB_UNSAFE_PATH", check.reason, 400);
    }
    const lower = check.normalizedPath.toLowerCase();
    if (clientFilesByLower.has(lower)) {
      throw new GitHubContextSecurityError(
        "GITHUB_PROVENANCE_MISMATCH",
        `Duplicate source file path '${check.normalizedPath}' is not permitted.`,
        400,
      );
    }
    clientFilesByLower.set(lower, {
      ...file,
      path: check.normalizedPath,
    });
    if (!selectedKeySet.has(lower)) {
      manualOnlyFiles.push({
        ...file,
        path: check.normalizedPath,
      });
    }
  }

  const verifiedRepoFiles: SourceContextFile[] = [];
  for (const targetPath of normalizedSelectedPaths) {
    const knownTreeEntry = treeByPath.get(targetPath.toLowerCase());
    if (!knownTreeEntry && !treeRes.truncated) {
      throw new GitHubContextSecurityError(
        "GITHUB_PROVENANCE_MISMATCH",
        `Selected path '${targetPath}' does not exist at commit '${repositoryContext.commitSha.slice(0, 7)}' in '${linked.fullName}'.`,
        409,
      );
    }

    let fetched: { file: SourceContextFile; rateLimit: GitHubRateLimitMeta };
    try {
      fetched = await fetchSingleVerifiedFile({
        client,
        owner: linked.owner,
        repo: linked.name,
        commitSha: repositoryContext.commitSha,
        filePath: targetPath,
        knownTreeEntry,
      });
    } catch (error) {
      if (error instanceof GitHubApiError && error.code === "GITHUB_NOT_FOUND") {
        throw new GitHubContextSecurityError(
          "GITHUB_PROVENANCE_MISMATCH",
          `Selected path '${targetPath}' does not exist at commit '${repositoryContext.commitSha.slice(0, 7)}' in '${linked.fullName}'.`,
          409,
        );
      }
      throw error;
    }

    const clientSupplied = clientFilesByLower.get(targetPath.toLowerCase());
    if (clientSupplied) {
      const normalizedClientHash = sha256Hex(clientSupplied.content.replace(/\r\n/g, "\n"));
      const verifiedHash = sha256Hex(fetched.file.content);
      if (normalizedClientHash !== verifiedHash) {
        throw new GitHubContextSecurityError(
          "GITHUB_PROVENANCE_MISMATCH",
          `Client-supplied source content for '${targetPath}' does not match pinned commit '${repositoryContext.commitSha.slice(0, 7)}' of '${linked.fullName}'.`,
          409,
        );
      }
    }

    verifiedRepoFiles.push(fetched.file);
  }

  const combinedFiles = [...verifiedRepoFiles, ...manualOnlyFiles];
  if (combinedFiles.length > MAX_SOURCE_FILES) {
    throw new GitHubContextSecurityError(
      "GITHUB_CONTEXT_LIMIT_EXCEEDED",
      `Combined repository and manual source files cannot exceed ${MAX_SOURCE_FILES} files.`,
      422,
    );
  }

  const totalCombinedBytes = combinedFiles.reduce(
    (sum, file) => sum + measureUtf8Bytes(file.content),
    0,
  );
  if (totalCombinedBytes > MAX_TOTAL_SOURCE_BYTES) {
    throw new GitHubContextSecurityError(
      "GITHUB_CONTEXT_LIMIT_EXCEEDED",
      `Combined repository and manual source context exceeds the ${MAX_TOTAL_SOURCE_BYTES / 1024} KB limit.`,
      422,
    );
  }

  return {
    sourceFiles: combinedFiles,
    repositoryContext: {
      provider: "github",
      repositoryId: linked.id,
      fullName: linked.fullName,
      branch: repositoryContext.branch,
      commitSha: repositoryContext.commitSha,
      selectedPaths: verifiedRepoFiles.map((file) => file.path),
    },
  };
}
