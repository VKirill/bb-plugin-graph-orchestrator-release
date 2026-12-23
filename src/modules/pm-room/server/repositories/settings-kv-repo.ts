import type { ComposerPrefs, OrchestratorSettings, ProjectSettings } from "@/src/contracts/pm-schemas";
import type { Section } from "@/src/contracts/section-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { keyOfSection } from "@/src/shared/sections";

export const SETTINGS_KV_KEY = "settings:v1";
export const COMPOSER_DEFAULT_KV_KEY = "composer:default:v1";

const PROJECT_SETTINGS = "settings:project:v1:";

/** One record for a whole project of BB, as it was made before v1.22.0. It is only read. */
export function projectSettingsKvKey(projectId: string): string {
  return PROJECT_SETTINGS + projectId;
}

const SECTION_SETTINGS = "settings:section:v1:";

export function sectionSettingsKvKey(section: Section): string {
  return SECTION_SETTINGS + keyOfSection(section);
}

const COMPOSER_OF_CHAT = "composer:thread:";

export function composerThreadKvKey(threadId: string): string {
  return COMPOSER_OF_CHAT + threadId;
}

export interface SettingsKvRepoOptions {
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

/** `own` is false when the chat has no settings of its own and `value` is the default of all chats. */
export interface RawComposerPrefs {
  own: boolean;
  value: unknown;
}

export interface SettingsKvRepo {
  readRawSettings(): Promise<unknown>;
  writeSettings(settings: OrchestratorSettings): Promise<void>;
  readRawProjectSettings(projectId: string): Promise<unknown>;
  readRawSectionSettings(section: Section): Promise<unknown>;
  writeSectionSettings(section: Section, settings: ProjectSettings): Promise<void>;
  /** What every section has of its own, by `keyOfSection`. */
  readAllSectionSettings(): Promise<Map<string, unknown>>;
  /** What was made for whole projects of BB, by their id. */
  readAllProjectSettings(): Promise<Map<string, unknown>>;
  /** What chats have of their own, by their id. */
  readAllComposerPrefs(): Promise<Map<string, unknown>>;
  readRawComposerPrefs(threadId: string | null): Promise<RawComposerPrefs>;
  writeComposerPrefs(threadId: string | null, prefs: ComposerPrefs, signal?: AbortSignal): Promise<void>;
  deleteComposerPrefs(threadId: string): Promise<void>;
}

export function createSettingsKvRepo(options: SettingsKvRepoOptions): SettingsKvRepo {
  const logger = options.logger ?? createLogger("SettingsKvRepo");
  const coreBridgeService = options.coreBridgeService;

  async function readRawSettings(): Promise<unknown> {
    const value = await coreBridgeService.kvGet<unknown>(SETTINGS_KV_KEY);
    logger.debug("readRawSettings", "Raw orchestrator settings read", {
      settingKey: SETTINGS_KV_KEY,
      present: value !== undefined,
    });
    return value;
  }

  async function writeSettings(settings: OrchestratorSettings): Promise<void> {
    await coreBridgeService.kvSet(SETTINGS_KV_KEY, settings);
    logger.debug("writeSettings", "Orchestrator settings written", {
      settingKey: SETTINGS_KV_KEY,
    });
  }

  async function readRawProjectSettings(projectId: string): Promise<unknown> {
    return coreBridgeService.kvGet<unknown>(projectSettingsKvKey(projectId));
  }

  async function readRawSectionSettings(section: Section): Promise<unknown> {
    return coreBridgeService.kvGet<unknown>(sectionSettingsKvKey(section));
  }

  async function writeSectionSettings(section: Section, settings: ProjectSettings): Promise<void> {
    await coreBridgeService.kvSet(sectionSettingsKvKey(section), settings);
    logger.debug("writeSectionSettings", "Settings of a section written", { projectId: section.projectId, folder: section.folder, isOwn: settings.isOwn });
  }

  async function readAll(prefix: string): Promise<Map<string, unknown>> {
    const keys = await coreBridgeService.kvListKeys(prefix);
    return new Map(await Promise.all(keys.map(async (key) => [key.slice(prefix.length), await coreBridgeService.kvGet<unknown>(key)] as const)));
  }

  async function readRawComposerPrefs(threadId: string | null): Promise<RawComposerPrefs> {
    if (threadId !== null) {
      const threadKey = composerThreadKvKey(threadId);
      const threadValue = await coreBridgeService.kvGet<unknown>(threadKey);
      if (threadValue !== undefined) {
        logger.debug("readRawComposerPrefs", "Thread composer preferences read", {
          composerKey: threadKey,
          present: true,
        });
        return { own: true, value: threadValue };
      }
    }
    const defaultValue = await coreBridgeService.kvGet<unknown>(COMPOSER_DEFAULT_KV_KEY);
    logger.debug("readRawComposerPrefs", "Default composer preferences read", {
      composerKey: COMPOSER_DEFAULT_KV_KEY,
      present: defaultValue !== undefined,
      threadScoped: threadId !== null,
    });
    return { own: false, value: defaultValue };
  }

  async function writeComposerPrefs(
    threadId: string | null,
    prefs: ComposerPrefs,
    signal?: AbortSignal,
  ): Promise<void> {
    const key = threadId === null ? COMPOSER_DEFAULT_KV_KEY : composerThreadKvKey(threadId);
    await coreBridgeService.kvSet(key, prefs);
    let mirrored = false;
    if (threadId !== null) {
      mirrored = await coreBridgeService.updateThreadPluginMetadata({
        threadId,
        patch: { composerPrefs: prefs },
        signal,
      });
    }
    logger.debug("writeComposerPrefs", "Composer preferences written", {
      composerKey: key,
      threadScoped: threadId !== null,
      mirrored,
    });
  }

  return {
    readRawSettings,
    writeSettings,
    readRawProjectSettings,
    readRawSectionSettings,
    writeSectionSettings,
    readAllSectionSettings: () => readAll(SECTION_SETTINGS),
    readAllProjectSettings: () => readAll(PROJECT_SETTINGS),
    readAllComposerPrefs: () => readAll(COMPOSER_OF_CHAT),
    deleteComposerPrefs: (threadId) => coreBridgeService.kvDelete(composerThreadKvKey(threadId)),
    readRawComposerPrefs,
    writeComposerPrefs,
  };
}
