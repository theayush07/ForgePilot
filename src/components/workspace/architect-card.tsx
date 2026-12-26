import { AlertCircle, Boxes, Database, Globe, Lock, RefreshCw, Workflow } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { ArchitectOutput } from "@/server/agents/agent-schemas";
import type { SerializedAgentTask } from "@/server/runs/service";
import { formatDurationMs, formatTokenCount, getExecutionStatusBadgeClass } from "./status-helpers";

function isArchitectOutput(output: SerializedAgentTask["output"]): output is ArchitectOutput {
  return Boolean(output && "architectureSummary" in output && "components" in output);
}

export function ArchitectCard({ task }: { task: SerializedAgentTask | undefined }) {
  const report = task && isArchitectOutput(task.output) ? task.output : null;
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
              <Boxes className="size-4" aria-hidden="true" />
            </span>
            <div>
              <CardTitle className="text-base">Architect Agent Execution</CardTitle>
              <CardDescription className="mt-0.5 text-xs">
                Logical components, API/DB impacts, data flows, trade-offs, and security design.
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

        {task?.errorDetail ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
          >
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
            <div className="space-y-1">
              <p>{task.errorDetail}</p>
              {obs?.errorCode || obs?.statusCode || obs?.requestStage ? (
                <p className="font-mono text-[10px] text-destructive/80">
                  {[
                    obs.statusCode ? `HTTP ${obs.statusCode}` : null,
                    obs.providerErrorCode ?? obs.errorCode ?? null,
                    obs.requestStage ? `stage: ${obs.requestStage}` : null,
                    obs.schemaId ? `schema: ${obs.schemaId}` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              ) : null}
            </div>
          </div>
        ) : null}

        {!report ? (
          <p className="text-xs text-muted-foreground">
            {task
              ? "Architect task did not produce a validated architecture report."
              : "Architect execution starts automatically after Planner validation succeeds."}
          </p>
        ) : (
          <>
            <div className="space-y-2 rounded-lg border border-border/70 bg-background/60 p-4">
              <p className="font-mono text-[10px] text-muted-foreground uppercase">
                Architecture Summary
              </p>
              <p className="text-xs leading-relaxed text-foreground/95">
                {report.architectureSummary}
              </p>
            </div>

            <div className="space-y-2">
              <p className="text-xs font-medium text-foreground">
                Logical Components ({report.components.length})
              </p>
              <div className="grid gap-2.5 md:grid-cols-2">
                {report.components.map((component, index) => (
                  <div
                    key={`${component.name}-${index}`}
                    className="rounded-md border border-border/70 bg-background/60 p-3 text-xs"
                  >
                    <p className="font-semibold text-foreground">{component.name}</p>
                    <p className="mt-1.5 leading-relaxed text-muted-foreground">
                      {component.responsibility}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  <Globe className="size-3 text-sky-400" aria-hidden="true" />
                  API Changes ({report.apiChanges.length})
                </p>
                {report.apiChanges.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No API changes required.</p>
                ) : (
                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {report.apiChanges.map((item) => (
                      <li key={item}>• {item}</li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  <Database className="size-3 text-emerald-400" aria-hidden="true" />
                  Database Changes ({report.databaseChanges.length})
                </p>
                {report.databaseChanges.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No schema changes required.</p>
                ) : (
                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {report.databaseChanges.map((item) => (
                      <li key={item}>• {item}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  <Workflow className="size-3 text-primary" aria-hidden="true" />
                  Data Flows ({report.dataFlows.length})
                </p>
                <ol className="space-y-1.5 text-xs text-muted-foreground">
                  {report.dataFlows.map((flow, idx) => (
                    <li key={flow}>
                      <span className="font-mono text-foreground">{idx + 1}.</span> {flow}
                    </li>
                  ))}
                </ol>
              </div>

              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  <Lock className="size-3 text-amber-400" aria-hidden="true" />
                  Security Considerations ({report.securityConsiderations.length})
                </p>
                <ul className="space-y-1.5 text-xs text-muted-foreground">
                  {report.securityConsiderations.map((item) => (
                    <li key={item}>• {item}</li>
                  ))}
                </ul>
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  Architectural Trade-Offs ({report.tradeoffs.length})
                </p>
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {report.tradeoffs.map((item) => (
                    <li key={item}>• {item}</li>
                  ))}
                </ul>
              </div>

              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  Implementation Sequence ({report.implementationSteps.length})
                </p>
                <ol className="space-y-1 text-xs text-foreground/90">
                  {report.implementationSteps.map((step, idx) => (
                    <li key={step}>
                      <span className="font-mono text-muted-foreground">{idx + 1}.</span> {step}
                    </li>
                  ))}
                </ol>
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
