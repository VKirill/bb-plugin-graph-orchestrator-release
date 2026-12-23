import type {
  HandoffRouteKind,
  HandoffRoutePlan,
  HandoffRouteSize,
  HandoffWorkType,
} from "@/src/contracts/handoff-schemas";
import type { ReviewChange } from "@/src/contracts/run-workspace-schemas";

/** Up to this many source files a fix with a known cause goes straight to the coder. */
export const TINY_ROUTE_MAX_CODE_FILES = 3;
/** Above either limit a change is large, whatever the request promised. */
export const NORMAL_ROUTE_MAX_CODE_FILES = 5;
export const NORMAL_ROUTE_MAX_CODE_LINES = 400;

/** One task card. A request that does not fit holds several tasks and needs a plan that splits it. */
export const CARD_MAX_CHARS = 2500;

export type RepoPathKind = "code" | "test" | "doc" | "generated";

const TEST_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|__mocks__|__snapshots__|fixtures|e2e|specs?)\/|[._-](?:test|spec)\.[a-z0-9]+$|(?:^|\/)test_[^/]+\.py$/i;
const GENERATED_PATH_RE =
  /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.ya?ml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|cargo\.lock|composer\.lock|gemfile\.lock|go\.sum)$|\.(?:map|min\.js|min\.css)$/i;
const DOC_PATH_RE = /\.(?:md|mdx|rst|adoc|txt|csv|tsv|pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|gif|avif)$|(?:^|\/)(?:license|notice)$/i;
/** Text files that decide what is built or installed. */
const BUILD_TEXT_PATH_RE = /(?:^|\/)(?:(?:requirements|constraints)[^/]*|cmakelists)\.txt$|(?:^|\/)requirements\/[^/]+\.txt$/i;
const STYLE_PATH_RE = /\.(?:css|scss|sass|less)$/i;

/** One spelling per file: `src/./a.ts`, `src//a.ts` and `src\\a.ts` are all `src/a.ts`. */
export function normalizeRepoPath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").split("/").filter((part) => part !== "" && part !== ".").join("/");
}

/** Every path of a plan starts at the project folder, and "..", even inside it, would give one file two names. */
export function leavesProject(rawPath: string): boolean {
  const path = rawPath.trim().replace(/\\/g, "/");
  return path.startsWith("/") || path.startsWith("~") || /^[A-Za-z]:/.test(path) || path.split("/").includes("..");
}

/** Two spellings that differ only in case are one file on macOS and Windows. */
export function repoPathKey(raw: string): string {
  return normalizeRepoPath(raw).toLowerCase();
}

/** Brackets are ordinary characters here: `src/app/[id]/page.tsx` is one file, not a pattern. */
export function isPathPattern(path: string): boolean {
  return /[*?]|\{[^{}]*,[^{}]*\}/.test(path);
}

