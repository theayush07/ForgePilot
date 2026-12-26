import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubApiError } from "@/server/github/client";
import { GitHubRepoServiceError } from "@/server/github/repo-service";

const {
  mockRequireApiSession,
  mockCheckUserRateLimit,
  mockDiscoverUserGitHubRepositories,
  mockListUserConnectedRepositories,
  mockGetProjectConnectedRepository,
  mockLinkProjectGitHubRepository,
  mockUnlinkProjectGitHubRepository,
  mockListProjectGitHubBranches,
} = vi.hoisted(() => ({
  mockRequireApiSession: vi.fn(),
  mockCheckUserRateLimit: vi.fn(),
  mockDiscoverUserGitHubRepositories: vi.fn(),
  mockListUserConnectedRepositories: vi.fn(),
  mockGetProjectConnectedRepository: vi.fn(),
  mockLinkProjectGitHubRepository: vi.fn(),
  mockUnlinkProjectGitHubRepository: vi.fn(),
  mockListProjectGitHubBranches: vi.fn(),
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

vi.mock("@/server/github/repo-service", async () => {
  const actual = await vi.importActual<typeof import("@/server/github/repo-service")>(
    "@/server/github/repo-service",
  );
  return {
    ...actual,
    discoverUserGitHubRepositories: mockDiscoverUserGitHubRepositories,
    listUserConnectedRepositories: mockListUserConnectedRepositories,
    getProjectConnectedRepository: mockGetProjectConnectedRepository,
    linkProjectGitHubRepository: mockLinkProjectGitHubRepository,
    unlinkProjectGitHubRepository: mockUnlinkProjectGitHubRepository,
    listProjectGitHubBranches: mockListProjectGitHubBranches,
  };
});

import { GET as DISCOVER_REPOS_ROUTE } from "@/app/api/integrations/github/repos/route";
import { GET as BRANCHES_ROUTE } from "@/app/api/projects/[projectId]/github/branches/route";
import {
  DELETE as UNLINK_REPO_ROUTE,
  GET as GET_LINKED_REPO_ROUTE,
  POST as LINK_REPO_ROUTE,
} from "@/app/api/projects/[projectId]/repository/route";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

describe("Phase D2 GitHub Repository & Branch API Routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireApiSession.mockResolvedValue({
      session: { user: { id: "user-alice", name: "Alice", email: "alice@example.com" } },
      errorResponse: null,
    });
    mockCheckUserRateLimit.mockReturnValue({
      allowed: true,
      limit: 10,
      remaining: 9,
      resetAt: new Date("2026-12-26T11:00:00.000Z"),
      retryAfterSeconds: 0,
    });
  });

  it("enforces session authentication across all D2 discovery and linking endpoints", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: null,
      errorResponse: NextResponse.json({ error: "Authentication required" }, { status: 401 }),
    });

    expect(
      (
        await DISCOVER_REPOS_ROUTE(
          new Request("http://localhost:3000/api/integrations/github/repos"),
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await GET_LINKED_REPO_ROUTE(
          new Request(`http://localhost:3000/api/projects/${PROJECT_ID}/repository`),
          { params: Promise.resolve({ projectId: PROJECT_ID }) },
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await LINK_REPO_ROUTE(
          new Request(`http://localhost:3000/api/projects/${PROJECT_ID}/repository`, {
            method: "POST",
            body: JSON.stringify({ fullName: "acme/app" }),
          }),
          { params: Promise.resolve({ projectId: PROJECT_ID }) },
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await UNLINK_REPO_ROUTE(
          new Request(`http://localhost:3000/api/projects/${PROJECT_ID}/repository`, {
            method: "DELETE",
          }),
          { params: Promise.resolve({ projectId: PROJECT_ID }) },
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await BRANCHES_ROUTE(
          new Request(`http://localhost:3000/api/projects/${PROJECT_ID}/github/branches`),
          { params: Promise.resolve({ projectId: PROJECT_ID }) },
        )
      ).status,
    ).toBe(401);
  });

  it("lists discovered repositories and propagates GitHub rate-limit Retry-After cleanly", async () => {
    mockDiscoverUserGitHubRepositories.mockResolvedValueOnce({
      repositories: [
        {
          externalRepoId: "1001",
          owner: "acme",
          name: "app",
          fullName: "acme/app",
          defaultBranch: "main",
          isPrivate: true,
          description: null,
          htmlUrl: "https://github.com/acme/app",
          permissions: { readContents: true, pullRequests: true },
          updatedAt: "2026-12-26T00:00:00.000Z",
        },
      ],
      pagination: { page: 1, perPage: 20, hasNextPage: false, nextPage: null },
      rateLimit: { limit: 5000, remaining: 4990, resetAt: null },
    });
    mockListUserConnectedRepositories.mockResolvedValueOnce([]);

    const okRes = await DISCOVER_REPOS_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/repos?page=1&perPage=20&q=app"),
    );
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.repositories).toHaveLength(1);
    expect(JSON.stringify(okJson)).not.toContain("encryptedToken");

    mockDiscoverUserGitHubRepositories.mockRejectedValueOnce(
      new GitHubApiError({
        code: "GITHUB_RATE_LIMITED",
        message: "GitHub rate limit exceeded",
        statusCode: 429,
        retryAfterSeconds: 45,
        rateLimitRemaining: 0,
      }),
    );
    mockListUserConnectedRepositories.mockResolvedValueOnce([]);

    const rlRes = await DISCOVER_REPOS_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/repos"),
    );
    expect(rlRes.status).toBe(429);
    expect(rlRes.headers.get("retry-after")).toBe("45");
  });

  it("validates UUIDs and Zod repository payloads and returns branches cleanly", async () => {
    const badIdRes = await LINK_REPO_ROUTE(
      new Request("http://localhost:3000/api/projects/not-a-uuid/repository", {
        method: "POST",
        body: JSON.stringify({ fullName: "acme/app" }),
      }),
      { params: Promise.resolve({ projectId: "not-a-uuid" }) },
    );
    expect(badIdRes.status).toBe(400);

    const badPayloadRes = await LINK_REPO_ROUTE(
      new Request(`http://localhost:3000/api/projects/${PROJECT_ID}/repository`, {
        method: "POST",
        body: JSON.stringify({ fullName: "../bad/repo" }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_ID }) },
    );
    expect(badPayloadRes.status).toBe(400);

    mockLinkProjectGitHubRepository.mockResolvedValueOnce({
      id: "conn-1",
      projectId: PROJECT_ID,
      provider: "github",
      externalRepoId: "1001",
      owner: "acme",
      name: "app",
      fullName: "acme/app",
      defaultBranch: "main",
      isPrivate: true,
      permissions: { readContents: true, pullRequests: true },
      lastSyncedAt: "2026-12-26T10:00:00.000Z",
      createdAt: "2026-12-26T10:00:00.000Z",
      updatedAt: "2026-12-26T10:00:00.000Z",
    });

    const linkRes = await LINK_REPO_ROUTE(
      new Request(`http://localhost:3000/api/projects/${PROJECT_ID}/repository`, {
        method: "POST",
        body: JSON.stringify({ fullName: "acme/app", defaultBranch: "main" }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_ID }) },
    );
    expect(linkRes.status).toBe(200);
    const linkJson = await linkRes.json();
    expect(linkJson.repository.fullName).toBe("acme/app");
    expect(JSON.stringify(linkJson)).not.toContain("encryptedToken");

    mockListProjectGitHubBranches.mockRejectedValueOnce(
      new GitHubRepoServiceError("PROJECT_NOT_FOUND", "Project not found.", 404),
    );
    const notFoundBranchRes = await BRANCHES_ROUTE(
      new Request(`http://localhost:3000/api/projects/${PROJECT_ID}/github/branches`),
      { params: Promise.resolve({ projectId: PROJECT_ID }) },
    );
    expect(notFoundBranchRes.status).toBe(404);
  });

  it("awaits async rate limits and returns 503 when Redis is unavailable vs 429 on quota exceeded", async () => {
    mockCheckUserRateLimit.mockResolvedValueOnce({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetAt: new Date("2026-12-26T11:01:00.000Z"),
      retryAfterSeconds: 60,
      provider: "unavailable",
      unavailable: true,
    });

    const unavailableRes = await DISCOVER_REPOS_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/repos"),
    );
    expect(unavailableRes.status).toBe(503);
    expect(await unavailableRes.json()).toMatchObject({ code: "RATE_LIMITER_UNAVAILABLE" });
    expect(mockDiscoverUserGitHubRepositories).not.toHaveBeenCalled();

    mockCheckUserRateLimit.mockResolvedValueOnce({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetAt: new Date("2026-12-26T11:00:30.000Z"),
      retryAfterSeconds: 30,
      provider: "redis",
    });

    const throttledRes = await DISCOVER_REPOS_ROUTE(
      new Request("http://localhost:3000/api/integrations/github/repos"),
    );
    expect(throttledRes.status).toBe(429);
    expect(await throttledRes.json()).toMatchObject({ code: "RATE_LIMIT_EXCEEDED" });
    expect(throttledRes.headers.get("Retry-After")).toBe("30");
  });
});
