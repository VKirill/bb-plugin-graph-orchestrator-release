import type {
  DreamerThreadSample,
  MorningDigestProposalKind,
  PlaybookRecord,
  PlaybookUpsertCallInput,
  TasteExemplarRecord,
} from "@/src/contracts/playbook-dreamer-schemas";

export const MAX_TASTE_EXEMPLARS_PER_POLARITY = 15;

export const BUILTIN_STARTER_PLAYBOOKS: readonly PlaybookUpsertCallInput[] = [
  {
    slug: "backend-feature",
    title: "Backend: фича или API",
    description: "Архитектура, параллельные волны кода, сборка, холодное 3-лучевое ревью и вердикт слияния.",
    domain: "engineering",
    routeKind: "feature",
    baseWorkType: "backend",
    triggerKeywords: ["api", "backend", "сервер", "база", "миграц", "рефактор", "endpoint", "database", "worker"],
    source: "builtin",
    status: "active",
    stages: [
      { stageId: "spec", label: "Архитектура и план", role: "pm-readonly", modelRole: "spec-architect", promptTemplate: "Design clean architecture and wave tasks.", gates: [] },
      { stageId: "critic", label: "Проверка плана", role: "critic", modelRole: "plan-critic", promptTemplate: "Verify minimal scope and zero bloat.", gates: [] },
      { stageId: "code", label: "Код и тесты", role: "coder", modelRole: "code-worker", promptTemplate: "Implement scoped wave nodes with tests.", gates: ["stage0_build"] },
      { stageId: "review", label: "Холодное ревью", role: "critic", modelRole: "code-critic", promptTemplate: "Cold review code, security, and plan compliance.", gates: [] },
    ],
  },
  {
    slug: "frontend-design-ui",
    title: "Frontend / Дизайн / 3D",
    description: "Адаптивная вёрстка, мобильные и десктопные экраны, дизайн-система и визуальная проверка.",
    domain: "design-ui",
    routeKind: "feature",
    baseWorkType: "frontend-design",
    triggerKeywords: ["ui", "frontend", "вёрстк", "верстк", "дизайн", "экран", "сайт", "телефон", "мобильн", "3d", "blender", "css"],
    source: "builtin",
    status: "active",
    stages: [
      { stageId: "spec", label: "Структура экрана", role: "pm-readonly", modelRole: "spec-architect", promptTemplate: "Specify responsive states across mobile, tablet, and desktop.", gates: [] },
      { stageId: "ui", label: "Сборка UI", role: "coder", modelRole: "frontend-worker", promptTemplate: "Build responsive UI using modern CSS and native theme tokens.", gates: ["stage0_build"] },
      { stageId: "visual", label: "Визуальная проверка", role: "critic", modelRole: "visual-critic", promptTemplate: "Verify zero overflow, contrast, and touch targets.", gates: [] },
    ],
  },
  {
    slug: "threads-organic-post",
    title: "Пост в Threads / Telegram",
    description: "Черновик в голосе владельца, холодная проверка стиля и фактов, локальный фильтр шаблонного текста.",
    domain: "organic-social",
    routeKind: "docs",
    baseWorkType: "content-post",
    triggerKeywords: ["пост", "threads", "тредс", "telegram", "канал", "текст", "напиши пост", "контент", "инстаграм"],
    source: "builtin",
    status: "active",
    stages: [
      { stageId: "draft", label: "Черновик в голосе автора", role: "docs-writer", modelRole: "content-writer", promptTemplate: "Draft concise organic post grounded in style profile and product facts.", requiredSkills: ["writing-in-style"], gates: [] },
      { stageId: "voice", label: "Проверка голоса и фактов", role: "critic", modelRole: "content-editor", promptTemplate: "Reject clichés, overstatements, and robotic cadence.", gates: ["voice_review"] },
      { stageId: "detect", label: "Фильтр шаблонного текста", role: "host", modelRole: "deterministic-ai-slop", promptTemplate: "Deterministic Russian/English AI-slop gate.", gates: ["ai_detect"] },
    ],
  },
  {
    slug: "yandex-direct-campaign",
    title: "Реклама: Яндекс.Директ / Meta / TG Ads",
    description: "Сбор семантики и офферов, проверка ставок и стоп-кранов бюджета, подтверждение запуска владельцем.",
    domain: "paid-ads",
    routeKind: "docs",
    baseWorkType: "marketing-ads",
    triggerKeywords: ["директ", "реклам", "трафик", "кампан", "meta ads", "telegram ads", "лиды", "cpc", "ctr", "оффер"],
    source: "builtin",
    status: "active",
    stages: [
      { stageId: "strategy", label: "Стратегия и офферы", role: "pm-readonly", modelRole: "marketing-strategist", promptTemplate: "Define audience segments, unit economics, and 3 distinct creative angles.", gates: [] },
      { stageId: "copy", label: "Объявления и расширения", role: "docs-writer", modelRole: "content-writer", promptTemplate: "Write high-clarity ad copy without AI clichés.", gates: ["voice_review", "ai_detect"] },
      { stageId: "gate", label: "Проверка бюджета и стоп-кранов", role: "critic", modelRole: "security-critic", promptTemplate: "Verify spend caps, negative keywords, and human approval before spend.", gates: ["human_approve"] },
    ],
  },
  {
    slug: "landing-page-conversion",
    title: "Лендинг под конверсию",
    description: "Позиционирование, тексты блоков, адаптивная вёрстка под телефон и десктоп, проверка скорости и форм.",
    domain: "web-growth",
    routeKind: "feature",
    baseWorkType: "frontend-design",
    triggerKeywords: ["лендинг", "landing", "посадочн", "конверс", "главн", "тариф", "pricing"],
    source: "builtin",
    status: "active",
    stages: [
      { stageId: "offer", label: "Оффер и структура", role: "pm-readonly", modelRole: "marketing-strategist", promptTemplate: "Structure hero, proof, objections, and single clear CTA.", gates: [] },
      { stageId: "build", label: "Вёрстка лендинга", role: "coder", modelRole: "frontend-worker", promptTemplate: "Implement responsive landing page with fast LCP and accessible forms.", gates: ["stage0_build"] },
      { stageId: "qa", label: "Проверка телефон + десктоп", role: "critic", modelRole: "visual-critic", promptTemplate: "Inspect 390px and 1440px viewports and form conversion path.", gates: [] },
    ],
  },
  {
    slug: "explainer-reels-video",
    title: "Ролик Reels / Shorts с объяснением",
    description: "Сценарий, хук первых 2 секунд, проверка темпа и сборка через конвейер explainer-reels.",
    domain: "video-reels",
    routeKind: "docs",
    baseWorkType: "content-post",
    triggerKeywords: ["рилс", "reels", "shorts", "шортс", "видео", "сценарий", "озвучк", "ролик"],
    source: "builtin",
    status: "active",
    stages: [
      { stageId: "script", label: "Сценарий и хук", role: "docs-writer", modelRole: "content-writer", promptTemplate: "Write tight 35-55s explainer script with visual beat cues.", requiredSkills: ["explainer-reels"], gates: [] },
      { stageId: "edit", label: "Редактура ритма и фактов", role: "critic", modelRole: "content-editor", promptTemplate: "Cut filler, tighten hook, verify factual accuracy.", gates: ["voice_review", "ai_detect"] },
    ],
  },
  {
    slug: "research-deep-dive",
    title: "Исследование и план без правок кода",
    description: "Сбор фактов, сравнение вариантов A/B/C, оценка рисков и готовый отчёт без изменения файлов проекта.",
    domain: "research",
    routeKind: "research",
    baseWorkType: "research-docs",
    triggerKeywords: ["исслед", "разбери", "сравни", "аудит", "анализ", "research", "изучи", "конкурент"],
    source: "builtin",
    status: "active",
    stages: [
      { stageId: "investigate", label: "Сбор фактов и сравнение", role: "researcher", modelRole: "pm-readonly", promptTemplate: "Inspect evidence empirically and synthesize ranked options.", gates: [] },
    ],
  },
];

