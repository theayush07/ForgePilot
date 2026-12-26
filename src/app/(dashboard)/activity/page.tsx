import type { Metadata } from "next";
import Link from "next/link";
import { Activity, ArrowUpRight, Container } from "lucide-react";
import { SectionHeader } from "@/components/dashboard/section-header";
import {
  formatDurationMs,
  formatTestExecutionStatusLabel,
  formatTokenCount,
  formatUtcDateTime,
  getExecutionStatusBadgeClass,
} from "@/components/workspace/status-helpers";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { AGENT_ROSTER } from "@/config/agents";
import { requireServerSession } from "@/server/auth/session";
import { listUserTestExecutions } from "@/server/execution/execution-service";
import { listUserRecentRuns } from "@/server/runs/service";

export const metadata: Metadata = {
  title: "Agent Activity",
};

export default async function ActivityPage() {
  const session = await requireServerSession();
  const [recentRuns, recentExecutions] = await Promise.all([
    listUserRecentRuns(session.user.id, 20),
    listUserTestExecutions(session.user.id, 15),
  ]);

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Agent Activity"
        description="Persisted Coordinator orchestration runs across Planner, Architect, Developer, Reviewer, and Tester stages."
        targetPhase={4}
        statusLabel={`${recentRuns.length} Recorded ${recentRuns.length === 1 ? "Run" : "Runs"}`}
        actions={
          <Button size="sm" asChild>
            <Link href="/workspace">
              New Analysis Run
              <ArrowUpRight className="size-3.5" aria-hidden="true" />
            </Link>
          </Button>
        }
      />

      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex items-center gap-2">
            <Activity className="size-4 text-primary" aria-hidden="true" />
            <CardTitle className="text-base">Recent Orchestration Runs (Neon PostgreSQL)</CardTitle>
          </div>
          <CardDescription>
            Real execution history stored in `agent_runs` for your account.
          </CardDescription>
        </CardHeader>

        <CardContent className="pt-5">
          {recentRuns.length === 0 ? (
            <div className="flex flex-col items-start justify-between gap-3 rounded-lg border border-dashed border-border bg-background/60 p-4 sm:flex-row sm:items-center">
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">No orchestration runs yet</p>
                <p className="text-xs text-muted-foreground">
                  Launch a task in Project Workspace to record Coordinator, Planner, Architect,
                  Developer, Reviewer, and Tester runs.
                </p>
              </div>
              <Button size="sm" asChild>
                <Link href="/workspace">Open Workspace</Link>
              </Button>
            </div>
          ) : (
            <div className="space-y-2.5">
              {recentRuns.map((run) => (
                <Link
                  key={run.id}
                  href={`/workspace?projectId=${run.projectId}&runId=${run.id}`}
                  className="flex flex-col justify-between gap-2 rounded-lg border border-border/80 bg-background/60 p-3.5 transition-colors hover:border-primary/40 hover:bg-accent/40 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {run.title}
                      </span>
                      <Badge
                        variant="outline"
                        className={`font-mono text-[10px] ${getExecutionStatusBadgeClass(run.status)}`}
                      >
                        {run.status}
                      </Badge>
                      {run.status === "completed" && run.tokenUsage?.testerNoChangesNeeded ? (
                        <Badge
                          variant="outline"
                          className="border-emerald-500/35 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                        >
                          Tester: Verified Unchanged
                        </Badge>
                      ) : null}
                    </div>
                    <p className="truncate text-xs text-muted-foreground">
                      {run.summary ?? run.errorMessage ?? run.prompt}
                    </p>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-3 font-mono text-[11px] text-muted-foreground">
                    <span>
                      {run.tokenUsage?.modelsUsed?.join(" + ") ?? run.tokenUsage?.model ?? "gemini"}
                    </span>
                    <span>{formatDurationMs(run.tokenUsage?.durationMs)}</span>
                    <span>Tokens: {formatTokenCount(run.tokenUsage?.totalTokens)}</span>
                    {typeof run.tokenUsage?.patchCount === "number" ? (
                      <span>
                        P:{run.tokenUsage.patchCount} · F:{run.tokenUsage.reviewFindingCount ?? 0} ·
                        T:{run.tokenUsage.testProposalCount ?? 0}
                      </span>
                    ) : null}
                    <ArrowUpRight className="size-3.5 text-primary" aria-hidden="true" />
                  </div>
                </Link>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <CardTitle className="text-base">Configured Agent Contracts</CardTitle>
          <CardDescription>
            Coordinator, Planner, Architect, Developer, Reviewer, and Tester are active in Phase 4.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 pt-5 md:grid-cols-2 xl:grid-cols-3">
          {AGENT_ROSTER.map((agent) => (
            <div
              key={agent.role}
              className="flex flex-col justify-between rounded-lg border border-border/80 bg-background/60 p-4"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{agent.name}</h3>
                  <Badge
                    variant="outline"
                    className={
                      agent.targetPhase <= 4
                        ? "border-emerald-500/30 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                        : "font-mono text-[10px] text-muted-foreground"
                    }
                  >
                    {agent.targetPhase <= 4
                      ? `Phase ${agent.targetPhase} · Active`
                      : `Phase ${agent.targetPhase}`}
                  </Badge>
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">{agent.summary}</p>
                <ul className="space-y-1 pt-1 text-xs text-foreground/85">
                  {agent.responsibilities.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <span className="mt-1.5 size-1 shrink-0 rounded-full bg-primary" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
              <div className="mt-4 space-y-1 border-t border-border/60 pt-2.5 font-mono text-[10px] text-muted-foreground">
                <p className="truncate">IN: {agent.inputContract}</p>
                <p className="truncate">OUT: {agent.outputContract}</p>
              </div>
            </div>
          ))}
        </CardContent>
      </Card>

      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Container className="size-4 text-primary" aria-hidden="true" />
              <CardTitle className="text-base">
                Isolated Sandbox Test Executions (`test_executions`)
              </CardTitle>
            </div>
            <Button variant="outline" size="xs" asChild>
              <Link href="/tests">
                Open Tests Console
                <ArrowUpRight className="size-3" aria-hidden="true" />
              </Link>
            </Button>
          </div>
          <CardDescription>
            Actually executed container test runs triggered after explicit bundle approval.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-5">
          {recentExecutions.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              Zero isolated sandbox test executions recorded yet.
            </p>
          ) : (
            <div className="space-y-2.5">
              {recentExecutions.map((exec) => (
                <Link
                  key={exec.id}
                  href={`/tests`}
                  className="flex flex-col justify-between gap-2 rounded-lg border border-border/80 bg-background/60 p-3.5 transition-colors hover:border-primary/40 hover:bg-accent/40 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-foreground">
                        {exec.runTitle ?? `Run ${exec.runId.slice(0, 8)}`}
                      </span>
                      <Badge
                        variant="outline"
                        className={`font-mono text-[10px] ${getExecutionStatusBadgeClass(exec.status)}`}
                      >
                        {formatTestExecutionStatusLabel(exec.status)}
                      </Badge>
                      <Badge variant="outline" className="font-mono text-[10px]">
                        Exit {exec.exitCode ?? "—"}
                      </Badge>
                    </div>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {exec.command} · Passed: {exec.passedCount} · Failed: {exec.failedCount}
                      {exec.timedOut ? " · Timed out" : ""}
                      {exec.oomKilled ? " · OOM killed" : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-3 font-mono text-[11px] text-muted-foreground">
                    <span>{formatDurationMs(exec.durationMs)}</span>
                    <span>{formatUtcDateTime(exec.completedAt ?? exec.createdAt)}</span>
                    <ArrowUpRight className="size-3.5 text-primary" aria-hidden="true" />
                  </div>
                </Link>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
