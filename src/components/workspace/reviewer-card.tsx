import { AlertTriangle, CheckCircle2, HelpCircle, RefreshCw, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { ReviewerOutput } from "@/server/agents/agent-schemas";
import type { SerializedCodeReview } from "@/server/runs/engineering-service";
import type { SerializedAgentTask } from "@/server/runs/service";
import {
  formatDurationMs,
  formatTokenCount,
  getExecutionStatusBadgeClass,
  getSeverityBadgeClass,
  getVerdictBadgeClass,
} from "./status-helpers";

function isReviewerOutput(output: SerializedAgentTask["output"]): output is ReviewerOutput {
  return Boolean(output && "reviewSummary" in output && "verdict" in output);
}

interface ReviewerCardProps {
  task: SerializedAgentTask | undefined;
  codeReview: SerializedCodeReview | null;
}

export function ReviewerCard({ task, codeReview }: ReviewerCardProps) {
  const reviewerOutput = task && isReviewerOutput(task.output) ? task.output : null;
  const obs = task?.observability ?? null;
  const status = task?.status ?? "pending";
  const retries = obs?.retryCount ?? (task ? Math.max(0, task.attempt - 1) : 0);
  const attempts = obs?.attempts ?? task?.attempt ?? 0;
  const retryingState =
    task?.status === "running" && obs?.retryState?.retrying ? obs.retryState : null;

  const verdict = codeReview?.verdict ?? reviewerOutput?.verdict ?? null;
  const summary = codeReview?.summary ?? reviewerOutput?.reviewSummary ?? null;
  const findings = codeReview?.findings ?? [];
  const assumptions =
    codeReview?.unsupportedAssumptions ?? reviewerOutput?.unsupportedAssumptions ?? [];

  return (
    <Card className="border-border/90 bg-card/90">
      <CardHeader className="border-b border-border/70 pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-secondary text-primary">
              <ShieldAlert className="size-4" aria-hidden="true" />
            </span>
            <div>
              <CardTitle className="text-base">Reviewer Agent Execution</CardTitle>
              <CardDescription className="mt-0.5 text-xs">
                Security, correctness, performance, and regression audit distinguishing observed
                code evidence from AI suggestions.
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
            {verdict ? (
              <Badge
                variant="outline"
                className={`font-mono text-[10px] ${getVerdictBadgeClass(verdict)}`}
              >
                verdict: {verdict}
              </Badge>
            ) : null}
            {codeReview ? (
              <Badge
                variant="outline"
                className={`font-mono text-[10px] ${getSeverityBadgeClass(codeReview.highestSeverity)}`}
              >
                max severity: {codeReview.highestSeverity}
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

        {task?.errorDetail && !summary ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            <p className="font-medium">Reviewer Agent failed</p>
            <p className="mt-1 text-destructive/90">{task.errorDetail}</p>
          </div>
        ) : null}

        {!summary ? (
          <p className="text-xs text-muted-foreground">
            {status === "running"
              ? "Reviewer Agent is auditing proposed patches..."
              : "No persisted code review for this run yet."}
          </p>
        ) : (
          <>
            <div className="rounded-md border border-border/70 bg-background/60 p-3.5">
              <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                Review Summary
              </p>
              <p className="mt-1.5 text-sm leading-relaxed text-foreground">{summary}</p>
            </div>

            <div className="space-y-2.5">
              <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                Findings ({findings.length})
              </p>
              {findings.length === 0 ? (
                <div className="flex items-center gap-2 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-300">
                  <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                  No defects or vulnerabilities identified by Reviewer Agent.
                </div>
              ) : (
                <div className="space-y-3">
                  {findings.map((finding) => (
                    <div
                      key={finding.id}
                      className="space-y-2 rounded-md border border-border/80 bg-background/60 p-3.5 text-xs"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-0.5">
                          <p className="font-semibold text-foreground">
                            {finding.title ?? finding.category}
                          </p>
                          <p className="font-mono text-[11px] text-muted-foreground">
                            {finding.filePath}
                            {typeof finding.lineNumber === "number"
                              ? `:${finding.lineNumber}`
                              : " (line not pinned)"}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge
                            variant="outline"
                            className={`font-mono text-[10px] ${getSeverityBadgeClass(finding.severity)}`}
                          >
                            {finding.severity}
                          </Badge>
                          <Badge variant="outline" className="font-mono text-[10px]">
                            {finding.category}
                          </Badge>
                          <Badge
                            variant="outline"
                            className={`font-mono text-[10px] ${
                              finding.origin === "verified"
                                ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-300"
                                : "border-amber-500/35 bg-amber-500/10 text-amber-300"
                            }`}
                          >
                            {finding.origin === "verified" ? "Verified Defect" : "AI Suggestion"}
                          </Badge>
                          {finding.confidence ? (
                            <Badge
                              variant="outline"
                              className="font-mono text-[10px] text-muted-foreground"
                            >
                              {finding.confidence} conf
                            </Badge>
                          ) : null}
                        </div>
                      </div>

                      <p className="leading-relaxed text-foreground/90">
                        {finding.description ?? finding.explanation}
                      </p>

                      {finding.evidence ? (
                        <div className="space-y-1">
                          <span className="font-mono text-[10px] text-muted-foreground uppercase">
                            Observed Evidence
                          </span>
                          <pre className="overflow-x-auto rounded border border-border/60 bg-background/90 p-2 font-mono text-[11px] text-foreground/90">
                            {finding.evidence}
                          </pre>
                        </div>
                      ) : null}

                      {(finding.recommendation ?? finding.suggestedFix) ? (
                        <p className="rounded border border-border/60 bg-card/60 px-2.5 py-2 text-[11px] text-muted-foreground">
                          <span className="font-semibold text-foreground">Recommendation: </span>
                          {finding.recommendation ?? finding.suggestedFix}
                        </p>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {assumptions.length > 0 ? (
              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  <HelpCircle className="size-3 text-amber-400" aria-hidden="true" />
                  Unsupported Assumptions ({assumptions.length})
                </p>
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {assumptions.map((item) => (
                    <li key={item} className="flex items-start gap-2">
                      <AlertTriangle className="mt-0.5 size-3 shrink-0 text-amber-400" />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}
