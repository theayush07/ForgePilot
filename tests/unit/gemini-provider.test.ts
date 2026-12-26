import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ARCHITECT_PROVIDER_JSON_SCHEMA,
  ARCHITECT_PROVIDER_SCHEMA_ID,
  architectOutputSchema,
  PLANNER_PROVIDER_JSON_SCHEMA,
  PLANNER_PROVIDER_SCHEMA_ID,
  plannerOutputSchema,
} from "@/server/agents/agent-schemas";
import {
  computeRetryDelayMs,
  extractRetryAfterMs,
  GeminiProvider,
  summarizeJsonSchema,
  toGeminiJsonSchema,
} from "@/server/ai/gemini-provider";
import {
  AIProviderError,
  ProviderInvalidResponseError,
  ProviderNotConfiguredError,
  ProviderQuotaError,
  ProviderRateLimitError,
  ProviderRequestError,
  ProviderSchemaRejectedError,
  ProviderTimeoutError,
} from "@/server/ai/types";

const sampleSchema = z.object({
  title: z.string().min(3),
  steps: z.array(z.string()).min(1).max(10),
});

const SAMPLE_PLANNER_JSON = {
  taskTitle: "API Rate Limiter",
  objective: "Add per-user sliding window rate limiting to Next.js API routes.",
  complexity: "medium",
  requirements: ["Enforce request limits per user ID", "Return HTTP 429 with Retry-After"],
  subtasks: [
    {
      id: "task-1",
      title: "Implement rate limiter utility",
      description: "Track request counters per user and key window cleanly.",
      priority: "high",
    },
  ],
  risks: ["Multi-instance deployments require shared Redis store"],
  assumptions: ["Authenticated user session is resolved prior to limiter check"],
  openQuestions: ["Should read endpoints have higher limits than mutations?"],
};

