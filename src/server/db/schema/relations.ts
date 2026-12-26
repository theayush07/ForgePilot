import { relations } from "drizzle-orm";
import { agentMessages, agentRuns, agentTasks } from "./agents";
import { auditLogs } from "./audit";
import { account, session, user } from "./auth";
import {
  codeReviews,
  generatedPatches,
  patchExecutionBundles,
  testExecutions,
} from "./engineering";
import { connectedRepositories, githubConnections, projects } from "./projects";

export const userRelations = relations(user, ({ many }) => ({
  sessions: many(session),
  accounts: many(account),
  projects: many(projects),
  connectedRepositories: many(connectedRepositories),
  githubConnections: many(githubConnections),
  agentRuns: many(agentRuns),
  auditLogs: many(auditLogs),
}));

export const githubConnectionRelations = relations(githubConnections, ({ one }) => ({
  user: one(user, {
    fields: [githubConnections.userId],
    references: [user.id],
  }),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

export const projectRelations = relations(projects, ({ one, many }) => ({
  owner: one(user, {
    fields: [projects.userId],
    references: [user.id],
  }),
  connectedRepositories: many(connectedRepositories),
  agentRuns: many(agentRuns),
  codeReviews: many(codeReviews),
  generatedPatches: many(generatedPatches),
  patchExecutionBundles: many(patchExecutionBundles),
  testExecutions: many(testExecutions),
  auditLogs: many(auditLogs),
}));

export const connectedRepositoryRelations = relations(connectedRepositories, ({ one }) => ({
  owner: one(user, {
    fields: [connectedRepositories.userId],
    references: [user.id],
  }),
  project: one(projects, {
    fields: [connectedRepositories.projectId],
    references: [projects.id],
  }),
}));

export const agentRunRelations = relations(agentRuns, ({ one, many }) => ({
  project: one(projects, {
    fields: [agentRuns.projectId],
    references: [projects.id],
  }),
  user: one(user, {
    fields: [agentRuns.userId],
    references: [user.id],
  }),
  tasks: many(agentTasks),
  messages: many(agentMessages),
  codeReviews: many(codeReviews),
  generatedPatches: many(generatedPatches),
  patchExecutionBundles: many(patchExecutionBundles),
  testExecutions: many(testExecutions),
}));

export const agentTaskRelations = relations(agentTasks, ({ one, many }) => ({
  run: one(agentRuns, {
    fields: [agentTasks.runId],
    references: [agentRuns.id],
  }),
  project: one(projects, {
    fields: [agentTasks.projectId],
    references: [projects.id],
  }),
  messages: many(agentMessages),
  patches: many(generatedPatches),
}));

export const agentMessageRelations = relations(agentMessages, ({ one }) => ({
  run: one(agentRuns, {
    fields: [agentMessages.runId],
    references: [agentRuns.id],
  }),
  task: one(agentTasks, {
    fields: [agentMessages.taskId],
    references: [agentTasks.id],
  }),
}));

export const codeReviewRelations = relations(codeReviews, ({ one }) => ({
  run: one(agentRuns, {
    fields: [codeReviews.runId],
    references: [agentRuns.id],
  }),
  project: one(projects, {
    fields: [codeReviews.projectId],
    references: [projects.id],
  }),
}));

export const generatedPatchRelations = relations(generatedPatches, ({ one }) => ({
  run: one(agentRuns, {
    fields: [generatedPatches.runId],
    references: [agentRuns.id],
  }),
  task: one(agentTasks, {
    fields: [generatedPatches.taskId],
    references: [agentTasks.id],
  }),
  project: one(projects, {
    fields: [generatedPatches.projectId],
    references: [projects.id],
  }),
}));

export const patchExecutionBundleRelations = relations(patchExecutionBundles, ({ one, many }) => ({
  run: one(agentRuns, {
    fields: [patchExecutionBundles.runId],
    references: [agentRuns.id],
  }),
  project: one(projects, {
    fields: [patchExecutionBundles.projectId],
    references: [projects.id],
  }),
  testExecutions: many(testExecutions),
}));

export const testExecutionRelations = relations(testExecutions, ({ one }) => ({
  run: one(agentRuns, {
    fields: [testExecutions.runId],
    references: [agentRuns.id],
  }),
  project: one(projects, {
    fields: [testExecutions.projectId],
    references: [projects.id],
  }),
  bundle: one(patchExecutionBundles, {
    fields: [testExecutions.bundleId],
    references: [patchExecutionBundles.id],
  }),
}));

export const auditLogRelations = relations(auditLogs, ({ one }) => ({
  user: one(user, {
    fields: [auditLogs.userId],
    references: [user.id],
  }),
  project: one(projects, {
    fields: [auditLogs.projectId],
    references: [projects.id],
  }),
}));
