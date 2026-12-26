import { z } from "zod";
import { MAX_PROMPT_LENGTH } from "@/server/security/prompt-guard";
import {
  detectSecretInContent,
  isSafePatchFilePath,
  sourceContextArraySchema,
} from "@/server/security/source-context";

/**
 * Explicit provider-compatible JSON Schema structure passed to Gemini Interactions API.
 * Kept minimal (no minItems/maxItems, no $defs/$ref, no nested array repetitions).
 */
export interface ProviderJsonSchema {
  type: "object" | "array" | "string" | "number" | "integer" | "boolean";
  properties?: Record<string, ProviderJsonSchema>;
  items?: ProviderJsonSchema;
  enum?: readonly string[];
  required?: readonly string[];
}

const SAFE_GIT_BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

const safeGitBranchSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    (branch) =>
      SAFE_GIT_BRANCH_RE.test(branch) &&
      !branch.startsWith("/") &&
      !branch.endsWith("/") &&
      !branch.includes("//") &&
      !branch.includes(".."),
    { message: "Git branch contains invalid characters or traversal sequences." },
  );

export const safePatchPathSchema = z.string().trim().min(1).max(240).refine(isSafePatchFilePath, {
  message: "Patch filePath must be a safe repository-relative path without secrets or traversal.",
});

export const persistedSourceFileInputSchema = z.object({
  path: safePatchPathSchema,
  content: z.string().min(1),
  language: z.string().trim().min(1).max(40),
  sizeBytes: z.number().int().min(1),
});

export const pinnedRepositoryContextSchema = z.object({
  provider: z.literal("github").default("github"),
  repositoryId: z.string().uuid("Invalid connected repository ID."),
  fullName: z
    .string()
    .trim()
    .min(3)
    .max(255)
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "Invalid repository fullName."),
  branch: safeGitBranchSchema,
  commitSha: z
    .string()
    .trim()
    .regex(
      /^[a-f0-9]{40,64}$/i,
      "Commit SHA must be a full 40-to-64 character hexadecimal digest.",
    ),
  selectedPaths: z
    .array(safePatchPathSchema)
    .max(10)
    .optional()
    .default([])
    .refine((paths) => new Set(paths.map((p) => p.toLowerCase())).size === paths.length, {
      message: "Duplicate paths in repositoryContext.selectedPaths are not permitted.",
    }),
});

export const createRunRequestSchema = z.object({
  prompt: z
    .string()
    .trim()
    .min(10, "Engineering task description must be at least 10 characters.")
    .max(
      MAX_PROMPT_LENGTH,
      `Engineering task description cannot exceed ${MAX_PROMPT_LENGTH} characters.`,
    ),
  model: z
    .string()
    .trim()
    .min(3)
    .max(100)
    .regex(/^[a-zA-Z0-9._-]+$/, "Model identifier contains invalid characters.")
    .optional(),
  sourceFiles: sourceContextArraySchema.optional().default([]),
  repositoryContext: pinnedRepositoryContextSchema.optional(),
});

export const plannerSubtaskSchema = z.object({
  id: z.string().trim().min(1).max(40),
  title: z.string().trim().min(3).max(160),
  description: z.string().trim().min(5).max(1000),
  priority: z.enum(["low", "medium", "high"]),
});

export const plannerOutputSchema = z.object({
  taskTitle: z.string().trim().min(3).max(160),
  objective: z.string().trim().min(10).max(1500),
  complexity: z.enum(["low", "medium", "high"]),
  requirements: z.array(z.string().trim().min(3).max(500)).min(1).max(30),
  subtasks: z.array(plannerSubtaskSchema).min(1).max(20),
  risks: z.array(z.string().trim().min(3).max(500)).max(20),
  assumptions: z.array(z.string().trim().min(3).max(500)).max(20),
  openQuestions: z.array(z.string().trim().min(3).max(500)).max(20),
});

export const PLANNER_PROVIDER_SCHEMA_ID = "forgepilot.planner.v2";

