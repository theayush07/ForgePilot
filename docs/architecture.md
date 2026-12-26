# ForgePilot Architecture & Security Model

ForgePilot is a multi-agent AI software engineering platform built on Next.js App Router, React, TypeScript, Neon PostgreSQL, Drizzle ORM, Better Auth, Google Gemini (`@google/genai`), an isolated Docker test sandbox, and approval-gated GitHub App workflows (Phases 1–6 and GitHub D1–D5).

## 1. End-to-End Platform & GitHub Workflow

```mermaid
flowchart TD
  U["Authenticated User (Better Auth Session)"] -->|"1. Connect GitHub (PKCE S256 + State HMAC)"| D1["D1: Encrypted OAuth Token Vault (AES-256-GCM)"]
  U -->|"2. Discover & Link Repo"| D2["D2: connected_repositories Ownership Link"]
  U -->|"3. Browse Tree & Auto-Select Files"| D3["D3: Safe UTF-8 Fetch + Pinned Commit SHA"]
  D3 -->|"4. Provenance Verify + Fencing"| RUN["POST /api/projects/:id/runs"]
  RUN --> COORD["CoordinatorAgent (Planner -> Architect -> Developer -> Reviewer -> Tester)"]
  COORD -->|"5. Persist Tasks, Code Review & Pending Patches"| DB[("Neon PostgreSQL")]
  U -->|"6. Human Patch Approval / Rejection"| PATCH["PATCH /api/patches/:patchId (Advisory + FOR UPDATE Locks)"]
  PATCH -->|"7. All Approved + Bundle Verified"| EXEC["POST /api/runs/:runId/execute (Isolated Docker Vitest Sandbox)"]
  PATCH -->|"8. Explicit confirmPublish: true"| D4["D4: Create forgepilot/run-{runId}, Blobs, Tree, Commit, Update Ref (force: false)"]
  D4 -->|"9. Explicit confirmCreatePr: true"| D5["D5: Non-Empty Diff Check, Duplicate Search & Open PR"]
```

### Stage-by-Stage State Handoff

1. **GitHub OAuth Connection (D1 — `src/server/github/auth-service.ts`)**:
   - Initiated at `GET /api/integrations/github/connect` with CSPRNG state, PKCE S256 `code_challenge`, and single-use HMAC-signed cookie (`forgepilot_gh_oauth`) paired with server-side state hash in `verification`.
   - Callback validates state, PKCE verifier, Better Auth user binding, and expiry (`10m` TTL), encrypting access/refresh tokens with AES-256-GCM (`src/server/security/token-vault.ts`, `userId` + token purpose in AAD).
2. **Repository Discovery & Project Linking (D2 — `src/server/github/repo-service.ts`)**:
   - Lists authorized user repos (`GET /api/integrations/github/repos`) and verifies permissions & default branch before storing project bindings (`POST /api/projects/[projectId]/repository`).
3. **Repository-Aware Context & Commit Provenance (D3 — `src/server/github/context-selector.ts`)**:
   - Browses recursive trees with fallback directory lookups when truncated (`GET /api/projects/[projectId]/github/tree`), inspects individual files (`GET /api/projects/[projectId]/github/file`), and auto-selects relevant source files (`POST /api/projects/[projectId]/github/context`).
   - Rejects symlinks (`mode 120000`), submodules (`mode 160000` / `type commit`), binary/non-UTF-8 files, traversal paths, excluded folders (`.git`, `node_modules`, `.next`, `.env*`, private keys), secret patterns, files `> 20 KB`, more than `10` files, or `> 100 KB` total.
   - `verifyPinnedRepositoryRunContext` checks active repository link ownership, branch existence, commit ancestry (`compareCommits` accepting only `ahead` or `identical` from `pinnedCommitSha` to branch head), file inclusion at `pinnedCommitSha`, and exact SHA-256 parity with any client-submitted `sourceFiles`.
4. **Five-Agent AI Orchestration (`src/server/agents/coordinator.ts`)**:
   - Delivers fenced `<untrusted_source_files>` (with XML closing-tag and attribute escaping via `fenceUntrustedSourceFiles`) to **all five agents**: Planner, Architect, Developer, Reviewer, and Tester.
   - Persists Developer unified diffs and Tester full-file normalized patches as `pending` rows in `generated_patches` alongside SHA-256 base/proposed digests.
5. **Human Approval Gate (`src/server/runs/engineering-service.ts`)**:
   - `PATCH /api/patches/[patchId]` uses `acquireRunPatchLocks` (`pg_advisory_xact_lock(hashtext(runId))` + ordered `FOR UPDATE` row locks) and optimistic timestamp concurrency (`updated_at::text`) so patches are validated, secret-scanned, and explicitly approved (`pending -> approved | rejected`) per individual patch.
6. **Isolated Docker Sandbox Execution (`src/server/execution/execution-service.ts`)**:
   - Evaluates complete bundle readiness (`evaluateBundleReadiness`), reconstructs files into disposable directories checked against symlinks and SHA-256 digests (`prepareDisposableWorkspace`), and executes strictly allowlisted commands inside a `--network=none`, `--read-only`, `--cap-drop=ALL`, non-root ARM64 Node 24 container with read-only dependency volume (`DOCKER_VITEST_DEPS_VOLUME`).
7. **Branch & Commit Publishing (D4 — `src/server/github/publish-service.ts`)**:
   - Requires explicit `confirmPublish: true`, locks the run, re-verifies every persisted patch's `approved` status and SHA-256 chain, checks `permissions.push`, verifies branch ancestry and checks for remote modifications on touched paths, creates `forgepilot/run-{runId}` from `pinnedBaseCommitSha`, writes blobs/tree/commit via Git Database REST API, and updates the ref with `force: false` under optimistic concurrency checks.
   - Checkpoints progress in `agent_messages` (`messageType: "github_publish"`) so partial-failure retries recover without creating duplicate commits or branches.
8. **Pull Request Creation (D5 — `src/server/github/pr-service.ts`)**:
   - Separate explicit gate requiring `confirmCreatePr: true` and a completed D4 `"published"` state.
   - Verifies non-empty comparison, checks GitHub for existing matching PRs (reusing `open`, rejecting duplicates for `merged` or `closed`), builds a secret-redacted PR body distinguishing real Docker `test_executions` from unexecuted tests, creates the PR (`no auto-merge`), and syncs `open | closed | merged` status via `?sync=true`.

## 2. Trust Boundaries & Guardrails

- **Client/Server Separation**: `token-vault.ts`, `auth-service.ts`, `client.ts`, `repo-service.ts`, `context-selector.ts`, `publish-service.ts`, and `pr-service.ts` all enforce `import "server-only";`. Verified by static AST/regex tests in `tests/unit/token-vault.test.ts`.
- **Untrusted Code Isolation**: Repository code never executes on the web server host and is always wrapped inside `<untrusted_source_files>` delimiters when passed to LLM prompts.
- **Zero Automatic External Writes**: AI generation, patch approval, branch publishing, and PR creation are strictly separated by explicit human confirmation APIs and UI controls.
- **Log & Error Redaction**: `src/lib/logger.ts` (`redactSensitiveString`) and custom domain error classes scrub GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`), `Bearer`/`Basic` authorization headers, and secret assignments before throwing or persisting.
