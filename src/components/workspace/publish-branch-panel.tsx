"use client";

import { useCallback, useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitCommitHorizontal,
  Loader2,
  ShieldCheck,
  UploadCloud,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type {
  GitHubBranchSummary,
  GitHubPublicationRecord,
  GitHubPublishOverview,
} from "@/types/platform";

interface PublishBranchPanelProps {
  runId: string;
  /** Increment or pass approval count to automatically refresh readiness when patch approvals change. */
  approvalSignal?: number;
  onPublished?: () => void;
}

export function PublishBranchPanel({
  runId,
  approvalSignal = 0,
  onPublished,
}: PublishBranchPanelProps) {
  const [overview, setOverview] = useState<GitHubPublishOverview | null>(null);
  const [branches, setBranches] = useState<GitHubBranchSummary[]>([]);
  const [selectedBaseBranch, setSelectedBaseBranch] = useState<string>("");
  const [confirmed, setConfirmed] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [isPublishing, setIsPublishing] = useState(false);
  const [publishPhaseLabel, setPublishPhaseLabel] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadOverview = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const response = await fetch(`/api/runs/${runId}/publish`, { cache: "no-store" });
      const data = (await response.json()) as {
        overview?: GitHubPublishOverview;
        error?: string;
      };
      setConfirmed(false);
      if (!response.ok || !data.overview) {
        setOverview(null);
        setErrorMessage(data.error ?? "Unable to load GitHub publishing status.");
        return;
      }

      setOverview(data.overview);
      setSelectedBaseBranch((prev) => prev || data.overview?.baseBranch || "");

      if (data.overview.repository && data.overview.projectId) {
        const branchRes = await fetch(
          `/api/projects/${data.overview.projectId}/github/branches?perPage=50`,
          { cache: "no-store" },
        );
        if (branchRes.ok) {
          const branchData = (await branchRes.json()) as { branches?: GitHubBranchSummary[] };
          if (Array.isArray(branchData.branches)) {
            setBranches(branchData.branches);
          }
        }
      } else {
        setBranches([]);
      }
    } catch {
      setErrorMessage("Network error while loading GitHub publishing status.");
    } finally {
      setIsLoading(false);
    }
  }, [runId]);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) {
        return loadOverview();
      }
      return undefined;
    });
    return () => {
      active = false;
    };
  }, [loadOverview, approvalSignal]);

  async function handlePublish() {
    if (!overview || !overview.readyToPublish || !confirmed || isPublishing) {
      return;
    }

    setErrorMessage(null);
    setIsPublishing(true);
    setPublishPhaseLabel(
      "Validating approvals, creating feature branch, and committing approved diffs...",
    );

    try {
      const response = await fetch(`/api/runs/${runId}/publish`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          confirmPublish: true,
          ...(overview.repository ? { repositoryId: overview.repository.id } : {}),
          ...(selectedBaseBranch ? { baseBranch: selectedBaseBranch } : {}),
          ...(overview.pinnedBaseCommitSha
            ? { expectedBaseCommitSha: overview.pinnedBaseCommitSha }
            : {}),
        }),
      });

      const data = (await response.json()) as {
        publication?: GitHubPublicationRecord;
        idempotentReused?: boolean;
        error?: string;
        issues?: Array<{ message: string }>;
      };

      if (!response.ok || !data.publication) {
        setErrorMessage(
          data.issues?.[0]?.message ?? data.error ?? "Failed to publish approved patches.",
        );
        await loadOverview();
        return;
      }

      setConfirmed(false);
      onPublished?.();
      await loadOverview();
    } catch {
      setErrorMessage("Network error while publishing approved patches to GitHub.");
    } finally {
      setIsPublishing(false);
      setPublishPhaseLabel(null);
    }
  }

  if (isLoading && !overview) {
    return (
      <Card className="border-border/80 bg-card/70">
        <CardContent className="flex items-center gap-2 py-4 text-xs text-muted-foreground">
          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
          Checking GitHub publishing readiness...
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

  const publication = overview.publication;
  const isPublished = publication?.status === "published";
  const branchOptions =
    branches.length > 0
      ? branches.map((b) => b.name)
      : overview.baseBranch
        ? [overview.baseBranch]
        : [];

  return (
    <Card className="border-border/90 bg-card/90">
      <CardHeader className="border-b border-border/70 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <UploadCloud className="size-4 text-primary" aria-hidden="true" />
            <div>
              <CardTitle className="text-sm">
                Publish Approved Patches to GitHub Branch (Phase D4)
              </CardTitle>
              <CardDescription className="text-xs">
                Creates a dedicated feature branch and commits only human-approved persisted patches
                from the pinned commit. Pull request creation stays gated for Phase D5.
              </CardDescription>
            </div>
          </div>

          <Badge
            variant="outline"
            className={
              isPublished
                ? "border-emerald-500/40 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                : overview.readyToPublish
                  ? "border-primary/40 bg-primary/10 font-mono text-[10px] text-primary"
                  : "border-amber-500/40 bg-amber-500/10 font-mono text-[10px] text-amber-300"
            }
          >
            {isPublished
              ? "Published to GitHub"
              : overview.readyToPublish
                ? `Ready · ${overview.approvedPatchCount} Approved`
                : `Blocked · ${overview.approvedPatchCount} Approved / ${overview.pendingPatchCount} Pending / ${overview.rejectedPatchCount} Rejected`}
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-4 pt-4 text-xs">
        {/* Repository, Base Branch, Pinned Commit, Feature Branch */}
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-md border border-border/70 bg-background/60 p-2.5">
            <p className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground uppercase">
              <FolderGit2 className="size-3" aria-hidden="true" />
              Target Repository
            </p>
            <p className="mt-1 truncate font-mono font-semibold text-foreground">
              {overview.repository?.fullName ?? "Not linked"}
            </p>
          </div>

          <div className="rounded-md border border-border/70 bg-background/60 p-2.5">
            <Label
              htmlFor={`publish-base-branch-${runId}`}
              className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground uppercase"
            >
              <GitBranch className="size-3" aria-hidden="true" />
              Target Base Branch
            </Label>
            {branchOptions.length > 0 && !isPublished ? (
              <Select
                value={selectedBaseBranch || overview.baseBranch || ""}
                onValueChange={setSelectedBaseBranch}
                disabled={isPublishing}
              >
                <SelectTrigger
                  id={`publish-base-branch-${runId}`}
                  className="mt-1 h-7 font-mono text-xs"
                >
                  <SelectValue placeholder="Select base branch" />
                </SelectTrigger>
                <SelectContent>
                  {branchOptions.map((branchName) => (
                    <SelectItem key={branchName} value={branchName} className="font-mono text-xs">
                      {branchName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <p className="mt-1 truncate font-mono font-semibold text-foreground">
                {publication?.baseBranch ?? overview.baseBranch ?? "Unknown"}
              </p>
            )}
          </div>

          <div className="rounded-md border border-border/70 bg-background/60 p-2.5">
            <p className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground uppercase">
              <GitCommitHorizontal className="size-3" aria-hidden="true" />
              Pinned Base Commit
            </p>
            <p className="mt-1 truncate font-mono font-semibold text-foreground">
              {overview.pinnedBaseCommitSha
                ? overview.pinnedBaseCommitSha.slice(0, 12)
                : "Not pinned"}
            </p>
          </div>

          <div className="rounded-md border border-border/70 bg-background/60 p-2.5">
            <p className="flex items-center gap-1 font-mono text-[10px] text-muted-foreground uppercase">
              <ShieldCheck className="size-3" aria-hidden="true" />
              Feature Branch
            </p>
            <p className="mt-1 truncate font-mono font-semibold text-foreground">
              {publication?.featureBranch ?? overview.featureBranch}
            </p>
          </div>
        </div>

        {/* Changed Files Preview */}
        {overview.changedFiles.length > 0 ? (
          <div className="space-y-1.5 rounded-md border border-border/70 bg-background/50 p-3">
            <p className="font-mono text-[10px] text-muted-foreground uppercase">
              Approved Files to Publish ({overview.changedFiles.length})
            </p>
            <div className="flex flex-wrap gap-1.5">
              {overview.changedFiles.map((file) => (
                <Badge key={file.path} variant="outline" className="gap-1.5 font-mono text-[10px]">
                  <span className="text-primary uppercase">{file.operation}</span>
                  <span>{file.path}</span>
                </Badge>
              ))}
            </div>
          </div>
        ) : null}

        {/* Blocking Reason */}
        {overview.blockingReason ? (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-amber-200">
            <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-amber-400" aria-hidden="true" />
            <span>{overview.blockingReason}</span>
          </div>
        ) : null}

        {/* Progress / Error / Partial Retry Status */}
        {publishPhaseLabel ? (
          <div className="flex items-center gap-2 rounded-md border border-primary/35 bg-primary/10 px-3 py-2 text-primary">
            <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span>{publishPhaseLabel}</span>
          </div>
        ) : null}

        {errorMessage || (publication?.status === "failed" && publication.errorMessage) ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-destructive"
          >
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <div className="space-y-0.5">
              <p>{errorMessage ?? publication?.errorMessage}</p>
              {publication?.status === "failed" ? (
                <p className="font-mono text-[10px] opacity-85">
                  Last checkpoint: {publication.lastCompletedStep}
                  {publication.createdCommitSha
                    ? ` · Preserved commit: ${publication.createdCommitSha.slice(0, 7)}`
                    : ""}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Published Result Banner */}
        {isPublished && publication ? (
          <div className="space-y-2 rounded-md border border-emerald-500/40 bg-emerald-500/10 p-3 text-emerald-200">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium">
                <CheckCircle2 className="size-4 shrink-0 text-emerald-400" aria-hidden="true" />
                <span>
                  Published {publication.approvedPatchIds.length} approved patch(es) to{" "}
                  <code className="font-mono">{publication.featureBranch}</code>
                </span>
              </div>
              {publication.createdCommitSha ? (
                <code className="rounded border border-emerald-500/40 bg-background/50 px-2 py-0.5 font-mono text-[11px]">
                  {publication.createdCommitSha.slice(0, 12)}
                </code>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-3 text-[11px]">
              {publication.commitUrl ? (
                <a
                  href={publication.commitUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-emerald-300 underline hover:text-emerald-200"
                >
                  View Commit on GitHub
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              ) : null}
              {publication.branchUrl ? (
                <a
                  href={publication.branchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-emerald-300 underline hover:text-emerald-200"
                >
                  View Feature Branch
                  <ExternalLink className="size-3" aria-hidden="true" />
                </a>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Explicit Human Confirmation & Publish Trigger */}
        {!isPublished ? (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
            <label className="flex cursor-pointer items-start gap-2 text-[11px] text-muted-foreground">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
                disabled={!overview.readyToPublish || isPublishing}
                className="mt-0.5 rounded border-border"
              />
              <span>
                I explicitly confirm publishing the approved patches above to branch{" "}
                <code className="font-mono text-foreground">{overview.featureBranch}</code> (no PR
                will be opened in D4).
              </span>
            </label>

            <Button
              type="button"
              size="sm"
              disabled={!overview.readyToPublish || !confirmed || isPublishing}
              onClick={() => void handlePublish()}
            >
              {isPublishing ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                  Publishing...
                </>
              ) : publication?.status === "failed" ? (
                <>
                  <UploadCloud className="size-3.5" aria-hidden="true" />
                  Retry GitHub Publish
                </>
              ) : (
                <>
                  <UploadCloud className="size-3.5" aria-hidden="true" />
                  Publish Approved Patches
                </>
              )}
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