export const PLANNER_PROVIDER_JSON_SCHEMA: ProviderJsonSchema = {
  type: "object",
  properties: {
    taskTitle: { type: "string" },
    objective: { type: "string" },
    complexity: { type: "string", enum: ["low", "medium", "high"] },
    requirements: { type: "array", items: { type: "string" } },
    subtasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          description: { type: "string" },
          priority: { type: "string", enum: ["low", "medium", "high"] },
        },
        required: ["id", "title", "description", "priority"],
      },
    },
    risks: { type: "array", items: { type: "string" } },
    assumptions: { type: "array", items: { type: "string" } },
    openQuestions: { type: "array", items: { type: "string" } },
  },
  required: [
    "taskTitle",
    "objective",
    "complexity",
    "requirements",
    "subtasks",
    "risks",
    "assumptions",
    "openQuestions",
  ],
};

export const plannerInputSchema = z.object({
  userPrompt: z.string().min(10).max(MAX_PROMPT_LENGTH),
  projectName: z.string().min(1).max(80),
  projectDescription: z.string().max(1000).nullable(),
  defaultBranch: z.string().min(1).max(100),
  sourceFiles: z.array(persistedSourceFileInputSchema).max(10).optional(),
});

export const architectComponentSchema = z.object({
  name: z.string().trim().min(2).max(120),
  responsibility: z.string().trim().min(5).max(600),
});

export const architectOutputSchema = z.object({
  architectureSummary: z.string().trim().min(10).max(2500),
  components: z.array(architectComponentSchema).min(1).max(25),
  apiChanges: z.array(z.string().trim().min(3).max(500)).max(25),
  databaseChanges: z.array(z.string().trim().min(3).max(500)).max(25),
  dataFlows: z.array(z.string().trim().min(5).max(600)).min(1).max(20),
  securityConsiderations: z.array(z.string().trim().min(5).max(500)).min(1).max(20),
  tradeoffs: z.array(z.string().trim().min(5).max(500)).max(20),
  implementationSteps: z.array(z.string().trim().min(5).max(500)).min(1).max(25),
});

export const ARCHITECT_PROVIDER_SCHEMA_ID = "forgepilot.architect.v2";

export const ARCHITECT_PROVIDER_JSON_SCHEMA: ProviderJsonSchema = {
  type: "object",
  properties: {
    architectureSummary: { type: "string" },
    components: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          responsibility: { type: "string" },
        },
        required: ["name", "responsibility"],
      },
    },
    apiChanges: { type: "array", items: { type: "string" } },
    databaseChanges: { type: "array", items: { type: "string" } },
    dataFlows: { type: "array", items: { type: "string" } },
    securityConsiderations: { type: "array", items: { type: "string" } },
    tradeoffs: { type: "array", items: { type: "string" } },
    implementationSteps: { type: "array", items: { type: "string" } },
  },
  required: [
    "architectureSummary",
    "components",
    "apiChanges",
    "databaseChanges",
    "dataFlows",
    "securityConsiderations",
    "tradeoffs",
    "implementationSteps",
  ],
};

export const architectInputSchema = z.object({
  userPrompt: z.string().min(10).max(MAX_PROMPT_LENGTH),
  projectName: z.string().min(1).max(80),
  projectDescription: z.string().max(1000).nullable(),
  defaultBranch: z.string().min(1).max(100),
  plan: plannerOutputSchema,
  sourceFiles: z.array(persistedSourceFileInputSchema).max(10).optional(),
});

export type CreateRunRequestInput = z.infer<typeof createRunRequestSchema>;
export type PlannerInput = z.infer<typeof plannerInputSchema>;
export type PlannerOutput = z.infer<typeof plannerOutputSchema>;
export type ArchitectInput = z.infer<typeof architectInputSchema>;
export type ArchitectOutput = z.infer<typeof architectOutputSchema>;

const safeUnifiedDiffSchema = z
  .string()
  .transform((diff) => diff.replace(/\r\n/g, "\n").replace(/^\n+/, ""))
  .refine((diff) => diff.trim().length >= 5 && diff.length <= 20_000, {
    message: "Unified diff must be between 5 and 20,000 characters.",
  })
  .refine((diff) => detectSecretInContent(diff) === null, {
    message: "Unified diff cannot contain hardcoded secrets or credential literals.",
  });

