import type { BbPluginApi, ExperimentalPluginRpcHandlersWithContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { dagRpcContract, type RpcContract } from "@/src/contracts/rpc";
import { submitArtifactReceiptInputSchema } from "@/src/contracts/dag-schemas";
import { extractVkCaller } from "@/src/modules/core-bridge";
import {
  createCoreBridgeService,
  type CoreBridgeService,
  type LifecycleDrainOptions,
  type LifecycleHandler,
} from "@/src/modules/core-bridge/server";
import { createLogger, type StructuredLogger } from "@/src/shared/logger";
import { createDagSqliteRepo } from "../repositories/dag-sqlite-repo";
import { createHostClientRepo } from "../repositories/host-client-repo";
import { createDagRunService, type DagRunService } from "../services/dag-run-service";
import { buildOrchestratorStatus } from "../services/orchestrator-status-service";

const registerLogger = createLogger("RegisterServer");

let activeLifecycleHandler: LifecycleHandler | null = null;

async function drainViaActive(opts?: LifecycleDrainOptions): Promise<{ drained: boolean; remaining: number; timedOut: boolean }> {
  if (activeLifecycleHandler === null) {
    return { drained: true, remaining: 0, timedOut: false };
  }
  return activeLifecycleHandler.drain(opts);
}

export interface DagVkLifecycleContext {
  pluginId?: string;
  action?: "enable" | "disable" | "remove" | "reload" | "shutdown" | (string & {});
  deadline?: number;
  instanceId?: string;
  signal?: AbortSignal;
}

export interface DagVkLifecycleExport {
  (ctx?: DagVkLifecycleContext): Promise<void>;
  drain(opts?: LifecycleDrainOptions): Promise<{ drained: boolean; remaining: number; timedOut: boolean }>;
  onDrain(opts?: LifecycleDrainOptions): Promise<{ drained: boolean; remaining: number; timedOut: boolean }>;
}

async function handleDagVkLifecycle(ctx?: DagVkLifecycleContext): Promise<void> {
  const action = ctx?.action;
  if (action === "reload" || action === "shutdown" || action === "disable" || action === "remove") {
    const remainingMs = ctx?.deadline === undefined ? undefined : Math.max(0, ctx.deadline - Date.now());
    await drainViaActive(remainingMs === undefined ? undefined : { timeoutMs: remainingMs });
  }
}

export const experimental_vkLifecycle: DagVkLifecycleExport = Object.assign(handleDagVkLifecycle, {
  async drain(opts?: LifecycleDrainOptions): Promise<{ drained: boolean; remaining: number; timedOut: boolean }> {
    return drainViaActive(opts);
  },
  async onDrain(opts?: LifecycleDrainOptions): Promise<{ drained: boolean; remaining: number; timedOut: boolean }> {
    return drainViaActive(opts);
  },
});

export const DAG_TOOL_NAMES = ["graph_orchestrator_dag_status", "graph_orchestrator_submit_receipt"] as const;
export type DagToolName = (typeof DAG_TOOL_NAMES)[number];

const dagStatusToolInputSchema = z.strictObject({
  runId: z.string().min(1).optional(),
});

type FullRpcHandlers = ExperimentalPluginRpcHandlersWithContext<RpcContract>;

export type DagRpcHandlers = Pick<
  FullRpcHandlers,
  | "status"
  | "createRun"
  | "listRuns"
  | "getRun"
  | "rerouteRun"
  | "compileWaveDag"
  | "authorizeNode"
  | "submitArtifactReceipt"
>;

export interface DagRpcHandlerOptions {
  bb: BbPluginApi;
  coreBridgeService: CoreBridgeService;
  dagRunService: DagRunService;
  getPendingDecisionCount?: () => number;
  logger?: StructuredLogger;
}

export interface DagToolsOptions {
  coreBridgeService: CoreBridgeService;
  dagRunService: DagRunService;
  logger?: StructuredLogger;
}

function errorCode(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}

export function createDagRpcHandlers(options: DagRpcHandlerOptions): DagRpcHandlers {
  const logger = options.logger ?? registerLogger;
  const { bb, coreBridgeService, dagRunService } = options;

  return {
    async status(_input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:status");
      try {
        logger.debug("rpc", "RPC status called", { caller });
        return await buildOrchestratorStatus(bb, ctx.experimental_signal, {
          coreBridgeService,
          dagRunService,
          getPendingDecisionCount: options.getPendingDecisionCount,
        });
      } catch (error) {
        logger.error("rpc", "RPC status failed", { caller, code: errorCode(error) });
        throw error;
      } finally {
        endOp();
      }
    },
    createRun(input, ctx) {
      const caller = extractVkCaller(ctx);
      try {
        logger.debug("rpc", "RPC createRun called", { caller, projectId: input.projectId });
        return dagRunService.createRun(input);
      } catch (error) {
        logger.error("rpc", "RPC createRun failed", { caller, code: errorCode(error) });
        throw error;
      }
    },
    listRuns(input, ctx) {
      const caller = extractVkCaller(ctx);
      try {
        logger.debug("rpc", "RPC listRuns called", { caller });
        return dagRunService.listRuns(input ?? undefined);
      } catch (error) {
        logger.error("rpc", "RPC listRuns failed", { caller, code: errorCode(error) });
        throw error;
      }
    },
    getRun(input, ctx) {
      const caller = extractVkCaller(ctx);
      try {
        logger.debug("rpc", "RPC getRun called", { caller, runId: input.runId });
        return dagRunService.getRun(input.runId);
      } catch (error) {
        logger.error("rpc", "RPC getRun failed", { caller, code: errorCode(error) });
        throw error;
      }
    },
    rerouteRun(input, ctx) {
      const caller = extractVkCaller(ctx);
      try {
        logger.debug("rpc", "RPC rerouteRun called", {
          caller,
          runId: input.runId,
          toRoute: input.toRoute,
        });
        return dagRunService.rerouteRun(input);
      } catch (error) {
        logger.error("rpc", "RPC rerouteRun failed", { caller, code: errorCode(error) });
        throw error;
      }
    },
    async compileWaveDag(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:compileWaveDag");
      try {
        logger.debug("rpc", "RPC compileWaveDag called", { caller, runId: input.runId });
        return await dagRunService.compileWaveDag(input, { signal: ctx.experimental_signal });
      } catch (error) {
        logger.error("rpc", "RPC compileWaveDag failed", { caller, code: errorCode(error) });
        throw error;
      } finally {
        endOp();
      }
    },
    authorizeNode(input, ctx) {
      const caller = extractVkCaller(ctx);
      try {
        logger.debug("rpc", "RPC authorizeNode called", {
          caller,
          runId: input.runId,
          nodeId: input.nodeId,
        });
        return dagRunService.authorizeNode(input);
      } catch (error) {
        logger.error("rpc", "RPC authorizeNode failed", { caller, code: errorCode(error) });
        throw error;
      }
    },
    async submitArtifactReceipt(input, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("rpc:submitArtifactReceipt");
      try {
        logger.debug("rpc", "RPC submitArtifactReceipt called", {
          caller,
          runId: input.runId,
          nodeId: input.nodeId,
        });
        return await dagRunService.submitArtifactReceipt(input, { signal: ctx.experimental_signal });
      } catch (error) {
        logger.error("rpc", "RPC submitArtifactReceipt failed", { caller, code: errorCode(error) });
        throw error;
      } finally {
        endOp();
      }
    },
  };
}

export function registerDagTools(bb: BbPluginApi, options: DagToolsOptions): void {
  const logger = options.logger ?? registerLogger;
  const { coreBridgeService, dagRunService } = options;

  bb.agents.registerTool({
    name: "graph_orchestrator_dag_status",
    description: "Inspect a DAG run (runId) or list runs with the active run count when runId is omitted.",
    parameters: dagStatusToolInputSchema,
    execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      try {
        logger.debug("tool", "Tool graph_orchestrator_dag_status called", { caller });
        if (params.runId !== undefined) {
          const detail = dagRunService.getRun(params.runId);
          return JSON.stringify({ runId: params.runId, detail });
        }
        const activeRunCount = dagRunService.countActiveRuns();
        const runs = dagRunService.listRuns();
        return JSON.stringify({ activeRunCount, runs });
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_dag_status failed", {
          caller,
          code: errorCode(error),
        });
        throw error;
      }
    },
  });

  bb.agents.registerTool({
    name: "graph_orchestrator_submit_receipt",
    description: "Submit an artifact receipt for a DAG node; server strips self-reported authority fields and verifies against disk.",
    parameters: submitArtifactReceiptInputSchema,
    async execute(params, ctx) {
      const caller = extractVkCaller(ctx);
      const endOp = coreBridgeService.beginOperation("tool:graph_orchestrator_submit_receipt");
      try {
        logger.debug("tool", "Tool graph_orchestrator_submit_receipt called", {
          caller,
          runId: params.runId,
          nodeId: params.nodeId,
        });
        const output = await dagRunService.submitArtifactReceipt(params, { signal: ctx.signal });
        return JSON.stringify(output);
      } catch (error) {
        logger.error("tool", "Tool graph_orchestrator_submit_receipt failed", {
          caller,
          code: errorCode(error),
        });
        throw error;
      } finally {
        endOp();
      }
    },
  });
}

export function registerServer(bb: BbPluginApi): void {
  const coreBridgeService = createCoreBridgeService(bb);
  const sqliteRepo = createDagSqliteRepo(bb);
  sqliteRepo.migrate();
  const hostClientRepo = createHostClientRepo(bb);
  const dagRunService = createDagRunService({ sqliteRepo, hostClientRepo });

  activeLifecycleHandler = coreBridgeService.createLifecycleHandler();
  coreBridgeService.registerRolePolicies({ pluginToolNames: DAG_TOOL_NAMES });
  bb.rpc.register(dagRpcContract, createDagRpcHandlers({ bb, coreBridgeService, dagRunService }));
  registerDagTools(bb, { coreBridgeService, dagRunService });
}
