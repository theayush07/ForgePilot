import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const KEY_BYTE_LENGTH = 32;
const IV_BYTE_LENGTH = 12;
const AUTH_TAG_BYTE_LENGTH = 16;
const ENVELOPE_VERSION = "v1";
const DEFAULT_KEY_VERSION = 1;

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const STRICT_BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

export type TokenVaultPurpose =
  "github_access_token" | "github_refresh_token" | "github_oauth_state" | (string & {});

export class TokenVaultError extends Error {
  readonly code:
    | "TOKEN_VAULT_CLIENT_FORBIDDEN"
    | "TOKEN_ENCRYPTION_KEY_MISSING"
    | "TOKEN_ENCRYPTION_KEY_INVALID"
    | "TOKEN_ENVELOPE_MALFORMED"
    | "TOKEN_DECRYPTION_FAILED";

  constructor(
    code:
      | "TOKEN_VAULT_CLIENT_FORBIDDEN"
      | "TOKEN_ENCRYPTION_KEY_MISSING"
      | "TOKEN_ENCRYPTION_KEY_INVALID"
      | "TOKEN_ENVELOPE_MALFORMED"
      | "TOKEN_DECRYPTION_FAILED",
    message: string,
  ) {
    super(message);
    this.name = "TokenVaultError";
    this.code = code;
  }
}

function assertServerOnly(): void {
  if (typeof window !== "undefined") {
    throw new TokenVaultError(
      "TOKEN_VAULT_CLIENT_FORBIDDEN",
      "Token vault operations are strictly restricted to server contexts.",
    );
  }
}

/**
 * Parses a 32-byte encryption key supplied as either 64-character hex or strict 32-byte base64.
 * Fails closed without fallback keys.
 */
export function parseTokenEncryptionKey(rawKey?: string): Buffer {
  assertServerOnly();
  const trimmed = rawKey?.trim() ?? "";
  if (trimmed.length === 0) {
    throw new TokenVaultError(
      "TOKEN_ENCRYPTION_KEY_MISSING",
      "Missing required TOKEN_ENCRYPTION_KEY environment variable.",
    );
  }

  if (HEX_64_RE.test(trimmed)) {
    const key = Buffer.from(trimmed, "hex");
    if (key.byteLength === KEY_BYTE_LENGTH) {
      return key;
    }
  }

  if (STRICT_BASE64_RE.test(trimmed)) {
    const key = Buffer.from(trimmed, "base64");
    if (key.byteLength === KEY_BYTE_LENGTH) {
      return key;
    }
  }

  throw new TokenVaultError(
    "TOKEN_ENCRYPTION_KEY_INVALID",
    "TOKEN_ENCRYPTION_KEY must be a valid 32-byte key encoded as 64-character hex or canonical base64.",
  );
}

/**
 * Returns whether a candidate key satisfies the 32-byte hex/base64 requirement without throwing.
 */
export function isValidTokenEncryptionKey(rawKey?: string): boolean {
  try {
    parseTokenEncryptionKey(rawKey);
    return true;
  } catch {
    return false;
  }
}

function resolveRuntimeEncryptionKey(keyOverride?: string | Buffer): Buffer {
  assertServerOnly();
  if (Buffer.isBuffer(keyOverride)) {
    if (keyOverride.byteLength !== KEY_BYTE_LENGTH) {
      throw new TokenVaultError(
        "TOKEN_ENCRYPTION_KEY_INVALID",
        "Encryption key buffer must be exactly 32 bytes.",
      );
    }
    return keyOverride;
  }
  const source = keyOverride ?? process.env.TOKEN_ENCRYPTION_KEY;
  return parseTokenEncryptionKey(source);
}

/**
 * Builds deterministic user-scoped and purpose-scoped AAD binding ciphertext to its owner and role.
 */
export function buildTokenVaultAad(userId: string, purpose: TokenVaultPurpose): string {
  const normalizedUserId = userId.trim();
  const normalizedPurpose = purpose.trim();
  if (!normalizedUserId || /[\u0000-\u001F\u007F]/.test(normalizedUserId)) {
    throw new TokenVaultError(
      "TOKEN_DECRYPTION_FAILED",
      "A non-empty userId is required for token vault AAD binding.",
    );
  }
  if (!normalizedPurpose || /[\u0000-\u001F\u007F]/.test(normalizedPurpose)) {
    throw new TokenVaultError(
      "TOKEN_DECRYPTION_FAILED",
      "A non-empty purpose is required for token vault AAD binding.",
    );
  }
  return `forgepilot:${ENVELOPE_VERSION}:${normalizedUserId}:${normalizedPurpose}`;
}