export const developerPatchSchema = z.object({
  filePath: safePatchPathSchema,
  operation: z.enum(["create", "update", "delete"]),
  unifiedDiff: safeUnifiedDiffSchema,
  rationale: z.string().trim().min(5).max(1500),
  riskLevel: z.enum(["low", "medium", "high"]),
  relatedTasks: z.array(z.string().trim().min(1).max(60)).max(20),
});

export const developerOutputSchema = z.object({
  implementationSummary: z.string().trim().min(10).max(2500),
  affectedFiles: z.array(safePatchPathSchema).min(1).max(20),
  patches: z.array(developerPatchSchema).min(1).max(15),
  potentialRegressions: z.array(z.string().trim().min(3).max(500)).max(20),
  recommendedDependencies: z.array(z.string().trim().min(1).max(120)).max(20),
  configurationChanges: z.array(z.string().trim().min(3).max(500)).max(20),
});

export const DEVELOPER_PROVIDER_SCHEMA_ID = "forgepilot.developer.v2";

export const DEVELOPER_PROVIDER_JSON_SCHEMA: ProviderJsonSchema = {
  type: "object",
  properties: {
    implementationSummary: { type: "string" },
    affectedFiles: { type: "array", items: { type: "string" } },
    patches: {
      type: "array",
      items: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          operation: { type: "string", enum: ["create", "update", "delete"] },
          unifiedDiff: { type: "string" },
          rationale: { type: "string" },
          riskLevel: { type: "string", enum: ["low", "medium", "high"] },
          relatedTasks: { type: "array", items: { type: "string" } },
        },
        required: [
          "filePath",
          "operation",
          "unifiedDiff",
          "rationale",
          "riskLevel",
          "relatedTasks",
        ],
      },
    },
    potentialRegressions: { type: "array", items: { type: "string" } },
    recommendedDependencies: { type: "array", items: { type: "string" } },
    configurationChanges: { type: "array", items: { type: "string" } },
  },
  required: [
    "implementationSummary",
    "affectedFiles",
    "patches",
    "potentialRegressions",
    "recommendedDependencies",
    "configurationChanges",
  ],
};

export const developerInputSchema = z.object({
  userPrompt: z.string().min(10).max(MAX_PROMPT_LENGTH),
  projectName: z.string().min(1).max(80),
  projectDescription: z.string().max(1000).nullable(),
  defaultBranch: z.string().min(1).max(100),
  plan: plannerOutputSchema,
  architecture: architectOutputSchema,
  sourceFiles: z.array(persistedSourceFileInputSchema).max(10),
});

export const reviewSeveritySchema = z.enum(["critical", "high", "medium", "low", "info"]);
export const reviewCategorySchema = z.enum([
  "security",
  "correctness",
  "performance",
  "maintainability",
]);
export const reviewOriginSchema = z.enum(["verified", "ai_suggested"]);
export const reviewConfidenceSchema = z.enum(["low", "medium", "high"]);
export const reviewVerdictSchema = z.enum(["approved", "changes_requested", "blocked"]);

export const reviewerFindingSchema = z.object({
  title: z.string().trim().min(3).max(180),
  severity: reviewSeveritySchema,
  category: reviewCategorySchema,
  origin: reviewOriginSchema,
  filePath: safePatchPathSchema,
  lineNumber: z
    .union([z.number().int(), z.null()])
    .transform((value) => (typeof value === "number" && value > 0 ? value : null)),
  description: z.string().trim().min(5).max(1500),
  evidence: z.string().trim().min(3).max(1000),
  recommendation: z.string().trim().min(5).max(1200),
  confidence: reviewConfidenceSchema,
});

export const reviewerOutputSchema = z.object({
  reviewSummary: z.string().trim().min(10).max(2500),
  verdict: reviewVerdictSchema,
  findings: z.array(reviewerFindingSchema).max(40),
  unsupportedAssumptions: z.array(z.string().trim().min(3).max(500)).max(20),
});

export const REVIEWER_PROVIDER_SCHEMA_ID = "forgepilot.reviewer.v2";

