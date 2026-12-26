import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ArrowUpRight, Calendar, ExternalLink, GitBranch, Layers } from "lucide-react";
import { SectionHeader } from "@/components/dashboard/section-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { requireServerSession } from "@/server/auth/session";
import { projectIdParamSchema } from "@/server/projects/schemas";
import { getUserProjectById } from "@/server/projects/service";
import { listProjectRuns } from "@/server/runs/service";

export const metadata: Metadata = {
  title: "Project Details",
};

interface ProjectDetailPageProps {
  params: Promise<{ projectId: string }>;
}

export default async function ProjectDetailPage({ params }: ProjectDetailPageProps) {
  const session = await requireServerSession();
  const { projectId: rawId } = await params;

  const parsedId = projectIdParamSchema.safeParse(rawId);
  if (!parsedId.success) {
    notFound();
  }

  const [project, runs] = await Promise.all([
    getUserProjectById(session.user.id, parsedId.data),
    listProjectRuns(session.user.id, parsedId.data, 10),
  ]);
  if (!project) {
    notFound();
  }
  const runCount = runs?.length ?? 0;

  return (
    <div className="space-y-6">
      <SectionHeader
        title={project.name}
        description={project.description ?? "Authenticated ForgePilot project workspace."}
        targetPhase={2}
        statusLabel={project.status === "active" ? "Active Project" : "Archived"}
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <Link href="/projects">
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                Back to Projects
              </Link>
            </Button>
            <Button size="sm" asChild>
              <Link href={`/workspace?projectId=${project.id}`}>
                Open in Workspace
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          </>
        }
      />

      <div className="grid gap-4 md:grid-cols-3">
        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Slug &amp; Identity
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1">
            <p className="font-mono text-sm font-semibold text-foreground">/{project.slug}</p>
            <p className="truncate font-mono text-[11px] text-muted-foreground">{project.id}</p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Default Branch
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1">
            <div className="flex items-center gap-2 font-mono text-sm font-semibold text-foreground">
              <GitBranch className="size-4 text-primary" aria-hidden="true" />
              <span>{project.defaultBranch}</span>
            </div>
            {project.repositoryUrl ? (
              <a
                href={project.repositoryUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-mono text-[11px] text-primary hover:underline"
              >
                <span className="truncate">{project.repositoryUrl}</span>
                <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
              </a>
            ) : (
              <p className="text-xs text-muted-foreground">No repository linked yet (Phase 5)</p>
            )}
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Timestamps
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-1 font-mono text-xs text-muted-foreground">
            <p className="flex items-center gap-1.5">
              <Calendar className="size-3.5" aria-hidden="true" />
              Created {project.createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC
            </p>
            <p className="pl-5">
              Updated {project.updatedAt.toISOString().slice(0, 16).replace("T", " ")} UTC
            </p>
          </CardContent>
        </Card>
      </div>

      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers className="size-4 text-primary" aria-hidden="true" />
              <CardTitle className="text-base">Execution &amp; Repository Readiness</CardTitle>
            </div>
            <Badge variant="outline" className="font-mono text-[11px] text-muted-foreground">
              Phase 4 Active · Phase 5 Pending
            </Badge>
          </div>
          <CardDescription>
            Database persistence, owner-scoped authorization, and multi-agent engineering
            orchestration are active. GitHub repository binding activates in Phase 5.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 pt-5 sm:grid-cols-3">
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5 text-xs">
            <p className="font-medium text-foreground">Agent Runs</p>
            <p className="mt-1 text-muted-foreground">
              Active (Phase 4): {runCount} persisted {runCount === 1 ? "run" : "runs"} for this
              project.
            </p>
          </div>
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5 text-xs">
            <p className="font-medium text-foreground">Connected Repositories</p>
            <p className="mt-1 text-muted-foreground">
              Table ready (`connected_repositories`). Read-only GitHub inspection arrives in Phase
              5.
            </p>
          </div>
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5 text-xs">
            <p className="font-medium text-foreground">Audit Trail</p>
            <p className="mt-1 text-muted-foreground">
              Active (`audit_logs`). Project creation and mutations are recorded transactionally.
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
