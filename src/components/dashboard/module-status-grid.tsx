import { CheckCircle2, Clock3 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { SubsystemReadiness } from "@/types/platform";

interface ModuleStatusGridProps {
  subsystems: readonly SubsystemReadiness[];
}

export function ModuleStatusGrid({ subsystems }: ModuleStatusGridProps) {
  return (
    <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
      {subsystems.map((subsystem) => {
        const isActive = subsystem.implementationState === "implemented";
        return (
          <Card key={subsystem.id} className="border-border/90 bg-card/90">
            <CardHeader className="pb-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  {isActive ? (
                    <CheckCircle2 className="size-4 shrink-0 text-emerald-400" aria-hidden="true" />
                  ) : (
                    <Clock3 className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                  )}
                  <CardTitle className="text-sm font-medium">{subsystem.label}</CardTitle>
                </div>
                <Badge
                  variant="outline"
                  className={
                    isActive
                      ? "border-emerald-500/30 bg-emerald-500/10 font-mono text-[10px] text-emerald-300"
                      : "border-border font-mono text-[10px] text-muted-foreground"
                  }
                >
                  Phase {subsystem.phase}
                </Badge>
              </div>
              <CardDescription className="pt-1 text-xs leading-relaxed">
                {subsystem.detail}
              </CardDescription>
            </CardHeader>

            <CardContent className="pt-0">
              <div className="space-y-1.5 border-t border-border/60 pt-3">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-muted-foreground">Env Config</span>
                  <span
                    className={
                      subsystem.configured
                        ? "font-mono text-emerald-400"
                        : "font-mono text-amber-400/90"
                    }
                  >
                    {subsystem.configured ? "detected" : "not configured"}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1 pt-1">
                  {subsystem.requiredEnvKeys.map((envKey) => (
                    <code
                      key={envKey}
                      className="rounded border border-border/70 bg-background/80 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                    >
                      {envKey}
                    </code>
                  ))}
                </div>
              </div>
            </CardContent>
          </Card>
        );
      })}
    </div>
  );
}
