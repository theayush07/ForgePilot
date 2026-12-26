import "server-only";
import { z } from "zod";
import { redactSensitiveString } from "@/lib/logger";

export const GITHUB_REST_API_BASE = "https://api.github.com";
const DEFAULT_GITHUB_TIMEOUT_MS = 15_000;

export type GitHubApiErrorCode =
  | "GITHUB_TOKEN_INVALID"
  | "GITHUB_RATE_LIMITED"
  | "GITHUB_PERMISSION_DENIED"
  | "GITHUB_NOT_FOUND"
  | "GITHUB_CONFLICT"
  | "GITHUB_VALIDATION_ERROR"
  | "GITHUB_API_ERROR";

export class GitHubApiError extends Error {
  readonly code: GitHubApiErrorCode;
  readonly statusCode: number;
  readonly retryAfterSeconds: number | null;
  readonly rateLimitRemaining: number | null;
  readonly rateLimitResetAt: string | null;

  constructor(params: {
    code: GitHubApiErrorCode;
    message: string;
    statusCode: number;
    retryAfterSeconds?: number | null;
    rateLimitRemaining?: number | null;
    rateLimitResetAt?: string | null;
  }) {
    super(redactSensitiveString(params.message));
    this.name = "GitHubApiError";
    this.code = params.code;
    this.statusCode = params.statusCode;
    this.retryAfterSeconds = params.retryAfterSeconds ?? null;
    this.rateLimitRemaining = params.rateLimitRemaining ?? null;
    this.rateLimitResetAt = params.rateLimitResetAt ?? null;
  }
}

export interface GitHubRateLimitMeta {
  limit: number | null;
  remaining: number | null;
  resetAt: string | null;
}

const rawGitHubRepoSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().min(1)]),
  name: z.string().min(1),
  full_name: z.string().min(3),
  private: z.boolean().default(true),
  default_branch: z.string().min(1).default("main"),
  description: z.string().nullable().optional(),
  html_url: z.string().url().optional(),
  updated_at: z.string().nullable().optional(),
  owner: z.object({
    login: z.string().min(1),
  }),
  permissions: z
    .object({
      pull: z.boolean().optional(),
      push: z.boolean().optional(),
      maintain: z.boolean().optional(),
      admin: z.boolean().optional(),
    })
    .optional(),
});

const rawGitHubBranchSchema = z.object({
  name: z.string().min(1),
  protected: z.boolean().optional().default(false),
  commit: z.object({
    sha: z.string().regex(/^[a-f0-9]{7,64}$/i, "Invalid commit SHA"),
  }),
});

const rawGitHubTreeEntrySchema = z.object({
  path: z.string().min(1),
  mode: z.string().min(1),
  type: z.enum(["blob", "tree", "commit"]),
  sha: z.string().min(1),
  size: z.number().int().nonnegative().optional(),
});

const rawGitHubTreeResponseSchema = z.object({
  sha: z.string().min(1),
  truncated: z.boolean().optional().default(false),
  tree: z.array(rawGitHubTreeEntrySchema),
});

const rawGitHubContentItemSchema = z.object({
  type: z.enum(["file", "dir", "symlink", "submodule"]),
  name: z.string().min(1),
  path: z.string().min(1),
  sha: z.string().min(1),
  size: z.number().int().nonnegative().optional().default(0),
  content: z.string().optional(),
  encoding: z.string().optional(),
});

const rawGitHubBlobSchema = z.object({
  sha: z.string().min(1),
  size: z.number().int().nonnegative(),
  encoding: z.string(),
  content: z.string(),
});

const rawGitHubCompareSchema = z.object({
  status: z.enum(["diverged", "ahead", "behind", "identical"]),
  ahead_by: z.number().int().nonnegative(),
  behind_by: z.number().int().nonnegative(),
  total_commits: z.number().int().nonnegative().optional(),
});

