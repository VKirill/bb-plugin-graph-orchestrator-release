import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  discoveryBriefDraftInputSchema,
  pmGetProjectPassportInputSchema,
  pmGroundProjectInputSchema,
  pmNoteOnProjectCardInputSchema,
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
  "graph_orchestrator_pm_card",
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
  "graph_orchestrator_pm_card",
];

export type PmToolName = (typeof PM_TOOL_NAMES)[number];

export interface PmToolsOptions {
  pmRoomService: PmRoomService;
  coreBridgeService: CoreBridgeService;
  logger?: StructuredLogger;
  includeOnboardingTools?: boolean;
  /** The instructions of a chat as they hold now. Its session may have begun with others. */
  howToWork?: (threadId: string, place: { projectId: string; hostId: string | null; workspacePath: string | null }) => string | null;
}

const pmProposeBriefToolInputSchema = discoveryBriefDraftInputSchema
  .extend({ promptOwner: z.boolean().optional() })
  .passthrough();

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

/** One project of BB may hold many repositories, and only the chat says which one is meant. An agent need not name it. */
function ownThreadId(ctx: unknown): string | undefined {
  const threadId = typeof ctx === "object" && ctx !== null ? (ctx as { threadId?: unknown }).threadId : undefined;
  return typeof threadId === "string" && threadId.trim() !== "" ? threadId.trim() : undefined;
}

function inOwnChat<T extends { threadId?: string }>(params: T, ctx: unknown): T {
  const threadId = params.threadId ?? ownThreadId(ctx);
  return threadId === undefined ? params : { ...params, threadId };
}

export function registerPmTools(bb: BbPluginApi, options: PmToolsOptions): void {
  const logger = options.logger ?? createLogger("PmTools");
  const pmRoomService = options.pmRoomService;
  const coreBridgeService = options.coreBridgeService;

  bb.agents.registerTool({
    name: "graph_orchestrator_pm_ground",
    description: "Before planning: list the files and read the notes of a project, and find features that overlap, runs at work on the same files, and protected paths. It does not analyse code; `checked` says what was looked at and which code index to ask next.",
    parameters: pmGroundProjectInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_ground");
      try {
        logger.debug("tool", "Tool graph_orchestrator_pm_ground called", {
          caller,
          projectId: params.projectId,
        });
        const report = await pmRoomService.groundProject({ ...inOwnChat(params, ctx), signal: ctx.signal });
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
          { signal: ctx.signal, askedIn: ownThreadId(ctx) },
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
      description: "Read the compact project passport: connection mode, stacks, architecture target, No-Gos, roadmap, ideas, and wiki paths. Set howToWork only when your instructions say that the orchestrator is switched off although its tools are here.",
      parameters: pmGetProjectPassportInputSchema.extend({ howToWork: z.boolean().optional() }),
      async execute({ howToWork: isAsked, ...params }, ctx) {
        const caller = extractVkCaller(ctx);
        const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_passport");
        try {
          logger.debug("tool", "Tool graph_orchestrator_pm_passport called", {
            caller,
            projectId: params.projectId,
          });
          // Agents overlook the field, and without these instructions they have the tools but not the way of working.
          const howToWork = coreBridgeService.takeUnbriefed(ctx.threadId) || isAsked === true;
          const passport = await pmRoomService.getProjectPassport({ ...inOwnChat(howToWork ? { ...params, threadId: ownThreadId(ctx) } : params, ctx), signal: ctx.signal });
          return JSON.stringify(!howToWork ? passport : {
            ...passport, howToWork: options.howToWork?.(ctx.threadId, { projectId: passport.projectId, hostId: passport.hostId, workspacePath: passport.workspaceRoot }),
          });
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
      description: "Write what the setup of a project found: goal, No-Gos, roadmap, and with `architecture` the rules the program holds and the decision behind them. Follow the skill graph-project-setup, which says what comes before. First call it with preview: true: nothing is written, and the answer shows the files, the checks of the project and the places that break the rules today. Without preview only after the owner's yes. Texts in concise English unless docsLanguage is ru. Notes that exist are kept; offer the owner what notApplied lists. AGENTS.md is never written: do what agentsFile.nextStep says.",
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
          const result = await pmRoomService.onboardProject({ ...inOwnChat(params, ctx), signal: ctx.signal });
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
      description: "Note an idea or a milestone of the roadmap in .orchestrator/wiki/IDEAS.md or ROADMAP.md. No work begins. Kind idea: title and summary in the owner's language and words, because the owner reads them in the list of the project. Kind milestone: concise English unless docsLanguage is ru.",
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
          const result = await pmRoomService.saveIdeaOrMilestone({ ...inOwnChat(params, ctx), signal: ctx.signal });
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

    bb.agents.registerTool({
      name: "graph_orchestrator_pm_card",
      description: "Write on the card of the project, which the owner sees on the tab «Проект» and every agent of a run is given: public addresses of this project (site, bot, channel) and rules (never, ask_first). A link you found goes onto it at once. A rule holds only when the owner said it: copy their whole sentence into ownerWords and the program looks it up in this chat; any other rule, also one you found in a file, waits there as a proposal until the owner keeps it. passport.card shows what the card says already. No passwords, no keys, nothing that is only a task of today.",
      parameters: pmNoteOnProjectCardInputSchema,
      async execute(params, ctx) {
        const caller = extractVkCaller(ctx);
        const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_pm_card");
        try {
          return JSON.stringify(await pmRoomService.noteOnProjectCard({ ...inOwnChat(params, ctx), saidIn: ownThreadId(ctx), signal: ctx.signal }));
        } catch (error) {
          logger.error("tool", "Tool graph_orchestrator_pm_card failed", { caller, projectId: params.projectId, code: errorCode(error) });
          throw error;
        } finally {
          endOp();
        }
      },
    });
  }
}
