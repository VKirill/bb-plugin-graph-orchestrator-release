/** A repair shows the fault first: which tasks owe that, what their evidence is worth, and what is still open. */
import type { HandoffPipelineRecord, HandoffStage, HandoffStageThreadRecord, HandoffWaveTask } from "@/src/contracts/handoff-schemas";
import type { Reproduction, StageResult } from "@/src/contracts/stage-result-schemas";
import { isCodeTask } from "./handoff/stage-keys";
import { effectiveWaveTasks } from "./handoff/wave-graph";

/** The plan or the card says it. Where neither does, the route does: a fix that was asked for as one repairs something. */
export function repairsFault(pipeline: HandoffPipelineRecord, task: Pick<HandoffWaveTask, "workType" | "repairs">): boolean {
  return isCodeTask(pipeline, task) && (task.repairs ?? pipeline.routeKind === "fix");
}

/** Whether the form of this chat has to hold the evidence. */
export function owesReproduction(pipeline: HandoffPipelineRecord, { stage, nodeId }: Pick<HandoffStageThreadRecord, "stage" | "nodeId">): boolean {
  return stage === "wave_exec" && effectiveWaveTasks(pipeline).some((task) => task.nodeId === nodeId && repairsFault(pipeline, task));
}

/**
 * Whether a passing form of this agent has to say how this type of mistake is kept from coming back. Only a repair of a
 * reported fault owes that; a repair round after a review may say it and need not.
 */
export function owesPrevention(pipeline: HandoffPipelineRecord, stage: HandoffStage, nodeId: string | null | undefined): boolean {
  if (stage === "recovery_architect") return true;
  if (stage === "wave_exec") return owesReproduction(pipeline, { stage, nodeId: nodeId ?? null });
  if (stage !== "fixer" || pipeline.routeKind !== "fix") return false;
  const tasks = effectiveWaveTasks(pipeline);
  const own = tasks.filter((task) => task.nodeId === nodeId);
  return (own.length > 0 ? own : tasks).some((task) => task.repairs === true);
}

const said = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();

/** What is missing in the evidence of a repair that is handed in as done. */
export function reproductionProblems(reproduction: Reproduction | undefined): string[] {
  if (reproduction === undefined) {
    return ["reproduction is missing: hand in the smallest check that shows the reported fault, with its result before the change and after it"];
  }
  const { result, check, before, after, instead } = reproduction;
  if (result === "no_check") {
    return said(instead) === "" ? ["reproduction.instead is missing: say why no check can show the fault, and what you saw instead"] : [];
  }
  const needed = { check, before, ...(result === "shown" ? { after } : {}) };
  const missing = Object.entries(needed).filter(([, value]) => said(value) === "").map(([name]) => name);
  if (missing.length > 0) return ["reproduction." + missing.join(", ") + " is missing: with " + result + " it belongs to the evidence"];
  return result === "shown" && said(before) === said(after)
    ? ["reproduction.before and after are the same, so this check does not show the fault: choose not_shown, or another check"]
    : [];
}

/** For whoever reads the result after this agent. */
export function reproductionLines(reproduction: Reproduction | undefined): string[] {
  if (reproduction === undefined) return [];
  const { result, check, before, after, instead } = reproduction;
  if (result === "shown") return ["The fault was shown by: " + said(check) + " — before: " + said(before) + " — after: " + said(after)];
  return [result === "no_check" ? "No check shows the fault: " + said(instead)
    : "The fault was not shown: " + said(check) + " gave " + said(before) + " before the change already"];
}

/**
 * Repairs without proof that the reported fault was there and is gone. They hold nothing, but a run with one of them does
 * not go out unread. Chats from before the evidence was asked for owe none.
 */
export function faultsNotShown(
  pipeline: HandoffPipelineRecord,
  stageThreads: readonly HandoffStageThreadRecord[],
  forms: ReadonlyMap<string, StageResult>,
): Array<{ nodeId: string; reason: string }> {
  const repairing = effectiveWaveTasks(pipeline).filter((task) => repairsFault(pipeline, task));
  // An architect may insist on a plan that marks none. Cards that say so themselves are the word of the caller.
  if (repairing.length === 0 && pipeline.routePlan?.repair === true && pipeline.routeKind === "feature") {
    return [{ nodeId: "run", reason: "The request reports a fault, but no task of the plan repairs one" }];
  }
  return repairing.flatMap(({ nodeId }) => {
    const coder = stageThreads.filter((record) => record.stage === "wave_exec" && record.nodeId === nodeId).at(-1);
    const form = coder === undefined ? undefined : forms.get(coder.threadId);
    // What was handed in counts, also from a chat nobody can say was asked for it.
    if (coder === undefined || ((coder.formVersion ?? 0) < 1 && form?.reproduction === undefined)) return [];
    if (form?.status === "pass" && form.reproduction?.result === "shown") return [];
    const reason = form?.status === "pass" ? reproductionLines(form.reproduction)[0] : undefined;
    return [{ nodeId, reason: (reason ?? "Nobody showed the reported fault before the repair").slice(0, 400) }];
  });
}
