import type { StageResultInput } from "@/src/contracts/stage-result-schemas";
import { owesReproduction, pointsAskedOf } from "@/src/modules/execution-pool";
import type { HandoffSqliteRepo } from "@/src/modules/execution-pool/server";

/** The form with whatever a pass of this chat has to say besides (a review with rare cases only is a pass too), for tests that are about something else. */
export function complete<T extends Partial<StageResultInput>>(repo: HandoffSqliteRepo, threadId: string, form: T): T {
  const record = repo.findStageThreadByThreadId(threadId);
  const pipeline = record === null ? null : repo.getPipelineById(record.pipelineId);
  if (record === null || pipeline === null || form.status === "blocked") return form;
  const asked = pointsAskedOf(pipeline, record, repo.listStageThreads(pipeline.pipelineId));
  const evidence = !owesReproduction(pipeline, record) ? {} : {
    reproduction: { result: "shown" as const, check: "npx vitest run", before: "exit 1", after: "exit 0" },
    prevention: { stage: "structure" as const, how: "The cause cannot come back." },
  };
  return { ...evidence, ...(asked.length === 0 ? {} : { points: asked.map((number) => ({ number, answer: "met" as const, proof: "seen in the test" })) }), ...form };
}
