import "server-only";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { getGitHubAppConfig, getRequiredAuthConfig } from "@/lib/env";
import { createLogger, redactSensitiveString } from "@/lib/logger";
import { type AuditRequestContext, recordAuditLog } from "@/server/audit";
import { getDb } from "@/server/db";
import { githubConnections, verification } from "@/server/db/schema";
import { decryptSecret, encryptSecret, TokenVaultError } from "@/server/security/token-vault";
import type { SanitizedGitHubConnectionStatus } from "@/types/platform";

const logger = createLogger("server.github.auth");

export const GITHUB_OAUTH_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const GITHUB_OAUTH_TOKEN_URL = "https://github.com/login/oauth/access_token";
export const GITHUB_API_USER_URL = "https://api.github.com/user";
export const GITHUB_OAUTH_COOKIE_NAME = "forgepilot_gh_oauth";

export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
export const ACCESS_TOKEN_REFRESH_BUFFER_MS = 120 * 1000;

const githubTokenResponseSchema = z.object({
  access_token: z.string().min(1).optional(),
  token_type: z.string().optional(),
  scope: z.string().optional(),
  expires_in: z.coerce.number().int().positive().optional(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: z.coerce.number().int().positive().optional(),
  error: z.string().optional(),
  error_description: z.string().optional(),
});

const githubUserResponseSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().min(1)]),
  login: z.string().trim().min(1).max(100),
});

const oauthCookiePayloadSchema = z.object({
  stateHash: z.string().regex(/^[a-f0-9]{64}$/),
  userId: z.string().min(1),
  hmac: z.string().regex(/^[a-f0-9]{64}$/),
});

const storedOAuthStateSchema = z.object({
  userId: z.string().min(1),
  codeVerifier: z.string().min(32),
  returnTo: z.string().min(1),
});

export type GitHubAuthErrorCode =
  | "GITHUB_NOT_CONFIGURED"
  | "GITHUB_OAUTH_ACCESS_DENIED"
  | "GITHUB_OAUTH_STATE_INVALID"
  | "GITHUB_OAUTH_STATE_EXPIRED"
  | "GITHUB_OAUTH_REPLAY_DETECTED"
  | "GITHUB_OAUTH_USER_MISMATCH"
  | "GITHUB_OAUTH_EXCHANGE_FAILED"
  | "GITHUB_USER_FETCH_FAILED"
  | "GITHUB_ACCOUNT_CONFLICT"
  | "GITHUB_REAUTH_REQUIRED"
  | "GITHUB_DISCONNECT_FAILED";

export class GitHubAuthError extends Error {
  readonly code: GitHubAuthErrorCode;
  readonly statusCode: number;

