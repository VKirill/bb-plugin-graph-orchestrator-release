import {
  modelInversionPlanSchema,
  type ModelInversionPlan,
  type ReviewModelFamily,
  type ReviewRay,
  type Stage0ScratchMergeReceipt,
} from "@/src/contracts/review-schemas";

export interface Stage0EvaluationResult {
  passed: boolean;
  blockingReasons: string[];
}

export function evaluateStage0Receipt(receipt: Stage0ScratchMergeReceipt): Stage0EvaluationResult {
  const blockingReasons: string[] = [];

  if (!receipt.mergeClean || receipt.conflictingPaths.length > 0) {
    blockingReasons.push("merge_conflict");
  }
  if (receipt.checks.build.launched && receipt.checks.build.exitCode !== 0) {
    blockingReasons.push("build_failed");
  }
  if (receipt.checks.tests.launched && receipt.checks.tests.exitCode !== 0) {
    blockingReasons.push("tests_failed");
  }
  if (receipt.checks.tests.selfServingTestViolation === true) {
    blockingReasons.push("self_serving_test_violation");
  }
  if (receipt.checks.lint.launched && receipt.checks.lint.exitCode !== 0) {
    blockingReasons.push("lint_failed");
  }
  if (receipt.checks.gitleaks.findingsCount !== null && receipt.checks.gitleaks.findingsCount > 0) {
    blockingReasons.push("gitleaks_secrets_detected");
  }
  if (receipt.blastRadius.outOfScopePaths.length > 0) {
    blockingReasons.push("out_of_scope_paths");
  }

  return {
    passed: blockingReasons.length === 0,
    blockingReasons,
  };
}

export interface SelfServingTestDetectionResult {
  violation: boolean;
  details: string[];
}

const SKIPPED_TEST_PATTERN = /\b(?:it|test|describe)\.(?:skip|todo)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/;
const TAUTOLOGICAL_ASSERTION_PATTERNS: readonly RegExp[] = [
  /expect\s*\(\s*true\s*\)\s*\.\s*toBe\s*\(\s*true\s*\)/,
  /expect\s*\(\s*false\s*\)\s*\.\s*toBe\s*\(\s*false\s*\)/,
  /expect\s*\(\s*1\s*\)\s*\.\s*toBe\s*\(\s*1\s*\)/,
  /expect\s*\(\s*0\s*\)\s*\.\s*toBe\s*\(\s*0\s*\)/,
];
const ASSERTION_PATTERN = /\b(?:expect|assert)\s*[.(]/;

export function detectSelfServingTestPatterns(diffText: string): SelfServingTestDetectionResult {
  const addedLines: string[] = [];
  const removedLines: string[] = [];

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) {
      continue;
    }
    if (line.startsWith("+")) {
      addedLines.push(line.slice(1));
    } else if (line.startsWith("-")) {
      removedLines.push(line.slice(1));
    }
  }

  const details: string[] = [];
  let addedAssertionCount = 0;
  let removedAssertionCount = 0;

  for (const line of addedLines) {
    const trimmedLine = line.trim();
    if (ASSERTION_PATTERN.test(line)) {
      addedAssertionCount += 1;
    }
    if (SKIPPED_TEST_PATTERN.test(line)) {
      details.push(`added_skipped_test: ${trimmedLine}`);
    }
    if (TAUTOLOGICAL_ASSERTION_PATTERNS.some(pattern => pattern.test(line))) {
      details.push(`added_tautological_assertion: ${trimmedLine}`);
    }
    if (line.includes("eslint-disable")) {
      details.push(`added_eslint_disable: ${trimmedLine}`);
    }
  }

  for (const line of removedLines) {
    if (ASSERTION_PATTERN.test(line)) {
      removedAssertionCount += 1;
    }
  }

  if (removedAssertionCount > 0 && addedAssertionCount === 0) {
    details.push(
      `removed_assertions_without_replacement: removed=${removedAssertionCount}, added=0`,
    );
  }

  return {
    violation: details.length > 0,
    details,
  };
}

