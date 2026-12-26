import { EventEmitter } from "node:events";
import { access, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateNormalizedUnifiedDiff } from "@/lib/diff-utils";
import {
  getAllowedExecutionCommand,
  parseTestRunnerOutput,
} from "@/server/execution/command-allowlist";
import {
  buildDockerRunArgs,
  MAX_SANDBOX_OUTPUT_BYTES,
  runDockerSandbox,
  SandboxConfigurationError,
  type SpawnLike,
  validateNonRootUser,
  validateSandboxImageRef,
} from "@/server/execution/docker-sandbox";
import {
  prepareDisposableWorkspace,
  sha256Hex,
  WorkspaceValidationError,
} from "@/server/execution/workspace-manager";

function createFakeChildProcess(behavior: {
  onRun?: (
    args: readonly string[],
    env: Record<string, string>,
    emit: {
      stdout: PassThrough;
      stderr: PassThrough;
      close: (code: number | null, signal?: NodeJS.Signals | null) => void;
      error: (err: Error) => void;
    },
  ) => void;
}) {
  const calls: Array<{ cmd: string; args: readonly string[]; env: Record<string, string> }> = [];
  const spawnFn: SpawnLike = (cmd, args, options) => {
    calls.push({ cmd, args, env: options.env });
    const emitter = new EventEmitter() as ReturnType<SpawnLike>;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    emitter.stdout = stdout;
    emitter.stderr = stderr;

    let killedSig: NodeJS.Signals | undefined;
    emitter.kill = vi.fn((sig?: NodeJS.Signals | number) => {
      killedSig = typeof sig === "string" ? sig : "SIGTERM";
      if (args[0] === "run") {
        queueMicrotask(() => {
          stdout.end();
          stderr.end();
          emitter.emit("close", null, killedSig ?? "SIGTERM");
        });
      }
      return true;
    }) as unknown as typeof emitter.kill;

    if (args[0] === "rm") {
      queueMicrotask(() => {
        stdout.write(`${args[2] ?? "container"}\n`);
        stdout.end();
        stderr.end();
        emitter.emit("close", 0, null);
      });
      return emitter;
    }

    if (args[0] === "image" && args[1] === "inspect") {
      queueMicrotask(() => {
        stdout.write("[]\n");
        stdout.end();
        stderr.end();
        emitter.emit("close", 0, null);
      });
      return emitter;
    }

    if (behavior.onRun) {
      queueMicrotask(() =>
        behavior.onRun!(args, options.env, {
          stdout,
          stderr,
          close: (code, signal = null) => {
            stdout.end();
            stderr.end();
            emitter.emit("close", code, signal);
          },
          error: (err) => {
            stdout.end();
            stderr.end();
            emitter.emit("error", err);
          },
        }),
      );
    }

    return emitter;
  };

  return { spawnFn, calls };
}

