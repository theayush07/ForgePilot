"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AGENT_ROSTER } from "@/config/agents";
import { NAVIGATION_GROUPS, NAVIGATION_ITEMS } from "@/config/navigation";
import { cn } from "@/lib/utils";
import { RouteIcon } from "./nav-icon";

interface SidebarNavProps {
  onNavigate?: () => void;
}

export function SidebarNav({ onNavigate }: SidebarNavProps) {
  const pathname = usePathname();

  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      {/* Brand Lockup */}
      <div className="flex h-13 shrink-0 items-center justify-between border-b border-sidebar-border px-4">
        <Link
          href="/"
          onClick={onNavigate}
          className="flex items-center gap-2.5 text-sm font-semibold tracking-tight text-foreground transition-opacity hover:opacity-90"
        >
          <span className="flex size-7 items-center justify-center rounded-md border border-primary/40 bg-primary/15 text-primary shadow-xs">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="size-4"
              aria-hidden="true"
            >
              <path d="M4 17 10 11 4 5" />
              <path d="M12 19h8" />
              <path d="M14 7h6" />
              <path d="M17 4v6" />
            </svg>
          </span>
          <span>ForgePilot</span>
        </Link>
        <Badge
          variant="outline"
          className="border-border/80 bg-background/60 font-mono text-[10px] text-muted-foreground"
        >
          v0.1.0
        </Badge>
      </div>

      {/* Primary Grouped Navigation */}
      <ScrollArea className="flex-1 px-3 py-4">
        <nav aria-label="Primary Workspace Navigation" className="space-y-5">
          {NAVIGATION_GROUPS.map((group) => {
            const items = NAVIGATION_ITEMS.filter((item) => item.group === group);
            return (
              <div key={group} className="space-y-1">
                <p className="px-2.5 pb-1 text-[11px] font-medium tracking-wider text-muted-foreground/80 uppercase">
                  {group}
                </p>
                <div className="space-y-0.5">
                  {items.map((item) => {
                    const isActive =
                      item.href === "/" ? pathname === "/" : pathname.startsWith(item.href);

                    return (
                      <Link
                        key={item.key}
                        href={item.href}
                        onClick={onNavigate}
                        aria-current={isActive ? "page" : undefined}
                        className={cn(
                          "group relative flex items-center justify-between rounded-md px-2.5 py-2 text-[13px] font-medium transition-colors",
                          isActive
                            ? "bg-sidebar-accent text-sidebar-accent-foreground shadow-xs"
                            : "text-muted-foreground hover:bg-sidebar-accent/50 hover:text-sidebar-foreground",
                        )}
                      >
                        {isActive ? (
                          <span
                            className="absolute top-1.5 bottom-1.5 left-0 w-0.5 rounded-r bg-primary"
                            aria-hidden="true"
                          />
                        ) : null}
                        <span className="flex min-w-0 items-center gap-2.5">
                          <RouteIcon
                            routeKey={item.key}
                            className={cn(
                              "size-4 shrink-0 transition-colors",
                              isActive
                                ? "text-primary"
                                : "text-muted-foreground group-hover:text-sidebar-foreground",
                            )}
                          />
                          <span className="truncate">{item.title}</span>
                        </span>
                        {item.targetPhase > 4 ? (
                          <span className="ml-2 shrink-0 rounded border border-border/70 bg-background/50 px-1.5 py-0.5 font-mono text-[10px] leading-none text-muted-foreground">
                            P{item.targetPhase}
                          </span>
                        ) : null}
                      </Link>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </nav>
      </ScrollArea>

      <Separator className="bg-sidebar-border" />

      {/* Agent Roster Compact Status */}
      <div className="p-3.5">
        <div className="rounded-lg border border-sidebar-border bg-background/50 p-3">
          <div className="mb-2.5 flex items-center justify-between">
            <span className="text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
              Agent Roster
            </span>
            <span className="inline-flex items-center gap-1 font-mono text-[10px] text-emerald-400">
              <span className="size-1.5 rounded-full bg-emerald-400" aria-hidden="true" />
              Phase 4 Ready
            </span>
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            {AGENT_ROSTER.map((agent) => (
              <Tooltip key={agent.role}>
                <TooltipTrigger asChild>
                  <div className="flex items-center justify-between rounded border border-border/60 bg-card/50 px-2 py-1 text-[11px]">
                    <span className="truncate font-medium text-foreground/90">
                      {agent.shortLabel}
                    </span>
                    <span
                      className={cn(
                        "font-mono text-[10px]",
                        agent.targetPhase <= 4 ? "text-emerald-400" : "text-muted-foreground",
                      )}
                    >
                      {agent.targetPhase <= 4 ? "Active" : `P${agent.targetPhase}`}
                    </span>
                  </div>
                </TooltipTrigger>
                <TooltipContent side="right" className="max-w-60">
                  <p className="font-medium">{agent.name}</p>
                  <p className="mt-0.5 text-[11px] opacity-80">{agent.summary}</p>
                </TooltipContent>
              </Tooltip>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
