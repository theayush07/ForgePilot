import { z } from "zod";

export const MAX_SOURCE_FILES = 10;
export const MAX_SOURCE_FILE_BYTES = 20 * 1024;
export const MAX_TOTAL_SOURCE_BYTES = 100 * 1024;
export const MAX_SOURCE_PATH_LENGTH = 240;

export interface SourceContextFile {
  path: string;
  content: string;
  language: string;
  sizeBytes: number;
}

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "jsx",
  ".json": "json",
  ".sql": "sql",
  ".css": "css",
  ".scss": "scss",
  ".html": "html",
  ".md": "markdown",
  ".mdx": "markdown",
  ".yml": "yaml",
  ".yaml": "yaml",
  ".toml": "toml",
  ".sh": "shell",
  ".prisma": "prisma",
};

const FORBIDDEN_PATH_SEGMENTS = new Set([
  "node_modules",
  ".next",
  "dist",
  "build",
  "out",
  "coverage",
  ".turbo",
  ".git",
  ".aws",
  ".ssh",
]);

const FORBIDDEN_FILE_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".crt",
  ".cer",
  ".der",
  ".csr",
  ".env",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".wasm",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
]);

const FORBIDDEN_FILENAMES = new Set([
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".htpasswd",
  ".dockerignore",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
  "authorized_keys",
  "known_hosts",
]);

const SECRET_CONTENT_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  {
    label: "private key material",
    regex: /-----BEGIN\s+(?:[A-Z0-9]+\s+)?PRIVATE KEY-----/i,
  },
  {
    label: "Google API key literal",
    regex: /AIza[0-9A-Za-z_-]{20,}/,
  },
  {
    label: "GitHub token literal",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[0-9A-Za-z]{20,}|\bgithub_pat_[0-9A-Za-z_]{20,}/,
  },
  {
    label: "AWS access key literal",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    label: "secret API key literal",
    regex: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}/,
  },
  {
    label: "database connection credential string",
    regex: /(?:DATABASE_URL|DATABASE_URL_UNPOOLED)\s*=\s*["']?postgres(?:ql)?:\/\/[^\s"'\n]+/i,
  },
  {
    label: "hardcoded runtime secret assignment",
    regex:
      /^(?:\s*export\s+)?(?:GEMINI_API_KEY|BETTER_AUTH_SECRET|TOKEN_ENCRYPTION_KEY|GITHUB_APP_CLIENT_SECRET|GITHUB_WEBHOOK_SECRET)\s*=\s*["']?[^\s"'#\n]{8,}/m,
  },
];

function getPosixExtension(filePath: string): string {
  const baseName = filePath.split("/").pop() ?? "";
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx <= 0) {
    return "";
  }
  return baseName.slice(dotIdx).toLowerCase();
}

export function measureUtf8Bytes(content: string): number {
  return new TextEncoder().encode(content).byteLength;
}

export function detectLanguageFromPath(filePath: string): string {
  const normalized = filePath.trim().toLowerCase();
  const ext = getPosixExtension(normalized);
  return EXTENSION_LANGUAGE_MAP[ext] ?? "plaintext";
}

export function validateSafeRepoRelativePath(
  rawPath: string,
): { ok: true; normalizedPath: string } | { ok: false; reason: string } {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    return { ok: false, reason: "File path cannot be empty." };
  }
  if (trimmed.length > MAX_SOURCE_PATH_LENGTH) {
    return {
      ok: false,
      reason: `File path cannot exceed ${MAX_SOURCE_PATH_LENGTH} characters.`,
    };
  }
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) {
    return { ok: false, reason: "File path contains invalid control characters." };
  }
  if (trimmed.includes("\\") || /^[a-zA-Z]:/.test(trimmed) || trimmed.startsWith("/")) {
    return { ok: false, reason: "Absolute paths and Windows paths are not permitted." };
  }
  if (/%2e%2e|%2f|%5c/i.test(trimmed)) {
    return { ok: false, reason: "Encoded path traversal sequences are not permitted." };
  }

  const rawSegments = trimmed.split("/").filter((seg) => seg.length > 0);
  if (rawSegments.some((seg) => seg === "." || seg === "..")) {
    return { ok: false, reason: "Path traversal segments ('.' or '..') are not permitted." };
  }

  const normalized = rawSegments.join("/");
  if (
    !normalized ||
    normalized === "." ||
    normalized.startsWith("..") ||
    normalized.startsWith("/")
  ) {
    return { ok: false, reason: "Path must resolve inside project root." };
  }

  const segments = normalized.split("/");
  const baseName = segments[segments.length - 1]?.toLowerCase() ?? "";

  for (const segment of segments) {
    const lowerSeg = segment.toLowerCase();
    if (FORBIDDEN_PATH_SEGMENTS.has(lowerSeg)) {
      return {
        ok: false,
        reason: `Directory '${segment}' is excluded (build artifact, dependencies, or credentials).`,
      };
    }
    if (lowerSeg === ".env" || lowerSeg.startsWith(".env.")) {
      return {
        ok: false,
        reason: "Environment files (.env*) are not permitted in source context.",
      };
    }
  }

  if (FORBIDDEN_FILENAMES.has(baseName)) {
    return { ok: false, reason: `Credential or key file '${baseName}' is not permitted.` };
  }

  if (
    /^(?:secrets?|credentials?)\./i.test(baseName) ||
    /(?:service[-_]?account|firebase-adminsdk).*\.json$/i.test(baseName) ||
    baseName.endsWith(".env")
  ) {
    return { ok: false, reason: `Credential file '${baseName}' is not permitted.` };
  }

  const ext = getPosixExtension(baseName);
  if (FORBIDDEN_FILE_EXTENSIONS.has(ext)) {
    return {
      ok: false,
      reason: `File extension '${ext}' is blocked (key/certificate/binary/env file).`,
    };
  }

  return { ok: true, normalizedPath: normalized };
}

