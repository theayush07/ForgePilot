-- ForgePilot Phase 6 / 6C — Official Additive Drizzle Migration
-- Purpose:
--   1. Add `'timed_out'` to `"public"."test_execution_status"` safely before any table/index DDL.
--   2. Persist Developer + Tester patch metadata (`source_role`, `operation`, `sequence_order`,
--      `base_sha256`, `proposed_sha256`) on `generated_patches` with CHECK validation.
--   3. Backfill historical `generated_patches` (`source_role`, `operation`, `sequence_order`) safely.
--   4. Create `patch_execution_bundles` with digest uniqueness and user/project indexes.
--   5. Add sandbox telemetry columns, `started_at` validated backfill, `bundle_id` index, and
--      `test_executions_active_run_uidx` partial unique index to prevent concurrent duplicate active runs.
--
-- PostgreSQL Enum & Transaction Safety Notes:
--   - `ALTER TYPE ... ADD VALUE IF NOT EXISTS 'timed_out'` MUST NOT share a transaction block
--     with any statement referencing the `'timed_out'` enum literal.
--   - Accordingly, zero statements below reference `'timed_out'`. Historical row promotion
--     (none required when 0 rows qualify) must be executed outside this migration if ever needed.

ALTER TYPE "public"."test_execution_status" ADD VALUE IF NOT EXISTS 'timed_out';
--> statement-breakpoint
ALTER TABLE "generated_patches"
  ADD COLUMN IF NOT EXISTS "source_role" "public"."agent_role" DEFAULT 'developer' NOT NULL,
  ADD COLUMN IF NOT EXISTS "operation" varchar(16) DEFAULT 'update' NOT NULL,
  ADD COLUMN IF NOT EXISTS "sequence_order" integer DEFAULT 0 NOT NULL,
  ADD COLUMN IF NOT EXISTS "base_sha256" varchar(64),
  ADD COLUMN IF NOT EXISTS "proposed_sha256" varchar(64);
--> statement-breakpoint
-- Safe idempotent backfill of Phase 6C Tester rows linked via `task_id` and historical `'create'`/`'delete'` diffs
UPDATE "generated_patches" AS gp
SET "source_role" = 'tester'
FROM "agent_tasks" AS t
WHERE gp."task_id" = t."id"
  AND t."role" = 'tester'
  AND gp."source_role" <> 'tester';
--> statement-breakpoint
UPDATE "generated_patches"
SET "operation" = CASE
  WHEN "unified_diff" ~ '(?m)^---\s+/dev/null' THEN 'create'
  WHEN "unified_diff" ~ '(?m)^\+\+\+\s+/dev/null' THEN 'delete'
  ELSE 'update'
END
WHERE "operation" = 'update'
  AND (
    "unified_diff" ~ '(?m)^---\s+/dev/null'
    OR "unified_diff" ~ '(?m)^\+\+\+\s+/dev/null'
  );
--> statement-breakpoint
WITH ordered_patches AS (
  SELECT
    "id",
    (
      row_number() OVER (
        PARTITION BY "run_id"
        ORDER BY
          CASE WHEN "source_role" = 'tester' THEN 1 ELSE 0 END,
          "created_at",
          "id"
      ) - 1
    )::integer AS computed_order
  FROM "generated_patches"
)
UPDATE "generated_patches" AS gp
SET "sequence_order" = ordered_patches.computed_order
FROM ordered_patches
WHERE gp."id" = ordered_patches."id"
  AND gp."sequence_order" <> ordered_patches.computed_order;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'generated_patches_source_role_check'
  ) THEN
    ALTER TABLE "generated_patches"
      ADD CONSTRAINT "generated_patches_source_role_check"
      CHECK ("generated_patches"."source_role" IN ('developer', 'tester'));
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'generated_patches_operation_check'
  ) THEN
    ALTER TABLE "generated_patches"
      ADD CONSTRAINT "generated_patches_operation_check"
      CHECK ("generated_patches"."operation" IN ('create', 'update', 'delete'));
  END IF;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "generated_patches_run_seq_idx"
  ON "generated_patches" USING btree ("run_id", "sequence_order");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "patch_execution_bundles" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "run_id" uuid NOT NULL REFERENCES "public"."agent_runs"("id") ON DELETE cascade ON UPDATE no action,
  "project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action,
  "user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  "bundle_digest" varchar(64) NOT NULL,
  "approved_patch_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "base_file_hashes" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "final_file_hashes" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "approval_status" "public"."patch_approval_status" DEFAULT 'pending' NOT NULL,
  "approved_by_user_id" text REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action,
  "approved_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "patch_execution_bundles_run_digest_uidx"
  ON "patch_execution_bundles" USING btree ("run_id", "bundle_digest");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "patch_execution_bundles_project_idx"
  ON "patch_execution_bundles" USING btree ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "patch_execution_bundles_user_idx"
  ON "patch_execution_bundles" USING btree ("user_id");
