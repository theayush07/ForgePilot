import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { getEmailDeliveryConfig, getRequiredAuthConfig } from "@/lib/env";
import { getDb } from "@/server/db";
import { account, session, user, verification } from "@/server/db/schema";
import { sendVerificationEmail } from "@/server/notifications/email";

const authSchema = { user, session, account, verification };

function buildTrustedOrigins(baseUrl: string, appUrl: string): string[] {
  return Array.from(new Set([baseUrl, appUrl].filter((origin) => origin.length > 0)));
}

/**
 * Constructs a Better Auth server instance enforcing email verification in production while
 * keeping local development usable without an external SMTP or REST email account.
 */
export function createAuthInstance() {
  const authConfig = getRequiredAuthConfig();
  const emailConfig = getEmailDeliveryConfig();

  return betterAuth({
    appName: "ForgePilot",
    secret: authConfig.secret,
    baseURL: authConfig.baseUrl,
    trustedOrigins: buildTrustedOrigins(authConfig.baseUrl, authConfig.appUrl),
    database: drizzleAdapter(getDb(), {
      provider: "pg",
      schema: authSchema,
    }),
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: emailConfig.requireEmailVerification,
      minPasswordLength: 8,
      maxPasswordLength: 128,
    },
    emailVerification: {
      sendOnSignUp:
        emailConfig.requireEmailVerification ||
        (emailConfig.configured && emailConfig.provider !== "console_dev"),
      autoSignInAfterVerification: true,
      sendVerificationEmail: async ({ user: verifiedUser, url }) => {
        await sendVerificationEmail({
          to: verifiedUser.email,
          userName: verifiedUser.name,
          verificationUrl: url,
        });
      },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
    },
    plugins: [nextCookies()],
  });
}

export type BetterAuthInstance = ReturnType<typeof createAuthInstance>;
export type AuthSession = NonNullable<Awaited<ReturnType<BetterAuthInstance["api"]["getSession"]>>>;

const globalForAuth = globalThis as unknown as {
  forgepilotAuth?: BetterAuthInstance;
};

/**
 * Returns the configured Better Auth server instance (process singleton).
 */
export function getAuth(): BetterAuthInstance {
  if (!globalForAuth.forgepilotAuth) {
    globalForAuth.forgepilotAuth = createAuthInstance();
  }
  return globalForAuth.forgepilotAuth;
}
