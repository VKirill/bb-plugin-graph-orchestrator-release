import { readFile } from "node:fs/promises";
import path from "node:path";
import { handoffPipelineRecordSchema, type HandoffPipelineRecord, type HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { STAGE_RESULT_TOOL_NAME } from "@/src/contracts/stage-result-schemas";
import { buildHierarchicalStagePrompt, buildRoutePlan, composeProjectContext } from "@/src/modules/execution-pool";
import { writeReviewChangeOnHost } from "@/src/modules/execution-pool/server/host";
import { git } from "./cases";

/** The only sentence that is not the plugin's: this trial has no tool of the plugin. */
const TRIAL_NOTE = `This review runs without the tool ${STAGE_RESULT_TOOL_NAME}. Hand in the same fields once, as your structured final answer.`;

/** The checks of a round start together with its reviewers, so a reviewer sees them running. */
function runningChecks(pipelineId: string): HandoffStageThreadRecord {
  return {
    stageThreadId: "past-checks", pipelineId, stage: "stage0_verify", stageKey: "stage0_verify:r0", threadId: "past-checks",
    role: "host", modelRole: "stage0-zero-llm", providerId: null, model: null, waveIndex: null, nodeId: null, status: "running",
    verdict: null, mergeLane: null, summary: null, blockers: [], waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
  };
}

/**
 * Checks the commit out into `folder` and writes the text its code reviewer would get today. The commit message stands for
 * the request, because the request itself was not kept. Nothing in the text names the case: that would give the defect away.
 */
export async function prepareReview(root: string, commit: string, folder: string): Promise<string> {
  await git(root, ["worktree", "add", "--quiet", "--detach", folder, commit]);
  const baseCommit = (await git(folder, ["rev-parse", "HEAD^"])).trim();
  const { change, error } = await writeReviewChangeOnHost({ workspacePath: folder, baseCommit, round: "r0" });
  if (change === null) throw new Error("the change file was not written: " + String(error));

  const message = (await git(folder, ["log", "-1", "--format=%B"])).replace(/^Co-Authored-By:.*$/gim, "").trim();
  const [, type = "", title = message.split("\n")[0]!] = /^(\w+)(?:\([^)]*\))?:\s*(.+)$/m.exec(message.split("\n")[0]!) ?? [];
  const routeKind = type === "fix" ? "fix" : "feature";
  const pipelineId = "past-" + commit.slice(0, 8);
  const pipeline: HandoffPipelineRecord = handoffPipelineRecordSchema.parse({
    pipelineId, runId: pipelineId, projectId: "past-defects", environmentId: null, workspaceRoot: folder, hostId: null, parentThreadId: null,
    routeKind, workType: "backend", title: title.slice(0, 200), goal: message, qualityLoopMode: "blockers-only", maxFixRounds: 2,
    autoEscalateFailures: 2, maxParallelWorkers: 3, pilotFirstRequired: false, allowGreenAutoAdvance: true, stage: "review_fanout",
    status: "running", fixRound: 0, currentWaveIndex: 0, waveTasks: [], error: null, createdAt: 1, updatedAt: 1, completedAt: null,
    routePlan: buildRoutePlan({ routeKind, workType: "backend", size: "normal", knownPaths: [], riskTags: [], riskZones: [], researchRays: [] }),
    runWorkspace: { mode: "own", sourcePath: null, worktreePath: folder, baseCommit }, reviewChange: change,
  });
  const rulesMarkdown = await readFile(path.join(folder, ".orchestrator/wiki/RULES.md"), "utf8").catch(() => null);
  const projectContextSummary = composeProjectContext({ rulesMarkdown, sections: [] });
  return buildHierarchicalStagePrompt("review_fanout", pipeline, {
    role: "critic", criticKind: "code-critic", upstreamStageThreads: [runningChecks(pipelineId)],
    ...(projectContextSummary === null ? {} : { projectContextSummary }),
  }) + "\n\n" + TRIAL_NOTE;
}

export async function removeReview(root: string, folder: string): Promise<void> {
  await git(root, ["worktree", "remove", "--force", folder]);
}
