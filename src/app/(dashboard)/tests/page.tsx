import type { Metadata } from "next";
import Link from "next/link";
import { AlertTriangle, ArrowUpRight, FileCode, FlaskConical, ShieldAlert } from "lucide-react";
import { SectionHeader } from "@/components/dashboard/section-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  formatDurationMs,
  formatUtcDateTime,
  getExecutionStatusBadgeClass,
  getPriorityBadgeClass,
} from "@/components/workspace/status-helpers";
import { TestExecutionsPanel } from "@/components/workspace/test-executions-panel";
import { requireServerSession } from "@/server/auth/session";
import {
  listBundleReadinessByRun,
  listUserTestExecutions,
} from "@/server/execution/execution-service";
import { listUserTestProposals } from "@/server/runs/engineering-service";

export const metadata: Metadata = {
  title: "Test Results",
};

export default async function TestsPage() {
  const session = await requireServerSession();
  const [{ proposals, executedCount }, executions] = await Promise.all([
    listUserTestProposals(session.user.id, 25),
    listUserTestExecutions(session.user.id, 25),
  ]);

  const runIds = proposals.map((p) => p.runId);
  const readinessByRun = await listBundleReadinessByRun(session.user.id, runIds);

  const launchableBundles = proposals
    .map((p) => {
      const readiness = readinessByRun.get(p.runId);
      if (!readiness) return null;
      return {
        runId: p.runId,
        runTitle: p.runTitle,
        projectId: p.projectId,
        projectName: p.projectName ?? "Project",
        readiness,
      };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const readyBundleCount = launchableBundles.filter((b) => b.readiness.ready).length;

  const totalProposedCases = proposals.reduce(
    (sum, item) => sum + item.proposal.testCases.length,
    0,
  );
  const totalProposedFiles = proposals.reduce(
    (sum, item) => sum + item.proposal.proposedTestFiles.length,
    0,
  );
  const totalVerifiedUnchangedFiles = proposals.reduce(
    (sum, item) => sum + (item.proposal.verifiedUnchangedFiles?.length ?? 0),
    0,
  );

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Tests, Approvals & Sandbox Execution"
        description="Distinct view separating AI-proposed test specs, human-approved patch bundles, and isolated Docker container test runs."
        targetPhase={6}
        statusLabel={`${totalProposedCases} AI-Proposed · ${readyBundleCount} Bundles Approved · ${executedCount} Executed`}
        actions={
          <Button size="sm" asChild>
            <Link href="/workspace">
              Open Workspace
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Link>
          </Button>
        }
      />

      <div
        role="status"
        className="flex items-start gap-3 rounded-lg border border-sky-500/35 bg-sky-500/10 px-4 py-3 text-xs text-sky-200"
      >
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-sky-300" aria-hidden="true" />
        <div className="space-y-0.5">
          <p className="font-semibold">
            Strict Execution Boundary: AI Proposals vs. Approved Bundles vs. Docker Sandbox Runs (
            {executedCount} recorded in `test_executions`)
          </p>
          <p className="text-sky-200/80">
            AI-proposed tests from Phase 4 are never counted as executed tests. Container execution
            requires human approval of the complete Developer + Tester bundle and executes with{" "}
            <code>--network=none</code>, read-only root filesystem, and non-root UID/GID.
          </p>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              AI-Proposed Test Plans
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold">{proposals.length}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              Completed Tester Agent runs (proposals only)
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Proposed Test Cases
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold">{totalProposedCases}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              {totalProposedFiles} proposed test file change(s)
              {totalVerifiedUnchangedFiles > 0
                ? ` · ${totalVerifiedUnchangedFiles} verified unchanged`
                : ""}
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Human-Approved Bundles Ready
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold text-emerald-300">
              {readyBundleCount}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Developer + Tester patches explicitly approved
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Executed Sandbox Runs
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold">{executedCount}</div>
            <p className="mt-1 text-xs text-muted-foreground">
              Real container results persisted in `test_executions`
            </p>
          </CardContent>
        </Card>
      </div>

      <TestExecutionsPanel initialExecutions={executions} launchableBundles={launchableBundles} />

      {/* Section 1: AI-Proposed Tests (Never Presented as Executed) */}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold tracking-tight text-foreground">
            AI-Proposed Test Specifications (`Tester Agent` — Proposals Only)
          </h2>
          <Badge
            variant="outline"
            className="border-sky-500/35 bg-sky-500/10 font-mono text-[10px] text-sky-300"
          >
            Not Executed Unless Approved & Run Above
          </Badge>
        </div>

        {proposals.length === 0 ? (
          <Card className="border-dashed border-border bg-card/60">
            <CardContent className="flex flex-col items-center justify-center py-12 text-center">
              <FlaskConical className="size-8 text-muted-foreground" aria-hidden="true" />
              <h3 className="mt-4 text-sm font-semibold text-foreground">
                No AI test proposals persisted yet
              </h3>
              <p className="mt-1 max-w-md text-xs text-muted-foreground">
                Run the multi-agent workflow in Project Workspace to generate structured unit,
                integration, and edge-case test proposals.
              </p>
              <Button size="sm" className="mt-5" asChild>
                <Link href="/workspace">Launch Workflow</Link>
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-4">
            {proposals.map((item) => {
              const bundle = readinessByRun.get(item.runId);
              const unchangedFiles = item.proposal.verifiedUnchangedFiles ?? [];
              const isNoChangesNeeded = Boolean(
                item.proposal.noChangesNeeded ||
                (item.proposal.proposedTestFiles.length === 0 && unchangedFiles.length > 0),
              );
              return (
                <Card key={item.taskId} className="border-border/90 bg-card/90">
                  <CardHeader className="border-b border-border/70 pb-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <CardTitle className="text-base">{item.runTitle}</CardTitle>
                          <Badge
                            variant="outline"
                            className="border-sky-500/35 bg-sky-500/10 font-mono text-[10px] text-sky-300"
                          >
                            AI Proposal — Not Executed
                          </Badge>
                          {isNoChangesNeeded ? (
                            <Badge
                              variant="outline"
                              className="border-emerald-500/35 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                            >
                              No Changes Needed — Verified
                            </Badge>
                          ) : null}
                          <Badge
                            variant="outline"
                            className={
                              bundle?.ready
                                ? "border-emerald-500/35 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                                : "border-amber-500/35 bg-amber-500/10 font-mono text-[10px] text-amber-300"
                            }
                          >
                            {bundle?.ready ? "Bundle Approved" : "Awaiting Bundle Approval"}
                          </Badge>
                          <Badge variant="outline" className="font-mono text-[10px]">
                            {item.proposal.testCases.length} cases
                          </Badge>
                          <Badge
                            variant="outline"
                            className={`font-mono text-[10px] ${getExecutionStatusBadgeClass(item.taskStatus)}`}
                          >
                            {item.taskStatus}
                          </Badge>
                        </div>
                        <CardDescription className="font-mono text-[11px]">
                          {item.projectName ?? "Project"} · Model: {item.model ?? "gemini"} ·
                          Duration: {formatDurationMs(item.durationMs)} · Retries: {item.retryCount}{" "}
                          · {formatUtcDateTime(item.completedAt ?? item.createdAt)}
                        </CardDescription>
                      </div>

                      <Button variant="outline" size="xs" asChild>
                        <Link href={`/workspace?projectId=${item.projectId}&runId=${item.runId}`}>
                          Open Run
                          <ArrowUpRight className="size-3" aria-hidden="true" />
                        </Link>
                      </Button>
                    </div>
                  </CardHeader>

                  <CardContent className="space-y-4 pt-4">
                    <p className="text-sm leading-relaxed text-foreground">
                      {item.proposal.testSummary}
                    </p>

                    <div className="grid gap-2.5 md:grid-cols-2">
                      {item.proposal.testCases.map((tc, index) => (
                        <div
                          key={`${tc.name}-${index}`}
                          className="rounded-md border border-border/70 bg-background/60 p-3 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5">
                              <Badge variant="outline" className="font-mono text-[10px]">
                                {tc.testType}
                              </Badge>
                              <span className="font-medium text-foreground">{tc.name}</span>
                            </div>
                            <Badge
                              variant="outline"
                              className={`font-mono text-[10px] ${getPriorityBadgeClass(tc.priority)}`}
                            >
                              {tc.priority}
                            </Badge>
                          </div>
                          <p className="mt-1.5 text-muted-foreground">{tc.description}</p>
                          <p className="mt-1 font-mono text-[10px] text-foreground/85">
                            Expected: {tc.expectedResult}
                          </p>
                        </div>
                      ))}
                    </div>

                    {item.proposal.proposedTestFiles.length > 0 ? (
                      <div className="space-y-2">
                        <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                          Proposed Test File Diffs ({item.proposal.proposedTestFiles.length})
                        </p>
                        {item.proposal.proposedTestFiles.map((file, index) => (
                          <div
                            key={`${file.filePath}-${index}`}
                            className="space-y-1.5 rounded-md border border-border/70 bg-background/60 p-3 text-xs"
                          >
                            <div className="flex items-center gap-2 font-mono text-[11px] font-semibold text-foreground">
                              <FileCode className="size-3.5 text-primary" aria-hidden="true" />
                              {file.filePath}
                            </div>
                            <p className="text-muted-foreground">{file.rationale}</p>
                            <pre className="max-h-56 overflow-auto rounded border border-border/60 bg-background/90 p-2 font-mono text-[11px] leading-relaxed text-foreground/90">
                              {file.unifiedDiff ?? file.fileContent ?? ""}
                            </pre>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {unchangedFiles.length > 0 ? (
                      <div className="space-y-2">
                        <p className="font-mono text-[10px] font-medium text-emerald-300 uppercase">
                          Verified Unchanged Test Files ({unchangedFiles.length})
                        </p>
                        {unchangedFiles.map((file, index) => (
                          <div
                            key={`${file.filePath}-${index}`}
                            className="space-y-1 rounded-md border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] font-semibold text-foreground">
                              <span className="flex items-center gap-2">
                                <FileCode
                                  className="size-3.5 text-emerald-300"
                                  aria-hidden="true"
                                />
                                {file.filePath}
                              </span>
                              <span className="text-[10px] font-normal text-emerald-300/90">
                                SHA-256 {file.baseSha256.slice(0, 12)}… (verified unchanged)
                              </span>
                            </div>
                            <p className="text-muted-foreground">{file.rationale}</p>
                          </div>
                        ))}
                      </div>
                    ) : null}

                    {item.proposal.edgeCases.length > 0 ? (
                      <div className="rounded-md border border-border/70 bg-background/60 p-3 text-xs">
                        <p className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground uppercase">
                          <AlertTriangle className="size-3 text-amber-400" aria-hidden="true" />
                          Identified Edge Cases ({item.proposal.edgeCases.length})
                        </p>
                        <ul className="mt-1 space-y-1 text-muted-foreground">
                          {item.proposal.edgeCases.map((edgeCase, index) => (
                            <li key={`${edgeCase}-${index}`}>• {edgeCase}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