export function inferReviewModelFamily(modelId: string, providerGroup?: string): ReviewModelFamily {
  const modelText = modelId.toLowerCase();
  const providerText = providerGroup === undefined ? "" : providerGroup.toLowerCase();
  const combinedText = `${modelText} ${providerText}`;

  if (combinedText.includes("claude") || combinedText.includes("anthropic")) {
    return "anthropic";
  }
  if (
    combinedText.includes("gpt") ||
    /(?:^|[-_/.:\s])o(?:1|3|4)(?:$|[-_/.:\s])/.test(combinedText) ||
    combinedText.includes("codex") ||
    combinedText.includes("openai")
  ) {
    return "openai";
  }
  if (
    combinedText.includes("gemini") ||
    combinedText.includes("google") ||
    combinedText.includes("gemma")
  ) {
    return "google";
  }
  return "other";
}

export interface ModelInversionCritic {
  model: string;
  family: ReviewModelFamily;
}

export const DEFAULT_INVERSION_CRITICS: readonly ModelInversionCritic[] = [
  { model: "claude-opus-5-6", family: "anthropic" },
  { model: "gpt-6.3-astra", family: "openai" },
  { model: "gemini-3.1-pro", family: "google" },
];

function normalizeTouchedPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\/+/, "").toLowerCase();
}

export function hasUiTouchedPaths(touchedPaths: readonly string[]): boolean {
  const uiExtensions = [".tsx", ".jsx", ".css", ".scss", ".html", ".vue", ".svelte"];
  return touchedPaths.some(path => {
    const normalizedPath = normalizeTouchedPath(path);
    return uiExtensions.some(extension => normalizedPath.endsWith(extension)) ||
      normalizedPath.includes("/ui/") ||
      normalizedPath.includes("/components/") ||
      normalizedPath.startsWith("ui/") ||
      normalizedPath.startsWith("components/");
  });
}

export interface ModelInversionPlanInput {
  authorModel: string;
  authorProviderGroup?: string;
  touchedPaths: readonly string[];
  availableCritics?: readonly ModelInversionCritic[];
}

const REVIEW_RAY_ORDER: readonly ReviewRay[] = ["code", "security", "spec_adr", "visual_e2e"];

function selectVerifierCritic(
  critic: ModelInversionCritic,
  invertedCritics: readonly ModelInversionCritic[],
): ModelInversionCritic {
  const invertedFamilies = new Set(invertedCritics.map(candidate => candidate.family));
  if (invertedFamilies.size >= 2) {
    const crossFamilyVerifier = invertedCritics.find(candidate => candidate.family !== critic.family);
    if (crossFamilyVerifier !== undefined) {
      return crossFamilyVerifier;
    }
  }
  const differentModelVerifier = invertedCritics.find(candidate => candidate.model !== critic.model);
  return differentModelVerifier ?? critic;
}

export function buildModelInversionPlan(input: ModelInversionPlanInput): ModelInversionPlan {
  const authorFamily = inferReviewModelFamily(input.authorModel, input.authorProviderGroup);
  const critics = input.availableCritics ?? DEFAULT_INVERSION_CRITICS;
  const invertedCritics = critics.filter(critic => critic.family !== authorFamily);

  if (invertedCritics.length === 0) {
    throw new Error(
      `Model-Inversion violation: no critic available outside author family "${authorFamily}" ` +
      `for author model "${input.authorModel}".`,
    );
  }

  const visualE2eEnabled = hasUiTouchedPaths(input.touchedPaths);
  const rays = REVIEW_RAY_ORDER.map((ray, index) => {
    const critic = invertedCritics[index % invertedCritics.length];
    const verifier = selectVerifierCritic(critic, invertedCritics);
    return {
      ray,
      enabled: ray === "visual_e2e" ? visualE2eEnabled : true,
      criticModel: critic.model,
      criticFamily: critic.family,
      verifierModel: verifier.model,
      verifierFamily: verifier.family,
    };
  });

  return modelInversionPlanSchema.parse({
    authorFamily,
    rays,
  });
}
