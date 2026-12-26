import type { Metadata } from "next";
import { Lock, ShieldAlert } from "lucide-react";
import { SectionHeader } from "@/components/dashboard/section-header";
import { GitHubConnectionPanel } from "@/components/integrations/github-connection-panel";
import { GitHubRepositoryDiscovery } from "@/components/integrations/github-repository-discovery";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getSanitizedGitHubConfigStatus } from "@/lib/env";
import { requireServerSession } from "@/server/auth/session";
import {
  getSanitizedGitHubConnectionStatus,
  type SanitizedGitHubConnectionStatus,
} from "@/server/github/auth-service";
import { listUserConnectedRepositories } from "@/server/github/repo-service";
import { listUserProjects } from "@/server/projects/service";

export const metadata: Metadata = {
  title: "GitHub Integrations",
};

interface IntegrationsPageProps {
  searchParams?: Promise<{ github?: string }>;
}

function isUndefinedTableError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const pgCode = "code" in error ? error.code : undefined;
  if (pgCode === "42P01") {
    return true;
  }
  const cause = "cause" in error ? error.cause : undefined;
  if (cause && typeof cause === "object" && "code" in cause && cause.code === "42P01") {
    return true;
  }
  return false;
}

const EMPTY_CONNECTION: SanitizedGitHubConnectionStatus = {
  connected: false,
  githubUserId: null,
  githubLogin: null,
  scopes: [],
  accessTokenExpiresAt: null,
  refreshTokenExpiresAt: null,
  accessTokenExpired: false,
  needsReauth: false,
  revokedAt: null,
  updatedAt: null,
};

export default async function IntegrationsPage({ searchParams }: IntegrationsPageProps) {
  const session = await requireServerSession();
  const configStatus = getSanitizedGitHubConfigStatus();
  const resolvedSearchParams = searchParams ? await searchParams : undefined;

  const [projects, connectedRepos] = await Promise.all([
    listUserProjects(session.user.id),
    listUserConnectedRepositories(session.user.id),
  ]);

  let connectionStatus = EMPTY_CONNECTION;
  let migrationPending = false;
  try {
    connectionStatus = await getSanitizedGitHubConnectionStatus(session.user.id);
  } catch (error) {
    if (isUndefinedTableError(error)) {
      migrationPending = true;
    } else {
      throw error;
    }
  }

  const callbackNotice =
    resolvedSearchParams?.github === "connected" && connectionStatus.connected
      ? `Connected GitHub account @${connectionStatus.githubLogin} with encrypted token storage.`
      : null;

  return (
    <div className="space-y-6">
      <SectionHeader
        title="GitHub Integrations"
        description="Connect your GitHub App account securely, discover accessible repositories and branches, and bind them to ForgePilot projects."
        targetPhase={5}
        statusLabel={
          !configStatus.configured
            ? "OAuth Not Configured"
            : connectionStatus.connected
              ? `Connected (@${connectionStatus.githubLogin})`
              : "Ready to Connect"
        }
      />

      <GitHubConnectionPanel
        initialConfig={configStatus}
        initialConnection={connectionStatus}
        callbackNotice={callbackNotice}
        migrationPending={migrationPending}
      />

      <GitHubRepositoryDiscovery
        isGitHubConnected={connectionStatus.connected && !connectionStatus.needsReauth}
        migrationPending={migrationPending}
        projects={projects.map((p) => ({
          id: p.id,
          name: p.name,
          slug: p.slug,
          defaultBranch: p.defaultBranch,
          repositoryUrl: p.repositoryUrl,
        }))}
        initialConnectedRepositories={connectedRepos}
      />

      <Card className="border-border/90 bg-card/90">
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Lock className="size-4 text-primary" aria-hidden="true" />
              <CardTitle className="text-base">Repository Safety Posture</CardTitle>
            </div>
            <Badge
              variant="outline"
              className="border-border font-mono text-[11px] text-muted-foreground"
            >
              D1 Auth &amp; D2 Discovery Active · D3–D5 Upcoming
            </Badge>
          </div>
          <CardDescription>
            Enforced security invariants protecting GitHub credentials and write boundaries.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 pt-1 sm:grid-cols-2">
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5 text-xs">
            <p className="font-medium text-foreground">Encrypted Vault &amp; Rotating Tokens</p>
            <p className="mt-1 text-muted-foreground">
              OAuth exchanges occur server-side using single-use CSRF state + S256 PKCE, encrypted
              at rest using AES-256-GCM bound to user-scoped AAD.
            </p>
          </div>
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5 text-xs">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <ShieldAlert className="size-3.5 text-amber-400" aria-hidden="true" />
              <span>Write Mutation Guardrail</span>
            </div>
            <p className="mt-1 text-muted-foreground">
              Commits, branch creation, and pull requests remain disabled until repository browsing
              (D2/D3) and approval-gated publishing (D4/D5) are enabled.
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