--> statement-breakpoint
ALTER TABLE "test_executions"
  ADD COLUMN IF NOT EXISTS "command_id" varchar(48),
  ADD COLUMN IF NOT EXISTS "container_image" varchar(255),
  ADD COLUMN IF NOT EXISTS "bundle_id" uuid,
  ADD COLUMN IF NOT EXISTS "bundle_digest" varchar(64),
  ADD COLUMN IF NOT EXISTS "approved_patch_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
  ADD COLUMN IF NOT EXISTS "stdout_log" text,
  ADD COLUMN IF NOT EXISTS "stderr_log" text,
  ADD COLUMN IF NOT EXISTS "timed_out" boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS "oom_killed" boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS "truncated" boolean DEFAULT false NOT NULL,
  ADD COLUMN IF NOT EXISTS "started_at" timestamp with time zone;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'test_executions_bundle_id_patch_execution_bundles_id_fk'
  ) THEN
    ALTER TABLE "test_executions"
      ADD CONSTRAINT "test_executions_bundle_id_patch_execution_bundles_id_fk"
      FOREIGN KEY ("bundle_id") REFERENCES "public"."patch_execution_bundles"("id")
      ON DELETE set null ON UPDATE no action;
  END IF;
END $$;
--> statement-breakpoint
-- Safe additive backfill of existing `test_executions` jsonb telemetry without touching enum `'timed_out'`
UPDATE "test_executions"
SET
  "command_id" = COALESCE("command_id", "failure_diagnosis"->'executionTelemetry'->>'commandId'),
  "container_image" = COALESCE("container_image", "failure_diagnosis"->'executionTelemetry'->>'containerImage'),
  "bundle_digest" = COALESCE("bundle_digest", NULLIF("failure_diagnosis"->'executionTelemetry'->>'bundleDigest', 'pending')),
  "approved_patch_ids" = CASE
    WHEN jsonb_typeof("failure_diagnosis"->'executionTelemetry'->'approvedPatchIds') = 'array'
      THEN "failure_diagnosis"->'executionTelemetry'->'approvedPatchIds'
    ELSE "approved_patch_ids"
  END,
  "stdout_log" = COALESCE("stdout_log", "failure_diagnosis"->'executionTelemetry'->>'stdout'),
  "stderr_log" = COALESCE("stderr_log", "failure_diagnosis"->'executionTelemetry'->>'stderr'),
  "timed_out" = CASE
    WHEN ("failure_diagnosis"->'executionTelemetry'->>'timedOut') IN ('true', 'false')
      THEN ("failure_diagnosis"->'executionTelemetry'->>'timedOut')::boolean
    ELSE "timed_out"
  END,
  "oom_killed" = CASE
    WHEN ("failure_diagnosis"->'executionTelemetry'->>'oomKilled') IN ('true', 'false')
      THEN ("failure_diagnosis"->'executionTelemetry'->>'oomKilled')::boolean
    ELSE "oom_killed"
  END,
  "truncated" = CASE
    WHEN ("failure_diagnosis"->'executionTelemetry'->>'truncated') IN ('true', 'false')
      THEN ("failure_diagnosis"->'executionTelemetry'->>'truncated')::boolean
    ELSE "truncated"
  END,
  "started_at" = CASE
    WHEN "started_at" IS NOT NULL THEN "started_at"
    WHEN ("failure_diagnosis"->'executionTelemetry'->>'startedAt') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])[Tt ]([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?([Zz]|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$'
      THEN ("failure_diagnosis"->'executionTelemetry'->>'startedAt')::timestamptz
    ELSE NULL
  END
WHERE "failure_diagnosis" IS NOT NULL
  AND "failure_diagnosis" ? 'executionTelemetry';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "test_executions_bundle_idx"
  ON "test_executions" USING btree ("bundle_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "test_executions_active_run_uidx"
  ON "test_executions" USING btree ("run_id")
  WHERE "test_executions"."status" IN ('pending', 'running');
