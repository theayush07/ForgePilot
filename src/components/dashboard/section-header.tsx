import { Badge } from "@/components/ui/badge";
import type { BuildPhaseNumber } from "@/types/platform";

interface SectionHeaderProps {
  title: string;
  description: string;
  targetPhase: BuildPhaseNumber;
  statusLabel?: string;
  actions?: React.ReactNode;
}

export function SectionHeader({
  title,
  description,
  targetPhase,
  statusLabel,
  actions,
}: SectionHeaderProps) {
  const isImplemented = targetPhase <= 4;

  return (
    <div className="flex flex-col justify-between gap-4 border-b border-border/80 pb-5 sm:flex-row sm:items-end">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <Badge
            variant="outline"
            className={
              isImplemented
                ? "border-emerald-500/30 bg-emerald-500/10 font-mono text-[11px] text-emerald-300"
                : "border-border bg-secondary/70 font-mono text-[11px] text-muted-foreground"
            }
          >
            {isImplemented ? `Phase ${targetPhase} · Active` : `Target · Phase ${targetPhase}`}
          </Badge>
          {statusLabel ? (
            <Badge
              variant="outline"
              className="border-border/80 bg-card font-mono text-[11px] text-muted-foreground"
            >
              {statusLabel}
            </Badge>
          ) : null}
        </div>
        <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">
          {title}
        </h2>
        <p className="max-w-2xl text-sm text-muted-foreground">{description}</p>
      </div>
      {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
    </div>
  );
}
