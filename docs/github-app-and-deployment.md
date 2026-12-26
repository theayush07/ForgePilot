# GitHub App Setup, Local Development & Deployment Readiness

## 1. GitHub App Setup

Create a GitHub App (under your organization or personal developer settings) with the following settings:

- **Callback URL**: `${APP_URL}/api/integrations/github/callback` (e.g., `http://localhost:3000/api/integrations/github/callback` locally, `https://<your-domain>/api/integrations/github/callback` in production).
- **Expire user authorization tokens**: Enabled (supported automatically with encrypted refresh token rotation in `auth-service.ts`).
- **Repository Permissions**:
  - **Contents**: Read & Write (needed in D3 for safe context reads and D4 for creating branches, blobs, trees, and commits).
  - **Pull requests**: Read & Write (needed in D5 for listing existing PRs, checking status, and creating PRs).
  - **Metadata**: Read-only (mandatory for GitHub repository discovery).
- **Account Permissions**: Read-only user profile (`GET /user`) for account identity binding (`githubUserId` + `githubLogin`).

> Never configure automatic branch protection bypasses, admin permissions, or auto-merge webhooks.

---

## 2. Environment Variable Reference

Declare values in `.env.local` (never commit `.env.local` or `.env`; see `.env.example` for all variable names):

| Variable                                                                                   | Scope             | Purpose                                                                                                           |
| ------------------------------------------------------------------------------------------ | ----------------- | ----------------------------------------------------------------------------------------------------------------- |
| `APP_URL`, `BETTER_AUTH_URL`, `NEXT_PUBLIC_APP_URL`                                        | App / Auth        | Canonical HTTP(S) origin for Better Auth callbacks, CORS/origin checks, and GitHub OAuth callbacks.               |
| `LOG_LEVEL`                                                                                | Observability     | Minimum JSON logger severity (`debug`, `info`, `warn`, `error`).                                                  |
| `DATABASE_URL`                                                                             | Neon DB           | Pooled Neon PostgreSQL connection string (`@neondatabase/serverless`).                                            |
| `DATABASE_URL_UNPOOLED`                                                                    | Neon DB / Drizzle | Direct unpooled Neon connection string used by `drizzle-kit` migrations.                                          |
| `BETTER_AUTH_SECRET`                                                                       | Auth / OAuth      | High-entropy secret for Better Auth session signing and GitHub OAuth state cookie HMACs.                          |
| `TOKEN_ENCRYPTION_KEY`                                                                     | Security Vault    | 32-byte key (64-char hex or base64 encoding 32 bytes) for AES-256-GCM GitHub token encryption.                    |
| `GEMINI_API_KEY`                                                                           | AI Engine         | Google Gemini API key for `@google/genai`.                                                                        |
| `GEMINI_MODEL`, `GEMINI_MODEL_*`                                                           | AI Engine         | Global default and per-role overrides (`PLANNER`, `ARCHITECT`, `DEVELOPER`, `REVIEWER`, `TESTER`, `SUMMARIZER`).  |
| `GEMINI_REQUEST_TIMEOUT_MS`, `GEMINI_MAX_OUTPUT_TOKENS`, `GEMINI_PRICING_JSON`             | AI Controls       | Bounded provider timeouts, output token caps, and optional pricing metadata.                                      |
| `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `GITHUB_WEBHOOK_SECRET`                | GitHub App        | GitHub App OAuth client credentials and webhook verification secret.                                              |
| `RATE_LIMIT_MAX_REQUESTS`, `RATE_LIMIT_WINDOW_MS`, `UPSTASH_REDIS_REST_*`                  | Rate Limiting     | Per-user throttle defaults (`10` req / `60000` ms) & atomic Upstash Redis REST adapter.                           |
| `EMAIL_PROVIDER`, `EMAIL_FROM`, `RESEND_API_KEY`, `EMAIL_WEBHOOK_*`                        | Email Delivery    | Transactional verification adapter (`resend`, `webhook`, or local `console_dev`; required in production).         |
| `DOCKER_SANDBOX_IMAGE`, `DOCKER_VITEST_DEPS_VOLUME`, `DOCKER_SANDBOX_*`, `DOCKER_WORKER_*` | Docker Sandbox    | Pinned Node digest, read-only ARM64 dependency volume, memory/CPU/PID/timeout bounds, and worker URL/auth secret. |

---

## 3. Local Development & Testing

```bash
npm install
cp .env.example .env.local
# Populate required secrets in .env.local (never commit)
npm run dev
```

### Verification Commands

```bash
npm run typecheck         # tsc --noEmit
npm run lint              # eslint .
npm run format:check      # prettier --check .
./node_modules/.bin/drizzle-kit check
git diff --check
npm run test:unit         # Offline Vitest unit & mocked E2E integration suites (tests/unit)
npm run build             # Offline-compatible Next.js production build (system font stacks; no Google font downloads)
```

> Live Neon integration tests (`npm run test:integration`) and `./node_modules/.bin/drizzle-kit migrate` require authorized remote Neon database access. Migration `0002_phase_d1_github_connections.sql` is NOT currently authorized for execution, and no migration command or alternative execution path may be used without explicit authorization.

---

## 4. Production Readiness & Deployment Architecture

ForgePilot has two distinct runtime workloads:

1. **Web Application & API Tier (Next.js App Router — Serverless or Node Container)**:
   - Serves UI pages, Better Auth, AI orchestration routes, repository APIs, and D4/D5 GitHub APIs.
   - **Offline Fonts**: Uses local cross-platform CSS system font stacks (`src/app/layout.tsx`, `src/app/globals.css`) with zero `next/font/google` network downloads.
   - **Distributed Rate Limiting (`src/server/security/rate-limiter.ts`)**: Uses an atomic Upstash/Redis REST Lua sliding-window adapter when `UPSTASH_REDIS_REST_URL` + `UPSTASH_REDIS_REST_TOKEN` are set, with an in-memory local dev/test fallback. Production (`NODE_ENV=production`) fails closed (`HTTP 503 RATE_LIMITER_UNAVAILABLE`) if Redis is unconfigured or unreachable.
   - **Email Verification & Delivery (`src/server/auth/index.ts`, `src/server/notifications/email.ts`)**: Enforces `requireEmailVerification: true` when `NODE_ENV=production` via `ResendHttpEmailProvider` or HMAC-signed `WebhookEmailDeliveryProvider`, while keeping local development usable with `ConsoleDevEmailProvider` and no outbound mail.
2. **Docker Sandbox Worker Tier (Dedicated Container Host)**:
   - `src/server/execution/docker-sandbox.ts` invokes the local `docker` CLI with `--network=none`, `--read-only`, `--cap-drop=ALL`, and mounted ARM64 Linux dependency volume `forgepilot-vitest-deps-arm64-node24` (`DOCKER_VITEST_DEPS_VOLUME`).
   - Standard serverless hosts (e.g., Vercel Functions) lack a Docker daemon; run test execution on a dedicated worker host following the [Standalone Docker Execution Worker Contract](docker-worker-contract.md).
3. **Database Migration Status (Neon PostgreSQL)**:
   - Migrations `0000_supreme_gressill.sql` and `0001_phase6_sandbox_execution.sql` are verified against Neon.
   - **Migration `0002_phase_d1_github_connections.sql`**:
     - Migration `0002` is generated and audited locally.
     - It has **NOT** been applied to Neon.
     - Its execution is **NOT** currently authorized.
     - No migration command (`drizzle-kit migrate`, `drizzle-kit push`, `psql`, or alternative execution path) may be used without explicit authorization.
4. **Known Limitations**:
   - No GitHub webhooks consumer route yet (PR state syncs interactively via `?sync=true` refresh).
   - No automated PR merge, branch deletion, or cloud deployment workflows (intentionally gated/deferred).
   - All GitHub D1–D5 integration verification so far was performed offline with mocked GitHub HTTP handlers and mocked DB/sandbox boundaries.
