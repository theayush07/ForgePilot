import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockGetSession, mockHeaders, mockRedirect } = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockHeaders: vi.fn(async () => new Headers()),
  mockRedirect: vi.fn((target: string) => {
    throw new Error(`NEXT_REDIRECT:${target}`);
  }),
}));

vi.mock("@/server/auth", () => ({
  getAuth: () => ({
    api: {
      getSession: mockGetSession,
    },
  }),
}));

vi.mock("next/headers", () => ({
  headers: mockHeaders,
}));

vi.mock("next/navigation", () => ({
  redirect: mockRedirect,
}));

import { proxy } from "@/proxy";
import { requireApiSession, requireServerSession } from "@/server/auth/session";

describe("Protected routes and server session guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("redirects unauthenticated dashboard requests in proxy.ts", () => {
    const protectedPaths = [
      "/",
      "/projects",
      "/workspace",
      "/activity",
      "/reviews",
      "/tests",
      "/integrations",
      "/settings",
    ];

    for (const path of protectedPaths) {
      const request = new NextRequest(`http://localhost:3000${path}`);
      const response = proxy(request);
      expect(response.status).toBe(307);
      const location = response.headers.get("location");
      expect(location).toContain("/sign-in");
      if (path !== "/") {
        expect(location).toContain(`callbackUrl=${encodeURIComponent(path)}`);
      }
    }
  });

  it("allows /sign-in and /sign-up through proxy.ts without a session cookie", () => {
    for (const publicPath of ["/sign-in", "/sign-up"]) {
      const request = new NextRequest(`http://localhost:3000${publicPath}`);
      const response = proxy(request);
      expect(response.status).toBe(200);
    }
  });

  it("redirects unauthenticated Server Component checks via requireServerSession", async () => {
    mockGetSession.mockResolvedValueOnce(null);

    await expect(requireServerSession()).rejects.toThrow("NEXT_REDIRECT:/sign-in");
    expect(mockRedirect).toHaveBeenCalledWith("/sign-in");
  });

  it("returns verified session when requireServerSession succeeds", async () => {
    const fakeSession = {
      user: { id: "user-1", name: "Ada", email: "ada@example.com" },
      session: { id: "sess-1", userId: "user-1" },
    };
    mockGetSession.mockResolvedValueOnce(fakeSession);

    const session = await requireServerSession();
    expect(session).toEqual(fakeSession);
  });

  it("returns 401 JSON when requireApiSession has no valid session", async () => {
    mockGetSession.mockResolvedValueOnce(null);

    const result = await requireApiSession(new Request("http://localhost:3000/api/projects"));
    expect(result.session).toBeNull();
    expect(result.errorResponse?.status).toBe(401);
  });
});
