import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockRequireApiSession, mockCheckUserRateLimit, mockApproveOrRejectPatch } = vi.hoisted(
  () => ({
    mockRequireApiSession: vi.fn(),
    mockCheckUserRateLimit: vi.fn(),
    mockApproveOrRejectPatch: vi.fn(),
  }),
);

vi.mock("@/server/auth/session", () => ({
  requireApiSession: mockRequireApiSession,
}));

vi.mock("@/server/security/rate-limiter", () => ({
  checkUserRateLimit: mockCheckUserRateLimit,
}));

vi.mock("@/server/runs/engineering-service", async () => {
  const actual = await vi.importActual<typeof import("@/server/runs/engineering-service")>(
    "@/server/runs/engineering-service",
  );
  return {
    ...actual,
    approveOrRejectPatch: mockApproveOrRejectPatch,
  };
});

import { PATCH as UPDATE_PATCH_PROPOSAL } from "@/app/api/patches/[patchId]/route";
import {
  PatchConflictError,
  PatchNotModifiableError,
  PatchValidationError,
} from "@/server/runs/engineering-service";

const PATCH_UUID = "33333333-3333-4333-8333-333333333333";

const USER_A_SESSION = {
  user: { id: "user-a", name: "User A", email: "a@example.com" },
  session: { id: "sess-a", userId: "user-a" },
};

describe("PATCH /api/patches/[patchId] authorization, ownership, and state checks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckUserRateLimit.mockReturnValue({
      allowed: true,
      limit: 30,
      remaining: 29,
      resetAt: new Date("2026-12-21T16:00:00.000Z"),
      retryAfterSeconds: 0,
    });
  });

  it("blocks unauthenticated requests with 401", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: null,
      errorResponse: NextResponse.json({ error: "Authentication required" }, { status: 401 }),
    });

    const res = await UPDATE_PATCH_PROPOSAL(
      new Request(`http://localhost:3000/api/patches/${PATCH_UUID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      }),
      { params: Promise.resolve({ patchId: PATCH_UUID }) },
    );

    expect(res.status).toBe(401);
    expect(mockApproveOrRejectPatch).not.toHaveBeenCalled();
  });

  it("validates UUID path parameter (400), action schema (400), and rate limits (429)", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: USER_A_SESSION,
      errorResponse: null,
    });

    const badUuid = await UPDATE_PATCH_PROPOSAL(
      new Request("http://localhost:3000/api/patches/not-a-uuid", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      }),
      { params: Promise.resolve({ patchId: "not-a-uuid" }) },
    );
    expect(badUuid.status).toBe(400);

    const badBody = await UPDATE_PATCH_PROPOSAL(
      new Request(`http://localhost:3000/api/patches/${PATCH_UUID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "push_to_github" }),
      }),
      { params: Promise.resolve({ patchId: PATCH_UUID }) },
    );
    expect(badBody.status).toBe(400);

    mockCheckUserRateLimit.mockReturnValueOnce({
      allowed: false,
      limit: 30,
      remaining: 0,
      resetAt: new Date("2026-12-21T16:01:00.000Z"),
      retryAfterSeconds: 30,
    });

    const throttled = await UPDATE_PATCH_PROPOSAL(
      new Request(`http://localhost:3000/api/patches/${PATCH_UUID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      }),
      { params: Promise.resolve({ patchId: PATCH_UUID }) },
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("Retry-After")).toBe("30");
  });

  it("enforces cross-user patch ownership (404), applied immutability (409), and approves cleanly (200)", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: USER_A_SESSION,
      errorResponse: null,
    });

    mockApproveOrRejectPatch.mockResolvedValueOnce(null);
    const crossUser = await UPDATE_PATCH_PROPOSAL(
      new Request(`http://localhost:3000/api/patches/${PATCH_UUID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "reject" }),
      }),
      { params: Promise.resolve({ patchId: PATCH_UUID }) },
    );
    expect(crossUser.status).toBe(404);
    expect(mockApproveOrRejectPatch).toHaveBeenCalledWith(
      expect.objectContaining({
        patchId: PATCH_UUID,
        userId: "user-a",
        action: "reject",
      }),
    );

    mockApproveOrRejectPatch.mockRejectedValueOnce(
      new PatchNotModifiableError(PATCH_UUID, "applied"),
    );
    const alreadyApplied = await UPDATE_PATCH_PROPOSAL(
      new Request(`http://localhost:3000/api/patches/${PATCH_UUID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      }),
      { params: Promise.resolve({ patchId: PATCH_UUID }) },
    );
    expect(alreadyApplied.status).toBe(409);

    mockApproveOrRejectPatch.mockResolvedValueOnce({
      id: PATCH_UUID,
      approvalStatus: "approved",
    });
    const approved = await UPDATE_PATCH_PROPOSAL(
      new Request(`http://localhost:3000/api/patches/${PATCH_UUID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      }),
      { params: Promise.resolve({ patchId: PATCH_UUID }) },
    );
    expect(approved.status).toBe(200);
    const payload = (await approved.json()) as { patch: { approvalStatus: string } };
    expect(payload.patch.approvalStatus).toBe("approved");

    mockApproveOrRejectPatch.mockRejectedValueOnce(new PatchConflictError(PATCH_UUID));
    const concurrentConflict = await UPDATE_PATCH_PROPOSAL(
      new Request(`http://localhost:3000/api/patches/${PATCH_UUID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      }),
      { params: Promise.resolve({ patchId: PATCH_UUID }) },
    );
    expect(concurrentConflict.status).toBe(409);
    const conflictPayload = (await concurrentConflict.json()) as { code?: string; error?: string };
    expect(conflictPayload.code).toBe("PATCH_STATE_CONFLICT");

    mockApproveOrRejectPatch.mockRejectedValueOnce(
      new PatchValidationError(PATCH_UUID, "Hunk removal mismatch"),
    );
    const uncleanPatch = await UPDATE_PATCH_PROPOSAL(
      new Request(`http://localhost:3000/api/patches/${PATCH_UUID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "approve" }),
      }),
      { params: Promise.resolve({ patchId: PATCH_UUID }) },
    );
    expect(uncleanPatch.status).toBe(422);
    const errPayload = (await uncleanPatch.json()) as { code?: string; error?: string };
    expect(errPayload.code).toBe("PATCH_VALIDATION_FAILED");
  });
});
