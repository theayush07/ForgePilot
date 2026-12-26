import type { Metadata } from "next";
import { SectionHeader } from "@/components/dashboard/section-header";
import { serializeProject } from "@/components/projects/types";
import { WorkspaceClient } from "@/components/workspace/workspace-client";
import { getGeminiConfig } from "@/lib/env";
import { extractUniqueConfiguredModels } from "@/server/ai/model-config";
import { requireServerSession } from "@/server/auth/session";
import { listUserConnectedRepositories } from "@/server/github/repo-service";
import { listUserProjects } from "@/server/projects/service";
import { getRunDetailsById, listProjectRuns } from "@/server/runs/service";

export const metadata: Metadata = {
  title: "Project Workspace",
};

interface WorkspacePageProps {
  searchParams: Promise<{ projectId?: string; runId?: string }>;
}

export default async function WorkspacePage({ searchParams }: WorkspacePageProps) {
  const session = await requireServerSession();
  const { projectId: requestedProjectId, runId: requestedRunId } = await searchParams;

  const [projectRecords, connectedRepositories, geminiConfig] = await Promise.all([
    listUserProjects(session.user.id),
    listUserConnectedRepositories(session.user.id),
    Promise.resolve(getGeminiConfig()),
  ]);

  const serializedProjects = projectRecords.map(serializeProject);
  const matchedProject =
    serializedProjects.find((item) => item.id === requestedProjectId) ??
    serializedProjects[0] ??
    null;

  const initialRuns = matchedProject
    ? ((await listProjectRuns(session.user.id, matchedProject.id)) ?? [])
    : [];

  const targetRunId =
    initialRuns.find((run) => run.id === requestedRunId)?.id ?? initialRuns[0]?.id ?? null;

  const initialSelectedRun = targetRunId
    ? await getRunDetailsById(session.user.id, targetRunId)
    : null;

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Project Workspace"
        description="Submit engineering tasks and optional source files to the Coordinator, inspect Planner, Architect, Developer diffs, Reviewer findings, and unexecuted Tester plans."
        targetPhase={4}
        statusLabel={geminiConfig.apiKey ? "Gemini Ready" : "Provider Not Configured"}
      />
      <WorkspaceClient
        projects={serializedProjects}
        connectedRepositories={connectedRepositories}
        initialProjectId={matchedProject?.id ?? null}
        initialRuns={initialRuns}
        initialSelectedRun={initialSelectedRun}
        aiReadiness={{
          configured: Boolean(geminiConfig.apiKey),
          model: geminiConfig.model,
          models: extractUniqueConfiguredModels(geminiConfig.agentModels),
          agentModels: geminiConfig.agentModels,
          pricingConfigured: Boolean(geminiConfig.pricingJson),
        }}
      />
    </div>
  );
}
