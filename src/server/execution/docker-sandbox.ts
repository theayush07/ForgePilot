import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { getDockerSandboxConfig } from "@/lib/env";

export const MAX_SANDBOX_OUTPUT_BYTES = 1024 * 1024; // 1 MB combined stdout + stderr cap
const IMAGE_REF_RE =
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?::[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}|@sha256:[a-f0-9]{64})$/;
const NON_ROOT_USER_RE = /^([1-9]\d{0,5})(?::([1-9]\d{0,5}))?$/;
const SAFE_VOLUME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}$/;

const TRUNCATION_NOTICE = "\n...[TRUNCATED: combined container output exceeded 1048576 bytes]";

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: {
    shell: false;
    stdio: ["ignore", "pipe", "pipe"];
    env: Record<string, string>;
  },
) => ChildProcess;

export class SandboxConfigurationError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(message: string, code = "SANDBOX_CONFIGURATION_ERROR", statusCode = 500) {
    super(message);
    this.name = "SandboxConfigurationError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface SandboxExecutionOptions {
  workspacePath: string;
  image?: string;
  nonRootUser?: string;
  commandArgs: ReadonlyArray<string>;
  vitestDepsVolume?: string;
  memoryMb?: number;
  cpus?: number;
  pidsLimit?: number;
  timeoutMs?: number;
  extraSafeEnv?: Record<string, string>;
  spawnFn?: SpawnLike;
  inspectImageAvailability?: boolean;
}

export interface SandboxExecutionResult {
  containerName: string;
  image: string;
  nonRootUser: string;
  args: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  combinedOutput: string;
  durationMs: number;
  timedOut: boolean;
  oomKilled: boolean;
  truncated: boolean;
  status: "passed" | "failed" | "timed_out" | "error";
  startedAt: Date;
  completedAt: Date;
  containerRemoved: boolean;
  processError: string | null;
}

/**
 * Validates that container image is well-formed, pinned by version tag or sha256 digest,
 * and never uses floating `:latest` or bare unpinned tags.
 */
export function validateSandboxImageRef(rawImage: string): string {
  const image = rawImage.trim();
  if (!image || !IMAGE_REF_RE.test(image)) {
    throw new SandboxConfigurationError(
      `Invalid container image reference "${rawImage}". Must use an explicit pinned version tag or @sha256 digest.`,
      "INVALID_SANDBOX_IMAGE",
      400,
    );
  }
  if (image.endsWith(":latest") || (!image.includes("@sha256:") && !image.includes(":"))) {
    throw new SandboxConfigurationError(
      `Floating or latest image tag "${image}" is forbidden; pin an explicit version or sha256 digest.`,
      "FLOATING_IMAGE_FORBIDDEN",
      400,
    );
  }
  return image;
}

/**
 * Ensures container always executes under explicit numeric non-root UID[:GID].
 */
export function validateNonRootUser(rawUser: string): string {
  const trimmed = rawUser.trim();
  const match = NON_ROOT_USER_RE.exec(trimmed);
  if (!match) {
    throw new SandboxConfigurationError(
      `Container user "${rawUser}" is invalid or resolves to root (UID 0). Specify explicit numeric non-root UID[:GID] such as "1000:1000".`,
      "ROOT_CONTAINER_USER_FORBIDDEN",
      500,
    );
  }
  return trimmed;
}

/**
 * Validates disposable workspace host path before bind-mounting into container.
 */
export async function validateWorkspaceMountPath(rawPath: string): Promise<string> {
  const trimmed = rawPath.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) {
    throw new SandboxConfigurationError(
      `Workspace path "${rawPath}" must be an absolute path.`,
      "INVALID_WORKSPACE_MOUNT",
      400,
    );
  }
  const normalized = path.resolve(trimmed);
  if (normalized === "/" || normalized === "/Users" || normalized === process.cwd()) {
    throw new SandboxConfigurationError(
      `Refusing to mount sensitive host directory "${normalized}" inside sandbox.`,
      "FORBIDDEN_HOST_MOUNT",
      500,
    );
  }
  const stat = await lstat(normalized);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new SandboxConfigurationError(
      `Workspace mount "${normalized}" must be a real non-symlink directory.`,
      "SYMLINK_WORKSPACE_MOUNT",
      422,
    );
  }
  return normalized;
}

function buildMinimalDockerHostEnv(): Record<string, string> {
  const safeHostEnv: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "TMPDIR"] as const) {
    const val = process.env[key];
    if (typeof val === "string" && val.length > 0) {
      safeHostEnv[key] = val;
    }
  }
  return safeHostEnv;
}

