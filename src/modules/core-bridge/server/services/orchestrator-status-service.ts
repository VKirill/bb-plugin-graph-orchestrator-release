import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { OrchestratorStatus } from "@/src/contracts/rpc";
import type { CoreBridgeService } from "./core-bridge-service";

/** Kept equal to package.json by tests/plugin-version.test.ts. */
export const PLUGIN_VERSION = "1.23.3";

export interface OrchestratorStatusDeps {
  coreBridgeService: Pick<CoreBridgeService, "inspectRuntime">;
  countUnfinishedRuns: () => number;
  countPendingDecisions: () => number;
}

export async function buildOrchestratorStatus(
  bb: BbPluginApi,
  signal: AbortSignal,
  { coreBridgeService, countUnfinishedRuns, countPendingDecisions }: OrchestratorStatusDeps,
): Promise<OrchestratorStatus> {
  const { runtimeMode, vkCapabilities } = coreBridgeService.inspectRuntime();
  let connectedHosts = 0;
  try {
    connectedHosts = (await bb.sdk.hosts.list({ type: "persistent", signal })).filter((host) => host.status === "connected").length;
  } catch {
    // The screens need the rest also while BB cannot name its machines.
  }
  return {
    pluginVersion: PLUGIN_VERSION,
    runtimeMode,
    vkCapabilities,
    connectedHosts,
    activeRunCount: countUnfinishedRuns(),
    pendingDecisionCount: countPendingDecisions(),
  };
}
