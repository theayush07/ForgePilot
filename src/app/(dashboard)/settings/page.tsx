import type { Metadata } from "next";
import { CheckCircle2, Cpu, KeyRound, Shield, UserCheck } from "lucide-react";
import { ModuleStatusGrid } from "@/components/dashboard/module-status-grid";
import { SectionHeader } from "@/components/dashboard/section-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getEnvironmentReadiness, getGeminiConfig } from "@/lib/env";
import { AGENT_MODEL_ROLES } from "@/server/ai/model-config";
import { requireServerSession } from "@/server/auth/session";

export const metadata: Metadata = {
  title: "Settings",
};

const SECURITY_CONTROLS = [
  {
    name: "Better Auth Drizzle Sessions",
    status: "Active (Phase 2)",
    detail:
      "Server components and API handlers verify signed sessions directly against the PostgreSQL session table.",
  },
  {
    name: "Cross-User Ownership Isolation",
    status: "Active (Phase 2)",
    detail:
      "Every project query and mutation enforces userId ownership inside PostgreSQL WHERE clauses and transactions.",
  },
  {
    name: "Server-Only Environment Validation",
    status: "Active (Phase 1)",
    detail:
      "src/lib/env.ts parses runtime config via Zod on the server and exposes only boolean readiness flags.",
  },
  {
    name: "Structured Log Secret Redaction",
    status: "Active (Phase 1)",
    detail:
      "src/lib/logger.ts emits structured JSON and redacts keys matching token, secret, password, api_key, or database_url.",
  },
  {
    name: "HTTP Security Headers",
    status: "Active (Phase 1)",
    detail:
      "next.config.ts applies X-Content-Type-Options: nosniff, Referrer-Policy, X-Frame-Options: DENY, and disables X-Powered-By.",
  },
  {
    name: "Transactional Audit Logging",
    status: "Active (Phase 2)",
    detail:
      "Project creations, updates, and deletions record atomic entries in audit_logs inside the same DB transaction.",
  },
] as const;

export default async function SettingsPage() {
  const session = await requireServerSession();
  const [readiness, geminiConfig] = await Promise.all([
    Promise.resolve(getEnvironmentReadiness()),
    Promise.resolve(getGeminiConfig()),
  ]);

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Settings & Environment Readiness"
        description="Authenticated operator profile, server-verified runtime configuration, subsystem preparation, and security controls."
        targetPhase={2}
        statusLabel={`Runtime · ${readiness.runtime.nodeEnv}`}
      />

      {/* Authenticated Account Card */}
      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex items-center gap-2">
            <UserCheck className="size-4 text-emerald-400" aria-hidden="true" />
            <CardTitle className="text-base">Authenticated Session Profile</CardTitle>
          </div>
          <CardDescription>
            Verified via Better Auth against Neon PostgreSQL. Email verification is disabled in
            local development and required in production.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 pt-5 sm:grid-cols-3">
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5">
            <p className="font-mono text-[11px] text-muted-foreground uppercase">Name</p>
            <p className="mt-1 truncate text-sm font-semibold text-foreground">
              {session.user.name}
            </p>
          </div>
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5">
            <p className="font-mono text-[11px] text-muted-foreground uppercase">Email</p>
            <p className="mt-1 truncate font-mono text-sm font-semibold text-foreground">
              {session.user.email}
            </p>
          </div>
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5">
            <p className="font-mono text-[11px] text-muted-foreground uppercase">User ID</p>
            <p className="mt-1 truncate font-mono text-xs font-semibold text-muted-foreground">
              {session.user.id}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Runtime summary */}
      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex items-center gap-2">
            <KeyRound className="size-4 text-primary" aria-hidden="true" />
            <CardTitle className="text-base">Runtime Environment Diagnostics</CardTitle>
          </div>
          <CardDescription>
            Evaluated server-side via Zod. Secret values are never serialized or transmitted to the
            browser.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 pt-5 sm:grid-cols-3">
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5">
            <p className="font-mono text-[11px] text-muted-foreground uppercase">NODE_ENV</p>
            <p className="mt-1 font-mono text-sm font-semibold text-foreground">
              {readiness.runtime.nodeEnv}
            </p>
          </div>
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5">
            <p className="font-mono text-[11px] text-muted-foreground uppercase">LOG_LEVEL</p>
            <p className="mt-1 font-mono text-sm font-semibold text-foreground">
              {readiness.runtime.logLevel}
            </p>
          </div>
          <div className="rounded-md border border-border/70 bg-background/60 p-3.5">
            <p className="font-mono text-[11px] text-muted-foreground uppercase">APP_URL</p>
            <p className="mt-1 font-mono text-sm font-semibold text-foreground">
              {readiness.runtime.appUrlConfigured ? "configured" : "not set"}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Per-Agent Gemini Model Configuration */}
      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex items-center gap-2">
            <Cpu className="size-4 text-primary" aria-hidden="true" />
            <CardTitle className="text-base">Per-Agent Gemini Model Routing</CardTitle>
          </div>
          <CardDescription>
            Role-specific env vars override the backward-compatible <code>GEMINI_MODEL</code>{" "}
            fallback; if unset, each role defaults to its Free-tier target model.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 pt-5 sm:grid-cols-2 lg:grid-cols-3">
          {AGENT_MODEL_ROLES.map((role) => {
            const entry = geminiConfig.agentModels[role];
            return (
              <div
                key={role}
                className="rounded-md border border-border/70 bg-background/60 p-3.5 text-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground capitalize">{role}</span>
                  <Badge variant="outline" className="font-mono text-[10px] text-muted-foreground">
                    {entry.source}
                  </Badge>
                </div>
                <p className="mt-1.5 font-mono text-sm font-semibold text-primary">{entry.model}</p>
                <p className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
                  {entry.envKey}
                </p>
              </div>
            );
          })}
        </CardContent>
      </Card>

      {/* Subsystem readiness */}
      <section className="space-y-3" aria-labelledby="settings-subsystems-heading">
        <h3 id="settings-subsystems-heading" className="text-sm font-semibold tracking-tight">
          Subsystem Environment Checklist
        </h3>
        <ModuleStatusGrid subsystems={readiness.subsystems} />
      </section>

      {/* Security controls */}
      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex items-center gap-2">
            <Shield className="size-4 text-emerald-400" aria-hidden="true" />
            <CardTitle className="text-base">Security &amp; Access Controls</CardTitle>
          </div>
          <CardDescription>
            Enforced controls across Phase 1 foundation and Phase 2 database and authentication.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 pt-5 md:grid-cols-2">
          {SECURITY_CONTROLS.map((control) => (
            <div
              key={control.name}
              className="rounded-lg border border-border/70 bg-background/60 p-4"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="size-4 shrink-0 text-emerald-400" aria-hidden="true" />
                  <h4 className="text-sm font-medium text-foreground">{control.name}</h4>
                </div>
                <Badge
                  variant="outline"
                  className="border-emerald-500/30 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                >
                  {control.status}
                </Badge>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{control.detail}</p>
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
