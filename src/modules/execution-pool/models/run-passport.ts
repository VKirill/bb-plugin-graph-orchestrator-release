import { createHash } from "node:crypto";
import type { HandoffPipelineRecord, HandoffStageThreadRecord } from "@/src/contracts/handoff-schemas";
import { RUN_PASSPORT_DIR } from "@/src/contracts/run-workspace-schemas";
import type { PreventionStage, StageResult } from "@/src/contracts/stage-result-schemas";
import { cardsOfRepair } from "@/src/contracts/stage-keys";
import { redactForProject } from "@/src/shared/redaction";
import { roundsReadByTheirAuthor } from "./independent-review";
import { findingsOfRun } from "./handoff-state-machine";
import { reproductionLines } from "./reproduction";
import { notedFindings } from "./stage-result";

/** Nobody reads a passport until somebody asks why a line is there; then it has to fit on one screen or two. */
export const RUN_PASSPORT_MAX_BYTES = 3000;

export interface RunPassportInput {
  pipeline: HandoffPipelineRecord;
  stageThreads: readonly HandoffStageThreadRecord[];
  /** The forms the agents handed in, by chat. */
  forms: ReadonlyMap<string, StageResult>;
  nowMs: number;
}

const PREVENTION_LABELS: Readonly<Record<PreventionStage, string>> = {
  structure: "Made impossible",
  check: "Caught by a check",
  rule: "Only a rule",
};

interface Room {
  goal: number;
  text: number;
  items: number;
}

/** From roomy to tight; the first one that fits is taken, so a short run keeps its full wording. */
const ROOMS: readonly Room[] = [
  { goal: 900, text: 320, items: 20 },
  { goal: 600, text: 200, items: 12 },
  { goal: 400, text: 130, items: 10 },
  { goal: 250, text: 80, items: 6 },
  { goal: 150, text: 50, items: 3 },
];

/** Where the passport of a run lies in its project. The commit names the same path. */
export function runPassportPath(runId: string): string {
  const name = runId.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9_]+/, "").slice(0, 80);
  // Two runs whose names differ only in what was replaced must not share a file.
  const suffix = name === runId ? "" : (name === "" ? "run-" : "-") + createHash("sha256").update(runId).digest("hex").slice(0, 8);
  return RUN_PASSPORT_DIR + "/" + name + suffix + ".md";
}

/** Paths inside the project are relative to it: its copy is gone when somebody reads the passport. */
function withinProject(text: string, pipeline: HandoffPipelineRecord): string {
  const { worktreePath, sourcePath, repoRoot } = pipeline.runWorkspace ?? { worktreePath: null, sourcePath: null, repoRoot: null };
  const roots = [worktreePath, pipeline.workspaceRoot, sourcePath, repoRoot].flatMap((root) => root ?? [])
    .sort((a, b) => b.length - a.length);
  return roots.reduce((result, root) => result.replaceAll(root + "/", "").replaceAll(root + "\\", ""), text);
}

/** Secrets go first: half of a key is no longer recognised as one. */
function shortened(text: string, limit: number): string {
  const line = redactForProject(text).replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  const cut = line.slice(0, limit - 1);
  const space = cut.lastIndexOf(" ");
  return (space > limit / 2 ? cut.slice(0, space) : cut).trimEnd() + "…";
}

function limited(lines: readonly string[], max: number): string[] {
  return lines.length <= max ? [...lines] : [...lines.slice(0, max), "- and " + String(lines.length - max) + " more"];
}

function section(title: string, lines: readonly string[]): string[] {
  return lines.length === 0 ? [] : ["", "## " + title, "", ...lines];
}

/** How a finding ended, as far as the rounds of the run show it. */
function endOf(lastRound: number, pipeline: HandoffPipelineRecord): string {
  if (lastRound < pipeline.fixRound) return "closed in repair " + String(lastRound + 1);
  return (pipeline.closingRound ?? 0) > 0 ? "went to the closing rounds" : "did not hold the delivery";
}

