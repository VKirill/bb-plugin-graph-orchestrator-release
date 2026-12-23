import { MOST_PARALLEL_WORKERS } from "@/src/contracts/limits";
import {
  composerPrefsSchema,
  gitDeliverySettingsSchema,
  orchestratorSettingsSchema,
  type ComposerPrefs,
  type GitDeliverySettings,
  type OrchestratorSettings,
  type ProjectSettings,
  type ProjectSettingsChanges,
  projectSettingsChangesSchema,
  type ProjectSettingsOutput,
  projectSettingsSchema,
  type ProjectSettingsUpdateInput,
  projectSettingsUpdateInputSchema,
  type SettingsGetOutput,
  settingsUpdateInputSchema,
  type SettingsUpdateInput,
} from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { DEFAULT_SLOP_FREE_ZONES, withChanges } from "@/src/modules/pm-room";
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
  allowGreenAutoAdvance: true,
  slopFreeZones: [...DEFAULT_SLOP_FREE_ZONES],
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

export interface ResolveComposerPrefsRequest {
  /** Empty before the chat exists. */
  threadId: string;
  /** What BB keeps with the chat itself. */
  metadataPrefs?: unknown;
  /** Whether a chat nobody has asked about yet follows the default. */
  allowDefault: boolean;
}

export interface SettingsService {
  /** The common settings, or with a project what holds there. */
  getSettings(projectId?: string): Promise<OrchestratorSettings>;
  getProjectSettings(projectId: string): Promise<ProjectSettings>;
  updateProjectSettings(update: ProjectSettingsUpdateInput): Promise<ProjectSettingsOutput>;
  getCachedSettings(): OrchestratorSettings;
  getSettingsWithEnvStatus(signal?: AbortSignal): Promise<SettingsGetOutput>;
  /** Takes only what is to change. */
  updateSettings(changes: SettingsUpdateInput): Promise<OrchestratorSettings>;
  getComposerPrefs(threadId: string | null): Promise<ComposerPrefs>;
  /** The settings that hold for a chat right now, null when nothing is known about it. Reads only what is in memory. */
  resolveComposerPrefs(request: ResolveComposerPrefsRequest): ComposerPrefs | null;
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
    if (field === "maxParallelWorkers" && typeof candidate === "number" && Number.isInteger(candidate)) {
      // Older versions stored any number.
      candidate = Math.min(MOST_PARALLEL_WORKERS, candidate);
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
  /** Null stands for a chat that was read and follows the default. The default itself is never copied in here. */
  const threadPrefs = new Map<string, ComposerPrefs | null>();
  let cachedDefaultPrefs: ComposerPrefs = defaultComposerPrefs();
  let cachedSettings: OrchestratorSettings = defaultOrchestratorSettings();

  // Warm default composer prefs and settings from KV asynchronously so fresh threads use saved global defaults.
  void settingsKvRepo.readRawComposerPrefs(null).then(({ value }) => {
    if (value !== null && value !== undefined) {
      cachedDefaultPrefs = parseResilientComposerPrefs(value);
    }
  }).catch(() => undefined);
  void settingsKvRepo.readRawSettings().then((raw) => {
    if (raw !== null && raw !== undefined) {
      cachedSettings = parseResilientOrchestratorSettings(raw);
    }
  }).catch(() => undefined);

  async function getSettings(projectId?: string): Promise<OrchestratorSettings> {
    const common = parseResilientOrchestratorSettings(await settingsKvRepo.readRawSettings());
    cachedSettings = common;
    if (projectId === undefined) return common;
    const { isOwn, changes } = await getProjectSettings(projectId);
    return isOwn ? withChanges(common, changes) : common;
  }

  async function getProjectSettings(projectId: string): Promise<ProjectSettings> {
    const raw = asFieldObject(await settingsKvRepo.readRawProjectSettings(projectId));
    const stored = asFieldObject(raw["changes"]);
    // Field by field: one that a newer version stored must not cost the project all the others.
    const changes = Object.fromEntries(Object.entries(projectSettingsChangesSchema.shape).flatMap(([field, schema]) => {
      const parsed = schema.safeParse(stored[field]);
      return parsed.success && parsed.data !== undefined ? [[field, parsed.data]] : [];
    })) as ProjectSettingsChanges;
    return { isOwn: raw["isOwn"] === true, changes };
  }

  function updateProjectSettings(update: ProjectSettingsUpdateInput): Promise<ProjectSettingsOutput> {
    return oneAfterAnother(async () => {
      const { projectId, isOwn, changes, reset } = projectSettingsUpdateInputSchema.parse(update);
      const current = await getProjectSettings(projectId);
      const before = reset === true ? {} : current.changes;
      const next = projectSettingsSchema.parse({
        isOwn: isOwn ?? current.isOwn,
        changes: {
          ...before,
          ...changes,
          ...(changes?.roleModels === undefined ? {} : { roleModels: { ...before.roleModels, ...changes.roleModels } }),
          ...(changes?.gitDelivery === undefined ? {} : { gitDelivery: { ...before.gitDelivery, ...changes.gitDelivery } }),
        },
      });
      await settingsKvRepo.writeProjectSettings(projectId, next);
      coreBridgeService.publishRealtime?.("graph-orchestrator", { type: "settings.updated", projectId, changedFields: Object.keys(changes ?? {}) });
      return { ...next, settings: await getSettings(projectId) };
    });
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

  /** One after another: two changes at the same time would each be put on top of the same old settings. */
  let lastUpdate: Promise<unknown> = Promise.resolve();
  function oneAfterAnother<T>(work: () => Promise<T>): Promise<T> {
    const update = lastUpdate.then(work);
    lastUpdate = update.catch(() => undefined);
    return update;
  }

  function updateSettings(changes: SettingsUpdateInput): Promise<OrchestratorSettings> {
    return oneAfterAnother(() => applyChanges(changes));
  }

  async function applyChanges(changes: SettingsUpdateInput): Promise<OrchestratorSettings> {
    const current = await getSettings();
    const validated = orchestratorSettingsSchema.parse(withChanges(current, settingsUpdateInputSchema.parse(changes)));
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
    const { own, value } = await settingsKvRepo.readRawComposerPrefs(threadId);
    const parsed = parseResilientComposerPrefs(value);
    if (!own) {
      cachedDefaultPrefs = parsed;
    }
    if (threadId !== null) {
      threadPrefs.set(threadId, own ? parsed : null);
    }
    return parsed;
  }

  function resolveComposerPrefs({ threadId, metadataPrefs, allowDefault }: ResolveComposerPrefsRequest): ComposerPrefs | null {
    const stored = threadId === "" ? undefined : threadPrefs.get(threadId);
    const own = stored ?? (stored === undefined && metadataPrefs !== undefined && metadataPrefs !== null
      ? parseResilientComposerPrefs(metadataPrefs)
      : null);
    if (own === null && stored === undefined && !allowDefault) {
      return null;
    }
    // The owner sets the quality loop in the settings and nowhere else. What a chat stored beside it is an old default.
    return { ...(own ?? cachedDefaultPrefs), qualityLoopMode: cachedSettings.defaultQualityLoopMode };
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
      threadPrefs.set(threadId, validated);
    }
    logger.debug("setComposerPrefs", "Composer preferences updated", {
      threadScoped: threadId !== null,
    });
    return validated;
  }

  return {
    getSettings,
    getProjectSettings,
    updateProjectSettings,
    getCachedSettings,
    getSettingsWithEnvStatus,
    updateSettings,
    getComposerPrefs,
    resolveComposerPrefs,
    setComposerPrefs,
  };
}