  constructor(code: GitHubAuthErrorCode, message: string, statusCode = 400) {
    super(redactSensitiveString(message));
    this.name = "GitHubAuthError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export class GitHubReauthRequiredError extends GitHubAuthError {
  constructor(message = "GitHub authorization expired or revoked. Please reconnect GitHub.") {
    super("GITHUB_REAUTH_REQUIRED", message, 401);
    this.name = "GitHubReauthRequiredError";
  }
}

export type { SanitizedGitHubConnectionStatus };

export interface GitHubAuthDeps {
  fetchFn?: typeof fetch;
  now?: () => Date;
}

function assertServerOnly(): void {
  if (typeof window !== "undefined") {
    throw new GitHubAuthError(
      "GITHUB_NOT_CONFIGURED",
      "GitHub auth service is strictly restricted to server contexts.",
      500,
    );
  }
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function githubOAuthStateIdentifier(state: string): string {
  return `github_oauth:${sha256Hex(state)}`;
}

function signStateCookiePayload(stateHash: string, userId: string, secret: string): string {
  return createHmac("sha256", secret).update(`${stateHash}:${userId}`, "utf8").digest("hex");
}

function safeTimingEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "hex");
  const bufB = Buffer.from(b, "hex");
  if (bufA.length === 0 || bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/**
 * Validates same-origin relative redirect paths to eliminate open redirect vulnerabilities.
 */
export function validateSafeReturnPath(rawReturnTo?: string | null): string {
  if (!rawReturnTo) {
    return "/integrations";
  }
  const trimmed = rawReturnTo.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.includes("\\") ||
    /[\u0000-\u001F\u007F]/.test(trimmed)
  ) {
    return "/integrations";
  }
  try {
    const parsed = new URL(trimmed, "https://forgepilot.local");
    if (parsed.origin !== "https://forgepilot.local") {
      return "/integrations";
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "/integrations";
  }
}

function serializeCookieToken(stateHash: string, userId: string, secret: string): string {
  const hmac = signStateCookiePayload(stateHash, userId, secret);
  return Buffer.from(JSON.stringify({ stateHash, userId, hmac }), "utf8").toString("base64url");
}

function parseAndVerifyCookieToken(
  rawCookie: string | undefined,
  state: string,
  userId: string,
  secret: string,
): boolean {
  if (!rawCookie) {
    return false;
  }
  let parsedJson: unknown;
  try {
    const decoded = Buffer.from(rawCookie, "base64url").toString("utf8");
    parsedJson = JSON.parse(decoded);
  } catch {
    return false;
  }
  const parsed = oauthCookiePayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return false;
  }
  const expectedStateHash = sha256Hex(state);
  const expectedHmac = signStateCookiePayload(expectedStateHash, userId, secret);
  return (
    parsed.data.userId === userId &&
    safeTimingEqualHex(parsed.data.stateHash, expectedStateHash) &&
    safeTimingEqualHex(parsed.data.hmac, expectedHmac)
  );
}

function serializeConnectionStatus(
  row: typeof githubConnections.$inferSelect | undefined,
  now = new Date(),
): SanitizedGitHubConnectionStatus {
  if (!row) {
    return {
      connected: false,
      githubUserId: null,
      githubLogin: null,
      scopes: [],
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      accessTokenExpired: false,
      needsReauth: false,
      revokedAt: null,
      updatedAt: null,
    };
  }

  const revoked = row.revokedAt !== null || row.encryptedAccessToken === null;
  const accessExpired = Boolean(
    row.accessTokenExpiresAt && row.accessTokenExpiresAt.getTime() <= now.getTime(),
  );
  const refreshExpired = Boolean(
    row.refreshTokenExpiresAt && row.refreshTokenExpiresAt.getTime() <= now.getTime(),
  );
  const needsReauth = revoked || (accessExpired && (!row.encryptedRefreshToken || refreshExpired));

  return {
    connected: !revoked && row.encryptedAccessToken !== null,
    githubUserId: row.githubUserId,
    githubLogin: row.githubLogin,
    scopes: row.scopes
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean),
    accessTokenExpiresAt: row.accessTokenExpiresAt ? row.accessTokenExpiresAt.toISOString() : null,
    refreshTokenExpiresAt: row.refreshTokenExpiresAt
      ? row.refreshTokenExpiresAt.toISOString()
      : null,
    accessTokenExpired: accessExpired,
    needsReauth,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function safeRecordFailureAudit(params: {
  userId: string;
  reason: string;
  code: GitHubAuthErrorCode;
  auditContext?: AuditRequestContext;
}): Promise<void> {
  try {
    await recordAuditLog(getDb(), {
      userId: params.userId,
      action: "github.connection_failed",
      resourceType: "github_connection",
      metadata: {
        errorCode: params.code,
        reason: redactSensitiveString(params.reason).slice(0, 300),
      },
      context: params.auditContext,
    });
  } catch (error) {
    logger.warn("Failed to persist GitHub failure audit event", {
      userId: params.userId,
      error,
    });
  }
}

/**
 * Initiates a single-use, user-bound, CSRF + PKCE-protected GitHub App OAuth flow.
 */
export async function initiateGitHubOAuth(params: {
  userId: string;
  returnTo?: string | null;
  deps?: Pick<GitHubAuthDeps, "now">;
}): Promise<{
  authorizeUrl: string;
  cookieName: string;
  cookieValue: string;
  maxAgeSeconds: number;
  secureCookie: boolean;
}> {
  assertServerOnly();
  const cfg = getGitHubAppConfig();
  if (!cfg.configured || !cfg.clientId || !cfg.callbackUrl) {
    throw new GitHubAuthError(
      "GITHUB_NOT_CONFIGURED",
      "GitHub App OAuth credentials are not configured.",
      503,
    );
  }

  const authCfg = getRequiredAuthConfig();
  const now = params.deps?.now?.() ?? new Date();
  const expiresAt = new Date(now.getTime() + OAUTH_STATE_TTL_MS);

  const state = randomBytes(32).toString("base64url");
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "utf8").digest("base64url");
  const safeReturnTo = validateSafeReturnPath(params.returnTo);

  const encryptedState = encryptSecret({
    plaintext: JSON.stringify({
      userId: params.userId,
      codeVerifier,
      returnTo: safeReturnTo,
    }),
    userId: params.userId,
    purpose: "github_oauth_state",
  });

  await getDb()
    .insert(verification)
    .values({
      id: randomUUID(),
      identifier: githubOAuthStateIdentifier(state),
      value: encryptedState,
      expiresAt,
    });

  const url = new URL(GITHUB_OAUTH_AUTHORIZE_URL);
  url.searchParams.set("client_id", cfg.clientId);
  url.searchParams.set("redirect_uri", cfg.callbackUrl);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", "offline_access");

  const cookieValue = serializeCookieToken(sha256Hex(state), params.userId, authCfg.secret);

  return {
    authorizeUrl: url.toString(),
    cookieName: GITHUB_OAUTH_COOKIE_NAME,
    cookieValue,
    maxAgeSeconds: Math.floor(OAUTH_STATE_TTL_MS / 1000),
    secureCookie: cfg.callbackUrl.startsWith("https://"),
  };
}

/**
 * Completes the GitHub App OAuth callback after enforcing session binding, CSRF HMAC cookie,
 * single-use verification consumption, PKCE code exchange, and encrypted token storage.
 */
export async function completeGitHubOAuthCallback(params: {
  userId: string;
  code?: string | null;
  state?: string | null;
  error?: string | null;
  errorDescription?: string | null;
  cookieToken?: string;
  auditContext?: AuditRequestContext;
  deps?: GitHubAuthDeps;
}): Promise<{
  returnTo: string;
  connection: SanitizedGitHubConnectionStatus;
}> {
  assertServerOnly();
  const cfg = getGitHubAppConfig();
  if (!cfg.configured || !cfg.clientId || !cfg.clientSecret || !cfg.callbackUrl) {
    throw new GitHubAuthError(
      "GITHUB_NOT_CONFIGURED",
      "GitHub App OAuth credentials are not configured.",
      503,
    );
  }

  const authCfg = getRequiredAuthConfig();
  const fetchFn = params.deps?.fetchFn ?? fetch;
  const now = params.deps?.now?.() ?? new Date();

  const rawState = params.state?.trim() ?? "";
  if (!rawState || rawState.length < 24) {
    await safeRecordFailureAudit({
      userId: params.userId,
      code: "GITHUB_OAUTH_STATE_INVALID",
      reason: "Missing or malformed OAuth state parameter.",
      auditContext: params.auditContext,
    });
    throw new GitHubAuthError(
      "GITHUB_OAUTH_STATE_INVALID",
      "Invalid or missing GitHub OAuth state.",
      400,
    );
  }

  if (!parseAndVerifyCookieToken(params.cookieToken, rawState, params.userId, authCfg.secret)) {
    await safeRecordFailureAudit({
      userId: params.userId,
      code: "GITHUB_OAUTH_USER_MISMATCH",
      reason: "OAuth state cookie missing, forged, or bound to a different ForgePilot session.",
      auditContext: params.auditContext,
    });
    throw new GitHubAuthError(
      "GITHUB_OAUTH_USER_MISMATCH",
      "GitHub OAuth state cookie verification failed for current session.",
      403,
    );
  }

  const identifier = githubOAuthStateIdentifier(rawState);
  const consumedRows = await getDb()
    .delete(verification)
    .where(and(eq(verification.identifier, identifier)))
    .returning();

  const consumed = consumedRows[0];
  if (!consumed) {
    await safeRecordFailureAudit({
      userId: params.userId,
      code: "GITHUB_OAUTH_REPLAY_DETECTED",
      reason: "GitHub OAuth state was not found or has already been consumed.",
      auditContext: params.auditContext,
    });
    throw new GitHubAuthError(
      "GITHUB_OAUTH_REPLAY_DETECTED",
      "OAuth transaction has already been used or does not exist.",
      409,
    );
  }

  if (consumed.expiresAt.getTime() <= now.getTime()) {
    await safeRecordFailureAudit({
      userId: params.userId,
      code: "GITHUB_OAUTH_STATE_EXPIRED",
      reason: "GitHub OAuth transaction exceeded 10-minute lifetime.",
      auditContext: params.auditContext,
    });
    throw new GitHubAuthError(
      "GITHUB_OAUTH_STATE_EXPIRED",
      "GitHub authorization state expired. Start the connection again.",
      400,
    );
  }

  let storedState: z.infer<typeof storedOAuthStateSchema>;
  try {
    const plaintext = decryptSecret({
      envelope: consumed.value,
      userId: params.userId,
      purpose: "github_oauth_state",
    });
    const parsedState = storedOAuthStateSchema.safeParse(JSON.parse(plaintext));
    if (!parsedState.success || parsedState.data.userId !== params.userId) {
      throw new Error("OAuth state user binding mismatch");
    }
    storedState = parsedState.data;
  } catch (error) {
    await safeRecordFailureAudit({
      userId: params.userId,
      code: "GITHUB_OAUTH_USER_MISMATCH",
      reason:
        error instanceof TokenVaultError
          ? error.message
          : "OAuth transaction user verification failed.",
      auditContext: params.auditContext,
    });
    throw new GitHubAuthError(
      "GITHUB_OAUTH_USER_MISMATCH",
      "OAuth transaction does not belong to the active ForgePilot user.",
      403,
    );
  }

  if (params.error) {
    const detail = params.errorDescription || params.error;
    await safeRecordFailureAudit({
      userId: params.userId,
      code: "GITHUB_OAUTH_ACCESS_DENIED",
      reason: `GitHub OAuth denied: ${detail}`,
      auditContext: params.auditContext,
    });
    throw new GitHubAuthError(
      "GITHUB_OAUTH_ACCESS_DENIED",
      `GitHub authorization was cancelled or denied (${params.error}).`,
      400,
    );
  }

  const code = params.code?.trim() ?? "";
  if (!code) {
    await safeRecordFailureAudit({
      userId: params.userId,
      code: "GITHUB_OAUTH_EXCHANGE_FAILED",
      reason: "Missing authorization code in GitHub OAuth callback.",
      auditContext: params.auditContext,
    });
    throw new GitHubAuthError(
      "GITHUB_OAUTH_EXCHANGE_FAILED",
      "Missing authorization code in GitHub callback.",
      400,
    );
  }

  let tokenData: z.infer<typeof githubTokenResponseSchema>;
  try {
    const tokenRes = await fetchFn(GITHUB_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "User-Agent": "ForgePilot",
      },
      body: JSON.stringify({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code,
        redirect_uri: cfg.callbackUrl,
        code_verifier: storedState.codeVerifier,
      }),
    });

