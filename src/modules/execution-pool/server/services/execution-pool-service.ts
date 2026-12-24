/** Starts an agent of a role with the model the owner has chosen for it. */
import {
  execSpawnRoleThreadInputSchema,
  type ExecSpawnRoleThreadCallInput,
  type ExecSpawnRoleThreadOutput,
} from "@/src/contracts/execution-schemas";
import type { SectionOrProject } from "@/src/contracts/section-schemas";
import type { CoreBridgeService } from "@/src/modules/core-bridge/server";
import type { RoleModel } from "@/src/shared/model-maker";
import { withDesktopRule } from "../../models/stage-instructions";
import { boundedPrompt } from "./handoff-driver/shared";

export interface ExecutionPoolServiceDeps {
  coreBridgeService: Pick<CoreBridgeService, "spawnRoleThread" | "publishRealtime">;
  resolveRoleModelBinding?: (roleKey: string, section: SectionOrProject) => Promise<RoleModel | null>;
}

export interface ExecutionPoolService {
  spawnRoleThread(input: ExecSpawnRoleThreadCallInput): Promise<ExecSpawnRoleThreadOutput>;
}

export function createExecutionPoolService(deps: ExecutionPoolServiceDeps): ExecutionPoolService {
  const { coreBridgeService } = deps;

  async function spawnRoleThread(input: ExecSpawnRoleThreadCallInput): Promise<ExecSpawnRoleThreadOutput> {
    const parsed = execSpawnRoleThreadInputSchema.parse(input);
    const modelRole = parsed.modelRole ?? parsed.role;
    const configuredBinding =
      deps.resolveRoleModelBinding === undefined
        ? null
        : await deps.resolveRoleModelBinding(modelRole, parsed.section).catch(() => null);
    const providerId = parsed.providerId ?? configuredBinding?.providerId;
    const model = parsed.model ?? configuredBinding?.model;
    const reasoningLevel = parsed.reasoningLevel ?? configuredBinding?.reasoningLevel;
    const serviceTier = parsed.serviceTier ?? configuredBinding?.serviceTier;
    const extraMetadata: Record<string, unknown> = {
      modelRole,
      ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
      ...(parsed.nodeId !== undefined ? { nodeId: parsed.nodeId } : {}),
      ...(parsed.stage !== undefined ? { stage: parsed.stage } : {}),
      ...(parsed.parentThreadId !== undefined ? { parentThreadId: parsed.parentThreadId } : {}),
      ...(providerId !== undefined ? { providerId } : {}),
      ...(model !== undefined ? { model } : {}),
    };
    const outcome = await coreBridgeService.spawnRoleThread({
      projectId: parsed.section.projectId,
      ...(parsed.environmentId !== undefined ? { environmentId: parsed.environmentId } : {}),
      ...(parsed.parentThreadId !== undefined ? { parentThreadId: parsed.parentThreadId } : {}),
      role: parsed.role,
      threadKey: parsed.threadKey,
      title: parsed.title,
      // Only here is the provider known: the text was written before a model was chosen.
      prompt: parsed.stage === undefined ? parsed.prompt : boundedPrompt(withDesktopRule(parsed.prompt, providerId)),
      ...(providerId !== undefined ? { providerId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
      ...(serviceTier !== undefined ? { serviceTier } : {}),
      ...(parsed.access !== undefined ? { access: parsed.access } : {}),
      extraMetadata,
    });
    coreBridgeService.publishRealtime("graph-orchestrator", {
      type: "exec.role_thread.spawned",
      role: parsed.role,
      modelRole,
      threadKey: parsed.threadKey,
      threadId: outcome.threadId,
      reused: outcome.reused,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(parsed.runId !== undefined ? { runId: parsed.runId } : {}),
      ...(parsed.nodeId !== undefined ? { nodeId: parsed.nodeId } : {}),
    });
    return {
      ok: true,
      threadId: outcome.threadId,
      reused: outcome.reused,
      role: parsed.role,
      modelRole,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
      policyEnforcement: outcome.policyEnforcement,
      via: outcome.via,
    };
  }

  return { spawnRoleThread };
}
