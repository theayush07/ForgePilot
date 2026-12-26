# Standalone Docker Execution Worker Contract

> **Scope & Status:** This contract specifies the deployment topology, authentication protocol, HTTP/JSON request-response schema, container hardening flags, and failure/cleanup semantics for running ForgePilot's isolated Docker test sandbox (`src/server/execution/`) as a standalone worker service when the Next.js web tier runs on serverless hosting without a local Docker daemon.

---

## 1. Architecture & Responsibility Split

ForgePilot separates untrusted AI-generated code verification from the web application tier:

```text
[Next.js Web / API Tier]                     [Dedicated Docker Execution Worker]
  POST /api/runs/[runId]/execute               POST /v1/execute (HTTPS + HMAC / mTLS)
  - Requires authenticated Better Auth         - Re-validates request signature & timestamp
    session & run/project ownership            - Validates commandId allowlist & workspace bounds
  - Acquires run advisory locks                - Materializes verified workspace files on tmp/ephemeral dir
  - Evaluates bundle readiness & SHA-256       - Spawns hardened container (`docker run --network=none ...`)
    chain across approved patches              - Parses structured Vitest JSON / Node TAP output
  - Persists queued/running execution row      - Captures bounded logs (max 1 MiB) & timing/OOM signals
  - Dispatches signed bundle payload ---------> - Force-removes container & deletes temp workspace in `finally`
  - Persists verified `test_executions`  <----- - Returns signed/verified telemetry response
    & audit trail in Neon PostgreSQL
```

### Trust Boundaries

1. **Approval & Database Authority Stays in the Web/DB Tier:** The Docker Execution Worker NEVER decides patch approval, NEVER queries GitHub directly, and NEVER receives Neon DB credentials (`DATABASE_URL`, `TOKEN_ENCRYPTION_KEY`, `GITHUB_APP_CLIENT_SECRET`, or `GEMINI_API_KEY`).
2. **Untrusted Execution Isolation:** Approved generated files are written exclusively inside a disposable host directory mounted at `/workspace:rw`, with dependencies mounted read-only from `DOCKER_VITEST_DEPS_VOLUME`.
3. **Host Independence:** Standard serverless platforms (e.g. Vercel Functions) cannot run a Docker daemon; deploying this worker on a dedicated container host (Fly Machine, AWS ECS/EC2, GCP Cloud Run / GCE, or self-hosted Linux/macOS ARM64 VM) removes local daemon coupling from the web tier.

---

## 2. Environment Variables

Configure only the worker-relevant keys on the worker runtime (never expose unrelated application secrets to the worker):

| Variable                    | Required   | Default / Bounds                                                               | Purpose                                                                            |
| --------------------------- | ---------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `DOCKER_WORKER_URL`         | Web tier   | `https://...` (HTTPS required in production)                                   | Internal base URL of the dedicated Docker Execution Worker (`POST /v1/execute`).   |
| `DOCKER_WORKER_AUTH_SECRET` | Both tiers | High-entropy secret (`>= 16` chars, recommended 32+ random bytes)              | Shared secret for HMAC-SHA256 request authentication between Web Tier and Worker.  |
| `DOCKER_SANDBOX_IMAGE`      | Worker     | `node@sha256:d113b57989a96e3d0815c7ac54fd3f86d3e65abfb60bba336fd39f9a7db1a31c` | Immutable pinned Node 24 image digest (`:latest` and unpinned tags rejected).      |
| `DOCKER_VITEST_DEPS_VOLUME` | Worker     | e.g. `forgepilot-vitest-deps-arm64-node24`                                     | Pre-provisioned read-only `node_modules` dependency volume matching host CPU arch. |
| `DOCKER_SANDBOX_USER`       | Worker     | `1000:1000` (must satisfy `^([1-9]\d{0,5})(?::([1-9]\d{0,5}))?$`)              | Non-root UID:GID inside the sandbox container.                                     |
| `DOCKER_SANDBOX_MEMORY_MB`  | Worker     | `512` (min `128`, hard max `1024`)                                             | `--memory` and `--memory-swap` equal cap in MiB.                                   |
| `DOCKER_SANDBOX_CPUS`       | Worker     | `1` (min `0.25`, hard max `2`)                                                 | `--cpus` CPU quota ceiling.                                                        |
| `DOCKER_SANDBOX_PIDS_LIMIT` | Worker     | `128` (min `16`, hard max `256`)                                               | `--pids-limit` fork-bomb mitigation.                                               |
| `DOCKER_SANDBOX_TIMEOUT_MS` | Worker     | `120000` (min `1000`, hard max `180000`)                                       | Wall-clock container execution timeout before kill & `docker rm -f`.               |

---

## 3. Transport & Request Authentication (`Web Tier -> Worker`)

All worker calls MUST travel over TLS (`https://` in production) and authenticate every request with both transport security (private VPC / mTLS recommended) and an HMAC-SHA256 signature header:

