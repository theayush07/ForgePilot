"use client";

import { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  FolderGit2,
  GitBranch,
  Link2,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  ShieldCheck,
  Unlink,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type {
  GitHubBranchSummary,
  GitHubDiscoveredRepository,
  GitHubPaginationInfo,
  SanitizedConnectedRepository,
} from "@/types/platform";

export interface DiscoveryProjectOption {
  id: string;
  name: string;
  slug: string;
  defaultBranch: string;
  repositoryUrl: string | null;
}

interface GitHubRepositoryDiscoveryProps {
  isGitHubConnected: boolean;
  migrationPending?: boolean;
  projects: DiscoveryProjectOption[];
  initialConnectedRepositories: SanitizedConnectedRepository[];
}

export function GitHubRepositoryDiscovery({
  isGitHubConnected,
  migrationPending = false,
  projects,
  initialConnectedRepositories,
}: GitHubRepositoryDiscoveryProps) {
  const [selectedProjectId, setSelectedProjectId] = useState<string>(projects[0]?.id ?? "");
  const [connectedRepos, setConnectedRepos] = useState<SanitizedConnectedRepository[]>(
    initialConnectedRepositories,
  );
  const [discoveredRepos, setDiscoveredRepos] = useState<GitHubDiscoveredRepository[]>([]);
  const [pagination, setPagination] = useState<GitHubPaginationInfo>({
    page: 1,
    perPage: 10,
    hasNextPage: false,
    nextPage: null,
  });
  const [searchQuery, setSearchQuery] = useState("");
  const [branches, setBranches] = useState<GitHubBranchSummary[]>([]);
  const [selectedBranch, setSelectedBranch] = useState<string>("");
  const [hasLoadedRepos, setHasLoadedRepos] = useState(false);
  const [loadingAction, setLoadingAction] = useState<
    "discover" | "link" | "unlink" | "branches" | null
  >(null);
  const [linkingFullName, setLinkingFullName] = useState<string | null>(null);
  const [unlinkDialogOpen, setUnlinkDialogOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const activeLinkedRepo =
    connectedRepos.find((item) => item.projectId === selectedProjectId) ?? null;

  async function handleDiscoverRepos(targetPage = 1) {
    setErrorMessage(null);
    setStatusMessage(null);
    setLoadingAction("discover");

    try {
      const search = new URLSearchParams({
        page: String(targetPage),
        perPage: String(pagination.perPage),
      });
      if (searchQuery.trim()) {
        search.set("q", searchQuery.trim());
      }

      const response = await fetch(`/api/integrations/github/repos?${search.toString()}`, {
        method: "GET",
        cache: "no-store",
      });
      const data = (await response.json()) as {
        repositories?: GitHubDiscoveredRepository[];
        connectedRepositories?: SanitizedConnectedRepository[];
        pagination?: GitHubPaginationInfo;
        error?: string;
      };

      if (!response.ok || !data.repositories || !data.pagination) {
        setErrorMessage(data.error ?? "Failed to discover GitHub repositories.");
        return;
      }

      setDiscoveredRepos(data.repositories);
      if (data.connectedRepositories) {
        setConnectedRepos(data.connectedRepositories);
      }
      setPagination(data.pagination);
      setHasLoadedRepos(true);
    } catch {
      setErrorMessage("Network error while fetching accessible GitHub repositories.");
    } finally {
      setLoadingAction(null);
    }
  }

  async function handleLinkRepo(fullName: string, defaultBranch?: string) {
    if (!selectedProjectId) {
      setErrorMessage("Select or create a ForgePilot project before linking a repository.");
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setLoadingAction("link");
    setLinkingFullName(fullName);

    try {
      const response = await fetch(`/api/projects/${selectedProjectId}/repository`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fullName,
          ...(defaultBranch ? { defaultBranch } : {}),
        }),
      });
      const data = (await response.json()) as {
        repository?: SanitizedConnectedRepository;
        error?: string;
      };
      if (!response.ok || !data.repository) {
        setErrorMessage(data.error ?? "Failed to link GitHub repository to project.");
        return;
      }

      const saved = data.repository;
      setConnectedRepos((prev) => [
        saved,
        ...prev.filter((item) => item.projectId !== saved.projectId),
      ]);
      setBranches([]);
      setSelectedBranch(saved.defaultBranch);
      setStatusMessage(
        `Linked ${saved.fullName} (branch: ${saved.defaultBranch}) to selected project.`,
      );
    } catch {
      setErrorMessage("Network error while linking repository to project.");
    } finally {
      setLoadingAction(null);
      setLinkingFullName(null);
    }
  }

  async function handleConfirmUnlink() {
    if (!selectedProjectId) {
      return;
    }

    setErrorMessage(null);
    setStatusMessage(null);
    setLoadingAction("unlink");

    try {
      const response = await fetch(`/api/projects/${selectedProjectId}/repository`, {
        method: "DELETE",
      });
      const data = (await response.json()) as { unlinked?: boolean; error?: string };
      if (!response.ok) {
        setErrorMessage(data.error ?? "Failed to unlink repository from project.");
        return;
      }

      setConnectedRepos((prev) => prev.filter((item) => item.projectId !== selectedProjectId));
      setBranches([]);
      setSelectedBranch("");
      setUnlinkDialogOpen(false);
      setStatusMessage("Unlinked GitHub repository from the selected ForgePilot project.");
    } catch {
      setErrorMessage("Network error while unlinking repository.");
    } finally {
      setLoadingAction(null);
    }
  }

  async function handleLoadBranches() {
    if (!selectedProjectId || !activeLinkedRepo) {
      return;
    }

    setErrorMessage(null);
    setLoadingAction("branches");

    try {
      const response = await fetch(
        `/api/projects/${selectedProjectId}/github/branches?page=1&perPage=30`,
        { method: "GET", cache: "no-store" },
      );
      const data = (await response.json()) as {
        branches?: GitHubBranchSummary[];
        error?: string;
      };
      if (!response.ok || !data.branches) {
        setErrorMessage(data.error ?? "Failed to load repository branches.");
        return;
      }
      setBranches(data.branches);
      setSelectedBranch(activeLinkedRepo.defaultBranch);
    } catch {
      setErrorMessage("Network error while loading repository branches.");
    } finally {
      setLoadingAction(null);
    }
  }

  return (
    <Card className="border-border/90 bg-card/90">
      <CardHeader className="border-b border-border/70 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <FolderGit2 className="size-4 text-primary" aria-hidden="true" />
            <div>
              <CardTitle className="text-base">
                Repository Discovery &amp; Project Binding
              </CardTitle>
              <CardDescription>
                Discover accessible GitHub repositories, inspect branches, and select the repository
                backing each ForgePilot project.
              </CardDescription>
            </div>
          </div>

          <Badge
            variant="outline"
            className="border-border font-mono text-[11px] text-muted-foreground"
          >
            {connectedRepos.length} Linked {connectedRepos.length === 1 ? "Repo" : "Repos"}
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-4 pt-5">
        {statusMessage && (
          <div className="flex items-start gap-2.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-200">
            <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" aria-hidden="true" />
            <p>{statusMessage}</p>
          </div>
        )}

        {errorMessage && (
          <div className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive">
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <p>{errorMessage}</p>
          </div>
        )}

        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-2 rounded-lg border border-border/80 bg-background/60 p-4">
            <p className="text-xs font-medium text-foreground">1. Target ForgePilot Project</p>
            {projects.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                Create a ForgePilot project first on the Projects page to bind a GitHub repository.
              </p>
            ) : (
              <Select
                value={selectedProjectId}
                onValueChange={(value) => {
                  setSelectedProjectId(value);
                  setBranches([]);
                  setSelectedBranch("");
                  setErrorMessage(null);
                  setStatusMessage(null);
                }}
              >
                <SelectTrigger id="github-discovery-project-select" className="w-full">
                  <SelectValue placeholder="Choose a ForgePilot project" />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((project) => (
                    <SelectItem key={project.id} value={project.id}>
                      {project.name} (/{project.slug})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>

          <div className="space-y-2.5 rounded-lg border border-border/80 bg-background/60 p-4 text-xs">
            <div className="flex items-center justify-between gap-2">
              <p className="font-medium text-foreground">2. Active Project Repository</p>
              {activeLinkedRepo && (
                <Badge
                  variant="outline"
                  className="border-emerald-500/40 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                >
                  {activeLinkedRepo.isPrivate ? "Private" : "Public"}
                </Badge>
              )}
            </div>

            {activeLinkedRepo ? (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="font-mono text-sm font-semibold text-foreground">
                      {activeLinkedRepo.fullName}
                    </p>
                    <p className="mt-0.5 flex items-center gap-1 font-mono text-[11px] text-muted-foreground">
                      <GitBranch className="size-3" aria-hidden="true" />
                      Default branch: {activeLinkedRepo.defaultBranch}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!isGitHubConnected || migrationPending || loadingAction !== null}
                      onClick={handleLoadBranches}
                    >
                      {loadingAction === "branches" ? (
                        <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <GitBranch className="size-3.5" aria-hidden="true" />
                      )}
                      Branches
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="border-destructive/40 text-destructive hover:bg-destructive/10"
                      disabled={loadingAction !== null}
                      onClick={() => setUnlinkDialogOpen(true)}
                    >
                      <Unlink className="size-3.5" aria-hidden="true" />
                      Unlink
                    </Button>
                  </div>
                </div>

                {branches.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2.5">
                    <Select value={selectedBranch} onValueChange={setSelectedBranch}>
                      <SelectTrigger className="h-8 flex-1 font-mono text-xs">
                        <SelectValue placeholder="Choose default branch" />
                      </SelectTrigger>
                      <SelectContent>
                        {branches.map((branch) => (
                          <SelectItem key={branch.name} value={branch.name}>
                            {branch.name} ({branch.commitSha.slice(0, 7)})
                            {branch.protected ? " · protected" : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button
                      type="button"
                      size="sm"
                      disabled={
                        !selectedBranch ||
                        selectedBranch === activeLinkedRepo.defaultBranch ||
                        loadingAction !== null
                      }
                      onClick={() => handleLinkRepo(activeLinkedRepo.fullName, selectedBranch)}
                    >
                      Set Default Branch
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-muted-foreground">
                No GitHub repository linked to this project yet. Connect GitHub and choose a
                repository below.
              </p>
            )}
          </div>
        </div>

        {!isGitHubConnected || migrationPending ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-dashed border-border bg-background/40 p-4 text-xs text-muted-foreground">
            <Lock className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            <p>
              {migrationPending
                ? "Apply database migration 0002 and connect your GitHub account above to discover accessible repositories."
                : "Connect your GitHub App account above to list repositories and bind one to your project."}
            </p>
          </div>
        ) : (
          <div className="space-y-3 rounded-lg border border-border/80 bg-background/50 p-4">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1">
                <Search
                  className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground"
                  aria-hidden="true"
                />
                <Input
                  type="search"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Filter discovered repositories by owner/name..."
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={loadingAction !== null}
                onClick={() => handleDiscoverRepos(1)}
              >
                {loadingAction === "discover" ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                )}
                {hasLoadedRepos ? "Refresh List" : "Discover Repositories"}
              </Button>
            </div>

            {hasLoadedRepos && discoveredRepos.length === 0 ? (
              <p className="py-4 text-center text-xs text-muted-foreground">
                No accessible GitHub repositories matched your filter on page {pagination.page}.
              </p>
            ) : (
              <div className="space-y-2">
                {discoveredRepos.map((repo) => {
                  const isLinkedToSelected = activeLinkedRepo?.fullName === repo.fullName;
                  return (
                    <div
                      key={repo.externalRepoId}
                      className="flex flex-col justify-between gap-2 rounded-md border border-border/70 bg-card/70 p-3 text-xs sm:flex-row sm:items-center"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate font-mono font-semibold text-foreground">
                            {repo.fullName}
                          </span>
                          <Badge variant="outline" className="font-mono text-[10px]">
                            {repo.isPrivate ? "Private" : "Public"}
                          </Badge>
                          <Badge variant="outline" className="font-mono text-[10px]">
                            {repo.defaultBranch}
                          </Badge>
                          {repo.permissions.readContents && (
                            <span className="inline-flex items-center gap-1 text-[10px] text-emerald-400">
                              <ShieldCheck className="size-3" aria-hidden="true" />
                              Read verified
                            </span>
                          )}
                        </div>
                        {repo.description && (
                          <p className="truncate text-[11px] text-muted-foreground">
                            {repo.description}
                          </p>
                        )}
                      </div>

                      <Button
                        type="button"
                        size="sm"
                        variant={isLinkedToSelected ? "secondary" : "outline"}
                        disabled={
                          !selectedProjectId ||
                          loadingAction !== null ||
                          !repo.permissions.readContents
                        }
                        onClick={() => handleLinkRepo(repo.fullName)}
                      >
                        {loadingAction === "link" && linkingFullName === repo.fullName ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Link2 className="size-3.5" aria-hidden="true" />
                        )}
                        {isLinkedToSelected ? "Re-sync Link" : "Link to Project"}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}

            {hasLoadedRepos && (
              <div className="flex items-center justify-between border-t border-border/60 pt-2.5 text-[11px] text-muted-foreground">
                <span>Page {pagination.page}</span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pagination.page <= 1 || loadingAction !== null}
                    onClick={() => handleDiscoverRepos(pagination.page - 1)}
                  >
                    <ChevronLeft className="size-3.5" aria-hidden="true" />
                    Prev
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!pagination.hasNextPage || loadingAction !== null}
                    onClick={() => handleDiscoverRepos(pagination.nextPage ?? pagination.page + 1)}
                  >
                    Next
                    <ChevronRight className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </CardContent>

      <Dialog open={unlinkDialogOpen} onOpenChange={setUnlinkDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Unlink GitHub Repository?</DialogTitle>
            <DialogDescription>
              ForgePilot will remove the binding between this project and{" "}
              <span className="font-mono">{activeLinkedRepo?.fullName}</span>. Existing AI runs and
              patch history remain preserved.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setUnlinkDialogOpen(false)}
              disabled={loadingAction === "unlink"}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleConfirmUnlink}
              disabled={loadingAction === "unlink"}
            >
              {loadingAction === "unlink" && (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              )}
              Unlink Repository
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
