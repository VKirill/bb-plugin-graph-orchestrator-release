import {
  experimental_Icon as BbIcon,
  experimental_ProviderIcon as ProviderIcon,
  experimental_useProviders,
  type ExperimentalProviderIconProps,
} from "@get-bb/plugin-sdk/app";
import type { HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";

type ProvidersList = ReturnType<typeof experimental_useProviders>["providers"];

const KNOWN_PROVIDER_NAMES: Readonly<Record<string, string>> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  "antigravity-pool": "Antigravity",
  devin: "Devin",
  "muse-commander": "Muse",
  "gemini-commander": "Gemini",
  pi: "Pi",
  opencode: "OpenCode",
  opencode2: "OpenCode",
};

const KNOWN_TOKEN_CASING: Readonly<Record<string, string>> = {
  gpt: "GPT",
  swe: "SWE",
  ai: "AI",
  pro: "Pro",
  max: "Max",
  mini: "Mini",
  nano: "Nano",
  flash: "Flash",
  lite: "Lite",
  ultra: "Ultra",
  medium: "Medium",
  high: "High",
  low: "Low",
  xhigh: "XHigh",
  codex: "Codex",
  claude: "Claude",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
  gemini: "Gemini",
  neon: "Neon",
  carbon: "Carbon",
  astra: "Astra",
  sol: "Sol",
  muse: "Muse",
  spark: "Spark",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  llama: "Llama",
  mistral: "Mistral",
  grok: "Grok",
  kimi: "Kimi",
};

export interface ModelDisplayEntry {
  key: string;
  providerId: string;
  providerName: string;
  modelLabel: string;
  rawModel: string | null;
  count: number;
  isLocalCheck: boolean;
  tooltip: string;
  providerIcon: ExperimentalProviderIconProps["provider"];
}

export function useOptionalProviderCatalog(): ProvidersList {
  try {
    return experimental_useProviders().providers;
  } catch {
    return [];
  }
}

export function inferProviderIdFromModel(rawModel: string | null | undefined): string {
  const lower = (rawModel ?? "").trim().toLowerCase();
  if (lower === "") {
    return "unknown";
  }
  if (lower.includes("claude") || lower.includes("opus") || lower.includes("sonnet") || lower.includes("haiku")) {
    return "claude-code";
  }
  if (lower.includes("gemini") || lower.includes("neon") || lower.includes("carbon")) {
    return "antigravity-pool";
  }
  if (lower.includes("swe-") || lower.includes("swe_") || lower.startsWith("swe")) {
    return "devin";
  }
  if (lower.includes("gpt") || lower.includes("codex") || /^o[134](?:-|$)/.test(lower)) {
    return "codex";
  }
  if (lower.includes("muse")) {
    return "muse-commander";
  }
  return "unknown";
}

function stripModelDecorations(raw: string): string {
  const withoutQuery = raw.split("?")[0] ?? raw;
  const slashIdx = withoutQuery.lastIndexOf("/");
  const base = slashIdx >= 0 ? withoutQuery.slice(slashIdx + 1) : withoutQuery;
  return base.trim();
}

export function humanizeModelId(rawModel: string | null | undefined): string {
  const trimmed = (rawModel ?? "").trim();
  if (trimmed === "") {
    return "";
  }
  const clean = stripModelDecorations(trimmed);
  if (clean === "") {
    return trimmed;
  }
  // If already contains spaces and mixed case (e.g. "Claude Opus 5.5"), keep as-is.
  if (/\s/.test(clean) && /[A-Z]/.test(clean)) {
    return clean;
  }
  // Drop trailing 8-digit release dates such as "-20250514"
  const withoutDate = clean.replace(/-(?:20\d{6})$/, "");
  const rawTokens = withoutDate.split(/[-_]+/).filter((part) => part !== "");
  if (rawTokens.length === 0) {
    return clean;
  }

  const merged: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const current = rawTokens[i]!;
    const next = rawTokens[i + 1];
    // Combine adjacent single/two-digit version numbers: "5", "5" -> "5.5"; "2", "1" -> "2.1"
    if (/^\d{1,2}$/.test(current) && next !== undefined && /^\d{1,2}$/.test(next)) {
      merged.push(current + "." + next);
      i += 1;
      continue;
    }
    merged.push(current);
  }

  const formatted: string[] = [];
  for (let i = 0; i < merged.length; i += 1) {
    const token = merged[i]!;
    const lower = token.toLowerCase();
    const prev = formatted[formatted.length - 1];
    // Join "GPT" + "6.3" -> "GPT-6.3" and "SWE" + "2.1" -> "SWE-2.1"
    if (
      (prev === "GPT" || prev === "SWE") &&
      /^\d+(?:\.\d+)?$/.test(token)
    ) {
      formatted[formatted.length - 1] = prev + "-" + token;
      continue;
    }
    if (/^o\d+$/.test(lower)) {
      formatted.push(lower);
      continue;
    }
    if (/^\d+(?:\.\d+)?$/.test(token)) {
      formatted.push(token);
      continue;
    }
    const known = KNOWN_TOKEN_CASING[lower];
    if (known !== undefined) {
      formatted.push(known);
      continue;
    }
    formatted.push(token.charAt(0).toUpperCase() + token.slice(1));
  }

  return formatted.join(" ");
}