function buildContainerEnvFlags(extraSafeEnv?: Record<string, string>): string[] {
  const envMap = new Map<string, string>([
    ["NODE_ENV", "test"],
    ["CI", "true"],
    ["HOME", "/tmp"],
  ]);
  const ALLOWED_EXTRA_KEYS = new Set(["TZ", "FORCE_COLOR", "VITEST_MAX_WORKERS"]);
  if (extraSafeEnv) {
    for (const [key, val] of Object.entries(extraSafeEnv)) {
      if (!ALLOWED_EXTRA_KEYS.has(key)) {
        throw new SandboxConfigurationError(
          `Environment variable "${key}" is not allowed inside isolated sandbox containers.`,
          "DISALLOWED_SANDBOX_ENV",
          400,
        );
      }
      if (/[\r\n\0]/.test(val)) {
        throw new SandboxConfigurationError(
          `Invalid newline/NUL characters in sandbox environment variable "${key}".`,
          "INVALID_SANDBOX_ENV",
          400,
        );
      }
      envMap.set(key, val);
    }
  }

  const flags: string[] = [];
  for (const [key, val] of envMap.entries()) {
    flags.push("-e", `${key}=${val}`);
  }
  return flags;
}

export function buildDockerRunArgs(params: {
  containerName: string;
  workspacePath: string;
  image: string;
  nonRootUser: string;
  memoryMb: number;
  cpus: number;
  pidsLimit: number;
  commandArgs: ReadonlyArray<string>;
  vitestDepsVolume?: string;
  extraSafeEnv?: Record<string, string>;
}): string[] {
  if (params.commandArgs.length === 0) {
    throw new SandboxConfigurationError(
      "Container command arguments cannot be empty.",
      "EMPTY_CONTAINER_COMMAND",
      400,
    );
  }
  for (const arg of params.commandArgs) {
    if (/[\0\r\n]/.test(arg)) {
      throw new SandboxConfigurationError(
        "Container command arguments cannot contain NUL or newline bytes.",
        "INVALID_CONTAINER_COMMAND",
        400,
      );
    }
  }

  const args: string[] = [
    "run",
    "--name",
    params.containerName,
    "--init",
    "--network=none",
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    `--pids-limit=${params.pidsLimit}`,
    `--memory=${params.memoryMb}m`,
    `--memory-swap=${params.memoryMb}m`,
    `--cpus=${params.cpus}`,
    "--user",
    params.nonRootUser,
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777",
    "-v",
    `${params.workspacePath}:/workspace:rw`,
  ];

  if (params.vitestDepsVolume) {
    const trimmedVol = params.vitestDepsVolume.trim();
    if (!SAFE_VOLUME_NAME_RE.test(trimmedVol)) {
      throw new SandboxConfigurationError(
        `Invalid dependency volume name "${params.vitestDepsVolume}".`,
        "INVALID_DEPS_VOLUME",
        400,
      );
    }
    // Bind only the locked Linux `node_modules` subpath read-only at `/workspace/node_modules`
    // so both ESM and CommonJS resolution work natively from `/workspace` without NODE_PATH.
    args.push(
      "--mount",
      `type=volume,src=${trimmedVol},dst=/workspace/node_modules,volume-subpath=node_modules,readonly`,
    );
  }

  args.push(
    "-w",
    "/workspace",
    ...buildContainerEnvFlags(params.extraSafeEnv),
    params.image,
    ...params.commandArgs,
  );
  return args;
}

async function runQuickDockerCommand(
  args: readonly string[],
  spawnFn: SpawnLike,
  timeoutMs = 5000,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawnFn("docker", args, {
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildMinimalDockerHostEnv(),
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
      resolve({
        exitCode: null,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    }, timeoutMs);

    child.stdout?.on("data", (d: Buffer) => outChunks.push(Buffer.from(d)));
    child.stderr?.on("data", (d: Buffer) => errChunks.push(Buffer.from(d)));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exitCode: null, stdout: "", stderr: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });
  });
}

/**
 * Executes a validated command inside an isolated, network-disabled, read-only, non-root
 * Docker container anchored strictly to an ephemeral workspace directory.
 */
