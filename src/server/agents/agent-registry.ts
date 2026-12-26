import { ArchitectAgent } from "./architect-agent";
import { DeveloperAgent } from "./developer-agent";
import { PlannerAgent } from "./planner-agent";
import { ReviewerAgent } from "./reviewer-agent";
import { TesterAgent } from "./tester-agent";

export type RegisteredSpecialistAgent =
  PlannerAgent | ArchitectAgent | DeveloperAgent | ReviewerAgent | TesterAgent;

const specialistRegistry = {
  planner: new PlannerAgent(),
  architect: new ArchitectAgent(),
  developer: new DeveloperAgent(),
  reviewer: new ReviewerAgent(),
  tester: new TesterAgent(),
} as const;

export type SpecialistAgentRole = keyof typeof specialistRegistry;

/**
 * Resolves a registered specialist agent instance by role.
 */
export function getSpecialistAgent<TRole extends SpecialistAgentRole>(
  role: TRole,
): (typeof specialistRegistry)[TRole] {
  return specialistRegistry[role];
}

/**
 * Lists metadata for all active specialist agents (Planner, Architect, Developer, Reviewer, Tester).
 */
export function listSpecialistAgents() {
  return Object.values(specialistRegistry).map((agent) => ({
    identity: agent.identity,
  }));
}
