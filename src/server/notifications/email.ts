import "server-only";
import { createHmac } from "node:crypto";
import { z } from "zod";
import { getEmailDeliveryConfig } from "@/lib/env";
import { createLogger, redactSensitiveString } from "@/lib/logger";

export type EmailProviderName = "resend" | "webhook" | "console_dev";

const logger = createLogger("server.notifications.email");

const DEFAULT_EMAIL_TIMEOUT_MS = 5_000;

export interface OutboundEmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  tags?: Record<string, string>;
}

export interface EmailDeliveryResult {
  delivered: boolean;
  provider: EmailProviderName;
  messageId?: string;
}

export interface EmailDeliveryProvider {
  readonly name: EmailProviderName;
  sendEmail(message: OutboundEmailMessage): Promise<EmailDeliveryResult>;
}

const resendSuccessSchema = z.object({
  id: z.string().min(1).optional(),
});

const webhookSuccessSchema = z.object({
  id: z.string().min(1).optional(),
  messageId: z.string().min(1).optional(),
});

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function scrubSecret(message: string, secret?: string): string {
  const scrubbed = secret && secret.length > 0 ? message.split(secret).join("[REDACTED]") : message;
  return redactSensitiveString(scrubbed);
}

/**
 * Masks the local-part of an email address so logs never emit full user addresses or tokens.
 */
function maskEmailAddress(address: string): string {
  const atIndex = address.indexOf("@");
  if (atIndex <= 1) {
    return "***";
  }
  return `${address.slice(0, 1)}***${address.slice(atIndex)}`;
}

/**
 * Transactional email adapter using the Resend HTTPS REST API (`POST /emails`).
 */
export class ResendHttpEmailProvider implements EmailDeliveryProvider {
  readonly name = "resend" as const;
  private readonly apiKey: string;
  private readonly from: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(params: {
    apiKey: string;
    from: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  }) {
    this.apiKey = params.apiKey;
    this.from = params.from;
    this.fetchFn = params.fetchFn ?? fetch;
    this.timeoutMs = params.timeoutMs ?? DEFAULT_EMAIL_TIMEOUT_MS;
  }

  async sendEmail(message: OutboundEmailMessage): Promise<EmailDeliveryResult> {
    try {
      const response = await this.fetchFn("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: this.from,
          to: [message.to],
          subject: message.subject,
          text: message.text,
          ...(message.html ? { html: message.html } : {}),
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Resend email delivery failed with HTTP ${response.status}`);
      }

      const rawBody = (await response.json()) as unknown;
      const parsed = resendSuccessSchema.safeParse(rawBody);
      return {
        delivered: true,
        provider: "resend",
        messageId: parsed.success ? parsed.data.id : undefined,
      };
    } catch (error) {
      const safeReason = scrubSecret(
        error instanceof Error ? error.message : "Resend delivery failed",
        this.apiKey,
      );
      throw new Error(safeReason);
    }
  }
}

/**
 * Provider-agnostic HTTP webhook email adapter with optional HMAC-SHA256 payload signing.
 */
export class WebhookEmailDeliveryProvider implements EmailDeliveryProvider {
  readonly name = "webhook" as const;
  private readonly webhookUrl: string;
  private readonly from: string;
  private readonly webhookSecret?: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(params: {
    webhookUrl: string;
    from: string;
    webhookSecret?: string;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
  }) {
    this.webhookUrl = params.webhookUrl;
    this.from = params.from;
    this.webhookSecret = params.webhookSecret;
    this.fetchFn = params.fetchFn ?? fetch;
    this.timeoutMs = params.timeoutMs ?? DEFAULT_EMAIL_TIMEOUT_MS;
  }

  async sendEmail(message: OutboundEmailMessage): Promise<EmailDeliveryResult> {
    const timestamp = new Date().toISOString();
    const payload = JSON.stringify({
      event: "forgepilot.email.send",
      timestamp,
      from: this.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      ...(message.html ? { html: message.html } : {}),
      ...(message.tags ? { tags: message.tags } : {}),
    });

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };

    if (this.webhookSecret) {
      const signature = createHmac("sha256", this.webhookSecret)
        .update(`${timestamp}.${payload}`)
        .digest("hex");
      headers["X-ForgePilot-Timestamp"] = timestamp;
      headers["X-ForgePilot-Signature"] = `sha256=${signature}`;
    }

    try {
      const response = await this.fetchFn(this.webhookUrl, {
        method: "POST",
        headers,
        body: payload,
        signal: AbortSignal.timeout(this.timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Webhook email delivery failed with HTTP ${response.status}`);
      }

      const contentType = response.headers.get("content-type") ?? "";
      let messageId: string | undefined;
      if (contentType.includes("application/json")) {
        const parsed = webhookSuccessSchema.safeParse((await response.json()) as unknown);
        if (parsed.success) {
          messageId = parsed.data.messageId ?? parsed.data.id;
        }
      }

      return {
        delivered: true,
        provider: "webhook",
        messageId,
      };
    } catch (error) {
      const safeReason = scrubSecret(
        error instanceof Error ? error.message : "Webhook email delivery failed",
        this.webhookSecret,
      );
      throw new Error(safeReason);
    }
  }
}

