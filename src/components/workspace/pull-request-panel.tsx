"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Loader2,
  RefreshCw,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { GitHubPullRequestOverview, GitHubPullRequestRecord } from "@/types/platform";

interface PullRequestPanelProps {
  runId: string;
  /** Bump whenever D4 branch publishing completes or approval state changes. */
  publishSignal?: number;
}

function getPrStateBadgeClass(state: GitHubPullRequestRecord["prState"]): string {
  switch (state) {
    case "open":
      return "border-emerald-500/40 bg-emerald-500/10 text-emerald-300";
    case "merged":
      return "border-purple-500/40 bg-purple-500/10 text-purple-300";
    case "closed":
      return "border-rose-500/40 bg-rose-500/10 text-rose-300";
    default:
      return "border-border text-muted-foreground";
  }
}

export function PullRequestPanel({ runId, publishSignal = 0 }: PullRequestPanelProps) {
  const [overview, setOverview] = useState<GitHubPullRequestOverview | null>(null);
  const [titleInput, setTitleInput] = useState("");
  const [showBodyPreview, setShowBodyPreview] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [reusedNotice, setReusedNotice] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadOverview = useCallback(
    async (syncRemote = false) => {
      if (syncRemote) {
        setIsSyncing(true);
      } else {
        setIsLoading(true);
      }
      setErrorMessage(null);
      try {
        const suffix = syncRemote ? "?sync=true" : "";
        const response = await fetch(`/api/runs/${runId}/pull-request${suffix}`, {
          cache: "no-store",
        });
        const data = (await response.json()) as {
          overview?: GitHubPullRequestOverview;
          error?: string;
        };
        setConfirmed(false);
        if (!syncRemote) {
          setReusedNotice(false);
        }
        if (!response.ok || !data.overview) {
          setOverview(null);
          setErrorMessage(data.error ?? "Unable to load GitHub Pull Request status.");
          return;
        }
        setOverview(data.overview);
        setTitleInput((prev) => prev || data.overview?.suggestedTitle || "");
      } catch {
        setErrorMessage("Network error while loading GitHub Pull Request status.");
      } finally {
        setIsLoading(false);
        setIsSyncing(false);
      }
    },
    [runId],
  );

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        return loadOverview(false);
      }
      return undefined;
    });
    return () => {
      active = false;
    };
  }, [loadOverview, publishSignal]);

  async function handleCreatePr() {
    if (!overview || !overview.readyToCreatePr || !confirmed || isCreating) {
      return;
    }

    setErrorMessage(null);
    setReusedNotice(false);
    setIsCreating(true);

    try {
      const response = await fetch(`/api/runs/${runId}/pull-request`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmCreatePr: true,
          ...(overview.targetBranch ? { baseBranch: overview.targetBranch } : {}),
          ...(titleInput.trim().length >= 3 ? { title: titleInput.trim() } : {}),
        }),
      });
      const data = (await response.json()) as {
        pullRequest?: GitHubPullRequestRecord;
        reused?: boolean;
        error?: string;
        issues?: Array<{ message: string }>;
      };

      if (!response.ok || !data.pullRequest) {
        setErrorMessage(
          data.issues?.[0]?.message ?? data.error ?? "Failed to create GitHub Pull Request.",
        );
        await loadOverview(false);
        return;
      }

      setReusedNotice(Boolean(data.reused));
      setConfirmed(false);
      await loadOverview(false);
    } catch {
      setErrorMessage("Network error while creating GitHub Pull Request.");
    } finally {
      setIsCreating(false);
    }
  }

  if (isLoading && !overview) {
    return (
      <Card className="border-border/80 bg-card/70">
        <CardContent className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          Checking Pull Request readiness...
        </CardContent>
      </Card>
    );
  }

  if (!overview) {
    return errorMessage ? (
      <div
        role="alert"
        className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
      >
        <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>{errorMessage}</span>
      </div>
    ) : null;
  }

  const pr = overview.pullRequest;
  const hasRecordedPr = pr?.lifecycleStatus === "created" && pr.prNumber !== null;

  return (
    <Card className="border-border/90 bg-card/90">
      <CardHeader className="border-b border-border/70 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <GitPullRequest className="size-4 text-primary" aria-hidden="true" />
            <div>
              <CardTitle className="text-sm">Pull Request Creation (Phase D5)</CardTitle>
              <CardDescription className="text-xs">
                Opens an explicit, approval-gated Pull Request from the D4 published branch without
                auto-merging or deleting branches.
              </CardDescription>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {hasRecordedPr ? (
              <Badge
                variant="outline"
                className={`font-mono text-[10px] ${getPrStateBadgeClass(pr.prState)}`}
              >
                PR #{pr.prNumber} · {pr.prState ?? "open"}
              </Badge>
            ) : (
              <Badge
                variant="outline"
                className={
                  overview.readyToCreatePr
                    ? "border-primary/40 bg-primary/10 font-mono text-[10px] text-primary"
                    : "border-amber-500/40 bg-amber-500/10 font-mono text-[10px] text-amber-300"
                }
              >
                {overview.readyToCreatePr ? "Ready to Create PR" : "Waiting on D4 Publish"}
              </Badge>
            )}

            {hasRecordedPr ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={isSyncing}
                onClick={() => void loadOverview(true)}
                aria-label="Sync PR status from GitHub"
              >
                <RefreshCw
                  className={`size-3 ${isSyncing ? "animate-spin" : ""}`}
                  aria-hidden="true"
                />
                Sync
              </Button>
            ) : null}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4 pt-4 text-xs">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-md border border-border/70 bg-background/60 p-2.5">
            <p className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground uppercase">
              <FolderGit2 className="size-3" aria-hidden="true" />
              Repository
            </p>
            <p className="mt-1 truncate font-mono font-semibold text-foreground">
              {overview.repository?.fullName ?? "Not linked"}
            </p>
          </div>

          <div className="rounded-md border border-border/70 bg-background/60 p-2.5">
            <p className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground uppercase">
              <GitBranch className="size-3" aria-hidden="true" />
              Source Branch
            </p>
            <p className="mt-1 truncate font-mono font-semibold text-foreground">
              {pr?.sourceBranch ?? overview.sourceBranch}
            </p>
          </div>

          <div className="rounded-md border border-border/70 bg-background/60 p-2.5">
            <p className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground uppercase">
              <GitMerge className="size-3" aria-hidden="true" />
              Target Base Branch
            </p>
            <p className="mt-1 truncate font-mono font-semibold text-foreground">
              {pr?.targetBranch ?? overview.targetBranch ?? "Unknown"}
            </p>
          </div>

          <div className="rounded-md border border-border/70 bg-background/60 p-2.5">
            <p className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground uppercase">
              <GitCommitHorizontal className="size-3" aria-hidden="true" />
              Published Commit
            </p>
            <p className="mt-1 truncate font-mono font-semibold text-foreground">
              {overview.publishedCommitSha
                ? overview.publishedCommitSha.slice(0, 12)
                : "Not published"}
            </p>
          </div>
        </div>

        {/* Blocking reason if D4 not yet published */}
        {overview.blockingReason ? (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-200">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-amber-400" aria-hidden="true" />
            <span>{overview.blockingReason}</span>
          </div>
        ) : null}

        {/* Error banner */}
        {errorMessage || (pr?.lifecycleStatus === "failed" && pr.errorMessage) ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive"
          >
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <span>{errorMessage ?? pr?.errorMessage}</span>
          </div>
        ) : null}

        {/* Duplicate / Reused notice */}
        {reusedNotice ? (
          <div className="flex items-center gap-2 rounded-md border border-primary/35 bg-primary/10 px-3 py-2 text-primary">
            <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
            <span>
              Existing matching open Pull Request detected and reused without duplication.
            </span>
          </div>
        ) : null}

        {/* PR Result Card */}
        {hasRecordedPr ? (
          <div className="space-y-2 rounded-md border border-emerald-500/35 bg-emerald-500/10 p-3 text-emerald-200">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium">
                <CheckCircle2 className="size-4 shrink-0 text-emerald-400" aria-hidden="true" />
                <span>
                  PR #{pr.prNumber}: {pr.title}
                </span>
              </div>
              <Badge
                variant="outline"
                className={`font-mono text-[10px] ${getPrStateBadgeClass(pr.prState)}`}
              >
                {pr.prState ?? "open"}
              </Badge>
            </div>
            {pr.prUrl ? (
              <a
                href={pr.prUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-300 underline hover:text-emerald-200"
              >
                Open Pull Request #{pr.prNumber} on GitHub
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            ) : null}
          </div>
        ) : null}

        {/* PR Title & Description Preview + Explicit Confirmation Gate */}
        {!hasRecordedPr ? (
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor={`pr-title-${runId}`} className="text-xs">
                Pull Request Title
              </Label>
              <Input
                id={`pr-title-${runId}`}
                type="text"
                value={titleInput}
                onChange={(event) => setTitleInput(event.target.value)}
                disabled={!overview.readyToCreatePr || isCreating}
                className="h-8 text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="font-mono text-[10px] text-muted-foreground uppercase">
                  Generated PR Description Preview
                </span>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  onClick={() => setShowBodyPreview((prev) => !prev)}
                >
                  {showBodyPreview ? "Hide Preview" : "Show Preview"}
                </Button>
              </div>
              {showBodyPreview ? (
                <pre className="max-h-56 overflow-auto rounded-md border border-border/70 bg-background/70 p-3 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted-foreground">
                  {overview.suggestedBody}
                </pre>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
              <label className="flex cursor-pointer items-start gap-2 text-[11px] text-muted-foreground">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(event) => setConfirmed(event.target.checked)}
                  disabled={!overview.readyToCreatePr || isCreating}
                  className="mt-0.5 rounded border-border"
                />
                <span>
                  I explicitly confirm creating a Pull Request from{" "}
                  <code className="font-mono text-foreground">{overview.sourceBranch}</code> into{" "}
                  <code className="font-mono text-foreground">
                    {overview.targetBranch ?? "base branch"}
                  </code>{" "}
                  (manual merge on GitHub remains required).
                </span>
              </label>

              <Button
                type="button"
                size="sm"
                disabled={!overview.readyToCreatePr || !confirmed || isCreating}
                onClick={() => void handleCreatePr()}
              >
                {isCreating ? (
                  <>
                    <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                    Creating PR...
                  </>
                ) : (
                  <>
                    <GitPullRequest className="size-3.5" aria-hidden="true" />
                    Create Pull Request
                  </>
                )}
              </Button>
            </div>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
