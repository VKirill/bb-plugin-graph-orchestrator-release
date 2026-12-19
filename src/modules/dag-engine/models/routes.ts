export type ExecutionRouteKind = "feature" | "fix" | "docs" | "research";

export type ExecutionStage =
  | "discovery"
  | "spec_adr"
  | "wave_dag"
  | "plan_critic"
  | "tdd_lock"
  | "wave_exec"
  | "review_fanout"
  | "merge_judge"
  | "code"
  | "stage0_gates"
  | "markdown_edit"
  | "path_verify"
  | "grounding"
  | "synthesis";

export interface ExecutionRouteRule {
  kind: ExecutionRouteKind;
  label: string;
  stages: readonly ExecutionStage[];
  allowsCodeEdits: boolean;
  allowsAnyRepoWrites: boolean;
  requiresSpecAndTddLock: boolean;
  canEscalateToFeature: boolean;
}

const FEATURE_STAGES: readonly ExecutionStage[] = [
  "discovery",
  "spec_adr",
  "wave_dag",
  "plan_critic",
  "tdd_lock",
  "wave_exec",
  "review_fanout",
  "merge_judge",
];

const FIX_STAGES: readonly ExecutionStage[] = [
  "code",
  "stage0_gates",
  "review_fanout",
  "merge_judge",
];

const DOCS_STAGES: readonly ExecutionStage[] = [
  "markdown_edit",
  "path_verify",
  "review_fanout",
  "merge_judge",
];

const RESEARCH_STAGES: readonly ExecutionStage[] = ["grounding", "synthesis"];

export const EXECUTION_ROUTES: readonly ExecutionRouteRule[] = [
  {
    kind: "feature",
    label: "Feature (Discovery -> ADR & Spec -> Wave DAG -> TDD Fail-First -> 4-Ray Review)",
    stages: FEATURE_STAGES,
    allowsCodeEdits: true,
    allowsAnyRepoWrites: true,
    requiresSpecAndTddLock: true,
    canEscalateToFeature: false,
  },
  {
    kind: "fix",
    label: "Fast Fix (Code -> Deterministic Gates -> Cross-Model Review -> Merge Judge)",
    stages: FIX_STAGES,
    allowsCodeEdits: true,
    allowsAnyRepoWrites: true,
    requiresSpecAndTddLock: false,
    canEscalateToFeature: true,
  },
  {
    kind: "docs",
    label: "Documentation (Markdown & Path Verification -> Review, Code Edits Locked)",
    stages: DOCS_STAGES,
    allowsCodeEdits: false,
    allowsAnyRepoWrites: true,
    requiresSpecAndTddLock: false,
    canEscalateToFeature: true,
  },
  {
    kind: "research",
    label: "Isolated Research (Read-Only Grounding & Scout Synthesis, Zero Repo Writes)",
    stages: RESEARCH_STAGES,
    allowsCodeEdits: false,
    allowsAnyRepoWrites: false,
    requiresSpecAndTddLock: false,
    canEscalateToFeature: true,
  },
];

export const EXECUTION_ROUTE_STAGES: Record<ExecutionRouteKind, readonly ExecutionStage[]> = {
  feature: FEATURE_STAGES,
  fix: FIX_STAGES,
  docs: DOCS_STAGES,
  research: RESEARCH_STAGES,
};

export function getExecutionRouteRule(kind: ExecutionRouteKind): ExecutionRouteRule {
  const rule = EXECUTION_ROUTES.find(route => route.kind === kind);
  if (!rule) {
    throw new Error("Unknown execution route: " + String(kind));
  }
  return rule;
}

export function canReroute(from: ExecutionRouteKind, to: ExecutionRouteKind): boolean {
  if (from === to) return false;
  const source = EXECUTION_ROUTES.find(route => route.kind === from);
  return Boolean(source && source.canEscalateToFeature && to === "feature");
}

interface RepoRelSegments {
  ok: boolean;
  segments: string[];
}

function splitRepoRelSegments(repoRelPosixPath: string): RepoRelSegments {
  if (typeof repoRelPosixPath !== "string") {
    return { ok: false, segments: [] };
  }
  let normalized = repoRelPosixPath.trim();
  if (normalized.length === 0) {
    return { ok: false, segments: [] };
  }
  if (normalized.includes("\\")) {
    return { ok: false, segments: [] };
  }
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (normalized.length === 0 || normalized.startsWith("/")) {
    return { ok: false, segments: [] };
  }
  const segments: string[] = [];
  const rawParts = normalized.split("/");
  for (const part of rawParts) {
    if (part.length === 0) {
      return { ok: false, segments: [] };
    }
    if (part === ".") {
      continue;
    }
    if (part === "..") {
      return { ok: false, segments: [] };
    }
    segments.push(part);
  }
  if (segments.length === 0) {
    return { ok: false, segments: [] };
  }
  return { ok: true, segments };
}

const CODE_OR_CONFIG_EXTENSIONS: readonly string[] = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".toml",
  ".lock",
  ".json",
  ".yaml",
  ".yml",
  ".sh",
];

function isCodeOrConfigBasename(basename: string): boolean {
  const lower = basename.toLowerCase();
  if (lower === "package.json" || lower === "package-lock.json") {
    return true;
  }
  if (lower.startsWith("tsconfig") && lower.endsWith(".json")) {
    return true;
  }
  const dotIndex = lower.lastIndexOf(".");
  if (dotIndex !== -1) {
    const extension = lower.slice(dotIndex);
    return CODE_OR_CONFIG_EXTENSIONS.includes(extension);
  }
  return false;
}

