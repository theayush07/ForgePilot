-- ForgePilot Phase D1 — Additive GitHub Connection Table Migration
-- Preserves all existing data and `connected_repositories` schema.

CREATE TABLE IF NOT EXISTS "github_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"github_user_id" text NOT NULL,
	"github_login" varchar(100) NOT NULL,
	"encrypted_access_token" text,
	"encrypted_refresh_token" text,
	"access_token_expires_at" timestamp with time zone,
	"refresh_token_expires_at" timestamp with time zone,
	"scopes" text DEFAULT '' NOT NULL,
	"token_key_version" integer DEFAULT 1 NOT NULL,
	"revoked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM pg_constraint WHERE conname = 'github_connections_user_id_user_id_fk'
	) THEN
		ALTER TABLE "github_connections"
			ADD CONSTRAINT "github_connections_user_id_user_id_fk"
			FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;
	END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "github_connections_user_uidx"
	ON "github_connections" USING btree ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "github_connections_active_gh_user_uidx"
	ON "github_connections" USING btree ("github_user_id")
	WHERE "github_connections"."revoked_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "github_connections_github_user_idx"
	ON "github_connections" USING btree ("github_user_id");
