import type { ArchitectOutput, DeveloperOutput, PlannerOutput } from "./agent-schemas";

export interface TraceabilityConflict {
  id: string;
  source: "architect_vs_user" | "architect_vs_planner";
  description: string;
  precedenceRule: string;
}

export interface TraceabilityAnalysis {
  userForbidsRounding: boolean;
  userRequestsRounding: boolean;
  userPreservesSignature: boolean;
  archSuggestsRounding: boolean;
  conflicts: TraceabilityConflict[];
  traceabilityGuidance: string[];
}

const FORBIDS_ROUNDING_RE =
  /\b(?:no|without|do not|never|avoid)\b[^.\n]{0,80}\b(?:arbitrary\s+|monetary\s+|decimal\s+)?rounding\b/i;

const EXPLICIT_ROUNDING_RE =
  /\b(?:round(?:ed|ing)?\s+to\s+(?:two|three|2|3|\d+)\s+decimal|apply\s+(?:monetary|currency)\s+rounding|require[sd]?\s+(?:two-decimal\s+)?rounding)\b/i;

const PRESERVE_SIGNATURE_RE =
  /\b(?:preserve|keep|maintain)\b[^.\n]{0,60}\b(?:function\s+|existing\s+|exported\s+)?signature\b/i;

const ARCH_ROUNDING_RE =
  /\b(?:round(?:ed|ing)?\s+to\s+(?:two|2)\s+decimal|precision\s+rounding|monetary\s+rounding|currency\s+rounding|Math\.round)\b/i;

function extractUserNegativeAndPositiveConstraints(userPrompt: string, plan: PlannerOutput) {
  const userAndPlanLines = [
    userPrompt,
    plan.objective,
    ...plan.requirements,
    ...plan.subtasks.map((s) => `${s.title}. ${s.description}`),
  ];

  let userForbidsRounding = false;
  let userRequestsRounding = false;
  let userPreservesSignature = false;

  for (const text of userAndPlanLines) {
    if (FORBIDS_ROUNDING_RE.test(text)) {
      userForbidsRounding = true;
    } else if (EXPLICIT_ROUNDING_RE.test(text)) {
      userRequestsRounding = true;
    }
    if (PRESERVE_SIGNATURE_RE.test(text)) {
      userPreservesSignature = true;
    }
  }

  // An explicit prohibition always wins over any incidental positive phrase.
  if (userForbidsRounding) {
    userRequestsRounding = false;
  }

  return {
    userForbidsRounding,
    userRequestsRounding,
    userPreservesSignature,
  };
}

/**
 * Audits precedence consistency across explicit user requirements (Tier 1), accepted Planner
 * requirements (Tier 2), and Architect recommendations (Tier 3/4), flagging any unrequested
 * architectural inventions before implementation.
 */
export function analyzeRequirementsTraceability(params: {
  userPrompt: string;
  plan: PlannerOutput;
  architecture: ArchitectOutput;
}): TraceabilityAnalysis {
  const { userForbidsRounding, userRequestsRounding, userPreservesSignature } =
    extractUserNegativeAndPositiveConstraints(params.userPrompt, params.plan);

  const archText = [
    params.architecture.architectureSummary,
    ...params.architecture.apiChanges,
    ...params.architecture.dataFlows,
    ...params.architecture.implementationSteps,
    ...params.architecture.components.map((c) => `${c.name}: ${c.responsibility}`),
  ].join("\n");

  const archSuggestsRounding = ARCH_ROUNDING_RE.test(archText);
  const conflicts: TraceabilityConflict[] = [];
  const traceabilityGuidance: string[] = [];

  if (archSuggestsRounding && userForbidsRounding) {
    conflicts.push({
      id: "architect-rounding-contradicts-user",
      source: "architect_vs_user",
      description:
        "Architect output recommends decimal/currency rounding, which directly conflicts with the explicit requirement prohibiting arbitrary rounding.",
      precedenceRule:
        "Explicit user requirements and accepted Planner requirements strictly override conflicting Architect recommendations. Do NOT implement Math.round / toFixed rounding.",
    });
  } else if (archSuggestsRounding && !userRequestsRounding) {
    conflicts.push({
      id: "architect-invented-unrequested-rounding",
      source: "architect_vs_planner",
      description:
        "Architect output suggests decimal/currency rounding that was never requested by the user or accepted Planner requirements.",
      precedenceRule:
        "Optional architectural recommendations must not silently invent mandatory functional behavior. Preserve exact precision unless rounding is explicitly requested.",
    });
  }

  if (userPreservesSignature) {
    const signatureChangeHint = params.architecture.apiChanges.some((change) =>
      /\b(?:return\s+(?:an\s+)?object|wrap\s+result|add\s+(?:optional\s+)?(?:options|config|rounding)\s+param|change\s+return\s+type)\b/i.test(
        change,
      ),
    );
    if (signatureChangeHint) {
      conflicts.push({
        id: "architect-api-signature-drift",
        source: "architect_vs_user",
        description:
          "Architect apiChanges proposes altering function parameters or return shapes despite an explicit signature-preservation requirement.",
        precedenceRule:
          "Preserve the exact existing function/API signature as required by the user and Planner.",
      });
    }
  }

  if (conflicts.length > 0) {
    traceabilityGuidance.push(
      "PRECEDENCE ORDER: (1) Explicit user requirements > (2) Accepted Planner requirements > (3) Aligned Architect decisions > (4) Optional Architect recommendations.",
      ...conflicts.map((c) => `CONFLICT [${c.id}]: ${c.description} -> RULE: ${c.precedenceRule}`),
    );
  }

  return {
    userForbidsRounding,
    userRequestsRounding,
    userPreservesSignature,
    archSuggestsRounding,
    conflicts,
    traceabilityGuidance,
  };
}

/**
 * Checks Developer implementation diffs/content for unauthorized rounding introduced in violation
 * of user/Planner constraints or without explicit requirement authorization.
 */
export function detectUnauthorizedRoundingInDeveloperOutput(params: {
  userPrompt: string;
  plan: PlannerOutput;
  developerOutput: Pick<DeveloperOutput, "patches">;
}): { hasViolation: boolean; reason: string | null; evidence: string | null } {
  const { userForbidsRounding, userRequestsRounding } = extractUserNegativeAndPositiveConstraints(
    params.userPrompt,
    params.plan,
  );
  if (userRequestsRounding) {
    return { hasViolation: false, reason: null, evidence: null };
  }

  const implAddedLines: string[] = [];
  for (const patch of params.developerOutput.patches) {
    if (/(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(patch.filePath)) {
      continue;
    }
    for (const line of patch.unifiedDiff.replace(/\r\n/g, "\n").split("\n")) {
      if (line.startsWith("+") && !line.startsWith("+++ ")) {
        implAddedLines.push(line.slice(1));
      }
    }
  }

  const addedText = implAddedLines.join("\n");
  const roundingMatch = /\bMath\.(?:round|floor|ceil)\s*\([^)]*\*[^)]*10\d*|\btoFixed\s*\(/.exec(
    addedText,
  );
  if (!roundingMatch) {
    return { hasViolation: false, reason: null, evidence: null };
  }

  if (userForbidsRounding) {
    return {
      hasViolation: true,
      reason:
        "Implementation introduces monetary/decimal rounding despite explicit user/Planner prohibition against arbitrary rounding.",
      evidence: roundingMatch[0],
    };
  }

  return {
    hasViolation: true,
    reason:
      "Implementation introduces unrequested decimal rounding without any authorizing user or Planner requirement.",
    evidence: roundingMatch[0],
  };
}
