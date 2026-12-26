"use client";

import { type FormEvent, useState } from "react";
import { AlertCircle, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { ProjectDto } from "./types";

interface ProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  editingProject?: ProjectDto | null;
  onSaved: (project: ProjectDto, mode: "create" | "edit") => void;
}

interface ProjectDialogFormProps {
  editingProject?: ProjectDto | null;
  onCancel: () => void;
  onSaved: (project: ProjectDto, mode: "create" | "edit") => void;
}

function ProjectDialogForm({ editingProject, onCancel, onSaved }: ProjectDialogFormProps) {
  const isEditing = Boolean(editingProject);
  const [name, setName] = useState(editingProject?.name ?? "");
  const [slug, setSlug] = useState(editingProject?.slug ?? "");
  const [description, setDescription] = useState(editingProject?.description ?? "");
  const [defaultBranch, setDefaultBranch] = useState(editingProject?.defaultBranch ?? "main");
  const [repositoryUrl, setRepositoryUrl] = useState(editingProject?.repositoryUrl ?? "");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setErrorMessage(null);
    setIsSubmitting(true);

    try {
      const endpoint = isEditing ? `/api/projects/${editingProject!.id}` : "/api/projects";
      const method = isEditing ? "PATCH" : "POST";
      const payload = isEditing
        ? {
            name: name.trim(),
            description: description.trim() || null,
            defaultBranch: defaultBranch.trim() || "main",
            repositoryUrl: repositoryUrl.trim() || null,
          }
        : {
            name: name.trim(),
            ...(slug.trim() ? { slug: slug.trim().toLowerCase() } : {}),
            description: description.trim() || null,
            defaultBranch: defaultBranch.trim() || "main",
            repositoryUrl: repositoryUrl.trim() || null,
          };

      const response = await fetch(endpoint, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      const data = (await response.json()) as {
        project?: ProjectDto;
        error?: string;
        issues?: Array<{ message: string }>;
      };

      if (!response.ok || !data.project) {
        const firstIssue = data.issues?.[0]?.message;
        setErrorMessage(firstIssue ?? data.error ?? "Failed to save project.");
        return;
      }

      onSaved(data.project, isEditing ? "edit" : "create");
      onCancel();
    } catch {
      setErrorMessage("Network error while saving project.");
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      {errorMessage ? (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      ) : null}

      <div className="space-y-2">
        <Label htmlFor="project-name">Project Name</Label>
        <Input
          id="project-name"
          required
          minLength={2}
          maxLength={80}
          placeholder="ForgePilot Platform"
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={isSubmitting}
        />
      </div>

      {!isEditing ? (
        <div className="space-y-2">
          <Label htmlFor="project-slug">
            Slug <span className="text-xs font-normal text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id="project-slug"
            placeholder="forgepilot-platform"
            value={slug}
            onChange={(event) => setSlug(event.target.value)}
            disabled={isSubmitting}
          />
        </div>
      ) : null}

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label htmlFor="project-branch">Default Branch</Label>
          <Input
            id="project-branch"
            required
            maxLength={100}
            placeholder="main"
            value={defaultBranch}
            onChange={(event) => setDefaultBranch(event.target.value)}
            disabled={isSubmitting}
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="project-repo-url">
            Repository URL{" "}
            <span className="text-xs font-normal text-muted-foreground">(optional)</span>
          </Label>
          <Input
            id="project-repo-url"
            type="url"
            placeholder="https://github.com/org/repo"
            value={repositoryUrl}
            onChange={(event) => setRepositoryUrl(event.target.value)}
            disabled={isSubmitting}
          />
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="project-description">Description</Label>
        <Textarea
          id="project-description"
          rows={3}
          maxLength={1000}
          placeholder="Architecture notes, scope, and repository context..."
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          disabled={isSubmitting}
        />
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel} disabled={isSubmitting}>
          Cancel
        </Button>
        <Button type="submit" disabled={isSubmitting}>
          {isSubmitting ? (
            <>
              <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              Saving...
            </>
          ) : isEditing ? (
            "Save Changes"
          ) : (
            "Create Project"
          )}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function ProjectDialog({ open, onOpenChange, editingProject, onSaved }: ProjectDialogProps) {
  const isEditing = Boolean(editingProject);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="border-border bg-card sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{isEditing ? "Edit Project" : "Create Project"}</DialogTitle>
          <DialogDescription>
            {isEditing
              ? "Update workspace metadata persisted in Neon PostgreSQL."
              : "Create an authenticated ForgePilot project stored in Neon PostgreSQL."}
          </DialogDescription>
        </DialogHeader>
        {open ? (
          <ProjectDialogForm
            key={editingProject?.id ?? "create"}
            editingProject={editingProject}
            onCancel={() => onOpenChange(false)}
            onSaved={onSaved}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