const PUSHBACK_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s,.!?;:])(переделай|не\s+так|криво|убери|перестань|хватит|слишком\s+длинн|не\s+надо|не\s+делай|ошибк|баг|поехало|обрезает|сломал|вылезает)/i,
  /(?:^|[\s,.!?;:])(wrong|redo|don'?t\s+do|stop\s+delegat|too\s+long|broken|clipping|overflow|fix\s+this|revert)/i,
];

const GOLDEN_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s,.!?;:])(круто|огонь|идеально|супер|отлично|то\s+что\s+надо|классно|афигеть|здорово|шикарно|топ)/i,
  /(?:^|[\s,.!?;:])(perfect|awesome|ship\s+it|looks\s+great|love\s+it|spot\s+on)/i,
];

const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/g,
  /(api[_-]?key|token|secret|password)\s*[:=]\s*["']?[^\s"']{8,}["']?/gi,
];

export function redactDreamerText(raw: string, maxChars = 420): string {
  let cleaned = raw.replace(/\s+/g, " ").trim();
  for (const pattern of SECRET_PATTERNS) {
    cleaned = cleaned.replace(pattern, "[REDACTED]");
  }
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return cleaned.slice(0, maxChars - 1).trimEnd() + "…";
}

function normalizeSlug(raw: string): string {
  const base = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 56);
  return base.length >= 2 ? base : "custom-playbook";
}

