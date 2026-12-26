import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecret } from "@/server/security/token-vault";

interface VerificationRow {
  id: string;
  identifier: string;
  value: string;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

interface GitHubConnectionRow {
  id: string;
  userId: string;
  githubUserId: string;
  githubLogin: string;
  encryptedAccessToken: string | null;
  encryptedRefreshToken: string | null;
  accessTokenExpiresAt: Date | null;
  refreshTokenExpiresAt: Date | null;
  scopes: string;
  tokenKeyVersion: number;
  revokedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const { state, fakeDb, mockRecordAuditLog } = vi.hoisted(() => {
  const verificationRows: VerificationRow[] = [];
  const connectionRows: GitHubConnectionRow[] = [];
  const auditEvents: Array<Record<string, unknown>> = [];
  let lockPromise: Promise<void> = Promise.resolve();

  function extractStrings(node: unknown, seen = new Set<unknown>(), out: string[] = []): string[] {
    if (!node || typeof node !== "object" || seen.has(node)) {
      return out;
    }
    seen.add(node);
    const record = node as { value?: unknown; queryChunks?: unknown[] };
    if (typeof record.value === "string") {
      out.push(record.value);
    }
    if (Array.isArray(record.queryChunks)) {
      for (const chunk of record.queryChunks) {
        if (typeof chunk === "string") {
          out.push(chunk);
        } else {
          extractStrings(chunk, seen, out);
        }
      }
    }
    return out;
  }

  function resolveTableKind(table: unknown): "verification" | "github_connections" {
    const sym = table
      ? Object.getOwnPropertySymbols(table).find((s) => s.description === "drizzle:Name")
      : undefined;
    const name = sym ? (table as Record<symbol, string>)[sym] : "";
    if (name === "verification") {
      return "verification";
    }
    return "github_connections";
  }

  const db = {
    execute: vi.fn().mockResolvedValue({ rows: [] }),
    transaction: async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => {
      const prev = lockPromise;
      let release!: () => void;
      lockPromise = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      try {
        return await cb(db);
      } finally {
        release();
      }
    },
    select: () => ({
      from: (table: unknown) => {
        const tableName = resolveTableKind(table);
        return {
          where: (cond: unknown) => {
            const params = extractStrings(cond);
            return {
              limit: async () => {
                if (tableName !== "github_connections") {
                  return [];
                }
                if (params.some((p) => p.startsWith("gh-id-"))) {
                  const ghId = params.find((p) => p.startsWith("gh-id-"))!;
                  const activeOther = connectionRows.filter(
                    (r) =>
                      r.githubUserId === ghId && r.revokedAt === null && !params.includes(r.userId),
                  );
                  return activeOther.slice(0, 1);
                }
                const byUser = connectionRows.filter((r) => params.includes(r.userId));
                return byUser.slice(0, 1);
              },
            };
          },
        };
      },
    }),
    insert: (table: unknown) => {
      const tableName = resolveTableKind(table);
      return {
        values: (val: Record<string, unknown>) => {
          if (tableName === "verification") {
            const row: VerificationRow = {
              id: val.id as string,
              identifier: val.identifier as string,
              value: val.value as string,
              expiresAt: val.expiresAt as Date,
              createdAt: new Date(),
              updatedAt: new Date(),
            };
            verificationRows.push(row);
            return Promise.resolve([row]);
          }
          return {
            onConflictDoUpdate: (opts: { set: Record<string, unknown> }) => ({
              returning: async () => {
                const idx = connectionRows.findIndex((r) => r.userId === val.userId);
                if (idx >= 0) {
                  const updated: GitHubConnectionRow = {
                    ...connectionRows[idx]!,
                    ...(opts.set as Partial<GitHubConnectionRow>),
                  };
                  connectionRows[idx] = updated;
                  return [updated];
                }
                const inserted: GitHubConnectionRow = {
                  id: `conn-${connectionRows.length + 1}`,
                  userId: val.userId as string,
                  githubUserId: val.githubUserId as string,
                  githubLogin: val.githubLogin as string,
                  encryptedAccessToken: (val.encryptedAccessToken as string | null) ?? null,
                  encryptedRefreshToken: (val.encryptedRefreshToken as string | null) ?? null,
                  accessTokenExpiresAt: (val.accessTokenExpiresAt as Date | null) ?? null,
                  refreshTokenExpiresAt: (val.refreshTokenExpiresAt as Date | null) ?? null,
                  scopes: (val.scopes as string) ?? "",
                  tokenKeyVersion: (val.tokenKeyVersion as number) ?? 1,
                  revokedAt: (val.revokedAt as Date | null) ?? null,
                  createdAt: new Date(),
                  updatedAt: (val.updatedAt as Date) ?? new Date(),
                };
                connectionRows.push(inserted);
                return [inserted];
              },
            }),
          };
        },
      };
    },
    delete: (table: unknown) => {
      const tableName = resolveTableKind(table);
      return {
        where: (cond: unknown) => ({
          returning: async () => {
            if (tableName !== "verification") {
              return [];
            }
            const params = extractStrings(cond);
            const targetId = params.find((p) => p.startsWith("github_oauth:"));
            const idx = verificationRows.findIndex((r) => r.identifier === targetId);
            if (idx === -1) {
              return [];
            }
            const [removed] = verificationRows.splice(idx, 1);
            return removed ? [removed] : [];
          },
        }),
      };
    },
    update: (table: unknown) => {
      const tableName = resolveTableKind(table);
      return {
        set: (updates: Partial<GitHubConnectionRow>) => ({
          where: (cond: unknown) => {
            const params = extractStrings(cond);
            const targetIdx =
              tableName === "github_connections"
                ? connectionRows.findIndex(
                    (r) => params.includes(r.id) || params.includes(r.userId),
                  )
                : -1;
            const returning = async () => {
              if (targetIdx === -1) {
                return [];
              }
              connectionRows[targetIdx] = {
                ...connectionRows[targetIdx]!,
                ...updates,
              };
              return [connectionRows[targetIdx]!];
            };
            const promise = returning();
            return Object.assign(promise, { returning });
          },
        }),
      };
    },
  };

  return {
    state: { verificationRows, connectionRows, auditEvents },
    fakeDb: db,
    mockRecordAuditLog: vi.fn(async (_exec: unknown, input: Record<string, unknown>) => {
      auditEvents.push(input);
    }),
  };
});

vi.mock("@/server/db", () => ({
  getDb: () => fakeDb,
}));

vi.mock("@/server/audit", () => ({
  recordAuditLog: mockRecordAuditLog,
}));

import { getEnvironmentReadiness, getSanitizedGitHubConfigStatus } from "@/lib/env";
import {
  completeGitHubOAuthCallback,
  disconnectGitHubConnection,
  getSanitizedGitHubConnectionStatus,
  getValidGitHubAccessToken,
  GitHubAuthError,
  GitHubReauthRequiredError,
  initiateGitHubOAuth,
  validateSafeReturnPath,
} from "@/server/github/auth-service";

describe("Phase D1 GitHub App OAuth & Token Lifecycle Service", () => {
  const ORIGINAL_ENV = { ...process.env };
  const TEST_KEY = randomBytes(32).toString("base64");

  beforeEach(() => {
    vi.clearAllMocks();
    state.verificationRows.length = 0;
    state.connectionRows.length = 0;
    state.auditEvents.length = 0;

    process.env.APP_URL = "http://localhost:3000";
    process.env.BETTER_AUTH_URL = "http://localhost:3000";
    process.env.BETTER_AUTH_SECRET = "better-auth-test-secret-minimum-32-chars!!";
    process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
    process.env.GITHUB_APP_CLIENT_ID = "Iv1.testclientid123";
    process.env.GITHUB_APP_CLIENT_SECRET = "test-client-secret-value-xyz";
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("reports not_configured cleanly without breaking ForgePilot when GitHub credentials are missing", async () => {
    delete process.env.GITHUB_APP_CLIENT_ID;
    delete process.env.GITHUB_APP_CLIENT_SECRET;

    const status = getSanitizedGitHubConfigStatus();
    expect(status.status).toBe("not_configured");
    expect(status.configured).toBe(false);
    expect(status.missingKeys).toEqual(["GITHUB_APP_CLIENT_ID", "GITHUB_APP_CLIENT_SECRET"]);
    expect(JSON.stringify(status)).not.toContain(TEST_KEY);

    const readiness = getEnvironmentReadiness();
    const ghSubsystem = readiness.subsystems.find((s) => s.id === "github");
    expect(ghSubsystem?.configured).toBe(false);

    await expect(initiateGitHubOAuth({ userId: "user-1" })).rejects.toMatchObject({
      code: "GITHUB_NOT_CONFIGURED",
      statusCode: 503,
    });
  });

  it("blocks open redirects and issues PKCE S256 OAuth state bound to the initiating user", async () => {
    expect(validateSafeReturnPath("https://evil.com/phish")).toBe("/integrations");
    expect(validateSafeReturnPath("//evil.com/phish")).toBe("/integrations");
    expect(validateSafeReturnPath("/\\evil.com")).toBe("/integrations");
    expect(validateSafeReturnPath("/projects/123?tab=repo")).toBe("/projects/123?tab=repo");

    const initiated = await initiateGitHubOAuth({
      userId: "user-alice",
      returnTo: "https://evil.example/steal",
    });

    const authUrl = new URL(initiated.authorizeUrl);
    expect(authUrl.origin + authUrl.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(authUrl.searchParams.get("client_id")).toBe("Iv1.testclientid123");
    expect(authUrl.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/api/integrations/github/callback",
    );
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("scope")).toBe("offline_access");
    expect(state.verificationRows).toHaveLength(1);
    expect(state.verificationRows[0]?.value.startsWith("v1:1:")).toBe(true);
  });

  it("verifies PKCE code_verifier, encrypts tokens at rest, rejects callback replay & cross-user hijack", async () => {
    const t0 = new Date("2026-12-25T18:00:00.000Z");
    const initiated = await initiateGitHubOAuth({
      userId: "user-alice",
      returnTo: "/integrations",
      deps: { now: () => t0 },
    });

    const authUrl = new URL(initiated.authorizeUrl);
    const stateParam = authUrl.searchParams.get("state")!;
    const expectedChallenge = authUrl.searchParams.get("code_challenge")!;

    // 1. Cross-user attempt with Alice's state & cookie fails closed
    await expect(
      completeGitHubOAuthCallback({
        userId: "user-mallory",
        code: "oauth-code-1",
        state: stateParam,
        cookieToken: initiated.cookieValue,
        deps: { now: () => t0 },
      }),
    ).rejects.toMatchObject({
      code: "GITHUB_OAUTH_USER_MISMATCH",
      statusCode: 403,
    });
    // Single-use state remains untouched because Mallory failed HMAC cookie binding before consumption
    expect(state.verificationRows).toHaveLength(1);

    // 2. Valid Alice callback exchanges code + verifies S256 PKCE verifier
    const mockFetch = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const target = String(input);
      if (target === "https://github.com/login/oauth/access_token") {
        const body = JSON.parse(String(init?.body)) as Record<string, string>;
        const computedChallenge = createHash("sha256")
          .update(body.code_verifier!, "utf8")
          .digest("base64url");
        expect(computedChallenge).toBe(expectedChallenge);
        expect(body.client_secret).toBe("test-client-secret-value-xyz");

        return new Response(
          JSON.stringify({
            access_token: "ghu_initialAccessTokenSecret123456",
            refresh_token: "ghr_initialRefreshTokenSecret123456",
            expires_in: 28800,
            refresh_token_expires_in: 15811200,
            scope: "offline_access",
          }),
          { status: 200 },
        );
      }
      if (target === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 9001, login: "octo-alice" }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${target}`);
    }) as unknown as typeof fetch;

    const completed = await completeGitHubOAuthCallback({
      userId: "user-alice",
      code: "oauth-code-1",
      state: stateParam,
      cookieToken: initiated.cookieValue,
      deps: { fetchFn: mockFetch, now: () => t0 },
    });

    expect(completed.returnTo).toBe("/integrations");
    expect(completed.connection.connected).toBe(true);
    expect(completed.connection.githubLogin).toBe("octo-alice");
    expect(JSON.stringify(completed)).not.toContain("ghu_initialAccessTokenSecret123456");
    expect(JSON.stringify(completed)).not.toContain("ghr_initialRefreshTokenSecret123456");

    // Stored ciphertext decrypts only for user-alice + matching purpose
    const saved = state.connectionRows[0]!;
    expect(saved.encryptedAccessToken?.startsWith("v1:1:")).toBe(true);
    expect(
      decryptSecret({
        envelope: saved.encryptedAccessToken!,
        userId: "user-alice",
        purpose: "github_access_token",
      }),
    ).toBe("ghu_initialAccessTokenSecret123456");

    // 3. Callback replay with identical state/cookie fails closed
    await expect(
      completeGitHubOAuthCallback({
        userId: "user-alice",
        code: "oauth-code-1",
        state: stateParam,
        cookieToken: initiated.cookieValue,
        deps: { fetchFn: mockFetch, now: () => t0 },
      }),
    ).rejects.toMatchObject({
      code: "GITHUB_OAUTH_REPLAY_DETECTED",
      statusCode: 409,
    });

    const connectedAudit = state.auditEvents.find((e) => e.action === "github.connected");
    expect(connectedAudit).toBeDefined();
    expect(JSON.stringify(state.auditEvents)).not.toContain("ghu_");
    expect(JSON.stringify(state.auditEvents)).not.toContain("ghr_");
  });

  it("refreshes expiring tokens atomically, coalesces concurrent refreshes, and handles invalid refresh tokens", async () => {
    const t0 = new Date("2026-12-25T18:00:00.000Z");
    const init = await initiateGitHubOAuth({
      userId: "user-alice",
      deps: { now: () => t0 },
    });
    const stateParam = new URL(init.authorizeUrl).searchParams.get("state")!;

    let tokenRequestCount = 0;
    const oauthFetch = vi.fn(async (input: string | URL, initReq?: RequestInit) => {
      const target = String(input);
      if (target === "https://github.com/login/oauth/access_token") {
        const body = JSON.parse(String(initReq?.body)) as Record<string, string>;
        if (body.grant_type === "refresh_token") {
          tokenRequestCount += 1;
          expect(body.refresh_token).toBe("ghr_initialRefreshTokenSecret123456");
          return new Response(
            JSON.stringify({
              access_token: "ghu_rotatedAccessTokenSecret999999",
              refresh_token: "ghr_rotatedRefreshTokenSecret999999",
              expires_in: 28800,
              refresh_token_expires_in: 15811200,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            access_token: "ghu_initialAccessTokenSecret123456",
            refresh_token: "ghr_initialRefreshTokenSecret123456",
            expires_in: 600,
            refresh_token_expires_in: 15811200,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ id: 9001, login: "octo-alice" }), { status: 200 });
    }) as unknown as typeof fetch;

    await completeGitHubOAuthCallback({
      userId: "user-alice",
      code: "code-ok",
      state: stateParam,
      cookieToken: init.cookieValue,
      deps: { fetchFn: oauthFetch, now: () => t0 },
    });

    // Near expiration (only 60s left < 120s buffer): fire 3 concurrent token requests
    const tNearExpiry = new Date(t0.getTime() + 540 * 1000);
    const [tok1, tok2, tok3] = await Promise.all([
      getValidGitHubAccessToken({
        userId: "user-alice",
        deps: { fetchFn: oauthFetch, now: () => tNearExpiry },
      }),
      getValidGitHubAccessToken({
        userId: "user-alice",
        deps: { fetchFn: oauthFetch, now: () => tNearExpiry },
      }),
      getValidGitHubAccessToken({
        userId: "user-alice",
        deps: { fetchFn: oauthFetch, now: () => tNearExpiry },
      }),
    ]);

    expect(tok1).toBe("ghu_rotatedAccessTokenSecret999999");
    expect(tok2).toBe("ghu_rotatedAccessTokenSecret999999");
    expect(tok3).toBe("ghu_rotatedAccessTokenSecret999999");
    expect(tokenRequestCount).toBe(1);
    expect(state.auditEvents.some((e) => e.action === "github.token_refreshed")).toBe(true);

    // Transient 503 during refresh preserves encrypted refresh token for retry
    const transient503Fetch = vi.fn(async () => {
      return new Response("Service Unavailable", { status: 503 });
    }) as unknown as typeof fetch;

    const tTransient = new Date(tNearExpiry.getTime() + 28750 * 1000);
    await expect(
      getValidGitHubAccessToken({
        userId: "user-alice",
        deps: { fetchFn: transient503Fetch, now: () => tTransient },
      }),
    ).rejects.toMatchObject({
      code: "GITHUB_OAUTH_EXCHANGE_FAILED",
      statusCode: 502,
    });
    expect(state.connectionRows[0]?.encryptedRefreshToken).not.toBeNull();
    expect(state.connectionRows[0]?.revokedAt).toBeNull();

    // Force permanent refresh rejection on next attempt -> wipes ciphertext & requires reauth
    const tExpiredAgain = tTransient;
    const failRefreshFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          error: "bad_refresh_token",
          error_description: "The refresh token passed is invalid.",
        }),
        { status: 400 },
      );
    }) as unknown as typeof fetch;

    await expect(
      getValidGitHubAccessToken({
        userId: "user-alice",
        deps: { fetchFn: failRefreshFetch, now: () => tExpiredAgain },
      }),
    ).rejects.toBeInstanceOf(GitHubReauthRequiredError);

    expect(state.connectionRows[0]?.encryptedAccessToken).toBeNull();
    expect(state.connectionRows[0]?.encryptedRefreshToken).toBeNull();
    expect(state.connectionRows[0]?.revokedAt).not.toBeNull();
    const statusAfter = await getSanitizedGitHubConnectionStatus("user-alice", tExpiredAgain);
    expect(statusAfter.connected).toBe(false);
    expect(statusAfter.needsReauth).toBe(true);
  });

  it("revokes GitHub authorization and wipes encrypted token material on disconnect", async () => {
    const t0 = new Date("2026-12-25T18:00:00.000Z");
    const init = await initiateGitHubOAuth({
      userId: "user-alice",
      deps: { now: () => t0 },
    });
    const stateParam = new URL(init.authorizeUrl).searchParams.get("state")!;

    let revokeCalled = false;
    const mockFetch = vi.fn(async (input: string | URL, initReq?: RequestInit) => {
      const target = String(input);
      if (target === "https://github.com/login/oauth/access_token") {
        return new Response(
          JSON.stringify({
            access_token: "ghu_liveTokenToRevoke123456",
            refresh_token: "ghr_liveRefreshToClear123456",
            expires_in: 28800,
          }),
          { status: 200 },
        );
      }
      if (target === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 42, login: "octo-alice" }), { status: 200 });
      }
      if (target === "https://api.github.com/applications/Iv1.testclientid123/token") {
        expect(initReq?.method).toBe("DELETE");
        const body = JSON.parse(String(initReq?.body)) as { access_token?: string };
        expect(body.access_token).toBe("ghu_liveTokenToRevoke123456");
        revokeCalled = true;
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected URL: ${target}`);
    }) as unknown as typeof fetch;

    await completeGitHubOAuthCallback({
      userId: "user-alice",
      code: "code-revoke",
      state: stateParam,
      cookieToken: init.cookieValue,
      deps: { fetchFn: mockFetch, now: () => t0 },
    });

    const disconnected = await disconnectGitHubConnection({
      userId: "user-alice",
      deps: { fetchFn: mockFetch, now: () => t0 },
    });

    expect(revokeCalled).toBe(true);
    expect(disconnected.disconnected).toBe(true);
    expect(disconnected.status.connected).toBe(false);
    expect(state.connectionRows[0]?.encryptedAccessToken).toBeNull();
    expect(state.connectionRows[0]?.encryptedRefreshToken).toBeNull();
    expect(state.connectionRows[0]?.revokedAt).toEqual(t0);
    expect(state.auditEvents.some((e) => e.action === "github.disconnected")).toBe(true);

    // Reject expired OAuth state too
    const expiredInit = await initiateGitHubOAuth({
      userId: "user-bob",
      deps: { now: () => t0 },
    });
    const expiredState = new URL(expiredInit.authorizeUrl).searchParams.get("state")!;
    await expect(
      completeGitHubOAuthCallback({
        userId: "user-bob",
        code: "code-late",
        state: expiredState,
        cookieToken: expiredInit.cookieValue,
        deps: { fetchFn: mockFetch, now: () => new Date(t0.getTime() + 11 * 60 * 1000) },
      }),
    ).rejects.toBeInstanceOf(GitHubAuthError);
  });
});
