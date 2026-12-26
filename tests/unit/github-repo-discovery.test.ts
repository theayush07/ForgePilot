import { beforeEach, describe, expect, it, vi } from "vitest";

interface FakeProjectRow {
  id: string;
  userId: string;
  name: string;
  slug: string;
  defaultBranch: string;
  repositoryUrl: string | null;
  updatedAt: Date;
}

interface FakeConnectedRepoRow {
  id: string;
  userId: string;
  projectId: string;
  provider: "github";
  externalRepoId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  encryptedToken: string | null;
  permissions: { readContents: boolean; pullRequests: boolean };
  lastSyncedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const { state, fakeDb, mockGetUserProjectById, mockRecordAuditLog } = vi.hoisted(() => {
  const projectRows: FakeProjectRow[] = [];
  const connectedRepoRows: FakeConnectedRepoRow[] = [];
  const auditEvents: Array<Record<string, unknown>> = [];

  function resolveTableName(table: unknown): string {
    const sym = table
      ? Object.getOwnPropertySymbols(table).find((s) => s.description === "drizzle:Name")
      : undefined;
    return sym ? ((table as Record<symbol, string>)[sym] ?? "") : "";
  }

  function extractStrings(node: unknown, seen = new Set<unknown>(), out: string[] = []): string[] {
    if (!node || typeof node !== "object" || seen.has(node)) {
      return out;
    }
    seen.add(node);
    const obj = node as { value?: unknown; queryChunks?: unknown[] };
    if (typeof obj.value === "string") {
      out.push(obj.value);
    }
    if (Array.isArray(obj.queryChunks)) {
      for (const chunk of obj.queryChunks) {
        if (typeof chunk === "string") {
          out.push(chunk);
        } else {
          extractStrings(chunk, seen, out);
        }
      }
    }
    return out;
  }

  const db = {
    transaction: async <T>(cb: (tx: unknown) => Promise<T>): Promise<T> => cb(db),
    select: () => ({
      from: (table: unknown) => {
        const tableName = resolveTableName(table);
        return {
          where: (cond: unknown) => {
            const params = extractStrings(cond);
            const filtered = () =>
              tableName === "connected_repositories"
                ? connectedRepoRows.filter((row) =>
                    params.every((p) => row.projectId === p || row.userId === p),
                  )
                : [];
            return {
              orderBy: () => {
                const promise = Promise.resolve(filtered());
                return Object.assign(promise, {
                  limit: async (n: number) => filtered().slice(0, n),
                });
              },
            };
          },
        };
      },
    }),
    insert: (table: unknown) => {
      const tableName = resolveTableName(table);
      return {
        values: (val: Record<string, unknown>) => ({
          returning: async () => {
            if (tableName !== "connected_repositories") {
              return [];
            }
            const now = new Date("2026-12-26T10:00:00.000Z");
            const inserted: FakeConnectedRepoRow = {
              id: `conn-repo-${connectedRepoRows.length + 1}`,
              userId: val.userId as string,
              projectId: val.projectId as string,
              provider: "github",
              externalRepoId: val.externalRepoId as string,
              owner: val.owner as string,
              name: val.name as string,
              fullName: val.fullName as string,
              defaultBranch: val.defaultBranch as string,
              isPrivate: val.isPrivate as boolean,
              encryptedToken: (val.encryptedToken as string | null) ?? null,
              permissions: val.permissions as { readContents: boolean; pullRequests: boolean },
              lastSyncedAt: (val.lastSyncedAt as Date | null) ?? null,
              createdAt: now,
              updatedAt: (val.updatedAt as Date) ?? now,
            };
            connectedRepoRows.push(inserted);
            return [inserted];
          },
        }),
      };
    },
    update: (table: unknown) => {
      const tableName = resolveTableName(table);
      return {
        set: (updates: Partial<FakeProjectRow>) => ({
          where: async (cond: unknown) => {
            if (tableName !== "projects") {
              return [];
            }
            const params = extractStrings(cond);
            for (const p of projectRows) {
              if (params.includes(p.id) && params.includes(p.userId)) {
                Object.assign(p, updates);
              }
            }
            return [];
          },
        }),
      };
    },
    delete: (table: unknown) => {
      const tableName = resolveTableName(table);
      return {
        where: (cond: unknown) => ({
          returning: async () => {
            if (tableName !== "connected_repositories") {
              return [];
            }
            const params = extractStrings(cond);
            const removed: FakeConnectedRepoRow[] = [];
            for (let i = connectedRepoRows.length - 1; i >= 0; i--) {
              const row = connectedRepoRows[i]!;
              if (params.includes(row.projectId) && params.includes(row.userId)) {
                removed.push(row);
                connectedRepoRows.splice(i, 1);
              }
            }
            return removed;
          },
        }),
      };
    },
  };

  return {
    state: { projectRows, connectedRepoRows, auditEvents },
    fakeDb: db,
    mockGetUserProjectById: vi.fn(async (userId: string, projectId: string) => {
      return projectRows.find((p) => p.id === projectId && p.userId === userId) ?? null;
    }),
    mockRecordAuditLog: vi.fn(async (_tx: unknown, event: Record<string, unknown>) => {
      auditEvents.push(event);
    }),
  };
});

vi.mock("@/server/db", () => ({
  getDb: () => fakeDb,
}));

vi.mock("@/server/projects/service", () => ({
  getUserProjectById: mockGetUserProjectById,
}));

vi.mock("@/server/audit", () => ({
  recordAuditLog: mockRecordAuditLog,
}));

import {
  createGitHubRestClient,
  GitHubApiError,
  parseGitHubLinkHeader,
} from "@/server/github/client";
import {
  discoverUserGitHubRepositories,
  GitHubRepoServiceError,
  linkProjectGitHubRepository,
  listProjectGitHubBranches,
  unlinkProjectGitHubRepository,
} from "@/server/github/repo-service";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";

describe("Phase D2 GitHub REST Client & Repository Discovery Service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.projectRows.length = 0;
    state.connectedRepoRows.length = 0;
    state.auditEvents.length = 0;

    state.projectRows.push({
      id: PROJECT_ID,
      userId: "user-alice",
      name: "Core Payments",
      slug: "core-payments",
      defaultBranch: "main",
      repositoryUrl: null,
      updatedAt: new Date("2026-12-26T00:00:00.000Z"),
    });
  });

  it("parses Link pagination headers and classifies rate-limit, permission, and 401 errors without leaking tokens", async () => {
    expect(
      parseGitHubLinkHeader(
        '<https://api.github.com/user/repos?page=2&per_page=20>; rel="next", <https://api.github.com/user/repos?page=5>; rel="last"',
        1,
      ),
    ).toEqual({ hasNextPage: true, nextPage: 2 });

    expect(
      parseGitHubLinkHeader('<https://api.github.com/user/repos?page=1>; rel="prev"', 2),
    ).toEqual({
      hasNextPage: false,
      nextPage: null,
    });

    const token = "ghu_secretUnitTestToken1234567890";
    const rateLimitedClient = createGitHubRestClient({
      accessToken: token,
      fetchFn: vi.fn(async () => {
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 120),
          },
        });
      }) as unknown as typeof fetch,
    });

    await expect(
      rateLimitedClient.listUserRepositories({ page: 1, perPage: 20 }),
    ).rejects.toMatchObject({
      code: "GITHUB_RATE_LIMITED",
      statusCode: 429,
      rateLimitRemaining: 0,
    });

    const forbiddenClient = createGitHubRestClient({
      accessToken: token,
      fetchFn: vi.fn(async () => {
        return new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
          status: 403,
          headers: { "x-ratelimit-remaining": "4900" },
        });
      }) as unknown as typeof fetch,
    });

    await expect(forbiddenClient.getRepository("org", "secret-repo")).rejects.toMatchObject({
      code: "GITHUB_PERMISSION_DENIED",
      statusCode: 403,
    });

    const unauthorizedClient = createGitHubRestClient({
      accessToken: token,
      fetchFn: vi.fn(async () => {
        return new Response(JSON.stringify({ message: `Bad credentials ${token}` }), {
          status: 401,
        });
      }) as unknown as typeof fetch,
    });

    try {
      await unauthorizedClient.listBranches("org", "repo", { page: 1, perPage: 10 });
      expect.unreachable("Should have rejected HTTP 401");
    } catch (error) {
      expect(error).toBeInstanceOf(GitHubApiError);
      const err = error as GitHubApiError;
      expect(err.code).toBe("GITHUB_TOKEN_INVALID");
      expect(err.statusCode).toBe(401);
      expect(err.message).not.toContain(token);
    }
  });

  it("discovers paginated repositories cleanly and filters by query without exposing tokens", async () => {
    const token = "ghu_discoverToken9876543210";
    const mockFetch = vi.fn(async (input: string | URL) => {
      const target = new URL(String(input));
      expect(target.pathname).toBe("/user/repos");
      expect(target.searchParams.get("page")).toBe("1");
      expect(target.searchParams.get("per_page")).toBe("20");
      return new Response(
        JSON.stringify([
          {
            id: 1001,
            name: "payments-api",
            full_name: "acme/payments-api",
            private: true,
            default_branch: "main",
            description: "Payment engine",
            owner: { login: "acme" },
            permissions: { pull: true, push: true },
          },
          {
            id: 1002,
            name: "docs-site",
            full_name: "acme/docs-site",
            private: false,
            default_branch: "main",
            description: "Static docs",
            owner: { login: "acme" },
            permissions: { pull: true, push: false },
          },
        ]),
        {
          status: 200,
          headers: {
            link: '<https://api.github.com/user/repos?page=2&per_page=20>; rel="next"',
            "x-ratelimit-remaining": "4999",
          },
        },
      );
    }) as unknown as typeof fetch;

    const result = await discoverUserGitHubRepositories({
      userId: "user-alice",
      page: 1,
      perPage: 20,
      query: "payments",
      deps: {
        getAccessTokenFn: vi.fn().mockResolvedValue(token),
        createClientFn: (t) => createGitHubRestClient({ accessToken: t, fetchFn: mockFetch }),
      },
    });

    expect(result.repositories).toHaveLength(1);
    expect(result.repositories[0]?.fullName).toBe("acme/payments-api");
    expect(result.repositories[0]?.permissions).toEqual({ readContents: true, pullRequests: true });
    expect(result.pagination).toEqual({ page: 1, perPage: 20, hasNextPage: true, nextPage: 2 });
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("enforces project ownership, live permission verification, branch discovery, linking, and unlinking", async () => {
    const token = "ghu_linkToken1234567890";
    const clientFactory = (t: string) =>
      createGitHubRestClient({
        accessToken: t,
        fetchFn: vi.fn(async (input: string | URL) => {
          const url = new URL(String(input));
          if (url.pathname === "/repos/acme/no-read") {
            return new Response(
              JSON.stringify({
                id: 500,
                name: "no-read",
                full_name: "acme/no-read",
                private: true,
                default_branch: "main",
                owner: { login: "acme" },
                permissions: { pull: false, push: false },
              }),
              { status: 200 },
            );
          }
          if (url.pathname === "/repos/acme/payments-api") {
            return new Response(
              JSON.stringify({
                id: 1001,
                name: "payments-api",
                full_name: "acme/payments-api",
                private: true,
                default_branch: "main",
                owner: { login: "acme" },
                permissions: { pull: true, push: true },
              }),
              { status: 200 },
            );
          }
          if (url.pathname === "/repos/acme/payments-api/branches/release/v2") {
            return new Response(
              JSON.stringify({
                name: "release/v2",
                protected: true,
                commit: { sha: "abc1234def5678" },
              }),
              { status: 200 },
            );
          }
          if (url.pathname === "/repos/acme/payments-api/branches") {
            return new Response(
              JSON.stringify([
                { name: "main", protected: true, commit: { sha: "111222333444" } },
                { name: "release/v2", protected: true, commit: { sha: "abc1234def5678" } },
              ]),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
        }) as unknown as typeof fetch,
      });

    const deps = {
      getAccessTokenFn: vi.fn().mockResolvedValue(token),
      createClientFn: clientFactory,
    };

    // 1. Cross-user project ownership blocked (404)
    await expect(
      linkProjectGitHubRepository({
        userId: "user-mallory",
        projectId: PROJECT_ID,
        input: { fullName: "acme/payments-api" },
        deps,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_NOT_FOUND", statusCode: 404 });

    // 2. Malformed repo slug & unsafe branch rejected via Zod
    await expect(
      linkProjectGitHubRepository({
        userId: "user-alice",
        projectId: PROJECT_ID,
        input: { fullName: "../etc/passwd" },
        deps,
      }),
    ).rejects.toThrow();

    await expect(
      linkProjectGitHubRepository({
        userId: "user-alice",
        projectId: PROJECT_ID,
        input: { fullName: "acme/payments-api", defaultBranch: "main//../../oops" },
        deps,
      }),
    ).rejects.toThrow();

    // 3. Missing read permissions rejected (403)
    await expect(
      linkProjectGitHubRepository({
        userId: "user-alice",
        projectId: PROJECT_ID,
        input: { fullName: "acme/no-read" },
        deps,
      }),
    ).rejects.toMatchObject({ code: "REPOSITORY_PERMISSION_INSUFFICIENT", statusCode: 403 });

    // 4. Non-existent branch rejected (404)
    await expect(
      linkProjectGitHubRepository({
        userId: "user-alice",
        projectId: PROJECT_ID,
        input: { fullName: "acme/payments-api", defaultBranch: "missing-branch" },
        deps,
      }),
    ).rejects.toMatchObject({ code: "GITHUB_NOT_FOUND", statusCode: 404 });

    // 5. Valid link succeeds, stores null encryptedToken, updates project & logs audit event
    const linked = await linkProjectGitHubRepository({
      userId: "user-alice",
      projectId: PROJECT_ID,
      input: { fullName: "acme/payments-api", defaultBranch: "release/v2" },
      deps,
    });

    expect(linked.fullName).toBe("acme/payments-api");
    expect(linked.defaultBranch).toBe("release/v2");
    expect(state.connectedRepoRows[0]?.encryptedToken).toBeNull();
    expect(state.projectRows[0]?.repositoryUrl).toBe("https://github.com/acme/payments-api");
    expect(state.projectRows[0]?.defaultBranch).toBe("release/v2");
    expect(state.auditEvents.some((e) => e.action === "github.repository_linked")).toBe(true);

    // 6. Branches endpoint returns branches cleanly
    const branchResult = await listProjectGitHubBranches({
      userId: "user-alice",
      projectId: PROJECT_ID,
      page: 1,
      perPage: 30,
      deps,
    });
    expect(branchResult.branches).toHaveLength(2);
    expect(branchResult.branches[1]?.commitSha).toBe("abc1234def5678");

    // 7. Unlink removes binding & clears repositoryUrl cleanly
    const unlinked = await unlinkProjectGitHubRepository({
      userId: "user-alice",
      projectId: PROJECT_ID,
    });
    expect(unlinked.unlinked).toBe(true);
    expect(state.connectedRepoRows).toHaveLength(0);
    expect(state.projectRows[0]?.repositoryUrl).toBeNull();
    expect(state.auditEvents.some((e) => e.action === "github.repository_unlinked")).toBe(true);

    await expect(
      listProjectGitHubBranches({ userId: "user-alice", projectId: PROJECT_ID, deps }),
    ).rejects.toBeInstanceOf(GitHubRepoServiceError);
  });
});
