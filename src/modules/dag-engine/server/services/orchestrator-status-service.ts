import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { OrchestratorStatus } from "@/src/contracts/rpc";
import { inspectBbRuntime, type CoreBridgeService } from "@/src/modules/core-bridge/server";
import { EXECUTION_ROUTES } from "../../models/routes";
import type { DagRunService } from "./dag-run-service";

/** Kept equal to package.json by tests/plugin-version.test.ts. */
export const PLUGIN_VERSION = "1.11.1";

export interface OrchestratorStatusDeps {
  coreBridgeService?: CoreBridgeService;
  dagRunService?: DagRunService;
  getPendingDecisionCount?: () => number;
}

export async function buildOrchestratorStatus(
  bb: BbPluginApi,
  signal: AbortSignal,
  deps?: OrchestratorStatusDeps,
): Promise<OrchestratorStatus> {
  const bridge = deps?.coreBridgeService?.inspectRuntime() ?? inspectBbRuntime(bb);
  let activeRunCount = 0;
  if (deps?.dagRunService !== undefined) {
    try {
      activeRunCount = deps.dagRunService.countActiveRuns();
    } catch {
      activeRunCount = 0;
    }
  }
  let connectedHosts = 0;
  try {
    const hosts = await bb.sdk.hosts.list({ type: "persistent", signal });
    connectedHosts = hosts.filter((host) => host.status === "connected").length;
  } catch {
    connectedHosts = 0;
  }
  let pendingDecisionCount = 0;
  if (deps?.getPendingDecisionCount !== undefined) {
    try {
      const value = deps.getPendingDecisionCount();
      pendingDecisionCount = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    } catch {
      pendingDecisionCount = 0;
    }
  }

  return {
    pluginVersion: PLUGIN_VERSION,
    runtimeMode: bridge.runtimeMode,
    vkCapabilities: bridge.vkCapabilities,
    routes: EXECUTION_ROUTES.map((route) => ({
      kind: route.kind,
      label: route.label,
      stages: [...route.stages],
      allowsCodeEdits: route.allowsCodeEdits,
      allowsAnyRepoWrites: route.allowsAnyRepoWrites,
      requiresSpecAndTddLock: route.requiresSpecAndTddLock,
      canEscalateToFeature: route.canEscalateToFeature,
    })),
    connectedHosts,
    activeRunCount,
    pendingDecisionCount,
  };
}
