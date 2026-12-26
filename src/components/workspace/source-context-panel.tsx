"use client";

import { useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Eye,
  FileCode2,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  Plus,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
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
import type {
  GitHubPaginationInfo,
  GitHubTreeEntry,
  PinnedRepositoryContext,
  SanitizedConnectedRepository,
} from "@/types/platform";

interface SourceContextPanelProps {
  files: SourceContextFile[];
  onChange: (nextFiles: SourceContextFile[]) => void;
  disabled?: boolean;
  projectId?: string;
  linkedRepository?: SanitizedConnectedRepository | null;
  taskPrompt?: string;
  repositoryContext?: PinnedRepositoryContext | null;
  onRepositoryContextChange?: (nextContext: PinnedRepositoryContext | null) => void;
}

export function SourceContextPanel({
  files,
  onChange,
  disabled,
  projectId,
  linkedRepository,
  taskPrompt,
  repositoryContext,
  onRepositoryContextChange,
}: SourceContextPanelProps) {
  const [draftPath, setDraftPath] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [expandedPath, setExpandedPath] = useState<string | null>(null);

  const [treeEntries, setTreeEntries] = useState<GitHubTreeEntry[]>([]);
  const [treeBranch, setTreeBranch] = useState<string | null>(null);
  const [treeCommitSha, setTreeCommitSha] = useState<string | null>(null);
  const [treeTruncated, setTreeTruncated] = useState(false);
  const [treePagination, setTreePagination] = useState<GitHubPaginationInfo>({
    page: 1,
    perPage: 25,
    hasNextPage: false,
    nextPage: null,
  });
  const [treePrefix, setTreePrefix] = useState("");
  const [treeFilter, setTreeFilter] = useState("");
  const [suggestedPaths, setSuggestedPaths] = useState<string[]>([]);
  const [previewedRepoFile, setPreviewedRepoFile] = useState<SourceContextFile | null>(null);
  const [repoAttachedPaths, setRepoAttachedPaths] = useState<string[]>([]);
  const [repoActionLoading, setRepoActionLoading] = useState<
    "tree" | "auto" | "file" | "attach" | null
  >(null);

  const totalBytes = files.reduce((sum, file) => sum + file.sizeBytes, 0);
  const detectedLanguage = draftPath.trim() ? detectLanguageFromPath(draftPath) : "plaintext";
  const activeRepoPaths = repoAttachedPaths.filter((path) =>
    files.some((file) => file.path.toLowerCase() === path.toLowerCase()),
  );

  function syncPinnedPaths(nextRepoPaths: string[], pinOverride?: PinnedRepositoryContext | null) {
    if (!onRepositoryContextChange) {
      return;
    }
    const basePin = pinOverride !== undefined ? pinOverride : repositoryContext;
    if (!basePin) {
      return;
    }
    onRepositoryContextChange({
      ...basePin,
      selectedPaths: nextRepoPaths,
    });
  }

  function handleAddFile() {
    setValidationError(null);

    if (files.length >= MAX_SOURCE_FILES) {
      setValidationError(`Limit reached: maximum ${MAX_SOURCE_FILES} source files allowed.`);
      return;
    }

    const pathCheck = validateSafeRepoRelativePath(draftPath);
    if (!pathCheck.ok) {
      setValidationError(pathCheck.reason);
      return;
    }

    if (files.some((item) => item.path.toLowerCase() === pathCheck.normalizedPath.toLowerCase())) {
      setValidationError(`File '${pathCheck.normalizedPath}' is already attached.`);
      return;
    }

    const contentCheck = validateSourceFileContent(draftContent, pathCheck.normalizedPath);
    if (!contentCheck.ok) {
      setValidationError(contentCheck.reason);
      return;
    }

    if (totalBytes + contentCheck.sizeBytes > MAX_TOTAL_SOURCE_BYTES) {
      setValidationError(
        `Adding this file exceeds the ${MAX_TOTAL_SOURCE_BYTES / 1024} KB total source context quota.`,
      );
      return;
    }

    const normalizedContent = draftContent.replace(/\r\n/g, "\n");
    const nextFile: SourceContextFile = {
      path: pathCheck.normalizedPath,
      content: normalizedContent,
      language: detectLanguageFromPath(pathCheck.normalizedPath),
      sizeBytes: measureUtf8Bytes(normalizedContent),
    };

    const nextFiles = [...files, nextFile];
    onChange(nextFiles);
    setDraftPath("");
    setDraftContent("");
  }

  function handleRemoveFile(targetPath: string) {
    setValidationError(null);
    const nextFiles = files.filter((file) => file.path !== targetPath);
    const nextRepoPaths = repoAttachedPaths.filter(
      (path) => path.toLowerCase() !== targetPath.toLowerCase(),
    );
    setRepoAttachedPaths(nextRepoPaths);
    onChange(nextFiles);
    syncPinnedPaths(nextRepoPaths);
    if (expandedPath === targetPath) {
      setExpandedPath(null);
    }
  }

  async function handleBrowseTree(targetPage = 1) {
    if (!projectId || !linkedRepository) {
      return;
    }
    setValidationError(null);
    setRepoActionLoading("tree");
    try {
      const search = new URLSearchParams({
        branch: linkedRepository.defaultBranch,
        page: String(targetPage),
        perPage: String(treePagination.perPage),
      });
      if (treePrefix.trim()) {
        search.set("path", treePrefix.trim());
      }
      if (taskPrompt && taskPrompt.trim().length >= 3) {
        search.set("prompt", taskPrompt.trim().slice(0, 1500));
      }

      const response = await fetch(`/api/projects/${projectId}/github/tree?${search.toString()}`, {
        method: "GET",
        cache: "no-store",
      });
      const data = (await response.json()) as {
        branch?: string;
        commitSha?: string;
        truncated?: boolean;
        entries?: GitHubTreeEntry[];
        suggestedPaths?: string[];
        pagination?: GitHubPaginationInfo;
        error?: string;
      };

      if (!response.ok || !data.entries || !data.commitSha || !data.pagination) {
        setValidationError(data.error ?? "Failed to load GitHub repository tree.");
        return;
      }

      setTreeEntries(data.entries);
      setTreeBranch(data.branch ?? linkedRepository.defaultBranch);
      setTreeCommitSha(data.commitSha);
      setTreeTruncated(Boolean(data.truncated));
      setTreePagination(data.pagination);
      setSuggestedPaths(data.suggestedPaths ?? []);

      if (onRepositoryContextChange) {
        onRepositoryContextChange({
          provider: "github",
          repositoryId: linkedRepository.id,
          fullName: linkedRepository.fullName,
          branch: data.branch ?? linkedRepository.defaultBranch,
          commitSha: data.commitSha,
          selectedPaths: activeRepoPaths,
        });
      }
    } catch {
      setValidationError("Network error while browsing GitHub repository tree.");
    } finally {
      setRepoActionLoading(null);
    }
  }

  async function handlePreviewRepoFile(filePath: string) {
    if (!projectId || !linkedRepository) {
      return;
    }
    setValidationError(null);
    setRepoActionLoading("file");
    try {
      const search = new URLSearchParams({
        path: filePath,
        ref: treeCommitSha ?? repositoryContext?.commitSha ?? linkedRepository.defaultBranch,
      });
      const response = await fetch(`/api/projects/${projectId}/github/file?${search.toString()}`, {
        method: "GET",
        cache: "no-store",
      });
      const data = (await response.json()) as {
        file?: SourceContextFile;
        commitSha?: string;
        error?: string;
      };
      if (!response.ok || !data.file) {
        setValidationError(data.error ?? `Failed to preview '${filePath}'.`);
        return;
      }
      setPreviewedRepoFile(data.file);
      if (data.commitSha && !treeCommitSha) {
        setTreeCommitSha(data.commitSha);
      }
    } catch {
      setValidationError(`Network error while previewing '${filePath}'.`);
    } finally {
      setRepoActionLoading(null);
    }
  }

  async function handleResolvePaths(targetPaths?: string[]) {
    if (!projectId || !linkedRepository) {
      return;
    }
    setValidationError(null);
    setRepoActionLoading(targetPaths ? "attach" : "auto");

    try {
      const response = await fetch(`/api/projects/${projectId}/github/context`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          branch: treeBranch ?? repositoryContext?.branch ?? linkedRepository.defaultBranch,
          commitSha: treeCommitSha ?? repositoryContext?.commitSha,
          ...(targetPaths
            ? { paths: targetPaths }
            : { prompt: taskPrompt?.trim() || "source repository implementation" }),
          existingPaths: files.map((f) => f.path),
          existingBytes: totalBytes,
        }),
      });
      const data = (await response.json()) as {
        files?: SourceContextFile[];
        repositoryContext?: PinnedRepositoryContext;
        error?: string;
      };

      if (!response.ok || !data.files || !data.repositoryContext) {
        setValidationError(data.error ?? "Failed to resolve GitHub repository context files.");
        return;
      }

      const deduped = [...files];
      const nextRepoPaths = [...activeRepoPaths];
      for (const incoming of data.files) {
        if (
          !deduped.some((existing) => existing.path.toLowerCase() === incoming.path.toLowerCase())
        ) {
          deduped.push(incoming);
        }
        if (
          !nextRepoPaths.some((existing) => existing.toLowerCase() === incoming.path.toLowerCase())
        ) {
          nextRepoPaths.push(incoming.path);
        }
      }

      setRepoAttachedPaths(nextRepoPaths);
      onChange(deduped);
      setTreeBranch(data.repositoryContext.branch);
      setTreeCommitSha(data.repositoryContext.commitSha);
      syncPinnedPaths(nextRepoPaths, data.repositoryContext);
    } catch {
      setValidationError("Network error while fetching GitHub context files.");
    } finally {
      setRepoActionLoading(null);
    }
  }

  const visibleEntries = treeEntries.filter((entry) => {
    if (!treeFilter.trim()) {
      return true;
    }
    return entry.path.toLowerCase().includes(treeFilter.trim().toLowerCase());
  });

  const activePinnedSha = repositoryContext?.commitSha ?? treeCommitSha;

  return (
    <div className="space-y-4 rounded-lg border border-border/80 bg-background/50 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <FileCode2 className="size-4 text-primary" aria-hidden="true" />
          <div>
            <p className="text-xs font-semibold text-foreground">
              Source Context (GitHub Repository or Manual Snippets)
            </p>
            <p className="text-[11px] text-muted-foreground">
              Attach up to {MAX_SOURCE_FILES} verified source files ({MAX_TOTAL_SOURCE_BYTES / 1024}{" "}
              KB max) for AI agents.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-muted-foreground">
          <Badge variant="outline" className="font-mono text-[10px]">
            {files.length} / {MAX_SOURCE_FILES} files
          </Badge>
          <Badge variant="outline" className="font-mono text-[10px]">
            {(totalBytes / 1024).toFixed(1)} / {MAX_TOTAL_SOURCE_BYTES / 1024} KB
          </Badge>
        </div>
      </div>

      {/* Linked GitHub Repository Context Browser (Phase D3) */}
      {projectId && linkedRepository ? (
        <div className="space-y-3 rounded-md border border-border/70 bg-card/60 p-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <FolderGit2 className="size-4 text-primary" aria-hidden="true" />
              <span className="font-mono font-semibold text-foreground">
                {linkedRepository.fullName}
              </span>
              <Badge variant="outline" className="gap-1 font-mono text-[10px]">
                <GitBranch className="size-3" aria-hidden="true" />
                {treeBranch ?? repositoryContext?.branch ?? linkedRepository.defaultBranch}
              </Badge>
              {activePinnedSha ? (
                <Badge
                  variant="outline"
                  className="gap-1 border-emerald-500/40 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                >
                  <GitCommitHorizontal className="size-3" aria-hidden="true" />
                  Pinned: {activePinnedSha.slice(0, 7)}
                </Badge>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={disabled || repoActionLoading !== null}
                onClick={() => void handleBrowseTree(1)}
              >
                {repoActionLoading === "tree" ? (
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                ) : (
                  <Search className="size-3" aria-hidden="true" />
                )}
                Browse Tree
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                disabled={
                  disabled ||
                  repoActionLoading !== null ||
                  files.length >= MAX_SOURCE_FILES ||
                  !taskPrompt ||
                  taskPrompt.trim().length < 3
                }
                onClick={() => void handleResolvePaths()}
              >
                {repoActionLoading === "auto" ? (
                  <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                ) : (
                  <Sparkles className="size-3" aria-hidden="true" />
                )}
                Auto-Select Relevant
              </Button>
            </div>
          </div>

          {treeTruncated ? (
            <p className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-200">
              GitHub truncated the recursive repository tree due to size. Enter a directory path
              prefix below (for example <code className="font-mono">src/server</code>) and click{" "}
              <span className="font-medium">Browse Tree</span> to inspect subdirectories.
            </p>
          ) : null}

          {treeEntries.length > 0 ? (
            <div className="space-y-2">
              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  type="text"
                  value={treePrefix}
                  onChange={(event) => setTreePrefix(event.target.value)}
                  placeholder="Optional path prefix (e.g. src/lib)"
                  disabled={disabled}
                  className="h-7 font-mono text-[11px]"
                />
                <Input
                  type="search"
                  value={treeFilter}
                  onChange={(event) => setTreeFilter(event.target.value)}
                  placeholder="Filter loaded tree paths..."
                  disabled={disabled}
                  className="h-7 text-[11px]"
                />
              </div>

              {suggestedPaths.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1 text-[10px] text-muted-foreground">
                  <span>Suggested:</span>
                  {suggestedPaths.slice(0, 5).map((path) => (
                    <code
                      key={path}
                      className="rounded border border-primary/30 bg-primary/10 px-1.5 py-0.5 font-mono text-primary"
                    >
                      {path}
                    </code>
                  ))}
                </div>
              ) : null}

              <div className="max-h-48 space-y-1 overflow-auto rounded border border-border/70 bg-background/70 p-2">
                {visibleEntries.map((entry) => {
                  const isAttached = files.some(
                    (f) => f.path.toLowerCase() === entry.path.toLowerCase(),
                  );
                  return (
                    <div
                      key={`${entry.type}:${entry.path}`}
                      className="flex flex-wrap items-center justify-between gap-2 rounded px-2 py-1 text-[11px] hover:bg-accent/40"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <code className="truncate font-mono text-foreground">{entry.path}</code>
                        {entry.type !== "blob" ? (
                          <Badge variant="outline" className="font-mono text-[9px]">
                            {entry.type}
                          </Badge>
                        ) : typeof entry.sizeBytes === "number" ? (
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {(entry.sizeBytes / 1024).toFixed(1)} KB
                          </span>
                        ) : null}
                        {entry.exclusionReason ? (
                          <span className="truncate text-[10px] text-amber-300/90">
                            {entry.exclusionReason}
                          </span>
                        ) : null}
                      </div>

                      {entry.selectable ? (
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            disabled={disabled || repoActionLoading !== null}
                            onClick={() => void handlePreviewRepoFile(entry.path)}
                          >
                            <Eye className="size-3" aria-hidden="true" />
                            Preview
                          </Button>
                          {isAttached ? (
                            <Button
                              type="button"
                              size="xs"
                              variant="secondary"
                              disabled={disabled}
                              onClick={() => handleRemoveFile(entry.path)}
                            >
                              <Check className="size-3 text-emerald-400" aria-hidden="true" />
                              Attached
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              disabled={
                                disabled ||
                                repoActionLoading !== null ||
                                files.length >= MAX_SOURCE_FILES
                              }
                              onClick={() => void handleResolvePaths([entry.path])}
                            >
                              <Plus className="size-3" aria-hidden="true" />
                              Attach
                            </Button>
                          )}
                        </div>
                      ) : null}
                    </div>
                  );
                })}
              </div>

              <div className="flex items-center justify-between text-[10px] text-muted-foreground">
                <span>Tree page {treePagination.page}</span>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={treePagination.page <= 1 || repoActionLoading !== null}
                    onClick={() => void handleBrowseTree(treePagination.page - 1)}
                  >
                    <ChevronLeft className="size-3" aria-hidden="true" />
                    Prev
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={!treePagination.hasNextPage || repoActionLoading !== null}
                    onClick={() =>
                      void handleBrowseTree(treePagination.nextPage ?? treePagination.page + 1)
                    }
                  >
                    Next
                    <ChevronRight className="size-3" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </div>
          ) : null}

          {previewedRepoFile ? (
            <div className="space-y-1.5 rounded border border-border/70 bg-background/80 p-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <code className="font-mono text-[11px] font-semibold">
                    {previewedRepoFile.path}
                  </code>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {(previewedRepoFile.sizeBytes / 1024).toFixed(1)} KB
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={
                      disabled ||
                      repoActionLoading !== null ||
                      files.some(
                        (f) => f.path.toLowerCase() === previewedRepoFile.path.toLowerCase(),
                      ) ||
                      files.length >= MAX_SOURCE_FILES
                    }
                    onClick={() => void handleResolvePaths([previewedRepoFile.path])}
                  >
                    Attach File
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => setPreviewedRepoFile(null)}
                  >
                    Close
                  </Button>
                </div>
              </div>
              <pre className="max-h-44 overflow-auto rounded border border-border/60 bg-card/70 p-2 font-mono text-[11px] leading-relaxed">
                {previewedRepoFile.content}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Manual Source Snippet Input */}
      <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <Label htmlFor="source-context-path" className="text-xs">
              Manual File Path
            </Label>
            <span className="font-mono text-[10px] text-muted-foreground">
              Language: {detectedLanguage} · max {MAX_SOURCE_FILE_BYTES / 1024} KB/file
            </span>
          </div>
          <Input
            id="source-context-path"
            type="text"
            placeholder="src/lib/password-reset.ts"
            value={draftPath}
            onChange={(event) => setDraftPath(event.target.value)}
            disabled={disabled}
            className="h-8 font-mono text-xs"
          />
        </div>

        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={handleAddFile}
          disabled={disabled || !draftPath.trim() || !draftContent.trim()}
          className="h-8"
        >
          <Plus className="size-3.5" aria-hidden="true" />
          Add File
        </Button>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor="source-context-content" className="text-xs">
          Source Code
        </Label>
        <Textarea
          id="source-context-content"
          rows={4}
          placeholder="Paste TypeScript/JavaScript source code here. Credentials (.env, keys, tokens) and binaries are blocked."
          value={draftContent}
          onChange={(event) => setDraftContent(event.target.value)}
          disabled={disabled}
          className="font-mono text-xs"
        />
      </div>

      {validationError ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{validationError}</span>
        </div>
      ) : null}

      {files.length > 0 ? (
        <div className="space-y-2 pt-1">
          {files.map((file) => {
            const isExpanded = expandedPath === file.path;
            return (
              <div
                key={file.path}
                className="rounded-md border border-border/70 bg-card/80 px-3 py-2 text-xs"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <code className="truncate font-mono text-[11px] text-foreground">
                      {file.path}
                    </code>
                    <Badge
                      variant="outline"
                      className="font-mono text-[10px] text-muted-foreground"
                    >
                      {file.language}
                    </Badge>
                    <span className="font-mono text-[10px] text-muted-foreground">
                      {(file.sizeBytes / 1024).toFixed(1)} KB
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setExpandedPath(isExpanded ? null : file.path)}
                    >
                      {isExpanded ? (
                        <>
                          <ChevronUp className="size-3" aria-hidden="true" />
                          Hide
                        </>
                      ) : (
                        <>
                          <ChevronDown className="size-3" aria-hidden="true" />
                          Preview
                        </>
                      )}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={disabled}
                      onClick={() => handleRemoveFile(file.path)}
                      aria-label={`Remove ${file.path}`}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="size-3" aria-hidden="true" />
                    </Button>
                  </div>
                </div>
                {isExpanded ? (
                  <pre className="mt-2 max-h-48 overflow-auto rounded border border-border/60 bg-background/80 p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
                    {file.content}
                  </pre>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      <p className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        <ShieldCheck className="size-3.5 shrink-0 text-emerald-400" aria-hidden="true" />
        Attached files are fenced as untrusted data in AI prompts. Symlinks, submodules, binaries,
        and secret files are rejected automatically.
      </p>
    </div>
  );
}
