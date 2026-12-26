import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const {
  mockRequireApiSession,
  mockListUserProjects,
  mockCreateUserProject,
  mockGetUserProjectById,
  mockUpdateUserProject,
  mockDeleteUserProject,
} = vi.hoisted(() => ({
  mockRequireApiSession: vi.fn(),
  mockListUserProjects: vi.fn(),
  mockCreateUserProject: vi.fn(),
  mockGetUserProjectById: vi.fn(),
  mockUpdateUserProject: vi.fn(),
  mockDeleteUserProject: vi.fn(),
}));

vi.mock("@/server/auth/session", () => ({
  requireApiSession: mockRequireApiSession,
}));

vi.mock("@/server/projects/service", () => ({
  listUserProjects: mockListUserProjects,
  createUserProject: mockCreateUserProject,
  getUserProjectById: mockGetUserProjectById,
  updateUserProject: mockUpdateUserProject,
  deleteUserProject: mockDeleteUserProject,
  ProjectConflictError: class ProjectConflictError extends Error {},
}));

import { DELETE, GET as GET_DETAIL, PATCH } from "@/app/api/projects/[projectId]/route";
import { GET, POST } from "@/app/api/projects/route";

const PROJECT_UUID = "11111111-1111-4111-8111-111111111111";

const USER_A_SESSION = {
  user: { id: "user-a", name: "User A", email: "a@example.com" },
  session: { id: "sess-a", userId: "user-a" },
};

const USER_B_SESSION = {
  user: { id: "user-b", name: "User B", email: "b@example.com" },
  session: { id: "sess-b", userId: "user-b" },
};

describe("/api/projects routes authorization, validation, and ownership", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects unauthenticated requests with 401 across all CRUD endpoints", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: null,
      errorResponse: NextResponse.json({ error: "Authentication required" }, { status: 401 }),
    });

    const listRes = await GET(new Request("http://localhost:3000/api/projects"));
    expect(listRes.status).toBe(401);

    const createRes = await POST(
      new Request("http://localhost:3000/api/projects", {
        method: "POST",
        body: JSON.stringify({ name: "Demo" }),
      }),
    );
    expect(createRes.status).toBe(401);

    const context = { params: Promise.resolve({ projectId: PROJECT_UUID }) };
    expect(
      (await GET_DETAIL(new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}`), context))
        .status,
    ).toBe(401);
    expect(
      (
        await PATCH(
          new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}`, {
            method: "PATCH",
            body: JSON.stringify({ name: "Updated" }),
          }),
          context,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await DELETE(
          new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}`, { method: "DELETE" }),
          context,
        )
      ).status,
    ).toBe(401);
  });

  it("validates request payloads and UUID params with Zod (400)", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: USER_A_SESSION,
      errorResponse: null,
    });

    const invalidCreate = await POST(
      new Request("http://localhost:3000/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "X" }),
      }),
    );
    expect(invalidCreate.status).toBe(400);

    const invalidParam = await GET_DETAIL(
      new Request("http://localhost:3000/api/projects/not-a-uuid"),
      { params: Promise.resolve({ projectId: "not-a-uuid" }) },
    );
    expect(invalidParam.status).toBe(400);
  });

  it("scopes CRUD operations to session.user.id and blocks cross-user access with 404", async () => {
    mockRequireApiSession.mockResolvedValueOnce({
      session: USER_A_SESSION,
      errorResponse: null,
    });
    mockCreateUserProject.mockResolvedValueOnce({
      id: PROJECT_UUID,
      userId: "user-a",
      name: "Alpha",
      slug: "alpha",
      defaultBranch: "main",
      status: "active",
    });

    const createRes = await POST(
      new Request("http://localhost:3000/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Alpha" }),
      }),
    );
    expect(createRes.status).toBe(201);
    expect(mockCreateUserProject).toHaveBeenCalledWith(
      "user-a",
      expect.objectContaining({ name: "Alpha" }),
      expect.any(Object),
    );

    // User B tries to read/update/delete User A's project
    mockRequireApiSession.mockResolvedValue({
      session: USER_B_SESSION,
      errorResponse: null,
    });
    mockGetUserProjectById.mockResolvedValueOnce(null);
    mockUpdateUserProject.mockResolvedValueOnce(null);
    mockDeleteUserProject.mockResolvedValueOnce(null);

    const context = { params: Promise.resolve({ projectId: PROJECT_UUID }) };
    const crossGet = await GET_DETAIL(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}`),
      context,
    );
    expect(crossGet.status).toBe(404);
    expect(mockGetUserProjectById).toHaveBeenCalledWith("user-b", PROJECT_UUID);

    const crossPatch = await PATCH(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Hijacked" }),
      }),
      context,
    );
    expect(crossPatch.status).toBe(404);
    expect(mockUpdateUserProject).toHaveBeenCalledWith(
      "user-b",
      PROJECT_UUID,
      expect.objectContaining({ name: "Hijacked" }),
      expect.any(Object),
    );

    const crossDelete = await DELETE(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}`, { method: "DELETE" }),
      context,
    );
    expect(crossDelete.status).toBe(404);
    expect(mockDeleteUserProject).toHaveBeenCalledWith("user-b", PROJECT_UUID, expect.any(Object));
  });
});
