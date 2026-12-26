"use client";

import { type FormEvent, useEffect, useState } from "react";
import Link from "next/link";
import {
  Activity,
  AlertCircle,
  AlertTriangle,
  Bot,
  Clock,
  Coins,
  FolderGit2,
  Loader2,
  Play,
  RefreshCw,
} from "lucide-react";
import type { ProjectDto } from "@/components/projects/types";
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
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import type { SourceContextFile } from "@/lib/source-context";
import type { AgentModelRole, ResolvedAgentModelMap } from "@/server/ai/model-config";
import type { TesterOutput } from "@/server/agents/agent-schemas";
import type { SerializedGeneratedPatch } from "@/server/runs/engineering-service";
import type { SerializedAgentRunDetail, SerializedAgentRunSummary } from "@/server/runs/service";
import type { PinnedRepositoryContext, SanitizedConnectedRepository } from "@/types/platform";
import { ArchitectCard } from "./architect-card";
import { DeveloperCard } from "./developer-card";
import { HandoffTimeline } from "./handoff-timeline";
import { PlannerCard } from "./planner-card";
import { PublishBranchPanel } from "./publish-branch-panel";
import { PullRequestPanel } from "./pull-request-panel";
import { ReviewerCard } from "./reviewer-card";
import { SourceContextPanel } from "./source-context-panel";
import {
  formatDurationMs,
  formatTokenCount,
  formatUtcDateTime,
  getExecutionStatusBadgeClass,
} from "./status-helpers";
import { TesterCard } from "./tester-card";

interface WorkspaceClientProps {
  projects: ProjectDto[];
  connectedRepositories?: SanitizedConnectedRepository[];
  initialProjectId: string | null;
  initialRuns: SerializedAgentRunSummary[];
  initialSelectedRun: SerializedAgentRunDetail | null;
  aiReadiness: {
    configured: boolean;
    model: string;
    models?: string[];
    agentModels?: ResolvedAgentModelMap;
    pricingConfigured: boolean;
  };
}