/** The fixed part of an owned path: `src/core/**` and `src/core/*.ts` both own `src/core`. */
export function ownedPathRoot(path: string): string {
  const segments = repoPathKey(path).split("/");
  // Braces may hold a slash, so the whole path is asked first and then cut where the pattern begins.
  const firstGlob = isPathPattern(path) ? segments.findIndex(segment => /[*?{]/.test(segment)) : -1;
  return (firstGlob < 0 ? segments : segments.slice(0, firstGlob)).join("/");
}

export function handoffOwnsPathsOverlap(left: readonly string[], right: readonly string[]): boolean {
  for (const leftPath of left) {
    for (const rightPath of right) {
      if (repoPathKey(leftPath) === "" || repoPathKey(rightPath) === "") {
        continue;
      }
      const normalizedLeft = ownedPathRoot(leftPath);
      const normalizedRight = ownedPathRoot(rightPath);
      if (
        // A pattern such as `**/*.test.ts` can match anywhere in the repository.
        normalizedLeft === "" ||
        normalizedRight === "" ||
        normalizedLeft === normalizedRight ||
        normalizedLeft.startsWith(normalizedRight + "/") ||
        normalizedRight.startsWith(normalizedLeft + "/")
      ) {
        return true;
      }
    }
  }
  return false;
}

const CI_PATH_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$|(?:^|\/)\.gitlab-ci\.ya?ml$/i;

/** Tests, documents and lock files come along with a change; they do not make it bigger. */
export function classifyRepoPath(rawPath: string): RepoPathKind {
  const path = normalizeRepoPath(rawPath);
  if (GENERATED_PATH_RE.test(path)) return "generated";
  // A workflow called test.yml decides what is built and released; it is no test.
  if (CI_PATH_RE.test(path)) return "code";
  if (TEST_PATH_RE.test(path)) return "test";
  if (DOC_PATH_RE.test(path) && !BUILD_TEXT_PATH_RE.test(path)) return "doc";
  return "code";
}

const RISK_WORDS: readonly { tag: string; words: ReadonlySet<string> }[] = [
  {
    tag: "payments/billing",
    words: new Set([
      "payment", "payments", "billing", "checkout", "invoice", "invoices", "refund", "refunds", "subscription",
      "subscriptions", "stripe", "yookassa", "yoomoney", "cloudpayments", "tariff", "tariffs", "paywall",
    ]),
  },
  {
    tag: "auth/security",
    words: new Set([
      "auth", "oauth", "oauth2", "authentication", "authorization", "jwt", "rbac", "csrf", "credential", "credentials",
      "secret", "secrets", "permission", "permissions", "login", "signin", "password", "passwords", "encryption",
    ]),
  },
  { tag: "database/migrations", words: new Set(["migration", "migrations", "alembic", "prisma", "drizzle"]) },
  { tag: "personal data", words: new Set(["gdpr", "pii", "privacy"]) },
  { tag: "deploy/infra", words: new Set(["deploy", "deployment", "terraform", "ansible", "kubernetes", "k8s"]) },
];

const INFRA_PATH_RE =
  /(?:^|\/)\.github\/workflows\/|(?:^|\/)\.gitlab-ci\.ya?ml$|(?:^|\/)(?:dockerfile[^/]*|(?:docker-)?compose[^/]*\.ya?ml)$|(?:^|\/)(?:nginx|angie|systemd)\/|\.service$/i;

/** Files that decide how the project is built, run or served. */
export function isInfraPath(path: string): boolean {
  return INFRA_PATH_RE.test(normalizeRepoPath(path));
}

function wordsOfPath(path: string): Set<string> {
  return new Set(
    path
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      // `JWTVerifier` holds the word `jwt`; `OAuth` stays one word.
      .replace(/([A-Z]{2,})([A-Z][a-z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word !== ""),
  );
}

function segmentMatches(segment: string, pattern: string): boolean {
  if (!/[*?]/.test(pattern)) return segment === pattern;
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*+/g, "[^/]*").replace(/\?/g, "[^/]");
  return new RegExp("^" + source + "$").test(segment);
}

/**
 * A zone matches whole folder or file names, so `auth/**` does not catch `src/authors/list.ts`. It matches at
 * any depth, and `**` stands for any number of folders: `src/**\/vault/**` catches `src/lib/vault/index.ts`.
 */
export function matchesRiskZone(rawPath: string, zone: string): boolean {
  const parts: string[][] = [[]];
  for (const segment of repoPathKey(zone).split("/")) {
    if (/^\*{2,}$/.test(segment)) parts.push([]);
    else if (segment !== "") parts[parts.length - 1]!.push(segment);
  }
  const wanted = parts.filter((part) => part.length > 0);
  if (!wanted.some((part) => part.some((segment) => /[^*?]/.test(segment)))) return false;
  const segments = repoPathKey(rawPath).split("/");
  let from = 0;
  for (const part of wanted) {
    let start = from;
    while (start + part.length <= segments.length && !part.every((name, offset) => segmentMatches(segments[start + offset]!, name))) {
      start += 1;
    }
    if (start + part.length > segments.length) return false;
    from = start + part.length;
  }
  return true;
}

/** Zones are the owner's own list, so they count for documents too. Tests and lock files count when a zone names them. */
function zoneApplies(path: string, kind: RepoPathKind, zone: string): boolean {
  return (kind === "code" || kind === "doc" || classifyRepoPath(zone) === kind) && matchesRiskZone(path, zone);
}

/** Risk comes from the files a change touches. Words of a request ("do not touch payments") say nothing. */
export function riskTagsOfPaths(paths: readonly string[], zones: readonly string[] = []): string[] {
  const tags = new Set<string>();
  for (const rawPath of paths) {
    const kind = classifyRepoPath(rawPath);
    const path = normalizeRepoPath(rawPath);
    for (const zone of zones) {
      if (zoneApplies(path, kind, zone)) tags.add("zone:" + zone);
    }
    if (kind !== "code") continue;
    const words = wordsOfPath(path);
    for (const category of RISK_WORDS) {
      if ([...category.words].some((word) => words.has(word))) tags.add(category.tag);
    }
    if (isInfraPath(path)) tags.add("deploy/infra");
  }
  return [...tags];
}

const REVIEWER_ORDER = ["spec-critic", "code-critic", "security-critic", "visual-critic"] as const;

function orderedReviewers(kinds: Iterable<string>): string[] {
  const wanted = new Set(kinds);
  return REVIEWER_ORDER.filter((kind) => wanted.has(kind));
}

export interface BuildRoutePlanInput {
  routeKind: HandoffRouteKind;
  workType: HandoffWorkType;
  size: HandoffRouteSize;
  /** Files the request or its tasks name. */
  knownPaths: readonly string[];
  riskTags: readonly string[];
  riskZones: readonly string[];
  researchRays: readonly string[];
  fromCards?: boolean;
  /** Asked for as a repair, even when it needs a plan. */
  repair?: boolean;
}

/**
 * Which stages a code run needs. Size and the unknown choose the stages; risk only adds a reviewer.
 * Null for texts, documents and research: those keep the stages of their route.
 */
export function buildRoutePlan(input: BuildRoutePlanInput): HandoffRoutePlan | null {
  if (input.routeKind !== "feature" && input.routeKind !== "fix") return null;
  if (input.workType !== "backend" && input.workType !== "frontend-design") return null;
  const reviewers = new Set<string>();
  if (input.workType === "frontend-design") {
    reviewers.add("visual-critic");
    const codePaths = input.knownPaths.filter((path) => classifyRepoPath(path) === "code");
    const stylesOnly = codePaths.length > 0 && codePaths.every((path) => STYLE_PATH_RE.test(path));
    if (input.size !== "tiny" || !stylesOnly) reviewers.add("code-critic");
  } else {
    reviewers.add("code-critic");
  }
  if (input.size === "large" || input.size === "unclear") reviewers.add("spec-critic");
  if (input.riskTags.length > 0) reviewers.add("security-critic");
  return {
    version: 1,
    size: input.size,
    researchRays: [...input.researchRays],
    reviewers: orderedReviewers(reviewers),
    riskZones: [...input.riskZones],
    ...(input.fromCards === true ? { fromCards: true } : {}),
    ...(input.repair === true ? { repair: true } : {}),
  };
}

/** One paragraph for the agent that started the run: which stages come, which do not, and why. */
export function explainRoutePlan(routeKind: HandoffRouteKind, plan: HandoffRoutePlan, coderCount: number): string {
  const fromCards = plan.fromCards === true;
  const withArchitect = routeKind === "feature" && !fromCards;
  const runs = [
    ...(plan.researchRays.length > 0 ? [plan.researchRays.length === 1 ? "research" : `${plan.researchRays.length} research passes`] : []),
    ...(withArchitect ? ["architect"] : []),
    fromCards ? `one coder per card (${coderCount})` : withArchitect ? "coders" : "coder",
    "project checks",
    plan.reviewers.join(" + "),
    plan.reviewers.includes("security-critic") ? "judge" : "judge (only when a check or a reviewer leaves something open, or the change turns out risky)",
    "delivery",
  ];
  const leftOut = [
    ...(plan.researchRays.length > 0 ? [] : [`research (${fromCards ? "the cards name the files" : "nothing in the request is unknown"})`]),
    ...(withArchitect ? [] : [`architect (${fromCards ? "the cards are the plan" : "one small task"})`]),
    ...(plan.reviewers.includes("security-critic") ? [] : ["security-critic (no named file is a risk; it joins when the real change touches one)"]),
  ];
  return `Stages: ${runs.join(" → ")}.` + (leftOut.length === 0 ? "" : ` Left out: ${leftOut.join("; ")}.`);
}

export interface MeasuredChange {
  codeFileCount: number;
  codeLineCount: number;
  /** Something else than styles changed, so a look at the screen is not enough. */
  hasLogic: boolean;
  riskTags: string[];
  large: boolean;
}

/** Measures what the coder really changed. */
export function measureReviewChange(change: ReviewChange, riskZones: readonly string[] = []): MeasuredChange {
  const codeFiles = change.files.filter((file) => classifyRepoPath(file.path) === "code");
  const codeLineCount = codeFiles.reduce((sum, file) => sum + (file.added ?? 0) + (file.deleted ?? 0), 0);
  // Only the first files are listed one by one; a change that does not fit the list is large anyway.
  const listIsCut = change.fileCount > change.files.length;
  const otherPaths = change.otherPaths ?? [];
  const riskTags = riskTagsOfPaths([...change.files.map((file) => file.path), ...otherPaths], riskZones);
  // Names that nobody saw may be anything.
  if ((change.otherPathCount ?? 0) > otherPaths.length) riskTags.push("more files than can be listed");
  return {
    codeFileCount: codeFiles.length,
    codeLineCount,
    hasLogic: codeFiles.some((file) => !STYLE_PATH_RE.test(file.path)),
    riskTags,
    large: listIsCut || codeFiles.length > NORMAL_ROUTE_MAX_CODE_FILES || codeLineCount > NORMAL_ROUTE_MAX_CODE_LINES,
  };
}

/**
 * Reviewers of this round. The real change can add reviewers to the plan, it never removes one. Who already
 * reviewed this run stays, even when a repair made the change smaller: only that reviewer knows its findings.
 */
export function reviewersForRoutePlan(
  plan: HandoffRoutePlan,
  change: ReviewChange | null | undefined,
  alreadyReviewed: Iterable<string> = [],
): string[] {
  const reviewers = new Set([...plan.reviewers, ...alreadyReviewed]);
  if (change !== null && change !== undefined) {
    const measured = measureReviewChange(change, plan.riskZones);
    if (measured.large) reviewers.add("spec-critic");
    if (measured.hasLogic) reviewers.add("code-critic");
    if (measured.riskTags.length > 0) reviewers.add("security-critic");
  }
  return orderedReviewers(reviewers);
}

/** Risk of a run once its real change is known: the change can raise it, never lower it. */
export function riskTierOfRun(run: {
  riskTier?: "low" | "medium" | "high" | undefined;
  routePlan?: HandoffRoutePlan | null | undefined;
  reviewChange?: ReviewChange | null | undefined;
}): "low" | "medium" | "high" {
  const promised = run.riskTier ?? "medium";
  if (run.reviewChange === null || run.reviewChange === undefined) return promised;
  // Runs for texts and marketing have no route plan, but their plan may own code as well.
  const measured = measureReviewChange(run.reviewChange, run.routePlan?.riskZones);
  if (measured.riskTags.length > 0) return "high";
  return measured.large && promised === "low" ? "medium" : promised;
}

/** True when the real change is known and still as small and harmless as a tiny task. */
export function changeStayedTiny(plan: HandoffRoutePlan, change: ReviewChange | null | undefined): boolean {
  if (plan.size !== "tiny" || change === null || change === undefined) return false;
  const measured = measureReviewChange(change, plan.riskZones);
  return !measured.large && measured.riskTags.length === 0 && measured.codeFileCount <= TINY_ROUTE_MAX_CODE_FILES;
}