export interface EncryptSecretParams {
  plaintext: string;
  userId: string;
  purpose: TokenVaultPurpose;
  keyVersion?: number;
  keyOverride?: string | Buffer;
}

/**
 * Encrypts sensitive credential material using AES-256-GCM with a random 12-byte IV and AAD.
 */
export function encryptSecret(params: EncryptSecretParams): string {
  assertServerOnly();
  if (typeof params.plaintext !== "string" || params.plaintext.length === 0) {
    throw new TokenVaultError(
      "TOKEN_ENVELOPE_MALFORMED",
      "Cannot encrypt empty plaintext credential.",
    );
  }

  const keyVersion = params.keyVersion ?? DEFAULT_KEY_VERSION;
  if (!Number.isInteger(keyVersion) || keyVersion !== DEFAULT_KEY_VERSION) {
    throw new TokenVaultError(
      "TOKEN_ENVELOPE_MALFORMED",
      "Unsupported token vault keyVersion requested.",
    );
  }

  const key = resolveRuntimeEncryptionKey(params.keyOverride);
  const aad = Buffer.from(buildTokenVaultAad(params.userId, params.purpose), "utf8");
  const iv = randomBytes(IV_BYTE_LENGTH);

  const cipher = createCipheriv("aes-256-gcm", key, iv, {
    authTagLength: AUTH_TAG_BYTE_LENGTH,
  });
  cipher.setAAD(aad);

  const encrypted = Buffer.concat([cipher.update(params.plaintext, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return [
    ENVELOPE_VERSION,
    String(keyVersion),
    iv.toString("base64url"),
    authTag.toString("base64url"),
    encrypted.toString("base64url"),
  ].join(":");
}

export interface DecryptSecretParams {
  envelope: string;
  userId: string;
  purpose: TokenVaultPurpose;
  keyOverride?: string | Buffer;
}

/**
 * Validates versioned envelope structure and authenticates/decrypts AES-256-GCM ciphertext.
 */
export function decryptSecret(params: DecryptSecretParams): string {
  assertServerOnly();
  if (typeof params.envelope !== "string" || params.envelope.length === 0) {
    throw new TokenVaultError("TOKEN_ENVELOPE_MALFORMED", "Encrypted token envelope is empty.");
  }

  const parts = params.envelope.split(":");
  if (parts.length !== 5) {
    throw new TokenVaultError(
      "TOKEN_ENVELOPE_MALFORMED",
      "Encrypted token envelope must have 5 fields.",
    );
  }

  const [version, versionNumStr, ivB64u, authTagB64u, ciphertextB64u] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];

  if (version !== ENVELOPE_VERSION || versionNumStr !== String(DEFAULT_KEY_VERSION)) {
    throw new TokenVaultError(
      "TOKEN_ENVELOPE_MALFORMED",
      "Unsupported encrypted token envelope version.",
    );
  }

  if (
    !BASE64URL_RE.test(ivB64u) ||
    !BASE64URL_RE.test(authTagB64u) ||
    !BASE64URL_RE.test(ciphertextB64u)
  ) {
    throw new TokenVaultError(
      "TOKEN_ENVELOPE_MALFORMED",
      "Encrypted token envelope contains invalid encoding.",
    );
  }

  const iv = Buffer.from(ivB64u, "base64url");
  const authTag = Buffer.from(authTagB64u, "base64url");
  const ciphertext = Buffer.from(ciphertextB64u, "base64url");

  if (
    iv.byteLength !== IV_BYTE_LENGTH ||
    authTag.byteLength !== AUTH_TAG_BYTE_LENGTH ||
    ciphertext.byteLength === 0
  ) {
    throw new TokenVaultError(
      "TOKEN_ENVELOPE_MALFORMED",
      "Encrypted token envelope has invalid IV, tag, or payload lengths.",
    );
  }

  const key = resolveRuntimeEncryptionKey(params.keyOverride);
  const aad = Buffer.from(buildTokenVaultAad(params.userId, params.purpose), "utf8");

  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv, {
      authTagLength: AUTH_TAG_BYTE_LENGTH,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(authTag);

    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString(
      "utf8",
    );
    if (plaintext.length === 0) {
      throw new TokenVaultError("TOKEN_DECRYPTION_FAILED", "Decrypted credential was empty.");
    }
    return plaintext;
  } catch (error) {
    if (error instanceof TokenVaultError) {
      throw error;
    }
    throw new TokenVaultError(
      "TOKEN_DECRYPTION_FAILED",
      "Failed to authenticate or decrypt encrypted token envelope.",
    );
  }
}
