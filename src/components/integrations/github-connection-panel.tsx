"use client";

import { useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  ShieldAlert,
  Unplug,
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
import type {
  SanitizedGitHubConfigStatus,
  SanitizedGitHubConnectionStatus,
} from "@/types/platform";

interface GitHubConnectionPanelProps {
  initialConfig: SanitizedGitHubConfigStatus;
  initialConnection: SanitizedGitHubConnectionStatus;
  callbackNotice?: string | null;
  migrationPending?: boolean;
}

function formatUtcTimestamp(iso: string | null): string {
  if (!iso) {
    return "Not set";
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "Unknown";
  }
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function GitHubConnectionPanel({
  initialConfig,
  initialConnection,
  callbackNotice,
  migrationPending = false,
}: GitHubConnectionPanelProps) {
  const [config, setConfig] = useState<SanitizedGitHubConfigStatus>(initialConfig);
  const [connection, setConnection] = useState<SanitizedGitHubConnectionStatus>(initialConnection);
  const [loadingAction, setLoadingAction] = useState<"disconnect" | "refresh" | null>(null);
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState(false);
  const [successMessage, setSuccessMessage] = useState<string | null>(callbackNotice ?? null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  async function handleRefreshStatus() {
    setErrorMessage(null);
    setLoadingAction("refresh");
    try {
      const response = await fetch("/api/integrations/github/status", {
        method: "GET",
        cache: "no-store",
      });
      const data = (await response.json()) as {
        configuration?: SanitizedGitHubConfigStatus;
        connection?: SanitizedGitHubConnectionStatus;
        error?: string;
      };
      if (!response.ok || !data.configuration || !data.connection) {
        setErrorMessage(data.error ?? "Failed to load GitHub connection status.");
        return;
      }
      setConfig(data.configuration);
      setConnection(data.connection);
    } catch {
      setErrorMessage("Network error while checking GitHub integration status.");
    } finally {
      setLoadingAction(null);
    }
  }

  async function handleConfirmDisconnect() {
    setErrorMessage(null);
    setSuccessMessage(null);
    setLoadingAction("disconnect");
    try {
      const response = await fetch("/api/integrations/github", {
        method: "DELETE",
      });
      const data = (await response.json()) as {
        disconnected?: boolean;
        configuration?: SanitizedGitHubConfigStatus;
        connection?: SanitizedGitHubConnectionStatus;
        error?: string;
      };
      if (!response.ok || !data.disconnected || !data.connection) {
        setErrorMessage(data.error ?? "Failed to disconnect GitHub account.");
        return;
      }
      if (data.configuration) {
        setConfig(data.configuration);
      }
      setConnection(data.connection);
      setConfirmDisconnectOpen(false);
      setSuccessMessage("GitHub authorization revoked and encrypted tokens cleared.");
    } catch {
      setErrorMessage("Network error while disconnecting GitHub integration.");
    } finally {
      setLoadingAction(null);
    }
  }

  const isConfigured = config.configured;
  const isConnected = connection.connected && !connection.needsReauth;

  return (
    <div className="space-y-4">
      {migrationPending && (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-200">
          <ShieldAlert className="mt-0.5 size-4 shrink-0 text-amber-400" aria-hidden="true" />
          <div>
            <p className="font-semibold">Database Migration 0002 Pending</p>
            <p className="mt-0.5 text-amber-200/80">
              Apply migration{" "}
              <code className="font-mono">0002_phase_d1_github_connections.sql</code> before
              connecting a live GitHub account.
            </p>
          </div>
        </div>
      )}

      {successMessage && (
        <div className="flex items-start gap-2.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3.5 text-xs text-emerald-200">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-400" aria-hidden="true" />
          <p>{successMessage}</p>
        </div>
      )}

      {errorMessage && (
        <div className="flex items-start gap-2.5 rounded-lg border border-destructive/40 bg-destructive/10 p-3.5 text-xs text-destructive">
          <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <p>{errorMessage}</p>
        </div>
      )}

      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <GitBranch className="size-4 text-primary" aria-hidden="true" />
              <div>
                <CardTitle className="text-base">GitHub App Account Connection</CardTitle>
                <CardDescription>
                  Connect your GitHub account via PKCE + OAuth so tokens stay encrypted server-side
                  with AES-256-GCM.
                </CardDescription>
              </div>
            </div>

            <div className="flex items-center gap-2">
              {!isConfigured ? (
                <Badge
                  variant="outline"
                  className="border-amber-500/40 bg-amber-500/10 font-mono text-[11px] text-amber-300"
                >
                  Not Configured
                </Badge>
              ) : isConnected ? (
                <Badge
                  variant="outline"
                  className="border-emerald-500/40 bg-emerald-500/10 font-mono text-[11px] text-emerald-300"
                >
                  Connected
                </Badge>
              ) : connection.needsReauth ? (
                <Badge
                  variant="outline"
                  className="border-amber-500/40 bg-amber-500/10 font-mono text-[11px] text-amber-300"
                >
                  Reauthorization Required
                </Badge>
              ) : (
                <Badge
                  variant="outline"
                  className="border-border font-mono text-[11px] text-muted-foreground"
                >
                  Disconnected
                </Badge>
              )}

              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={handleRefreshStatus}
                disabled={loadingAction !== null}
              >
                {loadingAction === "refresh" ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                )}
                Refresh
              </Button>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-4 pt-5">
          {!isConfigured ? (
            <div className="space-y-3 rounded-lg border border-border/80 bg-background/60 p-4 text-xs">
              <div className="flex items-center gap-2 font-medium text-foreground">
                <KeyRound className="size-4 text-amber-400" aria-hidden="true" />
                <span>GitHub App Credentials Required</span>
              </div>
              <p className="leading-relaxed text-muted-foreground">
                Register a GitHub App with user-to-server authorization and expiring refresh tokens,
                set the callback URL below, and configure the missing environment variables on the
                server before connecting an account.
              </p>
              {config.callbackUrl && (
                <div className="rounded border border-border/70 bg-card/80 px-3 py-2 font-mono text-[11px] text-foreground">
                  Callback URL: {config.callbackUrl}
                </div>
              )}
              <div className="flex flex-wrap gap-1.5">
                {config.missingKeys.map((keyName) => (
                  <code
                    key={keyName}
                    className="rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-mono text-[11px] text-amber-200"
                  >
                    Missing: {keyName}
                  </code>
                ))}
              </div>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-md border border-border/70 bg-background/60 p-3 text-xs">
                <p className="text-[11px] text-muted-foreground uppercase">GitHub Account</p>
                <p className="mt-1 font-mono text-sm font-semibold text-foreground">
                  {connection.githubLogin ? `@${connection.githubLogin}` : "Not connected"}
                </p>
                {connection.githubUserId && (
                  <p className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                    ID {connection.githubUserId}
                  </p>
                )}
              </div>

              <div className="rounded-md border border-border/70 bg-background/60 p-3 text-xs">
                <p className="text-[11px] text-muted-foreground uppercase">Access Token Expiry</p>
                <p className="mt-1 font-mono text-xs text-foreground">
                  {formatUtcTimestamp(connection.accessTokenExpiresAt)}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {connection.accessTokenExpired ? "Expired (auto-refresh queued)" : "Active"}
                </p>
              </div>

              <div className="rounded-md border border-border/70 bg-background/60 p-3 text-xs">
                <p className="text-[11px] text-muted-foreground uppercase">Refresh Token Expiry</p>
                <p className="mt-1 font-mono text-xs text-foreground">
                  {formatUtcTimestamp(connection.refreshTokenExpiresAt)}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  Rotating token encrypted with AES-256-GCM
                </p>
              </div>

              <div className="rounded-md border border-border/70 bg-background/60 p-3 text-xs">
                <p className="text-[11px] text-muted-foreground uppercase">Security State</p>
                <p className="mt-1 font-mono text-xs text-foreground">
                  {connection.revokedAt
                    ? "Revoked / Cleared"
                    : isConnected
                      ? "Encrypted Vault v1"
                      : "Idle"}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {connection.scopes.length > 0
                    ? `Scopes: ${connection.scopes.join(", ")}`
                    : "GitHub App least-privilege"}
                </p>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 pt-3">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Lock className="size-3.5 text-primary" aria-hidden="true" />
              <span>Tokens stay server-side with user-scoped AAD and never reach client JS.</span>
            </div>

            <div className="flex items-center gap-2">
              {isConnected ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="border-destructive/40 text-destructive hover:bg-destructive/10"
                  disabled={loadingAction !== null || migrationPending}
                  onClick={() => setConfirmDisconnectOpen(true)}
                >
                  <Unplug className="size-3.5" aria-hidden="true" />
                  Disconnect GitHub
                </Button>
              ) : !isConfigured || loadingAction !== null || migrationPending ? (
                <Button type="button" size="sm" disabled>
                  <ExternalLink className="size-3.5" aria-hidden="true" />
                  {connection.needsReauth ? "Reconnect GitHub" : "Connect GitHub"}
                </Button>
              ) : (
                <Button size="sm" asChild>
                  <a href="/api/integrations/github/connect?returnTo=%2Fintegrations">
                    <ExternalLink className="size-3.5" aria-hidden="true" />
                    {connection.needsReauth ? "Reconnect GitHub" : "Connect GitHub"}
                  </a>
                </Button>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      <Dialog open={confirmDisconnectOpen} onOpenChange={setConfirmDisconnectOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disconnect GitHub Account?</DialogTitle>
            <DialogDescription>
              ForgePilot will revoke your active GitHub App authorization token through GitHub and
              wipe encrypted access and refresh tokens from PostgreSQL.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setConfirmDisconnectOpen(false)}
              disabled={loadingAction === "disconnect"}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={handleConfirmDisconnect}
              disabled={loadingAction === "disconnect"}
            >
              {loadingAction === "disconnect" && (
                <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
              )}
              Revoke &amp; Disconnect
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
