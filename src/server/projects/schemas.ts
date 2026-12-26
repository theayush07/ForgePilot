import { z } from "zod";

const SLUG_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const BRANCH_REGEX = /^[A-Za-z0-9._/-]+$/;

const optionalDescriptionSchema = z
  .string()
  .trim()
  .max(1000, "Description cannot exceed 1000 characters")
  .nullable()
  .optional()
  .transform((value) => {
    if (value === undefined) {
      return undefined;
    }
    return value && value.length > 0 ? value : null;
  });

const optionalRepositoryUrlSchema = z
  .string()
  .trim()
  .max(500, "Repository URL cannot exceed 500 characters")
  .nullable()
  .optional()
  .transform((value) => {
    if (value === undefined) {
      return undefined;
    }
    return value && value.length > 0 ? value : null;
  })
  .refine(
    (value) => {
      if (value === undefined || value === null) {
        return true;
      }
      try {
        const parsed = new URL(value);
        return parsed.protocol === "https:";
      } catch {
        return false;
      }
    },
    { message: "Repository URL must be a valid https:// URL" },
  );

export const projectIdParamSchema = z.string().uuid("Invalid project ID format");

export const createProjectSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, "Project name must be at least 2 characters")
    .max(80, "Project name cannot exceed 80 characters"),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(2, "Slug must be at least 2 characters")
    .max(80, "Slug cannot exceed 80 characters")
    .regex(SLUG_REGEX, "Slug must contain only lowercase letters, numbers, and single hyphens")
    .optional(),
  description: optionalDescriptionSchema,
  defaultBranch: z
    .string()
    .trim()
    .min(1, "Default branch cannot be empty")
    .max(100, "Default branch cannot exceed 100 characters")
    .regex(BRANCH_REGEX, "Default branch contains invalid characters")
    .default("main"),
  repositoryUrl: optionalRepositoryUrlSchema,
});

export const updateProjectSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, "Project name must be at least 2 characters")
      .max(80, "Project name cannot exceed 80 characters")
      .optional(),
    description: optionalDescriptionSchema,
    defaultBranch: z
      .string()
      .trim()
      .min(1, "Default branch cannot be empty")
      .max(100, "Default branch cannot exceed 100 characters")
      .regex(BRANCH_REGEX, "Default branch contains invalid characters")
      .optional(),
    repositoryUrl: optionalRepositoryUrlSchema,
    status: z.enum(["active", "archived"]).optional(),
  })
  .refine((data) => Object.values(data).some((value) => value !== undefined), {
    message: "At least one project field must be provided to update",
  });

export type CreateProjectInput = z.infer<typeof createProjectSchema>;
export type UpdateProjectInput = z.infer<typeof updateProjectSchema>;

/**
 * Generates a URL-safe project slug from a human-readable project name.
 */
export function deriveProjectSlug(name: string): string {
  const normalized = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

  return normalized.length >= 2 ? normalized : `project-${normalized || "app"}`;
}