export function matchPlaybookForGoal(
  playbooks: readonly PlaybookRecord[],
  goal: string,
  hintDomain?: string,
): PlaybookRecord | null {
  const active = playbooks.filter((item) => item.status === "active");
  if (active.length === 0) {
    return null;
  }
  const normalizedGoal = goal.toLowerCase();
  const normalizedDomain = hintDomain?.trim().toLowerCase() ?? "";

  let best: PlaybookRecord | null = null;
  let bestScore = -1;

  for (const playbook of active) {
    let score = 0;
    if (normalizedGoal.includes(playbook.slug.toLowerCase())) {
      score += 20;
    }
    if (normalizedDomain !== "" && playbook.domain.toLowerCase() === normalizedDomain) {
      score += 10;
    }
    for (const kw of playbook.triggerKeywords ?? []) {
      if (kw !== "" && normalizedGoal.includes(kw.toLowerCase())) {
        score += 4;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = playbook;
    }
  }

  return bestScore > 0 ? best : active[0] ?? null;
}

export function serializePlaybookYaml(playbook: PlaybookRecord): string {
  const lines: string[] = [
    "slug: " + playbook.slug,
    "title: " + JSON.stringify(playbook.title),
    "description: " + JSON.stringify(playbook.description),
    "domain: " + playbook.domain,
    "routeKind: " + playbook.routeKind,
    "baseWorkType: " + playbook.baseWorkType,
    "status: " + playbook.status,
    "triggerKeywords: " + JSON.stringify(playbook.triggerKeywords ?? []),
    "stages:",
  ];
  for (const stage of playbook.stages) {
    lines.push("  - stageId: " + stage.stageId);
    lines.push("    label: " + JSON.stringify(stage.label));
    lines.push("    role: " + stage.role);
    lines.push("    modelRole: " + stage.modelRole);
    lines.push("    promptTemplate: " + JSON.stringify(stage.promptTemplate));
    if ((stage.requiredSkills ?? []).length > 0) {
      lines.push("    requiredSkills: " + JSON.stringify(stage.requiredSkills));
    }
    if ((stage.gates ?? []).length > 0) {
      lines.push("    gates: " + JSON.stringify(stage.gates));
    }
  }
  return lines.join("\n") + "\n";
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    try {
      return JSON.parse(trimmed) as string;
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseYamlStringArray(value: string): string[] {
  const trimmed = value.trim();
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
    } catch {
      return [];
    }
  }
  return trimmed.split(",").map((part) => unquoteYamlScalar(part)).filter((part) => part !== "");
}

export function parsePlaybookYaml(rawYaml: string): PlaybookUpsertCallInput | null {
  const lines = rawYaml.split(/\r?\n/);
  const meta: Record<string, string> = {};
  const stages: Array<Record<string, string>> = [];
  let inStages = false;
  let currentStage: Record<string, string> | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      continue;
    }
    if (trimmed === "stages:") {
      inStages = true;
      continue;
    }
    if (inStages) {
      if (trimmed.startsWith("- ")) {
        currentStage = {};
        stages.push(currentStage);
        const rest = trimmed.slice(2);
        const colon = rest.indexOf(":");
        if (colon > 0) {
          currentStage[rest.slice(0, colon).trim()] = rest.slice(colon + 1).trim();
        }
      } else if (currentStage !== null) {
        const colon = trimmed.indexOf(":");
        if (colon > 0) {
          currentStage[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim();
        }
      }
      continue;
    }
    const colon = trimmed.indexOf(":");
    if (colon > 0) {
      meta[trimmed.slice(0, colon).trim()] = trimmed.slice(colon + 1).trim();
    }
  }

  const slug = meta.slug ? normalizeSlug(unquoteYamlScalar(meta.slug)) : "";
  const title = meta.title ? unquoteYamlScalar(meta.title) : "";
  const description = meta.description ? unquoteYamlScalar(meta.description) : "";
  const domain = meta.domain ? unquoteYamlScalar(meta.domain) : "general";
  if (slug === "" || title === "" || description === "" || stages.length === 0) {
    return null;
  }

  const routeRaw = meta.routeKind ? unquoteYamlScalar(meta.routeKind) : "feature";
  const routeKind = routeRaw === "fix" || routeRaw === "docs" || routeRaw === "research" ? routeRaw : "feature";
  const workRaw = meta.baseWorkType ? unquoteYamlScalar(meta.baseWorkType) : "backend";
  const baseWorkType =
    workRaw === "frontend-design" || workRaw === "content-post" || workRaw === "marketing-ads" || workRaw === "research-docs"
      ? workRaw
      : "backend";
  const statusRaw = meta.status ? unquoteYamlScalar(meta.status) : "active";
  const status = statusRaw === "proposed" || statusRaw === "archived" ? statusRaw : "active";

  const parsedStages = stages
    .map((stage, index) => {
      const stageId = stage.stageId ? unquoteYamlScalar(stage.stageId) : "stage-" + String(index + 1);
      const label = stage.label ? unquoteYamlScalar(stage.label) : stageId;
      const role = stage.role ? unquoteYamlScalar(stage.role) : "coder";
      const modelRole = stage.modelRole ? unquoteYamlScalar(stage.modelRole) : "code-worker";
      const promptTemplate = stage.promptTemplate ? unquoteYamlScalar(stage.promptTemplate) : "Execute stage cleanly.";
      const requiredSkills = stage.requiredSkills ? parseYamlStringArray(stage.requiredSkills) : [];
      const gates = stage.gates
        ? parseYamlStringArray(stage.gates).filter(
          (gate): gate is "stage0_build" | "voice_review" | "ai_detect" | "human_approve" =>
            gate === "stage0_build" || gate === "voice_review" || gate === "ai_detect" || gate === "human_approve",
        )
        : [];
      return { stageId, label, role, modelRole, promptTemplate, requiredSkills, gates };
    })
    .filter((stage) => stage.stageId !== "" && stage.label !== "");

  if (parsedStages.length === 0) {
    return null;
  }

  return {
    slug,
    title,
    description,
    domain,
    routeKind,
    baseWorkType,
    stages: parsedStages,
    triggerKeywords: meta.triggerKeywords ? parseYamlStringArray(meta.triggerKeywords) : [],
    source: "workspace_yaml",
    status,
  };
}

