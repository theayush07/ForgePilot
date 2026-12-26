import { sql } from "drizzle-orm";
import {
  boolean,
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
import { user } from "./auth";
import { projectStatusEnum, repositoryProviderEnum } from "./enums";

export interface ProjectMetadata {
  language?: string;
  framework?: string;
  notes?: string;
}

export interface RepositoryPermissions {
  readContents: boolean;
  pullRequests: boolean;
}

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: varchar("name", { length: 80 }).notNull(),
    slug: varchar("slug", { length: 80 }).notNull(),
    description: text("description"),
    defaultBranch: varchar("default_branch", { length: 100 }).notNull().default("main"),
    repositoryUrl: text("repository_url"),
    status: projectStatusEnum("status").notNull().default("active"),
    metadata: jsonb("metadata").$type<ProjectMetadata>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("projects_user_slug_uidx").on(table.userId, table.slug),
    index("projects_user_created_idx").on(table.userId, table.createdAt),
    index("projects_status_idx").on(table.status),
  ],
);

export const connectedRepositories = pgTable(
  "connected_repositories",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    provider: repositoryProviderEnum("provider").notNull().default("github"),
    externalRepoId: text("external_repo_id").notNull(),
    owner: varchar("owner", { length: 120 }).notNull(),
    name: varchar("name", { length: 120 }).notNull(),
    fullName: varchar("full_name", { length: 255 }).notNull(),
    defaultBranch: varchar("default_branch", { length: 100 }).notNull().default("main"),
    isPrivate: boolean("is_private").notNull().default(true),
    encryptedToken: text("encrypted_token"),
    permissions: jsonb("permissions")
      .$type<RepositoryPermissions>()
      .notNull()
      .default({ readContents: true, pullRequests: false }),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("connected_repos_project_fullname_uidx").on(table.projectId, table.fullName),
    index("connected_repos_user_idx").on(table.userId),
    index("connected_repos_project_idx").on(table.projectId),
  ],
);

export const githubConnections = pgTable(
  "github_connections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    githubUserId: text("github_user_id").notNull(),
    githubLogin: varchar("github_login", { length: 100 }).notNull(),
    encryptedAccessToken: text("encrypted_access_token"),
    encryptedRefreshToken: text("encrypted_refresh_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true }),
    scopes: text("scopes").notNull().default(""),
    tokenKeyVersion: integer("token_key_version").notNull().default(1),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("github_connections_user_uidx").on(table.userId),
    uniqueIndex("github_connections_active_gh_user_uidx")
      .on(table.githubUserId)
      .where(sql`${table.revokedAt} IS NULL`),
    index("github_connections_github_user_idx").on(table.githubUserId),
  ],
);
