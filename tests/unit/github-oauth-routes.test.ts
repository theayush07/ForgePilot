import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubAuthError } from "@/server/github/auth-service";

const {
  mockRequireApiSession,
  mockInitiateGitHubOAuth,
  mockCompleteGitHubOAuthCallback,
  mockGetSanitizedGitHubConnectionStatus,
  mockDisconnectGitHubConnection,
  mockCheckUserRateLimit,
  mockCookies,
} = vi.hoisted(() => ({
  mockRequireApiSession: vi.fn(),
  mockInitiateGitHubOAuth: vi.fn(),
  mockCompleteGitHubOAuthCallback: vi.fn(),
  mockGetSanitizedGitHubConnectionStatus: vi.fn(),
  mockDisconnectGitHubConnection: vi.fn(),
  mockCheckUserRateLimit: vi.fn(),
  mockCookies: vi.fn(),
}));

vi.mock("next/headers", () => ({
  cookies: mockCookies,
}));

vi.mock("@/server/auth/session", () => ({
  requireApiSession: mockRequireApiSession,
}));

vi.mock("@/server/security/rate-limiter", () => ({
  checkUserRateLimit: mockCheckUserRateLimit,
}));

vi.mock("@/server/audit", () => ({
  extractRequestAuditContext: vi.fn(() => ({ ipAddress: "127.0.0.1", userAgent: "vitest" })),
}));

vi.mock("@/server/github/auth-service", async () => {
  const actual = await vi.importActual<typeof import("@/server/github/auth-service")>(
    "@/server/github/auth-service",
  );
  return {
    ...actual,
    initiateGitHubOAuth: mockInitiateGitHubOAuth,
    completeGitHubOAuthCallback: mockCompleteGitHubOAuthCallback,
    getSanitizedGitHubConnectionStatus: mockGetSanitizedGitHubConnectionStatus,
    disconnectGitHubConnection: mockDisconnectGitHubConnection,
  };
});

import { GET as CALLBACK_ROUTE } from "@/app/api/integrations/github/callback/route";
import { GET as CONNECT_ROUTE } from "@/app/api/integrations/github/connect/route";
import { DELETE as DISCONNECT_ROUTE } from "@/app/api/integrations/github/route";
import { GET as STATUS_ROUTE } from "@/app/api/integrations/github/status/route";

