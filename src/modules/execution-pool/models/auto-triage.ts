import type {
  HandoffAutoTriageDecision,
  HandoffRouteKind,
  HandoffWaveTask,
  HandoffWorkType,
} from "@/src/contracts/handoff-schemas";

export interface HandoffAutoTriageInput {
  requestedRouteKind: HandoffRouteKind;
  requestedWorkType: HandoffWorkType;
  title: string;
  goal: string;
  waveTasks?: readonly HandoffWaveTask[];
  slopFreeZones?: readonly string[];
  parallelResearchEnabled?: boolean;
  defaultParallelResearchEnabled?: boolean;
}

const PATH_IN_TEXT_RE =
  /(?:^|[\s(`"'[\]:,])((?:[a-zA-Z0-9_.-]+\/)+[a-zA-Z0-9_.-]+\.[a-zA-Z0-9]{1,10})(?=$|[\s)`"',;:!?]|\.(?:[\s,;:!?)]|$))/g;

const UI_EXTENSION_RE = /\.(?:tsx|jsx|css|scss|sass|less|vue|svelte|html)$/i;
const DOC_EXTENSION_RE = /\.(?:md|mdx|txt|rst|adoc|png|jpg|jpeg|webp|svg|gif)$/i;
const CODE_EXTENSION_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|swift|rb|php|cs|cpp|c|h|sql|sh|yml|yaml|json|toml|css|scss|vue|svelte)$/i;

const HIGH_RISK_CATEGORIES: readonly { tag: string; pattern: RegExp }[] = [
  {
    tag: "payments/billing",
    pattern:
      /\b(?:payment|payments|billing|stripe|yookassa|cloudpayments|checkout|invoice|refund|subscription|subscriptions|tariffs?)\b|(?:оплат|плат[её]ж|биллинг|подписк|тариф|эквайринг|возврат\s+денег)/i,
  },
  {
    tag: "auth/security",
    pattern:
      /\b(?:auth|oauth|jwt|rbac|csrf|xss|encryption|credential|secrets?|token\s+validation|session\s+store|permissions?)\b|(?:авторизац|аутентификац|права\s+доступа|безопасност|секрет(?:ы|ов)?|токен\s+доступа)/i,
  },
  {
    tag: "database/migrations",
    pattern:
      /\b(?:migrations?|schema\s+change|alter\s+table|drop\s+table|prisma|drizzle|postgres(?:ql)?|sqlite\s+migration)\b|(?:миграц(?:ия|ии|ий)|схем[ауы]\s+базы|изменить\s+таблиц|перенос\s+данных)/i,
  },
  {
    tag: "deploy/infra",
    pattern:
      /\b(?:production\s+deploy|ci\/cd|github\s+actions|dockerfile|kubernetes|nginx|angie|wireguard|systemd)\b|(?:деплой\s+на\s+прод|выкладк[ауи]\s+на\s+прод|настройк[ауи]\s+сервера|конфиг\s+nginx|конфиг\s+angie)/i,
  },
];

const UI_REDESIGN_RE =
  /\b(?:redesign|new\s+screen|new\s+page|landing\s+page|onboarding\s+flow|dashboard\s+layout|ui\s+overhaul)\b|(?:редизайн|новый\s+экран|новую\s+страниц|переделать\s+интерфейс|перерисовать|лендинг|воронк[ауи]\s+онбординга)/i;

const UI_GENERAL_RE =
  /\b(?:frontend|ui\s+component|responsive|mobile\s+layout|css|tailwind|modal|sidebar|popover|screen|landing)\b|(?:фронтенд|интерфейс|в[её]рстк|адаптив|мобильн(?:ая|ой|ый)|сайтбар|сайдбар|экран|модалк)/i;

const MULTI_PART_SCOPE_RE =
  /\b(?:refactor|re-?architect|architect|rewrite|from\s+scratch|end-to-end|multi-step|migrate\s+from|full\s+integration|add\s+new\s+module)\b|(?:рефакторинг|переписать|с\s+нуля|архитектур|полн(?:ая|ую)\s+интеграц|под\s+ключ|перевести\s+на\s+нов|добавить\s+новый\s+модуль|целиком\s+переделать)/i;

const ROOT_CAUSE_UNCERTAIN_RE =
  /\b(?:unknown\s+root\s+cause|investigate\s+why|figure\s+out\s+why|intermittent|flaky|sometimes\s+fails|random(?:ly)?\s+fails|not\s+sure\s+why|root\s+cause\s+unknown)\b|(?:непонятно\s+почему|разобраться\s+почему|выяснить\s+почему|плавающий\s+баг|иногда\s+падает|не\s+могу\s+понять\s+почему|причина\s+неясна|неизвестная\s+причина)/i;

function normalizeRepoPath(raw: string): string {
  return raw.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function extractPathsFromText(text: string): string[] {
  const found = new Set<string>();
  let match: RegExpExecArray | null = null;
  PATH_IN_TEXT_RE.lastIndex = 0;
  while ((match = PATH_IN_TEXT_RE.exec(text)) !== null) {
    const candidate = normalizeRepoPath(match[1] ?? "");
    if (candidate === "" || candidate.startsWith("http") || candidate.includes("://")) {
      continue;
    }
    found.add(candidate);
  }
  return [...found];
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

function matchesSlopFreeZone(pathValue: string, pattern: string): boolean {
  const normPath = normalizeRepoPath(pathValue).toLowerCase();
  const normPattern = pattern
    .trim()
    .toLowerCase()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\*\*/g, "")
    .replace(/\*/g, "")
    .replace(/^\/+|\/+$/g, "");
  if (normPattern === "") {
    return false;
  }
  return normPath.includes(normPattern);
}

function countChecklistSteps(goal: string): number {
  const lines = goal.split(/\r?\n/);
  let count = 0;
  for (const line of lines) {
    if (/^\s*(?:\d+[.)]|[-*+])\s+\S+/.test(line)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Deterministic server-side triage & tighten-only route escalation.
 * Inspired by SMA's workSizeOf/designNeeded and Factory/Warp triage:
 * computes objective signals from paths, modules, risk zones, and goal structure
 * so risky, multi-module, UI-redesign, or uncertain-cause tasks automatically
 * receive 3-ray research + architectural planning instead of being downgraded to a quick fix.
 */
export function evaluateHandoffAutoTriage(input: HandoffAutoTriageInput): HandoffAutoTriageDecision {
  const combinedText = `${input.title}\n${input.goal}`;
  const waveTasks = input.waveTasks ?? [];
  const slopFreeZones = input.slopFreeZones ?? [];

  const declaredPaths = new Set<string>();
  const allTouchedPaths = new Set<string>();
  for (const task of waveTasks) {
    for (const rawPath of task.ownsPaths) {
      const normalized = normalizeRepoPath(rawPath);
      if (normalized !== "") {
        declaredPaths.add(normalized);
        allTouchedPaths.add(normalized);
      }
    }
  }
  for (const extracted of extractPathsFromText(combinedText)) {
    allTouchedPaths.add(extracted);
  }

  const touchedFiles = [...allTouchedPaths];
  const touchedModules = new Set(touchedFiles.map(moduleBucketOf));
  const touchedFileCount = touchedFiles.length;
  const touchedModuleCount = touchedModules.size;

  const highRiskHitsSet = new Set<string>();
  for (const category of HIGH_RISK_CATEGORIES) {
    if (category.pattern.test(combinedText)) {
      highRiskHitsSet.add(category.tag);
    }
  }
  for (const relPath of touchedFiles) {
    for (const zone of slopFreeZones) {
      if (matchesSlopFreeZone(relPath, zone)) {
        highRiskHitsSet.add("zone:" + zone);
      }
    }
  }
  const highRiskHits = [...highRiskHitsSet];

  const uiSignalsSet = new Set<string>();
  if (input.requestedWorkType === "frontend-design") {
    uiSignalsSet.add("workType:frontend-design");
  }
  const uiPathCount = touchedFiles.filter((p) => UI_EXTENSION_RE.test(p)).length;
  if (uiPathCount > 0) {
    uiSignalsSet.add(`ui-files:${String(uiPathCount)}`);
  }
  const hasUiRedesignSignal = UI_REDESIGN_RE.test(combinedText);
  if (hasUiRedesignSignal) {
    uiSignalsSet.add("ui-redesign-scope");
  } else if (UI_GENERAL_RE.test(combinedText)) {
    uiSignalsSet.add("ui-keywords");
  }
  const uiSignals = [...uiSignalsSet];

  const checklistSteps = countChecklistSteps(input.goal);
  const multiPartGoal =
    waveTasks.length >= 3 ||
    checklistSteps >= 3 ||
    MULTI_PART_SCOPE_RE.test(combinedText);

  const rootCauseUncertain = ROOT_CAUSE_UNCERTAIN_RE.test(combinedText);

  const designNeeded =
    uiSignals.length > 0 &&
    (hasUiRedesignSignal ||
      (input.requestedRouteKind === "feature" && (uiPathCount >= 1 || UI_GENERAL_RE.test(combinedText))) ||
      (uiPathCount >= 2 && multiPartGoal));

  const sizeTier: "small" | "medium" | "large" =
    touchedFileCount >= 6 ||
    touchedModuleCount >= 3 ||
    waveTasks.length >= 4 ||
    input.goal.length >= 1400 ||
    (highRiskHits.length > 0 && multiPartGoal)
      ? "large"
      : touchedFileCount >= 3 ||
          touchedModuleCount >= 2 ||
          waveTasks.length >= 2 ||
          multiPartGoal ||
          highRiskHits.length > 0 ||
          designNeeded
        ? "medium"
        : "small";

  const riskTier: "low" | "medium" | "high" =
    highRiskHits.length > 0
      ? "high"
      : touchedModuleCount >= 2 || touchedFileCount >= 4 || multiPartGoal || designNeeded
        ? "medium"
        : "low";

  let effectiveRouteKind: HandoffRouteKind = input.requestedRouteKind;
  let effectiveWorkType: HandoffWorkType = input.requestedWorkType;
  const reasons: string[] = [];

  // Tighten-only Rule 1: auto-classify pure UI file edits as frontend-design
  if (
    effectiveWorkType === "backend" &&
    declaredPaths.size > 0 &&
    [...declaredPaths].every((p) => UI_EXTENSION_RE.test(p))
  ) {
    effectiveWorkType = "frontend-design";
    reasons.push("Auto-classified workType backend -> frontend-design because all owned paths are UI files.");
  } else if (effectiveWorkType === "backend" && hasUiRedesignSignal && touchedFileCount === 0) {
    effectiveWorkType = "frontend-design";
    reasons.push("Auto-classified workType backend -> frontend-design based on UI redesign scope.");
  }

  // Tighten-only Rule 2: docs route declaring non-doc code files must escalate to feature
  const isContentOrMarketing =
    effectiveWorkType === "content-post" || effectiveWorkType === "marketing-ads";
  if (effectiveRouteKind === "docs" && !isContentOrMarketing && declaredPaths.size > 0) {
    const codePaths = [...declaredPaths].filter(
      (p) => CODE_EXTENSION_RE.test(p) && !DOC_EXTENSION_RE.test(p),
    );
    if (codePaths.length > 0) {
      effectiveRouteKind = "feature";
      reasons.push(
        `Auto-upgraded docs -> feature because owned paths include source code (${codePaths.slice(0, 3).join(", ")}).`,
      );
    }
  }

  // Tighten-only Rule 3: fix route auto-escalates to feature on complex, multi-module, high-risk, UI-redesign, or uncertain-cause tasks.
  // When caller already supplied explicit pre-planned waveTasks, only escalate if high-risk zones or uncertain root cause demand re-planning.
  if (effectiveRouteKind === "fix") {
    const hasPreplannedWaves = waveTasks.length > 0;
    const fixEscalationReasons: string[] = [];
    if (!hasPreplannedWaves && touchedFileCount >= 4) {
      fixEscalationReasons.push(`touches ${String(touchedFileCount)} files (>= 4)`);
    }
    if (!hasPreplannedWaves && touchedModuleCount >= 2) {
      fixEscalationReasons.push(`spans ${String(touchedModuleCount)} modules (>= 2)`);
    }
    if (highRiskHits.length > 0) {
      fixEscalationReasons.push(`touches high-risk zones (${highRiskHits.slice(0, 3).join(", ")})`);
    }
    if (!hasPreplannedWaves && multiPartGoal) {
      fixEscalationReasons.push("multi-part or architectural scope detected");
    }
    if (rootCauseUncertain) {
      fixEscalationReasons.push("root cause is not yet localized (requires 3-ray research before edits)");
    }
    if (designNeeded) {
      fixEscalationReasons.push("UI screen redesign requires architectural planning and visual review");
    }

    if (fixEscalationReasons.length > 0) {
      effectiveRouteKind = "feature";
      reasons.push("Auto-upgraded fix -> feature: " + fixEscalationReasons.join("; ") + ".");
    }
  }

  const upgraded =
    effectiveRouteKind !== input.requestedRouteKind ||
    effectiveWorkType !== input.requestedWorkType;

  // Determine effective parallel 3-ray research policy:
  // - If upgraded to feature, always enable 3-ray research unless caller explicitly turned it off.
  // - For already-requested feature/research, preserve explicit boolean if given; otherwise follow
  //   configured defaultParallelResearchEnabled (which live server defaults to true) and auto-enable
  //   on large/high-risk/uncertain-cause scopes.
  let effectiveParallelResearch: boolean;
  const isLocalizedLowRiskFeature =
    effectiveRouteKind === "feature" &&
    touchedFileCount >= 1 &&
    touchedFileCount <= 3 &&
    touchedModuleCount === 1 &&
    riskTier === "low" &&
    !rootCauseUncertain &&
    !multiPartGoal &&
    !designNeeded;
  if (effectiveRouteKind === "feature" && effectiveRouteKind !== input.requestedRouteKind) {
    effectiveParallelResearch = input.parallelResearchEnabled ?? true;
    if (effectiveParallelResearch) {
      reasons.push("Enabled 3-ray parallel research + spec architect before wave execution.");
    }
  } else if (input.parallelResearchEnabled !== undefined) {
    effectiveParallelResearch = input.parallelResearchEnabled;
  } else if (isLocalizedLowRiskFeature) {
    effectiveParallelResearch = false;
    reasons.push("Skipped 3-ray research for localized small low-risk feature with known files.");
  } else if (
    (effectiveRouteKind === "feature" || effectiveRouteKind === "research") &&
    (rootCauseUncertain || sizeTier === "large" || highRiskHits.length > 0 || touchedModuleCount >= 2)
  ) {
    effectiveParallelResearch = true;
    reasons.push("Auto-enabled 3-ray parallel research for non-trivial scope.");
  } else {
    effectiveParallelResearch = input.defaultParallelResearchEnabled ?? false;
  }

  if (reasons.length === 0) {
    reasons.push(
      `Kept ${effectiveRouteKind}/${effectiveWorkType} (size=${sizeTier}, risk=${riskTier}).`,
    );
  }

  const quickLoopEligible =
    effectiveRouteKind === "fix" &&
    riskTier === "low" &&
    sizeTier === "small" &&
    touchedFileCount <= 3 &&
    touchedModuleCount <= 1 &&
    highRiskHits.length === 0 &&
    !designNeeded &&
    !rootCauseUncertain;

  return {
    requestedRouteKind: input.requestedRouteKind,
    effectiveRouteKind,
    requestedWorkType: input.requestedWorkType,
    effectiveWorkType,
    effectiveParallelResearch,
    upgraded,
    sizeTier,
    riskTier,
    designNeeded,
    quickLoopEligible,
    signals: {
      touchedFileCount,
      touchedModuleCount,
      highRiskHits,
      multiPartGoal,
      rootCauseUncertain,
      uiSignals,
    },
    reasons,
  };
}
