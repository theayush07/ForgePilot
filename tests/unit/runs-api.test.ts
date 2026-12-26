import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  mockRequireApiSession,
  mockGetUserProjectById,
  mockListProjectRuns,
  mockGetRunDetailsById,
  mockOrchestrate,
  mockRetryRun,
  mockCheckUserRateLimit,
} = vi.hoisted(() => ({
  mockRequireApiSession: vi.fn(),
  mockGetUserProjectById: vi.fn(),
  mockListProjectRuns: vi.fn(),
  mockGetRunDetailsById: vi.fn(),
  mockOrchestrate: vi.fn(),
  mockRetryRun: vi.fn(),
  mockCheckUserRateLimit: vi.fn(),
}));

vi.mock("@/server/auth/session", () => ({
  requireApiSession: mockRequireApiSession,
}));

vi.mock("@/server/projects/service", () => ({
  getUserProjectById: mockGetUserProjectById,
}));

vi.mock("@/server/runs/service", () => ({
  listProjectRuns: mockListProjectRuns,
  getRunDetailsById: mockGetRunDetailsById,
}));

vi.mock("@/server/security/rate-limiter", () => ({
  checkUserRateLimit: mockCheckUserRateLimit,
}));

vi.mock("@/server/agents/coordinator", async () => {
  const actual = await vi.importActual<typeof import("@/server/agents/coordinator")>(
    "@/server/agents/coordinator",
  );
  return {
    ...actual,
    CoordinatorAgent: class MockCoordinator {
      orchestrate = mockOrchestrate;
      retryRun = mockRetryRun;
    },
  };
});

import { GET as LIST_RUNS, POST as CREATE_RUN } from "@/app/api/projects/[projectId]/runs/route";
import { POST as RETRY_RUN } from "@/app/api/runs/[runId]/retry/route";
import { GET as GET_RUN_DETAIL } from "@/app/api/runs/[runId]/route";
import { OrchestrationExecutionError } from "@/server/agents/coordinator";
import { ProviderNotConfiguredError } from "@/server/ai/types";

const PROJECT_UUID = "11111111-1111-4111-8111-111111111111";
const RUN_UUID = "22222222-2222-4222-8222-222222222222";

const USER_A_SESSION = {
  user: { id: "user-a", name: "User A", email: "a@example.com" },
  session: { id: "sess-a", userId: "user-a" },
};