export const REVIEWER_PROVIDER_JSON_SCHEMA: ProviderJsonSchema = {
  type: "object",
  properties: {
    reviewSummary: { type: "string" },
    verdict: { type: "string", enum: ["approved", "changes_requested", "blocked"] },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          severity: { type: "string", enum: ["critical", "high", "medium", "low", "info"] },
          category: {
            type: "string",
            enum: ["security", "correctness", "performance", "maintainability"],
          },
          origin: { type: "string", enum: ["verified", "ai_suggested"] },
          filePath: { type: "string" },
          lineNumber: { type: "integer" },
          description: { type: "string" },
          evidence: { type: "string" },
          recommendation: { type: "string" },
          confidence: { type: "string", enum: ["low", "medium", "high"] },
        },
        required: [
          "title",
          "severity",
          "category",
          "origin",
          "filePath",
          "lineNumber",
          "description",
          "evidence",
          "recommendation",
          "confidence",
        ],
      },
    },
    unsupportedAssumptions: { type: "array", items: { type: "string" } },
  },
  required: ["reviewSummary", "verdict", "findings", "unsupportedAssumptions"],
};

export const sha256HexSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/, "SHA-256 digest must be 64 lowercase hexadecimal characters.");

export const testerTestCaseSchema = z.object({
  name: z.string().trim().min(3).max(200),
  testType: z.enum(["unit", "integration", "e2e"]),
  description: z.string().trim().min(5).max(1000),
  expectedResult: z.string().trim().min(3).max(600),
  priority: z.enum(["high", "medium", "low"]),
});

const safeFileContentSchema = z
  .string()
  .transform((content) => content.replace(/\r\n/g, "\n"))
  .refine((content) => content.trim().length > 0 && content.length <= 20_000, {
    message: "Proposed test file content must be between 1 and 20,000 characters.",
  })
  .refine((content) => detectSecretInContent(content) === null, {
    message: "Proposed test file cannot contain hardcoded secrets or credential literals.",
  });

export const testerProposedFileSchema = z
  .object({
    filePath: safePatchPathSchema,
    operation: z.enum(["create", "update"]).optional(),
    fileContent: safeFileContentSchema.optional(),
    unifiedDiff: safeUnifiedDiffSchema.optional(),
    rationale: z.string().trim().min(5).max(1000),
    verificationStatus: z.enum(["changed", "verified_unchanged"]).optional(),
    baseSha256: sha256HexSchema.optional(),
    proposedSha256: sha256HexSchema.optional(),
  })
  .refine(
    (entry) => typeof entry.fileContent === "string" || typeof entry.unifiedDiff === "string",
    {
      message: "Proposed test file must supply fileContent (full revised file) or unifiedDiff.",
    },
  );

export const testerVerifiedUnchangedFileSchema = z
  .object({
    filePath: safePatchPathSchema,
    operation: z.enum(["update"]).optional().default("update"),
    baseSha256: sha256HexSchema,
    proposedSha256: sha256HexSchema,
    rationale: z.string().trim().min(5).max(1000),
    status: z.literal("verified_unchanged").optional().default("verified_unchanged"),
  })
  .refine((entry) => entry.baseSha256 === entry.proposedSha256, {
    message: "Verified unchanged file must have identical baseSha256 and proposedSha256.",
  });

export const testerVerificationOutcomeSchema = z.enum([
  "changes_proposed",
  "verified_no_changes",
  "mixed_changes_and_verified_unchanged",
]);

export const testerOutputSchema = z
  .object({
    testSummary: z.string().trim().min(10).max(2500),
    testCases: z.array(testerTestCaseSchema).min(1).max(30),
    proposedTestFiles: z.array(testerProposedFileSchema).max(10),
    verifiedUnchangedFiles: z.array(testerVerifiedUnchangedFileSchema).max(10).optional(),
    noChangesNeeded: z.boolean().optional(),
    verificationOutcome: testerVerificationOutcomeSchema.optional(),
    edgeCases: z.array(z.string().trim().min(3).max(500)).max(25),
    regressionRisks: z.array(z.string().trim().min(3).max(500)).max(25),
  })
  .superRefine((val, ctx) => {
    const hasProposedFiles = val.proposedTestFiles.length > 0;
    const hasVerifiedUnchanged = (val.verifiedUnchangedFiles?.length ?? 0) > 0;

    if (!hasProposedFiles && !hasVerifiedUnchanged) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["proposedTestFiles"],
        message:
          "Tester output cannot be empty: propose test file diffs or include verified unchanged test file records.",
      });
    }

    if (val.noChangesNeeded === true && hasProposedFiles) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["noChangesNeeded"],
        message: "noChangesNeeded cannot be true when proposedTestFiles contains entries.",
      });
    }

    if (val.noChangesNeeded === false && !hasProposedFiles) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["noChangesNeeded"],
        message: "noChangesNeeded cannot be false when proposedTestFiles is empty.",
      });
    }
  });

