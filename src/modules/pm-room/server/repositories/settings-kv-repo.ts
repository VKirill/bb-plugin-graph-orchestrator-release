import type { ComposerPrefs, OrchestratorSettings, ProjectSettings } from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export const SETTINGS_KV_KEY = "settings:v1";
export const COMPOSER_DEFAULT_KV_KEY = "composer:default:v1";

export function projectSettingsKvKey(projectId: string): string {
  return "settings:project:v1:" + projectId;
}

export function composerThreadKvKey(threadId: string): string {
  return "composer:thread:" + threadId;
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
  writeProjectSettings(projectId: string, settings: ProjectSettings): Promise<void>;
  readRawComposerPrefs(threadId: string | null): Promise<RawComposerPrefs>;
  writeComposerPrefs(threadId: string | null, prefs: ComposerPrefs, signal?: AbortSignal): Promise<void>;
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

  async function writeProjectSettings(projectId: string, settings: ProjectSettings): Promise<void> {
    await coreBridgeService.kvSet(projectSettingsKvKey(projectId), settings);
    logger.debug("writeProjectSettings", "Settings of a project written", { projectId, isOwn: settings.isOwn });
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
    writeProjectSettings,
    readRawComposerPrefs,
    writeComposerPrefs,
  };
}
