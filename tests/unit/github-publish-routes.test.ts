import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GitHubPublishError } from "@/server/github/publish-service";

const {
  mockRequireApiSession,
  mockCheckUserRateLimit,
  mockGetRunGitHubPublishStatus,
  mockPublishApprovedRunToGitHub,
} = vi.hoisted(() => ({
  mockRequireApiSession: vi.fn(),
  mockCheckUserRateLimit: vi.fn(),
  mockGetRunGitHubPublishStatus: vi.fn(),
  mockPublishApprovedRunToGitHub: vi.fn(),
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

vi.mock("@/server/github/publish-service", async () => {
  const actual = await vi.importActual<typeof import("@/server/github/publish-service")>(
    "@/server/github/publish-service",
  );
  return {
    ...actual,
    getRunGitHubPublishStatus: mockGetRunGitHubPublishStatus,
    publishApprovedRunToGitHub: mockPublishApprovedRunToGitHub,
  };
});

import { GET, POST } from "@/app/api/runs/[runId]/publish/route";

const RUN_ID = "22222222-2222-4222-8222-222222222222";
const COMMIT_SHA = "e1f2a3b4c5d6789012345678901234567890abcd";

describe("Phase D4 /api/runs/[runId]/publish endpoint security, confirmation, and rate limits", () => {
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

  it("enforces authentication (401), UUID validation (400), explicit confirmPublish (400), and rate limits (429)", async () => {
    mockRequireApiSession.mockResolvedValueOnce({
      session: null,
      errorResponse: NextResponse.json({ error: "Authentication required" }, { status: 401 }),
    });
    expect(
      (
        await GET(new Request(`http://localhost:3000/api/runs/${RUN_ID}/publish`), {
          params: Promise.resolve({ runId: RUN_ID }),
        })
      ).status,
    ).toBe(401);

    // Invalid UUID
    expect(
      (
        await POST(
          new Request("http://localhost:3000/api/runs/not-a-uuid/publish", {
            method: "POST",
            body: JSON.stringify({ confirmPublish: true }),
          }),
          { params: Promise.resolve({ runId: "not-a-uuid" }) },
        )
      ).status,
    ).toBe(400);

    // Missing or false confirmPublish rejected BEFORE calling publishApprovedRunToGitHub
    const unconfirmed = await POST(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/publish`, {
        method: "POST",
        body: JSON.stringify({ confirmPublish: false }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(unconfirmed.status).toBe(400);
    expect(mockPublishApprovedRunToGitHub).not.toHaveBeenCalled();

    // Rate limit
    mockCheckUserRateLimit.mockReturnValueOnce({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetAt: new Date("2026-12-26T12:01:00.000Z"),
      retryAfterSeconds: 20,
    });
    const throttled = await POST(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/publish`, {
        method: "POST",
        body: JSON.stringify({ confirmPublish: true }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("Retry-After")).toBe("20");
    expect(mockPublishApprovedRunToGitHub).not.toHaveBeenCalled();
  });

  it("ignores client-supplied diff payloads, returns 201 on fresh publish, 200 on idempotent reuse, and propagates conflict errors with no-store headers", async () => {
    mockGetRunGitHubPublishStatus.mockResolvedValueOnce({
      runId: RUN_ID,
      projectId: "11111111-1111-4111-8111-111111111111",
      runStatus: "completed",
      repository: null,
      baseBranch: "main",
      pinnedBaseCommitSha: "a1b2c3d4e5f6789012345678901234567890abcd",
      featureBranch: `forgepilot/run-${RUN_ID}`,
      approvedPatchCount: 2,
      pendingPatchCount: 0,
      rejectedPatchCount: 0,
      readyToPublish: true,
      blockingReason: null,
      changedFiles: [{ path: "src/discount.ts", operation: "update" }],
      publication: null,
    });
    const statusRes = await GET(new Request(`http://localhost:3000/api/runs/${RUN_ID}/publish`), {
      params: Promise.resolve({ runId: RUN_ID }),
    });
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("Cache-Control")).toBe("no-store");

    const samplePub = {
      publishId: "pub-1",
      runId: RUN_ID,
      projectId: "11111111-1111-4111-8111-111111111111",
      status: "published" as const,
      provider: "github" as const,
      repositoryId: "33333333-3333-4333-8333-333333333333",
      repositoryFullName: "acme/payments-api",
      baseBranch: "main",
      pinnedBaseCommitSha: "a1b2c3d4e5f6789012345678901234567890abcd",
      remoteBaseHeadSha: "a1b2c3d4e5f6789012345678901234567890abcd",
      featureBranch: `forgepilot/run-${RUN_ID}`,
      branchCreated: true,
      approvedPatchIds: ["66666666-6666-4666-8666-666666666666"],
      bundleDigest: "d".repeat(64),
      changedFiles: [
        { path: "src/discount.ts", operation: "update" as const, blobSha: "f".repeat(40) },
      ],
      createdTreeSha: "c".repeat(40),
      createdCommitSha: COMMIT_SHA,
      commitUrl: `https://github.com/acme/payments-api/commit/${COMMIT_SHA}`,
      branchUrl: `https://github.com/acme/payments-api/tree/forgepilot/run-${RUN_ID}`,
      lastCompletedStep: "completed" as const,
      errorCode: null,
      errorMessage: null,
      startedAt: "2026-12-26T12:00:00.000Z",
      updatedAt: "2026-12-26T12:00:05.000Z",
      completedAt: "2026-12-26T12:00:05.000Z",
    };

    mockPublishApprovedRunToGitHub.mockResolvedValueOnce({
      publication: samplePub,
      idempotentReused: false,
    });

    // Even if client passes extra spoofed diffs, route strips/never forwards them
    const createdRes = await POST(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/publish`, {
        method: "POST",
        body: JSON.stringify({
          confirmPublish: true,
          baseBranch: "main",
          patches: [{ filePath: "evil.ts", unifiedDiff: "hack" }],
        }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get("Cache-Control")).toBe("no-store");
    expect(mockPublishApprovedRunToGitHub).toHaveBeenCalledWith(
      expect.not.objectContaining({ patches: expect.anything() }),
    );

    mockPublishApprovedRunToGitHub.mockResolvedValueOnce({
      publication: samplePub,
      idempotentReused: true,
    });
    const reusedRes = await POST(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/publish`, {
        method: "POST",
        body: JSON.stringify({ confirmPublish: true }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(reusedRes.status).toBe(200);

    mockPublishApprovedRunToGitHub.mockRejectedValueOnce(
      new GitHubPublishError("GITHUB_BRANCH_CONFLICT", "Feature branch already exists.", 409),
    );
    const conflictRes = await POST(
      new Request(`http://localhost:3000/api/runs/${RUN_ID}/publish`, {
        method: "POST",
        body: JSON.stringify({ confirmPublish: true }),
      }),
      { params: Promise.resolve({ runId: RUN_ID }) },
    );
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.headers.get("Cache-Control")).toBe("no-store");
    expect((await conflictRes.json()).code).toBe("GITHUB_BRANCH_CONFLICT");
  });
});
