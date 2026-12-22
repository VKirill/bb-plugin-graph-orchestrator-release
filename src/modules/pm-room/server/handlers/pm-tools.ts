import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  discoveryBriefDraftInputSchema,
  pmGetProjectPassportInputSchema,
  pmGroundProjectInputSchema,
  pmOnboardProjectInputSchema,
  pmSaveIdeaOrMilestoneInputSchema,
} from "@/src/contracts/pm-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import type { PmRoomService } from "../services/pm-room-service";

const BASE_PM_TOOL_NAMES = [
  "graph_orchestrator_pm_ground",
  "graph_orchestrator_pm_propose_brief",
] as const;

export const PM_ONBOARDING_TOOL_NAMES = [
  "graph_orchestrator_pm_passport",
  "graph_orchestrator_pm_onboard",
  "graph_orchestrator_pm_save_idea",
] as const;

const allPmToolNames = [...BASE_PM_TOOL_NAMES, ...PM_ONBOARDING_TOOL_NAMES];
Object.defineProperty(allPmToolNames, Symbol.iterator, {
  value: function* iterateBasePmToolNames() {
    yield* BASE_PM_TOOL_NAMES;
  },
});

export const PM_TOOL_NAMES = allPmToolNames as unknown as readonly [
  "graph_orchestrator_pm_ground",
  "graph_orchestrator_pm_propose_brief",
  "graph_orchestrator_pm_passport",
  "graph_orchestrator_pm_onboard",
  "graph_orchestrator_pm_save_idea",
];

export type PmToolName = (typeof PM_TOOL_NAMES)[number];

export interface PmToolsOptions {
  pmRoomService: PmRoomService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
  includeOnboardingTools?: boolean;
}

const pmProposeBriefToolInputSchema = discoveryBriefDraftInputSchema
  .extend({ promptOwner: z.boolean().optional() })
  .passthrough();

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function registerPmTools(bb: BbPluginApi, options: PmToolsOptions): void {
  const logger = options.logger ?? createLogger("PmTools");
  const pmRoomService = options.pmRoomService;
  const coreBridgeService = options.coreBridgeService;

  bb.agents.registerTool({
    name: "graph_orchestrator_pm_ground",
    description: "Ground a project repository through RepoWise/GitNexus, ast-grep, or the deterministic filesystem fallback.",
    parameters: pmGroundProjectInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_ground");
      try {
        logger.debug("tool", "Tool graph_orchestrator_pm_ground called", {
          caller,
          projectId: params.projectId,
          seedWorldModel: params.seedWorldModel,
        });
        const report = await pmRoomService.groundProject({ ...params, signal: ctx.signal });
        return JSON.stringify(report);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_pm_ground failed", {
          caller,
          projectId: params.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_pm_propose_brief",
    description: "Create or update a discovery brief draft for owner G1 review; never self-approve the gate.",
    parameters: pmProposeBriefToolInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_propose_brief");
      try {
        logger.debug("tool", "Tool graph_orchestrator_pm_propose_brief called", {
          caller,
          projectId: params.projectId,
          promptOwner: params.promptOwner === true,
        });
        const { promptOwner, ...draftInput } = params;
        const draft = await pmRoomService.saveDiscoveryDraft(
          draftInput as Record<string, unknown>,
          { signal: ctx.signal },
        );
        if (promptOwner === true && draft.threadId !== null) {
          void pmRoomService.requestAbcChoice({
            threadId: draft.threadId,
            briefId: draft.briefId,
          }).catch((error: unknown) => {
            logger.error("tool", "Background A/B/C owner prompt failed", {
              briefId: draft.briefId,
              code: errorCode(error),
            });
          });
        }
        return JSON.stringify(draft);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_pm_propose_brief failed", {
          caller,
          projectId: params.projectId,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });

  if (options.includeOnboardingTools === true) {
    bb.agents.registerTool({
      name: "graph_orchestrator_pm_passport",
      description: "Read the compact project passport: connection mode, stacks, architecture target, No-Gos, roadmap, ideas, and wiki paths.",
      parameters: pmGetProjectPassportInputSchema,
      async execute(params, ctx) {
        const caller = extractVkCaller(ctx);
        const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_passport");
        try {
          logger.debug("tool", "Tool graph_orchestrator_pm_passport called", {
            caller,
            projectId: params.projectId,
          });
          const passport = await pmRoomService.getProjectPassport({ ...params, signal: ctx.signal });
          return JSON.stringify(passport);
        } catch (error) {
          logger.error("tool", "Tool graph_orchestrator_pm_passport failed", {
            caller,
            projectId: params.projectId,
            code: errorCode(error),
          });
          throw error;
        } finally {
          endOp();
        }
      },
    });

    bb.agents.registerTool({
      name: "graph_orchestrator_pm_onboard",
      description: "Connect a project in one click and write the .orchestrator/wiki passport, architecture, roadmap, ideas, in-flight, RULES.md, local .agents/skills/, and ADR onboarding package. Pass primaryGoal, noGos, and initialMilestones in concise English (unless docsLanguage=ru) to save tokens. Notes that already exist are kept; offer the owner what notApplied lists as an edit of them. AGENTS.md is never written: do what agentsFile.nextStep in the answer says.",
      parameters: pmOnboardProjectInputSchema,
      async execute(params, ctx) {
        const caller = extractVkCaller(ctx);
        const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_onboard");
        try {
          logger.debug("tool", "Tool graph_orchestrator_pm_onboard called", {
            caller,
            projectId: params.projectId,
            importAiFactory: params.importAiFactory,
          });
          const result = await pmRoomService.onboardProject({ ...params, signal: ctx.signal });
          return JSON.stringify(result);
        } catch (error) {
          logger.error("tool", "Tool graph_orchestrator_pm_onboard failed", {
            caller,
            projectId: params.projectId,
            code: errorCode(error),
          });
          throw error;
        } finally {
          endOp();
        }
      },
    });

    bb.agents.registerTool({
      name: "graph_orchestrator_pm_save_idea",
      description: "Append a brainstorm idea or roadmap milestone to .orchestrator/wiki/IDEAS.md or ROADMAP.md without launching implementation work. Write title and summary in concise English (unless docsLanguage=ru) to keep system docs token-efficient.",
      parameters: pmSaveIdeaOrMilestoneInputSchema,
      async execute(params, ctx) {
        const caller = extractVkCaller(ctx);
        const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_save_idea");
        try {
          logger.debug("tool", "Tool graph_orchestrator_pm_save_idea called", {
            caller,
            projectId: params.projectId,
            kind: params.kind,
          });
          const result = await pmRoomService.saveIdeaOrMilestone({ ...params, signal: ctx.signal });
          return JSON.stringify(result);
        } catch (error) {
          logger.error("tool", "Tool graph_orchestrator_pm_save_idea failed", {
            caller,
            projectId: params.projectId,
            kind: params.kind,
            code: errorCode(error),
          });
          throw error;
        } finally {
          endOp();
        }
      },
    });
  }
}
