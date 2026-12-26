import { ArrowRight, Bot, Boxes, Code2, Compass, FlaskConical, ShieldAlert } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { AGENT_ROSTER } from "@/config/agents";
import type { AgentRole } from "@/types/platform";

const AGENT_ICONS: Record<AgentRole, React.ComponentType<{ className?: string }>> = {
  coordinator: Bot,
  planner: Compass,
  architect: Boxes,
  developer: Code2,
  reviewer: ShieldAlert,
  tester: FlaskConical,
};

export function PipelineTopology() {
  const coordinator = AGENT_ROSTER.find((agent) => agent.role === "coordinator");
  const specialists = AGENT_ROSTER.filter((agent) => agent.role !== "coordinator");

  return (
    <Card className="border-border/90 bg-card/90">
      <CardHeader className="border-b border-border/70 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">Multi-Agent Orchestration Topology</CardTitle>
            <CardDescription className="mt-1">
              Deterministic Coordinator pipeline with typed Zod contracts and human-gated write
              operations.
            </CardDescription>
          </div>
          <Badge
            variant="outline"
            className="border-emerald-500/30 bg-emerald-500/10 font-mono text-[11px] text-emerald-300"
          >
            Phase 4 Active: Coordinator · Planner · Architect · Developer · Reviewer · Tester
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-5 pt-5">
        {/* Coordinator Hub */}
        {coordinator ? (
          <div className="rounded-lg border border-primary/30 bg-primary/5 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="flex size-9 shrink-0 items-center justify-center rounded-md border border-primary/40 bg-primary/15 text-primary">
                  <Bot className="size-4" aria-hidden="true" />
                </div>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-foreground">{coordinator.name}</h3>
                    <Badge
                      variant="outline"
                      className="border-primary/40 bg-primary/10 font-mono text-[10px] text-primary"
                    >
                      Orchestrator
                    </Badge>
                  </div>
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {coordinator.summary}
                  </p>
                </div>
              </div>
              <div className="font-mono text-[11px] text-emerald-300">
                Phase {coordinator.targetPhase} · Active
              </div>
            </div>

            <div className="mt-3 grid gap-2 border-t border-primary/15 pt-3 text-xs sm:grid-cols-2">
              <div className="rounded border border-border/60 bg-background/60 px-2.5 py-1.5">
                <span className="font-mono text-[10px] text-muted-foreground uppercase">
                  Input:{" "}
                </span>
                <span className="font-mono text-[11px] text-foreground/90">
                  {coordinator.inputContract}
                </span>
              </div>
              <div className="rounded border border-border/60 bg-background/60 px-2.5 py-1.5">
                <span className="font-mono text-[10px] text-muted-foreground uppercase">
                  Output:{" "}
                </span>
                <span className="font-mono text-[11px] text-foreground/90">
                  {coordinator.outputContract}
                </span>
              </div>
            </div>
          </div>
        ) : null}

        {/* Sequential + Controlled Parallel Specialist Stages */}
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-5">
          {specialists.map((agent, index) => {
            const Icon = AGENT_ICONS[agent.role];
            const isLast = index === specialists.length - 1;
            return (
              <div
                key={agent.role}
                className="relative flex flex-col justify-between rounded-lg border border-border/80 bg-background/70 p-3.5"
              >
                <div className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="flex size-7 items-center justify-center rounded border border-border bg-secondary text-foreground">
                        <Icon className="size-3.5" aria-hidden="true" />
                      </span>
                      <span className="font-mono text-[11px] text-muted-foreground">
                        0{agent.stageOrder}
                      </span>
                    </div>
                    <Badge
                      variant="outline"
                      className={
                        agent.targetPhase <= 4
                          ? "border-emerald-500/30 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                          : "border-border/70 font-mono text-[10px] text-muted-foreground"
                      }
                    >
                      {agent.targetPhase <= 4 ? "Active" : `P${agent.targetPhase}`}
                    </Badge>
                  </div>

                  <div>
                    <h4 className="text-sm font-medium text-foreground">{agent.name}</h4>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      {agent.summary}
                    </p>
                  </div>
                </div>

                <div className="mt-3 border-t border-border/60 pt-2.5">
                  <p className="truncate font-mono text-[10px] text-muted-foreground">
                    → {agent.outputContract}
                  </p>
                </div>

                {!isLast ? (
                  <ArrowRight
                    className="hidden size-3.5 text-muted-foreground/50 xl:absolute xl:top-1/2 xl:-right-2.5 xl:block xl:-translate-y-1/2"
                    aria-hidden="true"
                  />
                ) : null}
              </div>
            );
          })}
        </div>
      </CardContent>
    </Card>
  );
}