const rawGitHubRefSchema = z.object({
  ref: z.string().min(1),
  url: z.string().optional(),
  object: z.object({
    type: z.string().min(1),
    sha: z.string().regex(/^[a-f0-9]{40,64}$/i, "Invalid Git object SHA"),
    url: z.string().optional(),
  }),
});

const rawGitHubGitCommitSchema = z.object({
  sha: z.string().regex(/^[a-f0-9]{40,64}$/i, "Invalid Git commit SHA"),
  url: z.string().optional(),
  html_url: z.string().url().optional(),
  message: z.string().optional(),
  tree: z.object({
    sha: z.string().regex(/^[a-f0-9]{40,64}$/i, "Invalid Git tree SHA"),
    url: z.string().optional(),
  }),
  parents: z
    .array(
      z.object({
        sha: z.string().min(1),
      }),
    )
    .optional()
    .default([]),
});

const rawGitHubCreateBlobSchema = z.object({
  sha: z.string().regex(/^[a-f0-9]{40,64}$/i, "Invalid Git blob SHA"),
  url: z.string().optional(),
});

const rawGitHubCreateTreeSchema = z.object({
  sha: z.string().regex(/^[a-f0-9]{40,64}$/i, "Invalid Git tree SHA"),
  url: z.string().optional(),
  truncated: z.boolean().optional().default(false),
});

const rawGitHubPullRequestSchema = z.object({
  id: z.number().int().positive(),
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  title: z.string(),
  body: z.string().nullable().optional().default(""),
  html_url: z.string().url(),
  draft: z.boolean().optional().default(false),
  merged: z.boolean().optional(),
  merged_at: z.string().nullable().optional().default(null),
  closed_at: z.string().nullable().optional().default(null),
  head: z.object({
    ref: z.string().min(1),
    sha: z.string().min(1),
  }),
  base: z.object({
    ref: z.string().min(1),
    sha: z.string().min(1),
  }),
});

export interface GitHubCreateTreeEntryInput {
  path: string;
  mode: "100644" | "100755";
  type: "blob";
  sha: string | null;
}

export type RawGitHubRepo = z.infer<typeof rawGitHubRepoSchema>;
export type RawGitHubBranch = z.infer<typeof rawGitHubBranchSchema>;
export type RawGitHubTreeEntry = z.infer<typeof rawGitHubTreeEntrySchema>;
export type RawGitHubContentItem = z.infer<typeof rawGitHubContentItemSchema>;
export type RawGitHubBlob = z.infer<typeof rawGitHubBlobSchema>;
export type RawGitHubCompareResult = z.infer<typeof rawGitHubCompareSchema>;
export type RawGitHubRef = z.infer<typeof rawGitHubRefSchema>;
export type RawGitHubGitCommit = z.infer<typeof rawGitHubGitCommitSchema>;
export type RawGitHubPullRequest = z.infer<typeof rawGitHubPullRequestSchema>;

export interface GitHubPaginatedResult<T> {
  items: T[];
  hasNextPage: boolean;
  nextPage: number | null;
  rateLimit: GitHubRateLimitMeta;
}

