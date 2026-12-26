import "server-only";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { createLogger, redactSensitiveString } from "@/lib/logger";
import { type AuditRequestContext, recordAuditLog } from "@/server/audit";
import { getDb } from "@/server/db";
import { connectedRepositories, projects } from "@/server/db/schema";
import { getValidGitHubAccessToken, type GitHubAuthDeps } from "@/server/github/auth-service";
import {
  createGitHubRestClient,
  GitHubApiError,
  type GitHubRateLimitMeta,
  type GitHubRestClient,
  type RawGitHubRepo,
} from "@/server/github/client";
import { getUserProjectById } from "@/server/projects/service";
import type {
  GitHubBranchSummary,
  GitHubDiscoveredRepository,
  GitHubPaginationInfo,
  SanitizedConnectedRepository,
} from "@/types/platform";

const logger = createLogger("server.github.repo");

const GITHUB_OWNER_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const GITHUB_REPO_REGEX = /^[A-Za-z0-9._-]{1,100}$/;
const GITHUB_BRANCH_REGEX = /^[A-Za-z0-9._/-]{1,100}$/;

export const githubRepoFullNameSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      const parts = value.split("/");
      if (parts.length !== 2) {
        return false;
      }
      const [owner, repo] = parts as [string, string];
      return (
        GITHUB_OWNER_REGEX.test(owner) &&
        GITHUB_REPO_REGEX.test(repo) &&
        repo !== "." &&
        repo !== ".." &&
        !repo.includes("..")
      );
    },
    { message: "Repository fullName must be in valid 'owner/repo' format." },
  );

export const githubBranchSchema = z
  .string()
  .trim()
  .min(1, "Branch name cannot be empty.")
  .max(100, "Branch name cannot exceed 100 characters.")
  .regex(GITHUB_BRANCH_REGEX, "Branch name contains invalid characters.")
  .refine(
    (branch) =>
      !branch.startsWith("/") &&
      !branch.endsWith("/") &&
      !branch.includes("//") &&
      !branch.includes(".."),
    { message: "Branch name contains unsafe path segments." },
  );

export const repoDiscoveryQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100).default(1),
  perPage: z.coerce.number().int().min(1).max(50).default(20),
  query: z.string().trim().max(100).optional(),
});

export const branchListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).max(100).default(1),
  perPage: z.coerce.number().int().min(1).max(50).default(30),
});

export const linkProjectRepositorySchema = z.object({
  fullName: githubRepoFullNameSchema,
  defaultBranch: githubBranchSchema.optional(),
});

export type LinkProjectRepositoryInput = z.infer<typeof linkProjectRepositorySchema>;

export type RepoServiceErrorCode =
  "PROJECT_NOT_FOUND" | "PROJECT_REPOSITORY_NOT_LINKED" | "REPOSITORY_PERMISSION_INSUFFICIENT";

export class GitHubRepoServiceError extends Error {
  readonly code: RepoServiceErrorCode;
  readonly statusCode: number;

