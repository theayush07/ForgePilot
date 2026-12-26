import type { AgentDescriptor } from "@/types/platform";

export const AGENT_ROSTER: readonly AgentDescriptor[] = [
  {
    role: "coordinator",
    name: "Coordinator Agent",
    shortLabel: "Coordinator",
    stageOrder: 0,
    targetPhase: 3,
    summary:
      "Orchestrates task lifecycle sequentially across Planner, Architect, Developer, Reviewer, and Tester and compiles the final report.",
    responsibilities: [
      "Accept and validate incoming software engineering tasks and source context",
      "Route requirements sequentially through Planner, Architect, Developer, Reviewer, and Tester",
      "Persist partial results, retry telemetry, patches, and code reviews in Neon",
      "Maintain human approval gates without mutating local files or external repositories",
    ],
    inputContract: "UserTaskRequest (prompt, projectContext, repositoryRef)",
    outputContract: "OrchestrationRunReport (tasks, diffs, reviewFindings, testSummary)",
  },
  {
    role: "planner",
    name: "Planner Agent",
    shortLabel: "Planner",
    stageOrder: 1,
    targetPhase: 3,
    summary: "Decomposes ambiguous engineering requests into ordered, verifiable execution tasks.",
    responsibilities: [
      "Clarify scope, assumptions, and acceptance criteria",
      "Break objectives into atomic tasks with explicit dependencies",
      "Identify files and modules likely affected",
    ],
    inputContract: "TaskSpecification + RepositoryStructureSummary",
    outputContract: "ExecutionPlanSchema (tasks[], dependencies[], acceptanceCriteria[])",
  },
  {
    role: "architect",
    name: "Architect Agent",
    shortLabel: "Architect",
    stageOrder: 2,
    targetPhase: 3,
    summary:
      "Designs system boundaries, TypeScript interfaces, data flows, and failure strategies.",
    responsibilities: [
      "Define module boundaries and API/schema contracts",
      "Evaluate architectural trade-offs and security boundaries",
      "Specify exact implementation strategy for Developer tasks",
    ],
    inputContract: "ExecutionPlanSchema + CodebaseContext",
    outputContract: "ArchitectureBlueprintSchema (components[], contracts[], risks[])",
  },
  {
    role: "developer",
    name: "Developer Agent",
    shortLabel: "Developer",
    stageOrder: 3,
    targetPhase: 4,
    summary:
      "Produces minimal, type-safe code changes and unified diffs aligned with the architecture.",
    responsibilities: [
      "Generate targeted source edits for approved subtasks",
      "Produce unified diffs for human inspection and approval",
      "Ensure strict TypeScript compliance and error handling",
    ],
    inputContract: "ApprovedSubtask + ArchitectureBlueprint + SourceFileSnapshots",
    outputContract: "ProposedPatchSetSchema (filePatches[], unifiedDiff, rationale)",
  },
  {
    role: "reviewer",
    name: "Reviewer Agent",
    shortLabel: "Reviewer",
    stageOrder: 4,
    targetPhase: 4,
    summary:
      "Audits generated diffs for bugs, security risks, performance bottlenecks, and maintainability.",
    responsibilities: [
      "Assign severity levels with file paths and line references",
      "Separate verified static findings from AI-inferred suggestions",
      "Block unsafe patches before testing or approval",
    ],
    inputContract: "ProposedPatchSetSchema + StaticCheckContext",
    outputContract: "CodeReviewReportSchema (findings[], verifiedIssues[], verdict)",
  },
  {
    role: "tester",
    name: "Tester Agent",
    shortLabel: "Tester",
    stageOrder: 5,
    targetPhase: 4,
    summary:
      "Authors unit, integration, and e2e test proposals in Phase 4; authorized sandbox execution arrives in Phase 6.",
    responsibilities: [
      "Generate Vitest, Jest, and Playwright test proposals covering modified code",
      "Identify boundary edge cases and regression risks from patches and review findings",
      "Never execute generated test code automatically prior to Phase 6 sandboxing",
    ],
    inputContract: "DeveloperOutput + ReviewerOutput + SourceContext",
    outputContract: "TesterOutputSchema (testCases[], proposedTestFiles[], edgeCases[])",
  },
] as const;
