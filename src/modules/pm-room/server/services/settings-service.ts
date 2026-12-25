import {
  composerPrefsSchema,
  gitDeliverySettingsSchema,
  type ComposerPrefs,
  type GitDeliverySettings,
  modelRoleSchema,
  type ModelRole,
  orchestratorSettingsSchema,
  type OrchestratorSettings,
  type ProjectSettings,
  type ProjectSettingsChanges,
  projectSettingsChangesSchema,
  type ProjectSettingsOutput,
  projectSettingsSchema,
  type ProjectSettingsUpdateInput,
  projectSettingsUpdateInputSchema,
  roleModelBindingSchema,
  settingsUpdateInputSchema,
  type SettingsUpdateInput,
} from "@/src/contracts/pm-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { type LanguageSettings, withChanges } from "@/src/modules/pm-room";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { keyOfSection } from "@/src/shared/sections";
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
  roleModels: { planner: null, coder: null, critic: null, "fixer-strong": null },
  gitDelivery: { ...DEFAULT_GIT_DELIVERY_SETTINGS },
  allowGreenAutoAdvance: true,
  buildFixAttempts: 2,
  reviewFixAttempts: 1,
  strongFixAttempts: 1,
  docsLanguage: "en",
  chatLanguage: "ru",
  technicalTerms: "translate",
};

/** The roles of v1 that did the work of a role of v2, the one that counts first in front. */
const ROLES_BEFORE: Readonly<Record<ModelRole, readonly string[]>> = {
  planner: ["spec-architect"], coder: ["code-worker", "frontend-worker"], critic: ["code-critic"], "fixer-strong": ["fixer"],
};

/** The budgets of v1 that live on. v1 had none for a build repair of its own. */
const BUDGETS_BEFORE: Readonly<Record<string, string>> = {
  reviewFixAttempts: "coderFixAttempts", strongFixAttempts: "fixerEscalationAttempts",
};

/** What a stored record says, in the names of v2. */
interface Hydrated {
  changes: ProjectSettingsChanges;
  /** "name of v1 > name of v2" */
  translated: string[];
  /** Explicit v2 `null` role bindings that took precedence over legacy v1 aliases. */
  explicitNullRoles: string[];
  /** What it holds that nothing reads any more. */
  ignored: string[];
}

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
  /** True for unrelated child threads: never fall back to global defaults even after getComposerPrefs cached null. */
  requireOwn?: boolean;
}

/** `isOfWholeProject`: made for the whole project of BB before v1.22.0, because this section has none of its own yet. */
export type SettingsOfSection = ProjectSettings & Pick<ProjectSettingsOutput, "isOfWholeProject">;