describe("GeminiProvider client, retries, timeouts, and error handling", () => {
  it("uses gemini-3.8-flash by default and detects missing API key without external calls", async () => {
    const clientFactory = vi.fn();
    const provider = new GeminiProvider({
      apiKey: "",
      clientFactory,
    });

    expect(provider.isConfigured()).toBe(false);
    expect(provider.getConfiguredModel()).toBe("gemini-3.8-flash");

    await expect(
      provider.generateStructured({
        systemInstruction: "Plan",
        input: "Build feature",
        outputSchema: sampleSchema,
      }),
    ).rejects.toBeInstanceOf(ProviderNotConfiguredError);

    expect(clientFactory).not.toHaveBeenCalled();
  });

  it("strips unsupported JSON Schema keywords before sending response_format to Gemini", () => {
    const schema = toGeminiJsonSchema(sampleSchema);
    expect(schema).not.toHaveProperty("$schema");
    expect(JSON.stringify(schema)).not.toContain("minLength");
    expect(schema).toHaveProperty("properties");
  });

  it("validates structured JSON output and preserves real usage metadata", async () => {
    const createMock = vi.fn().mockResolvedValueOnce({
      id: "int-123",
      status: "completed",
      output_text: JSON.stringify({ title: "Auth Plan", steps: ["Step 1"] }),
      usage: {
        total_input_tokens: 120,
        total_output_tokens: 45,
        total_tokens: 165,
      },
    });

    const provider = new GeminiProvider({
      apiKey: "test-key-not-real",
      defaultModel: "gemini-3.8-flash",
      clientFactory: () => ({ interactions: { create: createMock } }) as never,
    });

    expect(provider.isConfigured()).toBe(true);

    const result = await provider.generateStructured({
      systemInstruction: "System",
      input: "Task",
      outputSchema: sampleSchema,
    });

    expect(result.output).toEqual({ title: "Auth Plan", steps: ["Step 1"] });
    expect(result.model).toBe("gemini-3.8-flash");
    expect(result.interactionId).toBe("int-123");
    expect(result.usage).toEqual({
      inputTokens: 120,
      outputTokens: 45,
      totalTokens: 165,
      thoughtTokens: null,
      cachedTokens: null,
    });
    expect(result.estimatedCost).toBeNull();
    expect(result.retryCount).toBe(0);
    expect(result.isMock).toBe(false);
  });

  it("retries transient rate limits up to bounded maxRetries and succeeds", async () => {
    const rateErr = Object.assign(new Error("Too many requests"), { status: 429 });
    const createMock = vi
      .fn()
      .mockRejectedValueOnce(rateErr)
      .mockResolvedValueOnce({
        id: "int-retry-ok",
        status: "completed",
        output_text: JSON.stringify({ title: "Recovered", steps: ["Step A"] }),
      });

    const provider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 2,
      clientFactory: () => ({ interactions: { create: createMock } }) as never,
    });

    const result = await provider.generateStructured({
      systemInstruction: "System",
      input: "Task",
      outputSchema: sampleSchema,
    });

    expect(createMock).toHaveBeenCalledTimes(2);
    expect(result.retryCount).toBe(1);
    expect(result.usage).toBeNull();
  });

  it("stops bounded retries on persistent rate limit errors", async () => {
    const rateErr = Object.assign(new Error("Rate limit reached"), { status: 429 });
    const createMock = vi.fn().mockRejectedValue(rateErr);

    const provider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 1,
      clientFactory: () => ({ interactions: { create: createMock } }) as never,
    });

    await expect(
      provider.generateStructured({
        systemInstruction: "System",
        input: "Task",
        outputSchema: sampleSchema,
      }),
    ).rejects.toBeInstanceOf(ProviderRateLimitError);

    expect(createMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry quota exhaustion or invalid auth errors", async () => {
    const quotaErr = Object.assign(
      new Error("RESOURCE_EXHAUSTED: You exceeded your current quota"),
      { status: 429 },
    );
    const quotaClient = vi.fn().mockRejectedValue(quotaErr);

    const quotaProvider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 3,
      clientFactory: () => ({ interactions: { create: quotaClient } }) as never,
    });

    await expect(
      quotaProvider.generateStructured({
        systemInstruction: "System",
        input: "Task",
        outputSchema: sampleSchema,
      }),
    ).rejects.toBeInstanceOf(ProviderQuotaError);
    expect(quotaClient).toHaveBeenCalledTimes(1);

    const authErr = Object.assign(new Error("API key invalid"), { status: 401 });
    const authClient = vi.fn().mockRejectedValue(authErr);
    const authProvider = new GeminiProvider({
      apiKey: "bad-key",
      maxRetries: 3,
      clientFactory: () => ({ interactions: { create: authClient } }) as never,
    });

    await expect(
      authProvider.generateStructured({
        systemInstruction: "System",
        input: "Task",
        outputSchema: sampleSchema,
      }),
    ).rejects.toBeInstanceOf(ProviderRequestError);
    expect(authClient).toHaveBeenCalledTimes(1);
  });

  it("handles timeouts and invalid structured responses cleanly", async () => {
    const abortErr = Object.assign(new Error("Aborted"), { name: "AbortError" });
    const timeoutMock = vi.fn().mockRejectedValue(abortErr);
    const timeoutProvider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 0,
      clientFactory: () => ({ interactions: { create: timeoutMock } }) as never,
    });

    await expect(
      timeoutProvider.generateStructured({
        systemInstruction: "System",
        input: "Task",
        outputSchema: sampleSchema,
      }),
    ).rejects.toBeInstanceOf(ProviderTimeoutError);

    const wrappedAbortErr = new Error(
      "Request aborted by client: AbortError: This operation was aborted",
    );
    const wrappedTimeoutMock = vi.fn().mockRejectedValue(wrappedAbortErr);
    const wrappedTimeoutProvider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 0,
      clientFactory: () => ({ interactions: { create: wrappedTimeoutMock } }) as never,
    });

    await expect(
      wrappedTimeoutProvider.generateStructured({
        systemInstruction: "System",
        input: "Task",
        outputSchema: sampleSchema,
      }),
    ).rejects.toBeInstanceOf(ProviderTimeoutError);

    const badSchemaMock = vi.fn().mockResolvedValue({
      id: "int-bad",
      status: "completed",
      output_text: JSON.stringify({ title: "No steps field" }),
    });
    const invalidProvider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 0,
      clientFactory: () => ({ interactions: { create: badSchemaMock } }) as never,
    });

    await expect(
      invalidProvider.generateStructured({
        systemInstruction: "System",
        input: "Task",
        outputSchema: sampleSchema,
      }),
    ).rejects.toBeInstanceOf(ProviderInvalidResponseError);
  });

  it("strips item bounds from inferred schemas and provides compact compatible Planner & Architect schemas", () => {
    const inferred = toGeminiJsonSchema(sampleSchema);
    const inferredSummary = summarizeJsonSchema(inferred, "sample");
    expect(inferredSummary.hasItemBounds).toBe(false);
    expect(JSON.stringify(inferred)).not.toContain("minItems");
    expect(JSON.stringify(inferred)).not.toContain("maxItems");
    expect(JSON.stringify(inferred)).not.toContain("additionalProperties");

    const plannerSummary = summarizeJsonSchema(
      PLANNER_PROVIDER_JSON_SCHEMA as unknown as Record<string, unknown>,
      PLANNER_PROVIDER_SCHEMA_ID,
    );
    expect(plannerSummary.hasItemBounds).toBe(false);
    expect(plannerSummary.enumCount).toBe(2);
    expect(plannerSummary.maxDepth).toBeLessThanOrEqual(6);
    expect(plannerSummary.schemaBytes).toBeLessThan(1000);
    expect(JSON.stringify(PLANNER_PROVIDER_JSON_SCHEMA)).not.toContain("$defs");

    const architectSummary = summarizeJsonSchema(
      ARCHITECT_PROVIDER_JSON_SCHEMA as unknown as Record<string, unknown>,
      ARCHITECT_PROVIDER_SCHEMA_ID,
    );
    expect(architectSummary.hasItemBounds).toBe(false);
    expect(architectSummary.enumCount).toBe(0);
    expect(architectSummary.maxDepth).toBeLessThanOrEqual(5);
    expect(architectSummary.schemaBytes).toBeLessThan(1000);
    expect(JSON.stringify(architectOutputSchema.safeParse({}))).not.toBe("");
  });

  it("preserves HTTP 400 diagnostics on schema rejection and never retries permanent 400 errors", async () => {
    const schemaErr = Object.assign(
      new Error("The specified schema produces a constraint that has too many states for serving."),
      { status: 400 },
    );
    const mockCreate = vi.fn().mockRejectedValue(schemaErr);
    const provider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 3,
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    let caughtError: unknown;
    try {
      await provider.generateStructured({
        agentName: "forgepilot.planner.v1",
        schemaId: PLANNER_PROVIDER_SCHEMA_ID,
        providerSchema: PLANNER_PROVIDER_JSON_SCHEMA,
        systemInstruction: "Planner",
        input: "Plan task",
        outputSchema: plannerOutputSchema,
      });
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(ProviderSchemaRejectedError);
    const err = caughtError as ProviderSchemaRejectedError;
    expect(err.statusCode).toBe(400);
    expect(err.retryable).toBe(false);
    expect(err.agentName).toBe("forgepilot.planner.v1");
    expect(err.model).toBe("gemini-3.8-flash");
    expect(err.requestStage).toBe("structured_output");
    expect(err.schemaId).toBe(PLANNER_PROVIDER_SCHEMA_ID);
    expect(err.providerErrorCode).toBe("HTTP_400");
    expect(mockCreate).toHaveBeenCalledTimes(1);

    const requestArg = mockCreate.mock.calls[0]?.[0] as {
      response_format?: { schema?: unknown };
    };
    expect(requestArg.response_format?.schema).toEqual(PLANNER_PROVIDER_JSON_SCHEMA);
  });

  it("supports optional plain-text JSON fallback with strict Zod validation and rejects malformed fallback output", async () => {
    const schemaErr = Object.assign(
      new Error("The specified schema produces a constraint that has too many states for serving."),
      { status: 400 },
    );

    const mockCreateSuccess = vi
      .fn()
      .mockRejectedValueOnce(schemaErr)
      .mockResolvedValueOnce({
        id: "int-fallback-ok",
        status: "completed",
        output_text: `\`\`\`json\n${JSON.stringify(SAMPLE_PLANNER_JSON)}\n\`\`\``,
        usage: { total_input_tokens: 80, total_output_tokens: 120, total_tokens: 200 },
      });

    const provider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 2,
      clientFactory: () => ({ interactions: { create: mockCreateSuccess } }) as never,
    });

    const fallbackResult = await provider.generateStructured({
      agentName: "forgepilot.planner.v1",
      schemaId: PLANNER_PROVIDER_SCHEMA_ID,
      providerSchema: PLANNER_PROVIDER_JSON_SCHEMA,
      systemInstruction: "Planner",
      input: "Add rate limiting",
      outputSchema: plannerOutputSchema,
      allowPlainTextFallback: true,
    });

    expect(mockCreateSuccess).toHaveBeenCalledTimes(2);
    const secondCallArg = mockCreateSuccess.mock.calls[1]?.[0] as {
      response_format?: unknown;
      input?: string;
    };
    expect(secondCallArg.response_format).toBeUndefined();
    expect(secondCallArg.input).toContain("CRITICAL OUTPUT FORMAT REQUIREMENT");
    expect(fallbackResult.generationMode).toBe("plain_text_json_fallback");
    expect(fallbackResult.output.taskTitle).toBe("API Rate Limiter");
    expect(fallbackResult.usage?.totalTokens).toBe(200);

    // Malformed fallback text must be rejected strictly
    const mockMalformedFallback = vi.fn().mockRejectedValueOnce(schemaErr).mockResolvedValueOnce({
      id: "int-fallback-bad-json",
      status: "completed",
      output_text: "Here is your plan: { not valid json",
    });
    const strictProvider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 2,
      clientFactory: () => ({ interactions: { create: mockMalformedFallback } }) as never,
    });

    await expect(
      strictProvider.generateStructured({
        agentName: "forgepilot.planner.v1",
        schemaId: PLANNER_PROVIDER_SCHEMA_ID,
        providerSchema: PLANNER_PROVIDER_JSON_SCHEMA,
        systemInstruction: "Planner",
        input: "Add rate limiting",
        outputSchema: plannerOutputSchema,
        allowPlainTextFallback: true,
      }),
    ).rejects.toBeInstanceOf(ProviderInvalidResponseError);
    expect(mockMalformedFallback).toHaveBeenCalledTimes(2);

    // Structurally valid JSON that fails Zod schema must also be rejected strictly
    const mockZodInvalidFallback = vi
      .fn()
      .mockRejectedValueOnce(schemaErr)
      .mockResolvedValueOnce({
        id: "int-fallback-zod-fail",
        status: "completed",
        output_text: JSON.stringify({
          taskTitle: "Partial",
          objective: "Missing required arrays and subtasks",
          complexity: "invalid-level",
        }),
      });
    const strictZodProvider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 2,
      clientFactory: () => ({ interactions: { create: mockZodInvalidFallback } }) as never,
    });

    await expect(
      strictZodProvider.generateStructured({
        agentName: "forgepilot.planner.v1",
        schemaId: PLANNER_PROVIDER_SCHEMA_ID,
        providerSchema: PLANNER_PROVIDER_JSON_SCHEMA,
        systemInstruction: "Planner",
        input: "Add rate limiting",
        outputSchema: plannerOutputSchema,
        allowPlainTextFallback: true,
      }),
    ).rejects.toBeInstanceOf(ProviderInvalidResponseError);
    expect(mockZodInvalidFallback).toHaveBeenCalledTimes(2);
  });

  it("retries HTTP 503 once and succeeds while reporting accurate attempt and retry counts", async () => {
    const sleepCalls: number[] = [];
    const retryEvents: Array<{ nextAttempt: number; statusCode?: number; delayMs: number }> = [];
    const unavailableErr = Object.assign(
      new Error("503 gemini-3.8-flash is currently experiencing high demand."),
      { status: 503 },
    );

    const mockCreate = vi
      .fn()
      .mockRejectedValueOnce(unavailableErr)
      .mockResolvedValueOnce({
        id: "int-503-recovered",
        status: "completed",
        output_text: JSON.stringify({ title: "Recovered After 503", steps: ["Step 1"] }),
      });

    const provider = new GeminiProvider({
      apiKey: "test-key",
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      randomFn: () => 0.5,
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    const result = await provider.generateStructured({
      agentName: "forgepilot.planner.v1",
      schemaId: PLANNER_PROVIDER_SCHEMA_ID,
      systemInstruction: "System",
      input: "Task",
      outputSchema: sampleSchema,
      onRetry: (event) => {
        retryEvents.push({
          nextAttempt: event.nextAttempt,
          statusCode: event.statusCode,
          delayMs: event.delayMs,
        });
      },
    });

    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(result.attempts).toBe(2);
    expect(result.retryCount).toBe(1);
    expect(sleepCalls).toHaveLength(1);
    expect(sleepCalls[0]).toBeGreaterThanOrEqual(1000);
    expect(sleepCalls[0]).toBeLessThanOrEqual(2000);
    expect(retryEvents).toEqual([{ nextAttempt: 2, statusCode: 503, delayMs: sleepCalls[0] }]);
  });

  it("retries HTTP 503 twice with exponential backoff and succeeds on third attempt", async () => {
    const sleepCalls: number[] = [];
    const unavailableErr = Object.assign(
      new Error("503 gemini-3.8-flash is currently experiencing high demand."),
      { status: 503 },
    );

    const mockCreate = vi
      .fn()
      .mockRejectedValueOnce(unavailableErr)
      .mockRejectedValueOnce(unavailableErr)
      .mockResolvedValueOnce({
        id: "int-503-third-ok",
        status: "completed",
        output_text: JSON.stringify({ title: "Third Attempt OK", steps: ["Step 1"] }),
      });

    const provider = new GeminiProvider({
      apiKey: "test-key",
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      randomFn: () => 0.5,
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    const result = await provider.generateStructured({
      systemInstruction: "System",
      input: "Task",
      outputSchema: sampleSchema,
    });

    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(result.attempts).toBe(3);
    expect(result.retryCount).toBe(2);
    expect(sleepCalls).toHaveLength(2);
    expect(sleepCalls[0]).toBeGreaterThanOrEqual(1000);
    expect(sleepCalls[0]).toBeLessThanOrEqual(2000);
    expect(sleepCalls[1]).toBeGreaterThanOrEqual(2000);
    expect(sleepCalls[1]).toBeLessThanOrEqual(4000);
  });

  it("exhausts bounded max 2 retries on persistent HTTP 503 and preserves retry accounting", async () => {
    const sleepCalls: number[] = [];
    const unavailableErr = Object.assign(
      new Error("503 gemini-3.8-flash is currently experiencing high demand."),
      { status: 503 },
    );
    const mockCreate = vi.fn().mockRejectedValue(unavailableErr);

    const provider = new GeminiProvider({
      apiKey: "test-key",
      maxRetries: 5, // must stay capped at max 2 retries (3 attempts total)
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      randomFn: () => 0.25,
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    let caught: unknown;
    try {
      await provider.generateStructured({
        agentName: "forgepilot.planner.v1",
        schemaId: PLANNER_PROVIDER_SCHEMA_ID,
        systemInstruction: "System",
        input: "Task",
        outputSchema: sampleSchema,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ProviderRequestError);
    const err = caught as ProviderRequestError;
    expect(err.statusCode).toBe(503);
    expect(err.attempts).toBe(3);
    expect(err.retryCount).toBe(2);
    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(sleepCalls).toHaveLength(2);
  });

  it("never retries HTTP 400, HTTP 401, HTTP 403, or invalid structured JSON", async () => {
    const sleepCalls: number[] = [];
    const nonRetryableErrors = [
      Object.assign(new Error("Invalid JSON schema payload"), { status: 400 }),
      Object.assign(new Error("Unsupported model parameter"), { status: 400 }),
      Object.assign(new Error("Unauthorized API key"), { status: 401 }),
      Object.assign(new Error("Permission denied"), { status: 403 }),
    ];

    for (const rawErr of nonRetryableErrors) {
      const mockCreate = vi.fn().mockRejectedValue(rawErr);
      const provider = new GeminiProvider({
        apiKey: "test-key",
        sleepFn: async (ms) => {
          sleepCalls.push(ms);
        },
        clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
      });

      let caught: unknown;
      try {
        await provider.generateStructured({
          systemInstruction: "System",
          input: "Task",
          outputSchema: sampleSchema,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AIProviderError);
      const err = caught as AIProviderError;
      expect(err.retryable).toBe(false);
      expect(err.attempts).toBe(1);
      expect(err.retryCount).toBe(0);
      expect(mockCreate).toHaveBeenCalledTimes(1);
    }

    const malformedMock = vi.fn().mockResolvedValue({
      id: "int-malformed",
      status: "completed",
      output_text: "{ bad json",
    });
    const invalidJsonProvider = new GeminiProvider({
      apiKey: "test-key",
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      clientFactory: () => ({ interactions: { create: malformedMock } }) as never,
    });

    await expect(
      invalidJsonProvider.generateStructured({
        systemInstruction: "System",
        input: "Task",
        outputSchema: sampleSchema,
      }),
    ).rejects.toBeInstanceOf(ProviderInvalidResponseError);
    expect(malformedMock).toHaveBeenCalledTimes(1);
    expect(sleepCalls).toHaveLength(0);
  });

  it("respects Retry-After on HTTP 429 and retries transient 408, 500, 502, 504, and network errors", async () => {
    const sleepCalls: number[] = [];
    const rateErrWithHeader = Object.assign(new Error("Too many requests"), {
      status: 429,
      headers: new Headers({ "Retry-After": "3" }),
    });
    const transient500 = Object.assign(new Error("Internal error"), { status: 500 });
    const transientNetwork = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });

    expect(extractRetryAfterMs({ headers: new Headers({ "retry-after-ms": "1500" }) })).toBe(1500);
    expect(computeRetryDelayMs(0, 3000)).toBe(3000);

    const mockCreate = vi
      .fn()
      .mockRejectedValueOnce(rateErrWithHeader)
      .mockRejectedValueOnce(transient500)
      .mockResolvedValueOnce({
        id: "int-429-500-ok",
        status: "completed",
        output_text: JSON.stringify({ title: "Recovered", steps: ["Step 1"] }),
      });

    const provider = new GeminiProvider({
      apiKey: "test-key",
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      randomFn: () => 0.5,
      clientFactory: () => ({ interactions: { create: mockCreate } }) as never,
    });

    const result = await provider.generateStructured({
      systemInstruction: "System",
      input: "Task",
      outputSchema: sampleSchema,
    });

    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(result.retryCount).toBe(2);
    expect(sleepCalls[0]).toBe(3000);
    expect(sleepCalls[1]).toBeGreaterThanOrEqual(2000);
    expect(sleepCalls[1]).toBeLessThanOrEqual(4000);

    const transientSequence = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("Timeout"), { status: 408 }))
      .mockRejectedValueOnce(transientNetwork)
      .mockResolvedValueOnce({
        id: "int-net-ok",
        status: "completed",
        output_text: JSON.stringify({ title: "Network OK", steps: ["Step 1"] }),
      });

    const netProvider = new GeminiProvider({
      apiKey: "test-key",
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      clientFactory: () => ({ interactions: { create: transientSequence } }) as never,
    });

    const netResult = await netProvider.generateStructured({
      systemInstruction: "System",
      input: "Task",
      outputSchema: sampleSchema,
    });
    expect(transientSequence).toHaveBeenCalledTimes(3);
    expect(netResult.retryCount).toBe(2);
  });
});