describe("Phase D1 GitHub OAuth API Routes", () => {
  const ORIGINAL_ENV = { ...process.env };
  const TEST_KEY = randomBytes(32).toString("base64");

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.APP_URL = "http://localhost:3000";
    process.env.BETTER_AUTH_URL = "http://localhost:3000";
    process.env.BETTER_AUTH_SECRET = "better-auth-test-secret-minimum-32-chars!!";
    process.env.TOKEN_ENCRYPTION_KEY = TEST_KEY;
    process.env.GITHUB_APP_CLIENT_ID = "Iv1.testclientid123";
    process.env.GITHUB_APP_CLIENT_SECRET = "test-client-secret-value-xyz";

    mockRequireApiSession.mockResolvedValue({
      session: { user: { id: "user-alice", email: "alice@example.com", name: "Alice" } },
      errorResponse: null,
    });
    mockCheckUserRateLimit.mockReturnValue({
      allowed: true,
      limit: 10,
      remaining: 9,
      resetAt: new Date("2026-12-25T19:00:00.000Z"),
      retryAfterSeconds: 0,
    });
    mockCookies.mockResolvedValue({
      get: vi.fn().mockReturnValue({ value: "signed-cookie-value" }),
    });
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("enforces Better Auth session on all GitHub OAuth endpoints (401)", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: null,
      errorResponse: NextResponse.json({ error: "Authentication required" }, { status: 401 }),
    });

    const connectRes = await CONNECT_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/connect"),
    );
    const callbackRes = await CALLBACK_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/callback?code=c&state=s"),
    );
    const statusRes = await STATUS_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/status"),
    );
    const deleteRes = await DISCONNECT_ROUTE(
      new Request("http://localhost:3000/api/integrations/github", { method: "DELETE" }),
    );

    expect(connectRes.status).toBe(401);
    expect(callbackRes.status).toBe(401);
    expect(statusRes.status).toBe(401);
    expect(deleteRes.status).toBe(401);
  });

  it("returns sanitized status and non-secret unconfigured state without leaking secrets", async () => {
    delete process.env.GITHUB_APP_CLIENT_ID;
    delete process.env.GITHUB_APP_CLIENT_SECRET;

    mockGetSanitizedGitHubConnectionStatus.mockResolvedValueOnce({
      connected: false,
      githubUserId: null,
      githubLogin: null,
      scopes: [],
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      accessTokenExpired: false,
      needsReauth: false,
      revokedAt: null,
      updatedAt: null,
    });

    const statusRes = await STATUS_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/status"),
    );
    expect(statusRes.status).toBe(200);
    const json = await statusRes.json();
    expect(json.configuration.status).toBe("not_configured");
    expect(json.configuration.missingKeys).toEqual([
      "GITHUB_APP_CLIENT_ID",
      "GITHUB_APP_CLIENT_SECRET",
    ]);
    const serialized = JSON.stringify(json);
    expect(serialized).not.toContain(TEST_KEY);
    expect(serialized).not.toContain("clientSecret");
    expect(serialized).not.toContain("encryptedAccessToken");
    expect(serialized).not.toContain("encryptedRefreshToken");
    expect(serialized).not.toContain("ghu_");
    expect(serialized).not.toContain("ghr_");

    mockInitiateGitHubOAuth.mockRejectedValueOnce(
      new GitHubAuthError("GITHUB_NOT_CONFIGURED", "Not configured", 503),
    );
    const connectRes = await CONNECT_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/connect"),
    );
    expect(connectRes.status).toBe(503);
  });

  it("redirects with HttpOnly OAuth cookie on connect and completes/clears cookie on callback", async () => {
    mockInitiateGitHubOAuth.mockResolvedValueOnce({
      authorizeUrl: "https://github.com/login/oauth/authorize?client_id=Iv1.test&state=abc",
      cookieName: "forgepilot_gh_oauth",
      cookieValue: "signed-cookie-value",
      maxAgeSeconds: 600,
      secureCookie: false,
    });

    const connectRes = await CONNECT_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/connect?returnTo=/integrations"),
    );
    expect(connectRes.status).toBe(302);
    expect(connectRes.headers.get("location")).toContain(
      "https://github.com/login/oauth/authorize",
    );
    expect(connectRes.headers.get("set-cookie")).toContain(
      "forgepilot_gh_oauth=signed-cookie-value",
    );
    expect(connectRes.headers.get("set-cookie")).toContain("HttpOnly");

    mockCompleteGitHubOAuthCallback.mockResolvedValueOnce({
      returnTo: "/integrations",
      connection: {
        connected: true,
        githubUserId: "9001",
        githubLogin: "octo-alice",
        scopes: ["offline_access"],
        accessTokenExpiresAt: "2026-12-26T02:00:00.000Z",
        refreshTokenExpiresAt: "2027-06-25T18:00:00.000Z",
        accessTokenExpired: false,
        needsReauth: false,
        revokedAt: null,
        updatedAt: "2026-12-25T18:00:00.000Z",
      },
    });

    const callbackRes = await CALLBACK_ROUTE(
      new Request(
        "http://localhost:3000/api/integrations/github/callback?code=code-1&state=valid-state",
      ),
    );
    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get("location")).toBe(
      "http://localhost:3000/integrations?github=connected",
    );
    expect(callbackRes.headers.get("set-cookie")).toContain("forgepilot_gh_oauth=;");
  });

  it("handles disconnect revocation without exposing tokens", async () => {
    mockDisconnectGitHubConnection.mockResolvedValueOnce({
      disconnected: true,
      alreadyDisconnected: false,
      status: {
        connected: false,
        githubUserId: "9001",
        githubLogin: "octo-alice",
        scopes: [],
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
        accessTokenExpired: false,
        needsReauth: true,
        revokedAt: "2026-12-25T18:05:00.000Z",
        updatedAt: "2026-12-25T18:05:00.000Z",
      },
    });

    const deleteRes = await DISCONNECT_ROUTE(
      new Request("http://localhost:3000/api/integrations/github", { method: "DELETE" }),
    );
    expect(deleteRes.status).toBe(200);
    const body = await deleteRes.json();
    expect(body.disconnected).toBe(true);
    expect(body.connection.connected).toBe(false);
    expect(body.connection.revokedAt).toBe("2026-12-25T18:05:00.000Z");
    expect(JSON.stringify(body)).not.toContain("test-client-secret-value-xyz");
  });
});