export function WorkspaceClient({
  projects,
  connectedRepositories = [],
  initialProjectId,
  initialRuns,
  initialSelectedRun,
  aiReadiness,
}: WorkspaceClientProps) {
  const [selectedProjectId, setSelectedProjectId] = useState<string>(initialProjectId ?? "");
  const [runs, setRuns] = useState<SerializedAgentRunSummary[]>(initialRuns);
  const [activeRun, setActiveRun] = useState<SerializedAgentRunDetail | null>(initialSelectedRun);
  const [prompt, setPrompt] = useState("");
  const [sourceFiles, setSourceFiles] = useState<SourceContextFile[]>([]);
  const [repositoryContext, setRepositoryContext] = useState<PinnedRepositoryContext | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [retryingRunId, setRetryingRunId] = useState<string | null>(null);
  const [isLoadingRuns, setIsLoadingRuns] = useState(false);
  const [publishSignal, setPublishSignal] = useState(0);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorDetails, setErrorDetails] = useState<string | null>(null);

  const selectedProject = projects.find((item) => item.id === selectedProjectId) ?? null;
  const linkedRepository =
    connectedRepositories.find((repo) => repo.projectId === selectedProjectId) ?? null;

  const plannerTask = activeRun?.tasks.find((task) => task.role === "planner");
  const architectTask = activeRun?.tasks.find((task) => task.role === "architect");
  const developerTask = activeRun?.tasks.find((task) => task.role === "developer");
  const reviewerTask = activeRun?.tasks.find((task) => task.role === "reviewer");
  const testerTask = activeRun?.tasks.find((task) => task.role === "tester");
  const retryingTask = activeRun?.tasks.find(
    (task) => task.status === "running" && task.observability?.retryState?.retrying,
  );
  const activeRetryState = retryingTask?.observability?.retryState ?? null;
  const fallbackTaskRetries = [
    plannerTask,
    architectTask,
    developerTask,
    reviewerTask,
    testerTask,
  ].reduce((sum, task) => sum + Math.max(0, (task?.attempt ?? 1) - 1), 0);
  const totalRunRetries = activeRun?.tokenUsage?.retryCount ?? fallbackTaskRetries;
  const developerPatches =
    activeRun?.patches.filter((patch) => patch.sourceRole === "developer") ?? [];
  const testerPatches = activeRun?.patches.filter((patch) => patch.sourceRole === "tester") ?? [];
  const patchCount = activeRun?.tokenUsage?.patchCount ?? developerPatches.length;
  const approvedPatchCount =
    activeRun?.patches.filter((patch) => patch.approvalStatus === "approved").length ?? 0;
  const reviewFindingCount =
    activeRun?.tokenUsage?.reviewFindingCount ?? activeRun?.codeReview?.findings.length ?? 0;
  const testerOutputData =
    testerTask?.output && "testCases" in testerTask.output
      ? (testerTask.output as TesterOutput)
      : null;
  const testerOutputTestCaseCount = testerOutputData?.testCases.length ?? 0;
  const testerVerifiedUnchangedCount =
    testerOutputData?.verifiedUnchangedFiles?.length ??
    activeRun?.tokenUsage?.testerVerifiedUnchangedCount ??
    0;
  const isTesterNoChangesNeeded = Boolean(
    testerOutputData?.noChangesNeeded ??
    activeRun?.tokenUsage?.testerNoChangesNeeded ??
    (testerPatches.length === 0 && testerVerifiedUnchangedCount > 0),
  );
  const testProposalCount = activeRun?.tokenUsage?.testProposalCount ?? testerOutputTestCaseCount;
  const isRetrying = retryingRunId !== null;

  async function loadRunDetail(runId: string) {
    try {
      const response = await fetch(`/api/runs/${runId}`, { cache: "no-store" });
      if (!response.ok) {
        return;
      }
      const data = (await response.json()) as { run?: SerializedAgentRunDetail };
      if (data.run) {
        setActiveRun(data.run);
      }
    } catch {
      // Polling fails softly and retries on next interval if still active.
    }
  }

  async function handleSelectProject(projectId: string) {
    setSelectedProjectId(projectId);
    setSourceFiles([]);
    setRepositoryContext(null);
    setErrorMessage(null);
    setErrorDetails(null);
    setIsLoadingRuns(true);

    try {
      const response = await fetch(`/api/projects/${projectId}/runs`, { cache: "no-store" });
      const data = (await response.json()) as {
        runs?: SerializedAgentRunSummary[];
        error?: string;
      };
      if (!response.ok || !data.runs) {
        setErrorMessage(data.error ?? "Failed to load project runs.");
        setRuns([]);
        setActiveRun(null);
        return;
      }
      setRuns(data.runs);
      const firstRun = data.runs[0];
      if (firstRun) {
        await loadRunDetail(firstRun.id);
      } else {
        setActiveRun(null);
      }
    } catch {
      setErrorMessage("Network error while loading project runs.");
    } finally {
      setIsLoadingRuns(false);
    }
  }

  // Poll while a loaded run is active or while an orchestration/retry request is in flight.
  useEffect(() => {
    const activeRunInProgress =
      activeRun && (activeRun.status === "pending" || activeRun.status === "running");

    if (!activeRunInProgress && !isSubmitting && !retryingRunId) {
      return;
    }

    const pollOnce = async () => {
      if (retryingRunId) {
        await loadRunDetail(retryingRunId);
        return;
      }

      if (isSubmitting && selectedProjectId) {
        try {
          const response = await fetch(`/api/projects/${selectedProjectId}/runs`, {
            cache: "no-store",
          });
          if (response.ok) {
            const data = (await response.json()) as { runs?: SerializedAgentRunSummary[] };
            if (data.runs) {
              setRuns(data.runs);
              const inFlight = data.runs.find(
                (run) => run.status === "running" || run.status === "pending",
              );
              if (inFlight) {
                await loadRunDetail(inFlight.id);
              }
            }
          }
        } catch {
          // Polling fails softly while initial POST is still in flight.
        }
        return;
      }

      if (activeRunInProgress && activeRun) {
        await loadRunDetail(activeRun.id);
      }
    };

    const interval = setInterval(() => {
      void pollOnce();
    }, 1500);

    return () => clearInterval(interval);
  }, [activeRun, isSubmitting, retryingRunId, selectedProjectId]);

  async function executeOrchestrationFetch(url: string, body?: Record<string, unknown>) {
    const response = await fetch(url, {
      method: "POST",
      ...(body
        ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });

    const data = (await response.json()) as {
      run?: SerializedAgentRunDetail;
      error?: string;
      code?: string;
      statusCode?: number;
      diagnostics?: {
        statusCode?: number;
        providerErrorCode?: string;
        requestStage?: string;
        schemaId?: string;
        agentName?: string;
      };
      issues?: Array<{ message: string }>;
    };

    if (data.run) {
      setActiveRun(data.run);
      setRuns((prev) => [data.run!, ...prev.filter((existing) => existing.id !== data.run!.id)]);
    }

    if (!response.ok) {
      const firstIssue = data.issues?.[0]?.message;
      const diagParts = [
        `HTTP ${data.diagnostics?.statusCode ?? data.statusCode ?? response.status}`,
        data.diagnostics?.providerErrorCode ?? data.code,
        data.diagnostics?.requestStage ? `stage: ${data.diagnostics.requestStage}` : null,
        data.diagnostics?.schemaId ? `schema: ${data.diagnostics.schemaId}` : null,
      ].filter(Boolean);
      setErrorMessage(firstIssue ?? data.error ?? "Agent orchestration failed.");
      setErrorDetails(diagParts.length > 0 ? diagParts.join(" · ") : null);
      return false;
    }

    return true;
  }

  async function handleSubmitTask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selectedProjectId || !aiReadiness.configured || isSubmitting || isRetrying) {
      return;
    }

    setErrorMessage(null);
    setErrorDetails(null);
    setIsSubmitting(true);

    try {
      const succeeded = await executeOrchestrationFetch(`/api/projects/${selectedProjectId}/runs`, {
        prompt: prompt.trim(),
        sourceFiles: sourceFiles.map((file) => ({
          path: file.path,
          content: file.content,
          language: file.language,
        })),
        ...(repositoryContext ? { repositoryContext } : {}),
      });
      if (succeeded) {
        setPrompt("");
        setSourceFiles([]);
        setRepositoryContext(null);
      }
    } catch {
      setErrorMessage("Network error while invoking Coordinator orchestration.");
      setErrorDetails(null);
    } finally {
      setIsSubmitting(false);
    }
  }

  async function handleRetryRun(runId: string) {
    if (!aiReadiness.configured || isSubmitting || isRetrying) {
      return;
    }

    setErrorMessage(null);
    setErrorDetails(null);
    setRetryingRunId(runId);

    try {
      await executeOrchestrationFetch(`/api/runs/${runId}/retry`);
    } catch {
      setErrorMessage("Network error while retrying orchestration run.");
      setErrorDetails(null);
    } finally {
      setRetryingRunId(null);
    }
  }

  if (projects.length === 0) {
    return (
      <Card className="border-dashed border-border bg-card/60">
        <CardContent className="flex flex-col items-center justify-center py-12 text-center">
          <FolderGit2 className="size-8 text-muted-foreground" aria-hidden="true" />
          <h3 className="mt-4 text-sm font-semibold text-foreground">
            Create a project to launch agent workflows
          </h3>
          <p className="mt-1 max-w-md text-xs text-muted-foreground">
            Every orchestration run belongs to an authenticated ForgePilot project stored in Neon
            PostgreSQL.
          </p>
          <Button size="sm" className="mt-5" asChild>
            <Link href="/projects">Go to Projects</Link>
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {/* Provider status notice when unconfigured */}
      {!aiReadiness.configured ? (
        <div
          role="status"
          className="flex items-start gap-3 rounded-lg border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs text-amber-200"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-400" aria-hidden="true" />
          <div className="space-y-0.5">
            <p className="font-semibold">Gemini AI Provider Not Configured</p>
            <p className="text-amber-200/80">
              Set <code className="font-mono">GEMINI_API_KEY</code> in{" "}
              <code className="font-mono">.env.local</code> on the server to enable Planner,
              Architect, Developer, Reviewer, and Tester workflows. No external requests are made
              while unconfigured.
            </p>
          </div>
        </div>
      ) : null}

      {/* Task Submission & Project Selector */}
      <div className="grid gap-6 xl:grid-cols-3">
        <Card className="border-border/90 bg-card/90 xl:col-span-2">
          <CardHeader className="border-b border-border/70 pb-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Bot className="size-4 text-primary" aria-hidden="true" />
                <CardTitle className="text-base">Engineering Task Delegation</CardTitle>
              </div>
              <Badge variant="outline" className="font-mono text-[10px] text-muted-foreground">
                Models: {aiReadiness.models?.join(" · ") ?? aiReadiness.model}
              </Badge>
            </div>
            <CardDescription className="text-xs">
              Coordinator executes Planner → Architect → Developer → Reviewer → Tester sequentially
              using structured Gemini outputs and persists all stages in Neon PostgreSQL.
            </CardDescription>
          </CardHeader>

          <CardContent className="pt-5">
            <form onSubmit={handleSubmitTask} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="workspace-project-select">Target Project</Label>
                  <Select value={selectedProjectId} onValueChange={handleSelectProject}>
                    <SelectTrigger id="workspace-project-select" className="w-full">
                      <SelectValue placeholder="Select a project" />
                    </SelectTrigger>
                    <SelectContent>
                      {projects.map((project) => (
                        <SelectItem key={project.id} value={project.id}>
                          {project.name} (/{project.slug})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                <div className="flex flex-col justify-end rounded-md border border-border/70 bg-background/60 px-3 py-2 text-xs">
                  <span className="font-mono text-[10px] text-muted-foreground uppercase">
                    Selected Context
                  </span>
                  <span className="truncate font-mono text-foreground">
                    {selectedProject
                      ? `${selectedProject.name} · ${selectedProject.defaultBranch}`
                      : "None"}
                  </span>
                </div>
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Label htmlFor="engineering-task-prompt">Engineering Task Request</Label>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {prompt.length} / 8000
                  </span>
                </div>
                <Textarea
                  id="engineering-task-prompt"
                  rows={4}
                  required
                  minLength={10}
                  maxLength={8000}
                  placeholder="Example: Add password reset functionality to my Next.js application with rate-limited token verification and audit logging."
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value)}
                  disabled={isSubmitting || isRetrying || !aiReadiness.configured}
                />
              </div>

              <SourceContextPanel
                files={sourceFiles}
                onChange={setSourceFiles}
                disabled={isSubmitting || isRetrying || !aiReadiness.configured}
                projectId={selectedProjectId || undefined}
                linkedRepository={linkedRepository}
                taskPrompt={prompt}
                repositoryContext={repositoryContext}
                onRepositoryContextChange={setRepositoryContext}
              />

              {errorMessage ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2.5 text-xs text-destructive"
                >
                  <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <div className="space-y-1">
                    <p>{errorMessage}</p>
                    {errorDetails ? (
                      <p className="font-mono text-[10px] text-destructive/80">{errorDetails}</p>
                    ) : null}
                  </div>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-[11px] text-muted-foreground">
                  Phase 4 generates proposal diffs, security reviews, and unexecuted test plans in
                  Neon. No repository files or GitHub branches are modified.
                </p>
                <Button
                  type="submit"
                  size="sm"
                  disabled={
                    isSubmitting ||
                    isRetrying ||
                    !aiReadiness.configured ||
                    prompt.trim().length < 10
                  }
                >
                  {isSubmitting ? (
                    <>
                      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      Running Pipeline...
                    </>
                  ) : (
                    <>
                      <Play className="size-3.5" aria-hidden="true" />
                      Start Engineering Workflow
                    </>
                  )}
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>

        {/* Persisted Run History */}
        <Card className="border-border/90 bg-card/90">
          <CardHeader className="border-b border-border/70 pb-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Activity className="size-4 text-primary" aria-hidden="true" />
                <CardTitle className="text-base">Run History</CardTitle>
              </div>
              {isLoadingRuns ? (
                <Loader2 className="size-3.5 animate-spin text-muted-foreground" />
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => selectedProjectId && void handleSelectProject(selectedProjectId)}
                  aria-label="Refresh run history"
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                </Button>
              )}
            </div>
            <CardDescription className="text-xs">
              Persisted orchestration runs for {selectedProject?.name ?? "project"}.
            </CardDescription>
          </CardHeader>

          <CardContent className="pt-4">
            {runs.length === 0 ? (
              <p className="py-6 text-center text-xs text-muted-foreground">
                No runs executed for this project yet.
              </p>
            ) : (
              <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                {runs.map((run) => {
                  const isSelected = activeRun?.id === run.id;
                  return (
                    <button
                      key={run.id}
                      type="button"
                      onClick={() => void loadRunDetail(run.id)}
                      className={`w-full rounded-md border p-2.5 text-left transition-colors ${
                        isSelected
                          ? "border-primary/45 bg-primary/10"
                          : "border-border/70 bg-background/60 hover:bg-accent/50"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-medium text-foreground">
                          {run.title}
                        </span>
                        <Badge
                          variant="outline"
                          className={`shrink-0 font-mono text-[10px] ${getExecutionStatusBadgeClass(run.status)}`}
                        >
                          {run.status}
                        </Badge>
                      </div>
                      <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-muted-foreground">
                        <span>{formatDurationMs(run.tokenUsage?.durationMs)}</span>
                        <span>{formatUtcDateTime(run.createdAt)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </CardContent>
        </Card>
      </div>

      {/* Selected Run Observability & Results */}
      {activeRun ? (
        <div className="space-y-6">
          <Card className="border-border/90 bg-card/90">
            <CardHeader className="border-b border-border/70 pb-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      variant="outline"
                      className={`font-mono text-[10px] ${getExecutionStatusBadgeClass(activeRun.status)}`}
                    >
                      {activeRun.status}
                    </Badge>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      Run ID: {activeRun.id}
                    </span>
                    {activeRun.repositoryContext ? (
                      <Badge
                        variant="outline"
                        className="border-primary/40 bg-primary/10 font-mono text-[10px] text-primary"
                      >
                        {activeRun.repositoryContext.fullName}@{activeRun.repositoryContext.branch}{" "}
                        ({activeRun.repositoryContext.commitSha.slice(0, 7)})
                      </Badge>
                    ) : null}
                  </div>
                  <CardTitle className="text-lg">{activeRun.title}</CardTitle>
                  <CardDescription className="text-xs leading-relaxed">
                    {activeRun.summary ?? activeRun.errorMessage ?? activeRun.prompt}
                  </CardDescription>
                </div>

                {activeRun.status === "failed" ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isRetrying || isSubmitting || !aiReadiness.configured}
                    onClick={() => void handleRetryRun(activeRun.id)}
                    className="shrink-0"
                  >
                    {retryingRunId === activeRun.id ? (
                      <>
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        Retrying Run...
                      </>
                    ) : (
                      <>
                        <RefreshCw className="size-3.5" aria-hidden="true" />
                        Retry Run
                      </>
                    )}
                  </Button>
                ) : null}
              </div>

              {activeRetryState ? (
                <div
                  role="status"
                  className="mt-3 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
                >
                  <RefreshCw className="mt-0.5 size-3.5 shrink-0 animate-spin" aria-hidden="true" />
                  <div className="space-y-0.5">
                    <p className="font-medium">{activeRetryState.message}</p>
                    <p className="font-mono text-[10px] text-amber-200/80">
                      {retryingTask?.role ? `${retryingTask.role} · ` : ""}
                      Attempt {activeRetryState.currentAttempt} of {activeRetryState.maxAttempts}
                      {activeRetryState.lastStatusCode
                        ? ` · HTTP ${activeRetryState.lastStatusCode}`
                        : ""}
                    </p>
                  </div>
                </div>
              ) : null}
            </CardHeader>

            <CardContent className="space-y-3 pt-4">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-md border border-border/70 bg-background/60 p-3">
                  <p className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground uppercase">
                    <Clock className="size-3" aria-hidden="true" />
                    Total Duration
                  </p>
                  <p className="mt-1 font-mono text-sm font-semibold text-foreground">
                    {formatDurationMs(activeRun.tokenUsage?.durationMs)}
                  </p>
                  <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                    Retries: {totalRunRetries}
                  </p>
                </div>

                <div className="rounded-md border border-border/70 bg-background/60 p-3">
                  <p className="font-mono text-[10px] text-muted-foreground uppercase">
                    Model &amp; Provider
                  </p>
                  <p
                    className="mt-1 truncate font-mono text-sm font-semibold text-foreground"
                    title={
                      activeRun.tokenUsage?.modelsUsed?.join(" + ") ??
                      activeRun.tokenUsage?.model ??
                      aiReadiness.model
                    }
                  >
                    {activeRun.tokenUsage?.modelsUsed?.join(" + ") ??
                      activeRun.tokenUsage?.model ??
                      aiReadiness.model}
                  </p>
                  <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                    Provider: {activeRun.tokenUsage?.provider ?? "gemini"}
                    {activeRun.tokenUsage?.generationModes?.length
                      ? ` · ${activeRun.tokenUsage.generationModes.join(", ")}`
                      : ""}
                  </p>
                </div>

                <div className="rounded-md border border-border/70 bg-background/60 p-3">
                  <p className="font-mono text-[10px] text-muted-foreground uppercase">
                    Token Usage (Provider)
                  </p>
                  <p className="mt-1 font-mono text-sm font-semibold text-foreground">
                    {formatTokenCount(activeRun.tokenUsage?.totalTokens)}
                  </p>
                  <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                    In: {formatTokenCount(activeRun.tokenUsage?.inputTokens)} · Out:{" "}
                    {formatTokenCount(activeRun.tokenUsage?.outputTokens)}
                  </p>
                </div>

                <div className="rounded-md border border-border/70 bg-background/60 p-3">
                  <p className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground uppercase">
                    <Coins className="size-3" aria-hidden="true" />
                    Estimated Cost &amp; Artifacts
                  </p>
                  <p className="mt-1 font-mono text-sm font-semibold text-foreground">
                    {typeof activeRun.tokenUsage?.estimatedCostUsd === "number"
                      ? `$${activeRun.tokenUsage.estimatedCostUsd.toFixed(6)} (est.)`
                      : "Pricing not configured"}
                  </p>
                  <p className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                    Dev: {patchCount} · Tester patches: {testerPatches.length}
                    {testerVerifiedUnchangedCount > 0
                      ? ` (${testerVerifiedUnchangedCount} unchanged verified)`
                      : ""}{" "}
                    · Approved: {approvedPatchCount}/{activeRun.patches.length} · Tests:{" "}
                    {testProposalCount} · Findings: {reviewFindingCount}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background/40 px-3 py-2 font-mono text-[11px]">
                <div className="flex flex-wrap items-center gap-2">
                  {[
                    { label: "Planner", role: "planner" as AgentModelRole, task: plannerTask },
                    {
                      label: "Architect",
                      role: "architect" as AgentModelRole,
                      task: architectTask,
                    },
                    {
                      label: "Developer",
                      role: "developer" as AgentModelRole,
                      task: developerTask,
                    },
                    { label: "Reviewer", role: "reviewer" as AgentModelRole, task: reviewerTask },
                    { label: "Tester", role: "tester" as AgentModelRole, task: testerTask },
                  ].map((stage) => {
                    const stageModel =
                      stage.task?.observability?.model ??
                      activeRun.tokenUsage?.modelsByRole?.[stage.role] ??
                      aiReadiness.agentModels?.[stage.role]?.model;
                    return (
                      <span
                        key={stage.label}
                        className="inline-flex items-center gap-1.5 text-muted-foreground"
                        title={stageModel ? `${stage.label}: ${stageModel}` : undefined}
                      >
                        <span>{stage.label}</span>
                        <Badge
                          variant="outline"
                          className={`font-mono text-[10px] ${getExecutionStatusBadgeClass(stage.task?.status ?? "pending")}`}
                        >
                          {stage.task?.status ?? "pending"}
                        </Badge>
                        {stage.role === "tester" &&
                        stage.task?.status === "completed" &&
                        isTesterNoChangesNeeded ? (
                          <Badge
                            variant="outline"
                            className="border-emerald-500/35 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                          >
                            no changes needed
                          </Badge>
                        ) : null}
                        {stageModel ? (
                          <span className="hidden text-[10px] text-muted-foreground/80 xl:inline">
                            ({stageModel})
                          </span>
                        ) : null}
                      </span>
                    );
                  })}
                </div>
                <span className="text-[10px] text-muted-foreground">
                  Source files: {activeRun.sourceFiles.length}
                </span>
              </div>
            </CardContent>
          </Card>

          {activeRun.status === "completed" && activeRun.patches.length > 0 ? (
            <div className="space-y-4">
              <PublishBranchPanel
                runId={activeRun.id}
                approvalSignal={approvedPatchCount}
                onPublished={() => setPublishSignal((n) => n + 1)}
              />
              <PullRequestPanel
                runId={activeRun.id}
                publishSignal={publishSignal + approvedPatchCount}
              />
            </div>
          ) : null}

          <Tabs defaultValue="plan" className="space-y-4">
            <TabsList className="flex h-auto flex-wrap gap-1 bg-muted/80 p-1">
              <TabsTrigger value="plan" className="text-xs">
                Planner
              </TabsTrigger>
              <TabsTrigger value="architecture" className="text-xs">
                Architect
              </TabsTrigger>
              <TabsTrigger value="developer" className="text-xs">
                Developer ({developerPatches.length})
              </TabsTrigger>
              <TabsTrigger value="reviewer" className="text-xs">
                Reviewer ({activeRun.codeReview?.findings.length ?? 0})
              </TabsTrigger>
              <TabsTrigger value="tester" className="text-xs">
                Tester (
                {testerPatches.length > 0
                  ? `${testerPatches.length} patches`
                  : isTesterNoChangesNeeded
                    ? `${testProposalCount} · no patch needed`
                    : testProposalCount}
                )
              </TabsTrigger>
              <TabsTrigger value="timeline" className="text-xs">
                Handoffs ({activeRun.messages.length})
              </TabsTrigger>
            </TabsList>

            <TabsContent value="plan">
              <PlannerCard task={plannerTask} />
            </TabsContent>

            <TabsContent value="architecture">
              <ArchitectCard task={architectTask} />
            </TabsContent>

            <TabsContent value="developer">
              <DeveloperCard
                task={developerTask}
                patches={developerPatches}
                findings={activeRun.codeReview?.findings ?? []}
                onPatchUpdated={(updatedPatch: SerializedGeneratedPatch) =>
                  setActiveRun((prev) =>
                    prev
                      ? {
                          ...prev,
                          patches: prev.patches.map((item) =>
                            item.id === updatedPatch.id ? updatedPatch : item,
                          ),
                        }
                      : prev,
                  )
                }
              />
            </TabsContent>

            <TabsContent value="reviewer">
              <ReviewerCard task={reviewerTask} codeReview={activeRun.codeReview} />
            </TabsContent>

            <TabsContent value="tester">
              <TesterCard
                task={testerTask}
                patches={testerPatches}
                findings={activeRun.codeReview?.findings ?? []}
                onPatchUpdated={(updatedPatch: SerializedGeneratedPatch) =>
                  setActiveRun((prev) =>
                    prev
                      ? {
                          ...prev,
                          patches: prev.patches.map((item) =>
                            item.id === updatedPatch.id ? updatedPatch : item,
                          ),
                        }
                      : prev,
                  )
                }
              />
            </TabsContent>

            <TabsContent value="timeline">
              <HandoffTimeline messages={activeRun.messages} />
            </TabsContent>
          </Tabs>
        </div>
      ) : null}
    </div>
  );
}