    const rawTokenJson = await tokenRes.json();
    const parsedToken = githubTokenResponseSchema.safeParse(rawTokenJson);
    if (
      !tokenRes.ok ||
      !parsedToken.success ||
      parsedToken.data.error ||
      !parsedToken.data.access_token
    ) {
      const reason = parsedToken.success
        ? parsedToken.data.error_description || parsedToken.data.error || `HTTP ${tokenRes.status}`
        : "Malformed GitHub OAuth token response.";
      await safeRecordFailureAudit({
        userId: params.userId,
        code: "GITHUB_OAUTH_EXCHANGE_FAILED",
        reason,
        auditContext: params.auditContext,
      });
      throw new GitHubAuthError(
        "GITHUB_OAUTH_EXCHANGE_FAILED",
        `GitHub OAuth token exchange failed: ${reason}`,
        502,
      );
    }
    tokenData = parsedToken.data;
  } catch (error) {
    if (error instanceof GitHubAuthError) {
      throw error;
    }
    const reason =
      error instanceof Error ? error.message : "Network failure exchanging OAuth code.";
    await safeRecordFailureAudit({
      userId: params.userId,
      code: "GITHUB_OAUTH_EXCHANGE_FAILED",
      reason,
      auditContext: params.auditContext,
    });
    throw new GitHubAuthError(
      "GITHUB_OAUTH_EXCHANGE_FAILED",
      "Failed to exchange GitHub authorization code.",
      502,
    );
  }

  const accessToken = tokenData.access_token!;
  let githubUser: { id: string; login: string };
  try {
    const userRes = await fetchFn(GITHUB_API_USER_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "ForgePilot",
      },
    });
    if (!userRes.ok) {
      await safeRecordFailureAudit({
        userId: params.userId,
        code: "GITHUB_USER_FETCH_FAILED",
        reason: `GitHub /user returned HTTP ${userRes.status}`,
        auditContext: params.auditContext,
      });
      throw new GitHubAuthError(
        "GITHUB_USER_FETCH_FAILED",
        "Failed to verify authenticated GitHub user identity.",
        502,
      );
    }
    const parsedUser = githubUserResponseSchema.safeParse(await userRes.json());
    if (!parsedUser.success) {
      throw new GitHubAuthError(
        "GITHUB_USER_FETCH_FAILED",
        "GitHub /user payload was malformed.",
        502,
      );
    }
    githubUser = {
      id: String(parsedUser.data.id),
      login: parsedUser.data.login,
    };
  } catch (error) {
    if (error instanceof GitHubAuthError) {
      throw error;
    }
    await safeRecordFailureAudit({
      userId: params.userId,
      code: "GITHUB_USER_FETCH_FAILED",
      reason: error instanceof Error ? error.message : "Failed to fetch GitHub identity.",
      auditContext: params.auditContext,
    });
    throw new GitHubAuthError(
      "GITHUB_USER_FETCH_FAILED",
      "Unable to retrieve authenticated GitHub profile.",
      502,
    );
  }

  const encryptedAccessToken = encryptSecret({
    plaintext: accessToken,
    userId: params.userId,
    purpose: "github_access_token",
  });
  const encryptedRefreshToken = tokenData.refresh_token
    ? encryptSecret({
        plaintext: tokenData.refresh_token,
        userId: params.userId,
        purpose: "github_refresh_token",
      })
    : null;

  const accessTokenExpiresAt = tokenData.expires_in
    ? new Date(now.getTime() + tokenData.expires_in * 1000)
    : null;
  const refreshTokenExpiresAt = tokenData.refresh_token_expires_in
    ? new Date(now.getTime() + tokenData.refresh_token_expires_in * 1000)
    : null;
  const scopes = tokenData.scope ?? "";

  const persisted = await getDb().transaction(async (tx) => {
    const [otherOwner] = await tx
      .select({ id: githubConnections.id })
      .from(githubConnections)
      .where(
        and(
          eq(githubConnections.githubUserId, githubUser.id),
          ne(githubConnections.userId, params.userId),
          isNull(githubConnections.revokedAt),
        ),
      )
      .limit(1);

    if (otherOwner) {
      await recordAuditLog(tx, {
        userId: params.userId,
        action: "github.connection_failed",
        resourceType: "github_connection",
        metadata: {
          errorCode: "GITHUB_ACCOUNT_CONFLICT",
          githubUserId: githubUser.id,
          githubLogin: githubUser.login,
        },
        context: params.auditContext,
      });
      throw new GitHubAuthError(
        "GITHUB_ACCOUNT_CONFLICT",
        "This GitHub account is already linked to another ForgePilot user.",
        409,
      );
    }

    const [upserted] = await tx
      .insert(githubConnections)
      .values({
        userId: params.userId,
        githubUserId: githubUser.id,
        githubLogin: githubUser.login,
        encryptedAccessToken,
        encryptedRefreshToken,
        accessTokenExpiresAt,
        refreshTokenExpiresAt,
        scopes,
        tokenKeyVersion: 1,
        revokedAt: null,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: githubConnections.userId,
        set: {
          githubUserId: githubUser.id,
          githubLogin: githubUser.login,
          encryptedAccessToken,
          encryptedRefreshToken,
          accessTokenExpiresAt,
          refreshTokenExpiresAt,
          scopes,
          tokenKeyVersion: 1,
          revokedAt: null,
          updatedAt: now,
        },
      })
      .returning();

    if (!upserted) {
      throw new Error("Failed to persist GitHub connection.");
    }

    await recordAuditLog(tx, {
      userId: params.userId,
      action: "github.connected",
      resourceType: "github_connection",
      resourceId: upserted.id,
      metadata: {
        githubUserId: githubUser.id,
        githubLogin: githubUser.login,
        hasRefreshToken: Boolean(encryptedRefreshToken),
        accessTokenExpiresAt: accessTokenExpiresAt?.toISOString() ?? null,
      },
      context: params.auditContext,
    });

    return upserted;
  });

  logger.info("GitHub App account connected", {
    userId: params.userId,
    githubUserId: githubUser.id,
    githubLogin: githubUser.login,
  });

  return {
    returnTo: validateSafeReturnPath(storedState.returnTo),
    connection: serializeConnectionStatus(persisted, now),
  };
}

