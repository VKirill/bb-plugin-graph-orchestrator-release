import type { BbPluginApi, ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import { type BigPlanAnswer, bigPlanChangeInputSchema, bigPlanStartInputSchema } from "@/src/contracts/big-plan-schemas";
import type { bigPlanRpcEndpoints } from "@/src/contracts/rpc";
import { extractVkCaller, isTrustedOperatorCaller } from "@/src/modules/core-bridge";
import type { BigPlanService } from "../services/big-plan-service";
import type { WorkService } from "../services/work-service";

export const BIG_PLAN_TOOL_NAMES = ["graph_orchestrator_plan_start", "graph_orchestrator_plan_change"] as const;

const ownThreadId = (ctx: unknown): string | undefined => {
  const threadId = typeof ctx === "object" && ctx !== null ? (ctx as { threadId?: unknown }).threadId : undefined;
  return typeof threadId === "string" && threadId.trim() !== "" ? threadId.trim() : undefined;
};

/** An agent needs the state of the parts, not their long texts again. */
function inShort({ plan, ...answer }: BigPlanAnswer): string {
  return JSON.stringify({
    ...answer,
    plan: plan === null ? null : {
      planId: plan.planId, title: plan.title, status: plan.status, branch: plan.branch,
      parts: plan.parts.map(({ partId, title, kind, status, waitsFor, runId, dependsOn, note }) => ({ partId, title, kind, status, waitsFor, runId, dependsOn, note })),
    },
  });
}

export function registerBigPlanTools(bb: Pick<BbPluginApi, "agents">, service: BigPlanService): void {
  bb.agents.registerTool({
    name: "graph_orchestrator_plan_start",
    description:
      "Carry out a big plan from beginning to end without the owner: a whole product, or anything one run cannot deliver. Use it once the owner has agreed to the list of parts. " +
      "Build parts that need nothing from each other run side by side, up to three at once: a part that uses what another one builds names it in dependsOn, and parts that write the same files name them in ownsPaths. " +
      "The parts around the code come to you in this chat, one at a time; the check of the whole product is added at the end. " +
      "Everything that is needed from the owner is a part of the kind owner, and only the parts that need it depend on it. " +
      "Copy previewDirective into your reply on a line of its own. ok:false means that nothing was started; message says what to correct.",
    parameters: bigPlanStartInputSchema,
    async execute(params, ctx) {
      const threadId = params.threadId ?? ownThreadId(ctx);
      return inShort(await service.start({ ...params, ...(threadId === undefined ? {} : { threadId }) }));
    },
  });
  bb.agents.registerTool({
    name: "graph_orchestrator_plan_change",
    description:
      "Look at a big plan, report a part, begin one again, leave one out, add parts, or pause, resume and close the plan. " +
      "Notices about a plan say which action they wait for. Decide yourself what agents can decide; the owner is asked only about money, access and wishes.",
    parameters: bigPlanChangeInputSchema,
    async execute(params, ctx) {
      return inShort(await service.change(params, { projectId: ctx.projectId }));
    },
  });
}

type BigPlanRpcHandlers = ExperimentalPluginRpcHandlersWithContext<typeof bigPlanRpcEndpoints>;

export function createBigPlanRpcHandlers(service: BigPlanService, workService: WorkService): BigPlanRpcHandlers {
  return {
    workGet: async (input) => workService.get(input),
    bigPlanList: async (input) => service.list(input),
    bigPlanGet: async ({ planId }) => service.get(planId),
    async bigPlanChange(input, ctx) {
      if (!isTrustedOperatorCaller(extractVkCaller(ctx))) return { ok: false, reasonCode: "operator_caller_forbidden", plan: null };
      return service.change(input);
    },
  };
}
