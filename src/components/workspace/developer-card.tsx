"use client";

import { AlertCircle, AlertTriangle, Code2, Package, RefreshCw, Settings2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { DeveloperOutput } from "@/server/agents/agent-schemas";
import type { ReviewFindingRecord } from "@/server/db/schema";
import type { SerializedGeneratedPatch } from "@/server/runs/engineering-service";
import type { SerializedAgentTask } from "@/server/runs/service";
import { DiffViewer } from "./diff-viewer";
import { formatDurationMs, formatTokenCount, getExecutionStatusBadgeClass } from "./status-helpers";

function isDeveloperOutput(output: SerializedAgentTask["output"]): output is DeveloperOutput {
  return Boolean(output && "implementationSummary" in output && "patches" in output);
}

interface DeveloperCardProps {
  task: SerializedAgentTask | undefined;
  patches: ReadonlyArray<SerializedGeneratedPatch>;
  findings?: ReadonlyArray<ReviewFindingRecord>;
  onPatchUpdated?: (updatedPatch: SerializedGeneratedPatch) => void;
}

export function DeveloperCard({
  task,
  patches,
  findings = [],
  onPatchUpdated,
}: DeveloperCardProps) {
  const devOutput = task && isDeveloperOutput(task.output) ? task.output : null;
  const obs = task?.observability ?? null;
  const status = task?.status ?? "pending";
  const retries = obs?.retryCount ?? (task ? Math.max(0, task.attempt - 1) : 0);
  const attempts = obs?.attempts ?? task?.attempt ?? 0;
  const retryingState =
    task?.status === "running" && obs?.retryState?.retrying ? obs.retryState : null;

  return (
    <Card className="border-border/90 bg-card/90">
      <CardHeader className="border-b border-border/70 pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-secondary text-primary">
              <Code2 className="size-4" aria-hidden="true" />
            </span>
            <div>
              <CardTitle className="text-base">Developer Agent Execution</CardTitle>
              <CardDescription className="mt-0.5 text-xs">
                Generates bounded unified diff proposals, configuration changes, and regression
                warnings from Planner, Architect, and user-supplied source files.
              </CardDescription>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className={`font-mono text-[10px] ${getExecutionStatusBadgeClass(status)}`}
            >
              {status}
            </Badge>
            {obs?.generationMode ? (
              <Badge variant="outline" className="font-mono text-[10px] text-muted-foreground">
                {obs.generationMode === "plain_text_json_fallback" ? "json fallback" : "structured"}
              </Badge>
            ) : null}
            <Badge variant="outline" className="font-mono text-[10px] text-muted-foreground">
              {patches.length || devOutput?.patches.length || 0} patch(es)
            </Badge>
          </div>
        </div>

        {task ? (
          <div className="mt-3 grid gap-2 border-t border-border/60 pt-3 font-mono text-[11px] text-muted-foreground sm:grid-cols-4">
            <span>Model: {obs?.model ?? "—"}</span>
            <span>Duration: {formatDurationMs(obs?.durationMs)}</span>
            <span>
              Retries: {retries}
              {attempts > 1 ? ` (${attempts} attempts)` : ""}
            </span>
            <span>Tokens: {formatTokenCount(obs?.usage?.totalTokens)}</span>
          </div>
        ) : null}
      </CardHeader>

      <CardContent className="space-y-5 pt-5">
        {retryingState ? (
          <div
            role="status"
            className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200"
          >
            <RefreshCw className="mt-0.5 size-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="font-medium">{retryingState.message}</p>
              <p className="font-mono text-[10px] text-amber-200/80">
                Attempt {retryingState.currentAttempt} of {retryingState.maxAttempts}
                {retryingState.lastStatusCode ? ` · HTTP ${retryingState.lastStatusCode}` : ""}
              </p>
            </div>
          </div>
        ) : null}

        {task?.errorDetail && !devOutput ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            <p className="font-medium">Developer Agent failed</p>
            <p className="mt-1 text-destructive/90">{task.errorDetail}</p>
          </div>
        ) : null}

        {!devOutput && patches.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {status === "running"
              ? "Developer Agent is generating code proposals..."
              : "No Developer output recorded for this run yet."}
          </p>
        ) : (
          <>
            {devOutput ? (
              <div className="rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  Implementation Summary
                </p>
                <p className="mt-1.5 text-sm leading-relaxed text-foreground">
                  {devOutput.implementationSummary}
                </p>
              </div>
            ) : null}

            <div className="space-y-3">
              <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                Proposed Patches ({patches.length})
              </p>
              {patches.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  Developer Agent did not emit persisted patches for this task.
                </p>
              ) : (
                <div className="space-y-4">
                  {patches.map((patch) => (
                    <DiffViewer
                      key={patch.id}
                      patch={patch}
                      findings={findings}
                      onPatchUpdated={onPatchUpdated}
                    />
                  ))}
                </div>
              )}
            </div>

            {devOutput &&
            (devOutput.recommendedDependencies.length > 0 ||
              devOutput.configurationChanges.length > 0 ||
              devOutput.potentialRegressions.length > 0) ? (
              <div className="grid gap-4 md:grid-cols-3">
                <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                  <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                    <Package className="size-3 text-primary" aria-hidden="true" />
                    Dependencies ({devOutput.recommendedDependencies.length})
                  </p>
                  {devOutput.recommendedDependencies.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No new packages recommended.</p>
                  ) : (
                    <ul className="space-y-1 text-xs text-foreground/90">
                      {devOutput.recommendedDependencies.map((dep) => (
                        <li key={dep} className="font-mono text-[11px]">
                          • {dep}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                  <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                    <Settings2 className="size-3 text-sky-400" aria-hidden="true" />
                    Config Changes ({devOutput.configurationChanges.length})
                  </p>
                  {devOutput.configurationChanges.length === 0 ? (
                    <p className="text-xs text-muted-foreground">No config changes noted.</p>
                  ) : (
                    <ul className="space-y-1 text-xs text-muted-foreground">
                      {devOutput.configurationChanges.map((item) => (
                        <li key={item}>• {item}</li>
                      ))}
                    </ul>
                  )}
                </div>

                <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                  <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                    {devOutput.potentialRegressions.length > 0 ? (
                      <AlertTriangle className="size-3 text-amber-400" aria-hidden="true" />
                    ) : (
                      <AlertCircle className="size-3 text-muted-foreground" aria-hidden="true" />
                    )}
                    Regression Risks ({devOutput.potentialRegressions.length})
                  </p>
                  {devOutput.potentialRegressions.length === 0 ? (
                    <p className="text-xs text-muted-foreground">None reported.</p>
                  ) : (
                    <ul className="space-y-1 text-xs text-muted-foreground">
                      {devOutput.potentialRegressions.map((item) => (
                        <li key={item}>• {item}</li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
