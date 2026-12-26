import { pgEnum } from "drizzle-orm/pg-core";

export const projectStatusEnum = pgEnum("project_status", ["active", "archived"]);

export const repositoryProviderEnum = pgEnum("repository_provider", ["github"]);

export const agentRunStatusEnum = pgEnum("agent_run_status", [
  "pending",
  "running",
  "awaiting_approval",
  "completed",
  "failed",
  "cancelled",
]);

export const agentRoleEnum = pgEnum("agent_role", [
  "coordinator",
  "planner",
  "architect",
  "developer",
  "reviewer",
  "tester",
]);

export const agentTaskStatusEnum = pgEnum("agent_task_status", [
  "pending",
  "queued",
  "running",
  "blocked",
  "completed",
  "failed",
  "skipped",
]);

export const reviewSeverityEnum = pgEnum("review_severity", [
  "critical",
  "high",
  "medium",
  "low",
  "info",
]);

export const reviewVerdictEnum = pgEnum("review_verdict", [
  "approved",
  "changes_requested",
  "blocked",
]);

export const patchApprovalStatusEnum = pgEnum("patch_approval_status", [
  "pending",
  "approved",
  "rejected",
  "applied",
]);

export const testExecutionStatusEnum = pgEnum("test_execution_status", [
  "pending",
  "running",
  "passed",
  "failed",
  "error",
  "timed_out",
]);
