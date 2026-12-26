import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/server/db", () => ({
  getDb: vi.fn(() => ({})),
}));

import { createAuthInstance } from "@/server/auth";
import {
  ConsoleDevEmailProvider,
  ResendHttpEmailProvider,
  WebhookEmailDeliveryProvider,
  resolveEmailDeliveryProvider,
  sendVerificationEmail,
} from "@/server/notifications/email";

describe("Email delivery adapters and Better Auth verification policy", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("enforces requireEmailVerification=true in production and false in local development", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "test-secret-with-more-than-thirty-two-bytes-123456");
    vi.stubEnv("BETTER_AUTH_URL", "https://forgepilot.example.test");
    vi.stubEnv("APP_URL", "https://forgepilot.example.test");

    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("EMAIL_PROVIDER", "");
    vi.stubEnv("EMAIL_FROM", "");
    vi.stubEnv("RESEND_API_KEY", "");
    vi.stubEnv("EMAIL_WEBHOOK_URL", "");
    const devAuth = createAuthInstance();
    expect(devAuth.options.emailAndPassword?.requireEmailVerification).toBe(false);
    expect(devAuth.options.emailVerification?.sendOnSignUp).toBe(false);

    vi.stubEnv("NODE_ENV", "production");
    const prodAuth = createAuthInstance();
    expect(prodAuth.options.emailAndPassword?.requireEmailVerification).toBe(true);
    expect(prodAuth.options.emailVerification?.sendOnSignUp).toBe(true);
    expect(prodAuth.options.emailVerification?.autoSignInAfterVerification).toBe(true);
  });

  it("sends verification emails via mocked Resend REST API without leaking secrets", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ id: "email_resend_123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const provider = new ResendHttpEmailProvider({
      apiKey: "re_secret_test_key_value",
      from: "ForgePilot <noreply@forgepilot.example.test>",
      fetchFn: fetchMock,
    });

    const result = await sendVerificationEmail(
      {
        to: "ada@example.test",
        userName: "Ada <Lovelace>",
        verificationUrl: "https://forgepilot.example.test/api/auth/verify-email?token=abc&next=/",
      },
      provider,
    );

    expect(result).toEqual({
      delivered: true,
      provider: "resend",
      messageId: "email_resend_123",
    });

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({
      Authorization: "Bearer re_secret_test_key_value",
      "Content-Type": "application/json",
    });

    const body = JSON.parse(String(init?.body)) as {
      from: string;
      to: string[];
      subject: string;
      html: string;
    };
    expect(body.from).toBe("ForgePilot <noreply@forgepilot.example.test>");
    expect(body.to).toEqual(["ada@example.test"]);
    expect(body.subject).toBe("Verify your ForgePilot email address");
    expect(body.html).toContain("Ada &lt;Lovelace&gt;");
    expect(body.html).toContain("verify-email?token=abc&amp;next=/");

    const failingFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("Resend failed with re_secret_test_key_value"));
    const failingProvider = new ResendHttpEmailProvider({
      apiKey: "re_secret_test_key_value",
      from: "noreply@forgepilot.example.test",
      fetchFn: failingFetch,
    });

    await expect(
      sendVerificationEmail(
        {
          to: "ada@example.test",
          verificationUrl: "https://forgepilot.example.test/verify",
        },
        failingProvider,
      ),
    ).rejects.toThrow("Resend failed with [REDACTED]");
  });

  it("signs outbound webhook email payloads with HMAC-SHA256", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ messageId: "wh_msg_456" }), {
        status: 202,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const secret = "webhook-hmac-signing-secret";
    const provider = new WebhookEmailDeliveryProvider({
      webhookUrl: "https://mailer.example.test/hooks/send",
      from: "noreply@forgepilot.example.test",
      webhookSecret: secret,
      fetchFn: fetchMock,
    });

    const result = await provider.sendEmail({
      to: "grace@example.test",
      subject: "Test",
      text: "Hello",
      tags: { category: "email_verification" },
    });

    expect(result).toEqual({
      delivered: true,
      provider: "webhook",
      messageId: "wh_msg_456",
    });

    const [, init] = fetchMock.mock.calls[0]!;
    const headers = init?.headers as Record<string, string>;
    const rawBody = String(init?.body);
    const timestamp = headers["X-ForgePilot-Timestamp"];
    expect(timestamp).toBeTruthy();

    const expectedSig = createHmac("sha256", secret)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex");
    expect(headers["X-ForgePilot-Signature"]).toBe(`sha256=${expectedSig}`);
  });

  it("allows console_dev fallback locally but fails closed when production email config is missing", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("EMAIL_PROVIDER", "");

    const devProvider = resolveEmailDeliveryProvider();
    expect(devProvider).toBeInstanceOf(ConsoleDevEmailProvider);

    const devResult = await devProvider.sendEmail({
      to: "dev@example.test",
      subject: "Verify email",
      text: "Body",
    });
    expect(devResult).toEqual({ delivered: true, provider: "console_dev" });

    vi.stubEnv("NODE_ENV", "production");
    expect(() => resolveEmailDeliveryProvider()).toThrow(
      /Production requires a real transactional email provider/,
    );
    await expect(
      new ConsoleDevEmailProvider().sendEmail({
        to: "prod@example.test",
        subject: "Verify",
        text: "Body",
      }),
    ).rejects.toThrow(/cannot be used in production/i);
  });
});