export interface SettingsService {
  /** What holds for the owner, whatever the project. Nothing that belongs to a run may be read from here. */
  getCommonSettings(): Promise<OrchestratorSettings>;
  /** What holds in a section: the common settings with its own on top. */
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

function defaultComposerPrefs(): ComposerPrefs {
  return cloneJsonValue(DEFAULT_COMPOSER_PREFS);
}

type OrchestratorSettingsField = keyof OrchestratorSettings;
type ComposerPrefsField = keyof ComposerPrefs;

const ORCHESTRATOR_SETTINGS_FIELDS = Object.keys(orchestratorSettingsSchema.shape) as OrchestratorSettingsField[];
const COMPOSER_PREFS_FIELDS = Object.keys(composerPrefsSchema.shape) as ComposerPrefsField[];
/** The fields that stand for themselves; the models and the delivery are read one by one. */
const PLAIN_FIELDS = Object.entries(projectSettingsChangesSchema.shape).filter(([field]) => field !== "roleModels" && field !== "gitDelivery");

/** Roles whose name already existed in v1 defaults as `null` alongside a v1 alias (`fixer`). */
const V1_DEFAULT_NULL_ROLES: ReadonlySet<ModelRole> = new Set(["fixer-strong"]);

/**
 * Reads the models of a record. A model of v2 goes first. Without one, the role takes what the role of v1 that did its work
 * had. A role that is null on purpose leaves the choice to the program, and also undoes a common one.
 */
function hydrateRoles(stored: Record<string, unknown>, hasV2Fields: boolean, report: Hydrated): ProjectSettingsChanges["roleModels"] {
  const binding = (name: string) => roleModelBindingSchema.nullable().safeParse(stored[name]).data;
  const hasV2Role = hasV2Fields || modelRoleSchema.options.some((role) => !V1_DEFAULT_NULL_ROLES.has(role) && role in stored);
  const roles = modelRoleSchema.options.flatMap((role) => {
    const own = binding(role);
    const before = ROLES_BEFORE[role].find((name) => binding(name));
    if (own !== undefined) {
      // In pure v1 records, `fixer-strong: null` was written by v1 defaults even when `fixer` was configured.
      if (own === null && before !== undefined && V1_DEFAULT_NULL_ROLES.has(role) && !hasV2Role) {
        report.translated.push(before + " > " + role);
        return [[role, binding(before)!] as const];
      }
      if (own === null && before !== undefined) {
        report.explicitNullRoles.push(role + " (over " + before + ")");
      }
      return [[role, own] as const];
    }
    if (before !== undefined) {
      report.translated.push(before + " > " + role);
      return [[role, binding(before)!] as const];
    }
    return ROLES_BEFORE[role].some((name) => binding(name) === null) ? [[role, null] as const] : [];
  });
  const known = new Set<string>([...modelRoleSchema.options, ...Object.values(ROLES_BEFORE).flat()]);
  report.ignored.push(...Object.keys(stored).filter((name) => !known.has(name) && stored[name] !== null).map((name) => "roleModels." + name));
  return roles.length === 0 ? undefined : Object.fromEntries(roles);
}

/** Field by field: one that another version stored must not cost the record all the others. */
function hydrate(raw: unknown): Hydrated {
  const source = asFieldObject(raw);
  const report: Hydrated = { changes: {}, translated: [], explicitNullRoles: [], ignored: [] };
  const values: Record<string, unknown> = {};
  for (const [field, schema] of PLAIN_FIELDS) {
    const own = schema.safeParse(source[field]).data;
    const before = BUDGETS_BEFORE[field];
    const old = before === undefined ? undefined : schema.safeParse(source[before]).data;
    if (own !== undefined) values[field] = own;
    else if (old !== undefined) {
      values[field] = old;
      report.translated.push(before + " > " + field);
    }
  }
  const hasV2Budgets = "buildFixAttempts" in source || "reviewFixAttempts" in source || "strongFixAttempts" in source;
  const roleModels = hydrateRoles(asFieldObject(source["roleModels"]), hasV2Budgets, report);
  if (roleModels !== undefined) values["roleModels"] = roleModels;
  const rawGit = asFieldObject(source["gitDelivery"]);
  const gitDelivery = Object.fromEntries(Object.entries(gitDeliverySettingsSchema.shape).flatMap(([field, schema]) => {
    // Without the default: a field that was left out is no change.
    const parsed = schema.unwrap().safeParse(rawGit[field]);
    return parsed.success ? [[field, parsed.data]] : [];
  }));
  if (Object.keys(gitDelivery).length > 0) values["gitDelivery"] = gitDelivery;
  const known = new Set<string>([...ORCHESTRATOR_SETTINGS_FIELDS, ...Object.values(BUDGETS_BEFORE)]);
  report.ignored.push(...Object.keys(source).filter((field) => !known.has(field)));
  report.changes = values as ProjectSettingsChanges;
  return report;
}

const onDefaults = (changes: ProjectSettingsChanges): OrchestratorSettings => withChanges(cloneJsonValue(DEFAULT_ORCHESTRATOR_SETTINGS), changes);

export function parseResilientOrchestratorSettings(raw: unknown): OrchestratorSettings {
  return onDefaults(hydrate(raw).changes);
}

const budgetsOf = ({ buildFixAttempts, reviewFixAttempts, strongFixAttempts }: OrchestratorSettings) =>
  ({ buildFixAttempts, reviewFixAttempts, strongFixAttempts });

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
  let cachedSettings: OrchestratorSettings = cloneJsonValue(DEFAULT_ORCHESTRATOR_SETTINGS);
  /** By `keyOfSection`. */
  const ownSettings = new Map<string, ProjectSettings>();
  /** By the id of the project of BB, as they were made before v1.22.0. */
  const projectSettings = new Map<string, ProjectSettings>();
  let areOwnSettingsRead = false;
  /** Every read hydrates, so an old record is warned about once. */
  const warned = new Set<string>();

  function read(raw: unknown, where: Record<string, unknown>): Hydrated {
    const report = hydrate(raw);
    if (report.translated.length > 0) logger.debug("hydrate", "Settings of v1 read as settings of v2", { ...where, translated: report.translated });
    if (report.explicitNullRoles.length > 0) {
      logger.debug("hydrate", "[FIX:verify-v2-explicit-null-role-precedence] Explicit v2 null role binding kept over legacy role", {
        ...where, explicitNullRoles: report.explicitNullRoles,
      });
    }
    const seen = JSON.stringify([where, report.ignored]);
    if (report.ignored.length > 0 && !warned.has(seen)) {
      warned.add(seen);
      logger.warn("hydrate", "Stored settings that nothing reads any more are ignored", { ...where, ignored: report.ignored });
    }
    return report;
  }

  const readCommon = (raw: unknown): OrchestratorSettings => onDefaults(read(raw, { record: "common" }).changes);