/**
 * Local development/test no-op provider that records redacted metadata without network calls.
 */
export class ConsoleDevEmailProvider implements EmailDeliveryProvider {
  readonly name = "console_dev" as const;

  async sendEmail(message: OutboundEmailMessage): Promise<EmailDeliveryResult> {
    if (getEmailDeliveryConfig().isProduction) {
      throw new Error("ConsoleDevEmailProvider cannot be used in production.");
    }

    logger.info("Simulated local development email delivery (no outbound SMTP/API sent)", {
      to: maskEmailAddress(message.to),
      subject: message.subject,
    });

    return {
      delivered: true,
      provider: "console_dev",
    };
  }
}

/**
 * Resolves the configured email delivery adapter, failing closed in production when unconfigured.
 */
export function resolveEmailDeliveryProvider(): EmailDeliveryProvider {
  const config = getEmailDeliveryConfig();

  if (config.provider === "resend") {
    if (!config.from || !config.resendApiKey) {
      throw new Error(
        "Resend email delivery is selected but EMAIL_FROM or RESEND_API_KEY is missing.",
      );
    }
    return new ResendHttpEmailProvider({
      apiKey: config.resendApiKey,
      from: config.from,
    });
  }

  if (config.provider === "webhook") {
    if (!config.from || !config.webhookUrl) {
      throw new Error(
        "Webhook email delivery is selected but EMAIL_FROM or EMAIL_WEBHOOK_URL is missing.",
      );
    }
    return new WebhookEmailDeliveryProvider({
      webhookUrl: config.webhookUrl,
      from: config.from,
      webhookSecret: config.webhookSecret,
    });
  }

  if (config.isProduction) {
    throw new Error(
      "Production requires a real transactional email provider (EMAIL_PROVIDER=resend or webhook with credentials).",
    );
  }

  return new ConsoleDevEmailProvider();
}

export async function sendTransactionalEmail(
  message: OutboundEmailMessage,
  overrideProvider?: EmailDeliveryProvider,
): Promise<EmailDeliveryResult> {
  const provider = overrideProvider ?? resolveEmailDeliveryProvider();
  return provider.sendEmail(message);
}

/**
 * Sends a Better Auth account verification email via the configured provider without logging tokens.
 */
export async function sendVerificationEmail(
  params: {
    to: string;
    userName?: string | null;
    verificationUrl: string;
  },
  overrideProvider?: EmailDeliveryProvider,
): Promise<EmailDeliveryResult> {
  const greeting = params.userName?.trim() ? `Hi ${params.userName.trim()},` : "Hello,";
  const escapedGreeting = escapeHtml(greeting);
  const escapedUrl = escapeHtml(params.verificationUrl);

  return sendTransactionalEmail(
    {
      to: params.to,
      subject: "Verify your ForgePilot email address",
      text: [
        greeting,
        "",
        "Please verify your email address to activate your ForgePilot account:",
        params.verificationUrl,
        "",
        "If you did not create a ForgePilot account, you can safely ignore this message.",
      ].join("\n"),
      html: `<p>${escapedGreeting}</p><p>Please verify your email address to activate your ForgePilot account:</p><p><a href="${escapedUrl}">Verify email address</a></p><p>If you did not create a ForgePilot account, you can safely ignore this message.</p>`,
      tags: { category: "email_verification" },
    },
    overrideProvider,
  );
}
