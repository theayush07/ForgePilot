import type { EventEmitter as NodeEventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FAKE_SECRET_PASSWORD = "fake-secret-password-999";
const FAKE_DATABASE_URL = `postgresql://neondb_owner:${FAKE_SECRET_PASSWORD}@ep-fake-pooler.example.neon.tech/neondb?sslmode=require`;

const {
  FakePool,
  createdPools,
  mockPoolConstructor,
  mockExecute,
  mockDrizzle,
  mockGetRequiredDatabaseUrl,
} = await vi.hoisted(async () => {
  const { EventEmitter } = await import("node:events");
  const pools: Array<
    NodeEventEmitter & { options: { connectionString: string }; end: ReturnType<typeof vi.fn> }
  > = [];
  const poolConstructor = vi.fn();

  class HoistedFakePool extends EventEmitter {
    readonly options: { connectionString: string };
    readonly end = vi.fn(async () => undefined);

    constructor(config: { connectionString: string }) {
      super();
      poolConstructor(config);
      this.options = config;
      pools.push(this);
    }
  }

  return {
    FakePool: HoistedFakePool,
    createdPools: pools,
    mockPoolConstructor: poolConstructor,
    mockExecute: vi.fn(),
    mockDrizzle: vi.fn(),
    mockGetRequiredDatabaseUrl: vi.fn(),
  };
});

vi.mock("@neondatabase/serverless", () => ({
  Pool: FakePool,
}));

vi.mock("drizzle-orm/neon-serverless", () => ({
  drizzle: (args: { client: InstanceType<typeof FakePool> }) => {
    mockDrizzle(args);
    return {
      execute: mockExecute,
    };
  },
}));

vi.mock("@/lib/env", () => ({
  getRequiredDatabaseUrl: mockGetRequiredDatabaseUrl,
}));

import {
  checkDatabaseConnection,
  closeDatabasePool,
  db,
  getDb,
  sanitizePoolError,
} from "@/server/db";

describe("Pooled Neon client error resilience and lifecycle", () => {
  beforeEach(async () => {
    createdPools.length = 0;
    vi.clearAllMocks();
    mockGetRequiredDatabaseUrl.mockReturnValue(FAKE_DATABASE_URL);
    await closeDatabasePool();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await closeDatabasePool();
  });

  it("registers a pool-level error listener immediately while preserving pool config", () => {
    const client = getDb();

    expect(client).toBeDefined();
    expect(mockPoolConstructor).toHaveBeenCalledTimes(1);
    expect(mockPoolConstructor).toHaveBeenCalledWith({
      connectionString: FAKE_DATABASE_URL,
    });
    expect(createdPools).toHaveLength(1);
    expect(createdPools[0]?.listenerCount("error")).toBe(1);
  });

  it("handles idle client ErrorEvent without unhandled crash and redacts credentials from logs", () => {
    const errorLogSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    getDb();
    const pool = createdPools[0]!;

    // Simulates @neondatabase/serverless idleListener mutating ErrorEvent.client and emitting pool error
    const idleWsErrorEvent = {
      type: "error",
      message: "",
      client: {
        user: "neondb_owner",
        host: "ep-fake-pooler.example.neon.tech",
        config: {
          connectionString: FAKE_DATABASE_URL,
        },
        connectionParameters: {
          password: FAKE_SECRET_PASSWORD,
        },
      },
    };

    expect(() => pool.emit("error", idleWsErrorEvent, idleWsErrorEvent.client)).not.toThrow();

    expect(errorLogSpy).toHaveBeenCalledTimes(1);
    const loggedJson = String(errorLogSpy.mock.calls[0]?.[0] ?? "");
    expect(loggedJson).toContain('"component":"server.db"');
    expect(loggedJson).toContain('"event":"pool.error"');
    expect(loggedJson).toContain('"errorName":"PoolEvent(error)"');
    expect(loggedJson).not.toContain(FAKE_SECRET_PASSWORD);
    expect(loggedJson).not.toContain(FAKE_DATABASE_URL);
    expect(loggedJson).not.toContain("ep-fake-pooler.example.neon.tech");
    expect(loggedJson).not.toContain("connectionString");
  });

  it("sanitizes Error instances that embed connection strings or secret parameters", () => {
    const errorLogSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const scrubbed = sanitizePoolError(
      Object.assign(
        new Error(`Connection lost for ${FAKE_DATABASE_URL} (password=${FAKE_SECRET_PASSWORD})`),
        { code: "ECONNRESET" },
      ),
    );
    expect(scrubbed).toEqual({
      errorName: "Error",
      errorCode: "ECONNRESET",
      errorMessage: "Connection lost for [REDACTED_URL] (password=[REDACTED])",
    });

    getDb();
    const pool = createdPools[0]!;
    pool.emit("error", new Error(`WebSocket disconnect on ${FAKE_DATABASE_URL}`));

    expect(errorLogSpy).toHaveBeenCalledTimes(1);
    const loggedJson = String(errorLogSpy.mock.calls[0]?.[0] ?? "");
    expect(loggedJson).toContain("[REDACTED_URL]");
    expect(loggedJson).not.toContain(FAKE_SECRET_PASSWORD);
    expect(loggedJson).not.toContain("ep-fake-pooler.example.neon.tech");
  });

  it("does not assume recovery on handled pool error and verifies subsequent queries explicitly", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    getDb();
    const pool = createdPools[0]!;
    pool.emit("error", { type: "error" });

    // Handling an idle error must not fabricate health when subsequent query fails
    mockExecute.mockRejectedValueOnce(new Error("Neon backend still unreachable"));
    expect(await checkDatabaseConnection()).toBe(false);

    // Subsequent queries recover cleanly once the pool/backend can execute queries again
    mockExecute.mockResolvedValueOnce({ rows: [{ "?column?": 1 }] });
    expect(await checkDatabaseConnection()).toBe(true);

    mockExecute.mockResolvedValueOnce({ rows: [{ ok: true }] });
    await expect(db.execute({} as never)).resolves.toEqual({ rows: [{ ok: true }] });
  });

  it("preserves singleton cleanup and re-attaches error listener when reinitialized", async () => {
    getDb();
    expect(getDb()).toBe(getDb());
    expect(createdPools).toHaveLength(1);

    await closeDatabasePool();
    expect(createdPools[0]?.end).toHaveBeenCalledTimes(1);

    getDb();
    expect(createdPools).toHaveLength(2);
    expect(createdPools[1]?.listenerCount("error")).toBe(1);
  });

  it("attaches compatible listener on actual @neondatabase/serverless Pool instance without crashing on emit", async () => {
    const actualNeon = await vi.importActual<typeof import("@neondatabase/serverless")>(
      "@neondatabase/serverless",
    );
    const errorLogSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const realPool = new actualNeon.Pool({ connectionString: FAKE_DATABASE_URL });

    try {
      realPool.on("error", (err: unknown) => {
        const sanitized = sanitizePoolError(err);
        console.error(JSON.stringify({ sanitized }));
      });
      const emitResult = realPool.emit("error", {
        type: "error",
        client: { config: { connectionString: FAKE_DATABASE_URL } },
      } as unknown as Error);

      expect(emitResult).toBe(true);
      expect(errorLogSpy).toHaveBeenCalledTimes(1);
      expect(String(errorLogSpy.mock.calls[0]?.[0])).not.toContain(FAKE_SECRET_PASSWORD);
    } finally {
      await realPool.end();
    }
  });
});