export interface DreamSignalDraft {
  kind: MorningDigestProposalKind;
  dedupeKey: string;
  projectId: string;
  title: string;
  summary: string;
  evidenceThreadIds: string[];
  payload: Record<string, unknown>;
}

export interface DreamThreadAnalysis {
  pushbacks: Array<{
    threadId: string;
    projectId: string;
    domain: string;
    badExcerpt: string;
    whyExplanation: string;
    dedupeKey: string;
  }>;
  goldens: Array<{
    threadId: string;
    projectId: string;
    domain: string;
    goodExcerpt: string;
    reason: string;
    dedupeKey: string;
  }>;
  proposals: DreamSignalDraft[];
}

function inferDomainFromText(text: string): string {
  const lower = text.toLowerCase();
  if (/директ|реклам|meta ads|telegram ads|cpc|трафик|кампан/.test(lower)) {
    return "paid-ads";
  }
  if (/threads|тредс|пост|telegram|канал|инстаграм|копирайт|голос/.test(lower)) {
    return "organic-social";
  }
  if (/рилс|reels|shorts|шортс|видео|ролик/.test(lower)) {
    return "video-reels";
  }
  if (/вёрстк|верстк|дизайн|телефон|экран|css|кнопк|мобильн|лендинг/.test(lower)) {
    return "design-ui";
  }
  return "engineering";
}