export function isDocumentationPath(repoRelPosixPath: string): boolean {
  const parsed = splitRepoRelSegments(repoRelPosixPath);
  if (!parsed.ok) {
    return false;
  }
  const segments = parsed.segments;
  const basename = segments[segments.length - 1];
  if (isCodeOrConfigBasename(basename)) {
    return false;
  }
  const lowerBasename = basename.toLowerCase();
  if (lowerBasename.endsWith(".md") || lowerBasename.endsWith(".mdx")) {
    return true;
  }
  if (basename.startsWith("README") || basename.startsWith("CHANGELOG")) {
    return true;
  }
  if (segments[0] === ".orchestrator" && segments[1] === "wiki" && segments.length >= 3) {
    return true;
  }
  if (segments[0] === "docs" && segments.length >= 2) {
    return true;
  }
  return false;
}

export type RouteMutationReasonCode =
  | "allowed"
  | "research_no_writes"
  | "docs_non_doc_path"
  | "invalid_path";

export interface RouteMutationViolation {
  path: string;
  reasonCode: Exclude<RouteMutationReasonCode, "allowed">;
  message: string;
}

export interface RouteMutationValidationResult {
  ok: boolean;
  route: ExecutionRouteKind;
  reasonCode: RouteMutationReasonCode;
  violations: RouteMutationViolation[];
  violatingPaths: string[];
}

function toInvalidPathViolation(path: string): RouteMutationViolation {
  return {
    path,
    reasonCode: "invalid_path",
    message: "Path is not a valid repo-relative POSIX path: " + String(path),
  };
}

export function validateRouteFileMutations(
  route: ExecutionRouteKind,
  modifiedRepoRelPaths: readonly string[],
): RouteMutationValidationResult {
  const paths = [...modifiedRepoRelPaths];
  const invalidPaths = paths.filter(path => !splitRepoRelSegments(path).ok);
  if (invalidPaths.length > 0) {
    return {
      ok: false,
      route,
      reasonCode: "invalid_path",
      violations: invalidPaths.map(toInvalidPathViolation),
      violatingPaths: [...invalidPaths],
    };
  }
  if (route === "research") {
    if (paths.length === 0) {
      return { ok: true, route, reasonCode: "allowed", violations: [], violatingPaths: [] };
    }
    return {
      ok: false,
      route,
      reasonCode: "research_no_writes",
      violations: paths.map(path => ({
        path,
        reasonCode: "research_no_writes" as const,
        message: "Research route forbids repository writes: " + String(path),
      })),
      violatingPaths: [...paths],
    };
  }
  if (route === "docs") {
    const nonDocPaths = paths.filter(path => !isDocumentationPath(path));
    if (nonDocPaths.length === 0) {
      return { ok: true, route, reasonCode: "allowed", violations: [], violatingPaths: [] };
    }
    return {
      ok: false,
      route,
      reasonCode: "docs_non_doc_path",
      violations: nonDocPaths.map(path => ({
        path,
        reasonCode: "docs_non_doc_path" as const,
        message: "Docs route permits documentation paths only: " + String(path),
      })),
      violatingPaths: [...nonDocPaths],
    };
  }
  return { ok: true, route, reasonCode: "allowed", violations: [], violatingPaths: [] };
}

export type DagRunLifecycleStatus = "active" | "completed" | "failed" | "cancelled";

export type RerouteRejectReasonCode =
  | "run_terminal"
  | "same_route"
  | "feature_cannot_downgrade"
  | "target_must_be_feature"
  | "empty_reason";

export type RerouteReasonCode = "reroute_allowed" | RerouteRejectReasonCode;

export interface RerouteAllowedResult {
  ok: true;
  from: ExecutionRouteKind;
  to: ExecutionRouteKind;
  trimmedReason: string;
  reasonCode: "reroute_allowed";
}

export interface RerouteRejectedResult {
  ok: false;
  from: ExecutionRouteKind;
  to: ExecutionRouteKind;
  trimmedReason: string;
  reasonCode: RerouteRejectReasonCode;
}

export type RerouteEvaluationResult = RerouteAllowedResult | RerouteRejectedResult;

export interface EvaluateRerouteInput {
  from: ExecutionRouteKind;
  to: ExecutionRouteKind;
  reason: string;
  currentStatus?: DagRunLifecycleStatus;
}

export function evaluateReroute(input: EvaluateRerouteInput): RerouteEvaluationResult {
  const from = input.from;
  const to = input.to;
  const currentStatus: DagRunLifecycleStatus = input.currentStatus ?? "active";
  const rawReason = typeof input.reason === "string" ? input.reason : "";
  const trimmedReason = rawReason.trim();
  if (currentStatus === "completed" || currentStatus === "failed" || currentStatus === "cancelled") {
    return { ok: false, from, to, trimmedReason, reasonCode: "run_terminal" };
  }
  if (from === to) {
    return { ok: false, from, to, trimmedReason, reasonCode: "same_route" };
  }
  if (from === "feature") {
    return { ok: false, from, to, trimmedReason, reasonCode: "feature_cannot_downgrade" };
  }
  if (to !== "feature") {
    return { ok: false, from, to, trimmedReason, reasonCode: "target_must_be_feature" };
  }
  if (trimmedReason.length === 0) {
    return { ok: false, from, to, trimmedReason, reasonCode: "empty_reason" };
  }
  return { ok: true, from, to, trimmedReason, reasonCode: "reroute_allowed" };
}
