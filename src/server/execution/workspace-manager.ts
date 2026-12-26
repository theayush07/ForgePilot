import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { computeDiffPreview, type PatchOperation } from "@/lib/diff-utils";
import {
  detectSecretInContent,
  measureUtf8Bytes,
  validateSafeRepoRelativePath,
} from "@/lib/source-context";

export const DEFAULT_MAX_WORKSPACE_FILE_BYTES = 20 * 1024 * 1024; // 20 MB per file
export const DEFAULT_MAX_WORKSPACE_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MB workspace cap
export const DEFAULT_MAX_WORKSPACE_FILES = 100;

export interface WorkspaceSourceInput {
  path: string;
  content: string;
  expectedBaseSha256?: string;
}

export interface WorkspacePatchInput {
  id: string;
  filePath: string;
  operation: PatchOperation;
  unifiedDiff: string;
  expectedBaseSha256?: string;
  expectedProposedSha256?: string;
}

export interface WorkspaceManifest {
  fileCount: number;
  totalBytes: number;
  appliedPatchCount: number;
  baseHashes: Record<string, string>;
  finalHashes: Record<string, string>;
  bundleDigest: string;
}

export interface DisposableWorkspace {
  workspacePath: string;
  manifest: WorkspaceManifest;
  cleanup: () => Promise<void>;
}

export class WorkspaceValidationError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code = "WORKSPACE_VALIDATION_FAILED", statusCode = 422) {
    super(message);
    this.name = "WorkspaceValidationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function assertValidTextEntry(content: string, filePath: string, maxFileBytes: number): number {
  if (content.includes("\u0000")) {
    throw new WorkspaceValidationError(
      `File "${filePath}" contains NUL binary bytes and cannot be placed in execution workspace.`,
      "BINARY_FILE_REJECTED",
    );
  }
  const controlMatches = content.match(/[\u0001-\u0008\u000E-\u001F\u007F]/g);
  if (controlMatches && controlMatches.length > 0) {
    throw new WorkspaceValidationError(
      `File "${filePath}" contains disallowed non-printable control characters.`,
      "BINARY_FILE_REJECTED",
    );
  }

  const secret = detectSecretInContent(content);
  if (secret) {
    throw new WorkspaceValidationError(
      `File "${filePath}" contains potential secret material (${secret}) and was excluded.`,
      "SECRET_DETECTED_IN_WORKSPACE",
    );
  }

  const sizeBytes = measureUtf8Bytes(content);
  if (sizeBytes > maxFileBytes) {
    throw new WorkspaceValidationError(
      `File "${filePath}" (${sizeBytes} bytes) exceeds maximum per-file limit (${maxFileBytes} bytes).`,
      "WORKSPACE_FILE_TOO_LARGE",
    );
  }
  return sizeBytes;
}

function assertSafeRelativeWorkspacePath(rawPath: string): string {
  const checked = validateSafeRepoRelativePath(rawPath);
  if (!checked.ok) {
    throw new WorkspaceValidationError(
      `Unsafe workspace path "${rawPath}": ${checked.reason}`,
      "UNSAFE_WORKSPACE_PATH",
    );
  }

  const normalized = checked.normalizedPath;
  const segments = normalized.split("/");
  const baseName = segments[segments.length - 1]?.toLowerCase() ?? "";

  if (
    baseName === "docker.sock" ||
    baseName.endsWith(".sock") ||
    segments.some((s) => {
      const lower = s.toLowerCase();
      return lower === ".ssh" || lower === ".gnupg" || lower === ".docker";
    })
  ) {
    throw new WorkspaceValidationError(
      `Sensitive file path "${normalized}" is forbidden in execution workspace.`,
      "SENSITIVE_PATH_FORBIDDEN",
    );
  }

  return normalized;
}