function stableHashKey(input: string): string {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

const TASK_KICKOFF_PREFIX_RE = /^(?:@handoff\b|\/aif-|цель:\s|задача:\s|проведи\s+одно\s+независимое)/i;

export function analyzeThreadTranscriptForDream(
  thread: DreamerThreadSample,
  existingPlaybooks: readonly PlaybookRecord[],
): DreamThreadAnalysis {
  const pushbacks: DreamThreadAnalysis["pushbacks"] = [];
  const goldens: DreamThreadAnalysis["goldens"] = [];
  const proposals: DreamSignalDraft[] = [];

  for (let index = 0; index < thread.turns.length; index += 1) {
    const turn = thread.turns[index]!;
    if (turn.role !== "user") {
      continue;
    }
    const text = turn.text.trim();
    if (text.length < 4 || TASK_KICKOFF_PREFIX_RE.test(text)) {
      continue;
    }
    const prevAssistant = index > 0 && thread.turns[index - 1]?.role === "assistant"
      ? thread.turns[index - 1]!.text
      : "";
    // A user turn without a preceding assistant turn is an opening task prompt, not feedback on agent output.
    if (prevAssistant.trim() === "") {
      continue;
    }
    const domain = inferDomainFromText(thread.title + " " + text + " " + prevAssistant.slice(0, 300));

    const isPushback = PUSHBACK_PATTERNS.some((pattern) => pattern.test(text));
    const isGolden = !isPushback && GOLDEN_PATTERNS.some((pattern) => pattern.test(text));

    if (isPushback) {
      const why = redactDreamerText(text, 300);
      const bad = redactDreamerText(prevAssistant || thread.title, 360);
      const key = "pushback:" + thread.threadId + ":" + stableHashKey(why);
      pushbacks.push({
        threadId: thread.threadId,
        projectId: thread.projectId,
        domain,
        badExcerpt: bad,
        whyExplanation: why,
        dedupeKey: key,
      });

      const matched = matchPlaybookForGoal(existingPlaybooks, thread.title + " " + text, domain);
      proposals.push({
        kind: "skill_rule",
        dedupeKey: "dream:rule:" + domain + ":" + stableHashKey(why),
        projectId: thread.projectId,
        title: "Правило из правки владельца (" + domain + ")",
        summary: "В чате «" + redactDreamerText(thread.title, 60) + "» владелец поправил: " + why,
        evidenceThreadIds: [thread.threadId],
        payload: {
          domain,
          playbookSlug: matched?.slug ?? null,
          badExample: bad,
          whyExplanation: why,
          goodExample: "Учесть ограничение владельца до сдачи результата.",
        },
      });
    } else if (isGolden && prevAssistant.trim() !== "") {
      const good = redactDreamerText(prevAssistant, 380);
      const reason = redactDreamerText(text, 240);
      const key = "golden:" + thread.threadId + ":" + stableHashKey(good);
      goldens.push({
        threadId: thread.threadId,
        projectId: thread.projectId,
        domain,
        goodExcerpt: good,
        reason,
        dedupeKey: key,
      });
      proposals.push({
        kind: "taste_exemplar",
        dedupeKey: "dream:taste:" + domain + ":" + stableHashKey(good),
        projectId: thread.projectId,
        title: "Эталон вкуса для " + domain,
        summary: "Одобренный результат из «" + redactDreamerText(thread.title, 60) + "»: " + reason,
        evidenceThreadIds: [thread.threadId],
        payload: {
          domain,
          polarity: "approved",
          excerpt: good,
          reason,
          sourceThreadId: thread.threadId,
        },
      });
    }
  }

  return { pushbacks, goldens, proposals };
}

export function trimTasteWindow(
  exemplars: readonly TasteExemplarRecord[],
  maxPerPolarity = MAX_TASTE_EXEMPLARS_PER_POLARITY,
): { keep: TasteExemplarRecord[]; dropIds: string[] } {
  const sorted = [...exemplars].sort((left, right) => right.createdAt - left.createdAt);
  const keep: TasteExemplarRecord[] = [];
  const dropIds: string[] = [];
  let approvedCount = 0;
  let rejectedCount = 0;

  for (const item of sorted) {
    if (item.polarity === "approved") {
      if (approvedCount < maxPerPolarity) {
        approvedCount += 1;
        keep.push(item);
      } else {
        dropIds.push(item.exemplarId);
      }
    } else if (rejectedCount < maxPerPolarity) {
      rejectedCount += 1;
      keep.push(item);
    } else {
      dropIds.push(item.exemplarId);
    }
  }

  return { keep, dropIds };
}
