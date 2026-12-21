import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { RuntimeMode, VkCapabilityFlags } from "../models/capabilities";
import { probeBbRuntime } from "./repositories/bb-runtime-repo";

export interface CoreBridgeSnapshot {
  runtimeMode: RuntimeMode;
  vkCapabilities: VkCapabilityFlags;
}

/**
 * Bind-safe runtime snapshot. probeBbRuntime wraps bind-gated bb.sdk access
 * in try/catch, so this never throws before SDK binding.
 */
export function inspectBbRuntime(bb: BbPluginApi): CoreBridgeSnapshot {
  const probe = probeBbRuntime(bb);
  return {
    runtimeMode: probe.runtimeMode,
    vkCapabilities: probe.vkCapabilities,
  };
}

export {
  CORE_BRIDGE_MIGRATION_STATEMENTS,
  createBbRuntimeRepo,
  KV_PAYLOAD_MAX_BYTES,
  KvPayloadTooLargeError,
  probeBbRuntime,
  type BbRuntimeRepo,
  type BbRuntimeRepoOptions,
  type DetachToolCallResult,
  type EnvCatalogKeyStatus,
  type FoundKeyedThread,
  type InspectThreadCompletionParams,
  type ProbeEnvCatalogKeysParams,
  type RegisterIsolatedScheduleParams,
  type RegisterIsolatedScheduleResult,
  type RegisterSessionPoliciesOptions,
  type RegisterSessionPoliciesResult,
  type RequestUserInputOptions,
  type RequestUserInputResult,
  type ResolveEnvironmentWorkspaceParams,
  type ResolveProjectWorkspaceParams,
  type ResolveThreadWorkspaceParams,
  type ResolvedEnvironmentWorkspace,
  type ResolvedProjectWorkspace,
  type ResolvedThreadWorkspace,
  type RuntimeProbeResult,
  type SaveThreadKeyParams,
  type SendSystemNoticeParams,
  type SendSystemNoticeResult,
  type SpawnKeyedThreadParams,
  type SpawnKeyedThreadResult,
  type ThreadCompletionSnapshot,
  type ThreadKeyRecord,
  type UpdateThreadPluginMetadataParams,
} from "./repositories/bb-runtime-repo";

export {
  createCoreBridgeService,
  createLifecycleHandler,
  ORCHESTRATOR_ROLES,
  type CoreBridgeService,
  type CoreBridgeServiceOptions,
  type DrainActiveOperationsResult,
  type LifecycleDrainOptions,
  type LifecycleHandler,
  type NotifyThreadParams,
  type ScheduleIsolatedJobParams,
  type SpawnRoleThreadParams,
} from "./services/core-bridge-service";
