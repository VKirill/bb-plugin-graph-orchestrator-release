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
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { carefulPathsFromTop, DEFAULT_SLOP_FREE_ZONES, type LanguageSettings, MODEL_ROLES, withChanges } from "@/src/modules/pm-room";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { keyOfSection, topAbove } from "@/src/shared/sections";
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
  roleModels: Object.fromEntries(MODEL_ROLES.map((role) => [role, null])),
  autoEscalateFailures: 2,
  coderFixAttempts: 1,
  fixerEscalationAttempts: 1,
  parentChatNotifications: "errors-and-human",
  parallelResearchEnabled: true,
  docsLanguage: "en",
  chatLanguage: "ru",
  technicalTerms: "translate",
  defaultQualityLoopMode: "blockers-only",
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

/** `isOfWholeProject`: made for the whole project of BB before v1.22.0, because this section has none of its own yet. */
export type SettingsOfSection = ProjectSettings & Pick<ProjectSettingsOutput, "isOfWholeProject">;

export interface SettingsService {
  /** What holds for the owner, whatever the project. Nothing that belongs to a run may be read from here. */
  getCommonSettings(): Promise<OrchestratorSettings>;
  /** What holds in a section: the common settings with its own on top, and the costly places marked at the top of its repository. */
  getSettings(section: SectionOrProject): Promise<OrchestratorSettings>;
  getProjectSettings(section: SectionOrProject): Promise<SettingsOfSection>;
  /** The only way to change what a section has of its own. What it does not name stays. */
  updateProjectSettings(update: ProjectSettingsUpdateInput): Promise<ProjectSettingsOutput>;
  /**
   * How the agent of a chat talks. BB asks for it without waiting and a session keeps the answer, so it comes from memory.
   * Whether a folder is a working copy of a section or a link to one only its machine can say: `isCertain` is false when
   * that could change the answer.
   */
  languagesOfChat(chat: { projectId: string | null; hostId: string | null; folder: string | null }): { languages: LanguageSettings; isCertain: boolean };
  getSettingsWithEnvStatus(signal?: AbortSignal): Promise<SettingsGetOutput>;
  /** Takes only what is to change. */
  updateSettings(changes: SettingsUpdateInput): Promise<OrchestratorSettings>;
  /** The same from the screen of a section that showed the common ones. Null when it has its own by now: nothing is changed then. */
  updateSettingsShownIn(section: SectionOrProject, changes: SettingsUpdateInput): Promise<OrchestratorSettings | null>;
  getComposerPrefs(threadId: string | null): Promise<ComposerPrefs>;
  /** The settings that hold for a chat right now, null when nothing is known about it. Reads only what is in memory. */
  resolveComposerPrefs(request: ResolveComposerPrefsRequest): ComposerPrefs | null;
  setComposerPrefs(threadId: string | null, prefs: ComposerPrefs, signal?: AbortSignal): Promise<ComposerPrefs>;
  /** A chat goes on the way it began, whatever new chats begin with later. */
  keepAsBegun(threadId: string): void;
  /** The owner pressed a button that needs the orchestrator: this one chat gets it at once, whatever new chats begin with. */
  switchOn(threadId: string): void;
  /** The chat was deleted. */
  forgetChat(threadId: string): Promise<void>;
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

/** Field by field: one that a newer version stored must not cost the section all the others. */
function parseOwnSettings(value: unknown): ProjectSettings {
  const raw = asFieldObject(value);
  const stored = asFieldObject(raw["changes"]);
  const changes = Object.fromEntries(Object.entries(projectSettingsChangesSchema.shape).flatMap(([field, schema]) => {
    const parsed = schema.safeParse(stored[field]);
    return parsed.success && parsed.data !== undefined ? [[field, parsed.data]] : [];
  })) as ProjectSettingsChanges;
  const marked = Array.isArray(raw["carefulPaths"]) ? raw["carefulPaths"] : [];
  return { isOwn: raw["isOwn"] === true, changes, carefulPaths: marked.filter((path): path is string => typeof path === "string" && path !== "") };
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
  /** By `keyOfSection`. */
  const ownSettings = new Map<string, ProjectSettings>();
  /** By the id of the project of BB, as they were made before v1.22.0. */
  const projectSettings = new Map<string, ProjectSettings>();
  let areOwnSettingsRead = false;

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

  void Promise.all([settingsKvRepo.readAllSectionSettings(), settingsKvRepo.readAllProjectSettings()]).then(([ofSections, ofProjects]) => {
    // Whatever was saved in the meantime is newer.
    for (const [key, raw] of ofSections) if (!ownSettings.has(key)) ownSettings.set(key, parseOwnSettings(raw));
    for (const [projectId, raw] of ofProjects) projectSettings.set(projectId, parseOwnSettings(raw));
    areOwnSettingsRead = true;
  }).catch(() => undefined);
  // A message is asked about without waiting, also right after a restart, before anybody has opened its chat.
  void settingsKvRepo.readAllComposerPrefs().then((ofChats) => {
    for (const [threadId, raw] of ofChats) if ((threadPrefs.get(threadId) ?? null) === null) threadPrefs.set(threadId, parseResilientComposerPrefs(raw));
  }).catch(() => undefined);

  async function getCommonSettings(): Promise<OrchestratorSettings> {
    cachedSettings = parseResilientOrchestratorSettings(await settingsKvRepo.readRawSettings());
    return cachedSettings;
  }

  async function getSettings(section: SectionOrProject): Promise<OrchestratorSettings> {
    const common = await getCommonSettings();
    const { isOwn, changes, carefulPaths } = await getProjectSettings(section);
    const settings = isOwn ? withChanges(common, changes) : common;
    const above = topAbove(section);
    const fromTop = above === null ? [] : carefulPathsFromTop(above.way, common.slopFreeZones, await getProjectSettings(above.top));
    return { ...settings, slopFreeZones: [...new Set([...settings.slopFreeZones, ...carefulPaths, ...fromTop])] };
  }

  async function getProjectSettings(section: SectionOrProject): Promise<SettingsOfSection> {
    const ofSection = section.folder === null ? null : await settingsKvRepo.readRawSectionSettings(section) ?? null;
    const ofProject = ofSection === null ? await settingsKvRepo.readRawProjectSettings(section.projectId) ?? null : null;
    return { ...parseOwnSettings(ofSection ?? ofProject), isOfWholeProject: ofProject !== null };
  }

  function updateProjectSettings(update: ProjectSettingsUpdateInput): Promise<ProjectSettingsOutput> {
    return oneAfterAnother(async () => {
      const { section, isOwn, changes, carefulPaths, reset } = projectSettingsUpdateInputSchema.parse(update);
      // The first change takes over what held here until now, also when that was made for the whole project of BB.
      const current = await getProjectSettings(section);
      const before = reset === true ? {} : current.changes;
      const next = projectSettingsSchema.parse({
        isOwn: isOwn ?? current.isOwn,
        changes: {
          ...before,
          ...changes,
          ...(changes?.roleModels === undefined ? {} : { roleModels: { ...before.roleModels, ...changes.roleModels } }),
          ...(changes?.gitDelivery === undefined ? {} : { gitDelivery: { ...before.gitDelivery, ...changes.gitDelivery } }),
        },
        carefulPaths: [...new Set([...(reset === true ? [] : current.carefulPaths), ...(carefulPaths ?? [])])],
      });
      await settingsKvRepo.writeSectionSettings(section, next);
      ownSettings.set(keyOfSection(section), next);
      coreBridgeService.publishRealtime?.("graph-orchestrator", {
        type: "settings.updated", projectId: section.projectId, changedFields: [...Object.keys(changes ?? {}), ...(carefulPaths === undefined ? [] : ["carefulPaths"])],
      });
      return { ...next, settings: await getSettings(section), section, isOfWholeProject: false };
    });
  }

  const inForce = (own: ProjectSettings | undefined): OrchestratorSettings => own?.isOwn === true ? withChanges(cachedSettings, own.changes) : cachedSettings;

  function languagesOfChat({ projectId, hostId, folder }: { projectId: string | null; hostId: string | null; folder: string | null }): { languages: LanguageSettings; isCertain: boolean } {
    const ofProject = projectId === null ? undefined : projectSettings.get(projectId);
    if (folder === null) return { languages: inForce(ofProject), isCertain: areOwnSettingsRead };
    const ofSection = hostId === null ? undefined : ownSettings.get(keyOfSection({ hostId, folder }));
    const languages = inForce(ofSection ?? ofProject);
    const isOther = (own: ProjectSettings): boolean => {
      const { chatLanguage, docsLanguage, technicalTerms } = inForce(own);
      return chatLanguage !== languages.chatLanguage || docsLanguage !== languages.docsLanguage || technicalTerms !== languages.technicalTerms;
    };
    return {
      languages,
      isCertain: areOwnSettingsRead && (ofSection !== undefined || ![...ownSettings].some(([key, own]) => (hostId === null || key.startsWith(hostId + ":")) && isOther(own))),
    };
  }

  async function getSettingsWithEnvStatus(signal?: AbortSignal): Promise<SettingsGetOutput> {
    const settings = await getCommonSettings();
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

  function updateSettingsShownIn(section: SectionOrProject, changes: SettingsUpdateInput): Promise<OrchestratorSettings | null> {
    return oneAfterAnother(async () => ((await getProjectSettings(section)).isOwn ? null : applyChanges(changes)));
  }

  async function applyChanges(changes: SettingsUpdateInput): Promise<OrchestratorSettings> {
    const current = await getCommonSettings();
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
    // What a chat has of its own is written only here, and what is in memory may still be on its way to the store.
    const known = threadId === null ? null : threadPrefs.get(threadId) ?? null;
    if (known !== null) return known;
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

  function keepForChat(threadId: string, prefs: ComposerPrefs): void {
    const before = threadPrefs.get(threadId) ?? cachedDefaultPrefs;
    threadPrefs.set(threadId, prefs);
    // Every open window of BB: a change made in one with an older state would turn this one back.
    coreBridgeService.publishRealtime("graph-orchestrator", { type: "composer-prefs.updated", threadId });
    if (JSON.stringify(canonicalComposerPrefs(before)) !== JSON.stringify(prefs)) coreBridgeService.chatSettingsChanged(threadId);
  }

  function save(threadId: string, prefs: ComposerPrefs): void {
    settingsKvRepo.writeComposerPrefs(threadId, prefs).catch((error: unknown) => {
      logger.warn("save", "The switch of a chat was not saved and holds until the next restart", { threadId, error: error instanceof Error ? error.message : String(error) });
    });
  }

  function keepAsBegun(threadId: string): void {
    if ((threadPrefs.get(threadId) ?? null) !== null) return;
    const prefs = canonicalComposerPrefs(cachedDefaultPrefs);
    threadPrefs.set(threadId, prefs);
    save(threadId, prefs);
  }

  async function forgetChat(threadId: string): Promise<void> {
    threadPrefs.delete(threadId);
    coreBridgeService.chatForgotten(threadId);
    await settingsKvRepo.deleteComposerPrefs(threadId);
  }

  function switchOn(threadId: string): void {
    const now = threadPrefs.get(threadId) ?? cachedDefaultPrefs;
    if (now.participationMode !== "plain-chat") return;
    const prefs = canonicalComposerPrefs({ ...now, participationMode: "pm-and-graph" });
    keepForChat(threadId, prefs);
    save(threadId, prefs);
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
      coreBridgeService.publishRealtime("graph-orchestrator", { type: "composer-prefs.updated", threadId });
    } else {
      keepForChat(threadId, validated);
    }
    logger.debug("setComposerPrefs", "Composer preferences updated", {
      threadScoped: threadId !== null,
    });
    return validated;
  }

  return {
    getCommonSettings,
    getSettings,
    getProjectSettings,
    updateProjectSettings,
    languagesOfChat,
    getSettingsWithEnvStatus,
    updateSettings,
    updateSettingsShownIn,
    getComposerPrefs,
    resolveComposerPrefs,
    setComposerPrefs,
    keepAsBegun,
    switchOn,
    forgetChat,
  };
}