function modelsOf(threads: readonly HandoffStageThreadRecord[], stages: ReadonlySet<string>): string {
  return [...new Set(threads.filter((thread) => stages.has(thread.stage)).flatMap((thread) => thread.model ?? []))].join(", ");
}

/** The last answer of the reviewer of the goal. Another reviewer may fill in the field without being asked. */
function decisionRecordOf(
  stageThreads: readonly HandoffStageThreadRecord[],
  forms: ReadonlyMap<string, StageResult>,
): StageResult["decisionRecord"] {
  const ofGoal = stageThreads.filter((thread) => thread.modelRole === "spec-critic");
  return [...(ofGoal.length > 0 ? ofGoal : stageThreads)].sort((a, b) => a.createdAt - b.createdAt)
    .flatMap((thread) => forms.get(thread.threadId)?.decisionRecord ?? []).at(-1);
}

function render(input: RunPassportInput, room: Room): string {
  const { pipeline, forms, nowMs } = input;
  const short = (text: string, limit: number) => shortened(withinProject(text, pipeline), limit);
  const threads = [...input.stageThreads].sort((a, b) => a.createdAt - b.createdAt);
  const whyOf = (thread: HandoffStageThreadRecord): string => forms.get(thread.threadId)?.why?.trim() ?? "";
  const workspace = pipeline.runWorkspace ?? null;
  const coders = modelsOf(threads, new Set(["wave_exec", "fixer"]));
  const reviewers = modelsOf(threads, new Set(["review_fanout", "merge_judge"]));

  const readByAuthor = roundsReadByTheirAuthor(threads);

  const cards = pipeline.waveTasks.flatMap((task) => {
    const coders = threads.filter((thread) => thread.stage === "wave_exec" && thread.nodeId === task.nodeId);
    const why = coders.map(whyOf).filter(Boolean).at(-1);
    const fault = coders.flatMap((thread) => reproductionLines(forms.get(thread.threadId)?.reproduction)).at(-1);
    const files = withinProject(task.ownsPaths.slice(0, room.items).join(", "), pipeline) + (task.ownsPaths.length > room.items ? ", …" : "");
    return [
      "- **" + task.nodeId + "** " + short(task.title, room.text) + (files === "" ? "" : " (" + files + ")"),
      ...(fault === undefined ? [] : ["  - " + short(fault, room.text)]),
      ...(why === undefined ? [] : ["  - Why so: " + short(why, room.text)]),
    ];
  });
  const left = (pipeline.setAside ?? []).flatMap((entry) => [
    ...entry.tasks.map((task) => "- **" + task.nodeId + "** " + short(task.title, room.text) +
      (entry.stuck.includes(task.nodeId) ? "" : " (went along with " + entry.stuck.join(", ") + ")")),
    ...(entry.branchName === null ? [] : ["  - Work kept on the local branch `" + short(entry.branchName, 200) + "`"]),
    ...limited(entry.findings.map((finding) => "  - Open: " + short(finding, room.text)), 3),
  ]);
  const plan = threads.filter((thread) => thread.stage === "spec_architect" || thread.stage === "recovery_architect")
    .map(whyOf).filter(Boolean).map((why) => "- Plan: " + short(why, room.text));
  const repairs = threads.filter((thread) => thread.stage === "fixer").flatMap((thread) => {
    const why = whyOf(thread);
    const cards = cardsOfRepair(thread.stageKey)?.nodeIds ?? (thread.nodeId === null ? [] : [thread.nodeId]);
    return why === "" ? [] : ["- Repair" + (cards.length === 0 ? "" : " of " + cards.join(", ")) + ": " + short(why, room.text)];
  });
  const preventions = threads.flatMap((thread) => {
    const prevention = forms.get(thread.threadId)?.prevention;
    return prevention === undefined ? [] : ["- " + PREVENTION_LABELS[prevention.stage] + ": " + short(prevention.how, room.text)];
  });
  const findings = findingsOfRun(pipeline, input.stageThreads).map((finding) =>
    "- " + finding.id + " (" + finding.reviewers.join(", ") + ") " + short(finding.text, room.text) + " — " + endOf(finding.lastRound, pipeline));
  const noted = [...new Set(threads.filter((thread) => thread.stage === "review_fanout")
    .flatMap((thread) => (forms.has(thread.threadId) ? notedFindings(forms.get(thread.threadId)!) : [])))]
    .map((finding) => "- " + short(finding, room.text));
  const decision = decisionRecordOf(threads, forms);

  return redactForProject([
    "# " + short(pipeline.title, 160),
    "",
    "- Run: `" + short(pipeline.runId, 160) + "`, " + new Date(nowMs).toISOString().slice(0, 10) + ", " +
      String(Math.max(1, Math.round((nowMs - pipeline.createdAt) / 60000))) + " min, " + pipeline.routeKind,
    ...(workspace?.baseCommit ? ["- Started from: " + (workspace.startBranch ?? "commit") + " " + workspace.baseCommit.slice(0, 12)] : []),
    ...(coders === "" ? [] : ["- Coders: " + coders + (reviewers === "" ? "" : "; reviewers: " + reviewers)]),
    ...(readByAuthor.length === 0 ? [] : ["- Read only by models of the company that wrote it: " + readByAuthor.join(", ")]),
    ...section("Request", [short(pipeline.goal, room.goal)]),
    ...section("Answered by the owner", limited((pipeline.ownerAnswers ?? []).map(({ question, answer }) =>
      "- " + (question === null ? "" : short(question, room.text) + " — ") + short(answer, room.text)), room.items)),
    ...section("Cards", limited(cards, room.items * 2)),
    ...section("Not delivered", limited(left, room.items * 2)),
    ...section("Choices", limited([...plan, ...repairs], room.items)),
    ...section("Findings of the reviews", limited(findings, room.items)),
    ...section("Kept from happening again", limited([...new Set(preventions)], room.items)),
    ...section("Noted, did not hold the run", limited(noted, Math.ceil(room.items / 2))),
    ...(decision === undefined ? [] : section("Decision record", [
      { not_needed: "Not needed: ", recorded: "Recorded: ", missing: "Still missing: " }[decision.state] + short(decision.reason, room.text),
    ])),
    "",
  ].join("\n"));
}