describe("Phase 6 isolated workspace manager & hardened Docker sandbox", () => {
  const tempPathsToClean: string[] = [];

  afterEach(async () => {
    for (const p of tempPathsToClean.splice(0, tempPathsToClean.length)) {
      await rm(p, { recursive: true, force: true });
    }
  });

  it("prepares isolated workspace, verifies base and final SHA-256 digests, and cleans up completely", async () => {
    const origCode = "export const add = (a: number, b: number) => a - b;\n";
    const updatedCode = "export const add = (a: number, b: number) => a + b;\n";
    const testCode =
      "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { add } from './math.ts';\ntest('adds', () => assert.equal(add(1, 2), 3));\n";
    const revisedTestCode = `${testCode}test('adds negative zero', () => assert.equal(Object.is(add(-0, 0), 0), true));\n`;

    const devDiff = generateNormalizedUnifiedDiff({
      filePath: "src/math.ts",
      operation: "update",
      originalContent: origCode,
      proposedContent: updatedCode,
    });
    const devTestDiff = generateNormalizedUnifiedDiff({
      filePath: "src/math.test.ts",
      operation: "create",
      originalContent: null,
      proposedContent: testCode,
    });
    const testerTestDiff = generateNormalizedUnifiedDiff({
      filePath: "src/math.test.ts",
      operation: "update",
      originalContent: testCode,
      proposedContent: revisedTestCode,
    });

    const workspace = await prepareDisposableWorkspace({
      sourceFiles: [
        {
          path: "src/math.ts",
          content: origCode,
          expectedBaseSha256: sha256Hex(origCode),
        },
      ],
      patches: [
        {
          id: "dev-1",
          filePath: "src/math.ts",
          operation: "update",
          unifiedDiff: devDiff,
          expectedBaseSha256: sha256Hex(origCode),
          expectedProposedSha256: sha256Hex(updatedCode),
        },
        {
          id: "dev-2",
          filePath: "src/math.test.ts",
          operation: "create",
          unifiedDiff: devTestDiff,
        },
        {
          id: "tester-3",
          filePath: "src/math.test.ts",
          operation: "update",
          unifiedDiff: testerTestDiff,
          expectedBaseSha256: sha256Hex(testCode),
          expectedProposedSha256: sha256Hex(revisedTestCode),
        },
      ],
    });

    try {
      expect(workspace.manifest.fileCount).toBe(2);
      expect(workspace.manifest.appliedPatchCount).toBe(3);
      expect(workspace.manifest.baseHashes["src/math.ts"]).toBe(sha256Hex(origCode));
      expect(workspace.manifest.finalHashes["src/math.ts"]).toBe(sha256Hex(updatedCode));
      expect(workspace.manifest.finalHashes["src/math.test.ts"]).toBe(sha256Hex(revisedTestCode));
      expect(workspace.manifest.bundleDigest).toMatch(/^[a-f0-9]{64}$/);

      const diskImpl = await readFile(path.join(workspace.workspacePath, "src/math.ts"), "utf8");
      const diskTest = await readFile(
        path.join(workspace.workspacePath, "src/math.test.ts"),
        "utf8",
      );
      expect(diskImpl).toBe(updatedCode);
      expect(diskTest).toBe(revisedTestCode);
    } finally {
      await workspace.cleanup();
    }

    await expect(access(workspace.workspacePath)).rejects.toThrow();
  });

  it("rejects malicious paths, secrets, stale snapshots, mismatched patches, binary files, and symlinks", async () => {
    const forbiddenPaths = [
      "../escape.ts",
      "/etc/passwd",
      ".env",
      ".env.local",
      ".git/HEAD",
      "node_modules/pkg/index.js",
      ".next/server.js",
      "dist/index.js",
      "coverage/lcov.info",
      ".npmrc",
      ".ssh/id_rsa",
      "id_ed25519",
      "secrets.json",
      "var/run/docker.sock",
    ];

    for (const badPath of forbiddenPaths) {
      await expect(
        prepareDisposableWorkspace({
          sourceFiles: [{ path: badPath, content: "export const x = 1;\n" }],
          patches: [],
        }),
      ).rejects.toBeInstanceOf(WorkspaceValidationError);
    }

    // Secret exclusion
    await expect(
      prepareDisposableWorkspace({
        sourceFiles: [
          {
            path: "src/config.ts",
            content: "export const key = 'AIzaSyFakeSecretValue1234567890abcd';\n",
          },
        ],
        patches: [],
      }),
    ).rejects.toMatchObject({ code: "SECRET_DETECTED_IN_WORKSPACE" });

    // Binary content exclusion
    await expect(
      prepareDisposableWorkspace({
        sourceFiles: [{ path: "src/bin.ts", content: "abc\u0000def" }],
        patches: [],
      }),
    ).rejects.toMatchObject({ code: "BINARY_FILE_REJECTED" });

    // Stale source hash mismatch
    await expect(
      prepareDisposableWorkspace({
        sourceFiles: [
          {
            path: "src/a.ts",
            content: "export const a = 1;\n",
            expectedBaseSha256: "0".repeat(64),
          },
        ],
        patches: [],
      }),
    ).rejects.toMatchObject({ code: "STALE_SOURCE_SNAPSHOT" });

    // Mismatched unified diff
    await expect(
      prepareDisposableWorkspace({
        sourceFiles: [{ path: "src/a.ts", content: "export const a = 1;\n" }],
        patches: [
          {
            id: "bad-diff",
            filePath: "src/a.ts",
            operation: "update",
            unifiedDiff:
              "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-export const a = 999;\n+export const a = 2;\n",
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "STALE_OR_MALFORMED_PATCH" });

    // Symbolic link mount rejection
    const parent = await mkdtemp(path.join(os.tmpdir(), "fp-sym-parent-"));
    tempPathsToClean.push(parent);
    const realDir = path.join(parent, "real");
    const symDir = path.join(parent, "link");
    await mkdir(realDir, { recursive: true });
    await writeFile(path.join(realDir, "a.ts"), "export const a = 1;\n");
    await symlink(realDir, symDir);

    await expect(
      runDockerSandbox({
        workspacePath: symDir,
        commandArgs: ["node", "--version"],
      }),
    ).rejects.toMatchObject({ code: "SYMLINK_WORKSPACE_MOUNT" });
  });

  it("enforces strict Docker security flags, non-root execution, resource limits, and env isolation", async () => {
    const cleanDir = await mkdtemp(path.join(os.tmpdir(), "fp-ws-valid-"));
    tempPathsToClean.push(cleanDir);

    expect(() => validateSandboxImageRef("node:latest")).toThrow(SandboxConfigurationError);
    expect(() => validateSandboxImageRef("node")).toThrow(SandboxConfigurationError);
    expect(() => validateNonRootUser("0:0")).toThrow(SandboxConfigurationError);
    expect(() => validateNonRootUser("root")).toThrow(SandboxConfigurationError);
    expect(() => validateNonRootUser("1000:0")).toThrow(SandboxConfigurationError);

    const args = buildDockerRunArgs({
      containerName: "forgepilot-sandbox-test-uuid",
      workspacePath: cleanDir,
      image: "node@sha256:d113b57989a96e3d0815c7ac54fd3f86d3e65abfb60bba336fd39f9a7db1a31c",
      nonRootUser: "1000:1000",
      memoryMb: 512,
      cpus: 1,
      pidsLimit: 128,
      commandArgs: ["node", "--test", "src/a.test.ts"],
    });

    expect(args).toContain("--init");
    expect(args).toContain("--network=none");
    expect(args).toContain("--read-only");
    expect(args).toContain("--cap-drop=ALL");
    expect(args).toContain("--security-opt=no-new-privileges:true");
    expect(args).toContain("--pids-limit=128");
    expect(args).toContain("--memory=512m");
    expect(args).toContain("--memory-swap=512m");
    expect(args).toContain("--cpus=1");
    expect(args).toContain("--user");
    expect(args).toContain("1000:1000");
    expect(args).toContain(`${cleanDir}:/workspace:rw`);
    expect(args).not.toContain("--privileged");
    expect(args.join(" ")).not.toContain("docker.sock");
    expect(args.join(" ")).not.toContain("GEMINI_API_KEY");
    expect(args.join(" ")).not.toContain("DATABASE_URL");
    expect(args).toContain("NODE_ENV=test");
    expect(args).toContain("CI=true");
    expect(args).toContain("HOME=/tmp");

    const vitestMountArgs = buildDockerRunArgs({
      containerName: "forgepilot-sandbox-vitest-mount",
      workspacePath: cleanDir,
      image: "node@sha256:d113b57989a96e3d0815c7ac54fd3f86d3e65abfb60bba336fd39f9a7db1a31c",
      nonRootUser: "1000:1000",
      memoryMb: 512,
      cpus: 1,
      pidsLimit: 128,
      vitestDepsVolume: "forgepilot-vitest-deps-arm64-node24",
      commandArgs: getAllowedExecutionCommand("vitest_run").buildContainerArgs(["src/a.test.ts"]),
    });
    expect(vitestMountArgs).toContain("--mount");
    expect(vitestMountArgs).toContain(
      "type=volume,src=forgepilot-vitest-deps-arm64-node24,dst=/workspace/node_modules,volume-subpath=node_modules,readonly",
    );
    expect(vitestMountArgs).toContain("/workspace/node_modules/vitest/vitest.mjs");
    expect(vitestMountArgs).toContain("--outputFile=/dev/stdout");
    expect(vitestMountArgs).toContain("--no-cache");
    expect(vitestMountArgs).toContain("--no-fsModuleCache");
    // Mount order: `/workspace:rw` must precede read-only `/workspace/node_modules` subpath overlay
    const wsMountIdx = vitestMountArgs.indexOf(`${cleanDir}:/workspace:rw`);
    const depsMountIdx = vitestMountArgs.indexOf(
      "type=volume,src=forgepilot-vitest-deps-arm64-node24,dst=/workspace/node_modules,volume-subpath=node_modules,readonly",
    );
    expect(wsMountIdx).toBeGreaterThan(-1);
    expect(depsMountIdx).toBeGreaterThan(wsMountIdx);
    expect(vitestMountArgs.join(" ")).not.toContain("NODE_PATH");

    for (const badVolume of ["bad,dst=/etc", "vol/subpath", "bad space"]) {
      expect(() =>
        buildDockerRunArgs({
          containerName: "c-bad-vol",
          workspacePath: cleanDir,
          image: "node@sha256:d113b57989a96e3d0815c7ac54fd3f86d3e65abfb60bba336fd39f9a7db1a31c",
          nonRootUser: "1000:1000",
          memoryMb: 512,
          cpus: 1,
          pidsLimit: 128,
          vitestDepsVolume: badVolume,
          commandArgs: ["node", "--version"],
        }),
      ).toThrowError(SandboxConfigurationError);
    }

    expect(() =>
      buildDockerRunArgs({
        containerName: "c1",
        workspacePath: cleanDir,
        image: "node:24.11.1-alpine3.21",
        nonRootUser: "1000:1000",
        memoryMb: 512,
        cpus: 1,
        pidsLimit: 128,
        commandArgs: ["node", "--version"],
        extraSafeEnv: { GEMINI_API_KEY: "secret" },
      }),
    ).toThrow(SandboxConfigurationError);
  });

  it("handles clean exit, non-zero exit, >1MB output truncation, timeout, OOM, daemon errors, and container cleanup", async () => {
    const cleanDir = await mkdtemp(path.join(os.tmpdir(), "fp-ws-run-"));
    tempPathsToClean.push(cleanDir);
    process.env.GEMINI_API_KEY = "AIzaShouldNeverReachSpawnEnv12345";

    // 1. Clean exit + host env exclusion verified
    const okFake = createFakeChildProcess({
      onRun: (_args, _env, emit) => {
        emit.stdout.write("# pass 3\n# fail 0\n");
        emit.close(0, null);
      },
    });
    const okRes = await runDockerSandbox({
      workspacePath: cleanDir,
      commandArgs: ["node", "--test", "src/math.test.ts"],
      spawnFn: okFake.spawnFn,
    });
    expect(okRes.status).toBe("passed");
    expect(okRes.exitCode).toBe(0);
    expect(okRes.containerRemoved).toBe(true);
    expect(okFake.calls[0]?.env.GEMINI_API_KEY).toBeUndefined();
    expect(okFake.calls.some((c) => c.args[0] === "rm" && c.args[1] === "-f")).toBe(true);

    // 2. Non-zero test failure exit
    const failFake = createFakeChildProcess({
      onRun: (_args, _env, emit) => {
        emit.stdout.write("not ok 1 - fails negative zero\n# pass 0\n# fail 1\n");
        emit.close(1, null);
      },
    });
    const failRes = await runDockerSandbox({
      workspacePath: cleanDir,
      commandArgs: ["node", "--test", "src/math.test.ts"],
      spawnFn: failFake.spawnFn,
    });
    expect(failRes.status).toBe("failed");
    expect(failRes.exitCode).toBe(1);
    expect(failRes.containerRemoved).toBe(true);

    // 3. >1MB output truncation
    const bigFake = createFakeChildProcess({
      onRun: (_args, _env, emit) => {
        const chunk = Buffer.alloc(600 * 1024, "A");
        emit.stdout.write(chunk);
        emit.stderr.write(chunk);
        emit.close(0, null);
      },
    });
    const bigRes = await runDockerSandbox({
      workspacePath: cleanDir,
      commandArgs: ["node", "--version"],
      spawnFn: bigFake.spawnFn,
    });
    expect(bigRes.truncated).toBe(true);
    expect(Buffer.byteLength(bigRes.stdout, "utf8")).toBeLessThanOrEqual(MAX_SANDBOX_OUTPUT_BYTES);
    expect(bigRes.stderr).toContain("TRUNCATED");
    expect(bigRes.containerRemoved).toBe(true);

    // 4. Timeout triggers SIGTERM + container removal
    const timeoutFake = createFakeChildProcess({
      onRun: () => {
        // intentionally stall until timeout kills child
      },
    });
    const timeoutRes = await runDockerSandbox({
      workspacePath: cleanDir,
      commandArgs: ["node", "-e", "setTimeout(()=>{}, 60000)"],
      timeoutMs: 1000,
      spawnFn: timeoutFake.spawnFn,
    });
    expect(timeoutRes.timedOut).toBe(true);
    expect(timeoutRes.status).toBe("timed_out");
    expect(timeoutRes.containerRemoved).toBe(true);

    // 5. OOM termination check on exitCode 137 + inspect
    const oomFake = createFakeChildProcess({
      onRun: (args, _env, emit) => {
        if (args[0] === "inspect") {
          emit.stdout.write("true\n");
          emit.close(0, null);
        } else {
          emit.close(137, "SIGKILL");
        }
      },
    });
    const oomRes = await runDockerSandbox({
      workspacePath: cleanDir,
      commandArgs: ["node", "oom.js"],
      spawnFn: oomFake.spawnFn,
    });
    expect(oomRes.oomKilled).toBe(true);
    expect(oomRes.status).toBe("error");
    expect(oomRes.containerRemoved).toBe(true);

    // 6. Docker process error event
    const errFake = createFakeChildProcess({
      onRun: (_args, _env, emit) => {
        emit.error(new Error("spawn docker ENOENT"));
      },
    });
    const errRes = await runDockerSandbox({
      workspacePath: cleanDir,
      commandArgs: ["node", "--version"],
      spawnFn: errFake.spawnFn,
    });
    expect(errRes.status).toBe("error");
    expect(errRes.processError).toContain("ENOENT");
    expect(errRes.containerRemoved).toBe(true);

    // 7. Command allowlist rejects non-test or traversal paths & parser parses accurately
    expect(() =>
      getAllowedExecutionCommand("node_test").buildContainerArgs(["../evil.test.ts"]),
    ).toThrow();
    expect(() =>
      getAllowedExecutionCommand("vitest_run").buildContainerArgs(["src/app.ts"]),
    ).toThrow();
    expect(
      parseTestRunnerOutput(
        "vitest_run",
        JSON.stringify({
          numPassedTests: 4,
          numFailedTests: 1,
          numPendingTests: 0,
          testResults: [{ assertionResults: [{ status: "failed", fullName: "handles -0" }] }],
        }),
      ),
    ).toEqual({
      passedCount: 4,
      failedCount: 1,
      skippedCount: 0,
      failingSpecs: ["handles -0"],
      reliablyParsed: true,
    });

    // Handles preceding test console `{...}` and trailing Vitest 5 `/dev/stdout` banner
    const realisticStdout =
      'debug output { "ignored": true }\n' +
      JSON.stringify({
        numTotalTestSuites: 1,
        numPassedTestSuites: 1,
        numFailedTestSuites: 0,
        numPendingTestSuites: 0,
        numTotalTests: 2,
        numPassedTests: 2,
        numFailedTests: 0,
        numPendingTests: 0,
        testResults: [],
      }) +
      "JSON report written to /dev/stdout\n";
    expect(parseTestRunnerOutput("vitest_run", realisticStdout)).toEqual({
      passedCount: 2,
      failedCount: 0,
      skippedCount: 0,
      failingSpecs: [],
      reliablyParsed: true,
    });
  });

  it("wires runDockerSandbox + vitest_run cleanly with read-only /workspace/node_modules mount and zero NODE_PATH dependency", async () => {
    const cleanDir = await mkdtemp(path.join(os.tmpdir(), "fp-ws-vitest-"));
    tempPathsToClean.push(cleanDir);

    const fake = createFakeChildProcess({
      onRun: (_args, _env, emit) => {
        emit.stdout.write(
          JSON.stringify({
            numTotalTestSuites: 1,
            numPassedTestSuites: 1,
            numFailedTestSuites: 0,
            numPendingTestSuites: 0,
            numTotalTests: 1,
            numPassedTests: 1,
            numFailedTests: 0,
            numPendingTests: 0,
            testResults: [],
          }) + "JSON report written to /dev/stdout\n",
        );
        emit.close(0, null);
      },
    });

    const commandArgs = getAllowedExecutionCommand("vitest_run").buildContainerArgs([
      "src/synthetic.test.ts",
    ]);
    const res = await runDockerSandbox({
      workspacePath: cleanDir,
      vitestDepsVolume: "forgepilot-vitest-deps-arm64-node24",
      commandArgs,
      inspectImageAvailability: false,
      spawnFn: fake.spawnFn,
    });

    expect(res.status).toBe("passed");
    expect(res.exitCode).toBe(0);
    expect(res.containerRemoved).toBe(true);
    expect(res.args).toContain(
      "type=volume,src=forgepilot-vitest-deps-arm64-node24,dst=/workspace/node_modules,volume-subpath=node_modules,readonly",
    );
    expect(res.args).toContain("/workspace/node_modules/vitest/vitest.mjs");
    expect(parseTestRunnerOutput("vitest_run", res.stdout)).toEqual({
      passedCount: 1,
      failedCount: 0,
      skippedCount: 0,
      failingSpecs: [],
      reliablyParsed: true,
    });
  });
});