  function parseOwnSettings(value: unknown, where: Record<string, unknown>): ProjectSettings {
    const raw = asFieldObject(value);
    const marked = Array.isArray(raw["carefulPaths"]) ? raw["carefulPaths"] : [];
    return {
      isOwn: raw["isOwn"] === true,
      changes: read(raw["changes"], where).changes,
      carefulPaths: marked.filter((path): path is string => typeof path === "string" && path !== ""),
    };
  }

  // Warm default composer prefs and settings from KV asynchronously so fresh threads use saved global defaults.
  void settingsKvRepo.readRawComposerPrefs(null).then(({ value }) => {
    if (value !== null && value !== undefined) {
      cachedDefaultPrefs = parseResilientComposerPrefs(value);
    }
  }).catch(() => undefined);
  void settingsKvRepo.readRawSettings().then((raw) => {
    if (raw !== null && raw !== undefined) {
      cachedSettings = readCommon(raw);
    }
  }).catch(() => undefined);

  void Promise.all([settingsKvRepo.readAllSectionSettings(), settingsKvRepo.readAllProjectSettings()]).then(([ofSections, ofProjects]) => {
    // Whatever was saved in the meantime is newer.
    for (const [key, raw] of ofSections) if (!ownSettings.has(key)) ownSettings.set(key, parseOwnSettings(raw, { record: "section", section: key }));
    for (const [projectId, raw] of ofProjects) projectSettings.set(projectId, parseOwnSettings(raw, { record: "project", projectId }));
    areOwnSettingsRead = true;
  }).catch(() => undefined);
  // A message is asked about without waiting, also right after a restart, before anybody has opened its chat.
  void settingsKvRepo.readAllComposerPrefs().then((ofChats) => {
    for (const [threadId, raw] of ofChats) if ((threadPrefs.get(threadId) ?? null) === null) threadPrefs.set(threadId, parseResilientComposerPrefs(raw));
  }).catch(() => undefined);

  async function getCommonSettings(): Promise<OrchestratorSettings> {
    cachedSettings = readCommon(await settingsKvRepo.readRawSettings());
    return cachedSettings;
  }

  async function getSettings(section: SectionOrProject): Promise<OrchestratorSettings> {
    const common = await getCommonSettings();
    const { isOwn, changes, isOfWholeProject } = await getProjectSettings(section);
    const settings = isOwn ? withChanges(common, changes) : common;
    logger.debug("hydrate", "Settings that hold in a section", {
      projectId: section.projectId, folder: section.folder, isOwn, isOfWholeProject, allowGreenAutoAdvance: settings.allowGreenAutoAdvance,
      overridden: isOwn ? Object.keys(changes) : [], ...budgetsOf(settings),
    });
    return settings;
  }

  async function getProjectSettings(section: SectionOrProject): Promise<SettingsOfSection> {
    const ofSection = section.folder === null ? null : await settingsKvRepo.readRawSectionSettings(section) ?? null;
    const ofProject = ofSection === null ? await settingsKvRepo.readRawProjectSettings(section.projectId) ?? null : null;
    const where = ofProject === null ? { record: "section", projectId: section.projectId, folder: section.folder } : { record: "project", projectId: section.projectId };
    return { ...parseOwnSettings(ofSection ?? ofProject, where), isOfWholeProject: ofProject !== null };
  }

  function updateProjectSettings(update: ProjectSettingsUpdateInput): Promise<ProjectSettingsOutput> {
    return oneAfterAnother(async () => {
      const { section, isOwn, changes, reset } = projectSettingsUpdateInputSchema.parse(update);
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
        carefulPaths: reset === true ? [] : current.carefulPaths,
      });
      await settingsKvRepo.writeSectionSettings(section, next);
      ownSettings.set(keyOfSection(section), next);
      const changedFields = Object.keys(changes ?? {});
      coreBridgeService.publishRealtime?.("graph-orchestrator", { type: "settings.updated", projectId: section.projectId, changedFields });
      logger.info("updateProjectSettings", "Settings of a section updated", { projectId: section.projectId, folder: section.folder, isOwn: next.isOwn, changedFields });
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
    logger.info("updateSettings", "Orchestrator settings updated", { changedFields, ...budgetsOf(validated) });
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

  function resolveComposerPrefs({ threadId, metadataPrefs, allowDefault, requireOwn = false }: ResolveComposerPrefsRequest): ComposerPrefs | null {
    const stored = threadId === "" ? undefined : threadPrefs.get(threadId);
    const own = stored ?? (stored === undefined && metadataPrefs !== undefined && metadataPrefs !== null
      ? parseResilientComposerPrefs(metadataPrefs)
      : null);
    if (own === null && (requireOwn || (stored === undefined && !allowDefault))) {
      return null;
    }
    return own ?? cachedDefaultPrefs;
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
