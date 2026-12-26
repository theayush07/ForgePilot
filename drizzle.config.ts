import { existsSync } from "node:fs";
import { defineConfig } from "drizzle-kit";

if (!process.env.DATABASE_URL_UNPOOLED && existsSync(".env.local")) {
  process.loadEnvFile(".env.local");
}

const unpooledDatabaseUrl = process.env.DATABASE_URL_UNPOOLED;
if (!unpooledDatabaseUrl) {
  throw new Error(
    "Missing DATABASE_URL_UNPOOLED environment variable required for Drizzle Kit migrations.",
  );
}

export default defineConfig({
  schema: "./src/server/db/schema/index.ts",
  out: "./src/server/db/migrations",
  dialect: "postgresql",
  strict: true,
  verbose: true,
  dbCredentials: {
    url: unpooledDatabaseUrl,
  },
});
