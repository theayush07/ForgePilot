import type { EnvironmentReadinessReport } from "@/types/platform";
import { SidebarNav } from "./sidebar-nav";
import { TopBar } from "./top-bar";
import type { AuthenticatedUserSummary } from "./user-menu";

interface AppShellProps {
  readiness: EnvironmentReadinessReport;
  user: AuthenticatedUserSummary;
  children: React.ReactNode;
}

export function AppShell({ readiness, user, children }: AppShellProps) {
  const configuredCount = readiness.subsystems.filter((subsystem) => subsystem.configured).length;

  return (
    <div className="flex min-h-screen bg-background text-foreground">
      {/* Desktop Fixed Sidebar */}
      <aside className="hidden lg:sticky lg:top-0 lg:flex lg:h-screen lg:w-64 lg:shrink-0 lg:flex-col lg:border-r lg:border-sidebar-border">
        <SidebarNav />
      </aside>

      {/* Main Content Column */}
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar
          configuredCount={configuredCount}
          totalSubsystems={readiness.subsystems.length}
          runtimeEnv={readiness.runtime.nodeEnv}
          user={user}
        />
        <main className="fp-grid-surface flex-1 px-4 py-6 lg:px-8 lg:py-7">
          <div className="mx-auto w-full max-w-7xl space-y-6">{children}</div>
        </main>
      </div>
    </div>
  );
}