export function detectSecretInContent(content: string): string | null {
  for (const pattern of SECRET_CONTENT_PATTERNS) {
    if (pattern.regex.test(content)) {
      return pattern.label;
    }
  }
  return null;
}

export function validateSourceFileContent(
  content: string,
  filePath: string,
): { ok: true; sizeBytes: number } | { ok: false; reason: string } {
  if (content.includes("\u0000")) {
    return { ok: false, reason: `File '${filePath}' appears to contain binary content.` };
  }

  const controlMatches = content.match(/[\u0001-\u0008\u000E-\u001F\u007F]/g);
  if (controlMatches && controlMatches.length > 0) {
    return {
      ok: false,
      reason: `File '${filePath}' contains non-printable control bytes (binary files rejected).`,
    };
  }

  const sizeBytes = measureUtf8Bytes(content);
  if (sizeBytes === 0) {
    return { ok: false, reason: `File '${filePath}' cannot be empty.` };
  }
  if (sizeBytes > MAX_SOURCE_FILE_BYTES) {
    return {
      ok: false,
      reason: `File '${filePath}' exceeds the ${MAX_SOURCE_FILE_BYTES / 1024} KB per-file limit.`,
    };
  }

  const secretLabel = detectSecretInContent(content);
  if (secretLabel) {
    return {
      ok: false,
      reason: `File '${filePath}' was rejected because it appears to contain ${secretLabel}.`,
    };
  }

  return { ok: true, sizeBytes };
}

export const rawSourceContextInputItemSchema = z.object({
  path: z.string().trim().min(1).max(MAX_SOURCE_PATH_LENGTH),
  content: z.string().min(1),
  language: z.string().trim().max(40).optional(),
});

export const sourceContextArraySchema = z
  .array(rawSourceContextInputItemSchema)
  .max(MAX_SOURCE_FILES, `You can attach at most ${MAX_SOURCE_FILES} source files.`)
  .superRefine((files, ctx) => {
    const seenPaths = new Set<string>();
    let totalBytes = 0;

    files.forEach((file, index) => {
      const pathCheck = validateSafeRepoRelativePath(file.path);
      if (!pathCheck.ok) {
        ctx.addIssue({
          code: "custom",
          path: [index, "path"],
          message: pathCheck.reason,
        });
        return;
      }

      const dedupeKey = pathCheck.normalizedPath.toLowerCase();
      if (seenPaths.has(dedupeKey)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "path"],
          message: `Duplicate file path '${pathCheck.normalizedPath}' is not allowed.`,
        });
      }
      seenPaths.add(dedupeKey);

      const contentCheck = validateSourceFileContent(file.content, pathCheck.normalizedPath);
      if (!contentCheck.ok) {
        ctx.addIssue({
          code: "custom",
          path: [index, "content"],
          message: contentCheck.reason,
        });
        return;
      }

      totalBytes += contentCheck.sizeBytes;
    });

    if (totalBytes > MAX_TOTAL_SOURCE_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: `Total source context exceeds the ${MAX_TOTAL_SOURCE_BYTES / 1024} KB limit.`,
      });
    }
  })
  .transform((files): SourceContextFile[] =>
    files.map((file) => {
      const checked = validateSafeRepoRelativePath(file.path);
      const normalizedPath = checked.ok ? checked.normalizedPath : file.path.trim();
      const normalizedContent = file.content.replace(/\r\n/g, "\n");
      const sizeBytes = measureUtf8Bytes(normalizedContent);
      return {
        path: normalizedPath,
        content: normalizedContent,
        language: detectLanguageFromPath(normalizedPath),
        sizeBytes,
      };
    }),
  );

export function isSafePatchFilePath(filePath: string): boolean {
  return validateSafeRepoRelativePath(filePath).ok;
}
