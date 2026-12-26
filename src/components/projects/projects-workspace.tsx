"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Archive,
  ArchiveRestore,
  ArrowUpRight,
  FolderGit2,
  GitBranch,
  Pencil,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ProjectDialog } from "./project-dialog";
import type { ProjectDto } from "./types";

interface ProjectsWorkspaceProps {
  initialProjects: ProjectDto[];
}

export function ProjectsWorkspace({ initialProjects }: ProjectsWorkspaceProps) {
  const router = useRouter();
  const [projects, setProjects] = useState<ProjectDto[]>(initialProjects);
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "archived">("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingProject, setEditingProject] = useState<ProjectDto | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProjectDto | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const filteredProjects = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return projects.filter((project) => {
      if (statusFilter !== "all" && project.status !== statusFilter) {
        return false;
      }
      if (!query) {
        return true;
      }
      return (
        project.name.toLowerCase().includes(query) ||
        project.slug.toLowerCase().includes(query) ||
        (project.description?.toLowerCase().includes(query) ?? false)
      );
    });
  }, [projects, searchQuery, statusFilter]);

  function handleSaved(saved: ProjectDto, mode: "create" | "edit") {
    setProjects((prev) =>
      mode === "create"
        ? [saved, ...prev]
        : prev.map((item) => (item.id === saved.id ? saved : item)),
    );
    router.refresh();
  }

  async function handleToggleArchive(project: ProjectDto) {
    setActionError(null);
    setBusyId(project.id);
    const nextStatus = project.status === "active" ? "archived" : "active";

    try {
      const response = await fetch(`/api/projects/${project.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status: nextStatus }),
      });

      const data = (await response.json()) as { project?: ProjectDto; error?: string };
      if (!response.ok || !data.project) {
        setActionError(data.error ?? "Failed to update project status.");
        return;
      }

      setProjects((prev) => prev.map((item) => (item.id === project.id ? data.project! : item)));
      router.refresh();
    } catch {
      setActionError("Network error while updating project status.");
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) {
      return;
    }
    setActionError(null);
    setBusyId(deleteTarget.id);

    try {
      const response = await fetch(`/api/projects/${deleteTarget.id}`, {
        method: "DELETE",
      });
      const data = (await response.json()) as { deleted?: boolean; error?: string };
      if (!response.ok || !data.deleted) {
        setActionError(data.error ?? "Failed to delete project.");
        return;
      }

      setProjects((prev) => prev.filter((item) => item.id !== deleteTarget.id));
      setDeleteTarget(null);
      router.refresh();
    } catch {
      setActionError("Network error while deleting project.");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
        <div className="flex flex-1 flex-wrap items-center gap-3">
          <div className="relative w-full max-w-xs">
            <Search
              className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            />
            <Input
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder="Filter projects..."
              className="h-9 pl-8 text-xs"
              aria-label="Filter projects"
            />
          </div>

          <Tabs
            value={statusFilter}
            onValueChange={(value) => setStatusFilter(value as "all" | "active" | "archived")}
          >
            <TabsList className="h-9 bg-muted/70">
              <TabsTrigger value="all" className="text-xs">
                All ({projects.length})
              </TabsTrigger>
              <TabsTrigger value="active" className="text-xs">
                Active ({projects.filter((item) => item.status === "active").length})
              </TabsTrigger>
              <TabsTrigger value="archived" className="text-xs">
                Archived ({projects.filter((item) => item.status === "archived").length})
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </div>

        <Button
          size="sm"
          onClick={() => {
            setEditingProject(null);
            setDialogOpen(true);
          }}
        >
          <Plus className="size-4" aria-hidden="true" />
          New Project
        </Button>
      </div>

      {actionError ? (
        <div
          role="alert"
          className="rounded-md border border-destructive/40 bg-destructive/10 px-4 py-2.5 text-xs text-destructive"
        >
          {actionError}
        </div>
      ) : null}

      {/* Projects Grid or Empty State */}
      {filteredProjects.length === 0 ? (
        <Card className="border-dashed border-border bg-card/60">
          <CardContent className="flex flex-col items-center justify-center py-12 text-center">
            <span className="flex size-11 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground">
              <FolderGit2 className="size-5" aria-hidden="true" />
            </span>
            <h3 className="mt-4 text-sm font-semibold text-foreground">
              {projects.length === 0
                ? "No projects created yet"
                : "No projects match your current filter"}
            </h3>
            <p className="mt-1 max-w-md text-xs leading-relaxed text-muted-foreground">
              {projects.length === 0
                ? "Create your first ForgePilot project to persist workspace configuration and audit events in Neon PostgreSQL."
                : "Try clearing the search query or switching the status filter."}
            </p>
            {projects.length === 0 ? (
              <Button
                size="sm"
                className="mt-5"
                onClick={() => {
                  setEditingProject(null);
                  setDialogOpen(true);
                }}
              >
                <Plus className="size-4" aria-hidden="true" />
                Create First Project
              </Button>
            ) : null}
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {filteredProjects.map((project) => {
            const isBusy = busyId === project.id;
            return (
              <Card
                key={project.id}
                className="flex flex-col justify-between border-border/90 bg-card/90"
              >
                <CardHeader className="pb-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          href={`/projects/${project.id}`}
                          className="truncate text-base font-semibold text-foreground transition-colors hover:text-primary"
                        >
                          {project.name}
                        </Link>
                        <Badge
                          variant="outline"
                          className={
                            project.status === "active"
                              ? "border-emerald-500/30 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                              : "border-border font-mono text-[10px] text-muted-foreground"
                          }
                        >
                          {project.status}
                        </Badge>
                      </div>
                      <p className="font-mono text-[11px] text-muted-foreground">/{project.slug}</p>
                    </div>

                    <Button variant="ghost" size="icon-xs" asChild>
                      <Link
                        href={`/projects/${project.id}`}
                        aria-label={`View ${project.name} details`}
                      >
                        <ArrowUpRight className="size-3.5" aria-hidden="true" />
                      </Link>
                    </Button>
                  </div>
                  <CardDescription className="line-clamp-2 pt-1 text-xs leading-relaxed">
                    {project.description ?? "No project description provided."}
                  </CardDescription>
                </CardHeader>

                <CardContent className="space-y-3 pt-0">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-3 font-mono text-[11px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <GitBranch className="size-3" aria-hidden="true" />
                      {project.defaultBranch}
                    </span>
                    <span>Updated {new Date(project.updatedAt).toISOString().slice(0, 10)}</span>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button variant="outline" size="xs" asChild>
                      <Link href={`/projects/${project.id}`}>Details</Link>
                    </Button>
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={isBusy}
                        onClick={() => {
                          setEditingProject(project);
                          setDialogOpen(true);
                        }}
                      >
                        <Pencil className="size-3" aria-hidden="true" />
                        Edit
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={isBusy}
                        onClick={() => void handleToggleArchive(project)}
                      >
                        {project.status === "active" ? (
                          <>
                            <Archive className="size-3" aria-hidden="true" />
                            Archive
                          </>
                        ) : (
                          <>
                            <ArchiveRestore className="size-3" aria-hidden="true" />
                            Restore
                          </>
                        )}
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={isBusy}
                        className="text-destructive hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => setDeleteTarget(project)}
                      >
                        <Trash2 className="size-3" aria-hidden="true" />
                        Delete
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      {/* Create / Edit Modal */}
      <ProjectDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        editingProject={editingProject}
        onSaved={handleSaved}
      />

      {/* Delete Confirmation Modal */}
      <Dialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)}>
        <DialogContent className="border-border bg-card sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Delete Project</DialogTitle>
            <DialogDescription>
              This will permanently remove{" "}
              <span className="font-semibold text-foreground">{deleteTarget?.name}</span> and its
              associated runs from PostgreSQL while retaining the deletion audit record.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setDeleteTarget(null)}
              disabled={Boolean(busyId)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              onClick={() => void handleConfirmDelete()}
              disabled={Boolean(busyId)}
            >
              {busyId ? "Deleting..." : "Delete Project"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
