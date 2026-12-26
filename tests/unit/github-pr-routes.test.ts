import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubPullRequestError } from "@/server/github/pr-service";

const {
  mockRequireApiSession,
  mockCheckUserRateLimit,
  mockGetRunGitHubPullRequestStatus,
  mockListRunGitHubPullRequests,
  mockCreatePullRequestForPublishedRun,
} = vi.hoisted(() => ({
  mockRequireApiSession: vi.fn(),
  mockCheckUserRateLimit: vi.fn(),
  mockGetRunGitHubPullRequestStatus: vi.fn(),
  mockListRunGitHubPullRequests: vi.fn(),
  mockCreatePullRequestForPublishedRun: vi.fn(),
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

vi.mock("@/server/github/pr-service", async () => {
  const actual = await vi.importActual<typeof import("@/server/github/pr-service")>(
    "@/server/github/pr-service",
  );
  return {
    ...actual,
    getRunGitHubPullRequestStatus: mockGetRunGitHubPullRequestStatus,
    listRunGitHubPullRequests: mockListRunGitHubPullRequests,
    createPullRequestForPublishedRun: mockCreatePullRequestForPublishedRun,
  };
});

import { GET as GET_PR, POST as CREATE_PR } from "@/app/api/runs/[runId]/pull-request/route";
import { GET as LIST_PRS } from "@/app/api/runs/[runId]/pull-requests/route";

const RUN_ID = "22222222-2222-4222-8222-222222222222";

describe("Phase D5 /api/runs/[runId]/pull-request & pull-requests routes", () => {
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
      resetAt: new Date("2026-12-26T12:00:00.000Z"),
      retryAfterSeconds: 0,
    });
  });

  it("enforces authentication (401), UUID checks (400), explicit confirmCreatePr (400), and rate limits (429)", async () => {
    mockRequireApiSession.mockResolvedValueOnce({
      session: null,
      errorResponse: NextResponse.json({ error: "Authentication required" }, { status: 401 }),
    });
    expect(
      (
        await GET_PR(new Request(`http://localhost:3000/api/runs/${RUN_ID}/pull-request`), {
          params: Promise.resolve({ runId: RUN_ID }),
        })
      ).status,
    ).toBe(401);

    expect(
      (
        await LIST_PRS(new Request("http://localhost:3000/api/runs/bad-id/pull-requests"), {
          params: Promise.resolve({ runId: "bad-id" }),
        })
      ).status,
    ).toBe(400);

    const unconfirmed = await CREATE_PR(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/pull-request`, {
        method: "POST",
        body: JSON.stringify({ confirmCreatePr: false }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(unconfirmed.status).toBe(400);
    expect(mockCreatePullRequestForPublishedRun).not.toHaveBeenCalled();

    mockCheckUserRateLimit.mockReturnValueOnce({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetAt: new Date("2026-12-26T12:01:00.000Z"),
      retryAfterSeconds: 30,
    });
    const throttled = await CREATE_PR(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/pull-request`, {
        method: "POST",
        body: JSON.stringify({ confirmCreatePr: true }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("Retry-After")).toBe("30");
    expect(mockCreatePullRequestForPublishedRun).not.toHaveBeenCalled();
  });

  it("returns PR overview, list, 201 on new PR, 200 on reused PR, and maps domain conflicts cleanly", async () => {
    const samplePr = {
      prRecordId: "pr-1",
      runId: RUN_ID,
      projectId: "11111111-1111-4111-8111-111111111111",
      lifecycleStatus: "created" as const,
      provider: "github" as const,
      repositoryId: "33333333-3333-4333-8333-333333333333",
      repositoryFullName: "acme/payments-api",
      sourceBranch: `forgepilot/run-${RUN_ID}`,
      targetBranch: "main",
      publishedCommitSha: "e1f2a3b4c5d6789012345678901234567890abcd",
      bundleDigest: "d".repeat(64),
      prNumber: 77,
      prUrl: "https://github.com/acme/payments-api/pull/77",
      prState: "open" as const,
      draft: false,
      title: "feat(forgepilot): Fix discount",
      body: "Summary",
      mergedAt: null,
      closedAt: null,
      createdAt: "2026-12-26T12:00:00.000Z",
      updatedAt: "2026-12-26T12:00:05.000Z",
      errorCode: null,
      errorMessage: null,
    };

    mockGetRunGitHubPullRequestStatus.mockResolvedValueOnce({
      runId: RUN_ID,
      projectId: "11111111-1111-4111-8111-111111111111",
      repository: null,
      sourceBranch: `forgepilot/run-${RUN_ID}`,
      targetBranch: "main",
      publishedCommitSha: "e1f2a3b4c5d6789012345678901234567890abcd",
      publishStatus: "published",
      readyToCreatePr: true,
      blockingReason: null,
      suggestedTitle: "feat(forgepilot): Fix discount",
      suggestedBody: "Summary",
      pullRequest: samplePr,
    });

    const getRes = await GET_PR(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/pull-request?sync=true`),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("Cache-Control")).toBe("no-store");
    expect(mockGetRunGitHubPullRequestStatus).toHaveBeenCalledWith("user-alice", RUN_ID, {
      syncRemote: true,
    });

    mockListRunGitHubPullRequests.mockResolvedValueOnce([samplePr]);
    const listRes = await LIST_PRS(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/pull-requests`),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(listRes.status).toBe(200);
    expect((await listRes.json()).pullRequests).toHaveLength(1);

    mockCreatePullRequestForPublishedRun.mockResolvedValueOnce({
      pullRequest: samplePr,
      reused: false,
    });
    const createdRes = await CREATE_PR(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/pull-request`, {
        method: "POST",
        body: JSON.stringify({ confirmCreatePr: true, baseBranch: "main" }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get("Cache-Control")).toBe("no-store");

    mockCreatePullRequestForPublishedRun.mockResolvedValueOnce({
      pullRequest: samplePr,
      reused: true,
    });
    const reusedRes = await CREATE_PR(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/pull-request`, {
        method: "POST",
        body: JSON.stringify({ confirmCreatePr: true }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(reusedRes.status).toBe(200);

    mockCreatePullRequestForPublishedRun.mockRejectedValueOnce(
      new GitHubPullRequestError("GITHUB_EMPTY_PR", "No commits ahead of base.", 409),
    );
    const emptyErr = await CREATE_PR(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/pull-request`, {
        method: "POST",
        body: JSON.stringify({ confirmCreatePr: true }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(emptyErr.status).toBe(409);
    expect((await emptyErr.json()).code).toBe("GITHUB_EMPTY_PR");
  });
});