/**
 * Returns sanitized GitHub connection metadata for the authenticated user without leaking tokens.
 */
export async function getSanitizedGitHubConnectionStatus(
  userId: string,
  now = new Date(),
): Promise<SanitizedGitHubConnectionStatus> {
  assertServerOnly();
  const [row] = await getDb()
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.userId, userId))
    .limit(1);

  return serializeConnectionStatus(row, now);
}

const inFlightRefreshByUser = new Map<string, Promise<string>>();

const PERMANENT_REFRESH_ERRORS = new Set([
  "bad_refresh_token",
  "invalid_grant",
  "unauthorized_client",
  "access_denied",
  "invalid_client",
]);

function isPermanentRefreshFailure(status: number, oauthError?: string): boolean {
  if (oauthError && PERMANENT_REFRESH_ERRORS.has(oauthError)) {
    return true;
  }
  return status === 400 || status === 401 || status === 403;
}

async function readJsonSafe(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function executeSerializedRefresh(params: {
  userId: string;
  fetchFn: typeof fetch;
  now: Date;
  auditContext?: AuditRequestContext;
}): Promise<string> {
  const cfg = getGitHubAppConfig();
  if (!cfg.configured || !cfg.clientId || !cfg.clientSecret) {
    throw new GitHubAuthError(
      "GITHUB_NOT_CONFIGURED",
      "GitHub App credentials are missing; cannot refresh GitHub token.",
      503,
    );
  }

  return getDb().transaction(async (tx) => {
    const lockKey = `github_refresh:${params.userId}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`);

    await tx.execute(
      sql`SELECT "id" FROM "github_connections" WHERE "user_id" = ${params.userId} LIMIT 1 FOR UPDATE`,
    );
    const [row] = await tx
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, params.userId))
      .limit(1);

    if (!row || row.revokedAt !== null || !row.encryptedAccessToken) {
      throw new GitHubReauthRequiredError();
    }

    // Re-check inside lock in case a concurrent process already refreshed the token
    if (
      !row.accessTokenExpiresAt ||
      row.accessTokenExpiresAt.getTime() - params.now.getTime() > ACCESS_TOKEN_REFRESH_BUFFER_MS
    ) {
      return decryptSecret({
        envelope: row.encryptedAccessToken,
        userId: params.userId,
        purpose: "github_access_token",
      });
    }

    const invalidateConnection = async (reason: string): Promise<never> => {
      await tx
        .update(githubConnections)
        .set({
          encryptedAccessToken: null,
          encryptedRefreshToken: null,
          revokedAt: params.now,
          updatedAt: params.now,
        })
        .where(eq(githubConnections.id, row.id));

      await recordAuditLog(tx, {
        userId: params.userId,
        action: "github.connection_failed",
        resourceType: "github_connection",
        resourceId: row.id,
        metadata: {
          errorCode: "GITHUB_REAUTH_REQUIRED",
          reason: redactSensitiveString(reason).slice(0, 300),
        },
        context: params.auditContext,
      });

      throw new GitHubReauthRequiredError();
    };

    if (
      !row.encryptedRefreshToken ||
      (row.refreshTokenExpiresAt && row.refreshTokenExpiresAt.getTime() <= params.now.getTime())
    ) {
      return invalidateConnection("Refresh token missing or expired.");
    }

    const currentRefreshToken = decryptSecret({
      envelope: row.encryptedRefreshToken,
      userId: params.userId,
      purpose: "github_refresh_token",
    });

    let res: Response;
    try {
      res = await params.fetchFn(GITHUB_OAUTH_TOKEN_URL, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "User-Agent": "ForgePilot",
        },
        body: JSON.stringify({
          client_id: cfg.clientId,
          client_secret: cfg.clientSecret,
          grant_type: "refresh_token",
          refresh_token: currentRefreshToken,
        }),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Network error refreshing token.";
      await safeRecordFailureAudit({
        userId: params.userId,
        code: "GITHUB_OAUTH_EXCHANGE_FAILED",
        reason,
        auditContext: params.auditContext,
      });
      throw new GitHubAuthError(
        "GITHUB_OAUTH_EXCHANGE_FAILED",
        "Temporary network error while refreshing GitHub authorization.",
        502,
      );
    }

    const rawBody = await readJsonSafe(res);
    const parsed = githubTokenResponseSchema.safeParse(rawBody);
    if (!res.ok || !parsed.success || parsed.data.error || !parsed.data.access_token) {
      const oauthError = parsed.success ? parsed.data.error : undefined;
      const reason = parsed.success
        ? parsed.data.error_description || parsed.data.error || `HTTP ${res.status}`
        : `HTTP ${res.status} malformed token refresh response`;

      if (isPermanentRefreshFailure(res.status, oauthError)) {
        return invalidateConnection(`GitHub token refresh rejected: ${reason}`);
      }

      await safeRecordFailureAudit({
        userId: params.userId,
        code: "GITHUB_OAUTH_EXCHANGE_FAILED",
        reason: `Transient GitHub token refresh error: ${reason}`,
        auditContext: params.auditContext,
      });
      throw new GitHubAuthError(
        "GITHUB_OAUTH_EXCHANGE_FAILED",
        "Temporary GitHub error while refreshing token. Please retry.",
        502,
      );
    }

    const nextAccessToken = parsed.data.access_token;
    const nextRefreshToken = parsed.data.refresh_token ?? currentRefreshToken;

    const encryptedAccessToken = encryptSecret({
      plaintext: nextAccessToken,
      userId: params.userId,
      purpose: "github_access_token",
    });
    const encryptedRefreshToken = encryptSecret({
      plaintext: nextRefreshToken,
      userId: params.userId,
      purpose: "github_refresh_token",
    });

    const nextAccessExpires = parsed.data.expires_in
      ? new Date(params.now.getTime() + parsed.data.expires_in * 1000)
      : row.accessTokenExpiresAt;
    const nextRefreshExpires = parsed.data.refresh_token_expires_in
      ? new Date(params.now.getTime() + parsed.data.refresh_token_expires_in * 1000)
      : row.refreshTokenExpiresAt;

    await tx
      .update(githubConnections)
      .set({
        encryptedAccessToken,
        encryptedRefreshToken,
        accessTokenExpiresAt: nextAccessExpires,
        refreshTokenExpiresAt: nextRefreshExpires,
        scopes: parsed.data.scope ?? row.scopes,
        updatedAt: params.now,
      })
      .where(
        and(
          eq(githubConnections.id, row.id),
          eq(githubConnections.userId, params.userId),
          gt(githubConnections.updatedAt, new Date(0)),
        ),
      );

    await recordAuditLog(tx, {
      userId: params.userId,
      action: "github.token_refreshed",
      resourceType: "github_connection",
      resourceId: row.id,
      metadata: {
        githubUserId: row.githubUserId,
        rotatedRefreshToken: Boolean(parsed.data.refresh_token),
        accessTokenExpiresAt: nextAccessExpires?.toISOString() ?? null,
      },
      context: params.auditContext,
    });

    return nextAccessToken;
  });
}

