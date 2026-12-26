export type AgentRole =
  "coordinator" | "planner" | "architect" | "developer" | "reviewer" | "tester";

export type AgentExecutionState =
  "idle" | "queued" | "running" | "awaiting_approval" | "completed" | "failed";

export type BuildPhaseNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type NavRouteKey =
  | "dashboard"
  | "projects"
  | "workspace"
  | "activity"
  | "reviews"
  | "tests"
  | "integrations"
  | "settings";

export interface AgentDescriptor {
  role: AgentRole;
  name: string;
  shortLabel: string;
  stageOrder: number;
  targetPhase: BuildPhaseNumber;
  summary: string;
  responsibilities: readonly string[];
  inputContract: string;
  outputContract: string;
}

export type SubsystemConnectionStatus =
  "connected" | "disconnected" | "not_probed" | "not_configured";

export interface SubsystemReadiness {
  id: "foundation" | "database" | "auth" | "ai" | "github" | "rate_limiting";
  label: string;
  phase: BuildPhaseNumber;
  configured: boolean;
  implementationState: "implemented" | "planned";
  implemented?: boolean;
  connected?: boolean | null;
  connectionStatus?: SubsystemConnectionStatus;
  productionRequirementMet?: boolean;
  productionGap?: string | null;
  detail: string;
  requiredEnvKeys: readonly string[];
}

export interface EnvironmentReadinessReport {
  currentPhase: BuildPhaseNumber;
  runtime: {
    nodeEnv: string;
    logLevel: string;
    appUrlConfigured: boolean;
    emailVerificationRequired?: boolean;
    distributedRateLimiterConfigured?: boolean;
  };
  configurationReady?: boolean;
  liveDependenciesVerified?: boolean;
  unverifiedDependencies?: string[];
  productionReady?: boolean;
  productionBlockers?: string[];
  subsystems: SubsystemReadiness[];
}

export interface SystemHealthResponse {
  status: "ok" | "degraded";
  app: "forgepilot";
  version: string;
  phase: BuildPhaseNumber;
  timestamp: string;
  uptimeSeconds: number;
  database?: {
    connected: boolean;
  };
  readiness: EnvironmentReadinessReport;
}

export interface SanitizedGitHubConfigStatus {
  status: "configured" | "not_configured";
  configured: boolean;
  callbackUrl: string | undefined;
  encryptionKeyConfigured: boolean;
  encryptionKeyValid: boolean;
  missingKeys: string[];
}

export interface SanitizedGitHubConnectionStatus {
  connected: boolean;
  githubUserId: string | null;
  githubLogin: string | null;
  scopes: string[];
  accessTokenExpiresAt: string | null;
  refreshTokenExpiresAt: string | null;
  accessTokenExpired: boolean;
  needsReauth: boolean;
  revokedAt: string | null;
  updatedAt: string | null;
}

export interface GitHubPaginationInfo {
  page: number;
  perPage: number;
  hasNextPage: boolean;
  nextPage: number | null;
}

export interface GitHubDiscoveredRepository {
  externalRepoId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  description: string | null;
  htmlUrl: string;
  permissions: {
    readContents: boolean;
    pullRequests: boolean;
  };
  updatedAt: string | null;
}

export interface GitHubBranchSummary {
  name: string;
  commitSha: string;
  protected: boolean;
}

export interface SanitizedConnectedRepository {
  id: string;
  projectId: string;
  provider: "github";
  externalRepoId: string;
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string;
  isPrivate: boolean;
  permissions: {
    readContents: boolean;
    pullRequests: boolean;
  };
  lastSyncedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface GitHubTreeEntry {
  path: string;
  name: string;
  type: "blob" | "tree" | "symlink" | "submodule";
  mode: string;
  sha: string;
  sizeBytes: number | null;
  selectable: boolean;
  exclusionReason: string | null;
}

export interface PinnedRepositoryContext {
  provider: "github";
  repositoryId: string;
  fullName: string;
  branch: string;
  commitSha: string;
  selectedPaths: string[];
}

export type GitHubPublishStep =
  | "validated"
  | "branch_verified_or_created"
  | "blobs_created"
  | "tree_created"
  | "commit_created"
  | "ref_updated"
  | "completed";

export type GitHubPublishStatusValue = "publishing" | "published" | "failed";

export interface PublishedChangedFile {
  path: string;
  operation: "create" | "update" | "delete";
  blobSha: string | null;
}

export interface GitHubPublicationRecord {
  publishId: string;
  runId: string;
  projectId: string;
  status: GitHubPublishStatusValue;
  provider: "github";
  repositoryId: string;
  repositoryFullName: string;
  baseBranch: string;
  pinnedBaseCommitSha: string;
  remoteBaseHeadSha: string | null;
  featureBranch: string;
  branchCreated: boolean;
  approvedPatchIds: string[];
  bundleDigest: string;
  changedFiles: PublishedChangedFile[];
  createdTreeSha: string | null;
  createdCommitSha: string | null;
  commitUrl: string | null;
  branchUrl: string | null;
  lastCompletedStep: GitHubPublishStep;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface GitHubPublishOverview {
  runId: string;
  projectId: string;
  runStatus: string;
  repository: SanitizedConnectedRepository | null;
  baseBranch: string | null;
  pinnedBaseCommitSha: string | null;
  featureBranch: string;
  approvedPatchCount: number;
  pendingPatchCount: number;
  rejectedPatchCount: number;
  readyToPublish: boolean;
  blockingReason: string | null;
  changedFiles: Array<{ path: string; operation: "create" | "update" | "delete" }>;
  publication: GitHubPublicationRecord | null;
}

export type GitHubPullRequestStateValue = "open" | "closed" | "merged";

export type GitHubPullRequestLifecycleStatus = "creating" | "created" | "failed";

export interface GitHubPullRequestRecord {
  prRecordId: string;
  runId: string;
  projectId: string;
  lifecycleStatus: GitHubPullRequestLifecycleStatus;
  provider: "github";
  repositoryId: string;
  repositoryFullName: string;
  sourceBranch: string;
  targetBranch: string;
  publishedCommitSha: string;
  bundleDigest: string;
  prNumber: number | null;
  prUrl: string | null;
  prState: GitHubPullRequestStateValue | null;
  draft: boolean;
  title: string;
  body: string;
  mergedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface GitHubPullRequestOverview {
  runId: string;
  projectId: string;
  repository: SanitizedConnectedRepository | null;
  sourceBranch: string;
  targetBranch: string | null;
  publishedCommitSha: string | null;
  publishStatus: GitHubPublishStatusValue | null;
  readyToCreatePr: boolean;
  blockingReason: string | null;
  suggestedTitle: string;
  suggestedBody: string;
  pullRequest: GitHubPullRequestRecord | null;
}
