import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DELETE as DELETE_PROJECT,
  GET as GET_PROJECT,
  PATCH as PATCH_PROJECT,
} from "@/app/api/projects/[projectId]/route";
import { GET as LIST_PROJECTS, POST as CREATE_PROJECT } from "@/app/api/projects/route";
import { getAuth } from "@/server/auth";
import { checkDatabaseConnection, closeDatabasePool, getDb } from "@/server/db";
import { account, auditLogs, projects, session, user } from "@/server/db/schema";

if (!process.env.DATABASE_URL && existsSync(".env.local")) {
  process.loadEnvFile(".env.local");
}

function extractCookieHeader(response: Response): string {
  const setCookies = response.headers.getSetCookie();
  return setCookies
    .map((entry) => entry.split(";")[0]?.trim())
    .filter((pair): pair is string => Boolean(pair))
    .join("; ");
}

function authRequest(path: string, body: Record<string, unknown>, cookieHeader?: string): Request {
  const baseUrl = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
  const headers = new Headers({
    "Content-Type": "application/json",
    Origin: new URL(baseUrl).origin,
  });
  if (cookieHeader) {
    headers.set("Cookie", cookieHeader);
  }
  return new Request(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function apiRequest(
  path: string,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  cookieHeader?: string,
  body?: Record<string, unknown>,
): Request {
  const baseUrl = process.env.APP_URL ?? "http://localhost:3000";
  const headers = new Headers();
  if (cookieHeader) {
    headers.set("Cookie", cookieHeader);
  }
  if (body) {
    headers.set("Content-Type", "application/json");
  }
  return new Request(`${baseUrl}${path}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

describe("Phase 2 Neon PostgreSQL, Better Auth, and Project CRUD Integration", () => {
  const runSuffix = randomUUID().slice(0, 8);
  const userAEmail = `forgepilot-test-a-${runSuffix}@example.test`;
  const userBEmail = `forgepilot-test-b-${runSuffix}@example.test`;
  const password = `TestPass-${runSuffix}!99`;

  const createdUserIds: string[] = [];
  const createdProjectIds: string[] = [];
  let userACookie = "";
  let userBCookie = "";
  let userAProjectId = "";

  beforeAll(async () => {
    const connected = await checkDatabaseConnection();
    expect(connected).toBe(true);
  });

  afterAll(async () => {
    const db = getDb();
    try {
      await db.transaction(async (tx) => {
        const matchedUsers = await tx
          .select({ id: user.id })
          .from(user)
          .where(inArray(user.email, [userAEmail, userBEmail]));

        const targetUserIds = Array.from(
          new Set([...createdUserIds, ...matchedUsers.map((row) => row.id)]),
        );

        const ownedProjects =
          targetUserIds.length > 0
            ? await tx
                .select({ id: projects.id })
                .from(projects)
                .where(inArray(projects.userId, targetUserIds))
            : [];

        const targetProjectIds = Array.from(
          new Set([...createdProjectIds, ...ownedProjects.map((row) => row.id)]),
        );

        if (targetProjectIds.length > 0) {
          await tx.delete(auditLogs).where(inArray(auditLogs.resourceId, targetProjectIds));
        }
        if (targetUserIds.length > 0) {
          await tx.delete(auditLogs).where(inArray(auditLogs.userId, targetUserIds));
          await tx.delete(user).where(inArray(user.id, targetUserIds));
        }
      });
    } finally {
      await closeDatabasePool();
    }
  });

  it("verifies Neon connectivity and all 13 migrated tables exist", async () => {
    expect(await checkDatabaseConnection()).toBe(true);

    const db = getDb();
    const tablesResult = await db.execute(sql`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
      ORDER BY table_name
    `);
    const tableNames = tablesResult.rows.map((row) => String(row.table_name));

    expect(tableNames).toEqual(
      expect.arrayContaining([
        "user",
        "session",
        "account",
        "verification",
        "projects",
        "connected_repositories",
        "agent_runs",
        "agent_tasks",
        "agent_messages",
        "code_reviews",
        "generated_patches",
        "test_executions",
        "audit_logs",
      ]),
    );

    const migrationsResult = await db.execute(
      sql`SELECT count(*)::int AS count FROM drizzle.__drizzle_migrations`,
    );
    expect(Number(migrationsResult.rows[0]?.count ?? 0)).toBeGreaterThanOrEqual(1);
  });

  it("registers users with Better Auth and hashes credentials via Drizzle adapter", async () => {
    const auth = getAuth();

    const signUpARes = await auth.handler(
      authRequest("/api/auth/sign-up/email", {
        name: "Test Engineer A",
        email: userAEmail,
        password,
      }),
    );
    expect(signUpARes.status).toBe(200);
    const signUpAData = (await signUpARes.json()) as { user: { id: string; email: string } };
    createdUserIds.push(signUpAData.user.id);
    expect(signUpAData.user.email).toBe(userAEmail);

    // Verify account password stored hashed (never plaintext)
    const [acct] = await getDb()
      .select()
      .from(account)
      .where(eq(account.userId, signUpAData.user.id))
      .limit(1);
    expect(acct?.password).toBeTruthy();
    expect(acct?.password).not.toBe(password);

    const signUpBRes = await auth.handler(
      authRequest("/api/auth/sign-up/email", {
        name: "Test Engineer B",
        email: userBEmail,
        password,
      }),
    );
    expect(signUpBRes.status).toBe(200);
    const signUpBData = (await signUpBRes.json()) as { user: { id: string } };
    createdUserIds.push(signUpBData.user.id);
  });

  it("logs in, rejects wrong passwords, verifies persistent DB session, and logs out", async () => {
    const auth = getAuth();

    const badLoginRes = await auth.handler(
      authRequest("/api/auth/sign-in/email", {
        email: userAEmail,
        password: "WrongPassword123!",
      }),
    );
    expect(badLoginRes.status).toBe(401);

    const loginARes = await auth.handler(
      authRequest("/api/auth/sign-in/email", {
        email: userAEmail,
        password,
      }),
    );
    expect(loginARes.status).toBe(200);
    userACookie = extractCookieHeader(loginARes);
    expect(userACookie.length).toBeGreaterThan(0);

    // Verify session resolves against PostgreSQL
    const verifiedSession = await auth.api.getSession({
      headers: new Headers({ Cookie: userACookie }),
    });
    expect(verifiedSession?.user.email).toBe(userAEmail);

    const dbSessions = await getDb()
      .select()
      .from(session)
      .where(eq(session.userId, verifiedSession!.user.id));
    expect(dbSessions.length).toBeGreaterThanOrEqual(1);

    // Verify forged cookie fails
    const forgedSession = await auth.api.getSession({
      headers: new Headers({ Cookie: "better-auth.session_token=forged-invalid-token" }),
    });
    expect(forgedSession).toBeNull();

    // Sign in User B for cross-user tests, then verify logout on a separate User A login
    const loginBRes = await auth.handler(
      authRequest("/api/auth/sign-in/email", {
        email: userBEmail,
        password,
      }),
    );
    expect(loginBRes.status).toBe(200);
    userBCookie = extractCookieHeader(loginBRes);
    expect(userBCookie.length).toBeGreaterThan(0);

    // Create an extra session for User A to test sign-out revocation
    const tempLoginRes = await auth.handler(
      authRequest("/api/auth/sign-in/email", {
        email: userAEmail,
        password,
      }),
    );
    const tempCookie = extractCookieHeader(tempLoginRes);
    const signOutRes = await auth.handler(authRequest("/api/auth/sign-out", {}, tempCookie));
    expect(signOutRes.status).toBe(200);

    const afterSignOutSession = await auth.api.getSession({
      headers: new Headers({ Cookie: tempCookie }),
    });
    expect(afterSignOutSession).toBeNull();
  });

  it("blocks unauthenticated project access and performs full transactional CRUD with audit logs", async () => {
    // Unauthorized checks
    const unauthList = await LIST_PROJECTS(apiRequest("/api/projects", "GET"));
    expect(unauthList.status).toBe(401);

    const unauthCreate = await CREATE_PROJECT(
      apiRequest("/api/projects", "POST", undefined, { name: "Unauthorized" }),
    );
    expect(unauthCreate.status).toBe(401);

    // Create project as User A
    const createRes = await CREATE_PROJECT(
      apiRequest("/api/projects", "POST", userACookie, {
        name: `Integration App ${runSuffix}`,
        description: "End-to-end Neon test project",
        defaultBranch: "main",
        repositoryUrl: "https://github.com/forgepilot/integration-test",
      }),
    );
    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as {
      project: { id: string; name: string; slug: string; status: string };
    };
    userAProjectId = createBody.project.id;
    createdProjectIds.push(userAProjectId);
    expect(createBody.project.status).toBe("active");

    // List projects as User A
    const listRes = await LIST_PROJECTS(apiRequest("/api/projects", "GET", userACookie));
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { projects: Array<{ id: string }> };
    expect(listBody.projects.some((item) => item.id === userAProjectId)).toBe(true);

    // Get project detail as User A
    const detailRes = await GET_PROJECT(
      apiRequest(`/api/projects/${userAProjectId}`, "GET", userACookie),
      { params: Promise.resolve({ projectId: userAProjectId }) },
    );
    expect(detailRes.status).toBe(200);

    // Update project as User A
    const patchRes = await PATCH_PROJECT(
      apiRequest(`/api/projects/${userAProjectId}`, "PATCH", userACookie, {
        name: `Updated App ${runSuffix}`,
        status: "archived",
      }),
      { params: Promise.resolve({ projectId: userAProjectId }) },
    );
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      project: { name: string; status: string };
    };
    expect(patchBody.project.name).toBe(`Updated App ${runSuffix}`);
    expect(patchBody.project.status).toBe("archived");

    // Verify audit logs persisted for create + update
    const logs = await getDb()
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.resourceId, userAProjectId));
    expect(logs.map((entry) => entry.action)).toEqual(
      expect.arrayContaining(["project.created", "project.updated"]),
    );
  });

  it("prevents cross-user listing, reading, modifying, or deleting another user's project", async () => {
    // User B list does not include User A's project
    const listBRes = await LIST_PROJECTS(apiRequest("/api/projects", "GET", userBCookie));
    expect(listBRes.status).toBe(200);
    const listBBody = (await listBRes.json()) as { projects: Array<{ id: string }> };
    expect(listBBody.projects.some((item) => item.id === userAProjectId)).toBe(false);

    const context = { params: Promise.resolve({ projectId: userAProjectId }) };

    const crossGet = await GET_PROJECT(
      apiRequest(`/api/projects/${userAProjectId}`, "GET", userBCookie),
      context,
    );
    expect(crossGet.status).toBe(404);

    const crossPatch = await PATCH_PROJECT(
      apiRequest(`/api/projects/${userAProjectId}`, "PATCH", userBCookie, {
        name: "Cross User Overwrite Attempt",
      }),
      context,
    );
    expect(crossPatch.status).toBe(404);

    const crossDelete = await DELETE_PROJECT(
      apiRequest(`/api/projects/${userAProjectId}`, "DELETE", userBCookie),
      context,
    );
    expect(crossDelete.status).toBe(404);

    // Confirm User A's project remains intact in Neon
    const [persisted] = await getDb()
      .select()
      .from(projects)
      .where(eq(projects.id, userAProjectId))
      .limit(1);
    expect(persisted?.name).toBe(`Updated App ${runSuffix}`);
  });

  it("deletes User A's project while preserving the deletion audit log", async () => {
    const deleteRes = await DELETE_PROJECT(
      apiRequest(`/api/projects/${userAProjectId}`, "DELETE", userACookie),
      { params: Promise.resolve({ projectId: userAProjectId }) },
    );
    expect(deleteRes.status).toBe(200);

    const remaining = await getDb().select().from(projects).where(eq(projects.id, userAProjectId));
    expect(remaining.length).toBe(0);

    const deleteLogs = await getDb()
      .select()
      .from(auditLogs)
      .where(
        and(eq(auditLogs.resourceId, userAProjectId), eq(auditLogs.action, "project.deleted")),
      );
    expect(deleteLogs.length).toBe(1);
  });
});
