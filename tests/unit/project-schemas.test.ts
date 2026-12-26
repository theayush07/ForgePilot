import { describe, expect, it } from "vitest";
import {
  createProjectSchema,
  deriveProjectSlug,
  projectIdParamSchema,
  updateProjectSchema,
} from "@/server/projects/schemas";

describe("Project Zod validation schemas", () => {
  it("validates valid project creation payload", () => {
    const parsed = createProjectSchema.safeParse({
      name: "ForgePilot Core",
      description: "Multi-agent platform",
      defaultBranch: "main",
      repositoryUrl: "https://github.com/org/forgepilot",
    });

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.name).toBe("ForgePilot Core");
      expect(parsed.data.defaultBranch).toBe("main");
      expect(parsed.data.repositoryUrl).toBe("https://github.com/org/forgepilot");
    }
  });

  it("rejects non-https repository URLs and invalid slugs", () => {
    const parsed = createProjectSchema.safeParse({
      name: "Bad Project",
      slug: "INVALID_SLUG!",
      repositoryUrl: "http://insecure.example.com/repo",
    });

    expect(parsed.success).toBe(false);
  });

  it("rejects empty update payloads and preserves omitted fields as undefined", () => {
    expect(updateProjectSchema.safeParse({}).success).toBe(false);

    const partialUpdate = updateProjectSchema.safeParse({ name: "Renamed Only" });
    expect(partialUpdate.success).toBe(true);
    if (partialUpdate.success) {
      expect(partialUpdate.data.name).toBe("Renamed Only");
      expect(partialUpdate.data.description).toBeUndefined();
      expect(partialUpdate.data.repositoryUrl).toBeUndefined();
    }
  });

  it("validates UUID project IDs and derives clean slugs", () => {
    expect(projectIdParamSchema.safeParse("not-a-uuid").success).toBe(false);
    expect(projectIdParamSchema.safeParse("123e4567-e89b-42d3-a456-426614174000").success).toBe(
      true,
    );
    expect(deriveProjectSlug("ForgePilot AI Workspace!")).toBe("forgepilot-ai-workspace");
  });
});
