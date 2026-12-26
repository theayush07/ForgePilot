import type { Metadata } from "next";
import Link from "next/link";
import { ArrowUpRight, Cpu, Database, FolderGit2, ShieldCheck } from "lucide-react";
import { ModuleStatusGrid } from "@/components/dashboard/module-status-grid";
import { PipelineTopology } from "@/components/dashboard/pipeline-topology";
import { SectionHeader } from "@/components/dashboard/section-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { AGENT_ROSTER } from "@/config/agents";
import { getEnvironmentReadiness } from "@/lib/env";
import { requireServerSession } from "@/server/auth/session";
import { listUserProjects } from "@/server/projects/service";

export const metadata: Metadata = {
  title: "Dashboard",
};

export default async function DashboardPage() {
  const session = await requireServerSession();
  const [readiness, userProjects] = await Promise.all([
    Promise.resolve(getEnvironmentReadiness()),
    listUserProjects(session.user.id),
  ]);

  const configuredCount = readiness.subsystems.filter((item) => item.configured).length;
  const activeProjects = userProjects.filter((project) => project.status === "active");

  return (
    <div className="space-y-6">
      <SectionHeader
        title="ForgePilot Engineering Control Plane"
        description={`Authenticated workspace for ${session.user.name}. PostgreSQL persistence, Better Auth sessions, and Phase 4 Planner, Architect, Developer, Reviewer & Tester orchestration are active.`}
        targetPhase={4}
        statusLabel="Phase 4 Agents Active"
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <Link href="/projects">Manage Projects</Link>
            </Button>
            <Button size="sm" asChild>
              <Link href="/workspace">
                Open Workspace
                <ArrowUpRight className="size-3.5" aria-hidden="true" />
              </Link>
            </Button>
          </>
        }
      />

      {/* Real Database & Architecture Summary */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card className="border-border/90 bg-card/90">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Build Roadmap
            </CardTitle>
            <ShieldCheck className="size-4 text-emerald-400" aria-hidden="true" />
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tracking-tight">Phase 4 / 7</div>
            <p className="mt-1 text-xs text-muted-foreground">
              Planner, Architect, Developer, Reviewer &amp; Tester active
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Your Projects
            </CardTitle>
            <FolderGit2 className="size-4 text-primary" aria-hidden="true" />
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tracking-tight">
              {activeProjects.length} Active
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {userProjects.length} total persisted in Neon PostgreSQL
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Agent Roles Active
            </CardTitle>
            <Cpu className="size-4 text-emerald-400" aria-hidden="true" />
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tracking-tight">
              {AGENT_ROSTER.length} / {AGENT_ROSTER.length} Active
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              Full Phase 4 pipeline active (Phase 5 connects GitHub)
            </p>
          </CardContent>
        </Card>

        <Card className="border-border/90 bg-card/90">
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-xs font-medium text-muted-foreground uppercase">
              Subsystems Configured
            </CardTitle>
            <Database className="size-4 text-emerald-400" aria-hidden="true" />
          </CardHeader>
          <CardContent>
            <div className="font-mono text-2xl font-semibold tracking-tight">
              {configuredCount} / {readiness.subsystems.length}
            </div>
            <p className="mt-1 text-xs text-muted-foreground">DB, Auth, and UI Shell operational</p>
          </CardContent>
        </Card>
      </div>

      {/* Real PostgreSQL User Projects Preview */}
      <Card className="border-border/90 bg-card/90">
        <CardHeader className="flex flex-row items-center justify-between gap-2 border-b border-border/70 pb-4">
          <div>
            <CardTitle className="text-base">Recent Projects (Neon PostgreSQL)</CardTitle>
            <CardDescription>
              Owner-scoped records loaded directly from the `projects` table.
            </CardDescription>
          </div>
          <Button variant="outline" size="xs" asChild>
            <Link href="/projects">View All</Link>
          </Button>
        </CardHeader>
        <CardContent className="pt-5">
          {userProjects.length === 0 ? (
            <div className="flex flex-col items-start justify-between gap-3 rounded-lg border border-dashed border-border bg-background/60 p-4 sm:flex-row sm:items-center">
              <div className="space-y-1">
                <p className="text-sm font-medium text-foreground">No projects in database yet</p>
                <p className="text-xs text-muted-foreground">
                  Create a project on the Projects page to test end-to-end persistence and audit
                  logging.
                </p>
              </div>
              <Button size="sm" asChild>
                <Link href="/projects">Create Project</Link>
              </Button>
            </div>
          ) : (
            <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
              {userProjects.slice(0, 6).map((project) => (
                <Link
                  key={project.id}
                  href={`/projects/${project.id}`}
                  className="rounded-lg border border-border/80 bg-background/60 p-3.5 transition-colors hover:border-primary/40 hover:bg-accent/40"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {project.name}
                    </span>
                    <Badge
                      variant="outline"
                      className="font-mono text-[10px] text-muted-foreground"
                    >
                      {project.status}
                    </Badge>
                  </div>
                  <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">
                    /{project.slug} · {project.defaultBranch}
                  </p>
                </Link>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <PipelineTopology />

      <section className="space-y-3" aria-labelledby="subsystem-readiness-heading">
        <div className="flex items-center justify-between">
          <h3
            id="subsystem-readiness-heading"
            className="text-sm font-semibold tracking-tight text-foreground"
          >
            Platform Subsystem Readiness
          </h3>
          <Link
            href="/api/health"
            target="_blank"
            rel="noreferrer"
            className="font-mono text-xs text-primary hover:underline"
          >
            GET /api/health →
          </Link>
        </div>
        <ModuleStatusGrid subsystems={readiness.subsystems} />
      </section>
    </div>
  );
}
