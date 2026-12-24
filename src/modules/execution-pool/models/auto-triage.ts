import type {
  HandoffAutoTriageDecision,
  HandoffRouteKind,
  HandoffRouteSize,
  HandoffWaveTask,
  HandoffWorkType,
} from "@/src/contracts/handoff-schemas";
import {
  CARD_MAX_CHARS,
  classifyRepoPath,
  isInfraPath,
  NORMAL_ROUTE_MAX_CODE_FILES,
  matchesRiskZone,
  normalizeRepoPath,
  riskTagsOfPaths,
  TINY_ROUTE_MAX_CODE_FILES,
} from "./route-plan";
import { CARD_MAX_FILES } from "./task-cards";

/** Source files of two neighbouring modules that one coder still holds in one go. */
const COHESIVE_MAX_CODE_FILES = 8;

function isCohesiveSlice(codeFileCount: number, moduleCount: number): boolean {
  return moduleCount <= 1 ? codeFileCount <= CARD_MAX_FILES : moduleCount === 2 && codeFileCount <= COHESIVE_MAX_CODE_FILES;
}

export interface HandoffAutoTriageInput {
  requestedRouteKind: HandoffRouteKind;
  requestedWorkType: HandoffWorkType;
  title: string;
  goal: string;
  waveTasks?: readonly HandoffWaveTask[];
  /** The tasks are finished cards: the caller already knows the files and the split, so nothing is planned. */
  fromCards?: boolean;
  /** The check of a whole big plan: one agent proves and repairs the product, nothing is planned. */
  ofWholeProduct?: boolean;
  slopFreeZones?: readonly string[];
  parallelResearchEnabled?: boolean;
  defaultParallelResearchEnabled?: boolean;
}

/** Endings of web names that are not also endings of source files. */
const WEB_ENDING =
  "com|org|net|io|ru|dev|app|pro|ai|me|co|info|biz|site|online|store|shop|xyz|tech|cloud|su|kz|ua|by|uz|am|ge|uk|us|de|fr|es|it|eu|tr|cz|nl|se|jp|cn|in|br";
/**
 * Web and mail addresses, with or without a scheme. Their last part may look like a file. Each one is tried only
 * where a name begins and has bounded parts: a long text without spaces must not be searched again from every letter.
 */
const ADDRESS_IN_TEXT_RE = new RegExp(
  [
    "\\b[a-z][a-z0-9+.-]{0,20}:\\/\\/(?:\\[[0-9a-f:.]{2,45}\\])?[^\\s)\\]>\"'`»]+",
    "(?<![\\w.-])[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,8}:\\d{2,5}\\/[^\\s)\\]>\"'`»]*",
    "(?<![\\w.-])(?:[a-z0-9-]{1,63}\\.){1,8}(?:" + WEB_ENDING + ")\\/[^\\s)\\]>\"'`»]*",
    "(?<![\\w.+-])[\\w.+-]{1,64}@[a-z0-9-]{1,63}\\.[a-z0-9.]{1,190}",
  ].join("|"),
  "gi",
);
/** Only known endings make a word a file: `v1.10/v1.11`, `repo.git` and `and/or.Then` are none. */
const FILE_ENDING =
  "ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|swift|rb|php|cs|c|h|cc|cpp|hpp|m|mm|dart|lua|luau|gd|tscn|ex|exs|scala|" +
  "sql|prisma|graphql|gql|proto|sh|bash|zsh|ps1|bat|yml|yaml|json|jsonc|json5|toml|ini|conf|cfg|env|properties|xml|plist|gradle|" +
  "cshtml|razor|vb|fs|clj|cljs|erl|hs|jl|nim|zig|sol|hcl|tfvars|cmake|twig|blade|liquid|jsp|aspx|" +
  "service|timer|tf|css|scss|sass|less|vue|svelte|astro|html|htm|hbs|ejs|md|mdx|txt|rst|adoc|csv|lock|png|jpg|jpeg|webp|svg|gif|snap|[Dd]ockerfile";
