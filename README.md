# ForgePilot

ForgePilot is a multi-agent AI software engineering platform built with **Next.js App Router**, **TypeScript**, **Tailwind CSS v4**, **shadcn/ui**, **Neon PostgreSQL + Drizzle ORM**, **Better Auth**, the **Google Gemini API** (`@google/genai`), an **isolated Docker execution sandbox**, and an **approval-gated GitHub App workflow** (D1–D5).

Users submit software engineering tasks that are orchestrated across specialized AI agents:

- **Coordinator Agent:** Accepts authenticated tasks, enforces provenance & prompt fencing, manages PostgreSQL run/task state, and coordinates downstream stages.
- **Planner Agent:** Converts requirements into structured, dependency-ordered subtasks, risks, and open questions.
- **Architect Agent:** Designs module boundaries, API/database impacts, data flows, security considerations, and trade-offs grounded in supplied source context.
- **Developer Agent:** Produces bounded, normalized unified diffs and implementation rationales.
- **Reviewer Agent:** Audits implementation diffs and tests, combining deterministic coverage gates with structured code review findings.
- **Tester Agent:** Authors full-file unit/integration/e2e test proposals cleanly (or verifies existing test files unchanged via SHA-256).
- **Summarizer Agent:** Produces concise execution summaries for run timelines.

> **Current Local Build Status:** Phases 1–6 (Platform, Auth, 5-Agent Gemini Orchestration, Human Patch Approvals, ARM64 Docker Vitest Sandbox) and GitHub Integration Phases **D1–D6.1** are implemented locally. **Migration `0002_phase_d1_github_connections.sql` status:** Migration 0002 is generated and audited locally, has **NOT** been applied to Neon, and its execution is **NOT** currently authorized (no migration command or alternative execution path may be used without explicit authorization). All D1–D5 GitHub workflows have been tested offline using mocked GitHub REST APIs.

---

## Documentation

- [Architecture & Security Model](docs/architecture.md) — End-to-end D1–D5 data flow, stage handoffs, trust boundaries, prompt fencing, and concurrency/idempotency guarantees.
- [GitHub App Setup, Local Development & Deployment Readiness](docs/github-app-and-deployment.md) — GitHub App configuration, non-secret environment reference, testing commands, and production checklists.
- [Standalone Docker Execution Worker Contract](docs/docker-worker-contract.md) — Dedicated container worker protocol, HMAC auth, hardening flags, and failure/cleanup guarantees.

---

## Technology Stack

| Layer                  | Technology                                                           |
| ---------------------- | -------------------------------------------------------------------- |
| **Framework**          | Next.js 16 App Router, React 19, TypeScript (`strict: true`)         |
| **UI & Styling**       | Tailwind CSS v4, shadcn/ui (`new-york`), Lucide Icons                |
| **Validation & Logs**  | Zod v4, structured JSON logger with automatic token/secret redaction |
| **Database**           | Neon PostgreSQL (`@neondatabase/serverless`), Drizzle ORM            |
| **Authentication**     | Better Auth (`@better-auth/drizzle-adapter`, `nextCookies`)          |
| **AI Engine**          | Google Gemini API via `@google/genai` Interactions API               |
| **Execution Sandbox**  | Network-isolated ARM64 Node 24 Docker container + Vitest deps volume |
| **GitHub Integration** | GitHub App OAuth (PKCE S256) + AES-256-GCM Token Vault + REST API    |
| **Testing**            | Vitest unit & mocked E2E integration suites                          |

---

## Quick Start (Local Development)

### Prerequisites

- **Node.js** `>= 22.0.0` (verified locally with Node `24.x`)
- **npm** `>= 10`
- **Git** and (for test sandbox execution) **Docker Desktop** with `forgepilot-vitest-deps-arm64-node24`

### Setup

```bash
git clone <your-repo-url> forgepilot
cd forgepilot
npm install
cp .env.example .env.local
# Populate required variables in .env.local (never commit .env.local)
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) or inspect subsystem readiness at [http://localhost:3000/api/health](http://localhost:3000/api/health).

> All required variable names are listed in [`.env.example`](.env.example) and documented without secret values in [GitHub App & Deployment Docs](docs/github-app-and-deployment.md).

---

## Scripts & Verification

```bash
npm run dev               # Start Next.js development server
npm run build             # Production Next.js build (offline-compatible system font stacks)
npm run lint              # Run ESLint across the repository
npm run typecheck         # Strict TypeScript check (tsc --noEmit)
npm run format            # Format with Prettier + Tailwind plugin
npm run format:check      # Verify formatting without edits
npm run test:unit         # Run offline Vitest unit & mocked E2E suites (tests/unit)
npm run test:integration  # Run Neon PostgreSQL integration tests (requires authorized DATABASE_URL)
npm run db:generate       # Generate Drizzle SQL migrations
npm run db:migrate        # Apply Drizzle migrations to Neon (DATABASE_URL_UNPOOLED)
```

---

## Key API Endpoints

- **Auth & Health**: `GET/POST /api/auth/[...all]`, `GET /api/health`
- **Projects & Orchestration**:
  - `GET/POST /api/projects`, `GET/PATCH/DELETE /api/projects/[projectId]`
  - `GET/POST /api/projects/[projectId]/runs`, `GET /api/runs/[runId]`, `POST /api/runs/[runId]/retry`
- **Patch Approval & Isolated Sandbox**:
  - `PATCH /api/patches/[patchId]` — Individual `approve` / `reject` with shared run advisory locks & SHA-256 verification
  - `POST /api/runs/[runId]/execute` — Approval-gated isolated Docker Vitest execution
- **GitHub Integration (D1–D5)**:
  - `GET /api/integrations/github/connect`, `GET /api/integrations/github/callback`, `GET /api/integrations/github/status`, `DELETE /api/integrations/github`, `GET /api/integrations/github/repos`
  - `GET/PUT/DELETE /api/projects/[projectId]/repository`, `GET /api/projects/[projectId]/github/branches`
  - `GET /api/projects/[projectId]/github/tree`, `GET /api/projects/[projectId]/github/file`, `POST /api/projects/[projectId]/github/context`
  - `GET/POST /api/runs/[runId]/publish` — Explicit `confirmPublish: true` branch & commit publishing (`forgepilot/run-{runId}`)
  - `GET/POST /api/runs/[runId]/pull-request`, `GET /api/runs/[runId]/pull-requests` — Explicit `confirmCreatePr: true` PR creation & status sync

---

## Human Approval & Security Guarantees

- **No silent remote writes**: Generating diffs never approves patches; approving patches never triggers sandbox runs, GitHub commits, or PR creation; D4 commit publishing never triggers D5 PR creation.
- **No force-push or auto-merge**: D4 updates branch refs strictly with `force: false` under optimistic concurrency checks; D5 creates PRs without merging or deleting branches.
- **Provenance & Prompt Fencing**: Linked repository source files are anchored to verified branch commits via GitHub compare ancestry checks, SHA-256 verified on run submission, scanned for secrets, and fenced inside `<untrusted_source_files>`.
- **Zero token exposure**: OAuth tokens are encrypted at rest with AES-256-GCM (`TOKEN_ENCRYPTION_KEY`), restricted to `"server-only"` modules, and redacted from logs and errors.
- ## License

ForgePilot is licensed under the [MIT License](LICENSE).

You are free to use, modify, and distribute this software in accordance with the terms of the license.
