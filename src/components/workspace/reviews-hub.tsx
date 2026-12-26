"use client";

import { useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowUpRight, CheckCircle2, FileDiff, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ExecutionBundleReadiness } from "@/server/execution/execution-service";
import type {
  SerializedCodeReview,
  SerializedGeneratedPatch,
} from "@/server/runs/engineering-service";
import { DiffViewer } from "./diff-viewer";
import { PublishBranchPanel } from "./publish-branch-panel";
import { PullRequestPanel } from "./pull-request-panel";
import { formatUtcDateTime, getSeverityBadgeClass, getVerdictBadgeClass } from "./status-helpers";

interface ReviewsHubProps {
  initialReviews: SerializedCodeReview[];
  initialPatches: SerializedGeneratedPatch[];
  initialBundleReadiness?: Record<string, ExecutionBundleReadiness>;
}

export function ReviewsHub({
  initialReviews,
  initialPatches,
  initialBundleReadiness = {},
}: ReviewsHubProps) {
  const [patches, setPatches] = useState<SerializedGeneratedPatch[]>(initialPatches);
  const [verdictFilter, setVerdictFilter] = useState<string>("all");
  const [approvalFilter, setApprovalFilter] = useState<string>("all");
  const [roleFilter, setRoleFilter] = useState<"all" | "developer" | "tester">("all");
  const [expandedPublishRunId, setExpandedPublishRunId] = useState<string | null>(null);
  const [publishSignal, setPublishSignal] = useState(0);

  const filteredReviews =
    verdictFilter === "all"
      ? initialReviews
      : initialReviews.filter((review) => review.verdict === verdictFilter);

  const filteredPatches = patches.filter((patch) => {
    const matchesApproval = approvalFilter === "all" || patch.approvalStatus === approvalFilter;
    const matchesRole = roleFilter === "all" || patch.sourceRole === roleFilter;
    return matchesApproval && matchesRole;
  });

  const pendingPatchCount = patches.filter((p) => p.approvalStatus === "pending").length;
  const approvedPatchCount = patches.filter((p) => p.approvalStatus === "approved").length;
  const developerPatchCount = patches.filter((p) => p.sourceRole === "developer").length;
  const testerPatchCount = patches.filter((p) => p.sourceRole === "tester").length;
  const totalFindingsCount = initialReviews.reduce((sum, r) => sum + r.findings.length, 0);

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Persisted Code Reviews
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold">{initialReviews.length}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              {totalFindingsCount} total findings persisted in Neon
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Proposed Patches
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold">{patches.length}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              Dev: {developerPatchCount} · Tester: {testerPatchCount} · {pendingPatchCount} pending
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Approved Proposals
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold text-emerald-300">
              {approvedPatchCount}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Stored approval status only (GitHub PR in Phase 5)
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Verified vs AI Findings
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold">
              {initialReviews.reduce(
                (sum, r) => sum + r.findings.filter((f) => f.origin === "verified").length,
                0,
              )}{" "}
              Verified
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {initialReviews.reduce(
                (sum, r) => sum + r.findings.filter((f) => f.origin !== "verified").length,
                0,
              )}{" "}
              AI suggestions
            </p>
          </CardContent>
        </Card>
      </div>

      <Tabs defaultValue="patches" className="space-y-4">
        <TabsList className="bg-muted/80">
          <TabsTrigger value="patches" className="text-xs">
            Proposed Patches ({patches.length})
          </TabsTrigger>
          <TabsTrigger value="reviews" className="text-xs">
            Reviewer Audits ({initialReviews.length})
          </TabsTrigger>
        </TabsList>

        <TabsContent value="patches" className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {["all", "pending", "approved", "rejected"].map((status) => (
                  <Button
                    key={status}
                    type="button"
                    size="xs"
                    variant={approvalFilter === status ? "default" : "outline"}
                    onClick={() => setApprovalFilter(status)}
                    className="font-mono text-[11px]"
                  >
                    {status}
                  </Button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {(["all", "developer", "tester"] as const).map((role) => (
                  <Button
                    key={role}
                    type="button"
                    size="xs"
                    variant={roleFilter === role ? "secondary" : "outline"}
                    onClick={() => setRoleFilter(role)}
                    className="font-mono text-[11px]"
                  >
                    {role === "all" ? "all roles" : role}
                  </Button>
                ))}
              </div>
            </div>
            <Button size="xs" variant="outline" asChild>
              <Link href="/workspace">
                New Run
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </Link>
            </Button>
          </div>

          {filteredPatches.length === 0 ? (
            <Card className="border-dashed border-border bg-card/60">
              <CardContent className="flex flex-col items-center justify-center py-10 text-center">
                <FileDiff className="size-7 text-muted-foreground" aria-hidden="true" />
                <p className="mt-3 text-sm font-medium text-foreground">
                  No generated patch proposals match this filter
                </p>
                <p className="mt-1 max-w-md text-xs text-muted-foreground">
                  Submit a task with source context in Project Workspace to generate unified diffs
                  and human approval proposals.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              {filteredPatches.map((patch) => {
                const matchingReview = initialReviews.find((r) => r.runId === patch.runId);
                const serverReadiness = initialBundleReadiness[patch.runId];
                const runPatches = patches.filter((p) => p.runId === patch.runId);
                const devApproved = runPatches.filter(
                  (p) => p.sourceRole === "developer" && p.approvalStatus === "approved",
                ).length;
                const testerApproved = runPatches.filter(
                  (p) => p.sourceRole === "tester" && p.approvalStatus === "approved",
                ).length;
                const runHasRejected = runPatches.some((p) => p.approvalStatus === "rejected");
                const runHasPending = runPatches.some((p) => p.approvalStatus === "pending");
                const expectedDevCount =
                  serverReadiness?.developerPatchCount ??
                  runPatches.filter((p) => p.sourceRole === "developer").length;
                const expectedTesterCount =
                  serverReadiness?.testerProposedFileCount ??
                  runPatches.filter((p) => p.sourceRole === "tester").length;
                const isBundleReady =
                  !runHasRejected &&
                  !runHasPending &&
                  devApproved >= expectedDevCount &&
                  testerApproved >= expectedTesterCount &&
                  expectedDevCount + expectedTesterCount > 0;

                return (
                  <Card key={patch.id} className="border-border/90 bg-card/90">
                    <CardHeader className="pb-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <CardTitle className="text-sm">
                              {patch.projectName ?? "Project"} · {patch.runTitle ?? "Run"}
                            </CardTitle>
                            <Badge
                              variant="outline"
                              className={
                                isBundleReady
                                  ? "border-emerald-500/35 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                                  : "border-amber-500/35 bg-amber-500/10 font-mono text-[10px] text-amber-300"
                              }
                            >
                              {isBundleReady ? "Bundle Ready" : "Bundle Approval Incomplete"} · Dev{" "}
                              {devApproved}/{expectedDevCount} ·{" "}
                              {expectedTesterCount === 0 && serverReadiness?.testerNoChangesNeeded
                                ? "Tester Verified Unchanged"
                                : `Tester ${testerApproved}/${expectedTesterCount}`}
                            </Badge>
                          </div>
                          <CardDescription className="font-mono text-[11px]">
                            Created {formatUtcDateTime(patch.createdAt)}
                          </CardDescription>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <Button
                            type="button"
                            variant={expandedPublishRunId === patch.runId ? "secondary" : "outline"}
                            size="xs"
                            onClick={() =>
                              setExpandedPublishRunId((prev) =>
                                prev === patch.runId ? null : patch.runId,
                              )
                            }
                          >
                            GitHub Publish
                          </Button>
                          <Button variant="ghost" size="xs" asChild>
                            <Link
                              href={`/workspace?projectId=${patch.projectId}&runId=${patch.runId}`}
                            >
                              Open Run
                              <ArrowUpRight className="size-3" aria-hidden="true" />
                            </Link>
                          </Button>
                        </div>
                      </div>
                    </CardHeader>
                    <CardContent className="space-y-4">
                      {expandedPublishRunId === patch.runId ? (
                        <div className="space-y-4">
                          <PublishBranchPanel
                            runId={patch.runId}
                            approvalSignal={approvedPatchCount}
                            onPublished={() => setPublishSignal((n) => n + 1)}
                          />
                          <PullRequestPanel
                            runId={patch.runId}
                            publishSignal={publishSignal + approvedPatchCount}
                          />
                        </div>
                      ) : null}
                      <DiffViewer
                        patch={patch}
                        findings={matchingReview?.findings ?? []}
                        onPatchUpdated={(updated) =>
                          setPatches((prev) =>
                            prev.map((item) => (item.id === updated.id ? updated : item)),
                          )
                        }
                      />
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>

        <TabsContent value="reviews" className="space-y-4">
          <div className="flex flex-wrap items-center gap-1.5">
            {["all", "approved", "changes_requested", "blocked"].map((verdict) => (
              <Button
                key={verdict}
                type="button"
                size="xs"
                variant={verdictFilter === verdict ? "default" : "outline"}
                onClick={() => setVerdictFilter(verdict)}
                className="font-mono text-[11px]"
              >
                {verdict}
              </Button>
            ))}
          </div>

          {filteredReviews.length === 0 ? (
            <Card className="border-dashed border-border bg-card/60">
              <CardContent className="flex flex-col items-center justify-center py-10 text-center">
                <ShieldAlert className="size-7 text-muted-foreground" aria-hidden="true" />
                <p className="mt-3 text-sm font-medium text-foreground">
                  No persisted code reviews match this filter
                </p>
                <p className="mt-1 max-w-md text-xs text-muted-foreground">
                  Reviewer Agent audits populate here automatically when engineering runs complete
                  in Project Workspace.
                </p>
              </CardContent>
            </Card>
          ) : (
            <div className="space-y-4">
              {filteredReviews.map((review) => (
                <Card key={review.id} className="border-border/90 bg-card/90">
                  <CardHeader className="border-b border-border/70 pb-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle className="text-base">
                            {review.runTitle ?? "Orchestration Review"}
                          </CardTitle>
                          <Badge
                            variant="outline"
                            className={`font-mono text-[10px] ${getVerdictBadgeClass(review.verdict)}`}
                          >
                            {review.verdict}
                          </Badge>
                          <Badge
                            variant="outline"
                            className={`font-mono text-[10px] ${getSeverityBadgeClass(review.highestSeverity)}`}
                          >
                            max: {review.highestSeverity}
                          </Badge>
                        </div>
                        <CardDescription className="font-mono text-[11px]">
                          {review.projectName ?? "Project"} · {formatUtcDateTime(review.createdAt)}
                        </CardDescription>
                      </div>

                      <Button variant="outline" size="xs" asChild>
                        <Link
                          href={`/workspace?projectId=${review.projectId}&runId=${review.runId}`}
                        >
                          Inspect Run
                          <ArrowUpRight className="size-3" aria-hidden="true" />
                        </Link>
                      </Button>
                    </div>
                  </CardHeader>

                  <CardContent className="space-y-4 pt-4">
                    <p className="text-sm leading-relaxed text-foreground">{review.summary}</p>

                    {review.findings.length === 0 ? (
                      <div className="flex items-center gap-2 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
                        <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                        No findings reported in this review.
                      </div>
                    ) : (
                      <div className="space-y-2.5">
                        {review.findings.map((finding) => (
                          <div
                            key={finding.id}
                            className="space-y-1.5 rounded-md border border-border/70 bg-background/60 p-3 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-medium text-foreground">
                                {finding.title ?? finding.category} ·{" "}
                                <code className="font-mono text-[11px] text-muted-foreground">
                                  {finding.filePath}
                                  {typeof finding.lineNumber === "number"
                                    ? `:${finding.lineNumber}`
                                    : ""}
                                </code>
                              </span>
                              <div className="flex items-center gap-1.5">
                                <Badge
                                  variant="outline"
                                  className={`font-mono text-[10px] ${getSeverityBadgeClass(finding.severity)}`}
                                >
                                  {finding.severity}
                                </Badge>
                                <Badge variant="outline" className="font-mono text-[10px]">
                                  {finding.origin === "verified" ? "Verified" : "AI Suggested"}
                                </Badge>
                              </div>
                            </div>
                            <p className="text-muted-foreground">
                              {finding.description ?? finding.explanation}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}

                    {review.unsupportedAssumptions.length > 0 ? (
                      <div className="rounded-md border border-border/70 bg-background/60 p-3 text-xs">
                        <p className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground uppercase">
                          <AlertTriangle className="size-3 text-amber-400" aria-hidden="true" />
                          Unsupported Assumptions
                        </p>
                        <ul className="mt-1 space-y-1 text-muted-foreground">
                          {review.unsupportedAssumptions.map((item) => (
                            <li key={item}>• {item}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </TabsContent>
      </Tabs>
    </div>
  );
}
