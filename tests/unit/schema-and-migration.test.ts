import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import * as schema from "@/server/db/schema";

describe("Drizzle schema and SQL migration verification", () => {
  it("exports all Better Auth tables and all 11 ForgePilot application tables", () => {
    const expectedTableNames = [
      "user",
      "session",
      "account",
      "verification",
      "projects",
      "connected_repositories",
      "github_connections",
      "agent_runs",
      "agent_tasks",
      "agent_messages",
      "code_reviews",
      "generated_patches",
      "patch_execution_bundles",
      "test_executions",
      "audit_logs",
    ];

    const exportedTables = [
      schema.user,
      schema.session,
      schema.account,
      schema.verification,
      schema.projects,
      schema.connectedRepositories,
      schema.githubConnections,
      schema.agentRuns,
      schema.agentTasks,
      schema.agentMessages,
      schema.codeReviews,
      schema.generatedPatches,
      schema.patchExecutionBundles,
      schema.testExecutions,
      schema.auditLogs,
    ].map((table) => getTableName(table));

    expect(exportedTables).toEqual(expectedTableNames);
  });

  it("uses DATABASE_URL_UNPOOLED in drizzle.config.ts", () => {
    const configContent = readFileSync(path.resolve("drizzle.config.ts"), "utf8");
    expect(configContent).toContain("DATABASE_URL_UNPOOLED");
    expect(configContent).toContain("./src/server/db/schema/index.ts");
    expect(configContent).toContain("./src/server/db/migrations");
  });

  it("has a non-destructive initial SQL migration matching the schema", () => {
    const journalPath = path.resolve("src/server/db/migrations/meta/_journal.json");
    expect(existsSync(journalPath)).toBe(true);

    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ tag: string }>;
    };
    expect(journal.entries.length).toBeGreaterThan(0);

    const sqlPath = path.resolve(`src/server/db/migrations/${journal.entries[0]!.tag}.sql`);
    const sqlContent = readFileSync(sqlPath, "utf8");

    const expectedTables = [
      "user",
      "session",
      "account",
      "verification",
      "projects",
      "connected_repositories",
      "agent_runs",
      "agent_tasks",
      "agent_messages",
      "code_reviews",
      "generated_patches",
      "test_executions",
      "audit_logs",
    ];

    for (const tableName of expectedTables) {
      expect(sqlContent).toContain(`CREATE TABLE "${tableName}"`);
    }

    expect(sqlContent).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(sqlContent).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(sqlContent).not.toMatch(/\bTRUNCATE\b/i);
    expect(sqlContent).not.toMatch(/\bDELETE\s+FROM\b/i);
  });

  it("keeps official Phase 6/6C migration 0001 additive, backfill-safe, indexed, constrained, and enum-safe", () => {
    const journalPath = path.resolve("src/server/db/migrations/meta/_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
      entries: Array<{ idx: number; tag: string }>;
    };
    expect(journal.entries.map((entry) => entry.tag)).toEqual([
      "0000_supreme_gressill",
      "0001_phase6_sandbox_execution",
      "0002_phase_d1_github_connections",
    ]);
    expect(existsSync(path.resolve("src/server/db/migrations/meta/0000_snapshot.json"))).toBe(true);
    expect(existsSync(path.resolve("src/server/db/migrations/meta/0001_snapshot.json"))).toBe(true);
    expect(existsSync(path.resolve("src/server/db/migrations/meta/0002_snapshot.json"))).toBe(true);

    const migrationPath = path.resolve(
      "src/server/db/migrations/0001_phase6_sandbox_execution.sql",
    );
    expect(existsSync(migrationPath)).toBe(true);

    const migrationSql = readFileSync(migrationPath, "utf8");
    expect(migrationSql.trimEnd().endsWith("--> statement-breakpoint")).toBe(false);

    const executableSql = migrationSql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect(executableSql).toContain(
      'ALTER TYPE "public"."test_execution_status" ADD VALUE IF NOT EXISTS \'timed_out\'',
    );
    // Enum value `'timed_out'` must never be referenced in DML/index predicates inside the same tx as ADD VALUE
    const afterEnumAdd = executableSql.split("ADD VALUE IF NOT EXISTS 'timed_out';")[1] ?? "";
    expect(afterEnumAdd).not.toContain("'timed_out'");

    expect(executableSql).toContain('CREATE TABLE IF NOT EXISTS "patch_execution_bundles"');
    expect(executableSql).toContain('ADD COLUMN IF NOT EXISTS "source_role"');
    expect(executableSql).toContain("SET \"source_role\" = 'tester'");
    expect(executableSql).toContain("generated_patches_source_role_check");
    expect(executableSql).toContain("generated_patches_operation_check");
    expect(executableSql).toContain('CREATE INDEX IF NOT EXISTS "generated_patches_run_seq_idx"');
    expect(executableSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "patch_execution_bundles_run_digest_uidx"',
    );
    expect(executableSql).toContain(
      'CREATE INDEX IF NOT EXISTS "patch_execution_bundles_project_idx"',
    );
    expect(executableSql).toContain(
      'CREATE INDEX IF NOT EXISTS "patch_execution_bundles_user_idx"',
    );
    expect(executableSql).toContain('CREATE INDEX IF NOT EXISTS "test_executions_bundle_idx"');
    expect(executableSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "test_executions_active_run_uidx"',
    );
    expect(executableSql).toContain('"started_at" = CASE');
    expect(executableSql).toContain("'executionTelemetry'->>'startedAt'");

    expect(schema.testExecutionStatusEnum.enumValues).toContain("timed_out");

    expect(executableSql).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(executableSql).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(executableSql).not.toMatch(/\bTRUNCATE\b/i);
    expect(executableSql).not.toMatch(/\bDELETE\s+FROM\b/i);
  });

  it("keeps Phase D1 migration 0002 additive and limited strictly to github_connections", () => {
    const migrationPath = path.resolve(
      "src/server/db/migrations/0002_phase_d1_github_connections.sql",
    );
    expect(existsSync(migrationPath)).toBe(true);

    const migrationSql = readFileSync(migrationPath, "utf8");
    const executableSql = migrationSql
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n");

    expect(executableSql).toContain('CREATE TABLE IF NOT EXISTS "github_connections"');
    expect(executableSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "github_connections_user_uidx"',
    );
    expect(executableSql).toContain(
      'CREATE UNIQUE INDEX IF NOT EXISTS "github_connections_active_gh_user_uidx"',
    );
    expect(executableSql).toContain(
      'CREATE INDEX IF NOT EXISTS "github_connections_github_user_idx"',
    );
    expect(executableSql).not.toContain("pull_requests");
    expect(executableSql).not.toContain("connected_repositories");
    expect(executableSql).not.toMatch(/\bDROP\s+TABLE\b/i);
    expect(executableSql).not.toMatch(/\bDROP\s+COLUMN\b/i);
    expect(executableSql).not.toMatch(/\bTRUNCATE\b/i);
    expect(executableSql).not.toMatch(/\bDELETE\s+FROM\b/i);
  });
});