- `X-ForgePilot-Timestamp`: ISO-8601 UTC timestamp string. Worker rejects requests older than `60` seconds or further than `30` seconds in the future.
- `X-ForgePilot-Idempotency-Key`: The pre-allocated `executionId` UUID from `test_executions`.
- `X-ForgePilot-Signature`: `sha256=<hex>`, computed as:
  ```text
  HMAC_SHA256(DOCKER_WORKER_AUTH_SECRET, `${timestamp}.${rawJsonBody}`)
  ```
  Verify using constant-time comparison (`crypto.timingSafeEqual`). Unauthenticated or expired-timestamp requests MUST return `401 Unauthorized`.

---

## 4. Worker Endpoints & Schemas

### `GET /v1/health`

Reports worker daemon liveness without accepting or executing user code:

```json
{
  "status": "ok",
  "dockerDaemonReachable": true,
  "sandboxImage": "node@sha256:d113b57989a96e3d0815c7ac54fd3f86d3e65abfb60bba336fd39f9a7db1a31c",
  "vitestDepsVolumePresent": true,
  "architecture": "arm64",
  "activeExecutions": 0
}
```

### `POST /v1/execute`

#### Request Body (validated with strict schema; reject unknown fields)

```json
{
  "executionId": "uuid",
  "runId": "uuid",
  "commandId": "vitest_run",
  "testFiles": ["src/discount.test.ts"],
  "workspaceFiles": [
    {
      "path": "src/discount.ts",
      "content": "...",
      "sha256": "64-hex-chars"
    },
    {
      "path": "src/discount.test.ts",
      "content": "...",
      "sha256": "64-hex-chars"
    }
  ],
  "limits": {
    "memoryMb": 512,
    "cpus": 1,
    "pidsLimit": 128,
    "timeoutMs": 120000
  }
}
```

Worker validation requirements before touching disk or Docker:

1. Re-verify `commandId` is in the strict allowlist (`vitest_run` or `node_test` from `src/server/execution/command-allowlist.ts`).
2. Re-verify every `workspaceFiles[*].path` and `testFiles[*]` passes `validateSafeRepoRelativePath()` (no `..`, no symlinks, no absolute paths, no `.env`/secret filenames, and `testFiles` match `\.(?:test|spec)\.[cm]?[jt]sx?$`).
3. Re-compute SHA-256 of each file `content` and verify it matches `workspaceFiles[*].sha256`.
4. Clamp `limits` strictly below worker server hard caps (`1024 MiB`, `2 CPUs`, `256 PIDs`, `180000 ms`).

#### Response Body (`200 OK` when sandbox lifecycle completes, including test failures/timeouts)

```json
{
  "executionId": "uuid",
  "status": "passed | failed | timed_out | error",
  "exitCode": 0,
  "signal": null,
  "durationMs": 1420,
  "timedOut": false,
  "oomKilled": false,
  "truncated": false,
  "containerRemoved": true,
  "passedCount": 9,
  "failedCount": 0,
  "skippedCount": 0,
  "failingSpecs": [],
  "reliablyParsed": true,
  "combinedOutput": "... (capped at 1048576 bytes) ...",
  "processError": null
}
```

- `status = "passed"` is valid ONLY when `exitCode === 0`, `timedOut === false`, `oomKilled === false`, and structured output parsed reliably (`reliablyParsed === true`) with `failedCount === 0`.
- HTTP `4xx`/`5xx` error responses MUST never echo secrets or host filesystem paths.

---

## 5. Mandatory Container Hardening Flags

Every container started by the worker MUST match `buildDockerRunArgs()` (`src/server/execution/docker-sandbox.ts`):

```text
docker run \
  --name <containerName> \
  --init \
  --network=none \
  --read-only \
  --cap-drop=ALL \
  --security-opt=no-new-privileges:true \
  --pids-limit=<pidsLimit> \
  --memory=<memoryMb>m \
  --memory-swap=<memoryMb>m \
  --cpus=<cpus> \
  --user <nonRootUser> \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777 \
  -v <disposableWorkspacePath>:/workspace:rw \
  --mount type=volume,src=<DOCKER_VITEST_DEPS_VOLUME>,dst=/workspace/node_modules,volume-subpath=node_modules,readonly \
  -w /workspace \
  <pinnedImageDigest> \
  <allowlistedCommandArgs>
```

---

## 6. Idempotency, Failure Handling & Cleanup

1. **Idempotent Execution Key (`executionId`):** While an `executionId` is actively running, duplicate `POST /v1/execute` calls return `409 Conflict` (`EXECUTION_ALREADY_ACTIVE`) rather than spawning a second container. Recently finished `executionId` results may be safely cached for retry recovery or fail closed cleanly so the Web Tier reconciles the Neon `test_executions` row as `error`.
2. **Guaranteed Container & Workspace Teardown:** In a `finally` block (including on timeout, OOM kill, spawn failure, or client disconnect), the worker MUST run `docker rm -f <containerName>` and recursively delete the temporary host workspace directory, setting `containerRemoved: true | false` accurately in telemetry.
3. **Output Cap & Redaction:** Combined `stdout + stderr` MUST be bounded to `1048576` bytes (`MAX_SANDBOX_OUTPUT_BYTES`) with an explicit truncation notice, and passed through secret redaction before returning to the web tier.