  constructor(code: RepoServiceErrorCode, message: string, statusCode: number) {
    super(redactSensitiveString(message));
    this.name = "GitHubRepoServiceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface GitHubRepoServiceDeps {
  getAccessTokenFn?: typeof getValidGitHubAccessToken;
  createClientFn?: (accessToken: string) => GitHubRestClient;
  authDeps?: GitHubAuthDeps;
  now?: () => Date;
}

function serializeDiscoveredRepo(raw: RawGitHubRepo): GitHubDiscoveredRepository {
  const [parsedOwner, parsedName] = raw.full_name.split("/");
  const owner = raw.owner.login || parsedOwner || "";
  const name = raw.name || parsedName || "";
  const readContents = raw.permissions ? raw.permissions.pull !== false : true;
  const pullRequests = Boolean(
    raw.permissions?.push || raw.permissions?.maintain || raw.permissions?.admin,
  );

  return {
    externalRepoId: String(raw.id),
    owner,
    name,
    fullName: raw.full_name,
    defaultBranch: raw.default_branch,
    isPrivate: raw.private,
    description: raw.description ?? null,
    htmlUrl: raw.html_url ?? `https://github.com/${raw.full_name}`,
    permissions: {
      readContents,
      pullRequests,
    },
    updatedAt: raw.updated_at ?? null,
  };
}

/**
 * Projects DB rows into sanitized DTOs, deliberately excluding `encryptedToken`.
 */
export function serializeConnectedRepository(
  row: typeof connectedRepositories.$inferSelect,
): SanitizedConnectedRepository {
  return {
    id: row.id,
    projectId: row.projectId,
    provider: row.provider,
    externalRepoId: row.externalRepoId,
    owner: row.owner,
    name: row.name,
    fullName: row.fullName,
    defaultBranch: row.defaultBranch,
    isPrivate: row.isPrivate,
    permissions: {
      readContents: Boolean(row.permissions?.readContents),
      pullRequests: Boolean(row.permissions?.pullRequests),
    },
    lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function resolveClientForUser(
  userId: string,
  deps?: GitHubRepoServiceDeps,
): Promise<GitHubRestClient> {
  const getToken = deps?.getAccessTokenFn ?? getValidGitHubAccessToken;
  const accessToken = await getToken({
    userId,
    deps: deps?.authDeps,
  });
  const factory =
    deps?.createClientFn ?? ((token: string) => createGitHubRestClient({ accessToken: token }));
  return factory(accessToken);
}

/**
 * Lists GitHub repositories accessible to the authenticated user via their encrypted GitHub App connection.
 */
export async function discoverUserGitHubRepositories(params: {
  userId: string;
  page?: number;
  perPage?: number;
  query?: string;
  deps?: GitHubRepoServiceDeps;
}): Promise<{
  repositories: GitHubDiscoveredRepository[];
  pagination: GitHubPaginationInfo;
  rateLimit: GitHubRateLimitMeta;
}> {
  const validated = repoDiscoveryQuerySchema.parse({
    page: params.page,
    perPage: params.perPage,
    query: params.query,
  });

  const client = await resolveClientForUser(params.userId, params.deps);
  const result = await client.listUserRepositories({
    page: validated.page,
    perPage: validated.perPage,
    sort: "updated",
  });

  const normalizedQuery = validated.query?.toLowerCase();
  const serialized = result.items.map(serializeDiscoveredRepo).filter((repo) => {
    if (!normalizedQuery) {
      return true;
    }
    return (
      repo.fullName.toLowerCase().includes(normalizedQuery) ||
      (repo.description?.toLowerCase().includes(normalizedQuery) ?? false)
    );
  });

  return {
    repositories: serialized,
    pagination: {
      page: validated.page,
      perPage: validated.perPage,
      hasNextPage: result.hasNextPage,
      nextPage: result.nextPage,
    },
    rateLimit: result.rateLimit,
  };
}

/**
 * Lists all sanitized project repository bindings owned by the authenticated user.
 */
export async function listUserConnectedRepositories(
  userId: string,
): Promise<SanitizedConnectedRepository[]> {
  const rows = await getDb()
    .select()
    .from(connectedRepositories)
    .where(eq(connectedRepositories.userId, userId))
    .orderBy(desc(connectedRepositories.updatedAt));

  return rows.map(serializeConnectedRepository);
}

/**
 * Retrieves the active connected repository for an authenticated user's project.
 * Returns null if no repository is linked, or throws PROJECT_NOT_FOUND on invalid/cross-user project.
 */
export async function getProjectConnectedRepository(
  userId: string,
  projectId: string,
): Promise<SanitizedConnectedRepository | null> {
  const project = await getUserProjectById(userId, projectId);
  if (!project) {
    throw new GitHubRepoServiceError("PROJECT_NOT_FOUND", "Project not found.", 404);
  }

  const [row] = await getDb()
    .select()
    .from(connectedRepositories)
    .where(
      and(eq(connectedRepositories.projectId, projectId), eq(connectedRepositories.userId, userId)),
    )
    .orderBy(desc(connectedRepositories.updatedAt))
    .limit(1);

  return row ? serializeConnectedRepository(row) : null;
}

/**
 * Verifies live GitHub access + branch validity and binds a repository to an owned ForgePilot project.
 */
export async function linkProjectGitHubRepository(params: {
  userId: string;
  projectId: string;
  input: LinkProjectRepositoryInput;
  auditContext?: AuditRequestContext;
  deps?: GitHubRepoServiceDeps;
}): Promise<SanitizedConnectedRepository> {
  const parsed = linkProjectRepositorySchema.parse(params.input);
  const project = await getUserProjectById(params.userId, params.projectId);
  if (!project) {
    throw new GitHubRepoServiceError("PROJECT_NOT_FOUND", "Project not found.", 404);
  }

  const [owner, repo] = parsed.fullName.split("/") as [string, string];
  const client = await resolveClientForUser(params.userId, params.deps);
  const { repository: ghRepo } = await client.getRepository(owner, repo);

  const hasReadAccess = ghRepo.permissions ? ghRepo.permissions.pull !== false : true;
  if (!hasReadAccess) {
    throw new GitHubRepoServiceError(
      "REPOSITORY_PERMISSION_INSUFFICIENT",
      `Read contents permission is missing on ${ghRepo.full_name}.`,
      403,
    );
  }

  const chosenBranch = parsed.defaultBranch ?? ghRepo.default_branch;
  if (parsed.defaultBranch) {
    await client.getBranch(owner, repo, chosenBranch);
  }

  const now = params.deps?.now?.() ?? new Date();
  const safeRepo = serializeDiscoveredRepo(ghRepo);
  const canonicalUrl = `https://github.com/${safeRepo.fullName}`;

  const persisted = await getDb().transaction(async (tx) => {
    await tx
      .delete(connectedRepositories)
      .where(
        and(
          eq(connectedRepositories.projectId, project.id),
          eq(connectedRepositories.userId, params.userId),
        ),
      );

    const [inserted] = await tx
      .insert(connectedRepositories)
      .values({
        userId: params.userId,
        projectId: project.id,
        provider: "github",
        externalRepoId: safeRepo.externalRepoId,
        owner: safeRepo.owner,
        name: safeRepo.name,
        fullName: safeRepo.fullName,
        defaultBranch: chosenBranch,
        isPrivate: safeRepo.isPrivate,
        encryptedToken: null,
        permissions: safeRepo.permissions,
        lastSyncedAt: now,
        updatedAt: now,
      })
      .returning();

    if (!inserted) {
      throw new Error("Failed to persist linked GitHub repository.");
    }

    await tx
      .update(projects)
      .set({
        repositoryUrl: canonicalUrl,
        defaultBranch: chosenBranch,
        updatedAt: now,
      })
      .where(and(eq(projects.id, project.id), eq(projects.userId, params.userId)));

    await recordAuditLog(tx, {
      userId: params.userId,
      projectId: project.id,
      action: "github.repository_linked",
      resourceType: "connected_repository",
      resourceId: inserted.id,
      metadata: {
        fullName: safeRepo.fullName,
        externalRepoId: safeRepo.externalRepoId,
        defaultBranch: chosenBranch,
        isPrivate: safeRepo.isPrivate,
        permissions: safeRepo.permissions,
      },
      context: params.auditContext,
    });

    return inserted;
  });

  logger.info("Linked GitHub repository to project", {
    userId: params.userId,
    projectId: project.id,
    fullName: safeRepo.fullName,
    defaultBranch: chosenBranch,
  });

  return serializeConnectedRepository(persisted);
}

/**
 * Unlinks the active GitHub repository from a user-owned project without deleting project history.
 */
export async function unlinkProjectGitHubRepository(params: {
  userId: string;
  projectId: string;
  auditContext?: AuditRequestContext;
  deps?: Pick<GitHubRepoServiceDeps, "now">;
}): Promise<{ unlinked: boolean }> {
  const project = await getUserProjectById(params.userId, params.projectId);
  if (!project) {
    throw new GitHubRepoServiceError("PROJECT_NOT_FOUND", "Project not found.", 404);
  }

  const now = params.deps?.now?.() ?? new Date();
  const deletedRows = await getDb().transaction(async (tx) => {
    const deleted = await tx
      .delete(connectedRepositories)
      .where(
        and(
          eq(connectedRepositories.projectId, project.id),
          eq(connectedRepositories.userId, params.userId),
        ),
      )
      .returning();

    await tx
      .update(projects)
      .set({
        repositoryUrl: null,
        updatedAt: now,
      })
      .where(and(eq(projects.id, project.id), eq(projects.userId, params.userId)));

    if (deleted.length > 0) {
      await recordAuditLog(tx, {
        userId: params.userId,
        projectId: project.id,
        action: "github.repository_unlinked",
        resourceType: "connected_repository",
        resourceId: deleted[0]!.id,
        metadata: {
          fullName: deleted[0]!.fullName,
          externalRepoId: deleted[0]!.externalRepoId,
        },
        context: params.auditContext,
      });
    }

    return deleted;
  });

  return { unlinked: deletedRows.length > 0 };
}

/**
 * Lists paginated branches for a user-owned project's linked GitHub repository.
 */
export async function listProjectGitHubBranches(params: {
  userId: string;
  projectId: string;
  page?: number;
  perPage?: number;
  deps?: GitHubRepoServiceDeps;
}): Promise<{
  repository: SanitizedConnectedRepository;
  branches: GitHubBranchSummary[];
  pagination: GitHubPaginationInfo;
  rateLimit: GitHubRateLimitMeta;
}> {
  const validated = branchListQuerySchema.parse({
    page: params.page,
    perPage: params.perPage,
  });

  const linked = await getProjectConnectedRepository(params.userId, params.projectId);
  if (!linked) {
    throw new GitHubRepoServiceError(
      "PROJECT_REPOSITORY_NOT_LINKED",
      "No GitHub repository is linked to this project.",
      404,
    );
  }

  const client = await resolveClientForUser(params.userId, params.deps);
  const result = await client.listBranches(linked.owner, linked.name, {
    page: validated.page,
    perPage: validated.perPage,
  });

  return {
    repository: linked,
    branches: result.items.map((item) => ({
      name: item.name,
      commitSha: item.commit.sha,
      protected: item.protected,
    })),
    pagination: {
      page: validated.page,
      perPage: validated.perPage,
      hasNextPage: result.hasNextPage,
      nextPage: result.nextPage,
    },
    rateLimit: result.rateLimit,
  };
}

export { GitHubApiError };
