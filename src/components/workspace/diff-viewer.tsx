"use client";

import { useState } from "react";
import { AlertCircle, Check, FileDiff, Loader2, ShieldAlert, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { ReviewFindingRecord } from "@/server/db/schema";
import type { SerializedGeneratedPatch } from "@/server/runs/engineering-service";
import {
  formatUtcDateTime,
  getApprovalStatusBadgeClass,
  getPriorityBadgeClass,
  getSeverityBadgeClass,
} from "./status-helpers";

interface DiffViewerProps {
  patch: SerializedGeneratedPatch;
  findings?: ReadonlyArray<ReviewFindingRecord>;
  onPatchUpdated?: (updatedPatch: SerializedGeneratedPatch) => void;
}

function getDiffLineClass(line: string): string {
  if (line.startsWith("+") && !line.startsWith("+++")) {
    return "bg-emerald-500/12 text-emerald-300";
  }
  if (line.startsWith("-") && !line.startsWith("---")) {
    return "bg-destructive/15 text-red-300";
  }
  if (line.startsWith("@@")) {
    return "bg-sky-500/10 text-sky-300";
  }
  if (line.startsWith("---") || line.startsWith("+++")) {
    return "text-muted-foreground";
  }
  return "text-foreground/90";
}

function CodeLinesBlock({ content, emptyLabel }: { content: string | null; emptyLabel: string }) {
  if (!content) {
    return (
      <div className="rounded-md border border-dashed border-border/70 bg-background/40 p-4 text-xs text-muted-foreground">
        {emptyLabel}
      </div>
    );
  }

  const lines = content.split("\n");
  return (
    <div className="max-h-96 overflow-auto rounded-md border border-border/80 bg-background/85 font-mono text-[11px] leading-relaxed">
      {lines.map((line, index) => (
        <div
          key={`${index}-${line.slice(0, 24)}`}
          className="flex gap-3 px-3 py-0.5 hover:bg-muted/30"
        >
          <span className="w-8 shrink-0 text-right text-muted-foreground/60 select-none">
            {index + 1}
          </span>
          <span className="whitespace-pre text-foreground/90">{line || " "}</span>
        </div>
      ))}
    </div>
  );
}

export function DiffViewer({ patch, findings = [], onPatchUpdated }: DiffViewerProps) {
  const [submittingAction, setSubmittingAction] = useState<"approve" | "reject" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const matchingFindings = findings.filter((finding) => finding.filePath === patch.filePath);
  const diffLines = patch.unifiedDiff.replace(/\r\n/g, "\n").split("\n");
  const isApplied = patch.approvalStatus === "applied";
  const isPending = patch.approvalStatus === "pending";
  const hasValidationFailure = !patch.appliedCleanly || Boolean(patch.validationError);

  async function handleDecision(action: "approve" | "reject") {
    setActionError(null);
    setSubmittingAction(action);

    try {
      const response = await fetch(`/api/patches/${patch.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });

      const data = (await response.json()) as {
        patch?: SerializedGeneratedPatch;
        error?: string;
      };

      if (!response.ok || !data.patch) {
        setActionError(data.error ?? "Failed to update patch proposal decision.");
        return;
      }

      onPatchUpdated?.(data.patch);
    } catch {
      setActionError("Network error while saving proposal approval status.");
    } finally {
      setSubmittingAction(null);
    }
  }

  return (
    <div className="space-y-4 rounded-lg border border-border/85 bg-background/60 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <FileDiff className="size-4 text-primary" aria-hidden="true" />
            <code className="font-mono text-xs font-semibold text-foreground">
              {patch.filePath}
            </code>
            <Badge
              variant="outline"
              className={
                patch.sourceRole === "tester"
                  ? "border-violet-500/40 bg-violet-500/12 font-mono text-[10px] text-violet-300"
                  : "border-sky-500/35 bg-sky-500/10 font-mono text-[10px] text-sky-300"
              }
            >
              {patch.sourceRole === "tester" ? "Tester" : "Developer"} #{patch.sequenceOrder + 1}
            </Badge>
            <Badge variant="outline" className="font-mono text-[10px]">
              {patch.operation}
            </Badge>
            <Badge
              variant="outline"
              className={`font-mono text-[10px] ${getPriorityBadgeClass(patch.riskLevel)}`}
            >
              risk: {patch.riskLevel}
            </Badge>
            <Badge
              variant="outline"
              className={`font-mono text-[10px] ${getApprovalStatusBadgeClass(patch.approvalStatus)}`}
            >
              {patch.approvalStatus}
            </Badge>
            {hasValidationFailure ? (
              <Badge
                variant="outline"
                className="border-destructive/50 bg-destructive/15 font-mono text-[10px] text-red-300"
              >
                validation failed
              </Badge>
            ) : null}
          </div>

          {patch.rationale ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{patch.rationale}</p>
          ) : null}

          {patch.relatedTasks.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              {patch.relatedTasks.map((taskId) => (
                <code
                  key={taskId}
                  className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                >
                  {taskId}
                </code>
              ))}
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant={patch.approvalStatus === "approved" ? "default" : "outline"}
            disabled={isApplied || !isPending || hasValidationFailure || submittingAction !== null}
            onClick={() => void handleDecision("approve")}
          >
            {submittingAction === "approve" ? (
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            ) : (
              <Check className="size-3" aria-hidden="true" />
            )}
            Approve Proposal
          </Button>
          <Button
            type="button"
            size="xs"
            variant={patch.approvalStatus === "rejected" ? "destructive" : "outline"}
            disabled={isApplied || !isPending || submittingAction !== null}
            onClick={() => void handleDecision("reject")}
          >
            {submittingAction === "reject" ? (
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
            ) : (
              <X className="size-3" aria-hidden="true" />
            )}
            Reject Proposal
          </Button>
        </div>
      </div>

      {hasValidationFailure ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/45 bg-destructive/10 px-3 py-2 text-xs text-red-200"
        >
          <ShieldAlert className="mt-0.5 size-3.5 shrink-0 text-red-300" aria-hidden="true" />
          <span>
            {patch.validationError ??
              "Strict patch validation failed; approval is blocked until a clean diff is generated."}
          </span>
        </div>
      ) : null}

      {actionError ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{actionError}</span>
        </div>
      ) : null}

      <Tabs defaultValue="diff" className="space-y-2">
        <TabsList className="h-8 bg-muted/70">
          <TabsTrigger value="diff" className="text-[11px]">
            Unified Diff
          </TabsTrigger>
          <TabsTrigger value="proposed" className="text-[11px]">
            Proposed Code
          </TabsTrigger>
          <TabsTrigger value="original" className="text-[11px]">
            Original Code
          </TabsTrigger>
        </TabsList>

        <TabsContent value="diff">
          <div className="max-h-96 overflow-auto rounded-md border border-border/80 bg-background/85 font-mono text-[11px] leading-relaxed">
            {diffLines.map((line, index) => (
              <div
                key={`${index}-${line.slice(0, 24)}`}
                className={`flex gap-3 px-3 py-0.5 ${getDiffLineClass(line)}`}
              >
                <span className="w-8 shrink-0 text-right text-muted-foreground/60 select-none">
                  {index + 1}
                </span>
                <span className="whitespace-pre">{line || " "}</span>
              </div>
            ))}
          </div>
        </TabsContent>

        <TabsContent value="proposed">
          <CodeLinesBlock
            content={patch.proposedContent}
            emptyLabel={
              hasValidationFailure
                ? (patch.validationError ??
                  "Patch validation failed; no approximate code preview is displayed.")
                : patch.operation === "delete"
                  ? "File deletion proposed."
                  : "No proposed content reconstructed from unified diff."
            }
          />
        </TabsContent>

        <TabsContent value="original">
          <CodeLinesBlock
            content={patch.originalContent}
            emptyLabel={
              patch.operation === "create"
                ? "New file proposal (no original source file attached)."
                : "Original source file was not attached to this run."
            }
          />
        </TabsContent>
      </Tabs>

      {matchingFindings.length > 0 ? (
        <div className="space-y-2 rounded-md border border-border/70 bg-card/60 p-3">
          <p className="flex items-center gap-1.5 font-mono text-[10px] font-medium text-muted-foreground uppercase">
            <ShieldAlert className="size-3.5 text-amber-400" aria-hidden="true" />
            Reviewer Findings for {patch.filePath} ({matchingFindings.length})
          </p>
          <div className="space-y-1.5">
            {matchingFindings.map((finding) => (
              <div
                key={finding.id}
                className="flex flex-wrap items-start justify-between gap-2 rounded border border-border/60 bg-background/60 px-2.5 py-2 text-xs"
              >
                <div className="space-y-0.5">
                  <p className="font-medium text-foreground">
                    {finding.title ?? finding.category}
                    {typeof finding.lineNumber === "number" ? ` (L${finding.lineNumber})` : ""}
                  </p>
                  <p className="text-[11px] text-muted-foreground">
                    {finding.description ?? finding.explanation}
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <Badge
                    variant="outline"
                    className={`font-mono text-[10px] ${getSeverityBadgeClass(finding.severity)}`}
                  >
                    {finding.severity}
                  </Badge>
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {finding.origin === "verified" ? "verified" : "ai suggested"}
                  </Badge>
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 font-mono text-[10px] text-muted-foreground">
        <span>
          Proposal status saved in Neon only. Human approval never writes local files or pushes to
          GitHub.
        </span>
        <div className="flex flex-wrap items-center gap-3">
          {patch.baseSha256 || patch.proposedSha256 ? (
            <span>
              SHA-256: {patch.baseSha256 ? patch.baseSha256.slice(0, 8) : "new"} →{" "}
              {patch.proposedSha256 ? patch.proposedSha256.slice(0, 8) : "delete"}
            </span>
          ) : null}
          {patch.approvedAt ? <span>Decision: {formatUtcDateTime(patch.approvedAt)}</span> : null}
        </div>
      </div>
    </div>
  );
}