/** A folder may be a route group or a parameter of a web framework: `(auth)`, `[id]`, `[[...slug]]`, `$id`. */
const FOLDER_IN_TEXT = "(?:[\\p{L}\\p{N}_.@+$~-]|\\[{1,2}[\\p{L}\\p{N}_.-]{1,60}\\]{1,2}|\\([\\p{L}\\p{N}_.-]{1,60}\\)){1,120}";
const PATH_IN_TEXT_RE = new RegExp(
  // A slash after a bracket goes on with a longer path that did not match as a whole; its end alone would mislead.
  "(?<![\\p{L}\\p{N}_.@/\\\\$~-])(?<![\\])}](?=[\\\\/]))((?:[\\\\/]+)?(?:" + FOLDER_IN_TEXT + "[\\\\/]+){0,24}" +
    "(?:(?:[\\p{L}\\p{N}_.@+$~-]|\\[[\\p{L}\\p{N}_.-]{1,60}\\]){0,120}\\.(?:" + FILE_ENDING + ")|Dockerfile(?:\\.[A-Za-z0-9_-]{1,40})?|Makefile))" +
    "(?![\\p{L}\\p{N}_\\\\/-]|\\.[A-Za-z0-9])",
  "gu",
);
/** A name without a folder counts only when it surely is a source file. */
const BARE_SOURCE_NAME_RE =
  /^[a-z0-9_][a-z0-9_.-]*\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|cs|cpp|sql|sh|css|scss|vue|svelte)$/i;
/** Products named like files. In backticks even these are files. */
const PRODUCT_NAME_RE =
  /^(?:(?:node|next|nest|vue|nuxt|react|express|three|d3|chart|ember|backbone|alpine|socket|discord|pm2|p5|pixi|phaser|moment|day|solid|auth|babylon|matter|anime)|(?!App\.|Index\.|Main\.)[A-Z][A-Za-z0-9]*)\.js$/;

const UI_EXTENSION_RE = /\.(?:tsx|jsx|css|scss|sass|less|vue|svelte|html)$/i;
const PROGRAM_EXTENSION_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|cs|cpp|c|h|sql|sh|vue|svelte)$/i;

/** Only a hint for the answer: a sentence that names payments may just forbid touching them. */
const RISK_WORDS_IN_TEXT_RE =
  /\b(?:payments?|billing|checkout|refunds?|subscriptions?|oauth|jwt|credentials?|permissions?|migrations?)\b|(?:оплат|плат[её]ж|биллинг|подписк|авторизац|аутентификац|права\s+доступа|миграц)/i;

const UI_REDESIGN_RE =
  /\b(?:redesign|new\s+screen|new\s+page|landing\s+page|onboarding\s+flow|dashboard\s+layout|ui\s+overhaul)\b|(?:редизайн|новый\s+экран|новую\s+страниц|переделать\s+интерфейс|перерисовать|лендинг|воронк[ауи]\s+онбординга)/i;

const UI_GENERAL_RE =
  /\b(?:frontend|ui\s+component|responsive|mobile\s+layout|css|tailwind|modal|sidebar|popover|screen|landing)\b|(?:фронтенд|интерфейс|в[её]рстк|адаптив|мобильн(?:ая|ой|ый)|сайтбар|сайдбар|экран|модалк)/i;

const ROOT_CAUSE_UNCERTAIN_RE =
  /\b(?:unknown\s+root\s+cause|investigate\s+why|figure\s+out\s+why|sometimes\s+fails|random(?:ly)?\s+fails|not\s+sure\s+why|root\s+cause\s+unknown)\b|(?:непонятно\s+почему|разобраться\s+почему|выяснить\s+почему|плавающий\s+баг|иногда\s+падает|не\s+могу\s+понять\s+почему|причина\s+неясна|неизвестная\s+причина)/i;

const NEGATED_REDESIGN_RE = /\b(?:no|not\s+an?|without(?:\s+an?)?)\s+redesign\b|(?:без|не)\s+редизайн/gi;