export function resolveModelDisplay(
  input: {
    providerId?: string | null;
    model?: string | null;
    role?: string | null;
    modelRole?: string | null;
  },
  providers: ProvidersList = [],
): ModelDisplayEntry | null {
  if (
    input.role === "host" ||
    input.modelRole === "deterministic-ai-slop" ||
    input.modelRole === "stage0-zero-llm"
  ) {
    return {
      key: "local:check",
      providerId: "local",
      providerName: "Локальная проверка",
      modelLabel: "локальная проверка",
      rawModel: null,
      count: 1,
      isLocalCheck: true,
      tooltip: "Детерминированная локальная проверка без запуска модели",
      providerIcon: { id: "local" },
    };
  }

  const rawModel = typeof input.model === "string" && input.model.trim() !== "" ? input.model.trim() : null;
  const rawProvider = typeof input.providerId === "string" && input.providerId.trim() !== "" ? input.providerId.trim() : null;
  const resolvedProviderId = rawProvider ?? inferProviderIdFromModel(rawModel);

  if (rawModel === null && resolvedProviderId === "unknown") {
    return null;
  }

  const matchedProvider = providers.find((item) => item.id === resolvedProviderId) ?? null;
  const providerName =
    matchedProvider?.displayName ??
    KNOWN_PROVIDER_NAMES[resolvedProviderId] ??
    (resolvedProviderId !== "unknown" ? resolvedProviderId : "Модель");

  const humanized = rawModel !== null ? humanizeModelId(rawModel) : providerName;
  const modelLabel = humanized !== "" ? humanized : providerName;
  const tooltip = rawModel !== null && rawModel !== modelLabel
    ? `${providerName} · ${modelLabel} (${rawModel})`
    : `${providerName} · ${modelLabel}`;

  const providerIcon: ExperimentalProviderIconProps["provider"] = matchedProvider !== null
    ? {
        id: matchedProvider.id,
        logoUrl: matchedProvider.logoUrl,
        ...(matchedProvider.icon !== undefined ? { icon: matchedProvider.icon } : {}),
        ...(matchedProvider.strings !== undefined ? { strings: matchedProvider.strings } : {}),
      }
    : { id: resolvedProviderId };

  return {
    key: `${resolvedProviderId}:${rawModel ?? ""}`,
    providerId: resolvedProviderId,
    providerName,
    modelLabel,
    rawModel,
    count: 1,
    isLocalCheck: false,
    tooltip,
    providerIcon,
  };
}

export function resolveStageModelEntries(
  stageThreads: readonly HandoffStageThreadRecord[],
  providers: ProvidersList = [],
): ModelDisplayEntry[] {
  if (stageThreads.length === 0) {
    return [];
  }
  const latest = stageThreads[stageThreads.length - 1]!;
  if (
    latest.role === "host" ||
    latest.modelRole === "deterministic-ai-slop" ||
    latest.modelRole === "stage0-zero-llm"
  ) {
    const local = resolveModelDisplay(latest, providers);
    return local === null ? [] : [local];
  }

  const grouped = new Map<string, ModelDisplayEntry>();
  for (const item of stageThreads) {
    const entry = resolveModelDisplay(item, providers);
    if (entry === null || entry.isLocalCheck) {
      continue;
    }
    const existing = grouped.get(entry.key);
    if (existing !== undefined) {
      existing.count += 1;
    } else {
      grouped.set(entry.key, { ...entry });
    }
  }
  return [...grouped.values()];
}

export function ModelProviderLogo(props: {
  entry: ModelDisplayEntry | null;
  className?: string;
}): React.JSX.Element | null {
  const { entry, className = "go-model-icon" } = props;
  if (entry === null) {
    return null;
  }
  if (entry.isLocalCheck) {
    return <BbIcon name="ShieldCheck" className={className} aria-hidden="true" />;
  }
  return (
    <ProviderIcon
      providerKind="agent"
      provider={entry.providerIcon}
      className={className}
      aria-hidden
    />
  );
}

export function ModelDisplayChip(props: {
  entry: ModelDisplayEntry;
  compact?: boolean;
  showCount?: boolean;
}): React.JSX.Element {
  const { entry, compact = false, showCount = true } = props;
  if (entry.isLocalCheck) {
    return (
      <span
        className={compact ? "go-model-chip go-model-chip-compact go-model-chip-local" : "go-model-chip go-model-chip-local"}
        title={entry.tooltip}
      >
        <BbIcon name="ShieldCheck" className="go-model-icon" aria-hidden="true" />
        <span className="go-model-chip-label">{entry.modelLabel}</span>
      </span>
    );
  }
  return (
    <span
      className={compact ? "go-model-chip go-model-chip-compact" : "go-model-chip"}
      title={entry.tooltip}
    >
      <ProviderIcon
        providerKind="agent"
        provider={entry.providerIcon}
        className="go-model-icon"
        aria-hidden
      />
      <span className="go-model-chip-label">
        {entry.modelLabel}
        {showCount && entry.count > 1 ? ` ×${String(entry.count)}` : ""}
      </span>
    </span>
  );
}
