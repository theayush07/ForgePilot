import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactSensitiveString } from "@/lib/logger";
import {
  buildTokenVaultAad,
  decryptSecret,
  encryptSecret,
  isValidTokenEncryptionKey,
  parseTokenEncryptionKey,
  TokenVaultError,
} from "@/server/security/token-vault";

describe("AES-256-GCM Token Vault & GitHub Token Redaction", () => {
  const ORIGINAL_ENV = { ...process.env };
  const HEX_KEY = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
  const ALT_HEX_KEY = "f0e1d2c3b4a5968778695a4b3c2d1e0ff0e1d2c3b4a5968778695a4b3c2d1e0f";
  const BASE64_KEY = randomBytes(32).toString("base64");

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.restoreAllMocks();
  });

  it("accepts 64-character hex and strict 32-byte base64 keys and fails closed on invalid keys", () => {
    expect(parseTokenEncryptionKey(HEX_KEY).byteLength).toBe(32);
    expect(parseTokenEncryptionKey(BASE64_KEY).byteLength).toBe(32);
    expect(isValidTokenEncryptionKey(HEX_KEY)).toBe(true);
    expect(isValidTokenEncryptionKey(BASE64_KEY)).toBe(true);

    expect(() => parseTokenEncryptionKey("")).toThrow(TokenVaultError);
    expect(() => parseTokenEncryptionKey("   ")).toThrow(TokenVaultError);
    expect(() => parseTokenEncryptionKey("abcd")).toThrow(TokenVaultError);
    expect(() => parseTokenEncryptionKey("not-valid-base64!@#$%^&*()_+-=1234567890")).toThrow(
      TokenVaultError,
    );
    expect(isValidTokenEncryptionKey(undefined)).toBe(false);
    expect(isValidTokenEncryptionKey(Buffer.from("too-short").toString("base64"))).toBe(false);

    delete process.env.TOKEN_ENCRYPTION_KEY;
    expect(() =>
      encryptSecret({
        plaintext: "ghu_exampleSecretToken1234567890",
        userId: "user-1",
        purpose: "github_access_token",
      }),
    ).toThrow(/Missing required TOKEN_ENCRYPTION_KEY/);
  });

  it("encrypts with random 12-byte IVs and decrypts cleanly only with matching key, user, and purpose", () => {
    process.env.TOKEN_ENCRYPTION_KEY = BASE64_KEY;
    const token = "ghu_testAccessToken9876543210abcdef";

    const envelope1 = encryptSecret({
      plaintext: token,
      userId: "user-alice",
      purpose: "github_access_token",
    });
    const envelope2 = encryptSecret({
      plaintext: token,
      userId: "user-alice",
      purpose: "github_access_token",
    });

    expect(envelope1).not.toBe(envelope2);
    expect(envelope1.startsWith("v1:1:")).toBe(true);
    expect(envelope1).not.toContain(token);

    const decrypted = decryptSecret({
      envelope: envelope1,
      userId: "user-alice",
      purpose: "github_access_token",
    });
    expect(decrypted).toBe(token);
    expect(buildTokenVaultAad("user-alice", "github_access_token")).toBe(
      "forgepilot:v1:user-alice:github_access_token",
    );
  });

  it("rejects wrong keys, IV tampering, authTag tampering, ciphertext tampering, AAD mismatch, and malformed envelopes", () => {
    const valid = encryptSecret({
      plaintext: "ghr_refreshSecretValue1234567890",
      userId: "user-alice",
      purpose: "github_refresh_token",
      keyOverride: HEX_KEY,
    });

    const parts = valid.split(":");
    expect(parts).toHaveLength(5);

    // 1. Wrong key
    expect(() =>
      decryptSecret({
        envelope: valid,
        userId: "user-alice",
        purpose: "github_refresh_token",
        keyOverride: ALT_HEX_KEY,
      }),
    ).toThrow(TokenVaultError);

    // 2. Wrong user AAD (cross-user access blocked)
    expect(() =>
      decryptSecret({
        envelope: valid,
        userId: "user-mallory",
        purpose: "github_refresh_token",
        keyOverride: HEX_KEY,
      }),
    ).toThrow(TokenVaultError);

    // 3. Wrong purpose AAD
    expect(() =>
      decryptSecret({
        envelope: valid,
        userId: "user-alice",
        purpose: "github_access_token",
        keyOverride: HEX_KEY,
      }),
    ).toThrow(TokenVaultError);

    // 4. IV tampering (flip 1 byte)
    const tamperedIv = Buffer.from(parts[2]!, "base64url");
    tamperedIv[0] = tamperedIv[0]! ^ 0xff;
    expect(() =>
      decryptSecret({
        envelope: [parts[0], parts[1], tamperedIv.toString("base64url"), parts[3], parts[4]].join(
          ":",
        ),
        userId: "user-alice",
        purpose: "github_refresh_token",
        keyOverride: HEX_KEY,
      }),
    ).toThrow(TokenVaultError);

    // 5. AuthTag tampering
    const tamperedTag = Buffer.from(parts[3]!, "base64url");
    tamperedTag[0] = tamperedTag[0]! ^ 0xff;
    expect(() =>
      decryptSecret({
        envelope: [parts[0], parts[1], parts[2], tamperedTag.toString("base64url"), parts[4]].join(
          ":",
        ),
        userId: "user-alice",
        purpose: "github_refresh_token",
        keyOverride: HEX_KEY,
      }),
    ).toThrow(TokenVaultError);

    // 6. Ciphertext tampering
    const tamperedCipher = Buffer.from(parts[4]!, "base64url");
    tamperedCipher[0] = tamperedCipher[0]! ^ 0xff;
    expect(() =>
      decryptSecret({
        envelope: [
          parts[0],
          parts[1],
          parts[2],
          parts[3],
          tamperedCipher.toString("base64url"),
        ].join(":"),
        userId: "user-alice",
        purpose: "github_refresh_token",
        keyOverride: HEX_KEY,
      }),
    ).toThrow(TokenVaultError);

    // 7. Malformed envelopes
    for (const badEnvelope of [
      "",
      "v1:1:abc",
      "v2:1:aaaaaaaaaaaaaaaa:aaaaaaaaaaaaaaaaaaaaaa:AAAA",
      "v1:1:short_iv:short_tag:AAAA",
      "v1:1:not!valid!chars:aaaaaaaaaaaaaaaaaaaaaa:AAAA",
    ]) {
      expect(() =>
        decryptSecret({
          envelope: badEnvelope,
          userId: "user-alice",
          purpose: "github_refresh_token",
          keyOverride: HEX_KEY,
        }),
      ).toThrow(TokenVaultError);
    }
  });

  it("redacts ghp/gho/ghu/ghs/ghr/github_pat tokens in strings, nested metadata, and Error messages", async () => {
    const sampleTokens = [
      "ghp_1234567890abcdef1234567890",
      "gho_1234567890abcdef1234567890",
      "ghu_1234567890abcdef1234567890",
      "ghs_1234567890abcdef1234567890",
      "ghr_1234567890abcdef1234567890",
      "github_pat_11ABCDEFG0123456789_xyz987654321",
    ];

    for (const token of sampleTokens) {
      expect(redactSensitiveString(`Failed with ${token}`)).toBe(
        "Failed with [REDACTED_GITHUB_TOKEN]",
      );
    }
    expect(redactSensitiveString("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload")).toBe(
      "Authorization: [REDACTED_AUTH_HEADER]",
    );
    expect(redactSensitiveString("Authorization: Basic YWRtaW46c3VwZXJzZWNyZXQ=")).toBe(
      "Authorization: [REDACTED_AUTH_HEADER]",
    );
    expect(redactSensitiveString("client_secret=super-secret-value&grant_type=refresh_token")).toBe(
      "client_secret=[REDACTED]&grant_type=refresh_token",
    );

    vi.resetModules();
    process.env.LOG_LEVEL = "debug";
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const { createLogger } = await import("@/lib/logger");
    const logger = createLogger("test.redaction");

    logger.info(`Token leaked in msg ${sampleTokens[2]}`, {
      nested: {
        array: [`inline ${sampleTokens[4]}`],
        error: new Error(`Boom with ${sampleTokens[5]}`),
        encryptedAccessToken: "v1:1:secret-cipher",
        codeVerifier: "plain-verifier",
      },
    });

    expect(infoSpy).toHaveBeenCalledTimes(1);
    const serialized = infoSpy.mock.calls[0]?.[0] as string;
    for (const token of sampleTokens) {
      expect(serialized).not.toContain(token);
    }
    expect(serialized).not.toContain("plain-verifier");
    expect(serialized).not.toContain("v1:1:secret-cipher");
    expect(serialized).toContain("[REDACTED_GITHUB_TOKEN]");
    expect(serialized).toContain("[REDACTED]");
  });

  it("enforces explicit server-only markers and keeps all client components free of server-only token/env imports", () => {
    const serverOnlyModules = [
      "src/server/security/token-vault.ts",
      "src/server/github/auth-service.ts",
      "src/server/github/client.ts",
      "src/server/github/repo-service.ts",
      "src/server/github/context-selector.ts",
      "src/server/github/publish-service.ts",
      "src/server/github/pr-service.ts",
    ];
    for (const relPath of serverOnlyModules) {
      const src = readFileSync(path.resolve(relPath), "utf8");
      expect(src, relPath).toMatch(/^import "server-only";/m);
    }

    const tsFiles: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          tsFiles.push(full);
        }
      }
    };
    walk(path.resolve("src"));

    const clientFiles = tsFiles.filter((filePath) =>
      /^["']use client["'];/.test(readFileSync(filePath, "utf8").trimStart()),
    );
    expect(clientFiles.length).toBeGreaterThan(0);

    for (const clientFile of clientFiles) {
      const content = readFileSync(clientFile, "utf8");
      expect(content).not.toMatch(/@\/server\/security\/token-vault/);
      expect(content).not.toMatch(/@\/server\/github\/auth-service/);
      expect(content).not.toMatch(/@\/server\/github\/publish-service/);
      expect(content).not.toMatch(/@\/server\/github\/pr-service/);
      expect(content).not.toMatch(/@\/lib\/env/);
    }
  });
});
