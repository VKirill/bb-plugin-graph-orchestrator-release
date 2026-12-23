/** The owner's yes to finished work that waits as a pull request. */
import { type HandoffPauseOrResumeOutput, type HandoffReleaseInput, handoffReleaseInputSchema } from "@/src/contracts/handoff-schemas";
import { isOverOnGitHub, newLiveChecks } from "@/src/modules/execution-pool";
import type { DriverParts } from "./parts";

export interface ReleasePart {
  releaseRun: (input: HandoffReleaseInput) => Promise<HandoffPauseOrResumeOutput>;
}

export function createRelease(run: DriverParts): ReleasePart {
  const { handoffRepo, deps, logger, nowFn } = run;

  async function releaseInTurn(pipelineId: string): Promise<HandoffPauseOrResumeOutput> {
    const pipeline = handoffRepo.getPipelineById(pipelineId);
    const pullRequest = pipeline?.pullRequest ?? null;
    if (pipeline === null || pullRequest === null || deps.releasePullRequest === undefined) {
      return { ok: false, reasonCode: "nothing_to_release", pipeline };
    }
    if (pullRequest.releasedAt !== null) return { ok: true, reasonCode: "already_released", pipeline };
    // Read before it: only a page that does not show the work yet can prove later that it has arrived.
    const pagesBefore = await run.readLivePagesOf(pipeline);
    const outcome = await deps.releasePullRequest(pipeline, pullRequest);
    if (!outcome.ok) {
      logger.info("releaseRun", "Finished work was not released", { runId: pipeline.runId, reasonCode: outcome.reasonCode, details: outcome.details });
      if (isOverOnGitHub(outcome.reasonCode)) handoffRepo.savePullRequest(pipelineId, null);
      run.publishPipelineUpdated(pipelineId);
      return { ok: false, reasonCode: outcome.reasonCode, message: outcome.details, pipeline: handoffRepo.getPipelineById(pipelineId) };
    }
    // Until now nobody could meet the work on the running product, so the looks begin anew.
    handoffRepo.noteRelease(pipelineId, nowFn(), newLiveChecks(pipeline, true, pagesBefore));
    run.publishPipelineUpdated(pipelineId);
    const released = handoffRepo.getPipelineById(pipelineId) ?? pipeline;
    if (outcome.behind !== null) {
      // The next run starts in that folder. Bringing it up to date is work for the agent of the chat and no question to the owner.
      await run.executeNotifyParent(released, {
        type: "notify_parent", level: "warn", eventKey: "release:behind", title: "The project's folder does not have the released work yet",
        body: "The owner released run " + pipeline.runId + ", and it is in the main branch on the server. The folder of the project could not follow: " +
          outcome.behind + ". Bring it up to date before the next run starts there, without losing what lies in it.", whole: true,
      });
    }
    return { ok: true, reasonCode: "released", pipeline: released };
  }

  async function releaseRun(input: HandoffReleaseInput): Promise<HandoffPauseOrResumeOutput> {
    const found = handoffRepo.getPipelineByRunId(handoffReleaseInputSchema.parse(input).runId);
    return found === null ? { ok: false, reasonCode: "pipeline_not_found", pipeline: null }
      : run.enqueuePipelineOp(found.pipelineId, () => releaseInTurn(found.pipelineId));
  }

  return { releaseRun };
}