export interface GitHubRestClient {
  listUserRepositories(params: {
    page: number;
    perPage: number;
    sort?: "updated" | "full_name";
  }): Promise<GitHubPaginatedResult<RawGitHubRepo>>;
  getRepository(
    owner: string,
    repo: string,
  ): Promise<{
    repository: RawGitHubRepo;
    rateLimit: GitHubRateLimitMeta;
  }>;
  listBranches(
    owner: string,
    repo: string,
    params: { page: number; perPage: number },
  ): Promise<GitHubPaginatedResult<RawGitHubBranch>>;
  getBranch(
    owner: string,
    repo: string,
    branch: string,
  ): Promise<{
    branch: RawGitHubBranch;
    rateLimit: GitHubRateLimitMeta;
  }>;
  compareCommits(
    owner: string,
    repo: string,
    params: { base: string; head: string },
  ): Promise<{
    comparison: RawGitHubCompareResult;
    rateLimit: GitHubRateLimitMeta;
  }>;
  getGitTree(
    owner: string,
    repo: string,
    treeSha: string,
    options?: { recursive?: boolean },
  ): Promise<{
    sha: string;
    truncated: boolean;
    entries: RawGitHubTreeEntry[];
    rateLimit: GitHubRateLimitMeta;
  }>;
  getBlob(
    owner: string,
    repo: string,
    blobSha: string,
  ): Promise<{
    blob: RawGitHubBlob;
    rateLimit: GitHubRateLimitMeta;
  }>;
  getContent(
    owner: string,
    repo: string,
    repoPath: string,
    ref: string,
  ): Promise<
    | { kind: "file"; item: RawGitHubContentItem; rateLimit: GitHubRateLimitMeta }
    | { kind: "dir"; items: RawGitHubContentItem[]; rateLimit: GitHubRateLimitMeta }
  >;
  getRef(
    owner: string,
    repo: string,
    ref: string,
  ): Promise<{
    ref: RawGitHubRef;
    rateLimit: GitHubRateLimitMeta;
  }>;
  createRef(
    owner: string,
    repo: string,
    params: { ref: string; sha: string },
  ): Promise<{
    ref: RawGitHubRef;
    rateLimit: GitHubRateLimitMeta;
  }>;
  getCommit(
    owner: string,
    repo: string,
    commitSha: string,
  ): Promise<{
    commit: RawGitHubGitCommit;
    rateLimit: GitHubRateLimitMeta;
  }>;
  createBlob(
    owner: string,
    repo: string,
    params: { content: string; encoding?: "utf-8" | "base64" },
  ): Promise<{
    sha: string;
    rateLimit: GitHubRateLimitMeta;
  }>;
  createTree(
    owner: string,
    repo: string,
    params: { base_tree: string; tree: GitHubCreateTreeEntryInput[] },
  ): Promise<{
    sha: string;
    truncated: boolean;
    rateLimit: GitHubRateLimitMeta;
  }>;
  createCommit(
    owner: string,
    repo: string,
    params: { message: string; tree: string; parents: string[] },
  ): Promise<{
    commit: RawGitHubGitCommit;
    rateLimit: GitHubRateLimitMeta;
  }>;
  updateRef(
    owner: string,
    repo: string,
    ref: string,
    params: { sha: string },
  ): Promise<{
    ref: RawGitHubRef;
    rateLimit: GitHubRateLimitMeta;
  }>;
  createPullRequest(
    owner: string,
    repo: string,
    params: {
      title: string;
      head: string;
      base: string;
      body: string;
      draft?: boolean;
    },
  ): Promise<{
    pullRequest: RawGitHubPullRequest;
    rateLimit: GitHubRateLimitMeta;
  }>;
  listPullRequests(
    owner: string,
    repo: string,
    params?: {
      head?: string;
      base?: string;
      state?: "open" | "closed" | "all";
      page?: number;
      perPage?: number;
    },
  ): Promise<{
    pullRequests: RawGitHubPullRequest[];
    rateLimit: GitHubRateLimitMeta;
  }>;
  getPullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<{
    pullRequest: RawGitHubPullRequest;
    rateLimit: GitHubRateLimitMeta;
  }>;
}

export function parseGitHubLinkHeader(
  linkHeader: string | null,
  currentPage: number,
): { hasNextPage: boolean; nextPage: number | null } {
  if (!linkHeader) {
    return { hasNextPage: false, nextPage: null };
  }
  const parts = linkHeader.split(",");
  for (const part of parts) {
    const match = /<([^>]+)>;\s*rel="([^"]+)"/i.exec(part.trim());
    if (!match || match[2] !== "next") {
      continue;
    }
    try {
      const nextUrl = new URL(match[1]!);
      const parsedPage = Number(nextUrl.searchParams.get("page"));
      if (Number.isInteger(parsedPage) && parsedPage > 0) {
        return { hasNextPage: true, nextPage: parsedPage };
      }
    } catch {
      return { hasNextPage: true, nextPage: currentPage + 1 };
    }
    return { hasNextPage: true, nextPage: currentPage + 1 };
  }
  return { hasNextPage: false, nextPage: null };
}