async function assertNoSymlinksAlongPath(rootDir: string, relativePath: string): Promise<void> {
  const parts = relativePath.split("/").filter(Boolean);
  let current = rootDir;
  for (let i = 0; i < parts.length; i += 1) {
    current = path.join(current, parts[i]!);
    try {
      const stats = await lstat(current);
      if (stats.isSymbolicLink()) {
        throw new WorkspaceValidationError(
          `Symbolic links are strictly forbidden in execution workspace: "${relativePath}".`,
          "SYMLINK_REJECTED",
        );
      }
      if (i < parts.length - 1 && !stats.isDirectory()) {
        throw new WorkspaceValidationError(
          `Path collision at parent segment "${parts[i]!}" for "${relativePath}".`,
          "WORKSPACE_PATH_COLLISION",
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        continue;
      }
      throw err;
    }
  }
}

/**
 * Prepares an isolated temporary directory from verified source snapshots and ordered patches,
 * verifying base and final SHA-256 digests and failing closed on stale, secret, symlink, or mismatched data.
 */
export async function prepareDisposableWorkspace(params: {
  baseTempDir?: string;
  sourceFiles: ReadonlyArray<WorkspaceSourceInput>;
  patches: ReadonlyArray<WorkspacePatchInput>;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  directoryMode?: number;
}): Promise<DisposableWorkspace> {
  const maxFileBytes = Math.min(
    params.maxFileBytes ?? DEFAULT_MAX_WORKSPACE_FILE_BYTES,
    DEFAULT_MAX_WORKSPACE_FILE_BYTES,
  );
  const maxTotalBytes = Math.min(
    params.maxTotalBytes ?? DEFAULT_MAX_WORKSPACE_TOTAL_BYTES,
    DEFAULT_MAX_WORKSPACE_TOTAL_BYTES,
  );
  const maxFiles = Math.min(
    params.maxFiles ?? DEFAULT_MAX_WORKSPACE_FILES,
    DEFAULT_MAX_WORKSPACE_FILES,
  );

  const fileMap = new Map<string, { path: string; content: string }>();
  const baseHashes: Record<string, string> = {};

  for (const file of params.sourceFiles) {
    const safePath = assertSafeRelativeWorkspacePath(file.path);
    const key = safePath.toLowerCase();
    if (fileMap.has(key)) {
      throw new WorkspaceValidationError(
        `Duplicate source file "${safePath}" in workspace snapshot.`,
        "DUPLICATE_WORKSPACE_FILE",
      );
    }

    assertValidTextEntry(file.content, safePath, maxFileBytes);
    const digest = sha256Hex(file.content);
    if (file.expectedBaseSha256 && file.expectedBaseSha256 !== digest) {
      throw new WorkspaceValidationError(
        `Stale source snapshot for "${safePath}": base SHA-256 mismatch.`,
        "STALE_SOURCE_SNAPSHOT",
        409,
      );
    }

    fileMap.set(key, { path: safePath, content: file.content });
    baseHashes[safePath] = digest;
  }

  let appliedPatchCount = 0;
  for (const patch of params.patches) {
    const safePath = assertSafeRelativeWorkspacePath(patch.filePath);
    const key = safePath.toLowerCase();
    const diffSecret = detectSecretInContent(patch.unifiedDiff);
    if (diffSecret) {
      throw new WorkspaceValidationError(
        `Patch "${patch.id}" for "${safePath}" contains potential ${diffSecret}.`,
        "SECRET_DETECTED_IN_PATCH",
      );
    }

    const existing = fileMap.get(key) ?? null;
    if (patch.operation === "create" && existing !== null) {
      throw new WorkspaceValidationError(
        `Patch "${patch.id}" conflicts with existing file "${safePath}" during create.`,
        "PATCH_CONFLICT",
        409,
      );
    }
    if (patch.operation !== "create" && existing === null) {
      throw new WorkspaceValidationError(
        `Patch "${patch.id}" (${patch.operation}) missing baseline snapshot for "${safePath}".`,
        "STALE_SOURCE_SNAPSHOT",
        409,
      );
    }

    if (patch.expectedBaseSha256) {
      const actualBaseDigest = existing ? sha256Hex(existing.content) : null;
      if (actualBaseDigest !== patch.expectedBaseSha256) {
        throw new WorkspaceValidationError(
          `Stale patch "${patch.id}" for "${safePath}": base content hash mismatch.`,
          "STALE_PATCH_HASH_MISMATCH",
          409,
        );
      }
    }

    const preview = computeDiffPreview({
      originalContent: patch.operation === "create" ? null : existing!.content,
      operation: patch.operation,
      unifiedDiff: patch.unifiedDiff,
    });

    if (!preview.appliedCleanly) {
      throw new WorkspaceValidationError(
        `Patch "${patch.id}" failed strict diff verification for "${safePath}": ${preview.rejectionReason ?? "hunk mismatch"}.`,
        "STALE_OR_MALFORMED_PATCH",
        409,
      );
    }

    if (patch.operation === "delete") {
      fileMap.delete(key);
    } else {
      assertValidTextEntry(preview.proposedContent, safePath, maxFileBytes);
      if (
        patch.expectedProposedSha256 &&
        sha256Hex(preview.proposedContent) !== patch.expectedProposedSha256
      ) {
        throw new WorkspaceValidationError(
          `Final content digest mismatch after applying patch "${patch.id}" to "${safePath}".`,
          "PROPOSED_HASH_MISMATCH",
          409,
        );
      }
      fileMap.set(key, { path: safePath, content: preview.proposedContent });
    }
    appliedPatchCount += 1;
  }

  const finalEntries = Array.from(fileMap.values()).sort((a, b) => a.path.localeCompare(b.path));
  if (finalEntries.length > maxFiles) {
    throw new WorkspaceValidationError(
      `Workspace contains ${finalEntries.length} files, exceeding max limit (${maxFiles}).`,
      "WORKSPACE_TOO_MANY_FILES",
    );
  }

  let totalBytes = 0;
  const inMemoryFinalHashes: Record<string, string> = {};
  for (const entry of finalEntries) {
    totalBytes += measureUtf8Bytes(entry.content);
    if (totalBytes > maxTotalBytes) {
      throw new WorkspaceValidationError(
        `Workspace size (${totalBytes} bytes) exceeds limit (${maxTotalBytes} bytes).`,
        "WORKSPACE_SIZE_EXCEEDED",
      );
    }
    inMemoryFinalHashes[entry.path] = sha256Hex(entry.content);
  }

  const parentTempRoot = params.baseTempDir ?? os.tmpdir();
  const workspacePath = await mkdtemp(path.join(parentTempRoot, "forgepilot-exec-"));
  const resolvedRoot = path.resolve(workspacePath);

  // Ensure non-root container user (e.g., 1000:1000 inside VirtioFS/Linux mount) can access workspace
  await chmod(resolvedRoot, params.directoryMode ?? 0o777);

  let cleanedUp = false;
  const cleanup = async (): Promise<void> => {
    if (cleanedUp) return;
    cleanedUp = true;
    await rm(resolvedRoot, { recursive: true, force: true });
  };

  try {
    const finalHashes: Record<string, string> = {};

    for (const entry of finalEntries) {
      const targetPath = path.resolve(resolvedRoot, entry.path);
      if (targetPath !== resolvedRoot && !targetPath.startsWith(`${resolvedRoot}${path.sep}`)) {
        throw new WorkspaceValidationError(
          `Resolved path "${targetPath}" escapes disposable workspace root.`,
          "UNSAFE_WORKSPACE_PATH",
        );
      }

      const parentDir = path.dirname(targetPath);
      await assertNoSymlinksAlongPath(resolvedRoot, entry.path);
      await mkdir(parentDir, { recursive: true, mode: 0o755 });
      await assertNoSymlinksAlongPath(resolvedRoot, entry.path);

      await writeFile(targetPath, entry.content, { encoding: "utf8", mode: 0o644 });
      const writtenBytes = await readFile(targetPath);
      const diskDigest = sha256Hex(writtenBytes);
      if (diskDigest !== inMemoryFinalHashes[entry.path]) {
        throw new WorkspaceValidationError(
          `Written workspace file "${entry.path}" failed SHA-256 verification.`,
          "WORKSPACE_INTEGRITY_FAILED",
        );
      }
      finalHashes[entry.path] = diskDigest;
    }

    const bundleDigest = sha256Hex(
      JSON.stringify({
        baseHashes,
        patchIds: params.patches.map((p) => p.id),
        finalHashes,
      }),
    );

    return {
      workspacePath: resolvedRoot,
      manifest: {
        fileCount: finalEntries.length,
        totalBytes,
        appliedPatchCount,
        baseHashes,
        finalHashes,
        bundleDigest,
      },
      cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}
