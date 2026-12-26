"use client";

import {
  AlertTriangle,
  CheckCircle2,
  FileCode,
  FlaskConical,
  RefreshCw,
  ShieldAlert,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { TesterOutput } from "@/server/agents/agent-schemas";
import type { ReviewFindingRecord } from "@/server/db/schema";
import type { SerializedGeneratedPatch } from "@/server/runs/engineering-service";
import type { SerializedAgentTask } from "@/server/runs/service";
import { DiffViewer } from "./diff-viewer";
import {
  formatDurationMs,
  formatTokenCount,
  getExecutionStatusBadgeClass,
  getPriorityBadgeClass,
} from "./status-helpers";

function isTesterOutput(output: SerializedAgentTask["output"]): output is TesterOutput {
  return Boolean(output && "testSummary" in output && "testCases" in output);
}

interface TesterCardProps {
  task: SerializedAgentTask | undefined;
  patches?: ReadonlyArray<SerializedGeneratedPatch>;
  findings?: ReadonlyArray<ReviewFindingRecord>;
  onPatchUpdated?: (updatedPatch: SerializedGeneratedPatch) => void;
}

export function TesterCard({ task, patches = [], findings = [], onPatchUpdated }: TesterCardProps) {
  const testerOutput = task && isTesterOutput(task.output) ? task.output : null;
  const obs = task?.observability ?? null;
  const status = task?.status ?? "pending";
  const retries = obs?.retryCount ?? (task ? Math.max(0, task.attempt - 1) : 0);
  const attempts = obs?.attempts ?? task?.attempt ?? 0;
  const retryingState =
    task?.status === "running" && obs?.retryState?.retrying ? obs.retryState : null;
  const verifiedUnchangedFiles = testerOutput?.verifiedUnchangedFiles ?? [];
  const isVerifiedNoChanges = Boolean(
    testerOutput &&
    (testerOutput.noChangesNeeded ||
      (patches.length === 0 &&
        testerOutput.proposedTestFiles.length === 0 &&
        verifiedUnchangedFiles.length > 0)),
  );

  return (
    <Card className="border-border/90 bg-card/90">
      <CardHeader className="border-b border-border/70 pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border border-border bg-secondary text-primary">
              <FlaskConical className="size-4" aria-hidden="true" />
            </span>
            <div>
              <CardTitle className="text-base">Tester Agent Execution</CardTitle>
              <CardDescription className="mt-0.5 text-xs">
                Generates test cases, edge cases, and unified diff test file proposals. Generated
                tests are not executed in Phase 4.
              </CardDescription>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant="outline"
              className="border-sky-500/35 bg-sky-500/10 font-mono text-[10px] text-sky-300"
            >
              Proposals Only — Not Executed
            </Badge>
            <Badge
              variant="outline"
              className={`font-mono text-[10px] ${getExecutionStatusBadgeClass(status)}`}
            >
              {status}
            </Badge>
            {isVerifiedNoChanges ? (
              <Badge
                variant="outline"
                className="border-emerald-500/35 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
              >
                No Changes Needed — Verified
              </Badge>
            ) : null}
            {testerOutput ? (
              <Badge variant="outline" className="font-mono text-[10px] text-muted-foreground">
                {Array.from(new Set(testerOutput.testCases.map((tc) => tc.testType))).join(" / ")} ·{" "}
                {testerOutput.testCases.length} cases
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

        {task?.errorDetail && !testerOutput ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            <p className="font-medium">Tester Agent failed</p>
            <p className="mt-1 text-destructive/90">{task.errorDetail}</p>
          </div>
        ) : null}

        {!testerOutput ? (
          <p className="text-xs text-muted-foreground">
            {status === "running"
              ? "Tester Agent is designing test proposals..."
              : "No Tester output recorded for this run yet."}
          </p>
        ) : (
          <>
            <div className="rounded-md border border-border/70 bg-background/60 p-3.5">
              <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                Test Plan Summary
              </p>
              <p className="mt-1.5 text-sm leading-relaxed text-foreground">
                {testerOutput.testSummary}
              </p>
            </div>

            <div className="space-y-2.5">
              <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                Proposed Test Cases ({testerOutput.testCases.length})
              </p>
              <div className="space-y-2.5">
                {testerOutput.testCases.map((tc, index) => (
                  <div
                    key={`${tc.name}-${index}`}
                    className="rounded-md border border-border/70 bg-background/60 p-3 text-xs"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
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
                    <p className="mt-1 font-mono text-[11px] text-foreground/85">
                      Expected: {tc.expectedResult}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            {patches.length > 0 ? (
              <div className="space-y-3">
                <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  Persisted Tester Test File Patches ({patches.length})
                </p>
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
              </div>
            ) : testerOutput.proposedTestFiles.length > 0 ? (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="font-mono text-[10px] font-medium text-muted-foreground uppercase">
                    Proposed Test Files ({testerOutput.proposedTestFiles.length})
                  </p>
                  <Badge
                    variant="outline"
                    className="border-amber-500/35 bg-amber-500/10 font-mono text-[10px] text-amber-300"
                  >
                    Legacy Historical Proposal (Not Persisted in `generated_patches`)
                  </Badge>
                </div>
                <div className="space-y-3">
                  {testerOutput.proposedTestFiles.map((file, index) => (
                    <div
                      key={`${file.filePath}-${index}`}
                      className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3 text-xs"
                    >
                      <div className="flex items-center gap-2">
                        <FileCode className="size-3.5 text-primary" aria-hidden="true" />
                        <code className="font-mono text-[11px] font-semibold text-foreground">
                          {file.filePath}
                        </code>
                      </div>
                      <p className="text-muted-foreground">{file.rationale}</p>
                      <pre className="max-h-72 overflow-auto rounded border border-border/60 bg-background/90 p-2.5 font-mono text-[11px] leading-relaxed text-foreground/90">
                        {file.unifiedDiff ?? file.fileContent ?? ""}
                      </pre>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            {verifiedUnchangedFiles.length > 0 ? (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-emerald-300 uppercase">
                    <CheckCircle2 className="size-3.5" aria-hidden="true" />
                    Verified Unchanged Test Files ({verifiedUnchangedFiles.length})
                  </p>
                  <Badge
                    variant="outline"
                    className="border-emerald-500/35 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                  >
                    No Tester Diff Needed
                  </Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  Developer test file snapshots matched Tester verification byte-for-byte (SHA-256
                  confirmed); zero duplicate Tester patches were created.
                </p>
                <div className="space-y-2">
                  {verifiedUnchangedFiles.map((file, index) => (
                    <div
                      key={`${file.filePath}-${index}`}
                      className="space-y-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/5 p-3 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <FileCode className="size-3.5 text-emerald-300" aria-hidden="true" />
                          <code className="font-mono text-[11px] font-semibold text-foreground">
                            {file.filePath}
                          </code>
                        </div>
                        <span className="font-mono text-[10px] text-emerald-300/90">
                          SHA-256 {file.baseSha256.slice(0, 12)}… (unchanged)
                        </span>
                      </div>
                      <p className="text-muted-foreground">{file.rationale}</p>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  <AlertTriangle className="size-3 text-amber-400" aria-hidden="true" />
                  Edge Cases ({testerOutput.edgeCases.length})
                </p>
                {testerOutput.edgeCases.length === 0 ? (
                  <p className="text-xs text-muted-foreground">None listed.</p>
                ) : (
                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {testerOutput.edgeCases.map((item, index) => (
                      <li key={`${item}-${index}`}>• {item}</li>
                    ))}
                  </ul>
                )}
              </div>

              <div className="space-y-2 rounded-md border border-border/70 bg-background/60 p-3.5">
                <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
                  <ShieldAlert className="size-3 text-sky-400" aria-hidden="true" />
                  Regression Risks ({testerOutput.regressionRisks.length})
                </p>
                {testerOutput.regressionRisks.length === 0 ? (
                  <p className="text-xs text-muted-foreground">None listed.</p>
                ) : (
                  <ul className="space-y-1 text-xs text-muted-foreground">
                    {testerOutput.regressionRisks.map((item, index) => (
                      <li key={`${item}-${index}`}>• {item}</li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