function extractPathsFromText(text: string): string[] {
  const found = new Set<string>();
  const plain = text.replace(ADDRESS_IN_TEXT_RE, " ");
  for (const match of plain.matchAll(PATH_IN_TEXT_RE)) {
    const candidate = normalizeRepoPath(match[1] ?? "");
    if (candidate === "") continue;
    // `./auth.js`, `auth.js:42` and a name in backticks are files, also when a product is called like that.
    const isMarkedAsFile = plain[match.index - 1] === "`" || /[\\/]/.test(match[1] ?? "") ||
      /^:\d/.test(plain.slice(match.index + match[0].length, match.index + match[0].length + 2));
    const isBareFile = isInfraPath(candidate) || (isMarkedAsFile
      ? classifyRepoPath(candidate) === "code"
      : BARE_SOURCE_NAME_RE.test(candidate) && !PRODUCT_NAME_RE.test(candidate));
    if (candidate.includes("/") || isBareFile) found.add(candidate);
  }
  // `auth.ts` after `src/lib/auth.ts` is the same file, called by its short name. A test never stands for its source.
  const paths = [...found];
  const named = new Set(
    paths.filter((path) => path.includes("/") && classifyRepoPath(path) === "code").map((path) => path.slice(path.lastIndexOf("/") + 1)),
  );
  return paths.filter((path) => path.includes("/") || !named.has(path));
}

function moduleBucketOf(relPath: string): string {
  const normalized = normalizeRepoPath(relPath);
  const parts = normalized.split("/").filter((part) => part !== "");
  if (parts.length === 0) {
    return "root";
  }
  if (parts[0] === "src" && parts[1] === "modules" && parts.length >= 3) {
    return "src/modules/" + parts[2];
  }
  if (parts.length >= 2) {
    return parts[0] + "/" + parts[1];
  }
  return parts[0]!;
}

/**
 * The marked file that only the goal of a marketing text names. Such a run may write into a page of the site and is read as a
 * text, and the goal does not tell a page to be changed from one whose tone is to be met. Cards and tasks do. A post ends in a
 * text and a description of code reads it, so those are not asked.
 */
export function unclearCostlyFile(input: HandoffAutoTriageInput): string | null {
  if (input.requestedWorkType !== "marketing-ads" || input.requestedRouteKind === "research" || (input.waveTasks ?? []).length > 0) return null;
  return extractPathsFromText(`${input.title}\n${input.goal}`)
    .find((path) => classifyRepoPath(path) === "code" && (input.slopFreeZones ?? []).some((zone) => matchesRiskZone(path, zone))) ?? null;
}

/**
 * Chooses the stages of a run before it starts. Two separate questions:
 * - size and the unknown decide which stages are needed, counted by source files (tests, documents and
 *   lock files come along with a change and do not count);
 * - risk comes from the files and only adds a reviewer.
 * Lists and single words of the request decide nothing, and length counts only once it exceeds one card:
 * a careful request must not get a heavier route than a careless one. After the code is written the real change is measured again (`route-plan.ts`).
 */
