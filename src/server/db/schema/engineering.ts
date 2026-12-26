import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { agentRuns, agentTasks } from "./agents";
import { user } from "./auth";
import {
  agentRoleEnum,
  patchApprovalStatusEnum,
  reviewSeverityEnum,
  reviewVerdictEnum,
  testExecutionStatusEnum,
} from "./enums";
import { projects } from "./projects";

export interface ReviewFindingRecord {
  id: string;
  title?: string;
  severity: "critical" | "high" | "medium" | "low" | "info";
  category: string;
  origin: "verified" | "ai_suggested";
  filePath: string;
  lineStart?: number;
  lineEnd?: number;
  lineNumber?: number | null;
  explanation: string;
  description?: string;
  evidence?: string;
  suggestedFix?: string;
  recommendation?: string;
  confidence?: "low" | "medium" | "high";
}

export interface SandboxExecutionTelemetry {
  commandId: "vitest_run" | "node_test";
  displayStatus: "pending" | "running" | "passed" | "failed" | "timed_out" | "error";
  containerImage: string;
  bundleDigest: string;
  approvedPatchIds: string[];
  approvedFileCount: number;
  timedOut: boolean;
  oomKilled: boolean;
  truncated: boolean;
  stdout: string;
  stderr: string;
  startedAt: string;
  errorCode: string | null;
}

export interface TestFailureDiagnosis {
  summary: string;
  failingSpecs: string[];
  suggestedFix?: string;
  executionTelemetry?: SandboxExecutionTelemetry;
}

export const codeReviews = pgTable(
  "code_reviews",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    verdict: reviewVerdictEnum("verdict").notNull(),
    highestSeverity: reviewSeverityEnum("highest_severity").notNull().default("info"),
    summary: text("summary").notNull(),
    findings: jsonb("findings").$type<ReviewFindingRecord[]>().notNull().default([]),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("code_reviews_run_idx").on(table.runId),
    index("code_reviews_project_idx").on(table.projectId),
    index("code_reviews_user_idx").on(table.userId),
  ],
);

export const generatedPatches = pgTable(
  "generated_patches",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    taskId: uuid("task_id").references(() => agentTasks.id, { onDelete: "set null" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    filePath: text("file_path").notNull(),
    unifiedDiff: text("unified_diff").notNull(),
    rationale: text("rationale"),
    approvalStatus: patchApprovalStatusEnum("approval_status").notNull().default("pending"),
    approvedByUserId: text("approved_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    sourceRole: agentRoleEnum("source_role").notNull().default("developer"),
    operation: varchar("operation", { length: 16 }).notNull().default("update"),
    sequenceOrder: integer("sequence_order").notNull().default(0),
    baseSha256: varchar("base_sha256", { length: 64 }),
    proposedSha256: varchar("proposed_sha256", { length: 64 }),
  },
  (table) => [
    index("generated_patches_run_idx").on(table.runId),
    index("generated_patches_project_idx").on(table.projectId),
    index("generated_patches_user_idx").on(table.userId),
    index("generated_patches_status_idx").on(table.approvalStatus),
    index("generated_patches_run_seq_idx").on(table.runId, table.sequenceOrder),
    check(
      "generated_patches_source_role_check",
      sql`${table.sourceRole} IN ('developer', 'tester')`,
    ),
    check(
      "generated_patches_operation_check",
      sql`${table.operation} IN ('create', 'update', 'delete')`,
    ),
  ],
);

export const patchExecutionBundles = pgTable(
  "patch_execution_bundles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    bundleDigest: varchar("bundle_digest", { length: 64 }).notNull(),
    approvedPatchIds: jsonb("approved_patch_ids").$type<string[]>().notNull().default([]),
    baseFileHashes: jsonb("base_file_hashes").$type<Record<string, string>>().notNull().default({}),
    finalFileHashes: jsonb("final_file_hashes")
      .$type<Record<string, string | null>>()
      .notNull()
      .default({}),
    approvalStatus: patchApprovalStatusEnum("approval_status").notNull().default("pending"),
    approvedByUserId: text("approved_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("patch_execution_bundles_run_digest_uidx").on(table.runId, table.bundleDigest),
    index("patch_execution_bundles_project_idx").on(table.projectId),
    index("patch_execution_bundles_user_idx").on(table.userId),
  ],
);

export const testExecutions = pgTable(
  "test_executions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    runId: uuid("run_id")
      .notNull()
      .references(() => agentRuns.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    suiteType: varchar("suite_type", { length: 48 }).notNull().default("unit"),
    command: varchar("command", { length: 255 }).notNull(),
    status: testExecutionStatusEnum("status").notNull().default("pending"),
    exitCode: integer("exit_code"),
    passedCount: integer("passed_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    skippedCount: integer("skipped_count").notNull().default(0),
    durationMs: integer("duration_ms"),
    outputLog: text("output_log"),
    failureDiagnosis: jsonb("failure_diagnosis").$type<TestFailureDiagnosis>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    commandId: varchar("command_id", { length: 48 }),
    containerImage: varchar("container_image", { length: 255 }),
    bundleId: uuid("bundle_id").references(() => patchExecutionBundles.id, {
      onDelete: "set null",
    }),
    bundleDigest: varchar("bundle_digest", { length: 64 }),
    approvedPatchIds: jsonb("approved_patch_ids").$type<string[]>().notNull().default([]),
    stdoutLog: text("stdout_log"),
    stderrLog: text("stderr_log"),
    timedOut: boolean("timed_out").notNull().default(false),
    oomKilled: boolean("oom_killed").notNull().default(false),
    truncated: boolean("truncated").notNull().default(false),
    startedAt: timestamp("started_at", { withTimezone: true }),
  },
  (table) => [
    index("test_executions_run_idx").on(table.runId),
    index("test_executions_project_idx").on(table.projectId),
    index("test_executions_user_idx").on(table.userId),
    index("test_executions_status_idx").on(table.status),
    index("test_executions_bundle_idx").on(table.bundleId),
    uniqueIndex("test_executions_active_run_uidx")
      .on(table.runId)
      .where(sql`${table.status} IN ('pending', 'running')`),
  ],
);