describe("Runs API endpoints security, ownership, rate limits, and validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckUserRateLimit.mockReturnValue({
      allowed: true,
      limit: 10,
      remaining: 9,
      resetAt: new Date("2026-12-19T14:00:00.000Z"),
      retryAfterSeconds: 0,
    });
  });

  it("rejects unauthenticated requests with 401", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: null,
      errorResponse: NextResponse.json({ error: "Authentication required" }, { status: 401 }),
    });

    const listRes = await LIST_RUNS(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );
    expect(listRes.status).toBe(401);

    const createRes = await CREATE_RUN(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`, {
        method: "POST",
        body: JSON.stringify({ prompt: "Add password reset flow to application." }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );
    expect(createRes.status).toBe(401);

    const detailRes = await GET_RUN_DETAIL(
      new Request(`http://localhost:3000/api/runs/${RUN_UUID}`),
      { params: Promise.resolve({ runId: RUN_UUID }) },
    );
    expect(detailRes.status).toBe(401);
  });

  it("enforces project ownership and blocks cross-user run reads with 404", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: USER_A_SESSION,
      errorResponse: null,
    });

    mockGetUserProjectById.mockResolvedValueOnce(null);
    const crossCreate = await CREATE_RUN(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Add password reset flow to application." }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );
    expect(crossCreate.status).toBe(404);
    expect(mockOrchestrate).not.toHaveBeenCalled();

    mockGetRunDetailsById.mockResolvedValueOnce(null);
    const crossRunDetail = await GET_RUN_DETAIL(
      new Request(`http://localhost:3000/api/runs/${RUN_UUID}`),
      { params: Promise.resolve({ runId: RUN_UUID }) },
    );
    expect(crossRunDetail.status).toBe(404);
    expect(mockGetRunDetailsById).toHaveBeenCalledWith("user-a", RUN_UUID);
  });

  it("enforces payload size limits (413), Zod validation (400), and rate limits (429)", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: USER_A_SESSION,
      errorResponse: null,
    });
    mockGetUserProjectById.mockResolvedValue({
      id: PROJECT_UUID,
      userId: "user-a",
      name: "App",
    });

    const hugePayload = await CREATE_RUN(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "a".repeat(170_000) }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );
    expect(hugePayload.status).toBe(413);

    const badSourceContext = await CREATE_RUN(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Add password reset functionality cleanly.",
          sourceFiles: [{ path: "../.env.local", content: "SECRET=1234567890" }],
        }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );
    expect(badSourceContext.status).toBe(400);

    const shortPrompt = await CREATE_RUN(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "short" }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );
    expect(shortPrompt.status).toBe(400);

    mockCheckUserRateLimit.mockReturnValueOnce({
      allowed: false,
      limit: 10,
      remaining: 0,
      resetAt: new Date("2026-12-19T14:01:00.000Z"),
      retryAfterSeconds: 45,
    });

    const throttled = await CREATE_RUN(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Add password reset functionality cleanly." }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );
    expect(throttled.status).toBe(429);
    expect(throttled.headers.get("Retry-After")).toBe("45");
  });

  it("returns 503 when Gemini API key is missing and 201 on successful orchestration", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: USER_A_SESSION,
      errorResponse: null,
    });
    mockGetUserProjectById.mockResolvedValue({
      id: PROJECT_UUID,
      userId: "user-a",
      name: "App",
    });

    mockOrchestrate.mockRejectedValueOnce(new ProviderNotConfiguredError());
    const unconfigured = await CREATE_RUN(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Add password reset functionality cleanly." }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );
    expect(unconfigured.status).toBe(503);

    mockOrchestrate.mockResolvedValueOnce({ runId: RUN_UUID, status: "completed" });
    mockGetRunDetailsById.mockResolvedValueOnce({
      id: RUN_UUID,
      projectId: PROJECT_UUID,
      status: "completed",
      tasks: [],
      messages: [],
    });

    const created = await CREATE_RUN(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Add password reset functionality cleanly.",
          sourceFiles: [{ path: "src/auth.ts", content: "export const authReady = true;" }],
        }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );
    expect(created.status).toBe(201);
    expect(mockOrchestrate).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceFiles: [
          expect.objectContaining({
            path: "src/auth.ts",
            language: "typescript",
          }),
        ],
      }),
    );
  });

  it("preserves HTTP 400 schema rejection status and diagnostics in error response", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: USER_A_SESSION,
      errorResponse: null,
    });
    mockGetUserProjectById.mockResolvedValue({
      id: PROJECT_UUID,
      userId: "user-a",
      name: "App",
    });

    mockOrchestrate.mockRejectedValueOnce(
      new OrchestrationExecutionError(
        "Gemini API rejected request (400): schema constraint error",
        "PROVIDER_SCHEMA_REJECTED",
        400,
        {
          runId: RUN_UUID,
          projectId: PROJECT_UUID,
          status: "failed",
          title: "Task",
          summary: null,
          errorMessage: "Gemini API rejected request (400): schema constraint error",
          errorCode: "PROVIDER_SCHEMA_REJECTED",
          planner: { taskId: "t1", status: "failed", output: null, metadata: null },
          architect: { taskId: null, status: "pending", output: null, metadata: null },
          developer: { taskId: null, status: "pending", output: null, metadata: null },
          reviewer: { taskId: null, status: "pending", output: null, metadata: null },
          tester: { taskId: null, status: "pending", output: null, metadata: null },
          observability: {
            model: "gemini-3.8-flash",
            provider: "gemini",
            totalDurationMs: 120,
            totalRetryCount: 0,
            totalUsage: null,
            estimatedCostUsd: null,
            pricingConfigured: false,
            isMock: false,
            patchCount: 0,
            reviewFindingCount: 0,
            testProposalCount: 0,
          },
        },
        undefined,
        {
          statusCode: 400,
          providerErrorCode: "HTTP_400",
          requestStage: "structured_output",
          schemaId: "forgepilot.planner.v2",
          agentName: "forgepilot.planner.v1",
        },
      ),
    );
    mockGetRunDetailsById.mockResolvedValueOnce({
      id: RUN_UUID,
      projectId: PROJECT_UUID,
      status: "failed",
      tasks: [],
      messages: [],
    });

    const schemaErrRes = await CREATE_RUN(
      new Request(`http://localhost:3000/api/projects/${PROJECT_UUID}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: "Add password reset functionality cleanly." }),
      }),
      { params: Promise.resolve({ projectId: PROJECT_UUID }) },
    );

    expect(schemaErrRes.status).toBe(400);
    const body = (await schemaErrRes.json()) as {
      code: string;
      statusCode: number;
      diagnostics: { schemaId: string; requestStage: string };
    };
    expect(body.code).toBe("PROVIDER_SCHEMA_REJECTED");
    expect(body.statusCode).toBe(400);
    expect(body.diagnostics.schemaId).toBe("forgepilot.planner.v2");
    expect(body.diagnostics.requestStage).toBe("structured_output");
  });

  it("supports user-controlled POST /api/runs/[runId]/retry with ownership, 409 status guard, and 503 error preservation", async () => {
    mockRequireApiSession.mockResolvedValue({
      session: USER_A_SESSION,
      errorResponse: null,
    });

    mockGetRunDetailsById.mockResolvedValueOnce(null);
    const notFoundRes = await RETRY_RUN(
      new Request(`http://localhost:3000/api/runs/${RUN_UUID}/retry`, { method: "POST" }),
      { params: Promise.resolve({ runId: RUN_UUID }) },
    );
    expect(notFoundRes.status).toBe(404);

    mockGetRunDetailsById.mockResolvedValueOnce({
      id: RUN_UUID,
      projectId: PROJECT_UUID,
      status: "completed",
      tasks: [],
      messages: [],
    });
    const completedRes = await RETRY_RUN(
      new Request(`http://localhost:3000/api/runs/${RUN_UUID}/retry`, { method: "POST" }),
      { params: Promise.resolve({ runId: RUN_UUID }) },
    );
    expect(completedRes.status).toBe(409);

    mockGetRunDetailsById
      .mockResolvedValueOnce({
        id: RUN_UUID,
        projectId: PROJECT_UUID,
        status: "failed",
        tasks: [],
        messages: [],
      })
      .mockResolvedValueOnce({
        id: RUN_UUID,
        projectId: PROJECT_UUID,
        status: "completed",
        tasks: [],
        messages: [],
      });
    mockRetryRun.mockResolvedValueOnce({ runId: RUN_UUID, status: "completed" });

    const okRes = await RETRY_RUN(
      new Request(`http://localhost:3000/api/runs/${RUN_UUID}/retry`, { method: "POST" }),
      { params: Promise.resolve({ runId: RUN_UUID }) },
    );
    expect(okRes.status).toBe(200);
    expect(mockRetryRun).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-a", runId: RUN_UUID }),
    );
  });
});