/**
 * Returns a valid decrypted GitHub access token for the user, coalescing and serializing
 * concurrent refreshes so rotating refresh tokens are never reused concurrently.
 */
export async function getValidGitHubAccessToken(params: {
  userId: string;
  auditContext?: AuditRequestContext;
  deps?: GitHubAuthDeps;
}): Promise<string> {
  assertServerOnly();
  const now = params.deps?.now?.() ?? new Date();
  const fetchFn = params.deps?.fetchFn ?? fetch;

  const [row] = await getDb()
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.userId, params.userId))
    .limit(1);

  if (!row || row.revokedAt !== null || !row.encryptedAccessToken) {
    throw new GitHubReauthRequiredError();
  }

  if (
    !row.accessTokenExpiresAt ||
    row.accessTokenExpiresAt.getTime() - now.getTime() > ACCESS_TOKEN_REFRESH_BUFFER_MS
  ) {
    return decryptSecret({
      envelope: row.encryptedAccessToken,
      userId: params.userId,
      purpose: "github_access_token",
    });
  }

  const existingFlight = inFlightRefreshByUser.get(params.userId);
  if (existingFlight) {
    return existingFlight;
  }

  const promise = executeSerializedRefresh({
    userId: params.userId,
    fetchFn,
    now,
    auditContext: params.auditContext,
  }).finally(() => {
    inFlightRefreshByUser.delete(params.userId);
  });

  inFlightRefreshByUser.set(params.userId, promise);
  return promise;
}

