import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { user } from "./auth";
import { agentRoleEnum, agentRunStatusEnum, agentTaskStatusEnum } from "./enums";
import { projects } from "./projects";

export interface RunTokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  model?: string;
  modelsUsed?: string[];
  modelsByRole?: Record<string, string>;
  provider?: string;
  generationModes?: string[];
  durationMs?: number;
  retryCount?: number;
  estimatedCostUsd?: number | null;
  pricingConfigured?: boolean;
  isMock?: boolean;
  patchCount?: number;
  reviewFindingCount?: number;
  testProposalCount?: number;
  testerNoChangesNeeded?: boolean;
  testerVerifiedUnchangedCount?: number;
}

export const agentRuns = pgTable(
  "agent_runs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    title: varchar("title", { length: 160 }).notNull(),
    prompt: text("prompt").notNull(),
    status: agentRunStatusEnum("status").notNull().default("pending"),
    summary: text("summary"),
    errorMessage: text("error_message"),
    tokenUsage: jsonb("token_usage").$type<RunTokenUsage>(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("agent_runs_project_created_idx").on(table.projectId, table.createdAt),
    index("agent_runs_user_idx").on(table.userId),
    index("agent_runs_status_idx").on(table.status),
  ],
);

export const agentTasks = pgTable(
  "agent_tasks",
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
    role: agentRoleEnum("role").notNull(),
    title: varchar("title", { length: 200 }).notNull(),
    description: text("description"),
    status: agentTaskStatusEnum("status").notNull().default("pending"),
    dependsOnTaskIds: jsonb("depends_on_task_ids").$type<string[]>().notNull().default([]),
    inputPayload: jsonb("input_payload").$type<Record<string, unknown>>(),
    outputPayload: jsonb("output_payload").$type<Record<string, unknown>>(),
    errorDetail: text("error_detail"),
    attempt: integer("attempt").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("agent_tasks_run_idx").on(table.runId),
    index("agent_tasks_project_idx").on(table.projectId),
    index("agent_tasks_user_idx").on(table.userId),
    index("agent_tasks_status_idx").on(table.status),
  ],
);

export const agentMessages = pgTable(
  "agent_messages",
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
    senderRole: agentRoleEnum("sender_role").notNull(),
    recipientRole: agentRoleEnum("recipient_role"),
    messageType: varchar("message_type", { length: 64 }).notNull().default("handoff"),
    content: text("content").notNull(),
    structuredPayload: jsonb("structured_payload").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("agent_messages_run_created_idx").on(table.runId, table.createdAt),
    index("agent_messages_task_idx").on(table.taskId),
    index("agent_messages_user_idx").on(table.userId),
  ],
);
