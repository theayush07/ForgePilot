import type { ProjectRecord } from "@/server/projects/service";

export interface ProjectDto {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  defaultBranch: string;
  repositoryUrl: string | null;
  status: "active" | "archived";
  createdAt: string;
  updatedAt: string;
}

export function serializeProject(record: ProjectRecord): ProjectDto {
  return {
    id: record.id,
    name: record.name,
    slug: record.slug,
    description: record.description,
    defaultBranch: record.defaultBranch,
    repositoryUrl: record.repositoryUrl,
    status: record.status,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}
