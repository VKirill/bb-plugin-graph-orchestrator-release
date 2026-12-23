import {
  composerPrefsSchema,
  gitDeliverySettingsSchema,
  orchestratorSettingsSchema,
  type ComposerPrefs,
  type GitDeliverySettings,
  type OrchestratorSettings,
  type SettingsGetOutput,
} from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { DEFAULT_SLOP_FREE_ZONES } from "@/src/modules/pm-room";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { SettingsKvRepo } from "../repositories/settings-kv-repo";

export const DEFAULT_COMPOSER_PREFS: ComposerPrefs = {
  participationMode: "pm-and-graph",
  routeOverride: "auto",
  qualityLoopMode: "blockers-only",
  appetitePreset: "medium",
  dialogMode: "standard",
  grillMeEnabled: false,
  ideasEnabled: false,
};

export const DEFAULT_GIT_DELIVERY_SETTINGS: GitDeliverySettings = {
  worktreeIsolation: "managed-worktree",
  branchStrategy: "feature-branch",
  branchPrefix: "feat/",
  baseBranch: "main",
  autoCommit: true,
  deliveryTarget: "open-pr",
  prAutoComment: true,
  prDraft: false,
  autoCleanupWorktree: true,
  deleteBranchAfterMerge: true,
};

export const DEFAULT_ORCHESTRATOR_SETTINGS: OrchestratorSettings = {
  roleModels: {
    "pm-readonly": null,
    "research-arch": null,
    "research-patterns": null,
    "research-deps": null,
    "spec-architect": null,
    "plan-critic": null,
    "code-worker": null,
    "frontend-worker": null,
    "content-writer": null,
    "content-editor": null,
    "marketing-strategist": null,
    fixer: null,
    "fixer-strong": null,
    "spec-critic": null,
    "code-critic": null,
    "security-critic": null,
    "visual-critic": null,
  },
  freePoolGateways: [],
  autoEscalateFailures: 2,
  coderFixAttempts: 1,
  fixerEscalationAttempts: 1,
  parentChatNotifications: "errors-and-human",
  parallelResearchEnabled: true,
  docsLanguage: "en",
  chatLanguage: "ru",
  defaultQualityLoopMode: "blockers-only",
  maxFixRoundsBlockers: 2,
  maxFixRoundsZeroBug: 5,
  maxParallelWorkers: 3,
  maxActiveReviews: 2,
  allowGreenAutoAdvance: true,
  slopFreeZones: [...DEFAULT_SLOP_FREE_ZONES],
  nodeMemoryTokenCap: 4500,
  nightlyDistillerEnabled: true,
  nightReviewerModel: "claude-haiku-5-5",
  shadowDecisionsEnabled: false,
  repowiseUrl: "http://127.0.0.1:7339/mcp",
  gitnexusUrl: "http://127.0.0.1:7340/mcp",
  envCatalogBindings: ["MCP_MESH_TOKEN", "NVIDIA_NIM_API_KEY", "OPENROUTER_API_KEY", "AI_DETECT_API_KEY"],
  gitDelivery: { ...DEFAULT_GIT_DELIVERY_SETTINGS },
};

