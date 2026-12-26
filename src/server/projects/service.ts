import { and, desc, eq } from "drizzle-orm";
import { type AuditRequestContext, recordAuditLog } from "@/server/audit";
import { getDb } from "@/server/db";
import { projects } from "@/server/db/schema";
import { type CreateProjectInput, deriveProjectSlug, type UpdateProjectInput } from "./schemas";

export type ProjectRecord = typeof projects.$inferSelect;

export class ProjectConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectConflictError";
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const pgCode = "code" in error ? error.code : undefined;
  if (pgCode === "23505") {
    return true;
  }
  const cause = "cause" in error ? error.cause : undefined;
  if (cause && typeof cause === "object" && "code" in cause && cause.code === "23505") {
    return true;
  }
  return false;
}

/**
 * Lists all projects owned by the authenticated user, ordered by most recently updated.
 */
export async function listUserProjects(userId: string): Promise<ProjectRecord[]> {
  return getDb()
    .select()
    .from(projects)
    .where(eq(projects.userId, userId))
    .orderBy(desc(projects.updatedAt), desc(projects.createdAt));
}

/**
 * Retrieves a single project only if owned by the requesting user.
 */
export async function getUserProjectById(
  userId: string,
  projectId: string,
): Promise<ProjectRecord | null> {
  const rows = await getDb()
    .select()
    .from(projects)
    .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
    .limit(1);

  return rows[0] ?? null;
}

/**
 * Creates a project and writes an atomic audit log entry inside a PostgreSQL transaction.
 */
export async function createUserProject(
  userId: string,
  input: CreateProjectInput,
  auditContext?: AuditRequestContext,
): Promise<ProjectRecord> {
  const slug = input.slug ?? deriveProjectSlug(input.name);

  try {
    return await getDb().transaction(async (tx) => {
      const existing = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.userId, userId), eq(projects.slug, slug)))
        .limit(1);

      if (existing.length > 0) {
        throw new ProjectConflictError(`A project with slug "${slug}" already exists.`);
      }

      const [created] = await tx
        .insert(projects)
        .values({
          userId,
          name: input.name,
          slug,
          description: input.description ?? null,
          defaultBranch: input.defaultBranch,
          repositoryUrl: input.repositoryUrl ?? null,
          status: "active",
          metadata: {},
        })
        .returning();

      if (!created) {
        throw new Error("Project insert returned no row.");
      }

      await recordAuditLog(tx, {
        userId,
        projectId: created.id,
        action: "project.created",
        resourceType: "project",
        resourceId: created.id,
        metadata: {
          name: created.name,
          slug: created.slug,
          defaultBranch: created.defaultBranch,
        },
        context: auditContext,
      });

      return created;
    });
  } catch (error) {
    if (error instanceof ProjectConflictError) {
      throw error;
    }
    if (isUniqueConstraintError(error)) {
      throw new ProjectConflictError(`A project with slug "${slug}" already exists.`);
    }
    throw error;
  }
}

/**
 * Updates a user-owned project and logs the mutation inside a PostgreSQL transaction.
 */
export async function updateUserProject(
  userId: string,
  projectId: string,
  input: UpdateProjectInput,
  auditContext?: AuditRequestContext,
): Promise<ProjectRecord | null> {
  return getDb().transaction(async (tx) => {
    const updates: Partial<typeof projects.$inferInsert> = {
      updatedAt: new Date(),
    };

    if (input.name !== undefined) {
      updates.name = input.name;
    }
    if (input.description !== undefined) {
      updates.description = input.description;
    }
    if (input.defaultBranch !== undefined) {
      updates.defaultBranch = input.defaultBranch;
    }
    if (input.repositoryUrl !== undefined) {
      updates.repositoryUrl = input.repositoryUrl;
    }
    if (input.status !== undefined) {
      updates.status = input.status;
    }

    const [updated] = await tx
      .update(projects)
      .set(updates)
      .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
      .returning();

    if (!updated) {
      return null;
    }

    await recordAuditLog(tx, {
      userId,
      projectId: updated.id,
      action: "project.updated",
      resourceType: "project",
      resourceId: updated.id,
      metadata: {
        updatedFields: Object.keys(input),
        status: updated.status,
      },
      context: auditContext,
    });

    return updated;
  });
}

/**
 * Deletes a user-owned project and records a preserved audit trail inside a transaction.
 */
export async function deleteUserProject(
  userId: string,
  projectId: string,
  auditContext?: AuditRequestContext,
): Promise<ProjectRecord | null> {
  return getDb().transaction(async (tx) => {
    const [deleted] = await tx
      .delete(projects)
      .where(and(eq(projects.id, projectId), eq(projects.userId, userId)))
      .returning();

    if (!deleted) {
      return null;
    }

    await recordAuditLog(tx, {
      userId,
      projectId: null,
      action: "project.deleted",
      resourceType: "project",
      resourceId: deleted.id,
      metadata: {
        name: deleted.name,
        slug: deleted.slug,
      },
      context: auditContext,
    });

    return deleted;
  });
}
