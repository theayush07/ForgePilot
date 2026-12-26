"use client";

import { useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  CheckCircle2,
  Container,
  Loader2,
  Play,
  ShieldCheck,
  Terminal,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type {
  ExecutionBundleReadiness,
  SerializedTestExecution,
} from "@/server/execution/execution-service";
import {
  formatDurationMs,
  formatTestExecutionStatusLabel,
  formatUtcDateTime,
  getExecutionStatusBadgeClass,
} from "./status-helpers";

interface RunBundleLauncherItem {
  runId: string;
  runTitle: string;
  projectId: string;
  projectName: string;
  readiness: ExecutionBundleReadiness;
}

interface TestExecutionsPanelProps {
  initialExecutions: SerializedTestExecution[];
  launchableBundles: RunBundleLauncherItem[];
}

export function TestExecutionsPanel({
  initialExecutions,
  launchableBundles,
}: TestExecutionsPanelProps) {
  const [executions, setExecutions] = useState<SerializedTestExecution[]>(initialExecutions);
  const [executingRunId, setExecutingRunId] = useState<string | null>(null);
  const [execError, setExecError] = useState<{ runId: string; message: string } | null>(null);

  const runAttemptCounts = new Map<string, number>();
  for (const item of executions) {
    runAttemptCounts.set(item.runId, (runAttemptCounts.get(item.runId) ?? 0) + 1);
  }

  async function handleExecuteRun(runId: string) {
    setExecutingRunId(runId);
    setExecError(null);
    try {
      const response = await fetch(`/api/runs/${runId}/execute`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ commandId: "vitest_run" }),
      });
      const payload = (await response.json()) as {
        execution?: SerializedTestExecution;
        error?: string;
      };
      if (!response.ok || !payload.execution) {
        setExecError({
          runId,
          message: payload.error ?? `Execution blocked (HTTP ${response.status}).`,
        });
        return;
      }
      setExecutions((prev) => [payload.execution!, ...prev]);
    } catch {
      setExecError({
        runId,
        message: "Network failure communicating with execution sandbox endpoint.",
      });
    } finally {
      setExecutingRunId(null);
    }
  }

  return (
    <div className="space-y-6">
      {/* Section 2: Human-Approved Execution Bundles (Gate before Docker Execution) */}
      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldCheck className="size-4 text-emerald-400" aria-hidden="true" />
              <CardTitle className="text-base">
                Human-Approved Patch Bundles (Sandbox Gate)
              </CardTitle>
            </div>
            <Badge variant="outline" className="font-mono text-[10px]">
              {launchableBundles.filter((b) => b.readiness.ready).length} /{" "}
              {launchableBundles.length} Ready
            </Badge>
          </div>
          <CardDescription className="text-xs">
            Execution requires explicit human approval of all Developer patches and all Tester
            proposed test changes. Unapproved, rejected, or incomplete bundles are rejected
            server-side.
          </CardDescription>
        </CardHeader>

        <CardContent className="pt-4">
          {launchableBundles.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No completed Developer + Tester bundles awaiting execution.
            </p>
          ) : (
            <div className="space-y-3">
              {launchableBundles.map(({ runId, runTitle, projectId, projectName, readiness }) => (
                <div
                  key={runId}
                  className="flex flex-col justify-between gap-3 rounded-lg border border-border/80 bg-background/60 p-3.5 sm:flex-row sm:items-center"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        href={`/workspace?projectId=${projectId}&runId=${runId}`}
                        className="truncate text-sm font-medium text-foreground hover:text-primary"
                      >
                        {runTitle}
                      </Link>
                      {readiness.ready ? (
                        <Badge
                          variant="outline"
                          className="border-emerald-500/35 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                        >
                          Approved Bundle Ready
                        </Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className="border-amber-500/35 bg-amber-500/10 font-mono text-[10px] text-amber-300"
                        >
                          Approval Incomplete
                        </Badge>
                      )}
                    </div>
                    <p className="font-mono text-[11px] text-muted-foreground">
                      {projectName} · Developer: {readiness.developerApprovedCount}/
                      {readiness.developerPatchCount} approved ·{" "}
                      {readiness.testerProposedFileCount === 0 && readiness.testerNoChangesNeeded
                        ? `Tester: No changes needed (${readiness.testerVerifiedUnchangedCount ?? 1} verified)`
                        : `Tester: ${readiness.testerApprovedCount}/${readiness.testerProposedFileCount} approved`}
                    </p>
                    {readiness.blockingReason ? (
                      <p className="text-xs text-amber-300/90">{readiness.blockingReason}</p>
                    ) : null}
                    {execError && execError.runId === runId ? (
                      <p className="text-xs text-destructive">{execError.message}</p>
                    ) : null}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={readiness.ready ? "default" : "outline"}
                      disabled={!readiness.ready || executingRunId !== null}
                      onClick={() => void handleExecuteRun(runId)}
                    >
                      {executingRunId === runId ? (
                        <>
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                          Running Sandbox...
                        </>
                      ) : (
                        <>
                          <Play className="size-3.5" aria-hidden="true" />
                          Run in Docker Sandbox
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Section 3: Actually Executed Sandbox Results (`test_executions`) */}
      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Container className="size-4 text-primary" aria-hidden="true" />
              <CardTitle className="text-base">
                Actually Executed Sandbox Tests (`test_executions`)
              </CardTitle>
            </div>
            <Badge variant="outline" className="font-mono text-[10px]">
              {executions.length} Recorded
            </Badge>
          </div>
          <CardDescription className="text-xs">
            Verified execution telemetry captured from isolated, network-disabled (`--network=none`)
            non-root ARM64 Docker containers.
          </CardDescription>
        </CardHeader>

        <CardContent className="pt-4">
          {executions.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border bg-background/60 p-4 text-xs text-muted-foreground">
              Zero container executions recorded yet. Approve a complete Developer + Tester bundle
              and launch a sandboxed run to record verified results here.
            </div>
          ) : (
            <div className="space-y-4">
              {executions.map((exec) => {
                const runAttempts = runAttemptCounts.get(exec.runId) ?? 1;
                return (
                  <div
                    key={exec.id}
                    className="space-y-3 rounded-lg border border-border/80 bg-background/70 p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-semibold text-foreground">
                            {exec.runTitle ?? `Run ${exec.runId.slice(0, 8)}`}
                          </span>
                          <Badge
                            variant="outline"
                            className={`font-mono text-[10px] ${getExecutionStatusBadgeClass(exec.status)}`}
                          >
                            {formatTestExecutionStatusLabel(exec.status)}
                          </Badge>
                          <Badge variant="outline" className="font-mono text-[10px]">
                            Exit: {exec.exitCode ?? "—"}
                          </Badge>
                          {exec.timedOut ? (
                            <Badge
                              variant="outline"
                              className="border-amber-500/40 bg-amber-500/10 font-mono text-[10px] text-amber-300"
                            >
                              Timed Out
                            </Badge>
                          ) : null}
                          {exec.oomKilled ? (
                            <Badge
                              variant="outline"
                              className="border-destructive/45 bg-destructive/10 font-mono text-[10px] text-destructive"
                            >
                              OOM Killed
                            </Badge>
                          ) : null}
                          {exec.truncated ? (
                            <Badge
                              variant="outline"
                              className="border-amber-500/35 bg-amber-500/10 font-mono text-[10px] text-amber-200"
                            >
                              Logs Truncated (&gt;1 MB)
                            </Badge>
                          ) : null}
                        </div>

                        <p className="font-mono text-[11px] text-muted-foreground">
                          Command: <code>{exec.command}</code> · Duration:{" "}
                          {formatDurationMs(exec.durationMs)} · Execution Runs for Run ID:{" "}
                          {runAttempts} · {formatUtcDateTime(exec.completedAt ?? exec.createdAt)}
                        </p>
                      </div>

                      <div className="flex items-center gap-3 font-mono text-xs">
                        <span className="flex items-center gap-1 text-emerald-300">
                          <CheckCircle2 className="size-3.5" aria-hidden="true" />
                          {exec.passedCount} passed
                        </span>
                        <span className="flex items-center gap-1 text-destructive">
                          <XCircle className="size-3.5" aria-hidden="true" />
                          {exec.failedCount} failed
                        </span>
                        {exec.skippedCount > 0 ? (
                          <span className="text-muted-foreground">{exec.skippedCount} skipped</span>
                        ) : null}
                      </div>
                    </div>

                    {exec.failureSummary ? (
                      <p className="text-xs text-muted-foreground">{exec.failureSummary}</p>
                    ) : null}

                    {exec.failingSpecs.length > 0 ? (
                      <div className="rounded border border-destructive/30 bg-destructive/10 p-2.5 text-xs text-destructive">
                        <p className="flex items-center gap-1.5 font-mono text-[10px] uppercase">
                          <AlertTriangle className="size-3" aria-hidden="true" />
                          Failing Specs ({exec.failingSpecs.length})
                        </p>
                        <ul className="mt-1 space-y-0.5 font-mono text-[11px]">
                          {exec.failingSpecs.map((spec, idx) => (
                            <li key={`${spec}-${idx}`}>• {spec}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}

                    <div className="grid gap-3 md:grid-cols-2">
                      <div className="space-y-1">
                        <p className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground uppercase">
                          <Terminal className="size-3" aria-hidden="true" />
                          Console Output (stdout)
                        </p>
                        <pre className="max-h-48 overflow-auto rounded border border-border/60 bg-background/95 p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
                          {exec.stdout || exec.outputLog || "(empty)"}
                        </pre>
                      </div>

                      <div className="space-y-1">
                        <p className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground uppercase">
                          <AlertTriangle className="size-3" aria-hidden="true" />
                          Error Output (stderr)
                        </p>
                        <pre className="max-h-48 overflow-auto rounded border border-border/60 bg-background/95 p-2.5 font-mono text-[11px] leading-relaxed text-destructive/90">
                          {exec.stderr || "(no stderr)"}
                        </pre>
                      </div>
                    </div>

                    {exec.bundleDigest ? (
                      <p className="font-mono text-[10px] text-muted-foreground">
                        Bundle SHA-256: {exec.bundleDigest.slice(0, 16)}… · Image:{" "}
                        {exec.containerImage ?? "pinned-node-arm64"}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