export const reviewerInputSchema = z.object({
  userPrompt: z.string().min(10).max(MAX_PROMPT_LENGTH),
  projectName: z.string().min(1).max(80),
  projectDescription: z.string().max(1000).nullable(),
  defaultBranch: z.string().min(1).max(100),
  plan: plannerOutputSchema,
  architecture: architectOutputSchema,
  sourceFiles: z.array(persistedSourceFileInputSchema).max(10),
  developerOutput: developerOutputSchema,
  testerOutput: testerOutputSchema.optional(),
});

export const TESTER_PROVIDER_SCHEMA_ID = "forgepilot.tester.v3";

export const TESTER_PROVIDER_JSON_SCHEMA: ProviderJsonSchema = {
  type: "object",
  properties: {
    testSummary: { type: "string" },
    testCases: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          testType: { type: "string", enum: ["unit", "integration", "e2e"] },
          description: { type: "string" },
          expectedResult: { type: "string" },
          priority: { type: "string", enum: ["high", "medium", "low"] },
        },
        required: ["name", "testType", "description", "expectedResult", "priority"],
      },
    },
    proposedTestFiles: {
      type: "array",
      items: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          operation: { type: "string", enum: ["create", "update"] },
          fileContent: { type: "string" },
          rationale: { type: "string" },
        },
        required: ["filePath", "operation", "fileContent", "rationale"],
      },
    },
    edgeCases: { type: "array", items: { type: "string" } },
    regressionRisks: { type: "array", items: { type: "string" } },
  },
  required: ["testSummary", "testCases", "proposedTestFiles", "edgeCases", "regressionRisks"],
};

export const testerInputSchema = z.object({
  userPrompt: z.string().min(10).max(MAX_PROMPT_LENGTH),
  projectName: z.string().min(1).max(80),
  projectDescription: z.string().max(1000).nullable(),
  defaultBranch: z.string().min(1).max(100),
  plan: plannerOutputSchema,
  sourceFiles: z.array(persistedSourceFileInputSchema).max(10),
  developerOutput: developerOutputSchema,
  reviewerOutput: reviewerOutputSchema,
  postDeveloperFiles: z.array(persistedSourceFileInputSchema).max(25).optional(),
});

export const patchApprovalActionSchema = z.object({
  action: z.enum(["approve", "reject"]),
});

export const summarizerOutputSchema = z.object({
  headline: z.string().trim().min(5).max(240),
  summaryText: z.string().trim().min(10).max(1600),
});

export const SUMMARIZER_PROVIDER_SCHEMA_ID = "forgepilot.summarizer.v1";

export const SUMMARIZER_PROVIDER_JSON_SCHEMA: ProviderJsonSchema = {
  type: "object",
  properties: {
    headline: { type: "string" },
    summaryText: { type: "string" },
  },
  required: ["headline", "summaryText"],
};

export type DeveloperPatch = z.infer<typeof developerPatchSchema>;
export type DeveloperInput = z.infer<typeof developerInputSchema>;
export type DeveloperOutput = z.infer<typeof developerOutputSchema>;
export type ReviewerFinding = z.infer<typeof reviewerFindingSchema>;
export type ReviewerInput = z.infer<typeof reviewerInputSchema>;
export type ReviewerOutput = z.infer<typeof reviewerOutputSchema>;
export type TesterInput = z.infer<typeof testerInputSchema>;
export type TesterOutput = z.infer<typeof testerOutputSchema>;
export type TesterVerifiedUnchangedFile = z.infer<typeof testerVerifiedUnchangedFileSchema>;
export type TesterVerificationOutcome = z.infer<typeof testerVerificationOutcomeSchema>;
export type PatchApprovalActionInput = z.infer<typeof patchApprovalActionSchema>;
export type SummarizerOutput = z.infer<typeof summarizerOutputSchema>;
