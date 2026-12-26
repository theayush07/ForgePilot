import { Layers, LockKeyhole } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { BuildPhaseNumber } from "@/types/platform";

export interface ScaffoldPane {
  id: string;
  label: string;
  heading: string;
  summary: string;
  schemaContracts: readonly string[];
  guardrails: readonly string[];
}

interface SectionScaffoldProps {
  targetPhase: BuildPhaseNumber;
  dependencyNote: string;
  panes: readonly ScaffoldPane[];
  prerequisites: readonly string[];
}

export function SectionScaffold({
  targetPhase,
  dependencyNote,
  panes,
  prerequisites,
}: SectionScaffoldProps) {
  const defaultTab = panes[0]?.id ?? "overview";

  return (
    <div className="grid gap-6 xl:grid-cols-3">
      <Card className="border-border/90 bg-card/90 xl:col-span-2">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Layers className="size-4 text-primary" aria-hidden="true" />
              <CardTitle className="text-base">Planned Interface & Workflow Layout</CardTitle>
            </div>
            <Badge variant="outline" className="font-mono text-[11px] text-muted-foreground">
              Scheduled for Phase {targetPhase}
            </Badge>
          </div>
          <CardDescription>{dependencyNote}</CardDescription>
        </CardHeader>

        <CardContent className="pt-5">
          <Tabs defaultValue={defaultTab} className="space-y-4">
            <TabsList className="h-auto flex-wrap justify-start gap-1 bg-muted/80 p-1">
              {panes.map((pane) => (
                <TabsTrigger key={pane.id} value={pane.id} className="text-xs">
                  {pane.label}
                </TabsTrigger>
              ))}
            </TabsList>

            {panes.map((pane) => (
              <TabsContent key={pane.id} value={pane.id} className="space-y-4">
                <div className="rounded-lg border border-dashed border-border bg-background/60 p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-foreground">{pane.heading}</h3>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      No simulated data rendered
                    </span>
                  </div>
                  <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                    {pane.summary}
                  </p>

                  <div className="mt-5 grid gap-4 sm:grid-cols-2">
                    <div className="space-y-2 rounded-md border border-border/70 bg-card/60 p-3.5">
                      <p className="font-mono text-[11px] font-medium text-muted-foreground uppercase">
                        Planned Data Contracts
                      </p>
                      <ul className="space-y-1.5 font-mono text-xs text-foreground/90">
                        {pane.schemaContracts.map((contract) => (
                          <li key={contract} className="flex items-start gap-2">
                            <span className="mt-1.5 size-1 shrink-0 rounded-full bg-primary" />
                            <span>{contract}</span>
                          </li>
                        ))}
                      </ul>
                    </div>

                    <div className="space-y-2 rounded-md border border-border/70 bg-card/60 p-3.5">
                      <p className="font-mono text-[11px] font-medium text-muted-foreground uppercase">
                        Safety & Verification Rules
                      </p>
                      <ul className="space-y-1.5 text-xs text-muted-foreground">
                        {pane.guardrails.map((rule) => (
                          <li key={rule} className="flex items-start gap-2">
                            <span className="mt-1.5 size-1 shrink-0 rounded-full bg-emerald-400" />
                            <span>{rule}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                </div>
              </TabsContent>
            ))}
          </Tabs>
        </CardContent>
      </Card>

      <Card className="border-border/90 bg-card/90">
        <CardHeader className="border-b border-border/70 pb-4">
          <div className="flex items-center gap-2">
            <LockKeyhole className="size-4 text-muted-foreground" aria-hidden="true" />
            <CardTitle className="text-base">Activation Prerequisites</CardTitle>
          </div>
          <CardDescription>
            Required milestones before live execution is enabled on this route.
          </CardDescription>
        </CardHeader>
        <CardContent className="pt-5">
          <ul className="space-y-3 text-sm">
            {prerequisites.map((item, idx) => (
              <li
                key={item}
                className="flex items-start gap-3 rounded-md border border-border/70 bg-background/60 p-3"
              >
                <span className="flex size-5 shrink-0 items-center justify-center rounded border border-border bg-secondary font-mono text-[11px] text-muted-foreground">
                  {idx + 1}
                </span>
                <span className="text-xs leading-relaxed text-foreground/90">{item}</span>
              </li>
            ))}
          </ul>
        </CardContent>
      </Card>
    </div>
  );
}