export function evaluateHandoffAutoTriage(input: HandoffAutoTriageInput): HandoffAutoTriageDecision {
  const combinedText = `${input.title}\n${input.goal}`;
  const waveTasks = input.waveTasks ?? [];

  const declaredPaths = new Set<string>();
  for (const task of waveTasks) {
    for (const rawPath of task.ownsPaths) {
      const normalized = normalizeRepoPath(rawPath);
      if (normalized !== "") declaredPaths.add(normalized);
    }
  }
  const fromCards = input.fromCards === true;
  const ofWholeProduct = input.ofWholeProduct === true;
  // Cards name every file they change; other files in the request are only background then.
  const namedInText = fromCards ? [] : extractPathsFromText(combinedText);
  const touchedFiles = [...new Set([...declaredPaths, ...namedInText])];
  const codeFiles = touchedFiles.filter((path) => classifyRepoPath(path) === "code");
  const codeModuleCount = new Set(codeFiles.map(moduleBucketOf)).size;
  // A document that a request mentions is mostly there to be read; a real change to it is measured later.
  const highRiskHits = riskTagsOfPaths(
    [...declaredPaths, ...namedInText.filter((path) => classifyRepoPath(path) === "code")], input.slopFreeZones ?? [],
  );
  const riskOnlyInText = highRiskHits.length === 0 && RISK_WORDS_IN_TEXT_RE.test(combinedText);

  const uiSignals: string[] = [];
  if (input.requestedWorkType === "frontend-design") uiSignals.push("workType:frontend-design");
  const uiPathCount = codeFiles.filter((path) => UI_EXTENSION_RE.test(path)).length;
  if (uiPathCount > 0) uiSignals.push(`ui-files:${String(uiPathCount)}`);
  const hasUiRedesignSignal = UI_REDESIGN_RE.test(combinedText.replace(NEGATED_REDESIGN_RE, ""));
  if (hasUiRedesignSignal) {
    uiSignals.push("ui-redesign-scope");
  } else if (UI_GENERAL_RE.test(combinedText)) {
    uiSignals.push("ui-keywords");
  }
  const designNeeded =
    hasUiRedesignSignal ||
    (input.requestedRouteKind === "feature" && (uiPathCount >= 1 || input.requestedWorkType === "frontend-design"));

  const rootCauseUncertain = !fromCards && ROOT_CAUSE_UNCERTAIN_RE.test(combinedText);
  // Several cards need a reviewer who compares the sum with the whole request.
  const multiPartGoal = waveTasks.length >= (fromCards ? 2 : 3);

  let effectiveRouteKind: HandoffRouteKind = input.requestedRouteKind;
  let effectiveWorkType: HandoffWorkType = input.requestedWorkType;
  const reasons: string[] = [];

  if (
    effectiveWorkType === "backend" &&
    declaredPaths.size > 0 &&
    [...declaredPaths].every((path) => UI_EXTENSION_RE.test(path))
  ) {
    effectiveWorkType = "frontend-design";
    reasons.push("Auto-classified workType backend -> frontend-design because all owned paths are UI files.");
  } else if (effectiveWorkType === "backend" && hasUiRedesignSignal && touchedFiles.length === 0) {
    effectiveWorkType = "frontend-design";
    reasons.push("Auto-classified workType backend -> frontend-design based on UI redesign scope.");
  }

  const isContentOrMarketing =
    effectiveWorkType === "content-post" || effectiveWorkType === "marketing-ads";
  if (effectiveRouteKind === "docs" && declaredPaths.size > 0) {
    // A page or a data file may be the text itself, so writers keep those, unless a mistake in it is costly: only runs for code are read for that.
    const codePaths = [...declaredPaths].filter((path) => classifyRepoPath(path) === "code" &&
      (!isContentOrMarketing || PROGRAM_EXTENSION_RE.test(path) || (input.slopFreeZones ?? []).some((zone) => matchesRiskZone(path, zone))));
    if (codePaths.length > 0) {
      effectiveRouteKind = "feature";
      reasons.push(
        `Auto-upgraded docs -> feature because owned paths include source code (${codePaths.slice(0, 3).join(", ")}).`,
      );
    }
  }

  // Code written under the rules for texts would skip the checks, the own copy and the code reviewers.
  const declaredCode = [...declaredPaths].filter((path) => classifyRepoPath(path) === "code");
  const changedCode = declaredCode.length === 0 && declaredPaths.size === 0 && effectiveWorkType === "research-docs" ? codeFiles : declaredCode;
  if (
    (effectiveRouteKind === "feature" || effectiveRouteKind === "fix") &&
    effectiveWorkType !== "backend" && effectiveWorkType !== "frontend-design" && changedCode.length > 0
  ) {
    const before = effectiveWorkType;
    effectiveWorkType = changedCode.every((path) => UI_EXTENSION_RE.test(path)) ? "frontend-design" : "backend";
    reasons.push(`Auto-classified workType ${before} -> ${effectiveWorkType} because the files to change include source code.`);
  }

  if (effectiveRouteKind === "fix" && !ofWholeProduct) {
    const planned = waveTasks.length > 0;
    const needsPlan: string[] = [];
    if (rootCauseUncertain) {
      needsPlan.push("the cause is not known yet");
    }
    if (hasUiRedesignSignal && !fromCards) {
      needsPlan.push("a screen redesign needs a plan and a visual review");
    }
    if (!planned && input.goal.length > CARD_MAX_CHARS) {
      needsPlan.push(`the request is longer than one task (${String(input.goal.length)} of ${String(CARD_MAX_CHARS)} characters) and has to be split`);
    }
    if (!planned && !isCohesiveSlice(codeFiles.length, codeModuleCount)) {
      needsPlan.push(`names ${String(codeFiles.length)} source files in ${String(codeModuleCount)} modules, more than one cohesive slice`);
    }
    if (needsPlan.length > 0) {
      effectiveRouteKind = "feature";
      reasons.push("Auto-upgraded fix -> feature: " + needsPlan.join("; ") + ".");
    }
  }

  const isCodeRoute = effectiveRouteKind === "feature" || effectiveRouteKind === "fix";
  let routeSize: HandoffRouteSize;
  if (rootCauseUncertain) {
    routeSize = "unclear";
  } else if (effectiveRouteKind === "feature" && codeFiles.length === 0) {
    routeSize = "unclear";
    if (isCodeRoute && !ofWholeProduct) reasons.push("The request names no source file, so one research pass finds the places first.");
  } else if (codeFiles.length > NORMAL_ROUTE_MAX_CODE_FILES || multiPartGoal) {
    routeSize = "large";
  } else if (effectiveRouteKind === "feature" || codeFiles.length > TINY_ROUTE_MAX_CODE_FILES) {
    routeSize = "normal";
  } else {
    routeSize = "tiny";
  }

  const sizeTier: "small" | "medium" | "large" =
    routeSize === "tiny" ? "small" : routeSize === "normal" ? "medium" : "large";
  const riskTier: "low" | "medium" | "high" =
    highRiskHits.length > 0 ? "high" : riskOnlyInText || routeSize !== "tiny" || codeModuleCount >= 2 ? "medium" : "low";
  if (isCodeRoute && highRiskHits.length > 0) {
    reasons.push("The reviewer runs security checks too: the change touches " + highRiskHits.slice(0, 3).join(", ") + ".");
  }

  const directToCoder = effectiveRouteKind === "feature" && (ofWholeProduct || (
    !fromCards && waveTasks.length === 0 && !rootCauseUncertain && !hasUiRedesignSignal && highRiskHits.length === 0 &&
    (effectiveWorkType === "backend" || effectiveWorkType === "frontend-design") &&
    codeFiles.length > 0 && isCohesiveSlice(codeFiles.length, codeModuleCount) &&
    input.goal.length <= CARD_MAX_CHARS && input.parallelResearchEnabled !== true
  ));
  // The whole product names no file of its own, and nothing of it is unknown: it is all in the code.
  if (ofWholeProduct) routeSize = "large";

  // One research pass answers "where" and "why". Three passes only on request, or when research is the task.
  let effectiveParallelResearch: boolean;
  if (fromCards || directToCoder) {
    effectiveParallelResearch = false;
  } else if (input.parallelResearchEnabled !== undefined) {
    effectiveParallelResearch = input.parallelResearchEnabled;
  } else if (effectiveRouteKind === "research") {
    effectiveParallelResearch =
      input.defaultParallelResearchEnabled ?? (rootCauseUncertain || highRiskHits.length > 0 || codeModuleCount >= 2);
  } else {
    effectiveParallelResearch =
      effectiveRouteKind === "feature" && routeSize === "unclear" && input.defaultParallelResearchEnabled !== false;
  }

  if (reasons.length === 0) {
    reasons.push(`Kept ${effectiveRouteKind}/${effectiveWorkType} (size=${routeSize}, risk=${riskTier}).`);
  }
  if (directToCoder) {
    reasons.push("No research, architect or plan review: one coder takes the " + (ofWholeProduct ? "whole product." : "cohesive request."));
  }

  return {
    requestedRouteKind: input.requestedRouteKind,
    effectiveRouteKind,
    requestedWorkType: input.requestedWorkType,
    effectiveWorkType,
    effectiveParallelResearch,
    upgraded: effectiveRouteKind !== input.requestedRouteKind || effectiveWorkType !== input.requestedWorkType,
    ...(isCodeRoute ? { routeSize, knownPaths: touchedFiles.slice(0, 400) } : {}),
    sizeTier,
    riskTier,
    designNeeded,
    ...(directToCoder ? { directToCoder } : {}),
    // Delivery without any reviewer stays limited to one named source file.
    quickLoopEligible:
      effectiveRouteKind === "fix" && riskTier === "low" && routeSize === "tiny" &&
      codeFiles.length === 1 && touchedFiles.length <= 2,
    signals: {
      touchedFileCount: touchedFiles.length,
      touchedModuleCount: codeModuleCount,
      highRiskHits,
      multiPartGoal,
      rootCauseUncertain,
      uiSignals,
    },
    reasons,
  };
}
