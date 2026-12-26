import {
  AlertCircle,
  CheckCircle2,
  Compass,
  HelpCircle,
  ListChecks,
  RefreshCw,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { PlannerOutput } from "@/server/agents/agent-schemas";
import type { SerializedAgentTask } from "@/server/runs/service";
import {
  formatDurationMs,
  formatTokenCount,
  getExecutionStatusBadgeClass,
  getPriorityBadgeClass,
} from "./status-helpers";

function isPlannerOutput(output: SerializedAgentTask["output"]): output is PlannerOutput {
  return Boolean(output && "subtasks" in output && "taskTitle" in output);
}

export function PlannerCard({ task }: { task: SerializedAgentTask | undefined }) {
  const plan = task && isPlannerOutput(task.output) ? task.output : null;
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
              <Compass className="size-4" aria-hidden="true" />
            </span>
            <div>
              <CardTitle className="text-base">Planner Agent Execution</CardTitle>
              <CardDescription className="mt-0.5 text-xs">
                Requirements extraction, prioritized subtasks, risk identification, and complexity
                estimate.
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
            {plan ? (
              <Badge variant="outline" className="font-mono text-[10px] text-muted-foreground">
                complexity: {plan.complexity}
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

        {!plan ? (
          <p className="text-xs text-muted-foreground">
            {task
              ? "Planner task has not produced a validated plan."
              : "Submit an engineering task to generate a structured Planner output."}
          </p>
        ) : (
          <>
            <div className="space-y-1.5 rounded-lg border border-border/70 bg-background/60 p-4">
              <p className="font-mono text-[10px] text-muted-foreground uppercase">
                Task Title &amp; Objective
              </p>
              <h3 className="text-sm font-semibold text-foreground">{plan.taskTitle}</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">{plan.objective}</p>
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <ListChecks className="size-3.5 text-primary" aria-hidden="true" />
                <span>Actionable Subtasks ({plan.subtasks.length})</span>
              </div>
              <div className="space-y-2">
                {plan.subtasks.map((subtask) => (
                  <div
                    key={subtask.id}
                    className="rounded-md border border-border/70 bg-background/60 p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <code className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-foreground">
                          {subtask.id}
                        </code>
                        <span className="font-medium text-foreground">{subtask.title}</span>
                      </div>
                      <Badge
                        variant="outline"
                        className={`font-mono text-[10px] ${getPriorityBadgeClass(subtask.priority)}`}
                      >
                        {subtask.priority}
                      </Badge>
                    </div>
                    <p className="mt-1.5 leading-relaxed text-muted-foreground">
                      {subtask.description}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  <CheckCircle2 className="size-3 text-emerald-400" aria-hidden="true" />
                  Requirements ({plan.requirements.length})
                </p>
                <ul className="space-y-1 text-xs text-foreground/90">
                  {plan.requirements.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <span className="mt-1.5 size-1 shrink-0 rounded-full bg-primary" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  <AlertCircle className="size-3 text-amber-400" aria-hidden="true" />
                  Risks ({plan.risks.length})
                </p>
                {plan.risks.length === 0 ? (
                  <p className="text-xs text-muted-foreground">None listed.</p>
                ) : (
                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {plan.risks.map((item) => (
                      <li key={item} className="flex items-start gap-2">
                        <span className="mt-1.5 size-1 shrink-0 rounded-full bg-amber-400" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {plan.assumptions.length > 0 || plan.openQuestions.length > 0 ? (
              <div className="grid gap-4 md:grid-cols-2">
                <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                  <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                    Assumptions ({plan.assumptions.length})
                  </p>
                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {plan.assumptions.map((item) => (
                      <li key={item}>• {item}</li>
                    ))}
                  </ul>
                </div>

                <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                  <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                    <HelpCircle className="size-3 text-sky-400" aria-hidden="true" />
                    Open Questions ({plan.openQuestions.length})
                  </p>
                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {plan.openQuestions.map((item) => (
                      <li key={item}>• {item}</li>
                    ))}
                  </ul>
                </div>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