function parseHeaderNumber(headers: Headers, key: string): number | null {
  const raw = headers.get(key);
  if (!raw) {
    return null;
  }
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

function extractRateLimitMeta(headers: Headers): GitHubRateLimitMeta {
  const limit = parseHeaderNumber(headers, "x-ratelimit-limit");
  const remaining = parseHeaderNumber(headers, "x-ratelimit-remaining");
  const resetEpochSec = parseHeaderNumber(headers, "x-ratelimit-reset");
  const resetAt =
    resetEpochSec !== null && resetEpochSec > 0
      ? new Date(resetEpochSec * 1000).toISOString()
      : null;

  return { limit, remaining, resetAt };
}

async function readJsonSafe(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function classifyGitHubHttpFailure(params: {
  status: number;
  headers: Headers;
  body: unknown;
  resourceLabel: string;
}): GitHubApiError {
  const rateLimit = extractRateLimitMeta(params.headers);
  const retryAfterHeader = parseHeaderNumber(params.headers, "retry-after");
  const rawMessage =
    params.body &&
    typeof params.body === "object" &&
    "message" in params.body &&
    typeof (params.body as { message?: unknown }).message === "string"
      ? (params.body as { message: string }).message
      : `GitHub API returned HTTP ${params.status} while accessing ${params.resourceLabel}.`;

  if (params.status === 401) {
    return new GitHubApiError({
      code: "GITHUB_TOKEN_INVALID",
      message: "GitHub authorization token was rejected or expired. Please reconnect GitHub.",
      statusCode: 401,
      rateLimitRemaining: rateLimit.remaining,
      rateLimitResetAt: rateLimit.resetAt,
    });
  }

  const isRateLimit =
    params.status === 429 ||
    (params.status === 403 &&
      (rateLimit.remaining === 0 || /rate limit|secondary rate limit/i.test(rawMessage)));

  if (isRateLimit) {
    let retryAfterSeconds = retryAfterHeader;
    if (retryAfterSeconds === null && rateLimit.resetAt) {
      retryAfterSeconds = Math.max(
        1,
        Math.ceil((new Date(rateLimit.resetAt).getTime() - Date.now()) / 1000),
      );
    }
    return new GitHubApiError({
      code: "GITHUB_RATE_LIMITED",
      message: "GitHub API rate limit exceeded. Wait before retrying repository discovery.",
      statusCode: 429,
      retryAfterSeconds,
      rateLimitRemaining: rateLimit.remaining ?? 0,
      rateLimitResetAt: rateLimit.resetAt,
    });
  }

  if (params.status === 403) {
    return new GitHubApiError({
      code: "GITHUB_PERMISSION_DENIED",
      message: `Insufficient GitHub App permissions for ${params.resourceLabel}: ${rawMessage}`,
      statusCode: 403,
      rateLimitRemaining: rateLimit.remaining,
      rateLimitResetAt: rateLimit.resetAt,
    });
  }

  if (params.status === 404) {
    return new GitHubApiError({
      code: "GITHUB_NOT_FOUND",
      message: `${params.resourceLabel} was not found or is not accessible to your GitHub App installation.`,
      statusCode: 404,
      rateLimitRemaining: rateLimit.remaining,
      rateLimitResetAt: rateLimit.resetAt,
    });
  }

  if (params.status === 409) {
    return new GitHubApiError({
      code: "GITHUB_CONFLICT",
      message: rawMessage,
      statusCode: 409,
      rateLimitRemaining: rateLimit.remaining,
      rateLimitResetAt: rateLimit.resetAt,
    });
  }

  if (params.status === 422) {
    return new GitHubApiError({
      code: "GITHUB_VALIDATION_ERROR",
      message: rawMessage,
      statusCode: 422,
      rateLimitRemaining: rateLimit.remaining,
      rateLimitResetAt: rateLimit.resetAt,
    });
  }

  return new GitHubApiError({
    code: "GITHUB_API_ERROR",
    message: rawMessage,
    statusCode: params.status >= 500 ? 502 : params.status,
    rateLimitRemaining: rateLimit.remaining,
    rateLimitResetAt: rateLimit.resetAt,
  });
}

/**
 * Builds an injectable, read-only-for-D2 GitHub REST client holding the token strictly in memory.
 */
export function createGitHubRestClient(params: {
  accessToken: string;
  fetchFn?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}): GitHubRestClient {
  if (typeof window !== "undefined") {
    throw new GitHubApiError({
      code: "GITHUB_API_ERROR",
      message: "GitHub REST client cannot be constructed in browser contexts.",
      statusCode: 500,
    });
  }
  const token = params.accessToken.trim();
  if (!token) {
    throw new GitHubApiError({
      code: "GITHUB_TOKEN_INVALID",
      message: "Missing GitHub access token.",
      statusCode: 401,
    });
  }

  const fetchFn = params.fetchFn ?? fetch;
  const baseUrl = (params.baseUrl ?? GITHUB_REST_API_BASE).replace(/\/+$/, "");
  const timeoutMs = params.timeoutMs ?? DEFAULT_GITHUB_TIMEOUT_MS;

  async function requestJson(
    path: string,
    resourceLabel: string,
    options?: {
      method?: "GET" | "POST" | "PATCH";
      jsonBody?: unknown;
    },
  ): Promise<{ headers: Headers; body: unknown }> {
    const targetUrl = `${baseUrl}${path}`;
    const method = options?.method ?? "GET";
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "ForgePilot",
    };
    if (options?.jsonBody !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await fetchFn(targetUrl, {
        method,
        headers,
        ...(options?.jsonBody !== undefined ? { body: JSON.stringify(options.jsonBody) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : "Network error reaching GitHub REST API.";
      throw new GitHubApiError({
        code: "GITHUB_API_ERROR",
        message: `GitHub API request failed (${resourceLabel}): ${reason}`,
        statusCode: 502,
      });
    }

    const body = await readJsonSafe(response);
    if (!response.ok) {
      throw classifyGitHubHttpFailure({
        status: response.status,
        headers: response.headers,
        body,
        resourceLabel,
      });
    }

    return { headers: response.headers, body };
  }

  return {
    async listUserRepositories({ page, perPage, sort = "updated" }) {
      const search = new URLSearchParams({
        affiliation: "owner,collaborator,organization_member",
        sort,
        direction: "desc",
        page: String(page),
        per_page: String(perPage),
      });
      const { headers, body } = await requestJson(
        `/user/repos?${search.toString()}`,
        "GitHub repositories",
      );
      const parsed = z.array(rawGitHubRepoSchema).safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub /user/repos returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      const linkInfo = parseGitHubLinkHeader(headers.get("link"), page);
      return {
        items: parsed.data,
        hasNextPage: linkInfo.hasNextPage,
        nextPage: linkInfo.nextPage,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async getRepository(owner, repo) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}`,
        `repository ${owner}/${repo}`,
      );
      const parsed = rawGitHubRepoSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: `GitHub /repos/${owner}/${repo} returned an unexpected payload shape.`,
          statusCode: 502,
        });
      }
      return {
        repository: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async listBranches(owner, repo, { page, perPage }) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const search = new URLSearchParams({
        page: String(page),
        per_page: String(perPage),
      });
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/branches?${search.toString()}`,
        `branches for ${owner}/${repo}`,
      );
      const parsed = z.array(rawGitHubBranchSchema).safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: `GitHub branches endpoint returned an unexpected payload shape.`,
          statusCode: 502,
        });
      }
      const linkInfo = parseGitHubLinkHeader(headers.get("link"), page);
      return {
        items: parsed.data,
        hasNextPage: linkInfo.hasNextPage,
        nextPage: linkInfo.nextPage,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async getBranch(owner, repo, branch) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const encodedBranch = branch
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/branches/${encodedBranch}`,
        `branch ${branch} on ${owner}/${repo}`,
      );
      const parsed = rawGitHubBranchSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub branch endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        branch: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async compareCommits(owner, repo, compareParams) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const encodeRefSegments = (ref: string) =>
        ref
          .split("/")
          .map((segment) => encodeURIComponent(segment))
          .join("/");
      const encodedBase = encodeRefSegments(compareParams.base);
      const encodedHead = encodeRefSegments(compareParams.head);
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/compare/${encodedBase}...${encodedHead}`,
        `commit comparison ${compareParams.base}...${compareParams.head} on ${owner}/${repo}`,
      );
      const parsed = rawGitHubCompareSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub compare endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        comparison: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async getGitTree(owner, repo, treeSha, options) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const safeSha = encodeURIComponent(treeSha);
      const suffix = options?.recursive === false ? "" : "?recursive=1";
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/git/trees/${safeSha}${suffix}`,
        `tree ${treeSha} on ${owner}/${repo}`,
      );
      const parsed = rawGitHubTreeResponseSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub git/trees endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        sha: parsed.data.sha,
        truncated: parsed.data.truncated,
        entries: parsed.data.tree,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async getBlob(owner, repo, blobSha) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const safeSha = encodeURIComponent(blobSha);
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/git/blobs/${safeSha}`,
        `blob ${blobSha} on ${owner}/${repo}`,
      );
      const parsed = rawGitHubBlobSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub git/blobs endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        blob: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async getContent(owner, repo, repoPath, ref) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const encodedPath = repoPath
        .split("/")
        .filter((seg) => seg.length > 0)
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      const basePath = encodedPath
        ? `/repos/${safeOwner}/${safeRepo}/contents/${encodedPath}`
        : `/repos/${safeOwner}/${safeRepo}/contents`;
      const query = new URLSearchParams({ ref }).toString();
      const { headers, body } = await requestJson(
        `${basePath}?${query}`,
        `contents ${repoPath || "/"} on ${owner}/${repo}`,
      );
      const rateLimit = extractRateLimitMeta(headers);

      if (Array.isArray(body)) {
        const parsedDir = z.array(rawGitHubContentItemSchema).safeParse(body);
        if (!parsedDir.success) {
          throw new GitHubApiError({
            code: "GITHUB_API_ERROR",
            message: "GitHub contents directory payload had unexpected shape.",
            statusCode: 502,
          });
        }
        return { kind: "dir" as const, items: parsedDir.data, rateLimit };
      }

      const parsedItem = rawGitHubContentItemSchema.safeParse(body);
      if (!parsedItem.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub contents item payload had unexpected shape.",
          statusCode: 502,
        });
      }
      return { kind: "file" as const, item: parsedItem.data, rateLimit };
    },

    async getRef(owner, repo, ref) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const strippedRef = ref.replace(/^refs\//, "");
      const encodedRef = strippedRef
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/git/ref/${encodedRef}`,
        `ref ${strippedRef} on ${owner}/${repo}`,
      );
      const parsed = rawGitHubRefSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub git/ref endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        ref: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async createRef(owner, repo, createParams) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const fullRef = createParams.ref.startsWith("refs/")
        ? createParams.ref
        : `refs/${createParams.ref}`;
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/git/refs`,
        `create ref ${fullRef} on ${owner}/${repo}`,
        {
          method: "POST",
          jsonBody: {
            ref: fullRef,
            sha: createParams.sha,
          },
        },
      );
      const parsed = rawGitHubRefSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub create git/refs endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        ref: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async getCommit(owner, repo, commitSha) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const safeSha = encodeURIComponent(commitSha);
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/git/commits/${safeSha}`,
        `commit ${commitSha} on ${owner}/${repo}`,
      );
      const parsed = rawGitHubGitCommitSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub git/commits endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        commit: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async createBlob(owner, repo, blobParams) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/git/blobs`,
        `create blob on ${owner}/${repo}`,
        {
          method: "POST",
          jsonBody: {
            content: blobParams.content,
            encoding: blobParams.encoding ?? "utf-8",
          },
        },
      );
      const parsed = rawGitHubCreateBlobSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub create git/blobs endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        sha: parsed.data.sha,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async createTree(owner, repo, treeParams) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/git/trees`,
        `create tree on ${owner}/${repo}`,
        {
          method: "POST",
          jsonBody: {
            base_tree: treeParams.base_tree,
            tree: treeParams.tree,
          },
        },
      );
      const parsed = rawGitHubCreateTreeSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub create git/trees endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        sha: parsed.data.sha,
        truncated: parsed.data.truncated,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async createCommit(owner, repo, commitParams) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/git/commits`,
        `create commit on ${owner}/${repo}`,
        {
          method: "POST",
          jsonBody: {
            message: commitParams.message,
            tree: commitParams.tree,
            parents: commitParams.parents,
          },
        },
      );
      const parsed = rawGitHubGitCommitSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub create git/commits endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        commit: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async updateRef(owner, repo, ref, updateParams) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const strippedRef = ref.replace(/^refs\//, "");
      const encodedRef = strippedRef
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/git/refs/${encodedRef}`,
        `update ref ${strippedRef} on ${owner}/${repo}`,
        {
          method: "PATCH",
          // Explicitly forbid force-pushing; non-fast-forward updates must fail cleanly.
          jsonBody: {
            sha: updateParams.sha,
            force: false,
          },
        },
      );
      const parsed = rawGitHubRefSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub update git/refs endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        ref: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async createPullRequest(owner, repo, prParams) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/pulls`,
        `create pull request on ${owner}/${repo}`,
        {
          method: "POST",
          jsonBody: {
            title: prParams.title,
            head: prParams.head,
            base: prParams.base,
            body: prParams.body,
            draft: prParams.draft ?? false,
          },
        },
      );
      const parsed = rawGitHubPullRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub create pull request endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        pullRequest: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async listPullRequests(owner, repo, listParams) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const search = new URLSearchParams({
        state: listParams?.state ?? "all",
        page: String(listParams?.page ?? 1),
        per_page: String(listParams?.perPage ?? 20),
      });
      if (listParams?.head) {
        search.set("head", listParams.head);
      }
      if (listParams?.base) {
        search.set("base", listParams.base);
      }
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/pulls?${search.toString()}`,
        `list pull requests on ${owner}/${repo}`,
      );
      const parsed = z.array(rawGitHubPullRequestSchema).safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub list pull requests endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        pullRequests: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },

    async getPullRequest(owner, repo, pullNumber) {
      const safeOwner = encodeURIComponent(owner);
      const safeRepo = encodeURIComponent(repo);
      const safeNumber = encodeURIComponent(String(pullNumber));
      const { headers, body } = await requestJson(
        `/repos/${safeOwner}/${safeRepo}/pulls/${safeNumber}`,
        `pull request #${pullNumber} on ${owner}/${repo}`,
      );
      const parsed = rawGitHubPullRequestSchema.safeParse(body);
      if (!parsed.success) {
        throw new GitHubApiError({
          code: "GITHUB_API_ERROR",
          message: "GitHub pull request endpoint returned an unexpected payload shape.",
          statusCode: 502,
        });
      }
      return {
        pullRequest: parsed.data,
        rateLimit: extractRateLimitMeta(headers),
      };
    },
  };
}
