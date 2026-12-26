"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Activity, ChevronRight } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { NAVIGATION_ITEMS } from "@/config/navigation";
import { MobileNav } from "./mobile-nav";
import { type AuthenticatedUserSummary, UserMenu } from "./user-menu";

interface TopBarProps {
  configuredCount: number;
  totalSubsystems: number;
  runtimeEnv: string;
  user: AuthenticatedUserSummary;
}

export function TopBar({ configuredCount, totalSubsystems, runtimeEnv, user }: TopBarProps) {
  const pathname = usePathname();
  const activeRoute =
    NAVIGATION_ITEMS.find((item) =>
      item.href === "/" ? pathname === "/" : pathname.startsWith(item.href),
    ) ?? NAVIGATION_ITEMS[0];

  return (
    <header className="sticky top-0 z-30 flex h-13 shrink-0 items-center justify-between border-b border-border bg-background/85 px-4 backdrop-blur-md lg:px-6">
      <div className="flex min-w-0 items-center gap-3">
        <MobileNav />
        <div className="flex min-w-0 items-center gap-1.5 text-sm">
          <Link
            href="/"
            className="hidden font-medium text-muted-foreground transition-colors hover:text-foreground sm:inline"
          >
            ForgePilot
          </Link>
          <ChevronRight
            className="hidden size-3.5 text-muted-foreground/60 sm:inline"
            aria-hidden="true"
          />
          <h1 className="truncate font-semibold tracking-tight text-foreground">
            {activeRoute?.title ?? "Workspace"}
          </h1>
        </div>
      </div>

      <div className="flex items-center gap-2.5">
        <Badge
          variant="outline"
          className="hidden border-primary/35 bg-primary/10 font-mono text-[11px] text-primary sm:inline-flex"
        >
          Phase 4 · Autonomous Agents
        </Badge>
        <Link
          href="/api/health"
          target="_blank"
          rel="noreferrer"
          className="hidden items-center gap-1.5 rounded-md border border-border bg-card px-2.5 py-1 font-mono text-[11px] text-muted-foreground transition-colors hover:border-border/90 hover:text-foreground md:inline-flex"
        >
          <Activity className="size-3 text-emerald-400" aria-hidden="true" />
          <span>
            {configuredCount}/{totalSubsystems} ready
          </span>
          <span className="text-muted-foreground/60">· {runtimeEnv}</span>
        </Link>
        <UserMenu user={user} />
      </div>
    </header>
  );
}
