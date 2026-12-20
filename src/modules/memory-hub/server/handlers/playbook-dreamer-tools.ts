import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  dreamerGetDigestInputSchema,
  playbookListInputSchema,
} from "@/src/contracts/playbook-dreamer-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { PlaybookDreamerService } from "../services/playbook-dreamer-service";

export const PLAYBOOK_DREAMER_TOOL_NAMES = [
  "graph_orchestrator_playbook_list",
  "graph_orchestrator_dreamer_digest",
] as const;

export type PlaybookDreamerToolName = (typeof PLAYBOOK_DREAMER_TOOL_NAMES)[number];

export interface PlaybookDreamerToolsDeps {
  service: PlaybookDreamerService;
  coreBridgeService: CoreBridgeService;
}

export function registerPlaybookDreamerTools(
  bb: BbPluginApi,
  deps: PlaybookDreamerToolsDeps,
): void {
  bb.agents.registerTool({
    name: "graph_orchestrator_playbook_list",
    description: "List available Graph Orchestrator workflow playbooks (code, design, Threads, ads, Reels, landings, custom) and optionally match by query or domain.",
    parameters: playbookListInputSchema,
    execute(params) {
      const endOp = deps.coreBridgeService.beginOperation("tool.graph_orchestrator_playbook_list");
      try {
        return JSON.stringify({
          playbooks: deps.service.listPlaybooks(params),
        });
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_dreamer_digest",
    description: "Inspect the latest Nocturnal Dreamer morning digest, pending owner proposals, and 15/15 taste exemplar counts.",
    parameters: dreamerGetDigestInputSchema,
    execute(params) {
      const endOp = deps.coreBridgeService.beginOperation("tool.graph_orchestrator_dreamer_digest");
      try {
        return JSON.stringify(deps.service.getMorningDigest(params));
      } finally {
        endOp();
      }
    },
  });
}