/**
 * One short file per run: what was asked, how it was cut into cards, why it was built this way and what the
 * reviews found. Written by the program, so it costs no agent and cannot be forgotten.
 */
export function renderRunPassport(input: RunPassportInput): string {
  let text = "";
  for (const room of ROOMS) {
    text = render(input, room);
    if (Buffer.byteLength(text) <= RUN_PASSPORT_MAX_BYTES) return text;
  }
  // Very many or very long file names: whole lines from the top, the request and the first cards.
  const note = "\n[shortened]\n";
  const lines = text.split("\n");
  while (Buffer.byteLength(lines.join("\n") + note) > RUN_PASSPORT_MAX_BYTES) lines.pop();
  return lines.join("\n") + note;
}

/** What is left for the owner after the delivery, for the end of its message. */
export function remindersAfterDelivery({ reviewChange, milestone }: Pick<HandoffPipelineRecord, "reviewChange" | "milestone">): string {
  const settings = reviewChange?.newSettings ?? [];
  return (settings.length === 0 ? "" : " · the running product needs these new settings: " + settings.join(", ")) +
    (milestone ? " · this run was to complete the milestone \"" + milestone + "\": propose to the owner to tick it in the roadmap, and do it only after a yes" : "");
}

/** Why the reviewer of the goal misses a decision record, or null. The last answer counts. */
export function missingDecisionRecord(
  stageThreads: readonly HandoffStageThreadRecord[],
  forms: ReadonlyMap<string, StageResult>,
): string | null {
  const last = decisionRecordOf(stageThreads, forms);
  return last?.state === "missing" ? shortened(last.reason, 200) : null;
}