/**
 * Revokes GitHub App token authorization via GitHub REST API and wipes encrypted token material.
 */
export async function disconnectGitHubConnection(params: {
  userId: string;
  auditContext?: AuditRequestContext;
  deps?: GitHubAuthDeps;
}): Promise<{
  disconnected: boolean;
  alreadyDisconnected: boolean;
  status: SanitizedGitHubConnectionStatus;
}> {
  assertServerOnly();
  const now = params.deps?.now?.() ?? new Date();
  const fetchFn = params.deps?.fetchFn ?? fetch;

  const [row] = await getDb()
    .select()
    .from(githubConnections)
    .where(eq(githubConnections.userId, params.userId))
    .limit(1);

  if (!row || (row.revokedAt !== null && row.encryptedAccessToken === null)) {
    return {
      disconnected: true,
      alreadyDisconnected: true,
      status: serializeConnectionStatus(row, now),
    };
  }

  if (row.encryptedAccessToken) {
    const cfg = getGitHubAppConfig();
    if (!cfg.configured || !cfg.clientId || !cfg.clientSecret) {
      throw new GitHubAuthError(
        "GITHUB_NOT_CONFIGURED",
        "GitHub App credentials are required to revoke active GitHub authorization.",
        503,
      );
    }

    const accessToken = decryptSecret({
      envelope: row.encryptedAccessToken,
      userId: params.userId,
      purpose: "github_access_token",
    });
    const basicAuth = Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`, "utf8").toString("base64");
    const revokeUrl = `https://api.github.com/applications/${encodeURIComponent(cfg.clientId)}/token`;

    let res: Response;
    try {
      res = await fetchFn(revokeUrl, {
        method: "DELETE",
        headers: {
          Authorization: `Basic ${basicAuth}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "ForgePilot",
        },
        body: JSON.stringify({ access_token: accessToken }),
      });
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : "Network error revoking GitHub token.";
      await safeRecordFailureAudit({
        userId: params.userId,
        code: "GITHUB_DISCONNECT_FAILED",
        reason,
        auditContext: params.auditContext,
      });
      throw new GitHubAuthError(
        "GITHUB_DISCONNECT_FAILED",
        "Failed to reach GitHub to revoke the active token.",
        502,
      );
    }

    if (res.status !== 204 && res.status !== 404) {
      await safeRecordFailureAudit({
        userId: params.userId,
        code: "GITHUB_DISCONNECT_FAILED",
        reason: `GitHub token revocation failed with HTTP ${res.status}`,
        auditContext: params.auditContext,
      });
      throw new GitHubAuthError(
        "GITHUB_DISCONNECT_FAILED",
        `GitHub failed to revoke the active token (HTTP ${res.status}).`,
        502,
      );
    }
  }

  const [updated] = await getDb().transaction(async (tx) => {
    const rows = await tx
      .update(githubConnections)
      .set({
        encryptedAccessToken: null,
        encryptedRefreshToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
        revokedAt: now,
        updatedAt: now,
      })
      .where(and(eq(githubConnections.id, row.id), eq(githubConnections.userId, params.userId)))
      .returning();

    await recordAuditLog(tx, {
      userId: params.userId,
      action: "github.disconnected",
      resourceType: "github_connection",
      resourceId: row.id,
      metadata: {
        githubUserId: row.githubUserId,
        githubLogin: row.githubLogin,
      },
      context: params.auditContext,
    });

    return rows;
  });

  return {
    disconnected: true,
    alreadyDisconnected: false,
    status: serializeConnectionStatus(updated, now),
  };
}