export interface SettingsServiceOptions {
  settingsKvRepo: SettingsKvRepo;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

export interface SettingsService {
  getSettings(): Promise<OrchestratorSettings>;
  getCachedSettings(): OrchestratorSettings;
  getSettingsWithEnvStatus(signal?: AbortSignal): Promise<SettingsGetOutput>;
  updateSettings(input: OrchestratorSettings): Promise<OrchestratorSettings>;
  getComposerPrefs(threadId: string | null): Promise<ComposerPrefs>;
  getCachedThreadComposerPrefs(threadId: string): ComposerPrefs | null;
  getCachedDefaultComposerPrefs(): ComposerPrefs;
  setComposerPrefs(threadId: string | null, prefs: ComposerPrefs, signal?: AbortSignal): Promise<ComposerPrefs>;
}

function asFieldObject(raw: unknown): Record<string, unknown> {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

function cloneJsonValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function defaultOrchestratorSettings(): OrchestratorSettings {
  return cloneJsonValue(DEFAULT_ORCHESTRATOR_SETTINGS);
}

function defaultComposerPrefs(): ComposerPrefs {
  return cloneJsonValue(DEFAULT_COMPOSER_PREFS);
}

type OrchestratorSettingsField = keyof OrchestratorSettings;
type ComposerPrefsField = keyof ComposerPrefs;

const ORCHESTRATOR_SETTINGS_FIELDS = Object.keys(orchestratorSettingsSchema.shape) as OrchestratorSettingsField[];
const COMPOSER_PREFS_FIELDS = Object.keys(composerPrefsSchema.shape) as ComposerPrefsField[];

export function parseResilientOrchestratorSettings(raw: unknown): OrchestratorSettings {
  const source = asFieldObject(raw);
  const defaults = defaultOrchestratorSettings();
  const output: Partial<Record<OrchestratorSettingsField, unknown>> = { ...defaults };

  for (const field of ORCHESTRATOR_SETTINGS_FIELDS) {
    let candidate: unknown = source[field];
    if (field === "nodeMemoryTokenCap" && typeof candidate === "number" && Number.isFinite(candidate)) {
      candidate = Math.min(4500, Math.max(500, candidate));
    }
    const parsed = orchestratorSettingsSchema.shape[field].safeParse(candidate);
    if (field === "roleModels" && parsed.success) {
      output[field] = {
        ...cloneJsonValue(defaults.roleModels),
        ...(parsed.data as OrchestratorSettings["roleModels"]),
      };
    } else if (field === "gitDelivery") {
      const rawGit = asFieldObject(candidate);
      const mergedGit: Record<string, unknown> = { ...DEFAULT_GIT_DELIVERY_SETTINGS };
      for (const gitField of Object.keys(gitDeliverySettingsSchema.shape) as (keyof GitDeliverySettings)[]) {
        const gitParsed = gitDeliverySettingsSchema.shape[gitField].safeParse(rawGit[gitField]);
        if (gitParsed.success) {
          mergedGit[gitField] = gitParsed.data;
        }
      }
      output[field] = mergedGit as GitDeliverySettings;
    } else {
      output[field] =
        parsed.success && parsed.data !== undefined ? parsed.data : cloneJsonValue(defaults[field]);
    }
  }
  return output as OrchestratorSettings;
}

function canonicalComposerPrefs(prefs: ComposerPrefs): ComposerPrefs {
  const canonical = { ...prefs };
  if (canonical.dialogMode === undefined || canonical.dialogMode === "standard") {
    delete canonical.dialogMode;
  }
  if (canonical.grillMeEnabled !== true) {
    delete canonical.grillMeEnabled;
  }
  if (canonical.ideasEnabled !== true) {
    delete canonical.ideasEnabled;
  }
  return canonical;
}

export function parseResilientComposerPrefs(raw: unknown): ComposerPrefs {
  const source = asFieldObject(raw);
  const defaults = defaultComposerPrefs();
  const output: Partial<Record<ComposerPrefsField, unknown>> = { ...defaults };

  for (const field of COMPOSER_PREFS_FIELDS) {
    const parsed = composerPrefsSchema.shape[field].safeParse(source[field]);
    output[field] = parsed.success ? parsed.data : cloneJsonValue(defaults[field]);
  }
  return canonicalComposerPrefs(output as ComposerPrefs);
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function createSettingsService(options: SettingsServiceOptions): SettingsService {
  const logger = options.logger ?? createLogger("SettingsService");
  const settingsKvRepo = options.settingsKvRepo;
  const coreBridgeService = options.coreBridgeService;
  const explicitThreadPrefs = new Map<string, ComposerPrefs>();
  let cachedDefaultPrefs: ComposerPrefs = defaultComposerPrefs();
  let cachedSettings: OrchestratorSettings = defaultOrchestratorSettings();

  // Warm default composer prefs and settings from KV asynchronously so fresh threads use saved global defaults.
  void settingsKvRepo.readRawComposerPrefs(null).then((raw) => {
    if (raw !== null && raw !== undefined) {
      cachedDefaultPrefs = parseResilientComposerPrefs(raw);
    }
  }).catch(() => undefined);
  void settingsKvRepo.readRawSettings().then((raw) => {
    if (raw !== null && raw !== undefined) {
      cachedSettings = parseResilientOrchestratorSettings(raw);
    }
  }).catch(() => undefined);

  async function getSettings(): Promise<OrchestratorSettings> {
    const resolved = parseResilientOrchestratorSettings(await settingsKvRepo.readRawSettings());
    cachedSettings = resolved;
    return resolved;
  }

  function getCachedSettings(): OrchestratorSettings {
    return cachedSettings;
  }

  async function getSettingsWithEnvStatus(signal?: AbortSignal): Promise<SettingsGetOutput> {
    const settings = await getSettings();
    const envCatalogStatus = await coreBridgeService.probeEnvCatalogKeys({
      keyNames: settings.envCatalogBindings,
      signal,
    });
    return {
      ...settings,
      envCatalogStatus,
    };
  }

  async function updateSettings(input: OrchestratorSettings): Promise<OrchestratorSettings> {
    const validated = orchestratorSettingsSchema.parse(input);
    const current = await getSettings();
    const changedFields = ORCHESTRATOR_SETTINGS_FIELDS.filter(
      (field) => !sameJsonValue(current[field], validated[field]),
    );
    await settingsKvRepo.writeSettings(validated);
    cachedSettings = validated;
    if (typeof coreBridgeService.publishRealtime === "function") {
      coreBridgeService.publishRealtime("graph-orchestrator", {
        type: "settings.updated",
        changedFields,
      });
    }
    logger.debug("updateSettings", "Orchestrator settings updated", {
      changedFields,
    });
    return validated;
  }

  async function getComposerPrefs(threadId: string | null): Promise<ComposerPrefs> {
    const raw = await settingsKvRepo.readRawComposerPrefs(threadId);
    const parsed = parseResilientComposerPrefs(raw);
    if (threadId === null) {
      cachedDefaultPrefs = parsed;
    } else {
      explicitThreadPrefs.set(threadId, parsed);
    }
    return parsed;
  }

  function getCachedThreadComposerPrefs(threadId: string): ComposerPrefs | null {
    return explicitThreadPrefs.get(threadId) ?? null;
  }

  function getCachedDefaultComposerPrefs(): ComposerPrefs {
    return cachedDefaultPrefs;
  }

  async function setComposerPrefs(
    threadId: string | null,
    prefs: ComposerPrefs,
    signal?: AbortSignal,
  ): Promise<ComposerPrefs> {
    const validated = canonicalComposerPrefs(composerPrefsSchema.parse(prefs));
    await settingsKvRepo.writeComposerPrefs(threadId, validated, signal);
    if (threadId === null) {
      cachedDefaultPrefs = validated;
    } else {
      explicitThreadPrefs.set(threadId, validated);
    }
    logger.debug("setComposerPrefs", "Composer preferences updated", {
      threadScoped: threadId !== null,
    });
    return validated;
  }

  return {
    getSettings,
    getCachedSettings,
    getSettingsWithEnvStatus,
    updateSettings,
    getComposerPrefs,
    getCachedThreadComposerPrefs,
    getCachedDefaultComposerPrefs,
    setComposerPrefs,
  };
}
