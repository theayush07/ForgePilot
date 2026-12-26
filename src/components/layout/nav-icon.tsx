import {
  Activity,
  FolderGit2,
  GitBranch,
  LayoutDashboard,
  Settings,
  ShieldCheck,
  TerminalSquare,
  TestTube2,
} from "lucide-react";
import type { NavRouteKey } from "@/types/platform";

const ROUTE_ICONS: Record<NavRouteKey, React.ComponentType<{ className?: string }>> = {
  dashboard: LayoutDashboard,
  projects: FolderGit2,
  workspace: TerminalSquare,
  activity: Activity,
  reviews: ShieldCheck,
  tests: TestTube2,
  integrations: GitBranch,
  settings: Settings,
};

export function RouteIcon({ routeKey, className }: { routeKey: NavRouteKey; className?: string }) {
  const Icon = ROUTE_ICONS[routeKey];
  return <Icon className={className} aria-hidden="true" />;
}