export async function runDockerSandbox(
  options: SandboxExecutionOptions,
): Promise<SandboxExecutionResult> {
  const defaults = getDockerSandboxConfig();
  const spawnFn: SpawnLike = options.spawnFn ?? (spawn as unknown as SpawnLike);

  const image = validateSandboxImageRef(options.image ?? defaults.image);
  const nonRootUser = validateNonRootUser(options.nonRootUser ?? defaults.nonRootUser);
  const workspacePath = await validateWorkspaceMountPath(options.workspacePath);

  const memoryMb = Math.min(Math.max(128, Math.floor(options.memoryMb ?? defaults.memoryMb)), 1024);
  const cpus = Math.min(Math.max(0.25, options.cpus ?? defaults.cpus), 2);
  const pidsLimit = Math.min(
    Math.max(16, Math.floor(options.pidsLimit ?? defaults.pidsLimit)),
    256,
  );
  const timeoutMs = Math.min(
    Math.max(1000, Math.floor(options.timeoutMs ?? defaults.timeoutMs)),
    180_000,
  );
  const vitestDepsVolume = options.vitestDepsVolume ?? defaults.vitestDepsVolume;

  if (options.inspectImageAvailability) {
    const inspectRes = await runQuickDockerCommand(["image", "inspect", image], spawnFn);
    if (inspectRes.exitCode !== 0) {
      throw new SandboxConfigurationError(
        `Configured Docker execution image "${image}" is not present locally and sandbox networking is disabled (${inspectRes.stderr.trim() || "image missing"}).`,
        "SANDBOX_IMAGE_NOT_AVAILABLE",
        503,
      );
    }
  }

  const containerName = `forgepilot-sandbox-${randomUUID()}`;
  const args = buildDockerRunArgs({
    containerName,
    workspacePath,
    image,
    nonRootUser,
    memoryMb,
    cpus,
    pidsLimit,
    commandArgs: options.commandArgs,
    vitestDepsVolume,
    extraSafeEnv: options.extraSafeEnv,
  });

  const startedAt = new Date();
  const startMs = Date.now();
  let timedOut = false;
  let oomKilled = false;
  let truncated = false;
  let totalCombinedBytes = 0;
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let processError: string | null = null;
  let containerRemoved = false;

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];

  const appendChunk = (target: Buffer[], chunk: Buffer) => {
    if (totalCombinedBytes >= MAX_SANDBOX_OUTPUT_BYTES) {
      truncated = true;
      return;
    }
    const remaining = MAX_SANDBOX_OUTPUT_BYTES - totalCombinedBytes;
    if (chunk.byteLength <= remaining) {
      target.push(chunk);
      totalCombinedBytes += chunk.byteLength;
    } else {
      target.push(chunk.subarray(0, remaining));
      totalCombinedBytes = MAX_SANDBOX_OUTPUT_BYTES;
      truncated = true;
    }
  };

  try {
    await new Promise<void>((resolve) => {
      const child = spawnFn("docker", args, {
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        env: buildMinimalDockerHostEnv(),
      });

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        resolve();
      };

      let forceKillTimer: NodeJS.Timeout | null = null;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore if already exited
        }
        forceKillTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore
          }
          finish();
        }, 2000);
      }, timeoutMs);

      child.stdout?.on("data", (data: Buffer | string) => {
        appendChunk(stdoutChunks, Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"));
      });
      child.stderr?.on("data", (data: Buffer | string) => {
        appendChunk(stderrChunks, Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"));
      });

      child.on("error", (err) => {
        processError = err.message;
        finish();
      });

      child.on("close", (code, sig) => {
        exitCode = code;
        signal = sig;
        finish();
      });
    });

    if (exitCode === 137 && !timedOut) {
      const inspectOom = await runQuickDockerCommand(
        ["inspect", "--format", "{{.State.OOMKilled}}", containerName],
        spawnFn,
        3000,
      );
      if (inspectOom.stdout.trim().toLowerCase() === "true") {
        oomKilled = true;
      }
    }
  } finally {
    const rmRes = await runQuickDockerCommand(["rm", "-f", containerName], spawnFn, 5000);
    containerRemoved = rmRes.exitCode === 0;
  }

  const completedAt = new Date();
  const durationMs = Math.max(1, Date.now() - startMs);

  const stdout = Buffer.concat(stdoutChunks).toString("utf8");
  let stderr = Buffer.concat(stderrChunks).toString("utf8");
  if (truncated) {
    stderr = `${stderr}${TRUNCATION_NOTICE}`;
  }
  const combinedOutput = [stdout, stderr].filter(Boolean).join(stdout && stderr ? "\n" : "");

  let status: SandboxExecutionResult["status"];
  if (timedOut) {
    status = "timed_out";
  } else if (processError !== null || oomKilled || exitCode === null || exitCode >= 125) {
    status = "error";
  } else if (exitCode === 0) {
    status = "passed";
  } else {
    status = "failed";
  }

  return {
    containerName,
    image,
    nonRootUser,
    args,
    exitCode,
    signal,
    stdout,
    stderr,
    combinedOutput,
    durationMs,
    timedOut,
    oomKilled,
    truncated,
    status,
    startedAt,
    completedAt,
    containerRemoved,
    processError,
  };
}
