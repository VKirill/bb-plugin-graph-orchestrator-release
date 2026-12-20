import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  capabilityResolveInputSchema,
  unblockCardCreateInputSchema,
} from "@/src/contracts/m9-growth-packs-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { GrowthPacksService } from "../services/growth-packs-service";

export const M9_GROWTH_PACKS_TOOL_NAMES = [
  "graph_orchestrator_m9_resolve_capability",
  "graph_orchestrator_m9_unblock_card",
] as const;

export type M9GrowthPacksToolName = (typeof M9_GROWTH_PACKS_TOOL_NAMES)[number];

export interface GrowthPacksToolsDeps {
  service: GrowthPacksService;
  coreBridgeService: CoreBridgeService;
}

export function registerGrowthPacksTools(bb: BbPluginApi, deps: GrowthPacksToolsDeps): void {
  bb.agents.registerTool({
    name: "graph_orchestrator_m9_resolve_capability",
    description: "Resolve a missing capability across MCPHub tools, logged-in browser automation sessions, and playbooks; recommend a 2-step sandboxed Skill or MCP Forge proposal if missing.",
    parameters: capabilityResolveInputSchema,
    execute(params) {
      const endOp = deps.coreBridgeService.beginOperation("tool.graph_orchestrator_m9_resolve_capability");
      try {
        return JSON.stringify(deps.service.resolveCapability(params));
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_m9_unblock_card",
    description: "Create a Human Unblock Card when automation hits a login, CAPTCHA, anti-bot, OAuth, or spend-cap gate so the owner can unblock cleanly without bypassing controls.",
    parameters: unblockCardCreateInputSchema,
    execute(params) {
      const endOp = deps.coreBridgeService.beginOperation("tool.graph_orchestrator_m9_unblock_card");
      try {
        return JSON.stringify(deps.service.createUnblockCard(params));
      } finally {
        endOp();
      }
    },
  });
}
