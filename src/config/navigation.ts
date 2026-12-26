import type { BuildPhaseNumber, NavRouteKey } from "@/types/platform";

export interface NavItem {
  key: NavRouteKey;
  title: string;
  href: string;
  group: "Workspace" | "Engineering" | "Configuration";
  description: string;
  targetPhase: BuildPhaseNumber;
}

export const NAVIGATION_ITEMS: readonly NavItem[] = [
  {
    key: "dashboard",
    title: "Dashboard",
    href: "/",
    group: "Workspace",
    description: "Platform readiness, agent orchestration topology, and workspace overview.",
    targetPhase: 1,
  },
  {
    key: "projects",
    title: "Projects",
    href: "/projects",
    group: "Workspace",
    description: "Managed repositories, architectural contexts, and task queues.",
    targetPhase: 2,
  },
  {
    key: "workspace",
    title: "Project Workspace",
    href: "/workspace",
    group: "Workspace",
    description:
      "Interactive task delegation, source context, diffs, code reviews, test proposals, and handoffs.",
    targetPhase: 4,
  },
  {
    key: "activity",
    title: "Agent Activity",
    href: "/activity",
    group: "Engineering",
    description: "Coordinator handoffs, structured agent messages, and execution timelines.",
    targetPhase: 4,
  },
  {
    key: "reviews",
    title: "Code Reviews",
    href: "/reviews",
    group: "Engineering",
    description: "AI-verified findings, severity triage, file references, and code diffs.",
    targetPhase: 4,
  },
  {
    key: "tests",
    title: "Test Results",
    href: "/tests",
    group: "Engineering",
    description:
      "Generated test suites, edge-case coverage proposals, and isolated Phase 6 execution status.",
    targetPhase: 4,
  },
  {
    key: "integrations",
    title: "GitHub Integrations",
    href: "/integrations",
    group: "Configuration",
    description: "Read-only repository inspection, OAuth connections, and approval-gated writes.",
    targetPhase: 5,
  },
  {
    key: "settings",
    title: "Settings",
    href: "/settings",
    group: "Configuration",
    description: "Environment readiness, security guardrails, and runtime configuration.",
    targetPhase: 1,
  },
] as const;

export const NAVIGATION_GROUPS: readonly NavItem["group"][] = [
  "Workspace",
  "Engineering",
  "Configuration",
] as const;
