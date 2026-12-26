import type { Metadata } from "next";
import { SectionHeader } from "@/components/dashboard/section-header";
import { ProjectsWorkspace } from "@/components/projects/projects-workspace";
import { serializeProject } from "@/components/projects/types";
import { requireServerSession } from "@/server/auth/session";
import { listUserProjects } from "@/server/projects/service";

export const metadata: Metadata = {
  title: "Projects",
};

export default async function ProjectsPage() {
  const session = await requireServerSession();
  const records = await listUserProjects(session.user.id);
  const initialProjects = records.map(serializeProject);

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Projects"
        description="Manage your authenticated ForgePilot software engineering workspaces persisted in Neon PostgreSQL."
        targetPhase={2}
        statusLabel={`${initialProjects.length} ${initialProjects.length === 1 ? "Project" : "Projects"}`}
      />
      <ProjectsWorkspace initialProjects={initialProjects} />
    </div>
  );
}
