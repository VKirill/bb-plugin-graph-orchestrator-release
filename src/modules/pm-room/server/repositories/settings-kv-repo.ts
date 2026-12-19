import type { ComposerPrefs, OrchestratorSettings } from "@/src/contracts/pm-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";

export const SETTINGS_KV_KEY = "settings:v1";
export const COMPOSER_DEFAULT_KV_KEY = "composer:default:v1";

export function composerThreadKvKey(threadId: string): string {
  return "composer:thread:" + threadId;
}

export interface SettingsKvRepoOptions {
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
}

export interface SettingsKvRepo {
  readRawSettings(): Promise<unknown>;
  writeSettings(settings: OrchestratorSettings): Promise<void>;
  readRawComposerPrefs(threadId: string | null): Promise<unknown>;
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

  async function readRawComposerPrefs(threadId: string | null): Promise<unknown> {
    if (threadId !== null) {
      const threadKey = composerThreadKvKey(threadId);
      const threadValue = await coreBridgeService.kvGet<unknown>(threadKey);
      if (threadValue !== undefined) {
        logger.debug("readRawComposerPrefs", "Thread composer preferences read", {
          composerKey: threadKey,
          present: true,
        });
        return threadValue;
      }
    }
    const defaultValue = await coreBridgeService.kvGet<unknown>(COMPOSER_DEFAULT_KV_KEY);
    logger.debug("readRawComposerPrefs", "Default composer preferences read", {
      composerKey: COMPOSER_DEFAULT_KV_KEY,
      present: defaultValue !== undefined,
      threadScoped: threadId !== null,
    });
    return defaultValue;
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
    readRawComposerPrefs,
    writeComposerPrefs,
  };
}
