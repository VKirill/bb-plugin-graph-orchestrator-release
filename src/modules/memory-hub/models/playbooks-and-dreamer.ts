import type {
  DreamerThreadSample,
  MorningDigestProposalKind,
  PlaybookRecord,
  PlaybookUpsertCallInput,
  TasteExemplarRecord,
} from "@/src/contracts/playbook-dreamer-schemas";
import { excerptForOutside } from "@/src/shared/redaction";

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
  /(?:^|[\s,.!?;:])(переделай|не\s+так|криво|убери|перестань|хватит|слишком\s+длинн|не\s+надо|не\s+делай|поехало|обрезает|сломал|вылезает)/i,
  /(?:^|[\s,.!?;:])(wrong|redo|don'?t\s+do|stop\s+delegat|too\s+long|broken|clipping|overflow|fix\s+this|revert)/i,
];

const GOLDEN_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s,.!?;:])(круто|огонь|идеально|супер|отлично|то\s+что\s+надо|классно|афигеть|здорово|шикарно|топ)/i,
  /(?:^|[\s,.!?;:])(perfect|awesome|ship\s+it|looks\s+great|love\s+it|spot\s+on)/i,
];

export function redactDreamerText(raw: string, maxChars = 420): string {
  return excerptForOutside(raw, maxChars, "[REDACTED]");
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

    // What is quoted was written by the agent.
    const ownWords = text.split("\n").filter((line) => !line.startsWith(">")).join("\n").trim();
    const isPushback = PUSHBACK_PATTERNS.some((pattern) => pattern.test(ownWords));
    const isGolden = !isPushback && GOLDEN_PATTERNS.some((pattern) => pattern.test(ownWords));

    if (isPushback) {
      const why = redactDreamerText(ownWords, 300);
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
        title: "Запомнить вашу правку?",
        summary: "В чате «" + redactDreamerText(thread.title, 60) + "» вы написали: " + why,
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
      const reason = redactDreamerText(ownWords, 240);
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
        title: "Запомнить как удачный пример?",
        summary: "В чате «" + redactDreamerText(thread.title, 60) + "» вы похвалили: " + reason,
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
